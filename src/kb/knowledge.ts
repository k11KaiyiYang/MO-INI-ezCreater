/**
 * knowledge.ts —— 知识库服务：加载 kb.json（只读基线）+ 用户覆盖（FieldOverride[]）→ 合并视图
 *
 * 角色（ARCH.md §7）：KnowledgeBase 是「字段词典 / 审核 / 统计」的唯一数据入口。
 * 基线 `data/kb/kb.json` 由 tools/build-kb.mjs 生成且**运行时只读、绝不写回**；
 * 人工审核产生的修改由 server-db 持久化在 SQLite 的 field_overrides 表，再以
 * `FieldOverride[]` 纯数据注入本类合并（程序升级不会丢用户数据）。
 *
 * ┌───────────────────────────────────────────────────────────────────────┐
 * │ FieldOverride 结构约定（server-db / lead 注意）                        │
 * ├───────────────────────────────────────────────────────────────────────┤
 * │ 每个 (scope,key) 至多一条覆盖；字段属性语义：                          │
 * │   - 属性缺省（undefined）= 不覆盖，沿用内置基线值；                    │
 * │   - 空字符串 ''          = 显式清空该列（如把说明清空）；              │
 * │   - 其余值               = 覆盖基线的对应列。                          │
 * │ SQLite 映射建议（field_overrides 表）：                                │
 * │   scope / key / desc / example / chapter / default_value /            │
 * │   required / required_note / value_type_json / applicability_json /   │
 * │   dependencies_json / confidence_level + confidence_score /           │
 * │   review_state / reviewer / reviewed_at / note / updated_at           │
 * │   → 读库时：NULL 列 → 属性 undefined（不覆盖）；空串 → ''（显式清空）；│
 * │   value_type_json/applicability_json/dependencies_json 解析为对象/数组；│
 * │   confidence_level+confidence_score 合成 confidence 对象（若存 JSON 亦可）；│
 * │   review_state→reviewState、note→reviewNote、reviewed_at→reviewedAt、  │
 * │   updated_at→updatedAt。                                              │
 * │ 覆盖的属性（与 src/types.ts KbField 对应）：                          │
 * │   desc / example / defaultValue / chapter / valueType / applicability  │
 * │   / required / requiredNote / dependencies / confidence /             │
 * │   reviewState / reviewer / reviewedAt / reviewNote / updatedAt。       │
 * │ 注意：覆盖新增字段（内置没有该 (scope,key)）时，除 scope/key 外至少要  │
 * │ 提供 desc 或 valueType 等实质列，合并时以空基线补全其余列。            │
 * └───────────────────────────────────────────────────────────────────────┘
 *
 * 导出：
 * - `interface FieldOverride`（见上）、`interface KnowledgeLoadResult`。
 * - `class KnowledgeBase`：
 *     static load(kbJsonPath, overrides) / fromJson(kb, overrides) / empty()
 *     field(scope,key) / byScope(scope) / allFields() / allSections() / sectionEntry(file,name)
 *     searchFields(q, filters) / applicabilityFor(sectionType, opts) / applicabilityOf(field,...)
 *     requiredMissing(keys, opts) / reviewQueue(filter, opts) / stats(live) / statsFromTexts(...)
 *     applyPatch(scope,key,patch) / applyDecision(scope,key,decision,...) / revert(scope,key)
 *     overrides() / toKbFile() / meta / sections / dependencyRules
 * - `emptyKbFile()`：kb.json 缺失时的可用空基线（服务降级用）。
 *
 * 本文件只包含可被 Node 类型擦除的语法；不 import node:sqlite / node:http。
 */

import fs from 'node:fs/promises';
import type {
  Applicability,
  ApplicabilityState,
  Confidence,
  DependencyRef,
  DependencyRule,
  KbField,
  KbFile,
  KbMeta,
  KbSectionEntry,
  KbStats,
  Requirement,
  ReviewStatus,
  SectionType,
  ValueType,
} from '../types.ts';
import { SCOPE_ORDER, isKnownSectionType, preferredScope } from './taxonomy.ts';
import {
  applyDecision,
  cloneField,
  emptyBaseField,
  mergeOverride,
  matchesReviewFilter,
  sortReviewQueue,
  type FieldPatch,
  type ReviewDecision,
  type ReviewQueueFilter,
  type ReviewQueueFilterInput,
} from './review.ts';
import {
  computeKbStats,
  fieldKeyIndex,
  scanLiveIni,
  type LiveScanResult,
} from './stats.ts';
import {
  BUILDABLE_LABEL,
  BUILDABLE_TYPES,
  compareText,
  describeRequirement,
  requirementClassesLabel,
} from './infer.ts';

