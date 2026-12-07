/**
 * IniDocument —— INI 字节保真解析 / 编辑 / 原子写回（v2 后端核心）
 *
 * 参考实现：归档\v1.07-WinForms\inieditor\src\IniDocument.cs（只读参考，行为对齐）
 *
 * 字节保真是最高优先级：
 * - 严格 UTF-8 解码优先，遇到非法字节退回 Latin-1 逐字节保真；
 * - 记录 BOM 状态；逐行记录原始换行符（CRLF / LF / CR）；记录文件末尾是否带换行；
 *   因此「加载后原样保存」必须得到完全相同的字节（round-trip SHA 不变）；
 * - 编辑语义沿用 v1：SetValue 保留行首缩进、'=' 两侧空白与 ';' 行尾注释；
 *   RemoveKey 删除该段内所有同名键行；新增键追加到段内最后一个非空行后；
 * - Save() 用 Buffer 写临时文件 + 原子替换，写回时保留原编码/BOM/换行风格。
 *
 * 本文件只使用可被 Node 类型擦除的语法（禁 enum / namespace / 参数属性 / 装饰器）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { FileId, KeyValue } from '../types.ts';
import { ServiceError } from './errors.ts';
import { writeFileAtomicSync } from './atomic.ts';

/** 程序写入的标记注释前缀（与 v1 完全一致） */
export const EDITOR_MARKER = '[INI快速编辑器]';

/** 标记注释里支持的键（顺序即解析下标；来源 是 克隆自 的兼容写法） */
export const MARKER_KEYS: readonly string[] = ['创建于', '克隆自', '中文名', '英文名', '来源'];

/** 文档文本编码：UTF-8 或 Latin-1 回退 */
export type IniEncoding = 'utf8' | 'latin1';

/** 变更种类（仅内部使用，不写入 7 列变更日志） */
export type ChangeKind = '修改' | '新增' | '删除' | '新增段' | '注册';

/** 一条待写变更日志的记录（1-based 行号） */
export interface ChangeRecord {
  /** 逻辑文件标识（rulesmo / artmo）；非两个 ini 时可为 null */
  file: FileId | null;
  /** 文件名（如 rulesmo.ini），写日志「文件」列 */
  fileName: string;
  section: string;
  key: string;
  oldValue: string;
  newValue: string;
  /** 1-based 行号 */
  line: number;
  kind: ChangeKind;
}

/** 段内一行（0-based 行号；key 非空表示键行） */
export interface IniLineInfo {
  index: number;
  raw: string;
  key: string | null;
  isKey: boolean;
}

/** 一个 INI 段（body 行含空行与注释；endIndex 为下一段段头行，不含） */
export interface IniSection {
  name: string;
  /** 段头 0-based 行号 */
  headerIndex: number;
  /** 段尾（不含）0-based 行号 */
  endIndex: number;
  /** 段头之后到 endIndex 之前的所有行 */
  lines: IniLineInfo[];
  /** lines 中的键行子集 */
  keyLines: IniLineInfo[];
}

/** 程序创建（克隆/自建）段的信息，来自段内标记注释 */
export interface CreatedSectionInfo {
  file: FileId | null;
  fileName: string;
  section: string;
  createdAt: string;
  cloneFrom: string;
  cn: string;
  en: string;
  /** 段头 1-based 行号 */
  line: number;
}

/** 键行拆分结果：left 为 '=' 前原文，lead 为 '=' 后前导空白，value 为去空白去注释的值，pad 为值尾空白，comment 为 ';' 起注释 */
export interface KeyValueParts {
  left: string;
  lead: string;
  value: string;
  pad: string;
  comment: string;
}

/** 按行切分结果：lines 不含换行符；eols[i] 为 lines[i] 之后的换行符（最后一行可为空串） */
export interface SplitIniLinesResult {
  lines: string[];
  eols: string[];
}

/** UTF-8 BOM 字节 */
const UTF8_BOM: Buffer = Buffer.from([0xef, 0xbb, 0xbf]);

/** 注册行解析（与 v1 RegLineRe 一致）：缩进 + 数字 + 等号 + 注册名 + 行尾 */
const REG_LINE_RE = /^(\s*)(\d+)(\s*=\s*)(\S+)(.*)$/;

// ============================================================================
// 纯函数工具
// ============================================================================

/** 根据文件名识别逻辑文件（含 artmo → artmo；含 rulesmo → rulesmo；否则 null） */
export function detectFileId(filePathOrName: string): FileId | null {
  if (!filePathOrName) return null;
  const base = path.basename(filePathOrName).toLowerCase();
  if (base.includes('artmo')) return 'artmo';
  if (base.includes('rulesmo')) return 'rulesmo';
  return null;
}

/** SHA-256 小写十六进制 */
export function computeSha256(bytes: Uint8Array | string): string {
  const hash = createHash('sha256');
  hash.update(bytes);
  return hash.digest('hex');
}

/**
 * 解码 ini 字节：严格 UTF-8 优先；失败退回 Latin-1（逐字节保真）。
 * BOM 只按 UTF-8 BOM 识别并剥离（保存时按 hasBom 重新写入）。
 */
export function decodeIniBytes(bytes: Uint8Array): { text: string; encoding: IniEncoding; hasBom: boolean } {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  if (hasBom) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf.subarray(3));
      return { text, encoding: 'utf8', hasBom: true };
    } catch {
      // 含非 UTF-8 字节：整篇走 Latin-1，BOM 字节会变成 ï»¿ 字符，round-trip 仍逐字节保真
    }
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return { text, encoding: 'utf8', hasBom: false };
  } catch {
    return { text: buf.toString('latin1'), encoding: 'latin1', hasBom: false };
  }
}

