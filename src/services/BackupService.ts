/**
 * BackupService —— 备份目录管理：生成备份、列出备份、按保留份数清理（backend-ini 作用域）
 *
 * 命名约定（与 v1.07 及 AGENTS.md 的留存格式一致）：
 * - 自动/手动备份：`yyyyMMdd-HHmmss-fff_<说明>_<文件名>`；说明为空时退回 v1 格式 `yyyyMMdd-HHmmss-fff_<文件名>`
 *   （说明 = 用户备注；手动备份未填备注时用「手动备份」）
 * - 导入前备份：`yyyyMMdd-HHmmss-fff-导入前_<文件名>`
 * - 回滚前备份：`yyyyMMdd-HHmmss-fff-回滚前_<文件名>`
 * - 同毫秒重名时在时间戳后追加 `-<n>`（与 v1 一致）
 *
 * 清理只删除严格匹配上述命名的程序备份文件，绝不删除用户自己的文件（与 v1 Backup.cs 的安全约束一致）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BackupInfo, FileId } from '../types.ts';
import { ServiceError } from '../ini/errors.ts';
import { detectFileId } from '../ini/document.ts';
import { ensureDir, formatFileTimestamp, sanitizeFilePart } from './utils.ts';

export type BackupKind = 'auto' | 'manual' | 'import' | 'restore';

export interface BackupServiceOptions {
  /** 备份目录（真实运行 = <游戏根>\iniviewer\工具备份；测试 = 临时目录） */
  backupDir: string;
  /** 保留份数（默认 50，<=0 视为 50） */
  retainCount?: number;
  /** 时间源（测试可注入固定时间） */
  now?: () => Date;
}

export interface BackupRequest {
  /** 要备份的文件绝对路径 */
  filePath: string;
  /** 备份种类：auto=保存前自动备份，manual=手动备份，import=导入前，restore=回滚前 */
  kind?: BackupKind;
  /** 说明（自动/手动备份写入文件名；导入/回滚固定使用「导入前」/「回滚前」） */
  note?: string;
}

/** 备份文件名识别正则：只匹配本程序可能生成的名字 */
const BACKUP_NAME_RE =
  /^\d{8}-\d{6}(-\d{3})?(-\d+)?(?:[-_][^\\/]*?)?_(?:rulesmo|artmo)\.ini$/i;

const DEFAULT_RETAIN_COUNT = 50;
const DEFAULT_MANUAL_REASON = '手动备份';

export class BackupService {
  /** 备份目录绝对路径 */
  readonly backupDir: string;
  /** 保留份数 */
  retainCount: number;
  /** 变更日志路径（备份目录下的 变更日志.tsv） */
  readonly changelogPath: string;

  private readonly now: () => Date;

  constructor(options: BackupServiceOptions) {
    if (!options || !options.backupDir) throw new ServiceError('BAD_REQUEST', '备份目录不能为空');
    this.backupDir = path.resolve(options.backupDir);
    const retain = options.retainCount == null ? DEFAULT_RETAIN_COUNT : Math.trunc(options.retainCount);
    this.retainCount = retain > 0 ? retain : DEFAULT_RETAIN_COUNT;
    this.now = options.now == null ? () => new Date() : options.now;
    this.changelogPath = path.join(this.backupDir, '变更日志.tsv');
  }

  /** 判断文件名是否为程序生成的备份名（清理与列表都以此为准） */
  static isAutoBackupName(fileName: string): boolean {
    return BACKUP_NAME_RE.test(fileName);
  }

  /**
   * 备份一个文件到备份目录并返回 BackupInfo。
   * 文件不存在时抛 NOT_FOUND；写入失败抛 WRITE_DENIED。
   */
  backupFile(filePath: string, request?: Omit<BackupRequest, 'filePath'>): BackupInfo {
    if (!filePath) throw new ServiceError('BAD_REQUEST', '未指定要备份的文件');
    const abs = path.resolve(filePath);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      throw new ServiceError('NOT_FOUND', `要备份的文件不存在：${abs}`, { path: abs });
    }
    if (!stat.isFile()) throw new ServiceError('BAD_REQUEST', `要备份的路径不是文件：${abs}`);
    ensureDir(this.backupDir);

