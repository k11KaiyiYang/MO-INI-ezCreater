/**
 * SQLite 仓储层（repositories）：所有表只在这里用参数化 SQL 访问。
 *
 * - 只有 src/db/** 允许 import `node:sqlite`（本文件仅 type import，运行时被擦除）。
 * - 行数据统一转成 camelCase 接口，供 src/app 组装层使用。
 */
import type { DatabaseSync } from 'node:sqlite';
import type {
  Applicability,
  BackupInfo,
  ChangeLogItem,
  ConfidenceLevel,
  CreatedIcon,
  CreatedIconRecord,
  CreatedLink,
  DependencyRef,
  FileId,
  Requirement,
  Settings,
  ValueType,
} from '../types.ts';
import { decodeValue, encodeValue, formatLocalStamp, nowIso, normalizeFileId, parseJsonSafe } from './util.ts';

// ============================================================
// 1) meta
// ============================================================

export class MetaRepo {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  get(key: string, fallback = ''): string {
    const row = this.#db.prepare('SELECT v FROM meta WHERE k = ?').get(key) as { v?: string } | undefined;
    return row?.v ?? fallback;
  }

  set(key: string, value: string): void {
    this.#db
      .prepare('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(key, String(value));
  }

  remove(key: string): void {
    this.#db.prepare('DELETE FROM meta WHERE k = ?').run(key);
  }

  getJson<T = unknown>(key: string, fallback: T | null = null): T | null {
    const parsed = parseJsonSafe<T>(this.get(key, ''));
    return parsed === null ? fallback : parsed;
  }

  setJson(key: string, value: unknown): void {
    this.set(key, JSON.stringify(value));
  }

  all(): Record<string, string> {
    const rows = this.#db.prepare('SELECT k, v FROM meta ORDER BY k').all() as { k: string; v: string }[];
    const out: Record<string, string> = {};
    for (const row of rows) out[row.k] = row.v;
    return out;
  }
}

// ============================================================
// 2) settings
// ============================================================

export const SETTINGS_DEFAULTS: Settings = {
  gameRoot: '',
  backupDir: '',
  retainCount: 50,
  port: 721,
  autoOpenBrowser: true,
  lastOpenedTabs: '',
};

const SETTINGS_KEYS = Object.keys(SETTINGS_DEFAULTS) as (keyof Settings)[];

function coerceSetting(key: keyof Settings, value: unknown): string | number | boolean {
  switch (key) {
    case 'retainCount': {
      const n = Number(value);
      return Number.isFinite(n) ? Math.min(999, Math.max(1, Math.trunc(n))) : SETTINGS_DEFAULTS.retainCount;
    }
    case 'port': {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 && n <= 65535 ? Math.trunc(n) : SETTINGS_DEFAULTS.port;
    }
    case 'autoOpenBrowser':
      if (typeof value === 'boolean') return value;
      return String(value) === '1' || String(value).toLowerCase() === 'true';
    default:
      return value == null ? '' : String(value);
  }
}

export class SettingsRepo {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  /** 读取完整设置（缺省项用默认值补齐） */
  get(): Settings {
    const rows = this.#db.prepare('SELECT k, v FROM settings').all() as { k: string; v: string }[];
    const raw: Record<string, unknown> = {};
    for (const row of rows) raw[row.k] = decodeValue(row.v);
    const out: Settings = { ...SETTINGS_DEFAULTS };
    for (const key of SETTINGS_KEYS) {
      if (Object.prototype.hasOwnProperty.call(raw, key)) {
        (out as unknown as Record<string, unknown>)[key] = coerceSetting(key, raw[key]);
      }
    }
    return out;
  }

  /** 只写传入的字段（未知字段忽略），返回写入后的完整设置 */
  set(partial: Partial<Settings>): Settings {
    const stmt = this.#db.prepare(
      'INSERT INTO settings(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'
    );
    for (const key of SETTINGS_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(partial, key)) continue;
      const value = (partial as Record<string, unknown>)[key];
      if (value === undefined) continue;
      stmt.run(key, encodeValue(coerceSetting(key, value)));
    }
    return this.get();
  }

  /** 覆盖全部设置（PUT /api/settings 的完整语义入口） */
  replace(next: Settings): Settings {
    return this.set(next);
  }

  has(key: keyof Settings): boolean {
    const row = this.#db.prepare('SELECT 1 AS x FROM settings WHERE k = ?').get(key) as { x?: number } | undefined;
    return row != null;
  }

  /** 该设置键是否已显式存过（供 v1 迁移判断；接受任意字符串键） */
  hasSetting(key: string): boolean {
    const row = this.#db.prepare('SELECT 1 AS x FROM settings WHERE k = ?').get(key) as { x?: number } | undefined;
    return row != null;
  }
}

// ============================================================
// 3) ui_state
// ============================================================