/** 按文档编码/BOM 状态把文本编码回 Buffer */
export function encodeIniText(text: string, encoding: IniEncoding, hasBom: boolean): Buffer {
  const body = Buffer.from(text, encoding === 'latin1' ? 'latin1' : 'utf8');
  if (!hasBom) return body;
  return Buffer.concat([UTF8_BOM, body]);
}

/** 按行切分文本（识别 CRLF / LF / CR），并逐行保留原始换行符 */
export function splitIniLines(text: string): SplitIniLinesResult {
  const lines: string[] = [];
  const eols: string[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    let j = i;
    while (j < n) {
      const c = text.charCodeAt(j);
      if (c === 13 || c === 10) break;
      j++;
    }
    const line = text.slice(i, j);
    let eol = '';
    if (j < n) {
      if (text.charCodeAt(j) === 13 && j + 1 < n && text.charCodeAt(j + 1) === 10) {
        eol = '\r\n';
        j += 2;
      } else {
        eol = text.charAt(j);
        j += 1;
      }
    }
    lines.push(line);
    eols.push(eol);
    if (j >= n) break;
    i = j;
  }
  return { lines, eols };
}

/** 统计主体换行风格（新插入行使用）；全为空时默认 CRLF */
export function detectEolStyle(eols: readonly string[]): string {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (const eol of eols) {
    if (eol === '\r\n') crlf += 1;
    else if (eol === '\n') lf += 1;
    else if (eol === '\r') cr += 1;
  }
  if (crlf === 0 && lf === 0 && cr === 0) return '\r\n';
  if (crlf >= lf && crlf >= cr) return '\r\n';
  if (lf >= cr) return '\n';
  return '\r';
}

/**
 * 段头判定：去掉首尾空白后以 '[' 开头，含 ']' 且名字非空，']' 之后只允许空白或 ';'/':' 注释。
 * 与 v1.06 LiveSections.cs / extract_kb.py 的段头规则一致。
 */
export function parseSectionHeader(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const t = raw.trim();
  if (t.length < 3 || t.charAt(0) !== '[') return null;
  const close = t.indexOf(']');
  if (close < 1) return null;
  const rest = t.slice(close + 1).trim();
  if (rest.length > 0 && rest.charAt(0) !== ';' && rest.charAt(0) !== ':') return null;
  const name = t.slice(1, close).trim();
  return name.length > 0 ? name : null;
}

/** 键行判定（与 v1 TryParseKeyLine 一致）：非空、非 ';' 注释、'=' 前有非空键名 */
export function parseKeyLine(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const t = raw.trim();
  if (t.length === 0) return null;
  if (t.charAt(0) === ';') return null;
  const eq = t.indexOf('=');
  if (eq <= 0) return null;
  const key = t.slice(0, eq).trim();
  return key.length > 0 ? key : null;
}

/** 拆分键行：保留 '=' 前原文、'=' 后空白、值尾空白与 ';' 注释 */
export function splitKeyValue(raw: string): KeyValueParts {
  const parts: KeyValueParts = { left: '', lead: '', value: '', pad: '', comment: '' };
  if (raw == null) return parts;
  const eq = raw.indexOf('=');
  if (eq < 0) {
    parts.left = raw;
    return parts;
  }
  parts.left = raw.slice(0, eq);
  const after = raw.slice(eq + 1);
  let p = 0;
  while (p < after.length && (after.charAt(p) === ' ' || after.charAt(p) === '\t')) p++;
  parts.lead = after.slice(0, p);
  const body = after.slice(p);
  const ci = body.indexOf(';');
  const core = ci >= 0 ? body.slice(0, ci) : body;
  parts.comment = ci >= 0 ? body.slice(ci) : '';
  let e = core.length;
  while (e > 0 && (core.charAt(e - 1) === ' ' || core.charAt(e - 1) === '\t')) e--;
  parts.value = core.slice(0, e);
  parts.pad = core.slice(e);
  return parts;
}

/** 替换键行的值，保留 '=' 前原文、'=' 后空白、值尾空白与 ';' 注释（与 v1 ReplaceValue 一致） */
export function replaceKeyValue(raw: string, newValue: string): string {
  if (raw == null) return raw;
  const eq = raw.indexOf('=');
  if (eq < 0) return raw;
  const left = raw.slice(0, eq);
  const after = raw.slice(eq + 1);
  let p = 0;
  while (p < after.length && (after.charAt(p) === ' ' || after.charAt(p) === '\t')) p++;
  const lead = after.slice(0, p);
  const body = after.slice(p);
  const ci = body.indexOf(';');
  const core = ci >= 0 ? body.slice(0, ci) : body;
  const comment = ci >= 0 ? body.slice(ci) : '';
  let e = core.length;
  while (e > 0 && (core.charAt(e - 1) === ' ' || core.charAt(e - 1) === '\t')) e--;
  const pad = core.slice(e);
  return left + '=' + lead + newValue + pad + comment;
}

/** 是否为程序标记注释行：trim 后以 ';' 开头且含 [INI快速编辑器] */
export function isEditorMarkerComment(raw: string | null | undefined): boolean {
  if (raw == null) return false;
  const t = raw.trim();
  if (t.length === 0 || t.charAt(0) !== ';') return false;
  return t.includes(EDITOR_MARKER);
}

/** 是否纯数字（注册行键名判定） */
export function isDigits(value: string): boolean {
  if (!value || value.length === 0) return false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charAt(i);
    if (c < '0' || c > '9') return false;
  }
  return true;
}

/** 从 start 起找「键 + 可选空格 + 冒号」的键位置；找不到返回 -1 */
function findKeyColon(text: string, key: string, start: number): number {
  let at = text.indexOf(key, start);
  while (at >= 0) {
    let i = at + key.length;
    while (i < text.length && (text.charAt(i) === ' ' || text.charAt(i) === '\t')) i++;
    if (i < text.length && (text.charAt(i) === '：' || text.charAt(i) === ':')) return at;
    at = text.indexOf(key, at + key.length);
  }
  return -1;
}

