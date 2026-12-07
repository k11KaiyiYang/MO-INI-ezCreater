/**
 * 保存协调（backend-ini 内部工具）
 *
 * 把「有未保存变更的 IniDocument」统一走一遍安全流程：
 *   校验磁盘 sha256（外部改动 → STALE_FILE）→ 自动备份 → 原子写回 → 追加 7 列变更日志 → 清理备份保留份数
 * 供 EditService / CloneService 复用；ImportService / RestoreService 是整文件覆盖，走各自流程。
 */
import type { BackupInfo, FileId, FileStat } from '../types.ts';
import type { ChangeRecord } from '../ini/document.ts';
import { ServiceError } from '../ini/errors.ts';
import type { BackupService } from './BackupService.ts';
import type { ChangeLog } from './ChangeLog.ts';
import type { FileStore } from './FileStore.ts';
import { ALL_FILE_IDS } from './FileStore.ts';

/** 保存前自动备份的默认说明（写入备份文件名） */
export const DEFAULT_SAVE_BACKUP_REASON = '保存';

export interface PersistOptions {
  store: FileStore;
  /** 备份服务；传 null 表示不备份（仅测试用，真实运行必须提供） */
  backup: BackupService | null;
  /** 变更日志；传 null/省略表示不写日志 */
  changeLog?: ChangeLog | null;
  /** 客户端看到的文件 sha256（未提供的文件不校验） */
  expectedSha?: Partial<Record<FileId, string>> | null;
  /** 备份说明；默认「保存」 */
  backupReason?: string;
  /** 是否按保留份数清理备份（默认 true） */
  prune?: boolean;
}

export interface PersistResult {
  files: FileStat[];
  backups: BackupInfo[];
  changeLogRows: number;
  warnings: string[];
}

/** 校验客户端 sha256：与磁盘不一致 → STALE_FILE */
export function validateExpectedSha(store: FileStore, expectedSha?: Partial<Record<FileId, string>> | null): void {
  if (expectedSha == null) return;
  for (const file of ALL_FILE_IDS) {
    const expected = expectedSha[file];
    if (expected == null || expected.length === 0) continue;
    const current = store.sha256(file);
    if (current !== expected) {
      throw new ServiceError('STALE_FILE', '文件已被外部修改，请重新加载', {
        file,
        expectedSha: expected,
        currentSha: current,
      });
    }
  }
}

/**
 * 把指定文件中所有 pendingChanges 落盘。
 * - 先校验 expectedSha（任何外部改动都拒绝保存，绝不覆盖用户手工改动）；
 * - 每个有变更的文件：备份 → 原子写 → 追加日志 → 更新 FileStore 状态；
 * - 变更日志写入失败不会让已落盘的修改回滚，只记 warning（与 v1 行为一致）。
 */
export function persistDirtyDocuments(affected: readonly FileId[], options: PersistOptions): PersistResult {
  const store = options.store;
  const result: PersistResult = { files: [], backups: [], changeLogRows: 0, warnings: [] };
  const ordered = ALL_FILE_IDS.filter((file) => affected.includes(file));
  validateExpectedSha(store, options.expectedSha);

  const records: ChangeRecord[] = [];
  for (const file of ordered) {
    const doc = store.doc(file);
    if (doc == null) continue;
    if (doc.pendingChanges.length === 0) continue;
    if (!store.exists(file)) {
      throw new ServiceError('NOT_FOUND', `${file} 文件不存在，无法保存`, { file });
    }
    if (options.backup != null) {
      try {
        result.backups.push(
          options.backup.backupFile(store.pathOf(file), {
            kind: 'auto',
            note: options.backupReason ?? DEFAULT_SAVE_BACKUP_REASON,
          }),
        );
      } catch (err) {
        if (err instanceof ServiceError) throw err;
        const message = err instanceof Error ? err.message : String(err);
        throw new ServiceError('WRITE_DENIED', `保存前备份失败：${message}`, { file });
      }
    }
    for (const record of doc.pendingChanges) records.push(record);
    const expected = options.expectedSha != null ? options.expectedSha[file] : undefined;
    doc.save({ expectedSha: expected != null && expected.length > 0 ? expected : undefined });
    store.markSaved(file);
  }

  if (records.length > 0 && options.changeLog != null) {
    try {
      const appended = options.changeLog.appendRecords(records);
      result.changeLogRows = appended.rows;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      result.warnings.push(`变更日志写入失败（修改已保存）：${message}`);
    }
  }

  if (options.prune !== false && options.backup != null) {
    try {
      options.backup.prune();
    } catch {
      result.warnings.push('清理旧备份失败（不影响本次保存）');
    }
  }

  result.files = store.stats();
  return result;
}
