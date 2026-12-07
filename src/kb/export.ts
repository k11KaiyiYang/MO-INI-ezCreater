/**
 * export.ts —— 知识库导出 / 导入（v1 兼容 11 列 TSV、完整 KbFile JSON、覆盖导入）
 *
 * 对应 docs/API.md §5：
 * - `GET /api/kb/export-kb.tsv`：11 列旧格式（含全部用户覆盖后的合并值），
 *   UTF-8 无 BOM、CRLF 行尾，可直接用于 v1 / Excel / 备份；
 * - `GET /api/kb/export-extended.json`：完整 KbFile（含用户覆盖）；
 * - `POST /api/kb/import-tsv`：解析 11 列（兼容旧 9 列）→ FieldOverride[]，
 *   含校验与逐行错误反馈（不写盘，持久化由 server-db 负责）。
 *
 * 导出（函数）：
 * - `TSV_HEADER` / `TSV_COLUMNS`（11 列）与 `renderFieldsTsv(fields, opts)`
 * - `renderExtendedJson(kb)`：KbFile → 无 BOM UTF-8 文本
 * - `parseFieldOverridesFromTsv(text, baseFields, opts)`：→ ImportTsvResult
 * - `importSummaryText(result)`：给 UI 的中文摘要
 *
 * 本文件只包含可被 Node 类型擦除的语法；纯函数，不写盘。
 */

import type { Applicability, KbField, KbFile } from '../types.ts';
import type { FieldOverride } from './knowledge.ts';
import {
  FIELD_COLUMNS,
  cellAt,
  isTrueCell,
  joinTsvRow,
  parseTsvTable,
} from './tsv.ts';
import { applicabilityFromColumns, compareText, normalizeRequired, requirementToLegacy } from './infer.ts';

/** 11 列导出表头（与 v1 Knowledge.TsvHeader 完全一致） */
export const TSV_HEADER = FIELD_COLUMNS.join('\t');
export const TSV_COLUMNS = FIELD_COLUMNS;

/**
 * 把合并后的字段渲染为 11 列 TSV 文本。
 * 列序：scope / key / desc / ref(example) / chapter / default / only_types /
 *       exclude_types / requires_jumpjet / required / required_note。
 * @param opts.eol 行尾，默认 '\r\n'（API 导出要求；测试可传 '\n'）
 * @param opts.includeHeader 是否输出表头（默认 true）
 * @param opts.sort 是否按 scope/key 排序（默认 false：沿用调用方字段顺序）
 */
export function renderFieldsTsv(
  fields: KbField[],
  opts: { eol?: string; includeHeader?: boolean; sort?: boolean } = {},
): string {
  const eol = opts.eol || '\r\n';
  let list = fields;
  if (opts.sort) {
    list = fields.slice().sort((a, b) => compareText(a.scope, b.scope) || compareText(a.key, b.key));
  }
  const lines: string[] = [];
  if (opts.includeHeader !== false) lines.push(TSV_HEADER);
  for (const field of list) {
    const applicability: Applicability = field.applicability || {};
    // v2.1：优先用统一要求模型派生 11 列兼容值（required/only/exclude）；
    // 无 requirement 的旧字段沿用原 applicability/required。
    const legacy = field.requirement
      ? requirementToLegacy(field.requirement, applicability)
      : {
          required: field.required,
          requiredNote: field.requiredNote,
          onlyTypes: applicability.onlyTypes || [],
          excludeTypes: applicability.excludeTypes || [],
          requiresJumpjet: Boolean(applicability.requiresJumpjet),
        };
    lines.push(
      joinTsvRow([
        field.scope,
        field.key,
        field.desc,
        field.example,
        field.chapter,
        field.defaultValue,
        legacy.onlyTypes.join(','),
        legacy.excludeTypes.join(','),
        legacy.requiresJumpjet ? '1' : '',
        legacy.required,
        legacy.requiredNote,
      ]),
    );
  }
  return lines.join(eol) + eol;
}

/** 完整 KbFile JSON 文本（无 BOM、2 空格缩进、末尾换行、不带注释） */
export function renderExtendedJson(kb: KbFile): string {
  return JSON.stringify(kb, null, 2) + '\n';
}