/**
 * 解析标记之后的「键：值」片段，写入 values（首值优先，不覆盖已有值）。
 * 支持一行多键（值到下一个标记键为止），全角/半角冒号均可。
 * 顺序须与 MARKER_KEYS 一致：0=创建于 1=克隆自 2=中文名 3=英文名 4=来源。
 */
export function parseMarkerPairs(tail: string, keys: readonly string[], values: string[]): void {
  if (!tail || tail.length === 0) return;
  let pos = 0;
  while (pos < tail.length) {
    let bestAt = -1;
    let bestKey = -1;
    for (let k = 0; k < keys.length; k++) {
      const at = findKeyColon(tail, keys[k], pos);
      if (at < 0) continue;
      if (bestAt < 0 || at < bestAt) {
        bestAt = at;
        bestKey = k;
      }
    }
    if (bestAt < 0 || bestKey < 0) break;
    let colon = bestAt + keys[bestKey].length;
    while (colon < tail.length && (tail.charAt(colon) === ' ' || tail.charAt(colon) === '\t')) colon++;
    const vstart = colon + 1;
    let vend = tail.length;
    for (let k = 0; k < keys.length; k++) {
      const at = findKeyColon(tail, keys[k], vstart);
      if (at >= 0 && at < vend) vend = at;
    }
    const val = tail.slice(vstart, vend).trim();
    if (val.length > 0 && values[bestKey].length === 0) values[bestKey] = val;
    pos = vend > bestAt ? vend : tail.length;
  }
}

/** 注册行/段落注释规整为单行：去换行/制表符、首尾空白与多余行首 ';' */
export function normalizeMarkerComment(comment: string | null | undefined): string {
  if (comment == null) return '';
  let s = comment.replace(/\r/g, ' ').replace(/\n/g, ' ').replace(/\t/g, ' ').trim();
  while (s.length > 0 && s.charAt(0) === ';') s = s.slice(1).trim();
  return s;
}

/** 解析「含 [段头] 的段文本」→ 段名 + 正文行（正文去掉末尾空行） */
/** 把标记文本规范成注释行（自动补 '; '） */
export function normalizeMarkerLine(marker: string): string {
  const text = String(marker ?? '').trim();
  if (text.length === 0) return '';
  return text.startsWith(';') ? text : '; ' + text;
}

export function parseSectionText(sectionText: string): { name: string; bodyLines: string[] } {
  if (sectionText == null) throw new ServiceError('BAD_REQUEST', '段文本为空');
  const split = splitIniLines(sectionText.replace(/\r\n/g, '\n').replace(/\r/g, '\n'));
  if (split.lines.length === 0) throw new ServiceError('BAD_REQUEST', '段文本为空');
  const name = parseSectionHeader(split.lines[0]);
  if (name == null) throw new ServiceError('BAD_REQUEST', '段文本首行不是有效的 [段头]');
  const bodyLines = split.lines.slice(1);
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === '') bodyLines.pop();
  return { name, bodyLines };
}

// ============================================================================
// IniDocument
// ============================================================================

/**
 * 一个 ini 文件的内存表示与编辑入口。
 *
 * 行号约定：内部 0-based（lines / headerIndex / index），对外接口（变更记录、查询）1-based。
 */
export class IniDocument {
  /** 绝对路径；纯内存文档可为空串 */
  filePath = '';
  /** 文件名（如 rulesmo.ini） */
  fileName = '';
  /** 逻辑文件标识（rulesmo / artmo），由文件名推断，可为 null */
  fileId: FileId | null = null;
  /** 行文本（不含换行符） */
  lines: string[] = [];
  /** 逐行换行符：eols[i] 是 lines[i] 之后的换行；最后一行可为空串（表示文件末尾无换行） */
  eols: string[] = [];
  /** 文本编码 */
  encoding: IniEncoding = 'utf8';
  /** 是否带 UTF-8 BOM */
  hasBom = false;
  /** 加载时整篇是否按 UTF-8 成功解码（中文标记注释需要 UTF-8） */
  isUtf8Text = true;
  /** 新增行使用的默认换行符（取原文主体风格） */
  defaultEol = '\r\n';
  /** 段列表（reindex 后有效） */
  sections: IniSection[] = [];
  /** 段名小写 → 段列表（同名段可能多个） */
  sectionsByName: Map<string, IniSection[]> = new Map();
  /** 待保存变更记录 */
  pendingChanges: ChangeRecord[] = [];
  /** 最近一次 Save 是否因为无变更而跳过 */
  lastSaveSkipped = false;

  private _loadedHash = '';

  private constructor() {}

  // ---------------------------------------------------------------- 加载

