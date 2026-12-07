/**
 * ChangeLog —— 变更日志（backend-ini 作用域）
 *
 * 写 `iniviewer\工具备份\变更日志.tsv`：7 列、Tab 分隔、UTF-8 无 BOM、CRLF、追加写；
 * 文件不存在或为空时先写表头。格式与 v1.07 Backup.cs / AGENTS.md 完全一致：
 *   时间	文件	段	字段	旧值	新值	行号
 *
 * 每次追加同时返回结构化记录（ChangeLogItem[]），供 server-db 镜像写入 SQLite change_log；
 * 整文件操作（导入/回滚）按 v1 约定使用 `(整文件)` / `导入 INI` / `回滚为原版` 等占位值，
 * 行号列写 `-`，结构化记录里 line = -1。
 */
import * as fs from 'node:fs';
import type { ChangeLogItem, FileId } from '../types.ts';
import type { ChangeRecord } from '../ini/document.ts';
import { detectFileId } from '../ini/document.ts';
import { ServiceError } from '../ini/errors.ts';
import { ensureParentDir, formatDateTime, sanitizeCell } from './utils.ts';
import * as path from 'node:path';

/** 变更日志表头 */
export const CHANGE_LOG_HEADER = '时间\t文件\t段\t字段\t旧值\t新值\t行号';

/** 一条日志行（写盘前的中间结构；line 为 null 时写 '-'） */
export interface ChangeLogRow {
  ts: string;
  file: string;
  section: string;
  field: string;
  oldValue: string;
  newValue: string;
  line: number | null;
}

/** 追加结果：items 供 SQLite 镜像；rows 为新增行数 */
export interface ChangeLogAppendResult {
  items: ChangeLogItem[];
  rows: number;
}

export interface ChangeLogOptions {
  /** 变更日志绝对路径（默认 <备份目录>\变更日志.tsv） */
  path: string;
  /** 时间源（测试可注入固定时间） */
  now?: () => Date;
}

export class ChangeLog {
  /** 变更日志绝对路径 */
  readonly path: string;

  private readonly now: () => Date;

  constructor(options: ChangeLogOptions) {
    if (!options || !options.path) throw new ServiceError('BAD_REQUEST', '变更日志路径不能为空');
    this.path = path.resolve(options.path);
    this.now = options.now == null ? () => new Date() : options.now;
  }

  /** 追加一般字段变更记录（来自 IniDocument.pendingChanges） */
  appendRecords(records: readonly ChangeRecord[]): ChangeLogAppendResult {
    const rows: ChangeLogRow[] = [];
    for (const record of records) {
      if (record == null) continue;
      rows.push({
        ts: '',
        file: record.fileName,
        section: record.section,
        field: record.key,
        oldValue: record.oldValue,
        newValue: record.newValue,
        line: record.line,
      });
    }
    return this.appendRows(rows, records);
  }

  /** 追加导入记录（与 v1 AppState.cs AppendImportLog 一致的占位列） */
  appendImport(targetFile: FileId, targetPath: string, sourcePath: string): ChangeLogAppendResult {
    const row: ChangeLogRow = {
      ts: '',
      file: path.basename(targetPath),
      section: '(整文件)',
      field: '导入 INI',
      oldValue: '原内容',
      newValue: `来源=${sourcePath}`,
      line: null,
    };
    return this.appendRows([row], [{ file: targetFile }]);
  }

  /** 追加回滚记录（与 v1 Program.cs AppendRollbackLog 一致的占位列） */
  appendRollback(targetFile: FileId, targetPath: string): ChangeLogAppendResult {
    const row: ChangeLogRow = {
      ts: '',
      file: path.basename(targetPath),
      section: '(整文件)',
      field: '回滚为原版',
      oldValue: '当前版本',
      newValue: '原版备份',
      line: null,
    };
    return this.appendRows([row], [{ file: targetFile }]);
  }

  /**
   * 低层追加：rows 数量与 meta 一一对应（meta 提供结构化记录里的 file FileId）。
   * ts 为空的行自动填充当前时间。
   */
  appendRows(rows: readonly ChangeLogRow[], meta?: readonly { file: FileId | null }[]): ChangeLogAppendResult {
    if (rows.length === 0) return { items: [], rows: 0 };
    const ts = formatDateTime(this.now());
    const cells: string[] = [];
    const items: ChangeLogItem[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const time = row.ts && row.ts.length > 0 ? row.ts : ts;
      const lineText = row.line == null || row.line < 0 ? '-' : String(row.line);
      const cleaned: string[] = [
        sanitizeCell(time),
        sanitizeCell(row.file),
        sanitizeCell(row.section),
        sanitizeCell(row.field),
        sanitizeCell(row.oldValue),
        sanitizeCell(row.newValue),
        sanitizeCell(lineText),
      ];
      cells.push(cleaned.join('\t'));
      const fromMeta = meta != null && i < meta.length ? meta[i].file : detectFileId(row.file);
      items.push({
        ts: time,
        file: fromMeta == null ? detectFileId(row.file) ?? 'rulesmo' : fromMeta,
        section: row.section,
        field: row.field,
        oldValue: row.oldValue,
        newValue: row.newValue,
        line: row.line == null ? -1 : row.line,
      });
    }

    let needHeader = false;
    try {
      const stat = fs.statSync(this.path);
      needHeader = !stat.isFile() || stat.size === 0;
    } catch {
      needHeader = true;
    }
    let text = '';
    if (needHeader) text += CHANGE_LOG_HEADER + '\r\n';
    for (const c of cells) text += c + '\r\n';

    try {
      ensureParentDir(this.path);
      fs.appendFileSync(this.path, text, { encoding: 'utf8' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ServiceError('WRITE_DENIED', `写变更日志失败：${message}`, { path: this.path });
    }
    return { items, rows: rows.length };
  }

  /** 读取全部日志行（简单解析，主要供自测/无数据库时的回退展示；不做转义处理） */
  readRows(limit = 200, offset = 0): ChangeLogRow[] {
    let text = '';
    try {
      text = fs.readFileSync(this.path, 'utf8');
    } catch {
      return [];
    }
    const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const rows: ChangeLogRow[] = [];
    for (let i = 1; i < lines.length; i++) {
      // 跳过表头（第 0 行）
      if (lines[i].length === 0) continue;
      const cells = lines[i].split('\t');
      const lineRaw = cells[6] ?? '';
      rows.push({
        ts: cells[0] ?? '',
        file: cells[1] ?? '',
        section: cells[2] ?? '',
        field: cells[3] ?? '',
        oldValue: cells[4] ?? '',
        newValue: cells[5] ?? '',
        line: lineRaw === '-' ? null : Number.parseInt(lineRaw, 10),
      });
    }
    return rows.slice(offset, offset + limit);
  }
}
