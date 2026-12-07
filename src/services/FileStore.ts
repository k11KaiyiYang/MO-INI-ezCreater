/**
 * FileStore —— 两个 ini 文件的加载 / 内存状态 / sha256 / 重载（backend-ini 作用域）
 *
 * 职责边界：
 * - 只做「文件 ↔ IniDocument」与状态缓存，不做备份/日志/索引（由各服务与 app 层组合）；
 * - 所有服务（Edit/Clone/Import/Restore）共享同一个 FileStore，保证内存文档一致；
 * - 文件变更后通过 onChange 回调通知 app 层重建实时索引（SectionIndex / ReferenceIndex）。
 *
 * 文件路径由 app 层给出（游戏根目录下 rulesmo.ini / artmo.ini），本模块不猜测路径。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FileId, FileStat, LoadedFileState } from '../types.ts';
import { IniDocument, computeSha256, detectFileId } from '../ini/document.ts';
import { ServiceError } from '../ini/errors.ts';
import { fileIdToIniName } from './utils.ts';

export type FileChangeReason = 'load' | 'save' | 'import' | 'restore';

export interface FileStoreOptions {
  /** rulesmo.ini 绝对路径 */
  rulesPath: string;
  /** artmo.ini 绝对路径 */
  artPath: string;
  /** 原版 ini 备份目录（<游戏根>\iniviewer\原版ini文件备份），供回滚服务使用 */
  officialBackupDir?: string;
  /** 文件加载/保存/导入/回滚后的回调（app 层用来重建索引） */
  onChange?: (file: FileId, reason: FileChangeReason) => void;
}

export const ALL_FILE_IDS: readonly FileId[] = ['rulesmo', 'artmo'];

export class FileStore {
  readonly rulesPath: string;
  readonly artPath: string;
  readonly officialBackupDir: string;

  private readonly docs: Record<FileId, IniDocument | null> = { rulesmo: null, artmo: null };
  private readonly states: Record<FileId, LoadedFileState | null> = { rulesmo: null, artmo: null };
  private readonly onChange?: (file: FileId, reason: FileChangeReason) => void;

  constructor(options: FileStoreOptions) {
    if (!options || !options.rulesPath || !options.artPath) {
      throw new ServiceError('BAD_REQUEST', 'FileStore 需要 rulesmo.ini 与 artmo.ini 的路径');
    }
    this.rulesPath = path.resolve(options.rulesPath);
    this.artPath = path.resolve(options.artPath);
    this.officialBackupDir =
      options.officialBackupDir != null && options.officialBackupDir.length > 0
        ? path.resolve(options.officialBackupDir)
        : '';
    this.onChange = options.onChange;
  }

  /** rulesmo 文档（未加载返回 null） */
  get rules(): IniDocument | null {
    return this.docs.rulesmo;
  }

  /** artmo 文档（未加载返回 null） */
  get art(): IniDocument | null {
    return this.docs.artmo;
  }

  /** 取文档（未加载返回 null） */
  doc(file: FileId): IniDocument | null {
    return this.docs[file] ?? null;
  }

  /** 取文档；未加载时抛错（服务层在操作前调用） */
  requireDoc(file: FileId): IniDocument {
    const doc = this.doc(file);
    if (doc == null) throw new ServiceError('NOT_FOUND', `${fileIdToIniName(file)} 尚未加载`, { file });
    return doc;
  }

  /** 文件绝对路径 */
  pathOf(file: FileId): string {
    return file === 'artmo' ? this.artPath : this.rulesPath;
  }

  /** 原版备份文件路径（officialBackupDir 未配置时返回空串） */
  originalPathOf(file: FileId): string {
    if (!this.officialBackupDir) return '';
    return path.join(this.officialBackupDir, fileIdToIniName(file));
  }

  /** 磁盘上文件是否存在 */
  exists(file: FileId): boolean {
    try {
      return fs.statSync(this.pathOf(file)).isFile();
    } catch {
      return false;
    }
  }

