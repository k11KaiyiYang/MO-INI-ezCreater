/**
 * ReferenceIndex —— 段引用索引（backend-ini 作用域）
 *
 * 依据 KB-SCHEMA §4.2 的依赖规则表，把每个段的字段值解析为「指向某个段」的引用边：
 * - outgoing：某段字段值里出现的引用目标（resolved=true 表示目标段在 rulesmo/artmo 中真实存在）；
 * - incoming：指向某段的引用（只统计 resolved=true 的边，来源信息放在 target* 字段里）。
 *
 * 规则表与解析口径尽量复用 kb-schema 的单点实现，保证「关联链接页」与「KB 依赖统计」一致：
 * - 规则表：src/kb/dependency-rules.ts 的 DEPENDENCY_RULES（字段名 `*`/`#` 通配、scope 收窄、
 *   同字段多候选注册表按声明顺序为优先序）；本模块另补 5 条真实 ini 用法与规则表口径不一致的
 *   字段（Primary/Secondary/ElitePrimary/EliteSecondary、warhead 的 Particle），见
 *   SUPPLEMENTAL_DEPENDENCY_RULES，重复键自动去重（kb 规则优先）。
 * - 注册表集合：src/kb/ini-scan.ts 的 buildRegistrySets（含 [GenericPrerequisites] 前置别名、
 *   内建基础护甲、ArmorTypes 映射、artmo 段名等口径）；
 * - token 拆分/忽略规则：src/kb/infer.ts 的 splitReferenceTokens / isIgnoredReferenceToken；
 * - 目标注册表是否为外部资源：src/kb/dependency-rules.ts 的 isExternalTargetRegistry；
 *   外部资源（ra2md.csf / soundmo.ini / PCX）不生成边。
 *
 * 与 kb 统计的细微差别（有意为之）：RefEdge.resolved 表示「目标段在当前两个 ini 中真实存在」
 * （前端可跳转），因此 ArmorTypes 这类映射型注册表的值（armor 名）以及
 * [GenericPrerequisites] 里的前置别名（SOVWEAP / ALLWEAP 等）都视为未解析；
 * kb 统计里「注册名存在」即算 resolved。两者口径不同，不要混用于同一榜单。
 * 另外 kb 的 buildRegistrySets 会用字段键正则过滤注册表条目（数字开头的段名如 `120mm`
 * 会被漏掉），本模块在注册表集合未命中时会回退到「目标文件里真实存在同名段」兜底。
 *
 * 本模块不依赖数据库/HTTP；段类型可由 app 层注入 typeLookup（SectionIndex）提升准确性。
 */
import type { DependencyKind, DependencyRule, FileId, RefEdge, SectionType } from '../types.ts';
import { IniDocument, splitKeyValue } from '../ini/document.ts';
import {
  DEPENDENCY_RULES as KB_DEPENDENCY_RULES,
  isExternalTargetRegistry,
} from '../kb/dependency-rules.ts';
import { resolveTokenInRegistries, splitReferenceTokens } from '../kb/infer.ts';
import {
  buildRegistrySets,
  buildRegistryTypeMap,
  type IniScanResult,
  type IniScanSection,
} from '../kb/ini-scan.ts';

/**
 * 补充规则（等 kb 规则表收录后自动去重）：均为「真实 ini 用法与规则表口径不一致」的字段。
 * - Primary / Secondary / ElitePrimary / EliteSecondary：MO 单位段实际写法（→ WeaponTypes）；
 * - Particle：真实 rulesmo 中 42 处 warhead 段 `Particle=PromeLightSys` 等指向的是
 *   [ParticleSystems] 注册名（ParticleSystem 段定义在 rulesmo），而 kb 规则表只有
 *   `*Particle → Particles`（把这类值记为未解析）。exact 规则命中后候选顺序仍是
 *   kb 的 Particles 优先，因此真正的 [Particles] 粒子名不受影响。
 */
export const SUPPLEMENTAL_DEPENDENCY_RULES: readonly DependencyRule[] = [
  { fromField: 'Primary', scope: 'unit', kind: 'section', targetRegistry: 'WeaponTypes', evidence: '单位主武器：武器注册名（[WeaponTypes]）' },
  { fromField: 'Secondary', scope: 'unit', kind: 'section', targetRegistry: 'WeaponTypes', evidence: '单位副武器：武器注册名（[WeaponTypes]）' },
  { fromField: 'ElitePrimary', scope: 'unit', kind: 'section', targetRegistry: 'WeaponTypes', evidence: '精英主武器：武器注册名（[WeaponTypes]）' },
  { fromField: 'EliteSecondary', scope: 'unit', kind: 'section', targetRegistry: 'WeaponTypes', evidence: '精英副武器：武器注册名（[WeaponTypes]）' },
  { fromField: 'Particle', scope: 'warhead', kind: 'section', targetRegistry: 'ParticleSystems', evidence: 'warhead 段 Particle= 实际引用 [ParticleSystems] 粒子系统名（如 Particle=PromeLightSys）' },
];