export class UiStateRepo {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  /** 全部界面记忆（值尽量按 JSON 解析，旧 v1 迁移值为普通字符串） */
  getObject(): Record<string, unknown> {
    const rows = this.#db.prepare('SELECT k, v FROM ui_state ORDER BY rowid').all() as { k: string; v: string }[];
    const out: Record<string, unknown> = {};
    for (const row of rows) out[row.k] = decodeValue(row.v);
    return out;
  }

  get(key: string): unknown {
    const row = this.#db.prepare('SELECT v FROM ui_state WHERE k = ?').get(key) as { v?: string } | undefined;
    if (row == null) return undefined;
    return decodeValue(row.v ?? '');
  }

  set(key: string, value: unknown): void {
    this.#db
      .prepare('INSERT INTO ui_state(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(key, encodeValue(value));
  }

  /** 合并写入（支持前端整体提交或增量提交） */
  merge(obj: Record<string, unknown>): void {
    this.#db.exec('BEGIN');
    try {
      for (const [key, value] of Object.entries(obj)) this.set(key, value);
      this.#db.exec('COMMIT');
    } catch (err) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  remove(key: string): void {
    this.#db.prepare('DELETE FROM ui_state WHERE k = ?').run(key);
  }

  clear(): void {
    this.#db.prepare('DELETE FROM ui_state').run();
  }
}

// ============================================================
// 4) stars
// ============================================================

export class StarsRepo {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  /** 星标列表（保持加入顺序）；file 不合法时返回空数组 */
  list(file: FileId): string[] {
    const rows = this.#db
      .prepare('SELECT name FROM stars WHERE file = ? ORDER BY rowid')
      .all(file) as { name: string }[];
    return rows.map((r) => r.name);
  }

  all(): { rulesmo: string[]; artmo: string[] } {
    return { rulesmo: this.list('rulesmo'), artmo: this.list('artmo') };
  }

  isStarred(file: FileId, name: string): boolean {
    if (!name) return false;
    const row = this.#db
      .prepare('SELECT 1 AS x FROM stars WHERE file = ? AND name COLLATE NOCASE = ? LIMIT 1')
      .get(file, name) as { x?: number } | undefined;
    return row != null;
  }

  /** 设置星标（name 大小写不敏感去重）；返回最终是否星标 */
  set(file: FileId, name: string, starred: boolean): boolean {
    const trimmed = String(name ?? '').trim();
    const fileId = normalizeFileId(file);
    if (fileId == null) throw new Error(`无效的文件标识：${String(file)}`);
    if (!trimmed) throw new Error('段名不能为空');
    this.#db.exec('BEGIN');
    try {
      this.#db
        .prepare('DELETE FROM stars WHERE file = ? AND name COLLATE NOCASE = ?')
        .run(fileId, trimmed);
      if (starred) {
        this.#db
          .prepare('INSERT INTO stars(file, name, created_at) VALUES(?, ?, ?)')
          .run(fileId, trimmed, nowIso());
      }
      this.#db.exec('COMMIT');
    } catch (err) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
    return starred;
  }

  /** v1 星标文件迁移用：按 (file,name) 去重插入 */
  addLegacy(file: FileId, name: string, createdAt = nowIso()): boolean {
    const fileId = normalizeFileId(file);
    const trimmed = String(name ?? '').trim();
    if (fileId == null || !trimmed) return false;
    const exists = this.isStarred(fileId, trimmed);
    if (exists) return false;
    this.#db
      .prepare('INSERT INTO stars(file, name, created_at) VALUES(?, ?, ?)')
      .run(fileId, trimmed, createdAt);
    return true;
  }

  removeFile(file: FileId): void {
    this.#db.prepare('DELETE FROM stars WHERE file = ?').run(file);
  }

  count(): number {
    const row = this.#db.prepare('SELECT COUNT(*) AS n FROM stars').get() as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }
}

// ============================================================
// 4.5) created_links（「我创建的段」手动挂载关系）
// ============================================================

/** 自建图标仓储（v1.10）：列表只暴露 CreatedIcon，删除时用 getRecord 取回快照。 */
export class CreatedIconRepo {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  private toIcon(row: Record<string, unknown>): CreatedIcon {
    return {
      id: Number(row.id),
      targetFile: row.target_file as FileId,
      targetSection: String(row.target_section),
      mode: row.mode === 'sidebar' ? 'sidebar' : 'artmo',
      kind: row.kind === 'SidebarPCX' ? 'SidebarPCX' : row.kind === 'AltCameoPCX' ? 'AltCameoPCX' : 'CameoPCX',
      artSection: String(row.art_section),
      pcx: String(row.pcx),
      altPcx: String(row.alt_pcx ?? ''),
      cn: String(row.cn ?? ''),
      en: String(row.en ?? ''),
      csfLabel: String(row.csf_label ?? ''),
      createdArtSection: Number(row.created_art_section) !== 0,
      createdAt: String(row.created_at ?? ''),
    };
  }

  list(): CreatedIcon[] {
    const rows = this.#db
      .prepare('SELECT * FROM created_icons ORDER BY id ASC')
      .all() as Record<string, unknown>[];
    return rows.map((row) => this.toIcon(row));
  }

  /** 按目标段查找（用于成段删除时清理关联图标） */
  listByTargets(refs: { file: FileId; name: string }[]): CreatedIconRecord[] {
    const result: CreatedIconRecord[] = [];
    for (const ref of refs) {
      const rows = this.#db
        .prepare('SELECT * FROM created_icons WHERE target_file = ? AND target_section COLLATE NOCASE = ?')
        .all(ref.file, ref.name) as Record<string, unknown>[];
      for (const row of rows) result.push(this.toRecord(row));
    }
    return result;
  }

  getRecord(id: number): CreatedIconRecord | null {
    const row = this.#db.prepare('SELECT * FROM created_icons WHERE id = ?').get(Math.trunc(id)) as Record<string, unknown> | undefined;
    return row ? this.toRecord(row) : null;
  }

  private toRecord(row: Record<string, unknown>): CreatedIconRecord {
    const icon = this.toIcon(row);
    let snapshot = {} as CreatedIconRecord['snapshot'];
    try {
      snapshot = JSON.parse(String(row.snapshot_json ?? '{}')) as CreatedIconRecord['snapshot'];
    } catch {
      snapshot = {} as CreatedIconRecord['snapshot'];
    }
    return { ...icon, snapshot };
  }

  insert(record: CreatedIconRecord): number {
    const info = this.#db
      .prepare(
        `INSERT INTO created_icons(target_file, target_section, mode, kind, art_section, pcx, alt_pcx, cn, en, csf_label, created_art_section, snapshot_json, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.targetFile,
        record.targetSection,
        record.mode,
        record.kind,
        record.artSection,
        record.pcx,
        record.altPcx,
        record.cn,
        record.en,
        record.csfLabel,
        record.createdArtSection ? 1 : 0,
        JSON.stringify(record.snapshot),
        record.createdAt
      );
    return Number(info.lastInsertRowid);
  }

  remove(id: number): boolean {
    const info = this.#db.prepare('DELETE FROM created_icons WHERE id = ?').run(Math.trunc(id));
    return Number(info.changes) > 0;
  }

  /** 同一目标段 + 图标字段的旧登记（重新保存图标时替换，避免快照链错乱） */
  removeByTarget(targetFile: FileId, targetSection: string, kind: string): number {
    const info = this.#db
      .prepare('DELETE FROM created_icons WHERE target_file = ? AND target_section COLLATE NOCASE = ? AND kind = ?')
      .run(targetFile, targetSection, kind);
    return Number(info.changes);
  }

  removeMany(ids: number[]): number {
    let count = 0;
    this.#db.exec('BEGIN');
    try {
      for (const id of ids) count += this.remove(id) ? 1 : 0;
      this.#db.exec('COMMIT');
    } catch (err) {
      try { this.#db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return count;
  }
}

export class CreatedLinkRepo {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  list(): CreatedLink[] {
    const rows = this.#db
      .prepare(
        'SELECT child_file, child_name, parent_file, parent_name, created_at FROM created_links ORDER BY rowid'
      )
      .all() as {
      child_file: string;
      child_name: string;
      parent_file: string;
      parent_name: string;
      created_at: string;
    }[];
    return rows
      .filter((row) => (row.child_file === 'rulesmo' || row.child_file === 'artmo') && (row.parent_file === 'rulesmo' || row.parent_file === 'artmo'))
      .map((row) => ({
        childFile: row.child_file as FileId,
        childName: row.child_name,
        parentFile: row.parent_file as FileId,
        parentName: row.parent_name,
        createdAt: row.created_at,
      }));
  }

  /** 设置/更新挂载；同一 child 只保留一条 */
  set(child: { file: FileId; name: string }, parent: { file: FileId; name: string }): CreatedLink {
    const childName = String(child?.name ?? '').trim();
    const parentName = String(parent?.name ?? '').trim();
    if (normalizeFileId(child?.file) == null) throw new Error(`无效的文件标识：${String(child?.file)}`);
    if (normalizeFileId(parent?.file) == null) throw new Error(`无效的文件标识：${String(parent?.file)}`);
    if (!childName || !parentName) throw new Error('子段/母段名不能为空');
    if (child.file === parent.file && childName.toLowerCase() === parentName.toLowerCase()) {
      throw new Error('不能把段挂载到它自己下面');
    }
    const createdAt = nowIso();
    this.#db
      .prepare(
        `INSERT INTO created_links(child_file, child_name, parent_file, parent_name, created_at)
         VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(child_file, child_name) DO UPDATE SET
           parent_file = excluded.parent_file,
           parent_name = excluded.parent_name,
           created_at = excluded.created_at`
      )
      .run(child.file, childName, parent.file, parentName, createdAt);
    return { childFile: child.file, childName, parentFile: parent.file, parentName, createdAt };
  }

  remove(child: { file: FileId; name: string }): boolean {
    const info = this.#db
      .prepare('DELETE FROM created_links WHERE child_file = ? AND child_name COLLATE NOCASE = ?')
      .run(child.file, String(child?.name ?? '').trim());
    return Number(info.changes) > 0;
  }
}

// ============================================================
// 5) field_overrides（字段说明补丁 / 审核覆盖）
// ============================================================

export interface FieldOverrideRow {
  scope: string;
  key: string;
  /** null = 不覆盖；'' = 显式清空 */
  desc: string | null;
  example: string | null;
  chapter: string | null;
  defaultValue: string | null;
  onlyTypes: string | null;
  excludeTypes: string | null;
  /** null = 不覆盖 */
  requiresJumpjet: boolean | null;
  required: string | null;
  requiredNote: string | null;
  valueType: ValueType | null;
  applicability: Applicability | null;
  /** v2.1 统一要求覆盖（null=不覆盖） */
  requirement: Requirement | null;
  dependencies: DependencyRef[] | null;
  confidenceLevel: ConfidenceLevel | null;
  confidenceScore: number | null;
  reviewState: string | null;
  reviewer: string | null;
  reviewedAt: string | null;
  note: string | null;
  updatedAt: string;
}

/** 覆盖写入用：只传需要改的列；显式 null 表示清空该覆盖 */
export interface FieldOverrideInput {
  scope: string;
  key: string;
  desc?: string | null;
  example?: string | null;
  chapter?: string | null;
  defaultValue?: string | null;
  onlyTypes?: string | null;
  excludeTypes?: string | null;
  requiresJumpjet?: boolean | null;
  required?: string | null;
  requiredNote?: string | null;
  valueType?: ValueType | null;
  applicability?: Applicability | null;
  requirement?: Requirement | null;
  dependencies?: DependencyRef[] | null;
  confidenceLevel?: ConfidenceLevel | null;
  confidenceScore?: number | null;
  reviewState?: string | null;
  reviewer?: string | null;
  reviewedAt?: string | null;
  note?: string | null;
}

interface RawOverrideRow {
  scope: string;
  key: string;
  desc: string | null;
  example: string | null;
  chapter: string | null;
  default_value: string | null;
  only_types: string | null;
  exclude_types: string | null;
  requires_jumpjet: number | null;
  required: string | null;
  required_note: string | null;
  value_type_json: string | null;
  applicability_json: string | null;
  requirement_json: string | null;
  dependencies_json: string | null;
  confidence_level: string | null;
  confidence_score: number | null;
  review_state: string | null;
  reviewer: string | null;
  reviewed_at: string | null;
  note: string | null;
  updated_at: string;
}

function boolOrNull(v: number | null | undefined): boolean | null {
  if (v == null) return null;
  return Number(v) !== 0;
}

function rowToOverride(row: RawOverrideRow): FieldOverrideRow {
  return {
    scope: row.scope,
    key: row.key,
    desc: row.desc,
    example: row.example,
    chapter: row.chapter,
    defaultValue: row.default_value,
    onlyTypes: row.only_types,
    excludeTypes: row.exclude_types,
    requiresJumpjet: boolOrNull(row.requires_jumpjet),
    required: row.required,
    requiredNote: row.required_note,
    valueType: parseJsonSafe<ValueType>(row.value_type_json),
    applicability: parseJsonSafe<Applicability>(row.applicability_json),
    requirement: parseJsonSafe<Requirement>(row.requirement_json),
    dependencies: parseJsonSafe<DependencyRef[]>(row.dependencies_json),
    confidenceLevel: (row.confidence_level as ConfidenceLevel | null) ?? null,
    confidenceScore: row.confidence_score == null ? null : Number(row.confidence_score),
    reviewState: row.review_state,
    reviewer: row.reviewer,
    reviewedAt: row.reviewed_at,
    note: row.note,
    updatedAt: row.updated_at,
  };
}

const OVERRIDE_COLUMNS = [
  'scope',
  'key',
  'desc',
  'example',
  'chapter',
  'default_value',
  'only_types',
  'exclude_types',
  'requires_jumpjet',
  'required',
  'required_note',
  'value_type_json',
  'applicability_json',
  'requirement_json',
  'dependencies_json',
  'confidence_level',
  'confidence_score',
  'review_state',
  'reviewer',
  'reviewed_at',
  'note',
  'updated_at',
] as const;

export class FieldOverrideRepo {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  get(scope: string, key: string): FieldOverrideRow | null {
    const row = this.#db
      .prepare('SELECT * FROM field_overrides WHERE scope = ? AND key = ?')
      .get(scope, key) as RawOverrideRow | undefined;
    return row ? rowToOverride(row) : null;
  }

  all(): FieldOverrideRow[] {
    const rows = this.#db
      .prepare('SELECT * FROM field_overrides ORDER BY scope, key')
      .all() as RawOverrideRow[];
    return rows.map(rowToOverride);
  }

  count(): number {
    const row = this.#db.prepare('SELECT COUNT(*) AS n FROM field_overrides').get() as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /** 写覆盖（读-合并-写；只改传入的列） */
  upsert(input: FieldOverrideInput): FieldOverrideRow {
    const scope = String(input.scope ?? '').trim();
    const key = String(input.key ?? '').trim();
    if (!scope || !key) throw new Error('field_overrides 需要非空 scope 与 key');
    const current = this.get(scope, key);
    const next: FieldOverrideRow = {
      scope,
      key,
      desc: current?.desc ?? null,
      example: current?.example ?? null,
      chapter: current?.chapter ?? null,
      defaultValue: current?.defaultValue ?? null,
      onlyTypes: current?.onlyTypes ?? null,
      excludeTypes: current?.excludeTypes ?? null,
      requiresJumpjet: current?.requiresJumpjet ?? null,
      required: current?.required ?? null,
      requiredNote: current?.requiredNote ?? null,
      valueType: current?.valueType ?? null,
      applicability: current?.applicability ?? null,
      requirement: current?.requirement ?? null,
      dependencies: current?.dependencies ?? null,
      confidenceLevel: current?.confidenceLevel ?? null,
      confidenceScore: current?.confidenceScore ?? null,
      reviewState: current?.reviewState ?? null,
      reviewer: current?.reviewer ?? null,
      reviewedAt: current?.reviewedAt ?? null,
      note: current?.note ?? null,
      updatedAt: nowIso(),
    };
    const assign = <K extends keyof FieldOverrideRow>(k: K, v: FieldOverrideRow[K]) => {
      next[k] = v;
    };
    if ('desc' in input) assign('desc', input.desc ?? null);
    if ('example' in input) assign('example', input.example ?? null);
    if ('chapter' in input) assign('chapter', input.chapter ?? null);
    if ('defaultValue' in input) assign('defaultValue', input.defaultValue ?? null);
    if ('onlyTypes' in input) assign('onlyTypes', input.onlyTypes ?? null);
    if ('excludeTypes' in input) assign('excludeTypes', input.excludeTypes ?? null);
    if ('requiresJumpjet' in input) assign('requiresJumpjet', input.requiresJumpjet ?? null);
    if ('required' in input) assign('required', input.required ?? null);
    if ('requiredNote' in input) assign('requiredNote', input.requiredNote ?? null);
    if ('valueType' in input) assign('valueType', input.valueType ?? null);
    if ('applicability' in input) assign('applicability', input.applicability ?? null);
    if ('requirement' in input) assign('requirement', input.requirement ?? null);
    if ('dependencies' in input) assign('dependencies', input.dependencies ?? null);
    if ('confidenceLevel' in input) assign('confidenceLevel', input.confidenceLevel ?? null);
    if ('confidenceScore' in input) assign('confidenceScore', input.confidenceScore ?? null);
    if ('reviewState' in input) assign('reviewState', input.reviewState ?? null);
    if ('reviewer' in input) assign('reviewer', input.reviewer ?? null);
    if ('reviewedAt' in input) assign('reviewedAt', input.reviewedAt ?? null);
    if ('note' in input) assign('note', input.note ?? null);

    const values: Record<(typeof OVERRIDE_COLUMNS)[number], string | number | null> = {
      scope: next.scope,
      key: next.key,
      desc: next.desc,
      example: next.example,
      chapter: next.chapter,
      default_value: next.defaultValue,
      only_types: next.onlyTypes,
      exclude_types: next.excludeTypes,
      requires_jumpjet: next.requiresJumpjet == null ? null : next.requiresJumpjet ? 1 : 0,
      required: next.required,
      required_note: next.requiredNote,
      value_type_json: next.valueType == null ? null : JSON.stringify(next.valueType),
      applicability_json: next.applicability == null ? null : JSON.stringify(next.applicability),
      requirement_json: next.requirement == null ? null : JSON.stringify(next.requirement),
      dependencies_json: next.dependencies == null ? null : JSON.stringify(next.dependencies),
      confidence_level: next.confidenceLevel,
      confidence_score: next.confidenceScore,
      review_state: next.reviewState,
      reviewer: next.reviewer,
      reviewed_at: next.reviewedAt,
      note: next.note,
      updated_at: next.updatedAt,
    };
    const placeholders = OVERRIDE_COLUMNS.map(() => '?').join(', ');
    const updates = OVERRIDE_COLUMNS.filter((c) => c !== 'scope' && c !== 'key')
      .map((c) => `${c} = excluded.${c}`)
      .join(', ');
    const sql = `INSERT INTO field_overrides (${OVERRIDE_COLUMNS.join(', ')}) VALUES (${placeholders})
      ON CONFLICT(scope, key) DO UPDATE SET ${updates}`;
    this.#db.prepare(sql).run(...OVERRIDE_COLUMNS.map((c) => values[c]));
    return this.get(scope, key) as FieldOverrideRow;
  }

  remove(scope: string, key: string): boolean {
    const res = this.#db.prepare('DELETE FROM field_overrides WHERE scope = ? AND key = ?').run(scope, key);
    return Number(res.changes) > 0;
  }

  clear(): void {
    this.#db.prepare('DELETE FROM field_overrides').run();
  }

  byScope(scope: string): FieldOverrideRow[] {
    const rows = this.#db
      .prepare('SELECT * FROM field_overrides WHERE scope = ? ORDER BY key')
      .all(scope) as RawOverrideRow[];
    return rows.map(rowToOverride);
  }

  countByReviewState(): Record<string, number> {
    const rows = this.#db
      .prepare("SELECT COALESCE(review_state, '') AS s, COUNT(*) AS n FROM field_overrides GROUP BY s")
      .all() as { s: string; n: number }[];
    const out: Record<string, number> = {};
    for (const row of rows) out[row.s] = Number(row.n);
    return out;
  }
}

// ============================================================
// 6) review_audit（审核审计）
// ============================================================

export interface ReviewAuditInput {
  scope: string;
  key: string;
  action: string;
  before?: unknown;
  after?: unknown;
  note?: string | null;
  reviewer?: string | null;
  ts?: string;
}

export class ReviewAuditRepo {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  insert(input: ReviewAuditInput): number {
    const res = this.#db
      .prepare(
        `INSERT INTO review_audit(ts, scope, key, action, before_json, after_json, note, reviewer)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.ts ?? formatLocalStamp(),
        input.scope,
        input.key,
        input.action,
        input.before === undefined ? null : JSON.stringify(input.before),
        input.after === undefined ? null : JSON.stringify(input.after),
        input.note ?? null,
        input.reviewer ?? null
      );
    return Number(res.lastInsertRowid);
  }

  listForField(scope: string, key: string, limit = 100): ChangeAuditRecord[] {
    const rows = this.#db
      .prepare(
        'SELECT * FROM review_audit WHERE scope = ? AND key = ? ORDER BY id DESC LIMIT ?'
      )
      .all(scope, key, Math.max(1, Math.trunc(limit))) as RawAuditRow[];
    return rows.map((row) => ({
      id: Number(row.id),
      ts: row.ts,
      scope: row.scope,
      key: row.key,
      action: row.action,
      before: row.before_json ?? '',
      after: row.after_json ?? '',
      note: row.note ?? '',
      reviewer: row.reviewer ?? '',
    }));
  }

  recent(limit = 50): ChangeAuditRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM review_audit ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Math.trunc(limit))) as RawAuditRow[];
    return rows.map((row) => ({
      id: Number(row.id),
      ts: row.ts,
      scope: row.scope,
      key: row.key,
      action: row.action,
      before: row.before_json ?? '',
      after: row.after_json ?? '',
      note: row.note ?? '',
      reviewer: row.reviewer ?? '',
    }));
  }