    const fileName = path.basename(abs);
    const kind = request?.kind ?? 'auto';
    const stamp = formatFileTimestamp(this.now());
    const suffix = this.buildSuffix(kind, request?.note, fileName);
    let dest = path.join(this.backupDir, stamp + suffix);
    let n = 1;
    while (fs.existsSync(dest)) {
      dest = path.join(this.backupDir, `${stamp}-${n}${suffix}`);
      n += 1;
      if (n > 9999) {
        throw new ServiceError('CONFLICT', `备份文件重名过多，无法生成备份：${fileName}`);
      }
    }
    try {
      fs.copyFileSync(abs, dest, fs.constants.COPYFILE_EXCL);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ServiceError('WRITE_DENIED', `备份文件失败：${message}`, { source: abs, dest });
    }
    const info = this.readBackupInfo(dest);
    if (info == null) throw new ServiceError('INTERNAL', `备份已写入但无法读取：${dest}`);
    return info;
  }

  /**
   * 列出备份文件（默认全部，按修改时间倒序；newest first）。
   * 只返回程序命名格式的备份，不会把目录里的其它文件当成备份。
   */
  listBackups(options?: { file?: FileId | null; limit?: number }): BackupInfo[] {
    const fileFilter = options?.file ?? null;
    const limit = options?.limit != null && options.limit > 0 ? Math.trunc(options.limit) : Number.MAX_SAFE_INTEGER;
    const items: BackupInfo[] = [];
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.backupDir);
    } catch {
      return items;
    }
    for (const name of names) {
      if (!BACKUP_NAME_RE.test(name)) continue;
      const info = this.readBackupInfo(path.join(this.backupDir, name));
      if (info == null) continue;
      if (fileFilter != null && info.file !== fileFilter) continue;
      items.push(info);
    }
    items.sort((a, b) => {
      const ta = Date.parse(a.mtime) || 0;
      const tb = Date.parse(b.mtime) || 0;
      if (ta !== tb) return tb - ta;
      return b.name < a.name ? -1 : b.name > a.name ? 1 : 0;
    });
    return items.slice(0, limit);
  }

  /** 按保留份数清理最旧的程序备份；返回删除数量 */
  prune(): number {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.backupDir);
    } catch {
      return 0;
    }
    const candidates: { path: string; name: string; mtime: number }[] = [];
    for (const name of names) {
      if (!BACKUP_NAME_RE.test(name)) continue;
      const full = path.join(this.backupDir, name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      candidates.push({ path: full, name, mtime: stat.mtimeMs });
    }
    if (candidates.length <= this.retainCount) return 0;
    candidates.sort((a, b) => {
      if (a.mtime !== b.mtime) return b.mtime - a.mtime;
      return b.name < a.name ? -1 : b.name > a.name ? 1 : 0;
    });
    let removed = 0;
    for (let i = this.retainCount; i < candidates.length; i++) {
      try {
        fs.unlinkSync(candidates[i].path);
        removed += 1;
      } catch {
        // 单个文件删除失败忽略（可能被杀毒软件占用）
      }
    }
    return removed;
  }

  /** 生成文件名后缀（含前导下划线/连接符） */
  private buildSuffix(kind: BackupKind, note: string | null | undefined, fileName: string): string {
    if (kind === 'import') return `-导入前_${fileName}`;
    if (kind === 'restore') return `-回滚前_${fileName}`;
    let reason = sanitizeFilePart(note);
    if (reason.length === 0 && kind === 'manual') reason = DEFAULT_MANUAL_REASON;
    if (reason.length === 0) return `_${fileName}`;
    return `_${reason}_${fileName}`;
  }

  /** 读取备份文件信息（不存在/非法返回 null） */
  private readBackupInfo(fullPath: string): BackupInfo | null {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      return null;
    }
    if (!stat.isFile()) return null;
    const name = path.basename(fullPath);
    return {
      name,
      path: fullPath,
      bytes: stat.size,
      mtime: stat.mtime.toISOString(),
      reason: this.parseReason(name),
      file: detectFileId(name),
    };
  }

  /** 从备份文件名解析说明（列表展示用） */
  private parseReason(name: string): string {
    const base = name.replace(/_(rulesmo|artmo)\.ini$/i, '');
    const importMatch = /^\d{8}-\d{6}(?:-\d+)?-导入前$/.exec(base);
    if (importMatch != null) return '导入前';
    const restoreMatch = /^\d{8}-\d{6}(?:-\d+)?-回滚前$/.exec(base);
    if (restoreMatch != null) return '回滚前';
    const withReason = /^\d{8}-\d{6}(?:-\d{3})?(?:-\d+)?_(.+)$/.exec(base);
    if (withReason != null) return withReason[1];
    return '自动备份';
  }
}
