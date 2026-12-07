/**
 * EditService —— 变更集预览 / 保存（backend-ini 作用域）
 *
 * 预览（preview）：按文件/段聚合 add / modify / delete 与行号，纯内存计算，不落盘；
 * 保存（save）：
 *   1) 校验客户端 expectedSha 与磁盘当前 sha256 一致（不一致 → STALE_FILE，绝不覆盖外部改动）；
 *   2) 依次应用变更（SetValue / AddOrSetKey / RemoveKey / 追加新段）；
 *   3) 自动备份 → 原子写回（保持编码/BOM/CRLF/末尾换行）→ 追加变更日志 → 清理旧备份 → 重建索引；
 *   4) 任何一步失败都会重新从磁盘加载，避免内存里留下「半个变更」。
 *
 * 依赖注入：FileStore（当前文档）、BackupService、ChangeLog；不 import 数据库/HTTP。
 */
import type {
  BackupInfo,
  FileId,
  FileStat,
  PreviewChange,
  PreviewFile,
  PreviewResult,
  PreviewSection,
  SaveChange,
} from '../types.ts';
import { parseSectionText } from '../ini/document.ts';
import { ServiceError, toServiceError } from '../ini/errors.ts';
import type { BackupService } from './BackupService.ts';
import type { ChangeLog } from './ChangeLog.ts';
import type { FileStore } from './FileStore.ts';
import { ALL_FILE_IDS } from './FileStore.ts';
import {
  DEFAULT_SAVE_BACKUP_REASON,
  persistDirtyDocuments,
  validateExpectedSha,
  type PersistResult,
} from './persistence.ts';

/** 新段（预览/保存共用）：raw 为含 [段头] 的完整段文本 */
export interface NewSectionInput {
  file: FileId;
  raw: string;
}

export interface EditServiceOptions {
  store: FileStore;
  /** 备份服务（真实运行必须提供） */
  backup: BackupService | null;
  /** 变更日志（可选；不传则只落盘不写日志） */
  changeLog?: ChangeLog | null;
  /** 自动备份的说明（默认「保存」） */
  backupReason?: string;
}

export interface EditSectionMarkerChange {
  file: FileId;
  section: string;
  /** 标记注释前缀（如 `; [INI快速编辑器] 自建图标`） */
  prefix: string;
  /** 新标记文本；null = 移除 */
  text: string | null;
}

export interface EditRegistrationMarkerChange {
  file: FileId;
  table: string;
  name: string;
  prefix: string;
  text: string | null;
}

export interface EditRemoveSectionInput {
  file: FileId;
  name: string;
}

export interface EditRemoveRegistrationInput {
  file: FileId;
  table: string;
  name: string;
}

export interface EditSaveRequest {
  changes: readonly SaveChange[];
  /** 可选：一次性追加的新段 */
  newSections?: readonly NewSectionInput[];
  /** 可选：段首标记注释写入/移除（自建图标关键词等） */
  markers?: readonly EditSectionMarkerChange[];
  /** 可选：注册行尾标记关键词写入/移除 */
  registrationMarkers?: readonly EditRegistrationMarkerChange[];
  /** 可选：删除注册行（成段删除自建内容时用） */
  removeRegistrations?: readonly EditRemoveRegistrationInput[];
  /** 可选：成段删除（最后执行，避免与字段修改冲突） */
  removeSections?: readonly EditRemoveSectionInput[];
  /** 客户端当前两个文件的 sha256（提供的文件才校验） */
  expectedSha?: Partial<Record<FileId, string>> | null;
}

export interface EditSaveResult extends PersistResult {
  /** 本次实际应用的变更条数（不含跳过的） */
  applied: number;
}

export class EditService {
  private readonly store: FileStore;
  private readonly backup: BackupService | null;
  private readonly changeLog: ChangeLog | null;
  private readonly backupReason: string;