  /** 从磁盘加载 ini 文件（保持字节风格） */
  static load(filePath: string): IniDocument {
    if (!filePath) throw new ServiceError('BAD_REQUEST', '未指定 ini 文件路径');
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(filePath);
    } catch {
      throw new ServiceError('NOT_FOUND', `找不到 ini 文件：${filePath}`, { path: filePath });
    }
    return IniDocument.fromBytes(bytes, filePath);
  }

  /** 从字节构建（保存回写时字节风格不变） */
  static fromBytes(bytes: Uint8Array, filePath = ''): IniDocument {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const doc = new IniDocument();
    doc.filePath = filePath ? path.resolve(filePath) : '';
    doc.fileName = filePath ? path.basename(doc.filePath) : '';
    doc.fileId = detectFileId(doc.fileName);
    const decoded = decodeIniBytes(buf);
    doc.encoding = decoded.encoding;
    doc.hasBom = decoded.hasBom;
    doc.isUtf8Text = decoded.encoding === 'utf8';
    const split = splitIniLines(decoded.text);
    doc.lines = split.lines;
    doc.eols = split.eols;
    doc.defaultEol = detectEolStyle(split.eols);
    doc._loadedHash = computeSha256(buf);
    doc.reindex();
    return doc;
  }

  /** 从文本构建纯内存文档（测试/新建用） */
  static fromText(text: string, filePath = ''): IniDocument {
    return IniDocument.fromBytes(Buffer.from(text, 'utf8'), filePath);
  }

  /** 加载时磁盘字节的 SHA-256（小写十六进制） */
  get loadedHash(): string {
    return this._loadedHash;
  }

  /** 原文是否以换行结尾（最后一行有换行符） */
  get endsWithNewline(): boolean {
    return this.eols.length > 0 && this.eols[this.eols.length - 1] !== '';
  }

  /** 行数（与 v1 Lines.Count 一致，不含末尾空行） */
  get lineCount(): number {
    return this.lines.length;
  }

  /** 文档完整文本（保留原始换行风格） */
  toText(): string {
    let out = '';
    for (let i = 0; i < this.lines.length; i++) out += this.lines[i] + this.eols[i];
    return out;
  }

  /** 编码回 Buffer（保留原编码与 BOM 状态） */
  toBytes(): Buffer {
    return encodeIniText(this.toText(), this.encoding, this.hasBom);
  }

  // ---------------------------------------------------------------- 内部行操作（维护 lines/eols 不变量）

  /** 在 idx 处插入一行；idx >= lines.length 表示追加到末尾 */
  private insertLineAt(idx: number, raw: string, eol: string = this.defaultEol): void {
    const len = this.lines.length;
    if (idx >= len) {
      if (len === 0) {
        this.lines.push(raw);
        this.eols.push('');
        return;
      }
      if (this.eols[len - 1] === '') this.eols[len - 1] = eol;
      this.lines.push(raw);
      this.eols.push('');
      return;
    }
    this.lines.splice(idx, 0, raw);
    this.eols.splice(idx, 0, eol);
  }

  /** 删除 idx 处一行；删除末行时把它的换行状态转移给新的末行（保持「末尾是否换行」风格） */
  private removeLineAt(idx: number): void {
    const isLast = idx === this.lines.length - 1;
    this.lines.splice(idx, 1);
    if (isLast) {
      const removedEol = this.eols.pop();
      if (this.lines.length > 0) this.eols[this.lines.length - 1] = removedEol == null ? '' : removedEol;
    } else {
      this.eols.splice(idx, 1);
    }
  }

  private ensureTrailingNewline(): void {
    if (this.lines.length === 0) return;
    if (this.eols[this.eols.length - 1] === '') this.eols[this.eols.length - 1] = this.defaultEol;
  }

  // ---------------------------------------------------------------- 段索引

  /** 重建段索引（修改 lines 后调用） */
  reindex(): void {
    this.sections = [];
    this.sectionsByName = new Map();
    let cur: IniSection | null = null;
    for (let i = 0; i < this.lines.length; i++) {
      const raw = this.lines[i];
      const name = parseSectionHeader(raw);
      if (name != null) {
        if (cur != null) cur.endIndex = i;
        cur = { name, headerIndex: i, endIndex: this.lines.length, lines: [], keyLines: [] };
        this.sections.push(cur);
        const key = name.toLowerCase();
        const list = this.sectionsByName.get(key);
        if (list == null) this.sectionsByName.set(key, [cur]);
        else list.push(cur);
      } else if (cur != null) {
        const key = parseKeyLine(raw);
        const info: IniLineInfo = { index: i, raw, key, isKey: key != null };
        cur.lines.push(info);
        if (info.isKey) cur.keyLines.push(info);
      }
    }
  }

  /** 查找第一个同名段（大小写不敏感）；找不到返回 null */
  findSection(name: string): IniSection | null {
    const list = this.findSections(name);
    return list.length > 0 ? list[0] : null;
  }

  /** 查找所有同名段（大小写不敏感） */
  findSections(name: string): IniSection[] {
    if (!name) return [];
    return this.sectionsByName.get(name.trim().toLowerCase()) ?? [];
  }

  /** 是否存在同名段 */
  hasSection(name: string): boolean {
    return this.findSections(name).length > 0;
  }

  /** 段头 1-based 行号（找不到返回 -1） */
  getSectionStartLine(name: string): number {
    const sec = this.findSection(name);
    return sec == null ? -1 : sec.headerIndex + 1;
  }

  /** 段最后一行 1-based 行号（找不到返回 -1） */
  getSectionEndLine(name: string): number {
    const sec = this.findSection(name);
    return sec == null ? -1 : sec.endIndex;
  }

  /** 段完整文本（含段头；行间用检测到的默认换行符连接，不含段末换行） */
  getSectionText(name: string): string {
    const sec = this.findSection(name);
    if (sec == null) return '';
    const rows = this.lines.slice(sec.headerIndex, sec.endIndex);
    return rows.join(this.defaultEol);
  }

  /** 段原始行（含段头） */
  getSectionRawLines(name: string): string[] {
    const sec = this.findSection(name);
    return sec == null ? [] : this.lines.slice(sec.headerIndex, sec.endIndex);
  }

  /** 1-based 行号取原始行文本（越界返回 null） */
  getRawLine(line1Based: number): string | null {
    const idx = line1Based - 1;
    if (idx < 0 || idx >= this.lines.length) return null;
    return this.lines[idx];
  }

  // ---------------------------------------------------------------- 键值查询

  /** 段内最后一个同名键的最后一个键行（找不到返回 null） */
  private findLastKeyLine(section: string, key: string): IniLineInfo | null {
    if (key == null) return null;
    const sec = this.findSection(section);
    if (sec == null) return null;
    const want = key.trim().toLowerCase();
    for (let i = sec.keyLines.length - 1; i >= 0; i--) {
      const line = sec.keyLines[i];
      if ((line.key as string).toLowerCase() === want) return line;
    }
    return null;
  }

  /** 取段内某键的值（去注释去空白；最后一个同名键生效）；不存在返回 null */
  getValue(section: string, key: string): string | null {
    const line = this.findLastKeyLine(section, key);
    if (line == null) return null;
    return splitKeyValue(line.raw).value;
  }

  /** 取段内所有键值（同名键后者覆盖前者，顺序按首次出现；行号为生效行 1-based） */
  getKeyValues(section: string): KeyValue[] {
    const sec = this.findSection(section);
    if (sec == null) return [];
    const order: string[] = [];
    const map = new Map<string, KeyValue>();
    for (const line of sec.keyLines) {
      const key = line.key as string;
      const lower = key.toLowerCase();
      const value = splitKeyValue(line.raw).value;
      const existing = map.get(lower);
      if (existing == null) {
        order.push(lower);
        map.set(lower, { key, value, line: line.index + 1 });
      } else {
        map.set(lower, { key: existing.key, value, line: line.index + 1 });
      }
    }
    return order.map((k) => map.get(k) as KeyValue);
  }

  /** 某键生效行 1-based 行号；不存在返回 -1 */
  getKeyLine(section: string, key: string): number {
    const line = this.findLastKeyLine(section, key);
    return line == null ? -1 : line.index + 1;
  }

  /** 段内出现重复键的键名（保留大小写，按首次出现顺序） */
  getDuplicateKeys(section: string): string[] {
    const sec = this.findSection(section);
    if (sec == null) return [];
    const seen = new Map<string, string>();
    const dup: string[] = [];
    const reported = new Set<string>();
    for (const line of sec.keyLines) {
      const lower = (line.key as string).toLowerCase();
      if (seen.has(lower) && !reported.has(lower)) {
        reported.add(lower);
        dup.push(seen.get(lower) as string);
      } else if (!seen.has(lower)) {
        seen.set(lower, line.key as string);
      }
    }
    return dup;
  }

  /** 新增键的插入位置（0-based）：段内最后一个非空行之后；全空则段头之后 */
  private findInsertIndex(sec: IniSection): number {
    for (let i = sec.endIndex - 1; i > sec.headerIndex; i--) {
      if (this.lines[i].trim().length > 0) return i + 1;
    }
    return sec.headerIndex + 1;
  }

  /** 新增键预计插入的 1-based 行号（供预览） */
  getInsertLine(section: string): number {
    const sec = this.findSection(section);
    if (sec == null) return -1;
    return this.findInsertIndex(sec) + 1;
  }

  // ---------------------------------------------------------------- 编辑

  /** 设置键值（保留行首缩进/等号后空白/行尾注释；键不存在则追加） */
  setValue(section: string, key: string, newValue: string | null): void {
    if (key == null) throw new ServiceError('BAD_REQUEST', '键名不能为空');
    const sec = this.findSection(section);
    if (sec == null) throw new ServiceError('BAD_REQUEST', `段不存在：[${section}]`);
    const target = this.findLastKeyLine(section, key);
    if (target == null) {
      this.addOrSetKey(section, key, newValue == null ? '' : newValue);
      return;
    }
    const value = newValue == null ? '' : String(newValue).trim();
    const parts = splitKeyValue(target.raw);
    if (parts.value === value) return;
    const newRaw = parts.left + '=' + parts.lead + value + parts.pad + parts.comment;
    this.lines[target.index] = newRaw;
    target.raw = newRaw;
    this.addChange(section, target.key as string, parts.value, value, target.index + 1, '修改');
  }

  /** 新增或设置键（键不存在时追加到段内最后一个非空行后） */
  addOrSetKey(section: string, key: string, value: string | null): void {
    if (key == null) throw new ServiceError('BAD_REQUEST', '键名不能为空');
    const sec = this.findSection(section);
    if (sec == null) throw new ServiceError('BAD_REQUEST', `段不存在：[${section}]`);
    if (this.findLastKeyLine(section, key) != null) {
      this.setValue(section, key, value);
      return;
    }
    let keyText = key.trim();
    while (keyText.endsWith('=')) keyText = keyText.slice(0, -1).trimEnd();
    if (keyText.length === 0) throw new ServiceError('BAD_REQUEST', '键名为空');
    const valueText = value == null ? '' : String(value).trim();
    const newRaw = keyText + '=' + valueText;
    const insertAt = this.findInsertIndex(sec);
    this.insertLineAt(insertAt, newRaw);
    this.reindex();
    this.addChange(section, keyText, '', valueText, insertAt + 1, '新增');
  }

  /** 删除段内所有同名键行；日志行号取第一处、旧值取最后一处 */
  removeKey(section: string, key: string): void {
    if (key == null) throw new ServiceError('BAD_REQUEST', '键名不能为空');
    const sec = this.findSection(section);
    if (sec == null) throw new ServiceError('BAD_REQUEST', `段不存在：[${section}]`);
    const want = key.trim().toLowerCase();
    const indexes: number[] = [];
    let lastValue = '';
    let firstLine1 = -1;
    for (const line of sec.keyLines) {
      if ((line.key as string).toLowerCase() !== want) continue;
      lastValue = splitKeyValue(line.raw).value;
      indexes.push(line.index);
      if (firstLine1 < 0) firstLine1 = line.index + 1;
    }
    if (indexes.length === 0) return;
    indexes.sort((a, b) => a - b);
    for (let i = indexes.length - 1; i >= 0; i--) this.removeLineAt(indexes[i]);
    this.reindex();
    this.addChange(section, key.trim(), lastValue, '', firstLine1, '删除');
  }

  /**
   * 删除一个段（段头 + 正文，含段尾空行）；返回是否删除。
   * 用于「自建内容」成段删除；只删除内存行，保存仍走 persistDirtyDocuments。
   */
  removeSection(section: string): boolean {
    const sec = this.findSection(section);
    if (sec == null) return false;
    const start = sec.headerIndex;
    const end = sec.endIndex;
    const headerLine1 = start + 1;
    for (let i = end - 1; i >= start; i--) this.removeLineAt(i);
    // 段位于文件中间时，若删除后前后都是空行，去掉一个多余空行
    if (start > 0 && start < this.lines.length && this.lines[start - 1].trim() === '' && this.lines[start].trim() === '') {
      this.removeLineAt(start);
    }
    this.reindex();
    this.addChange(section, '(整段)', '整段', '', headerLine1, '删除');
    return true;
  }

  /** 段内是否已有包含 prefix 的标记注释行 */
  getSectionMarkerLine(section: string, prefix: string): string {
    const sec = this.findSection(section);
    if (sec == null) return '';
    const want = prefix.trim();
    for (const line of sec.lines) {
      if (line.raw.trim().startsWith(want)) return line.raw.trim();
    }
    return '';
  }

  /**
   * 设置/移除段首的自建内容标记注释（如 `; [INI快速编辑器] 自建图标：xxx`）。
   * marker 为 null 时移除所有同 prefix 标记；返回是否有变化。
   */
  setSectionMarker(section: string, prefix: string, marker: string | null): boolean {
    const sec = this.findSection(section);
    if (sec == null) throw new ServiceError('BAD_REQUEST', `段不存在：[${section}]`);
    const wantPrefix = prefix.trim();
    const existing = sec.lines.filter((line) => line.raw.trim().startsWith(wantPrefix));
    const desired = marker == null ? null : normalizeMarkerLine(marker);
    if (desired == null) {
      if (existing.length === 0) return false;
      const firstLine = existing[0].index + 1;
      const oldText = existing.map((line) => line.raw.trim()).join(' | ');
      for (let i = existing.length - 1; i >= 0; i--) this.removeLineAt(existing[i].index);
      this.reindex();
      this.addChange(section, '(标记)', oldText, '', firstLine, '删除');
      return true;
    }
    const same = existing.length === 1 && existing[0].raw.trim() === desired;
    if (same) return false;
    const oldText = existing.map((line) => line.raw.trim()).join(' | ');
    for (let i = existing.length - 1; i >= 0; i--) this.removeLineAt(existing[i].index);
    this.insertLineAt(this.findSection(section)!.headerIndex + 1, desired);
    this.reindex();
    this.addChange(section, '(标记)', oldText, desired, this.findSection(section)!.headerIndex + 2, '修改');
    return true;
  }

  /** 注册行的原始注释（';' 起；无则空串） */
  getRegistrationComment(registryTable: string, regName: string): string {
    const sec = this.findSection(registryTable);
    if (sec == null) return '';
    const want = String(regName ?? '').trim().toLowerCase();
    for (let i = sec.keyLines.length - 1; i >= 0; i--) {
      const line = sec.keyLines[i];
      if (!isDigits(line.key as string)) continue;
      if (splitKeyValue(line.raw).value.toLowerCase() !== want) continue;
      return splitKeyValue(line.raw).comment.trim();
    }
    return '';
  }

  /**
   * 设置/移除注册行尾部的自建内容关键词（保留原有其它注释）。
   * marker 为 null 时只移除同 prefix 的标记。
   */
  setRegistrationMarker(registryTable: string, regName: string, prefix: string, marker: string | null): boolean {
    const sec = this.findSection(registryTable);
    if (sec == null) throw new ServiceError('BAD_REQUEST', `注册表不存在：[${registryTable}]`);
    const want = String(regName ?? '').trim().toLowerCase();
    const wantPrefix = prefix.trim();
    for (let i = sec.keyLines.length - 1; i >= 0; i--) {
      const line = sec.keyLines[i];
      if (!isDigits(line.key as string)) continue;
      const parts = splitKeyValue(line.raw);
      if (parts.value.toLowerCase() !== want) continue;
      const segments = parts.comment
        .split(';')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      const wantToken = normalizeMarkerComment(wantPrefix);
      const kept = segments.filter((segment) => !segment.includes(wantToken));
      const desired = marker == null ? null : normalizeMarkerLine(marker);
      const nextSegments = desired == null ? kept : [...kept.filter((s) => s !== normalizeMarkerComment(desired)), normalizeMarkerComment(desired)];
      const comment = nextSegments.length > 0 ? ' ; ' + nextSegments.join(' ; ') : '';
      const nextRaw = parts.left + '=' + parts.lead + parts.value + (comment ? parts.pad : '') + comment;
      if (nextRaw === line.raw) return false;
      this.lines[line.index] = nextRaw;
      line.raw = nextRaw;
      this.reindex();
      this.addChange(registryTable, parts.value, parts.comment, comment, line.index + 1, '修改');
      return true;
    }
    return false;
  }

  /** 删除注册行（数字=注册名）；返回被删除行信息或 null */
  removeRegistration(registryTable: string, regName: string): { line: number; raw: string } | null {
    const sec = this.findSection(registryTable);
    if (sec == null) return null;
    const want = String(regName ?? '').trim().toLowerCase();
    for (let i = sec.keyLines.length - 1; i >= 0; i--) {
      const line = sec.keyLines[i];
      if (!isDigits(line.key as string)) continue;
      const parts = splitKeyValue(line.raw);
      if (parts.value.toLowerCase() !== want) continue;
      const raw = line.raw;
      const line1 = line.index + 1;
      this.removeLineAt(line.index);
      this.reindex();
      this.addChange(registryTable, parts.value, raw, '', line1, '删除');
      return { line: line1, raw };
    }
    return null;
  }

  /**
   * 末尾追加新段（段头 + 正文行）；上一条非空时自动先加一个空行。
   * 返回段头 1-based 行号。段已存在则抛 CONFLICT。
   */
  appendSection(name: string, bodyLines: readonly string[] = []): number {
    if (name == null) throw new ServiceError('BAD_REQUEST', '段名不能为空');
    const cleanName = name.trim();
    if (cleanName.length === 0) throw new ServiceError('BAD_REQUEST', '段名不能为空');
    if (cleanName.includes('[') || cleanName.includes(']')) {
      throw new ServiceError('BAD_REQUEST', `段名不能包含方括号：${cleanName}`);
    }
    if (this.findSections(cleanName).length > 0) {
      throw new ServiceError('CONFLICT', `段 [${cleanName}] 已存在，不能重复插入`);
    }
    const block: string[] = [];
    const lastRaw = this.lines.length > 0 ? this.lines[this.lines.length - 1] : '';
    const needBlank = this.lines.length > 0 && lastRaw.trim().length > 0;
    if (needBlank) block.push('');
    block.push(`[${cleanName}]`);
    for (const bodyLine of bodyLines) block.push(bodyLine == null ? '' : String(bodyLine));
    const headerLine = this.lines.length + (needBlank ? 1 : 0) + 1;
    for (const raw of block) this.insertLineAt(this.lines.length, raw);
    this.ensureTrailingNewline();
    this.reindex();
    this.addChange(cleanName, '', '', '新建段', headerLine, '新增段');
    return headerLine;
  }

  /** 末尾追加一个「含 [段头] 的段文本」 */
  appendSectionText(sectionText: string): number {
    const parsed = parseSectionText(sectionText);
    return this.appendSection(parsed.name, parsed.bodyLines);
  }

  /** v1 命名兼容：插入段（始终追加到文件末尾） */
  insertSection(name: string, bodyLines: readonly string[] = []): number {
    return this.appendSection(name, bodyLines);
  }

  /** 注册行预计插入位置（0-based，供预览） */
  getRegistrationInsertIndex(registryTable: string): number {
    const sec = this.findSection(registryTable);
    if (sec == null) throw new ServiceError('BAD_REQUEST', `注册表不存在：[${registryTable}]`);
    let lastLineIdx = -1;
    for (const line of sec.keyLines) {
      if (REG_LINE_RE.test(line.raw)) lastLineIdx = Math.max(lastLineIdx, line.index);
    }
    return lastLineIdx >= 0 ? lastLineIdx + 1 : sec.headerIndex + 1;
  }

  /** 注册表当前最大编号（无数字注册行返回 0） */
  maxRegistrationNumber(registryTable: string): number {
    const sec = this.findSection(registryTable);
    if (sec == null) return 0;
    let max = 0;
    for (const line of sec.keyLines) {
      if (!/^\d+$/.test(line.key as string)) continue;
      const n = Number.parseInt(line.key as string, 10);
      if (Number.isFinite(n) && n > max) max = n;
    }
    return max;
  }

  /**
   * 追加注册行：编号 = 现有最大编号 + 1，缩进/等号风格沿用注册表最后一行的写法。
   * comment 非空时在行尾追加 " ; <comment>"（用于写 中文名/英文名/克隆自 标记）。
   * 返回新编号；注册名已存在则抛 CONFLICT。
   */
  appendRegistration(registryTable: string, regName: string, comment?: string | null): number {
    if (registryTable == null) throw new ServiceError('BAD_REQUEST', '注册表名不能为空');
    if (regName == null || regName.trim().length === 0) throw new ServiceError('BAD_REQUEST', '注册名不能为空');
    const name = regName.trim();
    const sec = this.findSection(registryTable);
    if (sec == null) throw new ServiceError('BAD_REQUEST', `注册表不存在：[${registryTable}]`);

    let maxNum = 0;
    let lastLineIdx = -1;
    let indent = '';
    let sep = '=';
    let tailPad = '';
    for (const line of sec.keyLines) {
      const m = REG_LINE_RE.exec(line.raw);
      if (m == null) continue;
      const num = Number.parseInt(m[2], 10);
      if (Number.isFinite(num) && num > maxNum) maxNum = num;
      if (line.index > lastLineIdx) {
        lastLineIdx = line.index;
        indent = m[1];
        sep = m[3];
        const tail = m[5];
        tailPad = tail.trim().length === 0 ? tail : '';
      }
      if (m[4].toLowerCase() === name.toLowerCase()) {
        throw new ServiceError('CONFLICT', `注册名已存在：[${registryTable}] 中已有 ${name}`);
      }
    }

    const newNum = maxNum + 1;
    let newLine = indent + String(newNum) + sep + name + tailPad;
    const cmt = normalizeMarkerComment(comment);
    if (cmt.length > 0) newLine += ' ; ' + cmt;
    const insertAt = lastLineIdx >= 0 ? lastLineIdx + 1 : sec.headerIndex + 1;
    this.insertLineAt(insertAt, newLine);
    this.reindex();
    this.addChange(registryTable, name, '', `${newNum}=${name}`, insertAt + 1, '注册');
    return newNum;
  }

  /** 全文件注册行扫描：某个值是否已被注册（不区分大小写） */
  isRegisteredName(name: string): boolean {
    if (name == null || name.trim().length === 0) return false;
    const want = name.trim().toLowerCase();
    for (const sec of this.sections) {
      for (const line of sec.keyLines) {
        if (!isDigits(line.key as string)) continue;
        if (splitKeyValue(line.raw).value.toLowerCase() === want) return true;
      }
    }
    return false;
  }

  /** 注册行 1-based 行号（注册表内「数字=注册名」那行；找不到返回 -1） */
  getRegistrationLine(registryTable: string, regName: string): number {
    const sec = this.findSection(registryTable);
    if (sec == null || regName == null) return -1;
    const want = regName.trim().toLowerCase();
    for (let i = sec.keyLines.length - 1; i >= 0; i--) {
      const line = sec.keyLines[i];
      if (!isDigits(line.key as string)) continue;
      if (splitKeyValue(line.raw).value.toLowerCase() === want) return line.index + 1;
    }
    return -1;
  }

  /** 找出某段名登记在哪个注册表（扫描所有「数字=段名」注册行）；找不到返回 null */
  findRegistryTable(sectionName: string): string | null {
    if (sectionName == null) return null;
    const want = sectionName.trim().toLowerCase();
    for (const sec of this.sections) {
      for (const line of sec.keyLines) {
        if (!isDigits(line.key as string)) continue;
        if (splitKeyValue(line.raw).value.toLowerCase() === want) return sec.name;
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- v2 标记注释

  /** 扫描本文件所有段内的标记注释行，按段头行号升序返回 */
  findCreatedSections(): CreatedSectionInfo[] {
    const result: CreatedSectionInfo[] = [];
    for (const sec of this.sections) {
      let info: CreatedSectionInfo | null = null;
      for (const line of sec.lines) {
        if (!isEditorMarkerComment(line.raw)) continue;
        const text = line.raw.trimStart();
        const mi = text.indexOf(EDITOR_MARKER);
        if (mi < 0) continue;
        const tail = text.slice(mi + EDITOR_MARKER.length);
        const vals: string[] = MARKER_KEYS.map(() => '');
        parseMarkerPairs(tail, MARKER_KEYS, vals);
        if (info == null) {
          info = {
            file: this.fileId,
            fileName: this.fileName,
            section: sec.name,
            createdAt: '',
            cloneFrom: '',
            cn: '',
            en: '',
            line: sec.headerIndex + 1,
          };
        }
        if (info.createdAt.length === 0) info.createdAt = vals[0];
        if (info.cloneFrom.length === 0) info.cloneFrom = vals[1].length > 0 ? vals[1] : vals[4];
        if (info.cn.length === 0) info.cn = vals[2];
        if (info.en.length === 0) info.en = vals[3];
      }
      if (info != null) result.push(info);
    }
    return result;
  }

  /** 该段的克隆来源（`克隆自：X` / 兼容 `来源：X`）；无标记返回空串 */
  getCloneSource(sectionName: string): string {
    const sec = this.findSection(sectionName);
    if (sec == null) return '';
    for (const line of sec.lines) {
      if (!isEditorMarkerComment(line.raw)) continue;
      const text = line.raw.trimStart();
      const mi = text.indexOf(EDITOR_MARKER);
      if (mi < 0) continue;
      const vals: string[] = MARKER_KEYS.map(() => '');
      parseMarkerPairs(text.slice(mi + EDITOR_MARKER.length), MARKER_KEYS, vals);
      if (vals[1].length > 0) return vals[1];
      if (vals[4].length > 0) return vals[4];
    }
    return '';
  }

  // ---------------------------------------------------------------- 变更记录 / 保存

  private addChange(section: string, key: string, oldValue: string, newValue: string, line: number, kind: ChangeKind): void {
    this.pendingChanges.push({
      file: this.fileId,
      fileName: this.fileName,
      section,
      key,
      oldValue,
      newValue,
      line,
      kind,
    });
  }

  /** 待保存变更记录副本 */
  getPendingChanges(): ChangeRecord[] {
    return this.pendingChanges.slice();
  }

  /** 清空待保存变更（例如放弃编辑后重新加载） */
  clearPendingChanges(): void {
    this.pendingChanges = [];
  }

  /** 磁盘文件当前内容的 SHA-256（小写十六进制）；不存在返回空串 */
  getHash(): string {
    if (!this.filePath) return '';
    try {
      return computeSha256(fs.readFileSync(this.filePath));
    } catch {
      return '';
    }
  }

  /**
   * 保存：无待保存变更时跳过（skipped=true）；
   * 有变更时先校验磁盘文件未被外部修改（默认对比加载时 hash，可用 expectedSha 指定），
   * 然后 Buffer 写临时文件并原子替换，保留原编码/BOM/换行风格。
   */
  save(options?: { expectedSha?: string | null; force?: boolean }): { skipped: boolean; bytes: number; sha256: string; lines: number } {
    this.lastSaveSkipped = false;
    const force = options != null && options.force === true;
    if (this.pendingChanges.length === 0 && !force) {
      this.lastSaveSkipped = true;
      const bytes = this.toBytes();
      return { skipped: true, bytes: bytes.length, sha256: this._loadedHash, lines: this.lines.length };
    }
    const expected = options != null && options.expectedSha != null ? options.expectedSha : this._loadedHash;
    if (expected != null && expected.length > 0) {
      const current = this.getHash();
      if (current.length > 0 && current !== expected) {
        throw new ServiceError('STALE_FILE', '文件已被外部修改，请重新加载', {
          filePath: this.filePath,
          expectedSha: expected,
          currentSha: current,
        });
      }
    }
    const bytes = this.toBytes();
    this.writeAtomic(bytes);
    const sha256 = computeSha256(bytes);
    this._loadedHash = sha256;
    this.pendingChanges = [];
    return { skipped: false, bytes: bytes.length, sha256, lines: this.lines.length };
  }

  /** 临时文件 + 原子替换 */
  private writeAtomic(bytes: Buffer): void {
    if (!this.filePath) throw new ServiceError('INTERNAL', '未指定文件路径，无法保存');
    try {
      writeFileAtomicSync(this.filePath, bytes);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ServiceError('WRITE_DENIED', `写入文件失败：${message}`, { path: this.filePath });
    }
  }
}
