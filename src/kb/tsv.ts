/**
 * tsv.ts —— TSV 解析 / 生成工具（构建输入、兼容导出、覆盖导入共用）
 *
 * 口径对齐 v1（归档\v1.07-WinForms\inieditor 的 Knowledge.cs）：
 * - 一律先去掉 UTF-8 BOM、把 CRLF/CR 统一为 LF 再按行切分；
 * - 单元格首尾空白裁剪；
 * - 表头可选：fields.tsv 11 列（scope/key/desc/ref/chapter/default/only_types/
 *   exclude_types/requires_jumpjet/required/required_note）；无表头时按固定顺序；
 *   旧 9 列 / 5 列文件按「实际列数」裁剪列映射，不会被误判为「有 required 列」。
 *
 * 导出函数：
 * - `splitTsvLines(text)`
 * - `parseTsvTable(text, knownColumns?)`：按表头（或默认列序）解析为行对象 + 错误列表
 * - `parseFieldsTsv(text)`：→ RawFieldRow[]（构建输入 / 覆盖导入）
 * - `parseSectionsTsv(text)`：→ RawSectionRow[]（构建输入：中文英文名映射）
 * - `tsvCell(value)` / `joinTsvRow(cells, eol)` / `toTsvText(rows, columns, eol)`
 *
 * 本文件只包含可被 Node 类型擦除的语法。
 */

/** fields.tsv 的 11 列（v1 Knowledge.TsvHeader） */
export const FIELD_COLUMNS = [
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
];

/** 旧 9 列（v1 v4 时代）与 5 列（最早）版本，仅用于导入兼容 */
export const FIELD_COLUMNS_9 = FIELD_COLUMNS.slice(0, 9);
export const FIELD_COLUMNS_5 = FIELD_COLUMNS.slice(0, 5);

/** sections.tsv 的 7 列 */
export const SECTION_COLUMNS = ['file', 'type', 'name', 'cn', 'en', 'label', 'line'];

/** 参与表头识别的列名（小写） */
const KNOWN_COLUMNS = new Set(FIELD_COLUMNS.map((c) => c.toLowerCase()));

/** 去 BOM + 统一行尾后按行切分；末尾换行不会产生空行 */
export function splitTsvLines(text: string): string[] {
  if (!text) return [];
  let t = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  t = t.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = t.split('\n');
  // 只去掉末尾换行产生的空行；文件中间的空白行保留（行号语义需要）
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** 单元格清洗：去首尾空白；把 Tab/换行替换为空格（避免破坏 TSV） */
export function tsvCell(value: string | null | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\t/g, ' ').replace(/\r/g, ' ').replace(/\n/g, ' ').trim();
}

/** 用指定列序拼一行 TSV（不追加行尾） */
export function joinTsvRow(values: (string | null | undefined)[], separator = '\t'): string {
  return values.map((v) => tsvCell(v)).join(separator);
}

/** 生成完整 TSV 文本（含表头与行尾；eol 默认 CRLF，兼容 v1 的 LF 由调用方指定） */
export function toTsvText(
  rows: (string | null | undefined)[][],
  columns: string[] = FIELD_COLUMNS,
  eol = '\r\n',
): string {
  const lines: string[] = [columns.join('\t')];
  for (const row of rows) lines.push(joinTsvRow(row));
  return lines.join(eol) + eol;
}

export interface TsvParseResult {
  /** 表头列名（小写）→ 列下标；无表头时使用默认列序 */
  columns: Record<string, number>;
  header: string[];
  rows: string[][];
  /**
   * 真实存在的列数上限（无表头时用于裁剪旧格式列映射）。
   * 有表头时等于表头列数。
   */
  maxColumns: number;
  hadHeader: boolean;
  /** 解析错误（行号 1-based，含表头行） */
  errors: { line: number; message: string }[];
}

/**
 * 解析 TSV 为「列名映射 + 原始行」。
 * 表头识别：首行中存在已知列名（如 scope/key/desc）即视为表头；
 * 无表头时按 fields.tsv 固定 11 列顺序映射，但会按实际最大列数裁剪映射，
 * 这样旧 9 列文件不会被当成「有 required 列而把该列清空」。
 */
export function parseTsvTable(text: string): TsvParseResult {
  const lines = splitTsvLines(text);
  const columns: Record<string, number> = {};
  const errors: { line: number; message: string }[] = [];
  const header: string[] = [];
  let start = 0;
  let hadHeader = false;
  let maxColumns = 0;

  if (lines.length > 0) {
    const first = lines[0].split('\t');
    const lower = first.map((c) => c.trim().toLowerCase());
    hadHeader = lower.some((c) => KNOWN_COLUMNS.has(c));
    if (hadHeader) {
      for (let i = 0; i < lower.length; i++) {
        const name = lower[i];
        if (!name) continue;
        header.push(name);
        if (columns[name] === undefined) columns[name] = i;
      }
      maxColumns = first.length;
      start = 1;
    }
  }

  if (!hadHeader) {
    FIELD_COLUMNS.forEach((name, index) => {
      columns[name] = index;
    });
  }

  const rows: string[][] = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const cells = line.split('\t');
    if (cells.length > maxColumns) maxColumns = cells.length;
    rows.push(cells);
  }

  if (!hadHeader) {
    // 按实际列数裁剪列映射：旧 9 列文件不含 required / required_note
    for (const name of Object.keys(columns)) {
      if (columns[name] >= maxColumns) delete columns[name];
    }
  } else {
    for (const name of Object.keys(columns)) {
      if (columns[name] >= maxColumns) delete columns[name];
    }
  }

  if (hadHeader && columns.scope === undefined && columns.key === undefined) {
    errors.push({ line: 1, message: '表头中缺少 scope/key 列' });
  }
  return { columns, header, rows, maxColumns, hadHeader, errors };
}