/**
 * 人工审核覆盖（SQLite field_overrides 的纯数据形态）。
 * 详细列语义见本文件顶部注释。
 */
export interface FieldOverride {
  scope: string;
  key: string;
  desc?: string;
  example?: string;
  defaultValue?: string;
  chapter?: string;
  valueType?: ValueType;
  applicability?: Applicability;
  required?: '' | 'always' | 'aircraft' | 'ammo!=none';
  requiredNote?: string;
  dependencies?: DependencyRef[];
  confidence?: Confidence;
  /** v2.1 统一要求覆盖（undefined=不覆盖） */
  requirement?: Requirement;
  reviewState?: 'unreviewed' | 'approved' | 'edited' | 'deferred';
  reviewer?: string;
  reviewedAt?: string;
  reviewNote?: string;
  updatedAt?: string;
}

/** 空基线（kb.json 缺失 / 构建失败时服务降级，仍可展示审核/实时统计） */
export function emptyKbFile(reason = ''): KbFile {
  return {
    meta: {
      schemaVersion: 3,
      generatedAt: new Date(0).toISOString(),
      generator: 'empty',
      fields: 0,
      sections: 0,
      byScope: {},
      byValueType: {},
      byConfidence: {},
      byRequirement: {},
      tutorialDoc: 'iniviewer/教程内容/心灵终结3.3.6 ini 修改总纲.md',
      officialBackupDir: 'iniviewer/原版ini文件备份',
      ...(reason ? { note: reason } : {}),
    } as KbMeta,
    sections: [],
    fields: [],
    dependencyRules: [],
  };
}

export interface FieldSearchFilters {
  /** scope 过滤（逗号分隔，如 "unit,weapon"） */
  scope?: string;
  /** 值类型过滤（逗号分隔 ValueTypeKind，如 "int,enum"） */
  type?: string;
  /** 可信度过滤（逗号分隔 ConfidenceLevel） */
  confidence?: string;
  /** 审核状态过滤（逗号分隔 unreviewed/approved/edited/deferred） */
  review?: string;
  limit?: number;
  offset?: number;
}

export interface SearchFieldsResult {
  total: number;
  items: KbField[];
}

export interface ReviewQueueResult {
  total: number;
  items: KbField[];
}

export interface ApplyPatchResult {
  field: KbField;
  override: FieldOverride;
  /** 覆盖是否为「新增字段」（内置无词条） */
  created: boolean;
}

export interface ApplyDecisionResult {
  field: KbField;
  override: FieldOverride;
  audit: { before: KbField; after: KbField };
}