  constructor(options: EditServiceOptions) {
    if (!options || !options.store) throw new ServiceError('BAD_REQUEST', 'EditService 需要 FileStore');
    this.store = options.store;
    this.backup = options.backup ?? null;
    this.changeLog = options.changeLog ?? null;
    this.backupReason = options.backupReason ?? DEFAULT_SAVE_BACKUP_REASON;
  }

  /**
   * 预览变更：按文件 → 段聚合；不修改任何文档。
   * 与 save 的语义保持一致：段不存在或值未变化的变更会被跳过并给出 warning。
   */
  preview(changes: readonly SaveChange[], newSections?: readonly NewSectionInput[]): PreviewResult {
    const warnings: string[] = [];
    const fileOrder: FileId[] = [];
    const fileSections = new Map<FileId, Map<string, PreviewSection>>();

    const ensureFile = (file: FileId): Map<string, PreviewSection> => {
      let sections = fileSections.get(file);
      if (sections == null) {
        sections = new Map();
        fileSections.set(file, sections);
        fileOrder.push(file);
      }
      return sections;
    };
    const ensureSection = (file: FileId, name: string, exists: boolean): PreviewSection => {
      const sections = ensureFile(file);
      const key = name.toLowerCase();
      let section = sections.get(key);
      if (section == null) {
        section = { name, exists, changes: [], added: false, removed: false };
        sections.set(key, section);
      }
      return section;
    };

    for (const change of changes ?? []) {
      if (change == null) continue;
      const doc = this.store.doc(change.file);
      if (doc == null) {
        warnings.push(`${change.file} 尚未加载，已跳过预览：${change.section}.${change.key}`);
        continue;
      }
      const exists = doc.hasSection(change.section);
      const oldValue = exists ? doc.getValue(change.section, change.key) : null;
      if (change.value === null) {
        if (oldValue == null) continue;
        const section = ensureSection(change.file, change.section, true);
        section.changes.push({
          key: change.key,
          oldValue,
          newValue: null,
          line: doc.getKeyLine(change.section, change.key),
          action: 'delete',
        });
        continue;
      }
      const newValue = String(change.value).trim();
      if (!exists) {
        warnings.push(`段 [${change.section}] 不存在，保存时会跳过该修改（${change.key}）`);
        continue;
      }
      if (oldValue != null) {
        if (oldValue === newValue) continue;
        const section = ensureSection(change.file, change.section, true);
        section.changes.push({
          key: change.key,
          oldValue,
          newValue,
          line: doc.getKeyLine(change.section, change.key),
          action: 'modify',
        });
      } else {
        const section = ensureSection(change.file, change.section, true);
        section.changes.push({
          key: change.key,
          oldValue: null,
          newValue,
          line: doc.getInsertLine(change.section),
          action: 'add',
        });
      }
    }

    for (const ns of newSections ?? []) {
      if (ns == null) continue;
      const doc = this.store.doc(ns.file);
      if (doc == null) {
        warnings.push(`${ns.file} 尚未加载，已跳过新段预览`);
        continue;
      }
      let parsed: { name: string; bodyLines: string[] };
      try {
        parsed = parseSectionText(ns.raw);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        warnings.push(`新段文本无效：${message}`);
        continue;
      }
      const exists = doc.hasSection(parsed.name);
      if (exists) warnings.push(`新段 [${parsed.name}] 已存在，保存时会被拒绝`);
      const section = ensureSection(ns.file, parsed.name, exists);
      section.added = !exists;
    }

    const files: PreviewFile[] = [];
    for (const file of ALL_FILE_IDS) {
      if (!fileOrder.includes(file)) continue;
      const sections = fileSections.get(file);
      if (sections == null) continue;
      files.push({ file, sections: [...sections.values()] });
    }
    return { files, warnings };
  }