/** 规则唯一键（用于 kb 规则表 + 补充规则去重） */
function ruleKey(rule: DependencyRule): string {
  return [rule.fromField, rule.scope ?? '', rule.kind, rule.targetRegistry].join('\u0001');
}

function mergeRules(base: readonly DependencyRule[], extra: readonly DependencyRule[]): DependencyRule[] {
  const merged: DependencyRule[] = [];
  const seen = new Set<string>();
  for (const rule of [...base, ...extra]) {
    if (rule == null || !rule.fromField) continue;
    const key = ruleKey(rule);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(rule);
  }
  return merged;
}

/** 默认依赖规则 = src/kb/dependency-rules.ts 的 DEPENDENCY_RULES + 补充规则（单点定义 + 去重） */
export const DEFAULT_DEPENDENCY_RULES: readonly DependencyRule[] = mergeRules(
  KB_DEPENDENCY_RULES,
  SUPPLEMENTAL_DEPENDENCY_RULES,
);

/** 一条内部引用边（带来源段信息；查询时再映射成 types.RefEdge） */
export interface RefEdgeInternal {
  sourceFile: FileId;
  sourceName: string;
  field: string;
  value: string;
  targetFile: FileId;
  targetName: string;
  targetType: SectionType;
  resolved: boolean;
  targetRegistry: string;
  kind: DependencyKind;
}

/** 引用统计 */
export interface ReferenceStats {
  total: number;
  resolved: number;
  unresolved: number;
  rules: number;
  byTargetRegistry: { targetRegistry: string; total: number; resolved: number }[];
}

/** 段类型查询（app 层可注入 SectionIndex 的分类结果） */
export type RefTypeLookup = (file: FileId, name: string) => SectionType | null;

export interface ReferenceIndexOptions {
  /** 规则表（默认 DEFAULT_DEPENDENCY_RULES） */
  rules?: readonly DependencyRule[] | null;
  /** 段类型查询（未注入时按注册表倒推） */
  typeLookup?: RefTypeLookup | null;
}

interface FieldRule {
  rule: DependencyRule;
  /** 通配规则编译后的正则（无通配为 null） */
  regex: RegExp | null;
  fieldLower: string;
  scopeLower: string;
}

/** 目标解析结果 */
interface ResolvedTarget {
  file: FileId;
  name: string;
  type: SectionType;
}

/** 段类型 → kb scope（与 src/kb/taxonomy.ts 的 SECTION_TYPE_TO_SCOPE 保持一致） */
const SECTION_TYPE_SCOPE: Record<string, string> = {
  building: 'unit',
  infantry: 'unit',
  vehicle: 'unit',
  aircraft: 'unit',
  weapon: 'weapon',
  projectile: 'projectile',
  warhead: 'warhead',
  superweapon: 'sw',
  animation: 'art',
  art: 'art',
};

/** 把 IniDocument 转成 kb 构建管线使用的轻量扫描结构（不重新扫原始文本） */
export function toIniScanResult(doc: IniDocument | null, file: FileId): IniScanResult {
  const sections: IniScanSection[] = [];
  const byName = new Map<string, IniScanSection[]>();
  if (doc != null) {
    for (const sec of doc.sections) {
      const keys = sec.keyLines.map((line) => ({
        key: line.key as string,
        value: splitKeyValue(line.raw).value,
        line: line.index + 1,
      }));
      const scanSection: IniScanSection = {
        file,
        name: sec.name,
        line: sec.headerIndex + 1,
        keys,
        headerNote: '',
      };
      sections.push(scanSection);
      const lower = sec.name.trim().toLowerCase();
      const list = byName.get(lower);
      if (list == null) byName.set(lower, [scanSection]);
      else list.push(scanSection);
    }
  }
  return {
    file,
    path: doc == null ? '' : doc.filePath,
    lines: doc == null ? 0 : doc.lineCount,
    sections,
    byName,
  };
}

export class ReferenceIndex {
  /** 实际使用的规则表 */
  readonly rules: readonly DependencyRule[];

