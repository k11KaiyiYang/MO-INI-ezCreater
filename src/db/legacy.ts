/**
 * v1（WinForms）用户数据 → SQLite 一次性迁移。
 *
 * 迁移源（默认 `%APPDATA%\INI快速编辑器\`，测试可用 --appdata 指定临时目录）：
 * - config.ini          GameRoot / BackupDir / BackupKeep → settings
 * - ui_state.ini        每行 key=value → ui_state（不覆盖已有键）
 * - 星标.tsv            每行 file\tname → stars
 * - 字段说明补丁.tsv     11 列 / 旧 9 列 TSV → field_overrides（空=不覆盖、<空>=清空）
 *
 * 规则：
 * - 原文件只读、保留不删；
 * - 每个源文件迁移成功后写 legacy_import 记录，后续启动不再重复迁移；
 * - 字段说明补丁按 v1 的 Knowledge.cs 语义解析（行式 TSV、表头可选）。
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Repositories } from './repositories.ts';
import { normalizeFileId } from './util.ts';

/** v1 字段说明补丁列顺序（无表头时的固定顺序） */
const PATCH_COLUMNS = [
  'scope',
  'key',
  'desc',
  'ref',
  'chapter',
  'default',
  'only_types',
  'exclude_types',
  'requires_jumpjet',
  'required',
  'required_note',
] as const;

const PATCH_HEADER_HINTS = new Set<string>(PATCH_COLUMNS);

export const EMPTY_CELL = '<空>';

export interface LegacyMigrationOptions {
  /** 迁移时间（测试可固定） */
  now?: Date;
  /**
   * true 时 config.ini 的 GameRoot/BackupDir 不迁移（本次运行已用 --root/--backup-dir 显式指定，
   * 旧的游戏根/备份目录不得覆盖），只迁移 BackupKeep 等其它项。
   */
  preserveRootSettings?: boolean;
}

export interface LegacyImportResult {
  /** 迁移的数据目录 */
  dir: string;
  /** 本次迁移的文件 */
  imports: { sourcePath: string; items: number; note: string }[];
  /** 已迁移过而跳过的文件 */
  skipped: string[];
  /** 非致命问题 */
  warnings: string[];
}

function readTextSafe(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    let text = readFileSync(filePath, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return text;
  } catch {
    return null;
  }
}

function splitLines(text: string): string[] {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
}

/** 解析 config.ini / ui_state.ini 这类 Key=Value 文本 */
export function parseKeyValueText(text: string): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  for (const line of splitLines(text)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!key) continue;
    out.push({ key, value });
  }
  return out;
}

/** v1 星标.tsv：每行 file\tname；坏行跳过、重复保留首个 */
export function parseLegacyStarsText(text: string): { file: string; name: string }[] {
  const out: { file: string; name: string }[] = [];
  for (const line of splitLines(text)) {
    if (!line.trim()) continue;
    const cells = line.split('\t');
    if (cells.length < 2) continue;
    const file = cells[0].trim();
    const name = cells[1].trim();
    if (!file || !name) continue;
    out.push({ file, name });
  }
  return out;
}

export interface PatchTsvRow {
  cells: string[];
  /** 列名 → 下标（无表头时为固定顺序并按实际列数裁剪） */
  colMap: Map<string, number>;
}

/**
 * 解析字段说明补丁 TSV（与 v1 Knowledge.cs 行为一致）：
 * - 首行若含 scope/key/desc 等列名则视为表头（大小写不敏感）；
 * - 无表头时按 11 列固定顺序；只有 9 列时缺的 required/required_note 不参与覆盖。
 */
