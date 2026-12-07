/**
 * ini-scan.ts —— 构建期 / 统计用的「宽松」INI 扫描器（不是运行时编辑用的字节保真解析器）
 *
 * 与 backend-ini 的 IniDocument 分工：
 * - IniDocument 负责编辑/保存/字节保真；
 * - 本扫描器只读、只用于构建知识库与统计：段头判定、Key= 行、行内 `;` 注释剥离、
 *   注册表集合、段类型分类。口径与 v1 extract_kb.py 的 scan_sections / build_type_map /
 *   collect_ini_keys 一致（便于与 data/raw/sections.tsv 对齐）。
 *
 * 导出：
 * - `scanIniText(text, file)`：→ IniScanResult（段列表 + 按名索引 + 行数）
 * - `buildRegistryTypeMap(rules)`：注册名 → 段类型 + 各注册表条目数（v1 build_type_map）
 * - `classifySection(section, typeMap)`：段类型（rulesmo：注册名→类型，全局段→global，
 *   其余→other；artmo 一律 art）
 * - `buildRegistrySets(rules, art)`：目标注册表 id → 可解析名字集合（大写）
 * - `isValidFieldKey(key)`：v1 FIELD_KEY_RE
 *
 * 本文件只包含可被 Node 类型擦除的语法。
 */

import type { FileId, SectionType } from '../types.ts';
import { GLOBAL_LOWER, REGISTRY_TYPES } from './taxonomy.ts';
import { REGISTRY_SOURCES, isExternalTargetRegistry } from './dependency-rules.ts';

/** v1 SECTION_RE：`[名字]`，`]` 之后只允许空白或 ; / : 注释 */
const SECTION_RE = /^\s*\[([^\]]+)\]\s*(?:[;:].*)?$/;
/** v1 FIELD_KEY_RE：自动收集/字段键只认这种键名（字母开头） */
const FIELD_KEY_RE = /^[A-Za-z][A-Za-z0-9_.]*$/;

/**
 * 注册表条目名（段名）的宽松校验：INI 注册行格式为 `编号=名字`，
 * 名字允许数字开头（如 [WeaponTypes] 的 105mm/120mm）与连字符（如 [Animations] 的 MGUN-N），
 * 这类名字有同名段，必须纳入可解析集合，否则依赖 resolved 率偏低。
 */
const REGISTRY_NAME_RE = /^[A-Za-z0-9_.\-]+$/;

/**
 * 引擎内建基础护甲名（[ArmorTypes] 中只在注释里列出、但单位可直接使用）。
 * 出处：rulesmo.ini [ArmorTypes] 段头注释 `;light / ;medium / ;heavy / ;special_1 / ;special_2`。
 */
const BASE_ARMOR_NAMES = ['none', 'light', 'medium', 'heavy', 'special_1', 'special_2'];

/** 建筑前置别名注册表段：其键（SOVWEAP / ANYPLUG 等）可作为 Prerequisite 的值 */
const GENERIC_PREREQUISITES_SECTION = 'GenericPrerequisites';

export interface IniKeyLine {
  key: string;
  value: string;
  /** 1-based 行号 */
  line: number;
}

export interface IniScanSection {
  file: FileId;
  name: string;
  /** 1-based 段头行号 */
  line: number;
  keys: IniKeyLine[];
  /** 段头行尾注释文本（去掉 ; / : 前缀），无则空串 */
  headerNote: string;
}

export interface IniScanResult {
  file: FileId;
  path: string;
  /** 物理行数（按 v1 口径：以 \n 切分后的长度，含末尾换行产生的空行） */
  lines: number;
  sections: IniScanSection[];
  /** 小写段名 → 同名段列表（含重复段，如 artmo 的 GAOREFBB） */
  byName: Map<string, IniScanSection[]>;
}

/** 键名是否满足 v1 的字段键正则 */
export function isValidFieldKey(key: string): boolean {
  return FIELD_KEY_RE.test(key);
}

/** 取 Key= 行的值：`=` 之后、行内 `;` 注释之前，裁剪空白 */
export function valueOfKeyLine(raw: string): string {
  const eq = raw.indexOf('=');
  if (eq < 0) return '';
  let value = raw.slice(eq + 1);
  const comment = value.indexOf(';');
  if (comment >= 0) value = value.slice(0, comment);
  return value.trim();
}

/** 扫描一份 INI 文本（宽松、只读） */
export function scanIniText(text: string, file: FileId, path = ''): IniScanResult {
  let body = text;
  if (body.charCodeAt(0) === 0xfeff) body = body.slice(1);
  const lines = body.split('\n');
  const sections: IniScanSection[] = [];
  const byName = new Map<string, IniScanSection[]>();
  let current: IniScanSection | null = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].replace(/\r$/, '');
    const header = SECTION_RE.exec(raw);
    if (header) {
      const name = header[1].trim();
      if (!name) continue;
      const tail = raw.slice(raw.indexOf(']') + 1).trim();
      const headerNote = tail && (tail[0] === ';' || tail[0] === ':') ? tail.slice(1).trim() : '';
      current = { file, name, line: i + 1, keys: [], headerNote };
      sections.push(current);
      const lower = name.toLowerCase();
      const list = byName.get(lower);
      if (list) list.push(current);
      else byName.set(lower, [current]);
      continue;
    }
    if (!current) continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed[0] === ';') continue;
    if (trimmed.indexOf('=') < 0) continue;
    const key = trimmed.slice(0, trimmed.indexOf('=')).trim();
    if (!key) continue;
    current.keys.push({ key, value: valueOfKeyLine(raw), line: i + 1 });
  }
  return { file, path, lines: lines.length, sections, byName };
}