  private readonly fieldRules: FieldRule[];
  private readonly typeLookup: RefTypeLookup | null;
  private edges: RefEdgeInternal[] = [];
  private outgoingMap = new Map<string, RefEdgeInternal[]>();
  private incomingMap = new Map<string, RefEdgeInternal[]>();
  /** 目标注册表 id → 可解析名字集合（大写；kb buildRegistrySets 口径） */
  private registrySets = new Map<string, Set<string>>();
  /** file\u0001段名小写 → 实际段名（保留文档大小写） */
  private sectionNames = new Map<string, string>();
  /** 兜底段类型表（未注入 typeLookup 时用 kb buildRegistryTypeMap） */
  private fallbackTypes = new Map<string, SectionType>();

  constructor(options?: ReferenceIndexOptions) {
    this.rules = options?.rules != null && options.rules.length > 0 ? options.rules : DEFAULT_DEPENDENCY_RULES;
    this.typeLookup = options?.typeLookup ?? null;
    this.fieldRules = [];
    for (const rule of this.rules) {
      if (rule == null || !rule.fromField) continue;
      const fromField = rule.fromField.trim();
      const hasWildcard = fromField.includes('*') || fromField.includes('#');
      this.fieldRules.push({
        rule,
        regex: hasWildcard ? compilePattern(fromField) : null,
        fieldLower: fromField.toLowerCase(),
        scopeLower: (rule.scope ?? '').trim().toLowerCase(),
      });
    }
  }

  /** 构建索引（rules/art 任一可为 null） */
  build(rules: IniDocument | null, art: IniDocument | null): void {
    this.edges = [];
    this.outgoingMap = new Map();
    this.incomingMap = new Map();
    this.sectionNames = new Map();
    this.fallbackTypes = new Map();

    const rulesScan = toIniScanResult(rules, 'rulesmo');
    const artScan = toIniScanResult(art, 'artmo');
    this.registrySets = buildRegistrySets(rulesScan, artScan);
    const typeMap = buildRegistryTypeMap(rulesScan).typeMap;
    for (const [nameLower, type] of typeMap) this.fallbackTypes.set(nameLower, type);

    this.collectSections(rules, 'rulesmo');
    this.collectSections(art, 'artmo');

    const seen = new Set<string>();
    this.scanDocument(rules, 'rulesmo', seen);
    this.scanDocument(art, 'artmo', seen);

    for (const edge of this.edges) {
      const outKey = sectionKey(edge.sourceFile, edge.sourceName);
      pushMap(this.outgoingMap, outKey, edge);
      if (edge.resolved) {
        const inKey = sectionKey(edge.targetFile, edge.targetName);
        pushMap(this.incomingMap, inKey, edge);
      }
    }
    for (const list of this.outgoingMap.values()) {
      list.sort((a, b) => compareText(a.targetName, b.targetName) || compareText(a.field, b.field));
    }
    for (const list of this.incomingMap.values()) {
      list.sort((a, b) => compareText(a.sourceName, b.sourceName) || compareText(a.field, b.field));
    }
  }

  /** 引用边总数 */
  get size(): number {
    return this.edges.length;
  }

  /** 全部边（只读引用，供统计/调试） */
  all(): readonly RefEdgeInternal[] {
    return this.edges;
  }

  /** 某段的出边（指向的段） */
  outgoing(file: FileId, section: string): RefEdge[] {
    const list = this.outgoingMap.get(sectionKey(file, section));
    if (list == null) return [];
    return list.map((edge) => this.toRefEdge(edge, 'out'));
  }

  /** 某段的入边（指向它的引用；target* 字段是来源段信息） */
  incoming(file: FileId, section: string): RefEdge[] {
    const list = this.incomingMap.get(sectionKey(file, section));
    if (list == null) return [];
    return list.map((edge) => this.toRefEdge(edge, 'in'));
  }

  /** 统计（已解析/未解析/按目标注册表分布） */
  stats(): ReferenceStats {
    const byRegistry = new Map<string, { total: number; resolved: number }>();
    let resolved = 0;
    for (const edge of this.edges) {
      const key = edge.targetRegistry;
      const entry = byRegistry.get(key);
      if (entry == null) byRegistry.set(key, { total: 1, resolved: edge.resolved ? 1 : 0 });
      else {
        entry.total += 1;
        if (edge.resolved) entry.resolved += 1;
      }
      if (edge.resolved) resolved += 1;
    }
    const byTargetRegistry = [...byRegistry.entries()]
      .map(([targetRegistry, v]) => ({ targetRegistry, total: v.total, resolved: v.resolved }))
      .sort((a, b) => b.total - a.total || compareText(a.targetRegistry, b.targetRegistry));
    return {
      total: this.edges.length,
      resolved,
      unresolved: this.edges.length - resolved,
      rules: this.rules.length,
      byTargetRegistry,
    };
  }

