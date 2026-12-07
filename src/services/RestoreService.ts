/**
 * RestoreService —— 回滚为原版 ini（backend-ini 作用域）
 *
 * 原版文件目录：`<游戏根>\iniviewer\原版ini文件备份\`（rulesmo.ini / artmo.ini）。
 * 流程（对齐 v1.07 Program.cs RestoreOriginalInis 与 docs/API.md §6）：
 *   校验 expectedSha → 检查原版备份存在 → 与当前内容相同时跳过 → 备份当前（`-回滚前_`）
 *   → Buffer 原子覆盖 → 追加变更日志（回滚为原版）→ 重新加载。
 */
import * as fs from 'node:fs';
import type { BackupInfo, FileId, FileStat } from '../types.ts';
import { IniDocument, computeSha256 } from '../ini/document.ts';
import { copyFileAtomicSync } from '../ini/atomic.ts';
import { ServiceError } from '../ini/errors.ts';
import type { BackupService } from './BackupService.ts';
import type { ChangeLog } from './ChangeLog.ts';
import { ALL_FILE_IDS, type FileStore } from './FileStore.ts';
import { validateExpectedSha } from './persistence.ts';

export interface RestoreServiceOptions {
  store: FileStore;
  backup: BackupService | null;
  changeLog?: ChangeLog | null;
}

/** 回滚检查项（GET /api/restore 预览用） */
export interface RestoreInspectItem {
  file: FileId;
  /** 原版备份文件路径（officialBackupDir 未配置时为空串） */
  originalPath: string;
  exists: boolean;
  bytes: number;
  /** 当前文件是否已与原版一致（true 表示无需回滚） */
  sameAsCurrent: boolean;
  /** 原版文件 sha256 */
  sha256: string;
}

export interface RestoreExecuteRequest {
  /** 要回滚的文件；both 表示两个都回滚 */
  file: FileId | 'both';
  expectedSha?: Partial<Record<FileId, string>> | null;
}

export interface RestoreExecuteResult {
  files: FileStat[];
  backups: BackupInfo[];
  changeLogRows: number;
  warnings: string[];
}

export class RestoreService {
  private readonly store: FileStore;
  private readonly backup: BackupService | null;
  private readonly changeLog: ChangeLog | null;

  constructor(options: RestoreServiceOptions) {
    if (!options || !options.store) throw new ServiceError('BAD_REQUEST', 'RestoreService 需要 FileStore');
    this.store = options.store;
    this.backup = options.backup ?? null;
    this.changeLog = options.changeLog ?? null;
  }

  /** 检查两个原版备份文件是否可用（不写盘） */
  inspect(): RestoreInspectItem[] {
    const result: RestoreInspectItem[] = [];
    for (const file of ALL_FILE_IDS) {
      const originalPath = this.store.originalPathOf(file);
      const item: RestoreInspectItem = {
        file,
        originalPath,
        exists: false,
        bytes: 0,
        sameAsCurrent: false,
        sha256: '',
      };
      if (!originalPath) {
        result.push(item);
        continue;
      }
      try {
        const stat = fs.statSync(originalPath);
        if (!stat.isFile()) {
          result.push(item);
          continue;
        }
        const bytes = fs.readFileSync(originalPath);
        item.exists = true;
        item.bytes = bytes.length;
        item.sha256 = computeSha256(bytes);
        item.sameAsCurrent = this.store.sha256(file) === item.sha256;
      } catch {
        // 原版文件不存在：exists=false
      }
      result.push(item);
    }
    return result;
  }