export function parsePatchTsv(text: string): PatchTsvRow[] {
  const lines = splitLines(text);
  const rows: PatchTsvRow[] = [];
  if (!lines.length) return rows;
  const colMap = new Map<string, number>();
  let start = 0;
  const first = lines[0].split('\t');
  const hasHeader = first.some((cell) => PATCH_HEADER_HINTS.has(cell.trim().toLowerCase()));
  if (hasHeader) {
    first.forEach((cell, i) => {
      const h = cell.trim().toLowerCase();
      if (h && !colMap.has(h)) colMap.set(h, i);
    });
    start = 1;
  } else {
    PATCH_COLUMNS.forEach((name, i) => colMap.set(name, i));
  }
  const parsed: string[][] = [];
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    parsed.push(line.split('\t'));
  }
  if (!hasHeader) {
    // 旧 9 列文件：按实际最大列数裁剪，避免把 required/required_note 误判为“已提供空值”
    let maxCells = 0;
    for (const cells of parsed) maxCells = Math.max(maxCells, cells.length);
    for (const [name, idx] of [...colMap]) {
      if (idx >= maxCells) colMap.delete(name);
    }
  }
  for (const cells of parsed) rows.push({ cells, colMap });
  return rows;
}

function cellOf(row: PatchTsvRow, name: string): string {
  const idx = row.colMap.get(name);
  if (idx == null) return '';
  const raw = row.cells[idx];
  return raw == null ? '' : raw.trim();
}

/** 空=不覆盖；返回 undefined 表示不写该列 */
function stringOverride(cell: string): string | undefined {
  if (cell === '') return undefined;
  if (cell === EMPTY_CELL) return '';
  return cell;
}

function boolOverride(cell: string): boolean | undefined {
  if (cell === '') return undefined;
  if (cell === EMPTY_CELL) return false;
  const v = cell.toLowerCase();
  if (v === '1' || v === 'true' || v === 'yes' || v === '是') return true;
  if (v === '0' || v === 'false' || v === 'no' || v === '否') return false;
  return undefined;
}

/** v1 字段说明补丁行 → field_overrides 写入参数；无可覆盖列时返回 null */
export function patchRowToOverride(row: PatchTsvRow):
  | {
      scope: string;
      key: string;
      patch: Record<string, string | boolean>;
    }
  | null {
  const scope = cellOf(row, 'scope');
  const key = cellOf(row, 'key');
  if (!scope || !key) return null;
  const patch: Record<string, string | boolean> = {};
  const desc = stringOverride(cellOf(row, 'desc'));
  if (desc !== undefined) patch.desc = desc;
  const example = stringOverride(cellOf(row, 'ref') || cellOf(row, 'example'));
  if (example !== undefined) patch.example = example;
  const chapter = stringOverride(cellOf(row, 'chapter'));
  if (chapter !== undefined) patch.chapter = chapter;
  const defaultValue = stringOverride(cellOf(row, 'default') || cellOf(row, 'default_value'));
  if (defaultValue !== undefined) patch.defaultValue = defaultValue;
  const onlyTypes = stringOverride(cellOf(row, 'only_types'));
  if (onlyTypes !== undefined) patch.onlyTypes = onlyTypes;
  const excludeTypes = stringOverride(cellOf(row, 'exclude_types'));
  if (excludeTypes !== undefined) patch.excludeTypes = excludeTypes;
  const jumpjet = boolOverride(cellOf(row, 'requires_jumpjet'));
  if (jumpjet !== undefined) patch.requiresJumpjet = jumpjet;
  const required = stringOverride(cellOf(row, 'required'));
  if (required !== undefined) patch.required = required;
  const requiredNote = stringOverride(cellOf(row, 'required_note'));
  if (requiredNote !== undefined) patch.requiredNote = requiredNote;
  if (Object.keys(patch).length === 0) return null;
  return { scope, key, patch };
}

/**
 * 执行 v1 数据迁移。可重复调用：已迁移过的源文件会跳过。
 * 只读迁移源，不删除/不修改原文件。
 */
