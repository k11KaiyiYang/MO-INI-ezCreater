/**
 * 数据库打开 / 初始化 / 迁移入口。
 * 只有本目录允许 import `node:sqlite`；外部（src/app、src/server、tests）一律经此模块。
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { applyMigrations, PRAGMAS, SCHEMA_VERSION } from './schema.ts';
import { createRepositories, type Repositories } from './repositories.ts';
import { migrateLegacyData, type LegacyImportResult } from './legacy.ts';

export interface OpenDatabaseOptions {
  /** 数据库文件路径；':memory:' 表示内存库（测试用） */
  dbPath: string;
  /** v1 数据目录（%APPDATA%\INI快速编辑器）；null/undefined 表示不迁移 */
  legacyDir?: string | null;
  /** 是否执行 v1 数据迁移（默认 true） */
  migrateLegacy?: boolean;
  /** v1 迁移细节 */
  legacy?: {
    /**
     * true 时 config.ini 的 GameRoot/BackupDir 不迁移（本次运行已显式指定 --root/--backup-dir），
     * 其它项（BackupKeep 等）照常迁移。
     */
    preserveRootSettings?: boolean;
  };
}

export interface DatabaseHandle {
  /** 底层连接（仅 src/app 组装层需要事务时使用，其他模块请用 repos） */
  db: DatabaseSync;
  repos: Repositories;
  dbPath: string;
  schemaVersion: number;
  legacy: LegacyImportResult;
  close(): void;
}

export const MEMORY_DB_PATH = ':memory:';

/**
 * 打开（或创建）userdata.db：建目录 → 打开 → PRAGMA → 迁移 schema → v1 数据迁移。
 * 失败时抛出带中文说明的 Error（由 src/app 包装成 AppError）。
 */
export function openDatabase(options: OpenDatabaseOptions): DatabaseHandle {
  const dbPath = options.dbPath;
  if (!dbPath) throw new Error('数据库路径不能为空');
  const isMemory = dbPath === MEMORY_DB_PATH;
  if (!isMemory) {
    const dir = path.dirname(path.resolve(dbPath));
    try {
      mkdirSync(dir, { recursive: true });
    } catch (err) {
      throw new Error(`无法创建数据目录：${dir}；${(err as Error).message}`);
    }
  }
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath);
  } catch (err) {
    throw new Error(`无法打开用户数据库：${dbPath}；${(err as Error).message}`);
  }
  try {
    for (const pragma of PRAGMAS) {
      try {
        db.exec(pragma);
      } catch {
        // 个别文件系统（只读/网络盘）不支持 WAL 时继续，SQLite 会退回默认日志模式
      }
    }
    const schemaVersion = applyMigrations(db);
    const repos = createRepositories(db);
    if (repos.meta.get('schema_version') !== String(schemaVersion)) {
      repos.meta.set('schema_version', String(schemaVersion));
    }
    if (!repos.meta.get('created_at')) {
      repos.meta.set('created_at', new Date().toISOString());
    }
    let legacy: LegacyImportResult = { dir: '', imports: [], skipped: [], warnings: [] };
    if (options.migrateLegacy !== false && options.legacyDir) {
      legacy = migrateLegacyData(db, repos, options.legacyDir, {
        preserveRootSettings: options.legacy?.preserveRootSettings === true,
      });
    }
    return {
      db,
      repos,
      dbPath,
      schemaVersion,
      legacy,
      close() {
        try {
          db.close();
        } catch {
          /* ignore */
        }
      },
    };
  } catch (err) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    throw err;
  }
}

export { SCHEMA_VERSION };