  count(): number {
    const row = this.#db.prepare('SELECT COUNT(*) AS n FROM review_audit').get() as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  clear(): void {
    this.#db.prepare('DELETE FROM review_audit').run();
  }
}

interface RawAuditRow {
  id: number;
  ts: string;
  scope: string;
  key: string;
  action: string;
  before_json: string | null;
  after_json: string | null;
  note: string | null;
  reviewer: string | null;
}

export interface ChangeAuditRecord {
  id: number;
  ts: string;
  scope: string;
  key: string;
  action: string;
  before: string;
  after: string;
  note: string;
  reviewer: string;
}

// ============================================================
// 7) change_log（变更日志镜像）
// ============================================================

export interface ChangeLogInput {
  file: FileId | string;
  section: string;
  field: string;
  oldValue?: string | null;
  newValue?: string | null;
  lineNo?: number | null;
  source?: string | null;
  ts?: string;
  createdAt?: string;
}

interface RawChangeLogRow {
  id: number;
  ts: string;
  file: string;
  section: string;
  field: string;
  old_value: string | null;
  new_value: string | null;
  line_no: number | null;
  source: string | null;
  created_at: string;
}

export class ChangeLogRepo {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  append(input: ChangeLogInput): number {
    const res = this.#db
      .prepare(
        `INSERT INTO change_log(ts, file, section, field, old_value, new_value, line_no, source, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.ts ?? formatLocalStamp(),
        input.file,
        input.section ?? '',
        input.field ?? '',
        input.oldValue ?? '',
        input.newValue ?? '',
        input.lineNo == null ? null : Math.trunc(input.lineNo),
        input.source ?? null,
        input.createdAt ?? nowIso()
      );
    return Number(res.lastInsertRowid);
  }

  appendMany(items: ChangeLogInput[]): number {
    if (!items.length) return 0;
    this.#db.exec('BEGIN');
    try {
      for (const item of items) this.append(item);
      this.#db.exec('COMMIT');
    } catch (err) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
    return items.length;
  }

  list(opts: { file?: FileId | ''; limit?: number; offset?: number } = {}): ChangeLogItem[] {
    const limit = Math.min(1000, Math.max(1, Math.trunc(opts.limit ?? 200)));
    const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
    const params: (string | number)[] = [];
    let where = '';
    if (opts.file) {
      where = 'WHERE file = ?';
      params.push(opts.file);
    }
    const rows = this.#db
      .prepare(`SELECT * FROM change_log ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as RawChangeLogRow[];
    return rows.map((row) => ({
      ts: row.ts,
      file: row.file as FileId,
      section: row.section,
      field: row.field,
      oldValue: row.old_value ?? '',
      newValue: row.new_value ?? '',
      line: row.line_no == null ? 0 : Number(row.line_no),
    }));
  }