export function migrateLegacyData(
  db: DatabaseSync,
  repos: Repositories,
  legacyDir: string,
  options: LegacyMigrationOptions = {}
): LegacyImportResult {
  const dir = String(legacyDir ?? '').trim();
  const result: LegacyImportResult = { dir, imports: [], skipped: [], warnings: [] };
  if (!dir || !existsSync(dir)) return result;

  const mark = (sourcePath: string, items: number, note: string) => {
    repos.legacyImports.insert({ sourcePath, items, note });
    result.imports.push({ sourcePath, items, note });
  };
  const already = (sourcePath: string): boolean => {
    if (repos.legacyImports.has(sourcePath)) {
      result.skipped.push(sourcePath);
      return true;
    }
    return false;
  };

  // ---------- 1) config.ini → settings ----------
  const configPath = path.join(dir, 'config.ini');
  if (!already(configPath)) {
    const text = readTextSafe(configPath);
    if (text != null) {
      const settings: Record<string, unknown> = {};
      const preserveRoot = options.preserveRootSettings === true;
      for (const { key, value } of parseKeyValueText(text)) {
        const lower = key.toLowerCase();
        if (preserveRoot && (lower === 'gameroot' || lower === 'backupdir')) continue;
        if (lower === 'gameroot') settings.gameRoot = value;
        else if (lower === 'backupdir') settings.backupDir = value;
        else if (lower === 'backupkeep') {
          const n = Number(value);
          if (Number.isFinite(n)) settings.retainCount = n;
        }
      }
      let applied = 0;
      const patch: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(settings)) {
        // 用「该键是否已存在于数据库」判断，而不是 get() 的默认值（默认值会让整数项永远被跳过）
        if (!repos.settings.hasSetting(key)) {
          patch[key] = value;
          applied += 1;
        }
      }
      if (applied > 0) repos.settings.set(patch as never);
      const note = preserveRoot
        ? `v1 配置迁移：${applied} 项设置（显式 --root/--backup-dir，已跳过旧游戏根/备份目录；原文件保留）`
        : `v1 配置迁移：${applied} 项设置（原文件保留）`;
      mark(configPath, applied, note);
    }
  }

  // ---------- 2) ui_state.ini → ui_state ----------
  const uiPath = path.join(dir, 'ui_state.ini');
  if (!already(uiPath)) {
    const text = readTextSafe(uiPath);
    if (text != null) {
      let applied = 0;
      for (const { key, value } of parseKeyValueText(text)) {
        if (repos.uiState.get(key) !== undefined) continue;
        repos.uiState.set(key, value);
        applied += 1;
      }
      mark(uiPath, applied, `v1 界面记忆迁移：${applied} 项（原文件保留）`);
    }
  }

  // ---------- 3) 星标.tsv → stars ----------
  const starsPath = path.join(dir, '星标.tsv');
  if (!already(starsPath)) {
    const text = readTextSafe(starsPath);
    if (text != null) {
      let applied = 0;
      let skippedRows = 0;
      for (const entry of parseLegacyStarsText(text)) {
        const fileId = normalizeFileId(entry.file);
        if (fileId == null) {
          skippedRows += 1;
          continue;
        }
        if (repos.stars.addLegacy(fileId, entry.name)) applied += 1;
      }
      if (skippedRows > 0) result.warnings.push(`星标.tsv：跳过 ${skippedRows} 行无法识别的文件标识`);
      mark(starsPath, applied, `v1 星标迁移：${applied} 条（原文件保留）`);
    }
  }

  // ---------- 4) 字段说明补丁.tsv → field_overrides ----------
  const patchPath = path.join(dir, '字段说明补丁.tsv');
  if (!already(patchPath)) {
    const text = readTextSafe(patchPath);
    if (text != null) {
      const rows = parsePatchTsv(text);
      let applied = 0;
      let skippedRows = 0;
      db.exec('BEGIN');
      try {
        for (const row of rows) {
          const parsed = patchRowToOverride(row);
          if (parsed == null) {
            skippedRows += 1;
            continue;
          }
          repos.fieldOverrides.upsert({
            scope: parsed.scope,
            key: parsed.key,
            ...(parsed.patch as object),
            reviewState: 'edited',
            note: '由 v1 字段说明补丁迁移',
          } as never);
          applied += 1;
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* ignore */
        }
        throw err;
      }
      if (skippedRows > 0) result.warnings.push(`字段说明补丁.tsv：跳过 ${skippedRows} 行空补丁/缺 scope,key`);
      mark(patchPath, applied, `v1 字段说明补丁迁移：${applied} 条（原文件保留）`);
    }
  }

  return result;
}