  // ---------------------------------------------------------------- 内部

  private collectSections(doc: IniDocument | null, file: FileId): void {
    if (doc == null) return;
    for (const sec of doc.sections) {
      const key = sectionKey(file, sec.name);
      if (!this.sectionNames.has(key)) this.sectionNames.set(key, sec.name);
    }
  }

  private scanDocument(doc: IniDocument | null, file: FileId, seen: Set<string>): void {
    if (doc == null) return;
    for (const sec of doc.sections) {
      const sourceName = sec.name;
      const scope = this.scopeOf(file, sourceName);
      for (const line of sec.keyLines) {
        const field = line.key as string;
        const matching = this.matchFieldRules(field, scope);
        if (matching.length === 0) continue;
        const value = splitKeyValue(line.raw).value;
        if (value.length === 0) continue;
        const candidates = candidateRegistryIds(matching);
        if (candidates.length === 0) continue; // 只剩外部资源（CSF/音效/PCX）→ 不生成边
        const tokens = splitReferenceTokens(value);
        for (const token of tokens) {
          this.addEdgeForToken(file, sourceName, field, token, matching, candidates, seen);
        }
      }
    }
  }

  /**
   * 单个 token 只生成一条边（字段命中多条规则 = 多候选注册表，按声明序尝试，
   * 取第一个命中的候选；都未命中时按首选候选记一条未解析边）。
   */
  private addEdgeForToken(
    file: FileId,
    sourceName: string,
    field: string,
    token: string,
    matching: FieldRule[],
    candidates: string[],
    seen: Set<string>,
  ): void {
    const resolution = this.resolveCandidate(candidates, token);
    const targetRegistry = resolution != null ? resolution.registryId : candidates[0];
    const kind = kindForRegistry(matching, targetRegistry);
    const target = resolution != null ? resolution.target : null;
    // 只排除「同文件同名的真实段自引用」；未解析的同名 token 不排除
    // （如 [TANY] 的 Armor=TANY 是合法的护甲名，KB 统计也计入该依赖边）。
    if (target != null && target.file === file && target.name.toLowerCase() === sourceName.toLowerCase()) return;
    const targetFile: FileId = target != null ? target.file : file;
    const targetName = target != null ? target.name : token;
    const targetType: SectionType = target != null ? target.type : 'other';
    const signature = [
      file,
      sourceName.toLowerCase(),
      field.toLowerCase(),
      targetFile,
      target != null ? targetName.toLowerCase() : token.toLowerCase(),
      target != null ? '1' : '0',
    ].join('\u0001');
    if (seen.has(signature)) return;
    seen.add(signature);
    this.edges.push({
      sourceFile: file,
      sourceName,
      field,
      value: token,
      targetFile,
      targetName,
      targetType,
      resolved: target != null,
      targetRegistry,
      kind,
    });
  }

  /**
   * 多候选注册表解析：
   * 1) kb buildRegistrySets 口径——token 在哪个候选注册表集合里命中（声明序第一个）；
   * 2) 兜底——token 在候选注册表对应文件中存在同名段（如 `120mm` 这类数字开头的武器名
   *    会被 kb 的字段键正则过滤掉，但段真实存在，属有效引用）。
   * 返回命中的注册表 id 与可跳转的目标段（可能为 null：已注册但当前 ini 无同名段，如护甲名）。
   */
  private resolveCandidate(candidates: string[], token: string): { registryId: string; target: ResolvedTarget | null } | null {
    const lower = token.trim().toLowerCase();
    if (lower.length === 0) return null;
    const hit = resolveTokenInRegistries(token, candidates, { registries: this.registrySets });
    if (hit != null) return { registryId: hit, target: this.findTargetSection(hit, token) };
    // 兜底：注册表集合可能因字段键正则（^[A-Za-z]...）漏掉数字开头的合法段名
    for (const registryId of candidates) {
      const target = this.findTargetSection(registryId, token);
      if (target != null) return { registryId, target };
    }
    return null;
  }

  /**
   * 已注册名 → 当前 ini 中真实存在的段（用于 RefEdge 跳转）；不存在返回 null。
   * 目标段所在文件由注册表决定（实测口径）：
   * - Animations 的注册名定义在 artmo 动画段；artmo 目标自然也在 artmo；
   * - Particles / ParticleSystems / 单位/武器/建筑/国家等的定义段在 rulesmo；
   * - ArmorTypes 是映射型注册表（armor 名不是段名），没有可跳转段。
   */
  private findTargetSection(registryId: string, token: string): ResolvedTarget | null {
    const file = this.expectedFileForRegistry(registryId);
    const lower = token.trim().toLowerCase();
    if (file == null || lower.length === 0) return null;
    const name = this.sectionNames.get(file + '\u0001' + lower);
    if (name == null) return null;
    return { file, name, type: this.typeOf(file, name) };
  }