export interface ImportTsvResult {
  /** 解析出的用户覆盖（每个 (scope,key) 至多一条） */
  overrides: FieldOverride[];
  /** 与基线不同、将写入覆盖的行数 */
  applied: number;
  /** 与基线相同（无需覆盖）或空行跳过的行数 */
  skipped: number;
  /** 逐行错误（"第 N 行：…"），不阻断其它行 */
  errors: string[];
  /** 表头识别情况（便于 UI 提示） */
  info: { hadHeader: boolean; columns: number; rows: number };
}

/** 基线字段的 11 列兼容值（有 requirement 时由统一要求派生，避免导入误判差异） */
function legacyColumnsOf(field: KbField): { applicability: Applicability; required: KbField['required']; requiredNote: string } {
  const applicability: Applicability = field.applicability || {};
  if (!field.requirement) {
    return { applicability, required: field.required, requiredNote: field.requiredNote || '' };
  }
  const legacy = requirementToLegacy(field.requirement, applicability);
  return {
    applicability: {
      onlyTypes: legacy.onlyTypes,
      excludeTypes: legacy.excludeTypes,
      requiresJumpjet: legacy.requiresJumpjet,
    },
    required: legacy.required,
    requiredNote: legacy.requiredNote,
  };
}

/** 基线字段索引（scope+key 小写） */
function indexBaseFields(baseFields: KbField[]): Map<string, KbField> {
  const map = new Map<string, KbField>();
  for (const field of baseFields) {
    map.set(`${field.scope.toLowerCase()}\u0001${field.key.toLowerCase()}`, field);
  }
  return map;
}

function sameApplicability(a: Applicability, b: Applicability): boolean {
  const sortJoin = (list: string[] | undefined): string => (list || []).slice().sort().join(',');
  return (
    sortJoin(a.onlyTypes) === sortJoin(b.onlyTypes) &&
    sortJoin(a.excludeTypes) === sortJoin(b.excludeTypes) &&
    (a.requiresJumpjet === true) === (b.requiresJumpjet === true)
  );
}

/**
 * 解析 11 列（兼容旧 9/5 列）字段 TSV → 用户覆盖。
 * - 只把「与基线不同」的列写进覆盖（同值跳过，避免无意义覆盖）；
 * - 旧格式缺少的列不参与比较（不会把 required / required_note 误清空）；
 * - 基线不存在的 (scope,key) 视为新增字段，整行写入覆盖。
 */