  /**
   * 保存变更集：先校验 sha256 → 应用变更 → 备份/原子写/日志/清备份/重建索引。
   * 失败时会把内存文档重新从磁盘加载（丢弃半成品修改）后抛出。
   */
  save(request: EditSaveRequest): EditSaveResult {
    const changes = request.changes ?? [];
    const newSections = request.newSections ?? [];
    const markers = request.markers ?? [];
    const registrationMarkers = request.registrationMarkers ?? [];
    const removeRegistrations = request.removeRegistrations ?? [];
    const removeSections = request.removeSections ?? [];
    const warnings: string[] = [];
    const affected = new Set<FileId>();
    for (const change of changes) if (change != null) affected.add(change.file);
    for (const ns of newSections) if (ns != null) affected.add(ns.file);
    for (const marker of markers) if (marker != null) affected.add(marker.file);
    for (const marker of registrationMarkers) if (marker != null) affected.add(marker.file);
    for (const removal of removeRegistrations) if (removal != null) affected.add(removal.file);
    for (const removal of removeSections) if (removal != null) affected.add(removal.file);
    const ordered = ALL_FILE_IDS.filter((file) => affected.has(file));

    // 先做外部改动校验：避免把用户手工改动覆盖掉，也避免污染内存文档
    validateExpectedSha(this.store, request.expectedSha);
    for (const file of ordered) {
      if (this.store.doc(file) == null) throw new ServiceError('NOT_FOUND', `${file} 尚未加载，无法保存`, { file });
    }

    let applied = 0;
    try {
      for (const change of changes) {
        if (change == null) continue;
        const doc = this.store.requireDoc(change.file);
        if (!doc.hasSection(change.section)) {
          warnings.push(`段 [${change.section}] 不存在，已跳过该修改（${change.key}）`);
          continue;
        }
        if (change.value === null) {
          doc.removeKey(change.section, change.key);
        } else {
          doc.addOrSetKey(change.section, change.key, change.value);
        }
        applied += 1;
      }
      for (const ns of newSections) {
        if (ns == null) continue;
        const doc = this.store.requireDoc(ns.file);
        doc.appendSectionText(ns.raw);
        applied += 1;
      }
      for (const marker of markers) {
        if (marker == null) continue;
        const doc = this.store.requireDoc(marker.file);
        if (!doc.hasSection(marker.section)) {
          warnings.push(`标记目标段不存在，已跳过：[${marker.section}]`);
          continue;
        }
        if (doc.setSectionMarker(marker.section, marker.prefix, marker.text)) applied += 1;
      }
      for (const marker of registrationMarkers) {
        if (marker == null) continue;
        const doc = this.store.requireDoc(marker.file);
        if (!doc.hasSection(marker.table)) {
          warnings.push(`注册表不存在，已跳过标记：[${marker.table}]`);
          continue;
        }
        if (doc.setRegistrationMarker(marker.table, marker.name, marker.prefix, marker.text)) applied += 1;
      }
      for (const removal of removeRegistrations) {
        if (removal == null) continue;
        const doc = this.store.requireDoc(removal.file);
        if (doc.removeRegistration(removal.table, removal.name) != null) applied += 1;
      }
      for (const removal of removeSections) {
        if (removal == null) continue;
        const doc = this.store.requireDoc(removal.file);
        if (doc.removeSection(removal.name)) applied += 1;
      }
    } catch (err) {
      this.store.reload();
      throw toServiceError(err, 'BAD_REQUEST');
    }

    try {
      const result = persistDirtyDocuments(ordered, {
        store: this.store,
        backup: this.backup,
        changeLog: this.changeLog,
        expectedSha: request.expectedSha ?? null,
        backupReason: this.backupReason,
      });
      result.warnings.unshift(...warnings);
      return { ...result, applied };
    } catch (err) {
      this.store.reload();
      throw toServiceError(err);
    }
  }

  /** 供 HTTP 层判断是否有实际写入（无变更时 save 不写盘、不备份） */
  hasChanges(changes: readonly SaveChange[], newSections?: readonly NewSectionInput[], extras?: { markers?: number; removeSections?: number }): boolean {
    if ((newSections ?? []).length > 0) return true;
    if ((extras?.markers ?? 0) > 0 || (extras?.removeSections ?? 0) > 0) return true;
    return (changes ?? []).length > 0;
  }
}
