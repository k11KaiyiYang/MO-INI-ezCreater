/**
 * SQLite 数据库结构（schema）与版本迁移定义。
 *
 * 约束：
 * - 本目录（src/db/**）是唯一允许 import `node:sqlite` 的地方；
 * - 表结构变化时在 MIGRATIONS 末尾追加新版本，禁止修改历史版本的 SQL；
 * - 版本号记录在 PRAGMA user_version。
 */
import type { DatabaseSync } from 'node:sqlite';

/** 当前 schema 版本（PRAGMA user_version） */
export const SCHEMA_VERSION = 4;

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * v1：初始结构。
 * 用户数据全部集中到 data/userdata.db：
 * - meta / settings / ui_state：键值表（settings、ui_state 的 value 为 JSON 文本）；
 * - stars：星标；
 * - field_overrides：字段说明补丁（只存覆盖列，空白列 = 不覆盖）；
 * - review_audit：审核操作审计（前后值 JSON）；
 * - change_log：变更日志镜像（与 工具备份\变更日志.tsv 同步）；
 * - backup_history / import_history / legacy_import：备份、导入、v1 迁移历史。
 */
const MIGRATION_V1_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS settings (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS ui_state (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS stars (
  file TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (file, name)
);
CREATE INDEX IF NOT EXISTS idx_stars_file ON stars(file);

CREATE TABLE IF NOT EXISTS field_overrides (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  desc TEXT,
  example TEXT,
  chapter TEXT,
  default_value TEXT,
  only_types TEXT,
  exclude_types TEXT,
  requires_jumpjet INTEGER,
  required TEXT,
  required_note TEXT,
  value_type_json TEXT,
  applicability_json TEXT,
  dependencies_json TEXT,
  confidence_level TEXT,
  confidence_score REAL,
  review_state TEXT,
  reviewer TEXT,
  reviewed_at TEXT,
  note TEXT,
  updated_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (scope, key)
);

CREATE TABLE IF NOT EXISTS review_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  action TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  note TEXT,
  reviewer TEXT
);
CREATE INDEX IF NOT EXISTS idx_review_audit_field ON review_audit(scope, key);
CREATE INDEX IF NOT EXISTS idx_review_audit_ts ON review_audit(ts);

CREATE TABLE IF NOT EXISTS change_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT '',
  file TEXT NOT NULL,
  section TEXT NOT NULL,
  field TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  line_no INTEGER,
  source TEXT,
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_change_log_ts ON change_log(ts);
CREATE INDEX IF NOT EXISTS idx_change_log_file ON change_log(file);

CREATE TABLE IF NOT EXISTS backup_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT '',
  file TEXT,
  path TEXT NOT NULL,
  bytes INTEGER,
  reason TEXT,
  sha256 TEXT
);
CREATE INDEX IF NOT EXISTS idx_backup_history_ts ON backup_history(ts);
CREATE INDEX IF NOT EXISTS idx_backup_history_file ON backup_history(file);

CREATE TABLE IF NOT EXISTS import_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT '',
  source_path TEXT,
  target_file TEXT,
  backup_path TEXT,
  sha_before TEXT,
  sha_after TEXT,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_import_history_ts ON import_history(ts);

CREATE TABLE IF NOT EXISTS legacy_import (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT '',
  source_path TEXT NOT NULL,
  items INTEGER NOT NULL DEFAULT 0,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_legacy_import_source ON legacy_import(source_path);
`;

/**
 * v2：「我创建的段」手动挂载关系。
 * 用户在页面上把某子段挂到母段之下，仅用于展示分组（例如把克隆出的武器挂到载具下）。
 */
const MIGRATION_V2_SQL = `
CREATE TABLE IF NOT EXISTS created_links (
  child_file TEXT NOT NULL,
  child_name TEXT NOT NULL COLLATE NOCASE,
  parent_file TEXT NOT NULL,
  parent_name TEXT NOT NULL COLLATE NOCASE,
  created_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (child_file, child_name)
);
CREATE INDEX IF NOT EXISTS idx_created_links_parent ON created_links(parent_file, parent_name);
`;

/**
 * v3：字段统一要求（v2.1）覆盖列。
 * requirement_json 存 Requirement 对象（非必填 / X类必填 / 依赖性必填 / X类禁填）；
 * 旧列（only_types/exclude_types/required 等）保留用于兼容导出与旧数据迁移。
 */
const MIGRATION_V3_SQL = `
ALTER TABLE field_overrides ADD COLUMN requirement_json TEXT;
`;

/**
 * v4：自建图标记录（v1.10）。
 * 保存图标创建时的回滚快照（旧字段/CSF/文件状态/标记位置），供「自建内容」删除图标时恢复。
 */
const MIGRATION_V4_SQL = `
CREATE TABLE IF NOT EXISTS created_icons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_file TEXT NOT NULL,
  target_section TEXT NOT NULL COLLATE NOCASE,
  mode TEXT NOT NULL,
  kind TEXT NOT NULL,
  art_section TEXT NOT NULL COLLATE NOCASE,
  pcx TEXT NOT NULL,
  alt_pcx TEXT,
  cn TEXT,
  en TEXT,
  csf_label TEXT,
  created_art_section INTEGER NOT NULL DEFAULT 0,
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_created_icons_target ON created_icons(target_file, target_section);
`;

export const MIGRATIONS: Migration[] = [
  { version: 1, name: 'init', sql: MIGRATION_V1_SQL },
  { version: 2, name: 'created-links', sql: MIGRATION_V2_SQL },
  { version: 3, name: 'field-requirement', sql: MIGRATION_V3_SQL },
  { version: 4, name: 'created-icons', sql: MIGRATION_V4_SQL },
];

/** 打开连接后立即设置的 PRAGMA（WAL/超时/外键） */
export const PRAGMAS: string[] = [
  'PRAGMA journal_mode = WAL',
  'PRAGMA synchronous = NORMAL',
  'PRAGMA foreign_keys = ON',
  'PRAGMA busy_timeout = 5000',
  'PRAGMA temp_store = MEMORY',
];

/** 迁移到最新版本；幂等，可在每次打开时调用。 */
export function applyMigrations(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  let current = Number(row?.user_version ?? 0);
  if (!Number.isFinite(current) || current < 0) current = 0;
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    db.exec('BEGIN');
    try {
      db.exec(migration.sql);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
    current = migration.version;
  }
  return current;
}