  total(file?: FileId | ''): number {
    const row = file
      ? (this.#db.prepare('SELECT COUNT(*) AS n FROM change_log WHERE file = ?').get(file) as { n?: number })
      : (this.#db.prepare('SELECT COUNT(*) AS n FROM change_log').get() as { n?: number });
    return Number(row?.n ?? 0);
  }

  /** 导出用：全部记录（旧→新，与 变更日志.tsv 追加顺序一致） */
  allAsc(): ChangeLogItem[] {
    const rows = this.#db
      .prepare('SELECT * FROM change_log ORDER BY id ASC')
      .all() as RawChangeLogRow[];
    return rows.map((row) => ({
      ts: row.ts,
      file: row.file as FileId,
      section: row.section,
      field: row.field,
      oldValue: row.old_value ?? '',
      newValue: row.new_value ?? '',
      line: row.line_no == null ? 0 : Number(row.line_no),
    }));
  }

  clear(): void {
    this.#db.prepare('DELETE FROM change_log').run();
  }
}

// ============================================================
// 8) backup_history
// ============================================================

export interface BackupHistoryInput {
  file: FileId | null;
  path: string;
  bytes?: number | null;
  reason?: string | null;
  sha256?: string | null;
  ts?: string;
}

interface RawBackupRow {
  id: number;
  ts: string;
  file: string | null;
  path: string;
  bytes: number | null;
  reason: string | null;
  sha256: string | null;
}

function backupRowToInfo(row: RawBackupRow): BackupInfo {
  return {
    name: row.path.replace(/\\/g, '/').split('/').pop() ?? row.path,
    path: row.path,
    bytes: Number(row.bytes ?? 0),
    mtime: row.ts,
    reason: row.reason ?? '',
    file: normalizeFileId(row.file ?? null),
  };
}

export class BackupHistoryRepo {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  insert(input: BackupHistoryInput): number {
    const res = this.#db
      .prepare('INSERT INTO backup_history(ts, file, path, bytes, reason, sha256) VALUES(?, ?, ?, ?, ?, ?)')
      .run(
        input.ts ?? formatLocalStamp(),
        input.file,
        input.path,
        input.bytes == null ? null : Math.trunc(input.bytes),
        input.reason ?? null,
        input.sha256 ?? null
      );
    return Number(res.lastInsertRowid);
  }

  list(opts: { file?: FileId | ''; limit?: number; offset?: number } = {}): BackupInfo[] {
    const limit = Math.min(1000, Math.max(1, Math.trunc(opts.limit ?? 100)));
    const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
    const params: (string | number)[] = [];
    let where = '';
    if (opts.file) {
      where = 'WHERE file = ?';
      params.push(opts.file);
    }
    const rows = this.#db
      .prepare(`SELECT * FROM backup_history ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as RawBackupRow[];
    return rows.map(backupRowToInfo);
  }

  total(file?: FileId | ''): number {
    const row = file
      ? (this.#db.prepare('SELECT COUNT(*) AS n FROM backup_history WHERE file = ?').get(file) as { n?: number })
      : (this.#db.prepare('SELECT COUNT(*) AS n FROM backup_history').get() as { n?: number });
    return Number(row?.n ?? 0);
  }

  latest(): BackupInfo | null {
    const row = this.#db
      .prepare('SELECT * FROM backup_history ORDER BY id DESC LIMIT 1')
      .get() as RawBackupRow | undefined;
    return row ? backupRowToInfo(row) : null;
  }

  clear(): void {
    this.#db.prepare('DELETE FROM backup_history').run();
  }
}

// ============================================================
// 9) import_history
// ============================================================

export interface ImportHistoryInput {
  sourcePath: string;
  targetFile: FileId | string | null;
  backupPath?: string | null;
  shaBefore?: string | null;
  shaAfter?: string | null;
  note?: string | null;
  ts?: string;
}

export interface ImportHistoryRecord {
  id: number;
  ts: string;
  sourcePath: string;
  targetFile: FileId | null;
  backupPath: string;
  shaBefore: string;
  shaAfter: string;
  note: string;
}

interface RawImportRow {
  id: number;
  ts: string;
  source_path: string | null;
  target_file: string | null;
  backup_path: string | null;
  sha_before: string | null;
  sha_after: string | null;
  note: string | null;
}

export class ImportHistoryRepo {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  insert(input: ImportHistoryInput): number {
    const res = this.#db
      .prepare(
        `INSERT INTO import_history(ts, source_path, target_file, backup_path, sha_before, sha_after, note)
         VALUES(?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.ts ?? formatLocalStamp(),
        input.sourcePath ?? '',
        input.targetFile ?? null,
        input.backupPath ?? null,
        input.shaBefore ?? null,
        input.shaAfter ?? null,
        input.note ?? null
      );
    return Number(res.lastInsertRowid);
  }

  list(limit = 50): ImportHistoryRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM import_history ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Math.trunc(limit))) as RawImportRow[];
    return rows.map((row) => ({
      id: Number(row.id),
      ts: row.ts,
      sourcePath: row.source_path ?? '',
      targetFile: normalizeFileId(row.target_file ?? null),
      backupPath: row.backup_path ?? '',
      shaBefore: row.sha_before ?? '',
      shaAfter: row.sha_after ?? '',
      note: row.note ?? '',
    }));
  }