function splitFilter(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

function identityKey(scope: string, key: string): string {
  return `${(scope || '').trim().toLowerCase()}\u0001${(key || '').trim().toLowerCase()}`;
}

function scopeRank(scope: string): number {
  const index = SCOPE_ORDER.indexOf(scope);
  return index >= 0 ? index : SCOPE_ORDER.length;
}

function sortFields(fields: KbField[]): KbField[] {
  return fields.slice().sort((a, b) => {
    const sa = scopeRank(a.scope);
    const sb = scopeRank(b.scope);
    if (sa !== sb) return sa - sb;
    const c = compareText(a.key.toLowerCase(), b.key.toLowerCase());
    return c !== 0 ? c : compareText(a.key, b.key);
  });
}

/** 搜索匹配得分：0=key 精确，1=key 前缀，2=key 包含，3=说明，4=章节/示例，5=无命中 */
function matchScore(field: KbField, query: string): number {
  if (!query) return 5;
  const key = field.key.toLowerCase();
  if (key === query) return 0;
  if (key.startsWith(query)) return 1;
  if (key.indexOf(query) >= 0) return 2;
  if (field.desc.toLowerCase().indexOf(query) >= 0) return 3;
  const haystack = `${field.chapter}\u0001${field.example}\u0001${field.defaultValue}`.toLowerCase();
  if (haystack.indexOf(query) >= 0) return 4;
  return -1;
}

/** 解析 valueType 的 itemType / targetRegistry 展示串（审核页用） */
export function describeValueType(valueType: ValueType): string {
  if (!valueType) return '';
  if (valueType.kind === 'enum') {
    const values = valueType.values || [];
    return `enum(${values.slice(0, 8).join('|')}${values.length > 8 ? '…' : ''})`;
  }
  if (valueType.kind === 'list') {
    return `list<${valueType.itemType || 'unknown'}${valueType.targetRegistry ? `:${valueType.targetRegistry}` : ''}>`;
  }
  if (valueType.kind === 'sectionRef') return `ref:${valueType.targetRegistry || '?'}`;
  if (valueType.kind === 'int' || valueType.kind === 'float') {
    if (valueType.min !== undefined && valueType.max !== undefined) return `${valueType.kind}[${valueType.min}..${valueType.max}]`;
  }
  return valueType.kind;
}

/** 知识库服务：基线 + 用户覆盖的内存合并视图 */
export class KnowledgeBase {
  readonly meta: KbMeta;
  readonly sections: KbSectionEntry[];
  readonly dependencyRules: DependencyRule[];
  /** 基线 kb.json 路径（用于诊断展示；从 fromJson 构造时为空串） */
  readonly kbPath: string;

  private readonly baseFields: KbField[];
  private readonly baseIndex: Map<string, KbField>;
  private readonly baseSections: Map<string, KbSectionEntry>;
  private readonly baseFieldByLowerKey: Map<string, KbField[]>;
  private overrideStore: Map<string, FieldOverride>;
  private mergedFields: KbField[];
  private mergedIndex: Map<string, KbField>;

  private constructor(kb: KbFile, overrides: FieldOverride[] = [], kbPath = '') {
    this.meta = kb.meta;
    this.sections = kb.sections;
    this.dependencyRules = kb.dependencyRules;
    this.kbPath = kbPath;
    this.baseFields = kb.fields;
    this.baseIndex = fieldKeyIndex(kb.fields);
    this.baseSections = new Map();
    for (const section of kb.sections) {
      const identity = `${section.file}\u0001${section.name.toLowerCase()}`;
      if (!this.baseSections.has(identity)) this.baseSections.set(identity, section);
    }
    this.baseFieldByLowerKey = new Map();
    for (const field of kb.fields) {
      const lower = field.key.toLowerCase();
      const list = this.baseFieldByLowerKey.get(lower);
      if (list) list.push(field);
      else this.baseFieldByLowerKey.set(lower, [field]);
    }
    this.overrideStore = new Map();
    for (const override of overrides) this.overrideStore.set(identityKey(override.scope, override.key), override);
    this.mergedFields = [];
    this.mergedIndex = new Map();
    this.rebuild();
  }

  // ── 构造 ────────────────────────────────────────────────────────────────

  /** 从 kb.json 文件加载（运行时只读；文件不存在/损坏时抛错，由 app 层降级） */
  static async load(kbJsonPath: string, overrides: FieldOverride[] = []): Promise<KnowledgeBase> {
    const text = await fs.readFile(kbJsonPath, 'utf8');
    let parsed: KbFile;
    try {
      parsed = JSON.parse(text) as KbFile;
    } catch (err) {
      throw new Error(`kb.json 不是合法 JSON（${kbJsonPath}）：${(err as Error).message}`);
    }
    return KnowledgeBase.fromJson(parsed, overrides, kbJsonPath);
  }

  /** 从已解析的 KbFile 构造（结构校验失败抛错） */
  static fromJson(kb: KbFile, overrides: FieldOverride[] = [], kbPath = ''): KnowledgeBase {
    KnowledgeBase.validate(kb);
    return new KnowledgeBase(kb, overrides, kbPath);
  }

  /** 空知识库（kb.json 缺失时的降级实例） */
  static empty(reason = ''): KnowledgeBase {
    return new KnowledgeBase(emptyKbFile(reason));
  }

  private static validate(kb: KbFile): void {
    if (!kb || typeof kb !== 'object') throw new Error('kb.json 结构不合法：根对象为空');
    if (!kb.meta || typeof kb.meta !== 'object') throw new Error('kb.json 结构不合法：缺少 meta');
    if (!Array.isArray(kb.fields)) throw new Error('kb.json 结构不合法：fields 不是数组');
    if (!Array.isArray(kb.sections)) throw new Error('kb.json 结构不合法：sections 不是数组');
    if (!Array.isArray(kb.dependencyRules)) throw new Error('kb.json 结构不合法：dependencyRules 不是数组');
    for (const field of kb.fields) {
      if (!field || typeof field.scope !== 'string' || typeof field.key !== 'string') {
        throw new Error('kb.json 结构不合法：存在缺少 scope/key 的字段');
      }
      if (!field.valueType || typeof field.valueType.kind !== 'string') {
        throw new Error(`kb.json 结构不合法：字段 ${field.scope}/${field.key} 缺少 valueType`);
      }
      if (!field.confidence || typeof field.confidence.score !== 'number') {
        throw new Error(`kb.json 结构不合法：字段 ${field.scope}/${field.key} 缺少 confidence`);
      }
    }
  }

  // ── 合并 ────────────────────────────────────────────────────────────────

  /** 用新的覆盖集合替换当前覆盖（server-db 读库后调用），返回合并后的字段数 */
  setOverrides(overrides: FieldOverride[]): number {
    this.overrideStore = new Map();
    for (const override of overrides) this.overrideStore.set(identityKey(override.scope, override.key), override);
    this.rebuild();
    return this.mergedFields.length;
  }

  private rebuild(): void {
    const merged: KbField[] = [];
    const index = new Map<string, KbField>();
    for (const base of this.baseFields) {
      const override = this.overrideStore.get(identityKey(base.scope, base.key));
      const field = mergeOverride(base, override);
      merged.push(field);
      index.set(identityKey(field.scope, field.key), field);
    }
    // 覆盖新增的字段（内置 kb.json 没有词条）
    for (const [identity, override] of this.overrideStore) {
      if (index.has(identity)) continue;
      const base = emptyBaseField(override.scope, override.key);
      const field = mergeOverride(base, override);
      merged.push(field);
      index.set(identity, field);
    }
    this.mergedFields = sortFields(merged);
    this.mergedIndex = index;
  }

  // ── 查询 ────────────────────────────────────────────────────────────────

  /** 取合并后的字段（scope/key 不区分大小写）；不存在返回 null */
  field(scope: string, key: string): KbField | null {
    if (!scope || !key) return null;
    const hit = this.mergedIndex.get(identityKey(scope, key));
    return hit ? cloneField(hit) : null;
  }

  /** 按字段名全局查找（不限定 scope；返回所有 scope 的候选，主 scope 优先） */
  fieldByKey(key: string, preferredScopeName = ''): KbField[] {
    const list = this.baseFieldByLowerKey.get((key || '').trim().toLowerCase());
    if (!list) return [];
    const out: KbField[] = [];
    for (const base of list) {
      const merged = this.mergedIndex.get(identityKey(base.scope, base.key));
      if (merged) out.push(cloneField(merged));
    }
    const preferred = (preferredScopeName || '').toLowerCase();
    if (preferred) {
      out.sort((a, b) => {
        const pa = a.scope === preferred ? 0 : 1;
        const pb = b.scope === preferred ? 0 : 1;
        return pa - pb;
      });
    }
    return out;
  }

  /** 某 scope 下的全部字段（scope 顺序 + key 排序） */
  byScope(scope: string): KbField[] {
    const target = (scope || '').trim().toLowerCase();
    return this.mergedFields.filter((field) => field.scope === target).map(cloneField);
  }

  /** 全部合并字段（按 scope 顺序 + key 排序，深拷贝） */
  allFields(): KbField[] {
    return this.mergedFields.map(cloneField);
  }

  /** 全部段（kb.json 基线中的 sections，深拷贝） */
  allSections(): KbSectionEntry[] {
    return this.sections.map((section) => ({ ...section }));
  }

  /** 字段总数（合并后） */
  get fieldCount(): number {
    return this.mergedFields.length;
  }

  /** 段总数（基线） */
  get sectionCount(): number {
    return this.sections.length;
  }

  /** 按 (file, name) 查段元信息（不区分大小写；同名取第一条） */
  sectionEntry(file: string, name: string): KbSectionEntry | null {
    const f = /artmo/i.test(file) ? 'artmo' : 'rulesmo';
    const hit = this.baseSections.get(`${f}\u0001${(name || '').trim().toLowerCase()}`);
    return hit ? { ...hit } : null;
  }

  /** 字段检索：q 匹配 key/desc/chapter/example/defaultValue；过滤与分页见 FieldSearchFilters */
  searchFields(q = '', filters: FieldSearchFilters = {}): SearchFieldsResult {
    const query = (q || '').trim().toLowerCase();
    const scopes = splitFilter(filters.scope);
    const types = splitFilter(filters.type);
    const confidences = splitFilter(filters.confidence);
    const reviews = splitFilter(filters.review);
    const limit = Number.isFinite(filters.limit) && (filters.limit as number) > 0 ? Math.floor(filters.limit as number) : 100;
    const offset = Number.isFinite(filters.offset) && (filters.offset as number) > 0 ? Math.floor(filters.offset as number) : 0;

    const hits: { field: KbField; score: number }[] = [];
    for (const field of this.mergedFields) {
      if (scopes.length > 0 && scopes.indexOf(field.scope) < 0) continue;
      if (types.length > 0 && types.indexOf(field.valueType.kind) < 0) continue;
      if (confidences.length > 0 && confidences.indexOf(field.confidence.level) < 0) continue;
      if (reviews.length > 0 && reviews.indexOf(field.review.state) < 0) continue;
      const score = matchScore(field, query);
      if (query && score < 0) continue;
      hits.push({ field, score });
    }
    hits.sort((a, b) => {
      if (a.score !== b.score) return a.score - b.score;
      if (b.field.stats.occurrences !== a.field.stats.occurrences) {
        return b.field.stats.occurrences - a.field.stats.occurrences;
      }
      const sa = scopeRank(a.field.scope);
      const sb = scopeRank(b.field.scope);
      if (sa !== sb) return sa - sb;
      const c = compareText(a.field.key.toLowerCase(), b.field.key.toLowerCase());
      return c !== 0 ? c : compareText(a.field.key, b.field.key);
    });
    const items = hits.slice(offset, offset + limit).map((hit) => cloneField(hit.field));
    return { total: hits.length, items };
  }

  // ── 适用规则（v1 Knowledge.IsApplicable 语义 + JumpJet）─────────────────

  /**
   * 单字段对某段类型是否适用（tri-state）：
   * - 未知段类型 → unknown（按 v1 语义「无法判断不排除」，但这里显式返回 unknown）；
   * - 字段 scope 与段类型不匹配 → not-applicable；
   * - onlyTypes 非空且不含该类型 → not-applicable；
   * - excludeTypes 含该类型 → not-applicable；
   * - requiresJumpjet：jumpjet=true → applicable；false/未知 → unknown（等待段内容确认）。
   */
  applicabilityOf(
    field: KbField,
    sectionType: string,
    opts: { jumpjet?: boolean } = {},
  ): ApplicabilityState {
    const type = (sectionType || '').trim().toLowerCase();
    if (!type) return { state: 'unknown', reason: '未指定段类型，无法判断适用性' };
    if (!isKnownSectionType(type)) return { state: 'unknown', reason: `未知段类型「${sectionType}」，无法判断适用性` };
    const scope = preferredScope(type);
    if (scope && field.scope.toLowerCase() !== scope) {
      return { state: 'not-applicable', reason: `字段 scope=${field.scope} 与段类型 ${type}（scope=${scope}）不匹配` };
    }
    // v2.1 统一要求：禁填 → 不适用；必填/依赖 → 适用（附说明）
    const requirement = field.requirement;
    if (requirement && requirement.kind === 'forbidden') {
      const classes = (requirement.classes || []) as string[];
      if (classes.indexOf(type) >= 0) {
        return { state: 'not-applicable', reason: `统一要求：${requirementClassesLabel(requirement.classes)}禁填` };
      }
      return { state: 'applicable', reason: '' };
    }
    if (requirement && requirement.kind === 'required') {
      const classes = (requirement.classes || []) as string[];
      if (classes.indexOf(type) >= 0) {
        return { state: 'applicable', reason: `统一要求：${requirementClassesLabel(requirement.classes)}必填` };
      }
    }
    if (requirement && requirement.kind === 'dependency') {
      return { state: 'applicable', reason: describeRequirement(requirement) };
    }
    // 兼容旧 KB（无 requirement）与旧覆盖：沿用 only/exclude/jumpjet
    const applicability = field.applicability || {};
    const only = applicability.onlyTypes || [];
    const exclude = applicability.excludeTypes || [];
    if (only.length > 0 && only.indexOf(type) < 0) {
      return { state: 'not-applicable', reason: `仅适用于 ${only.join('/')}，不适用于 ${type}` };
    }
    if (exclude.length > 0 && exclude.indexOf(type) >= 0) {
      return { state: 'not-applicable', reason: `不适用于 ${type}` };
    }
    if (applicability.requiresJumpjet) {
      if (opts.jumpjet === true) return { state: 'applicable', reason: '该字段仅适用于飞行单位（段内 JumpJet=yes）' };
      if (opts.jumpjet === false) {
        return { state: 'not-applicable', reason: '该字段仅适用于飞行单位（JumpJet=yes）' };
      }
      return { state: 'unknown', reason: '该字段仅适用于飞行单位（JumpJet=yes），需按段内容确认' };
    }
    return { state: 'applicable', reason: '' };
  }

  /**
   * 段类型级适用性（聚合）：说明该段类型的字段是否整体可适用。
   * - 未知段类型 → unknown；
   * - 该段类型没有对应的 KB 字段 scope → not-applicable；
   * - 有候选字段时返回 applicable，reason 汇总受段类型/JumpJet 限制的字段数。
   * 逐字段判断请用 `applicabilityOf(field, sectionType, {jumpjet})`。
   */
  applicabilityFor(
    sectionType: string,
    opts: { key?: string; scope?: string; jumpjet?: boolean } = {},
  ): ApplicabilityState {
    const type = (sectionType || '').trim().toLowerCase();
    if (opts.key) {
      const scope = opts.scope || preferredScope(type);
      const field = this.field(scope, opts.key);
      if (!field) return { state: 'unknown', reason: `知识库没有字段 ${scope || '?'}/${opts.key} 的词条` };
      return this.applicabilityOf(field, type, { jumpjet: opts.jumpjet });
    }
    if (!type) return { state: 'unknown', reason: '未指定段类型，无法判断适用性' };
    if (!isKnownSectionType(type)) return { state: 'unknown', reason: `未知段类型「${sectionType}」，无法判断适用性` };
    const scope = preferredScope(type);
    if (!scope) return { state: 'unknown', reason: `段类型 ${type} 为全局/归集类段，没有对应的字段 scope` };
    const candidates = this.byScope(scope);
    if (candidates.length === 0) {
      return { state: 'not-applicable', reason: `知识库中 scope=${scope} 没有字段候选` };
    }
    let limited = 0;
    for (const field of candidates) {
      if (this.applicabilityOf(field, type, { jumpjet: opts.jumpjet }).state !== 'applicable') limited++;
    }
    return {
      state: 'applicable',
      reason: `scope=${scope} 共 ${candidates.length} 个字段候选，其中 ${limited} 个受段类型/JumpJet 规则限制`,
    };
  }

  /**
   * 必填检查（v2.1 统一要求模型）：
   * - required：当前段类型属于 classes（建筑/载具/步兵/飞行器）时必须存在；
   *   classes 覆盖全部 4 大类时即「可建造单位必填」；
   * - dependency：同段依赖字段满足条件时必填（如 Ammo 不为 none 时 Reload 必填）；
   * - forbidden：不检查必填（由 applicabilityOf 标记不适用/禁填）；
   * - 无 requirement 的旧 KB 字段回退到 v1 的 required 规则。
   * 无法判断（未给段类型 / 缺依赖字段值）的规则跳过，避免误报。
   */
  requiredMissing(
    keys: string[],
    opts: { sectionType?: string; values?: Record<string, string> } = {},
  ): { key: string; note: string }[] {
    const present = new Set<string>();
    for (const key of keys || []) present.add(String(key).trim().toLowerCase());
    const sectionType = (opts.sectionType || '').trim().toLowerCase();
    const buildable = BUILDABLE_TYPES as string[];
    const values = opts.values || {};
    const getValue = (name: string): string | undefined => {
      const want = name.toLowerCase();
      for (const [key, value] of Object.entries(values)) {
        if (key.toLowerCase() === want) return value;
      }
      return undefined;
    };
    const missing: { key: string; note: string }[] = [];
    for (const field of this.mergedFields) {
      if (present.has(field.key.toLowerCase())) continue;
      const requirement = field.requirement;
      if (requirement && requirement.kind === 'required') {
        const classes = (requirement.classes || []) as string[];
        if (classes.length === 0) continue;
        if (!sectionType) continue;
        if (buildable.indexOf(sectionType) < 0) continue;
        if (classes.indexOf(sectionType) < 0) continue;
        missing.push({ key: field.key, note: requirement.note || describeRequirement(requirement) });
        continue;
      }
      if (requirement && requirement.kind === 'dependency' && requirement.dependency) {
        const raw = getValue(requirement.dependency.field);
        if (raw === undefined) continue;
        const value = String(raw).trim();
        const met =
          requirement.dependency.condition === 'exists'
            ? value.length > 0
            : value.length > 0 && value.toLowerCase() !== 'none';
        if (met) missing.push({ key: field.key, note: requirement.dependency.note || describeRequirement(requirement) });
        continue;
      }
      if (requirement) continue;
      // 兼容旧 KB：v1 required 规则
      const rule = field.required;
      if (!rule) continue;
      if (rule === 'always') {
        missing.push({ key: field.key, note: field.requiredNote || '必填字段缺失' });
        continue;
      }
      if (rule === 'aircraft') {
        if (sectionType === 'aircraft') missing.push({ key: field.key, note: field.requiredNote || '机场战机不可缺省' });
        continue;
      }
      if (rule === 'ammo!=none') {
        const ammo = getValue('Ammo');
        if (ammo === undefined) continue;
        const ammoValue = ammo.trim().toLowerCase();
        if (ammoValue && ammoValue !== 'none') {
          missing.push({ key: field.key, note: field.requiredNote || 'Ammo 不为 none 时不可缺省' });
        }
      }
    }
    return missing;
  }

  // ── 统计 / 审核队列 ─────────────────────────────────────────────────────

  /** 统计（内置 schema + 当前 ini 实测 + 审核）；live 为 null 时实时部分为 0 */
  stats(live?: LiveScanResult | null): KbStats {
    return computeKbStats(this.toKbFile(), live);
  }

  /** 便捷：直接传两份 ini 文本，内部扫描后统计（server-db 组装层可直接用） */
  statsFromTexts(rulesText: string | null, artText: string | null): KbStats {
    return this.stats(scanLiveIni(rulesText, artText));
  }

  /** 审核队列（KB-SCHEMA §7）：pending=未审核且（低可信或说明为空），按出现次数降序 */
  reviewQueue(
    filter: ReviewQueueFilterInput = 'pending',
    opts: { scope?: string; limit?: number; offset?: number } = {},
  ): ReviewQueueResult {
    const scope = (opts.scope || '').trim().toLowerCase();
    const limit = Number.isFinite(opts.limit) && (opts.limit as number) > 0 ? Math.floor(opts.limit as number) : 100;
    const offset = Number.isFinite(opts.offset) && (opts.offset as number) > 0 ? Math.floor(opts.offset as number) : 0;
    let fields = this.mergedFields.filter((field) => matchesReviewFilter(field, filter));
    if (scope) fields = fields.filter((field) => field.scope === scope);
    const sorted = sortReviewQueue(fields);
    return { total: sorted.length, items: sorted.slice(offset, offset + limit).map(cloneField) };
  }

  // ── 覆盖修改（纯内存；持久化由 server-db 负责）────────────────────────────

  /** 当前全部用户覆盖（深拷贝） */
  overrides(): FieldOverride[] {
    return [...this.overrideStore.values()].map((override) => JSON.parse(JSON.stringify(override)) as FieldOverride);
  }

  /** 取某字段的覆盖（深拷贝）；无则 null */
  override(scope: string, key: string): FieldOverride | null {
    const hit = this.overrideStore.get(identityKey(scope, key));
    return hit ? (JSON.parse(JSON.stringify(hit)) as FieldOverride) : null;
  }

  /** 是否为覆盖新增字段（内置没有） */
  isOverrideOnly(scope: string, key: string): boolean {
    return this.overrideStore.has(identityKey(scope, key)) && !this.baseIndex.has(identityKey(scope, key));
  }

  /**
   * 应用字段补丁（纯内存合并）：累加进覆盖（未提供的列保持不变），
   * 返回合并后的字段与应持久化的覆盖记录。持久化 → server-db 的 FieldOverrideRepo。
   */
  applyPatch(scope: string, key: string, patch: FieldPatch): ApplyPatchResult {
    const identity = identityKey(scope, key);
    const base = this.baseIndex.get(identity) || emptyBaseField(scope, key);
    const current = this.overrideStore.get(identity);
    const next: FieldOverride = {
      ...(current || { scope, key }),
      scope: base.scope,
      key: base.key,
    };
    if (patch.desc !== undefined) next.desc = patch.desc;
    if (patch.example !== undefined) next.example = patch.example;
    if (patch.defaultValue !== undefined) next.defaultValue = patch.defaultValue;
    if (patch.chapter !== undefined) next.chapter = patch.chapter;
    if (patch.valueType !== undefined) next.valueType = patch.valueType;
    if (patch.applicability !== undefined) next.applicability = patch.applicability;
    if (patch.required !== undefined) next.required = patch.required;
    if (patch.requiredNote !== undefined) next.requiredNote = patch.requiredNote;
    if (patch.dependencies !== undefined) next.dependencies = patch.dependencies;
    if (patch.confidence !== undefined) next.confidence = patch.confidence;
    if (patch.requirement !== undefined) next.requirement = patch.requirement;
    if (!next.reviewState) next.reviewState = 'edited';
    next.updatedAt = new Date().toISOString();
    this.overrideStore.set(identity, next);
    this.rebuild();
    const merged = this.mergedIndex.get(identity) as KbField;
    return {
      field: cloneField(merged),
      override: JSON.parse(JSON.stringify(next)) as FieldOverride,
      created: !this.baseIndex.has(identity),
    };
  }

  /** 应用一次审核决策（approve/edit/defer）；返回合并字段与应持久化的覆盖记录 */
  applyDecision(
    scope: string,
    key: string,
    decision: ReviewDecision,
    opts: { patch?: FieldPatch; note?: string; reviewer?: string } = {},
  ): ApplyDecisionResult {
    const identity = identityKey(scope, key);
    const base = this.baseIndex.get(identity) || emptyBaseField(scope, key);
    const before = this.mergedIndex.get(identity) || mergeOverride(base, undefined);
    const current = this.overrideStore.get(identity);
    const { override } = applyDecision(base, current, {
      scope,
      key,
      decision,
      patch: opts.patch,
      note: opts.note,
      reviewer: opts.reviewer,
    });
    this.overrideStore.set(identity, override);
    this.rebuild();
    const after = this.mergedIndex.get(identity) as KbField;
    return {
      field: cloneField(after),
      override: JSON.parse(JSON.stringify(override)) as FieldOverride,
      audit: { before: cloneField(before), after: cloneField(after) },
    };
  }

  /** 撤销用户覆盖，恢复内置基线；若覆盖新增字段则删除之。返回恢复后的字段（新增字段被删则 null） */
  revert(scope: string, key: string): KbField | null {
    const identity = identityKey(scope, key);
    this.overrideStore.delete(identity);
    this.rebuild();
    const merged = this.mergedIndex.get(identity);
    return merged ? cloneField(merged) : null;
  }

  /** 导出当前合并后的完整 KbFile（重新计算 meta 分布；sections/dependencyRules 用基线） */
  toKbFile(): KbFile {
    const fields = this.mergedFields.map(cloneField);
    const byScope: Record<string, number> = {};
    const byValueType: Record<string, number> = {};
    const byConfidence: Record<string, number> = {};
    const byRequirement: Record<string, number> = {};
    for (const field of fields) {
      byScope[field.scope] = (byScope[field.scope] || 0) + 1;
      byValueType[field.valueType.kind] = (byValueType[field.valueType.kind] || 0) + 1;
      byConfidence[field.confidence.level] = (byConfidence[field.confidence.level] || 0) + 1;
      const requirementKind = field.requirement ? field.requirement.kind : 'none';
      byRequirement[requirementKind] = (byRequirement[requirementKind] || 0) + 1;
    }
    const sortRecord = (record: Record<string, number>, order: string[]): Record<string, number> => {
      const keys = Object.keys(record).sort((a, b) => {
        const ia = order.indexOf(a);
        const ib = order.indexOf(b);
        if (ia >= 0 || ib >= 0) return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
        return compareText(a, b);
      });
      const out: Record<string, number> = {};
      for (const key of keys) out[key] = record[key];
      return out;
    };
    const meta: KbMeta = {
      ...this.meta,
      fields: fields.length,
      sections: this.sections.length,
      byScope: sortRecord(byScope, SCOPE_ORDER),
      byValueType: sortRecord(byValueType, [
        'int', 'float', 'bool', 'enum', 'string', 'color', 'list', 'sectionRef', 'percent', 'unknown',
      ]),
      byConfidence: sortRecord(byConfidence, ['verified', 'documented', 'observed', 'inferred', 'unknown']),
      byRequirement: sortRecord(byRequirement, ['none', 'required', 'dependency', 'forbidden']),
    };
    return {
      meta,
      sections: this.sections.map((section) => ({ ...section })),
      fields,
      dependencyRules: this.dependencyRules.map((rule) => ({ ...rule })),
    };
  }
}

/** 段类型 → 该段字段所属 scope（taxonomy 的语法糖，供组装层使用） */
export function sectionScope(sectionType: string): string {
  return preferredScope(sectionType) || '';
}

/** 类型再导出，便于 server-db 只 import 本模块 */
export type { ReviewDecision, ReviewQueueFilter, ReviewQueueFilterInput, FieldPatch, SectionType, ReviewStatus };