export interface RegistryTypeMap {
  /** 注册名（小写）→ 段类型（先注册者优先） */
  typeMap: Map<string, SectionType>;
  /** 注册表段名 → 条目数 */
  counts: Map<string, number>;
}

/** v1 build_type_map：从 12 张注册表构造「注册名 → 段类型」 */
export function buildRegistryTypeMap(rules: IniScanResult): RegistryTypeMap {
  const typeMap = new Map<string, SectionType>();
  const counts = new Map<string, number>();
  const order = REGISTRY_TYPES.map(([name, type]) => [name.toLowerCase(), type] as [string, SectionType]);
  for (const section of rules.sections) {
    const lower = section.name.toLowerCase();
    let type: SectionType | null = null;
    for (const [regName, regType] of order) {
      if (lower === regName) {
        type = regType;
        break;
      }
    }
    if (!type) continue;
    let n = 0;
    for (const keyLine of section.keys) {
      const match = /^\s*(\d+)\s*=\s*([^;\s]+)/.exec(`${keyLine.key}=${keyLine.value}`);
      if (!match) continue;
      const name = match[2];
      n++;
      const nameLower = name.toLowerCase();
      if (!typeMap.has(nameLower)) typeMap.set(nameLower, type);
    }
    counts.set(section.name, n);
  }
  return { typeMap, counts };
}

/** 段类型分类（v1 口径） */
export function classifySection(section: IniScanSection, typeMap: Map<string, SectionType>): SectionType {
  if (section.file === 'artmo') return 'art';
  const lower = section.name.toLowerCase();
  const registered = typeMap.get(lower);
  if (registered) return registered;
  if (GLOBAL_LOWER.has(lower)) return 'global';
  return 'other';
}

/**
 * 构造「目标注册表 id → 可解析名字集合（大写）」。
 * 供构建脚本的依赖解析与运行时统计共用；external 注册表返回空集合。
 */
export function buildRegistrySets(rules: IniScanResult, art: IniScanResult): Map<string, Set<string>> {
  const sets = new Map<string, Set<string>>();
  for (const id of Object.keys(REGISTRY_SOURCES)) {
    sets.set(id, new Set<string>());
  }
  for (const id of Object.keys(REGISTRY_SOURCES)) {
    const src = REGISTRY_SOURCES[id];
    if (isExternalTargetRegistry(id)) continue;
    const target = sets.get(id) as Set<string>;
    if (src.kind === 'sections') {
      const scan = src.file === 'artmo' ? art : rules;
      for (const section of scan.sections) target.add(section.name.trim().toUpperCase());
      continue;
    }
    const scan = src.file === 'artmo' ? art : rules;
    const list = scan.byName.get(src.sectionName.toLowerCase());
    if (!list) continue;
    for (const section of list) {
      for (const keyLine of section.keys) {
        if (src.kind === 'mapping') {
          // [ArmorTypes] 映射段：键是护甲名（保持严格过滤，避免把编号/注释片段当名字）
          const keyName = keyLine.key.trim();
          if (FIELD_KEY_RE.test(keyName)) target.add(keyName.toUpperCase());
        }
        for (const token of keyLine.value.split(/[, \t]+/)) {
          const name = token.trim();
          if (!name) continue;
          // 注册表条目名允许数字开头/连字符（如 120mm、MGUN-N），其余类型保持严格口径
          const namePattern = src.kind === 'registry' ? REGISTRY_NAME_RE : FIELD_KEY_RE;
          if (!namePattern.test(name)) continue;
          target.add(name.toUpperCase());
        }
      }
    }
  }
  // 补充规则：
  // 1) [GenericPrerequisites] 的键是 Prerequisite 可用的前置别名（SOVWEAP / ANYPLUG 等）
  const buildingSet = sets.get('BuildingTypes');
  const generic = rules.byName.get(GENERIC_PREREQUISITES_SECTION.toLowerCase());
  if (buildingSet && generic) {
    for (const section of generic) {
      for (const keyLine of section.keys) {
        const keyName = keyLine.key.trim();
        if (FIELD_KEY_RE.test(keyName)) buildingSet.add(keyName.toUpperCase());
      }
    }
  }
  // 2) 引擎内建基础护甲名（ArmorTypes 注释中列出，可直接被单位使用）
  const armorSet = sets.get('ArmorTypes');
  if (armorSet) {
    for (const name of BASE_ARMOR_NAMES) armorSet.add(name.toUpperCase());
  }
  return sets;
}

/** 合并「段名 → 段」索引（rulesmo 优先，用于按名字找段信息） */
export function firstSectionByName(scan: IniScanResult, name: string): IniScanSection | null {
  const list = scan.byName.get(name.trim().toLowerCase());
  return list && list.length > 0 ? list[0] : null;
}