  /** 执行回滚：先整体检查原版备份，再逐个备份当前 → 原子覆盖 → 记日志 → 重新加载 */
  execute(request: RestoreExecuteRequest): RestoreExecuteResult {
    const targets: FileId[] =
      request == null || request.file == null
        ? []
        : request.file === 'both'
          ? [...ALL_FILE_IDS]
          : request.file === 'rulesmo' || request.file === 'artmo'
            ? [request.file]
            : [];
    if (targets.length === 0) throw new ServiceError('BAD_REQUEST', '回滚目标必须是 rulesmo / artmo / both');
    if (!this.store.officialBackupDir) {
      throw new ServiceError('BAD_REQUEST', '未配置原版 ini 备份目录（应在 <游戏根>\\iniviewer\\原版ini文件备份）');
    }
    validateExpectedSha(this.store, request.expectedSha);

    // 预检查：原版文件必须存在；与当前一致的跳过（与 v1 一致）
    const warnings: string[] = [];
    const todo: { file: FileId; originalPath: string }[] = [];
    for (const file of targets) {
      const originalPath = this.store.originalPathOf(file);
      let originalBytes: Buffer | null = null;
      try {
        const stat = fs.statSync(originalPath);
        if (!stat.isFile()) throw new Error('not file');
        originalBytes = fs.readFileSync(originalPath);
      } catch {
        warnings.push(`未找到原版备份文件：${originalPath}`);
        continue;
      }
      const originalSha = computeSha256(originalBytes);
      if (originalSha === this.store.sha256(file)) {
        warnings.push(`${file === 'rulesmo' ? 'rulesmo.ini' : 'artmo.ini'} 已与原版一致，无需回滚`);
        continue;
      }
      todo.push({ file, originalPath });
    }
    if (todo.length === 0) {
      return { files: this.store.stats(), backups: [], changeLogRows: 0, warnings };
    }

    const backups: BackupInfo[] = [];
    let changeLogRows = 0;
    const restored: FileId[] = [];
    for (const { file, originalPath } of todo) {
      const targetPath = this.store.pathOf(file);
      // 1) 备份当前（`-回滚前_` 前缀）
      if (this.backup != null && this.store.exists(file)) {
        backups.push(this.backup.backupFile(targetPath, { kind: 'restore' }));
      }
      // 2) 原子覆盖
      try {
        copyFileAtomicSync(originalPath, targetPath);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new ServiceError('WRITE_DENIED', `回滚覆盖失败：${message}`, {
          file,
          originalPath,
          targetPath,
          alreadyRestored: restored,
        });
      }
      restored.push(file);
      // 3) 变更日志（失败不撤销已完成的回滚）
      if (this.changeLog != null) {
        try {
          changeLogRows += this.changeLog.appendRollback(file, targetPath).rows;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          warnings.push(`变更日志写入失败（回滚已完成）：${message}`);
        }
      }
      // 4) 重新加载
      try {
        this.store.reloadOne(file);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        warnings.push(`${file} 回滚完成但重新加载失败：${message}`);
      }
    }
    if (this.backup != null) {
      try {
        this.backup.prune();
      } catch {
        warnings.push('清理旧备份失败（不影响本次回滚）');
      }
    }
    return {
      files: this.store.stats(),
      backups,
      changeLogRows,
      warnings,
    };
  }

  /**
   * 校验原版备份文件的合法性（供 app 启动时提示；不抛错）。
   * 返回无法使用的文件与原因。
   */
  validateOriginals(): { file: FileId; path: string; error: string }[] {
    const problems: { file: FileId; path: string; error: string }[] = [];
    for (const file of ALL_FILE_IDS) {
      const originalPath = this.store.originalPathOf(file);
      if (!originalPath) {
        problems.push({ file, path: '', error: '未配置原版备份目录' });
        continue;
      }
      try {
        const bytes = fs.readFileSync(originalPath);
        if (bytes.length === 0) {
          problems.push({ file, path: originalPath, error: '原版备份文件为空' });
          continue;
        }
        const doc = IniDocument.fromBytes(bytes, originalPath);
        if (doc.sections.length === 0) {
          problems.push({ file, path: originalPath, error: '原版备份文件中没有任何 [段]' });
        }
      } catch {
        problems.push({ file, path: originalPath, error: '原版备份文件不存在或不可读' });
      }
    }
    return problems;
  }
}