/** 取单元格文本（越界或缺失返回空串，首尾裁剪） */
export function cellAt(cells: string[], columns: Record<string, number>, name: string): string {
  const index = columns[name];
  if (index === undefined || index < 0 || index >= cells.length) return '';
  return (cells[index] || '').trim();
}

/** 解析 v1 的 requires_jumpjet 单元格（1/true/yes/是 → true） */
export function isTrueCell(value: string): boolean {
  const t = (value || '').trim().toLowerCase();
  return t === '1' || t === 'true' || t === 'yes' || t === '是';
}

/** 一条 fields.tsv 数据行（11 列原始值，未做语义推断） */
export interface RawFieldRow {
  scope: string;
  key: string;
  desc: string;
  ref: string;
  chapter: string;
  defaultValue: string;
  onlyTypes: string;
  excludeTypes: string;
  requiresJumpjet: boolean;
  required: string;
  requiredNote: string;
  /** 源 TSV 行号（1-based，含表头行） */
  line: number;
}

/** 解析 fields.tsv（11 列，兼容旧 9/5 列），返回数据行与错误 */
export function parseFieldsTsv(text: string): { rows: RawFieldRow[]; errors: { line: number; message: string }[] } {
  const table = parseTsvTable(text);
  const rows: RawFieldRow[] = [];
  const errors = [...table.errors];
  for (let i = 0; i < table.rows.length; i++) {
    const cells = table.rows[i];
    const lineNo = i + (table.hadHeader ? 2 : 1);
    const scope = cellAt(cells, table.columns, 'scope');
    const key = cellAt(cells, table.columns, 'key');
    if (!scope || !key) {
      if (cells.some((c) => c.trim())) {
        errors.push({ line: lineNo, message: '缺少 scope 或 key，已跳过' });
      }
      continue;
    }
    rows.push({
      scope,
      key,
      desc: cellAt(cells, table.columns, 'desc'),
      ref: cellAt(cells, table.columns, 'ref'),
      chapter: cellAt(cells, table.columns, 'chapter'),
      defaultValue: cellAt(cells, table.columns, 'default'),
      onlyTypes: cellAt(cells, table.columns, 'only_types'),
      excludeTypes: cellAt(cells, table.columns, 'exclude_types'),
      requiresJumpjet: isTrueCell(cellAt(cells, table.columns, 'requires_jumpjet')),
      required: cellAt(cells, table.columns, 'required'),
      requiredNote: cellAt(cells, table.columns, 'required_note'),
      line: lineNo,
    });
  }
  return { rows, errors };
}

/** 一条 sections.tsv 数据行 */
export interface RawSectionRow {
  file: string;
  type: string;
  name: string;
  cn: string;
  en: string;
  label: string;
  line: number;
}

/** 解析 sections.tsv（7 列） */
export function parseSectionsTsv(text: string): {
  rows: RawSectionRow[];
  errors: { line: number; message: string }[];
} {
  const table = parseTsvTableFor(text, SECTION_COLUMNS);
  const rows: RawSectionRow[] = [];
  const errors = [...table.errors];
  for (let i = 0; i < table.rows.length; i++) {
    const cells = table.rows[i];
    const lineNo = i + (table.hadHeader ? 2 : 1);
    const name = cellAt(cells, table.columns, 'name');
    if (!name) continue;
    const lineRaw = cellAt(cells, table.columns, 'line');
    const line = /^\d+$/.test(lineRaw) ? Number(lineRaw) : 0;
    if (!line) errors.push({ line: lineNo, message: `段「${name}」行号无效：${lineRaw}` });
    rows.push({
      file: cellAt(cells, table.columns, 'file'),
      type: cellAt(cells, table.columns, 'type'),
      name,
      cn: cellAt(cells, table.columns, 'cn'),
      en: cellAt(cells, table.columns, 'en'),
      label: cellAt(cells, table.columns, 'label'),
      line,
    });
  }
  return { rows, errors };
}

/** 通用表头解析（用于 sections.tsv 等非 fields 表） */
export function parseTsvTableFor(text: string, columnNames: string[]): TsvParseResult {
  const lines = splitTsvLines(text);
  const columns: Record<string, number> = {};
  const header: string[] = [];
  const errors: { line: number; message: string }[] = [];
  let start = 0;
  let hadHeader = false;
  let maxColumns = 0;
  const known = new Set(columnNames.map((c) => c.toLowerCase()));
  if (lines.length > 0) {
    const first = lines[0].split('\t');
    const lower = first.map((c) => c.trim().toLowerCase());
    hadHeader = lower.some((c) => known.has(c));
    if (hadHeader) {
      for (let i = 0; i < lower.length; i++) {
        if (!lower[i]) continue;
        header.push(lower[i]);
        if (columns[lower[i]] === undefined) columns[lower[i]] = i;
      }
      maxColumns = first.length;
      start = 1;
    }
  }
  if (!hadHeader) {
    columnNames.forEach((name, index) => {
      columns[name] = index;
    });
  }
  const rows: string[][] = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const cells = line.split('\t');
    if (cells.length > maxColumns) maxColumns = cells.length;
    rows.push(cells);
  }
  for (const name of Object.keys(columns)) {
    if (columns[name] >= maxColumns) delete columns[name];
  }
  return { columns, header, rows, maxColumns, hadHeader, errors };
}
