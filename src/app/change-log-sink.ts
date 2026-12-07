/**
 * ChangeLog 镜像：继承 backend-ini 的 ChangeLog（写 工具备份\变更日志.tsv），
 * 在每次追加后把结构化记录同步写入 SQLite change_log。
 *
 * 这样兼容要求同时满足：
 * - 磁盘上仍追加 v1 格式 7 列（UTF-8 / CRLF）——由父类 ChangeLog 负责；
 * - SQLite change_log 得到同样的镜像记录（供 /api/log 与导出）。
 */
import { ChangeLog, type ChangeLogAppendResult, type ChangeLogOptions, type ChangeLogRow } from '../services/ChangeLog.ts';
import type { FileId } from '../types.ts';
import type { ChangeLogRepo } from '../db/repositories.ts';

export interface ChangeLogSinkMeta {
  /** 记录来源：save / clone / import / restore / manual */
  source: string;
}

export class MirroredChangeLog extends ChangeLog {
  #repo: ChangeLogRepo;
  #source: string;

  constructor(options: ChangeLogOptions, repo: ChangeLogRepo, meta: ChangeLogSinkMeta = { source: 'save' }) {
    super(options);
    this.#repo = repo;
    this.#source = meta.source;
  }

  /** 切换后续记录的来源标记（例如导入/回滚流程临时切换） */
  setSource(source: string): void {
    this.#source = source;
  }

  override appendRows(rows: readonly ChangeLogRow[], meta?: readonly { file: FileId | null }[]): ChangeLogAppendResult {
    const result = super.appendRows(rows, meta);
    if (result.rows > 0 && result.items.length > 0) {
      try {
        this.#repo.appendMany(
          result.items.map((item) => ({
            ts: item.ts,
            file: item.file,
            section: item.section,
            field: item.field,
            oldValue: item.oldValue,
            newValue: item.newValue,
            lineNo: item.line,
            source: this.#source,
          }))
        );
      } catch {
        // SQLite 镜像失败不能让已落盘的修改回滚；文件日志仍然是权威记录
      }
    }
    return result;
  }
}