  count(): number {
    const row = this.#db.prepare('SELECT COUNT(*) AS n FROM import_history').get() as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  clear(): void {
    this.#db.prepare('DELETE FROM import_history').run();
  }
}

// ============================================================
// 10) legacy_import（v1 数据迁移记录）
// ============================================================

export interface LegacyImportInput {
  sourcePath: string;
  items: number;
  note?: string | null;
  ts?: string;
}

export interface LegacyImportRecord {
  id: number;
  ts: string;
  sourcePath: string;
  items: number;
  note: string;
}

export class LegacyImportRepo {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  insert(input: LegacyImportInput): number {
    const res = this.#db
      .prepare('INSERT INTO legacy_import(ts, source_path, items, note) VALUES(?, ?, ?, ?)')
      .run(input.ts ?? formatLocalStamp(), input.sourcePath, Math.trunc(input.items), input.note ?? null);
    return Number(res.lastInsertRowid);
  }

  has(sourcePath: string): boolean {
    const row = this.#db
      .prepare('SELECT 1 AS x FROM legacy_import WHERE source_path = ? LIMIT 1')
      .get(sourcePath) as { x?: number } | undefined;
    return row != null;
  }

  list(limit = 100): LegacyImportRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM legacy_import ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Math.trunc(limit))) as {
      id: number;
      ts: string;
      source_path: string;
      items: number;
      note: string | null;
    }[];
    return rows.map((row) => ({
      id: Number(row.id),
      ts: row.ts,
      sourcePath: row.source_path,
      items: Number(row.items),
      note: row.note ?? '',
    }));
  }
}

// ============================================================
// 11) 仓储集合
// ============================================================

export interface Repositories {
  meta: MetaRepo;
  settings: SettingsRepo;
  uiState: UiStateRepo;
  stars: StarsRepo;
  createdLinks: CreatedLinkRepo;
  createdIcons: CreatedIconRepo;
  fieldOverrides: FieldOverrideRepo;
  reviewAudit: ReviewAuditRepo;
  changeLog: ChangeLogRepo;
  backups: BackupHistoryRepo;
  imports: ImportHistoryRepo;
  legacyImports: LegacyImportRepo;
}

export function createRepositories(db: DatabaseSync): Repositories {
  return {
    meta: new MetaRepo(db),
    settings: new SettingsRepo(db),
    uiState: new UiStateRepo(db),
    stars: new StarsRepo(db),
    createdLinks: new CreatedLinkRepo(db),
    createdIcons: new CreatedIconRepo(db),
    fieldOverrides: new FieldOverrideRepo(db),
    reviewAudit: new ReviewAuditRepo(db),
    changeLog: new ChangeLogRepo(db),
    backups: new BackupHistoryRepo(db),
    imports: new ImportHistoryRepo(db),
    legacyImports: new LegacyImportRepo(db),
  };
}