  /** 磁盘文件当前 SHA-256（不存在返回空串） */
  sha256(file: FileId): string {
    try {
      return computeSha256(fs.readFileSync(this.pathOf(file)));
    } catch {
      return '';
    }
  }

  /** 加载状态快照 */
  loadedState(file: FileId): LoadedFileState | null {
    return this.states[file];
  }

  /** 两个文件的加载状态 */
  loadedStates(): Record<FileId, LoadedFileState | null> {
    return { rulesmo: this.states.rulesmo, artmo: this.states.artmo };
  }

  /** 从磁盘加载两个文件（返回 FileStat[]；缺失文件 exists=false） */
  load(): FileStat[] {
    const result: FileStat[] = [this.loadOne('rulesmo'), this.loadOne('artmo')];
    return result;
  }

  /** 重新从磁盘加载（丢弃内存中的未保存修改） */
  reload(): FileStat[] {
    return this.load();
  }

  /** 读取单个文件并重建状态（供导入/回滚后单独刷新） */
  reloadOne(file: FileId): FileStat {
    return this.loadOne(file);
  }

  /** 文档保存成功后更新状态并通知 app 层 */
  markSaved(file: FileId): FileStat {
    const doc = this.requireDoc(file);
    const state = this.makeLoadedState(file, doc);
    if (state == null) throw new ServiceError('INTERNAL', `${fileIdToIniName(file)} 保存后状态异常`);
    this.states[file] = state;
    this.notify(file, 'save');
    return this.stat(file);
  }

  /** 通知 app 层文件发生变化（例如外部服务自己写盘后） */
  notify(file: FileId, reason: FileChangeReason): void {
    if (this.onChange == null) return;
    try {
      this.onChange(file, reason);
    } catch {
      // app 层回调异常不影响主流程（索引重建失败不应导致保存失败）
    }
  }

  /** 文件统计信息（字节/行数/段数/sha256/mtime） */
  stat(file: FileId): FileStat {
    const filePath = this.pathOf(file);
    const doc = this.doc(file);
    let exists = false;
    let bytes = 0;
    let mtime = '';
    try {
      const st = fs.statSync(filePath);
      exists = st.isFile();
      bytes = st.size;
      mtime = st.mtime.toISOString();
    } catch {
      exists = false;
    }
    return {
      file,
      path: filePath,
      exists,
      bytes,
      lines: doc == null ? 0 : doc.lineCount,
      sections: doc == null ? 0 : doc.sections.length,
      sha256: this.sha256(file),
      mtime,
    };
  }

  /** 两个文件的统计信息 */
  stats(): FileStat[] {
    return [this.stat('rulesmo'), this.stat('artmo')];
  }

  /** 根据路径/文件名识别逻辑文件（rulesmo / artmo / null） */
  fileOfPath(filePath: string): FileId | null {
    return detectFileId(filePath);
  }

  // ---------------------------------------------------------------- 内部

  private loadOne(file: FileId): FileStat {
    const filePath = this.pathOf(file);
    try {
      const doc = IniDocument.load(filePath);
      this.docs[file] = doc;
      this.states[file] = this.makeLoadedState(file, doc);
      this.notify(file, 'load');
    } catch (err) {
      // 文件不存在不算错误（exists=false，供 API 展示）；其它异常继续抛
      if (err instanceof ServiceError && err.code === 'NOT_FOUND') {
        this.docs[file] = null;
        this.states[file] = null;
      } else {
        throw err;
      }
    }
    return this.stat(file);
  }

  private makeLoadedState(file: FileId, doc: IniDocument): LoadedFileState | null {
    const filePath = this.pathOf(file);
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile()) return null;
      return {
        file,
        path: filePath,
        sha256: doc.loadedHash,
        bytes: st.size,
        lines: doc.lineCount,
        loadedAt: new Date().toISOString(),
      };
    } catch {
      return null;
    }
  }
}