  /** 目标注册表对应的段定义文件；null 表示该注册表的值没有同名段可跳转 */
  private expectedFileForRegistry(registryId: string): FileId | null {
    const lower = registryId.trim().toLowerCase();
    if (lower === 'armortypes') return null;
    if (lower === 'artmo' || lower === 'animations' || lower === 'voxelanims') return 'artmo';
    return 'rulesmo';
  }

  /** 段类型（优先注入的 typeLookup，其次 kb buildRegistryTypeMap 口径，最后 artmo 视为 art） */
  private typeOf(file: FileId, name: string): SectionType {
    if (this.typeLookup != null) {
      const fromLookup = this.typeLookup(file, name);
      if (fromLookup != null) return fromLookup;
    }
    if (file === 'rulesmo') {
      const known = this.fallbackTypes.get(name.trim().toLowerCase());
      if (known != null) return known;
      return 'other';
    }
    return 'art';
  }

  /** 段类型 → kb scope（global/other 返回空串，只匹配未限定 scope 的规则） */
  private scopeOf(file: FileId, name: string): string {
    return SECTION_TYPE_SCOPE[this.typeOf(file, name)] ?? '';
  }

  private matchFieldRules(field: string, scope: string): FieldRule[] {
    const lower = field.toLowerCase();
    const out: FieldRule[] = [];
    for (const entry of this.fieldRules) {
      if (entry.scopeLower.length > 0 && entry.scopeLower !== scope) continue;
      if (entry.regex != null) {
        if (entry.regex.test(field)) out.push(entry);
      } else if (entry.fieldLower === lower) {
        out.push(entry);
      }
    }
    return out;
  }

  private toRefEdge(edge: RefEdgeInternal, direction: 'out' | 'in'): RefEdge {
    if (direction === 'out') {
      return {
        direction: 'out',
        field: edge.field,
        value: edge.value,
        targetFile: edge.targetFile,
        targetName: edge.targetName,
        targetType: edge.targetType,
        resolved: edge.resolved,
      };
    }
    // 入边：RefEdge 没有 source 字段，约定 target* 表示「来源段」（前端把它当作链接源展示）
    return {
      direction: 'in',
      field: edge.field,
      value: edge.value,
      targetFile: edge.sourceFile,
      targetName: edge.sourceName,
      targetType: this.typeOf(edge.sourceFile, edge.sourceName),
      resolved: true,
    };
  }
}

// ============================================================================
// 工具
// ============================================================================

/** 字段命中的规则 → 去重后的候选注册表 id（声明顺序 = 优先序，过滤外部资源） */
function candidateRegistryIds(matching: readonly FieldRule[]): string[] {
  const out: string[] = [];
  for (const entry of matching) {
    for (const registry of (entry.rule.targetRegistry ?? '').split(',')) {
      const id = registry.trim();
      if (id.length === 0) continue;
      if (isExternalTargetRegistry(id)) continue;
      if (!out.includes(id)) out.push(id);
    }
  }
  return out;
}

/** 该边对应规则里的 DependencyKind（取目标注册表匹配的第一条，兜底第一条规则的 kind） */
function kindForRegistry(matching: readonly FieldRule[], registryId: string): DependencyKind {
  for (const entry of matching) {
    const ids = (entry.rule.targetRegistry ?? '').split(',').map((id) => id.trim());
    if (ids.includes(registryId)) return entry.rule.kind;
  }
  return matching.length > 0 ? matching[0].rule.kind : 'section';
}

/** 把 fromField 通配模式编译为正则：`*` 任意字符、`#` 一个或多个数字，整串、忽略大小写 */
function compilePattern(pattern: string): RegExp {
  let source = '';
  for (const ch of pattern) {
    if (ch === '*') source += '.*';
    else if (ch === '#') source += '\\d+';
    else source += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + source + '$', 'i');
}

function sectionKey(file: FileId, name: string): string {
  return file + '\u0001' + name.trim().toLowerCase();
}

function pushMap(map: Map<string, RefEdgeInternal[]>, key: string, edge: RefEdgeInternal): void {
  const list = map.get(key);
  if (list == null) map.set(key, [edge]);
  else list.push(edge);
}

function compareText(a: string, b: string): number {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (la === lb) return a < b ? -1 : a > b ? 1 : 0;
  return la < lb ? -1 : 1;
}