export function parseFieldOverridesFromTsv(
  text: string,
  baseFields: KbField[],
  opts: { reviewer?: string; now?: string } = {},
): ImportTsvResult {
  const result: ImportTsvResult = {
    overrides: [],
    applied: 0,
    skipped: 0,
    errors: [],
    info: { hadHeader: false, columns: 0, rows: 0 },
  };
  const table = parseTsvTable(text);
  result.info = {
    hadHeader: table.hadHeader,
    columns: table.maxColumns,
    rows: table.rows.length,
  };
  if (table.rows.length === 0) {
    result.errors.push('TSV 没有数据行');
    return result;
  }
  const base = indexBaseFields(baseFields);
  const seen = new Set<string>();
  const has = (name: string): boolean => table.columns[name] !== undefined;
  const hasDesc = has('desc');
  const hasRef = has('ref');
  const hasChapter = has('chapter');
  const hasDefault = has('default');
  const hasOnly = has('only_types');
  const hasExclude = has('exclude_types');
  const hasJumpjet = has('requires_jumpjet');
  const hasRequired = has('required');
  const hasRequiredNote = has('required_note');
  const now = opts.now || new Date().toISOString();
  const reviewer = (opts.reviewer || '').trim();

  for (let i = 0; i < table.rows.length; i++) {
    const cells = table.rows[i];
    const lineNo = i + (table.hadHeader ? 2 : 1);
    const scope = cellAt(cells, table.columns, 'scope');
    const key = cellAt(cells, table.columns, 'key');
    if (!scope || !key) {
      if (cells.some((cell) => cell.trim())) {
        result.errors.push(`第 ${lineNo} 行：缺少 scope 或 key，已跳过`);
      }
      result.skipped++;
      continue;
    }
    const identity = `${scope.toLowerCase()}\u0001${key.toLowerCase()}`;
    if (seen.has(identity)) {
      result.errors.push(`第 ${lineNo} 行：${scope}/${key} 重复出现，保留首次出现，本行跳过`);
      result.skipped++;
      continue;
    }
    seen.add(identity);

    const requiredCell = cellAt(cells, table.columns, 'required');
    if (hasRequired && requiredCell) {
      const normalized = normalizeRequired(requiredCell);
      if (!normalized) {
        result.errors.push(`第 ${lineNo} 行：required 值「${requiredCell}」不合法（应为 always/aircraft/ammo!=none），本行跳过`);
        result.skipped++;
        continue;
      }
    }

    const jumpjet = hasJumpjet ? isTrueCell(cellAt(cells, table.columns, 'requires_jumpjet')) : false;
    const applicability = applicabilityFromColumns(
      hasOnly ? cellAt(cells, table.columns, 'only_types') : '',
      hasExclude ? cellAt(cells, table.columns, 'exclude_types') : '',
      jumpjet,
    );
    const baseField = base.get(identity);

    if (!baseField) {
      // 新增字段：整行写入覆盖
      const override: FieldOverride = { scope, key };
      if (hasDesc) override.desc = cellAt(cells, table.columns, 'desc');
      if (hasRef) override.example = cellAt(cells, table.columns, 'ref');
      if (hasChapter) override.chapter = cellAt(cells, table.columns, 'chapter');
      if (hasDefault) override.defaultValue = cellAt(cells, table.columns, 'default');
      if (hasOnly || hasExclude || hasJumpjet) override.applicability = applicability;
      if (hasRequired) override.required = normalizeRequired(cellAt(cells, table.columns, 'required'));
      if (hasRequiredNote) override.requiredNote = cellAt(cells, table.columns, 'required_note');
      override.updatedAt = now;
      if (reviewer) override.reviewer = reviewer;
      result.overrides.push(override);
      result.applied++;
      continue;
    }

    // 已有字段：逐列与基线求差
    const override: FieldOverride = { scope: baseField.scope, key: baseField.key };
    let changed = false;
    const diffString = (columnValue: string, baseValue: string, assign: (value: string) => void): void => {
      if (columnValue !== baseValue) {
        assign(columnValue);
        changed = true;
      }
    };
    if (hasDesc) diffString(cellAt(cells, table.columns, 'desc'), baseField.desc, (v) => (override.desc = v));
    if (hasRef) diffString(cellAt(cells, table.columns, 'ref'), baseField.example, (v) => (override.example = v));
    if (hasChapter) diffString(cellAt(cells, table.columns, 'chapter'), baseField.chapter, (v) => (override.chapter = v));
    if (hasDefault) {
      diffString(cellAt(cells, table.columns, 'default'), baseField.defaultValue, (v) => (override.defaultValue = v));
    }
    const baseLegacy = legacyColumnsOf(baseField);
    if ((hasOnly || hasExclude || hasJumpjet) && !sameApplicability(applicability, baseLegacy.applicability)) {
      override.applicability = applicability;
      changed = true;
    }
    if (hasRequired) {
      const required = normalizeRequired(cellAt(cells, table.columns, 'required'));
      if (required !== baseLegacy.required) {
        override.required = required;
        changed = true;
      }
    }
    if (hasRequiredNote) {
      const note = cellAt(cells, table.columns, 'required_note');
      const baseNote = baseLegacy.requiredNote.trim();
      if (note !== baseNote) {
        override.requiredNote = note;
        changed = true;
      }
    }
    if (!changed) {
      result.skipped++;
      continue;
    }
    override.updatedAt = now;
    if (reviewer) override.reviewer = reviewer;
    result.overrides.push(override);
    result.applied++;
  }
  return result;
}

/** 导入结果的中文摘要（UI/日志用） */
export function importSummaryText(result: ImportTsvResult): string {
  const parts = [`应用到覆盖 ${result.applied} 行`, `跳过 ${result.skipped} 行`];
  if (result.errors.length > 0) parts.push(`错误 ${result.errors.length} 条`);
  return parts.join('，');
}

/** 覆盖行数校验：同一 (scope,key) 只保留最后一条（server-db 落库前可调用） */
export function dedupeOverrides(overrides: FieldOverride[]): FieldOverride[] {
  const map = new Map<string, FieldOverride>();
  for (const override of overrides) {
    map.set(`${override.scope.toLowerCase()}\u0001${override.key.toLowerCase()}`, override);
  }
  return [...map.values()];
}
