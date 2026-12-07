/**
 * infer.ts —— 值类型推断 / 依赖发现 / 可信度打分 / 必填与适用范围解析
 *
 * 值是给 tools/build-kb.mjs 与运行时（审核页重新推断）共用的纯函数集合。
 *
 * 值类型推断优先级（KB-SCHEMA.md §4.1）：
 *   1) 教程明确（example / default 字面量的形状：整数、小数、yes/no、r,g,b、逗号列表、
 *      0/1 枚举、可解析到注册表的名字列表）；
 *   2) 实测值：当前 ini 中该字段的出现值（全部整数→int、小数→float、yes/no→bool、
 *      r,g,b→color、可解析名字→sectionRef、名字列表→list(sectionRef)、不同取值≤16 的短
 *      token→enum，否则 string）；规则表命中时即使解析率不完美也优先判为 sectionRef/list
 *      （解析率写进 evidence，未解析值进依赖统计与审核队列）；
 *   3) 字段名启发式（*Percent*→percent、*Color*→color、*Frames/Speed/Rate/Damage/Range/
 *      Count、Limit 类→int、Image、Anim 类→sectionRef 等）；
 *   4) 都没有 → unknown。
 * 教程与实测冲突时：按优先级取教程结论，同时在 conflicts 中记录（可信度会略降）。
 *
 * 导出：
 * - 观测统计：`ObservedStats` / `ObservedValue` / `buildObservation(values)` /
 *   `observationFromCounts(entries, emptyCount)`。
 * - 值类型：`inferValueType(input, observed, ctx)` → ValueInference。
 * - 依赖：`discoverDependencies(field, observed, ctx)` → DependencyRef[]；
 *   辅助 `splitReferenceTokens` / `isIgnoredReferenceToken` / `resolveTokenInRegistries`
 *   / `bestRegistryForTokens`（ReferenceIndex 可复用）。
 * - 可信度：`scoreConfidence(input)` → Confidence。
 * - 必填：`STRICT_REQUIRED_RULES` / `normalizeRequired` / `inferRequired(...)`。
 * - 适用范围：`applicabilityFromColumns(...)` / `parseApplicabilityFromDesc(desc)`
 *   （后者复刻 v1 extract_kb.py 的 A/B/C 规则，供测试与人工复核用）。
 *
 * 本文件只包含可被 Node 类型擦除的语法。
 */

import type {
  Applicability,
  BuildableType,
  Confidence,
  ConfidenceLevel,
  DependencyRef,
  Requirement,
  RequirementDependency,
  ValueType,
  ValueTypeKind,
} from '../types.ts';
import { TYPE_ORDER } from './taxonomy.ts';
import {
  candidateRegistries,
  capturedFieldTarget,
  isExternalTargetRegistry,
  matchDependencyRules,
  primaryTargetRegistry,
} from './dependency-rules.ts';

// ══════════════════════════════════════════════════════════════════════════
// 观测统计
// ══════════════════════════════════════════════════════════════════════════

export interface ObservedValue {
  value: string;
  count: number;
}

export interface ObservedFlags {
  /** 全部非空取值都是整数 */
  allInt: boolean;
  /** 全部非空取值都是数字（整数或小数） */
  allNumber: boolean;
  /** 全部非空取值都是 yes/no/true/false */
  allBool: boolean;
  /** 全部非空取值都是 r,g,b 颜色三元组 */
  allColor: boolean;
  /** 全部非空取值都是百分数（如 50%） */
  allPercent: boolean;
}

export interface ObservedStats {
  /** 键出现总次数（含空值） */
  occurrences: number;
  /** 空值出现次数（`Key=` 空值；不参与类型判断） */
  emptyCount: number;
  /** 不同非空取值数量 */
  distinctCount: number;
  /** 不同非空取值 + 次数（首次出现顺序；构建脚本会再按稳定规则排序） */
  values: ObservedValue[];
  flags: ObservedFlags;
  /** 全部取值都是数字时的最小/最大值 */
  numericMin: number | null;
  numericMax: number | null;
  /** 出现该字段的段类型集合（由构建脚本填写；推断本身不依赖） */
  sectionTypes: string[];
}

const INT_RE = /^[+-]?\d+$/;
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const BOOL_RE = /^(?:yes|no|true|false)$/i;
const COLOR_RE = /^\d{1,3},\d{1,3},\d{1,3}$/;
const PERCENT_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)%$/;
/** 短 token（枚举候选） */
const SHORT_TOKEN_RE = /^[A-Za-z0-9_.+\-/]{1,24}$/;
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** 建一条观测统计（values 为「每次出现」的值列表，允许重复） */
export function buildObservation(values: string[]): ObservedStats {
  const counter = new Map<string, number>();
  let emptyCount = 0;
  for (const raw of values) {
    const value = (raw || '').trim();
    if (!value) {
      emptyCount++;
      continue;
    }
    counter.set(value, (counter.get(value) || 0) + 1);
  }
  const entries: ObservedValue[] = [];
  for (const [value, count] of counter) entries.push({ value, count });
  const stats = observationFromCounts(entries, emptyCount);
  stats.sectionTypes = [];
  return stats;
}

/** 建一条观测统计（values 为去重后的「值 + 次数」） */
export function observationFromCounts(entries: ObservedValue[], emptyCount = 0): ObservedStats {
  const values: ObservedValue[] = [];
  let allInt = true;
  let allNumber = true;
  let allBool = true;
  let allColor = true;
  let allPercent = true;
  let numericMin: number | null = null;
  let numericMax: number | null = null;
  let occurrences = emptyCount;
  for (const entry of entries) {
    const value = (entry.value || '').trim();
    if (!value) {
      emptyCount++;
      continue;
    }
    const count = entry.count > 0 ? entry.count : 1;
    values.push({ value, count });
    occurrences += count;
    if (!INT_RE.test(value)) allInt = false;
    if (!NUMBER_RE.test(value)) allNumber = false;
    if (!BOOL_RE.test(value)) allBool = false;
    if (!COLOR_RE.test(value)) allColor = false;
    if (!PERCENT_RE.test(value)) allPercent = false;
    if (NUMBER_RE.test(value)) {
      const n = Number(value);
      if (numericMin === null || n < numericMin) numericMin = n;
      if (numericMax === null || n > numericMax) numericMax = n;
    }
  }
  const hasValues = values.length > 0;
  const flags: ObservedFlags = {
    allInt: hasValues && allInt,
    allNumber: hasValues && allNumber,
    allBool: hasValues && allBool,
    allColor: hasValues && allColor,
    allPercent: hasValues && allPercent,
  };
  return {
    occurrences,
    emptyCount,
    distinctCount: values.length,
    values,
    flags,
    numericMin: flags.allNumber ? numericMin : null,
    numericMax: flags.allNumber ? numericMax : null,
    sectionTypes: [],
  };
}

// ══════════════════════════════════════════════════════════════════════════
// 注册表解析（依赖 / 值类型共用）
// ══════════════════════════════════════════════════════════════════════════

export interface DependencyDiscoveryContext {
  /** 目标注册表 id → 可解析名字集合（大写） */
  registries: Map<string, Set<string>>;
}

const IGNORED_REFERENCE_TOKENS = new Set(['none', '<none>', 'null', 'nil', 'n/a', '-']);

/** token 是否不值得当作段/注册名引用（空、none、纯数字、过长等） */
export function isIgnoredReferenceToken(token: string): boolean {
  const t = (token || '').trim();
  if (!t) return true;
  if (t.length > 60) return true;
  if (IGNORED_REFERENCE_TOKENS.has(t.toLowerCase())) return true;
  if (/^[+-]?\d+(?:\.\d+)?%?$/.test(t)) return true;
  return false;
}

/** 把字段值拆成引用 token（逗号/空白分隔；去引号括号；过滤忽略项；保留原大小写） */
export function splitReferenceTokens(value: string): string[] {
  if (!value) return [];
  const parts = value.split(/[, \t]+/);
  const out: string[] = [];
  for (const raw of parts) {
    let token = raw.trim().replace(/^["'([{]+/, '').replace(/["')\]},;]+$/, '').trim();
    if (!token) continue;
    if (isIgnoredReferenceToken(token)) continue;
    out.push(token);
  }
  return out;
}

/** 在指定注册表集合中查 token（不区分大小写）；返回命中的注册表 id 或 null */
export function resolveTokenInRegistries(
  token: string,
  registryIds: string[],
  ctx: DependencyDiscoveryContext,
): string | null {
  const key = (token || '').trim().toUpperCase();
  if (!key) return null;
  for (const id of registryIds) {
    const set = ctx.registries.get(id);
    if (set && set.has(key)) return id;
  }
  return null;
}

/** 在一组候选注册表里，为一批 token 选「命中最多」的注册表（同票取候选顺序靠前者） */
export function bestRegistryForTokens(
  tokens: string[],
  registryIds: string[],
  ctx: DependencyDiscoveryContext,
): { registry: string; resolved: number; unresolved: string[] } {
  const hit: Record<string, number> = {};
  for (const id of registryIds) hit[id] = 0;
  const unresolved: string[] = [];
  for (const token of tokens) {
    const target = resolveTokenInRegistries(token, registryIds, ctx);
    if (target) hit[target]++;
    else unresolved.push(token);
  }
  let best = registryIds.length > 0 ? registryIds[0] : '';
  for (const id of registryIds) {
    if (hit[id] > (hit[best] || 0)) best = id;
  }
  return { registry: best, resolved: hit[best] || 0, unresolved };
}

// ══════════════════════════════════════════════════════════════════════════
// 值类型推断
// ══════════════════════════════════════════════════════════════════════════

export interface InferFieldInput {
  scope: string;
  key: string;
  desc?: string;
  example?: string;
  defaultValue?: string;
}

export interface ValueInference {
  valueType: ValueType;
  evidence: string[];
  /** 教程结论与实测结论冲突时的说明（空数组=无冲突） */
  conflicts: string[];
}

const KNOWN_TYPE_NAMES: ValueTypeKind[] = [
  'int',
  'float',
  'bool',
  'enum',
  'string',
  'color',
  'list',
  'sectionRef',
  'percent',
  'unknown',
];

function makeValueType(kind: ValueTypeKind, extra: Partial<ValueType> = {}): ValueType {
  return { kind, ...extra };
}

/** 单值字面量形状判定（教程 example/default 用；不解析名字） */
export function literalValueType(text: string): ValueType | null {
  const value = (text || '').trim();
  if (!value) return null;
  if (value.length > 80 || CJK_RE.test(value)) return null;
  if (BOOL_RE.test(value)) return { kind: 'bool' };
  if (COLOR_RE.test(value)) return { kind: 'color' };
  if (PERCENT_RE.test(value)) return { kind: 'percent' };
  if (INT_RE.test(value)) return { kind: 'int' };
  if (NUMBER_RE.test(value)) return { kind: 'float' };
  // yes/no、0/1 这类斜杠枚举
  if (value.indexOf('/') >= 0) {
    const parts = value.split('/').map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2 && parts.length <= 16 && parts.every((p) => SHORT_TOKEN_RE.test(p))) {
      return { kind: 'enum', values: dedupe(parts) };
    }
  }
  if (value.indexOf(',') >= 0) {
    const parts = value.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2 && parts.length <= 32) {
      if (parts.every((p) => BOOL_RE.test(p))) return { kind: 'list', itemType: 'bool' };
      if (parts.every((p) => INT_RE.test(p))) return { kind: 'list', itemType: 'int' };
      if (parts.every((p) => NUMBER_RE.test(p))) return { kind: 'list', itemType: 'float' };
      if (parts.every((p) => SHORT_TOKEN_RE.test(p))) {
        // 名字列表：交给调用方按注册表解析成 list(sectionRef)；此处返回 list(string) 兜底
        return { kind: 'list', itemType: 'string' };
      }
    }
  }
  return { kind: 'string' };
}

function dedupe(list: string[]): string[] {
  const out: string[] = [];
  for (const item of list) if (out.indexOf(item) < 0) out.push(item);
  return out;
}

/** 值列表的形状：'single' | 'list' | 'mixed'（按 token 数） */
function valueListShape(values: string[]): 'single' | 'list' | 'mixed' {
  let multi = 0;
  let single = 0;
  for (const value of values) {
    const tokens = splitReferenceTokens(value);
    if (tokens.length > 1) multi++;
    else if (tokens.length === 1) single++;
  }
  if (multi === 0 && single === 0) return 'single';
  if (multi === 0) return 'single';
  if (single === 0) return 'list';
  return multi >= single ? 'list' : 'mixed';
}

interface ResolvedTypeHint {
  valueType: ValueType;
  evidence: string;
  resolvedRate: number;
  unresolvedTokens: string[];
}

/**
 * 尝试把观测值解释为「名字引用」（注册表/段名）。
 * 命中规则表候选注册表时返回 sectionRef 或 list(sectionRef)；解析率写入 evidence。
 */
function observedReferenceType(
  field: InferFieldInput,
  observed: ObservedStats,
  ctx: DependencyDiscoveryContext | undefined,
): ResolvedTypeHint | null {
  const rules = matchDependencyRules(field.key, field.scope);
  if (rules.length === 0) return null;
  const external = rules.filter((rule) => isExternalTargetRegistry(rule.targetRegistry));
  const verifiable = rules.filter((rule) => !isExternalTargetRegistry(rule.targetRegistry));
  const realValues = observed.values.map((v) => v.value).filter((v) => splitReferenceTokens(v).length > 0);
  const allValues = observed.values.map((v) => v.value);
  const sampleValues = allValues.slice(0, 4);

  if (verifiable.length > 0 && realValues.length > 0 && ctx) {
    const registries = candidateRegistries(verifiable);
    const tokens: string[] = [];
    for (const value of realValues) tokens.push(...splitReferenceTokens(value));
    const distinctTokens = dedupe(tokens);
    const best = bestRegistryForTokens(distinctTokens, registries, ctx);
    const resolvedRate = distinctTokens.length > 0 ? best.resolved / distinctTokens.length : 0;
    const registry = best.registry || primaryTargetRegistry(verifiable);
    const evidence = `observed:resolve=${(resolvedRate * 100).toFixed(1)}%->${registry}`;
    const shape = valueListShape(realValues);
    if (shape === 'list') {
      return {
        valueType: { kind: 'list', itemType: 'sectionRef', targetRegistry: registry, evidence },
        evidence,
        resolvedRate,
        unresolvedTokens: best.unresolved,
      };
    }
    return {
      valueType: { kind: 'sectionRef', targetRegistry: registry, evidence },
      evidence,
      resolvedRate,
      unresolvedTokens: best.unresolved,
    };
  }

  // 外部注册表（CSF / soundmo / PCX）：按字符串处理，依赖里保留目标
  if (external.length > 0 && allValues.length > 0) {
    const registry = external[0].targetRegistry;
    const evidence = `ref:${registry}（外部资源，构建不校验）`;
    return {
      valueType: { kind: 'string', evidence },
      evidence,
      resolvedRate: 0,
      unresolvedTokens: [],
    };
  }
  return null;
}

/** 单个 token 的标量类别（用于逗号列表推断 list(itemType)） */
function tokenScalarClass(token: string): 'int' | 'float' | 'percent' | 'bool' | null {
  if (INT_RE.test(token)) return 'int';
  if (PERCENT_RE.test(token)) return 'percent';
  if (NUMBER_RE.test(token)) return 'float';
  if (BOOL_RE.test(token)) return 'bool';
  return null;
}

/** 全部取值都是「同一标量类别的逗号列表」（如 Verses=0%,50%,100%）→ list(itemType) */
function inferScalarList(values: string[]): ValueType | null {
  if (values.length === 0) return null;
  const classes: string[] = [];
  for (const value of values) {
    if (value.indexOf(',') < 0) return null;
    const tokens = value.split(',').map((part) => part.trim()).filter(Boolean);
    if (tokens.length < 2) return null;
    const first = tokenScalarClass(tokens[0]);
    if (!first) return null;
    for (const token of tokens) {
      if (tokenScalarClass(token) !== first) return null;
    }
    classes.push(first);
  }
  const uniq = dedupe(classes);
  if (uniq.length !== 1) return null;
  return {
    kind: 'list',
    itemType: uniq[0] as ValueTypeKind,
    evidence: 'observed:scalar-list',
  };
}

function inferFromObserved(
  field: InferFieldInput,
  observed: ObservedStats,
  ctx: DependencyDiscoveryContext | undefined,
): ValueInference | null {
  if (observed.distinctCount === 0) return null;
  const values = observed.values.map((v) => v.value);
  const base = (valueType: ValueType, evidence: string[]): ValueInference => ({
    valueType,
    evidence,
    conflicts: [],
  });
  if (observed.flags.allBool) return base({ kind: 'bool' }, ['observed:all-bool']);
  if (observed.flags.allColor) return base({ kind: 'color' }, ['observed:all-color']);
  if (observed.flags.allPercent) return base({ kind: 'percent' }, ['observed:all-percent']);
  if (observed.flags.allInt) {
    const vt: ValueType = { kind: 'int', evidence: 'observed:all-int' };
    if (observed.numericMin !== null) vt.min = observed.numericMin;
    if (observed.numericMax !== null) vt.max = observed.numericMax;
    return base(vt, ['observed:all-int']);
  }
  if (observed.flags.allNumber) {
    const vt: ValueType = { kind: 'float', evidence: 'observed:all-number' };
    if (observed.numericMin !== null) vt.min = observed.numericMin;
    if (observed.numericMax !== null) vt.max = observed.numericMax;
    return base(vt, ['observed:all-number']);
  }

  const reference = observedReferenceType(field, observed, ctx);
  if (reference) {
    return base(reference.valueType, ['observed:numeric=false', reference.evidence]);
  }

  // 逗号分隔的标量列表（如 Verses=0%,50%,100% → list<percent>）
  const scalarList = inferScalarList(values);
  if (scalarList) return base(scalarList, ['observed:scalar-list']);

  // 没有依赖规则：少量短 token → enum；否则 string
  const distinct = dedupe(values);
  const enumCandidate =
    distinct.length <= 16 && distinct.every((v) => SHORT_TOKEN_RE.test(v) && splitReferenceTokens(v).length <= 1);
  if (enumCandidate) {
    return base({ kind: 'enum', values: distinct.slice().sort(compareText), evidence: 'observed:enum<=16' }, [
      'observed:enum<=16',
    ]);
  }
  return base({ kind: 'string' }, ['observed:mixed-values']);
}

function inferFromTutorial(
  field: InferFieldInput,
  ctx: DependencyDiscoveryContext | undefined,
): ValueInference | null {
  const rules = matchDependencyRules(field.key, field.scope);
  const verifiable = rules.filter((rule) => !isExternalTargetRegistry(rule.targetRegistry));
  const external = rules.filter((rule) => isExternalTargetRegistry(rule.targetRegistry));
  const candidates = verifiable.length > 0 ? candidateRegistries(verifiable) : [];

  const attempts: { source: 'example' | 'default'; text: string }[] = [];
  if (field.example && field.example.trim()) attempts.push({ source: 'example', text: field.example.trim() });
  if (field.defaultValue && field.defaultValue.trim()) {
    attempts.push({ source: 'default', text: field.defaultValue.trim() });
  }
  for (const attempt of attempts) {
    const text = attempt.text;
    // 1) 名字/名字列表（需依赖规则 + 注册表上下文）
    if (candidates.length > 0 && ctx) {
      const tokens = splitReferenceTokens(text);
      if (tokens.length > 0) {
        const best = bestRegistryForTokens(dedupe(tokens), candidates, ctx);
        const allResolved = best.unresolved.length === 0;
        const isList = /[, \t]/.test(text.trim());
        if (allResolved) {
          const evidence = `tutorial:${attempt.source}-values-match:${best.registry}`;
          const valueType: ValueType = isList
            ? { kind: 'list', itemType: 'sectionRef', targetRegistry: best.registry, evidence }
            : { kind: 'sectionRef', targetRegistry: best.registry, evidence };
          return { valueType, evidence: [evidence], conflicts: [] };
        }
      }
    }
    // 2) 外部引用（CSF / 音效 / pcx）：按字符串
    if (external.length > 0 && text.length <= 80 && !CJK_RE.test(text)) {
      const evidence = `tutorial:${attempt.source}-ref:${external[0].targetRegistry}（外部）`;
      return { valueType: { kind: 'string', evidence }, evidence: [evidence], conflicts: [] };
    }
    // 3) 字面量形状
    const literal = literalValueType(text);
    if (literal && literal.kind !== 'string') {
      const evidence = `tutorial:${attempt.source}=${literal.kind}`;
      literal.evidence = evidence;
      if (literal.kind === 'list' && literal.itemType === 'string') {
        // 名字列表但无法解析：不采用（避免把任意逗号文本误判成 list）
        continue;
      }
      return { valueType: literal, evidence: [evidence], conflicts: [] };
    }
  }
  return null;
}

/** 字段名启发式（KB-SCHEMA §4.1 第 3 条） */
export function inferFromFieldName(scope: string, key: string): ValueInference | null {
  const k = key || '';
  const evidence = (text: string): string[] => [`heuristic:${text}`];
  if (/Percent/i.test(k)) return { valueType: { kind: 'percent', evidence: 'heuristic:name-percent' }, evidence: evidence('name-percent'), conflicts: [] };
  if (/Color/i.test(k)) return { valueType: { kind: 'color', evidence: 'heuristic:name-color' }, evidence: evidence('name-color'), conflicts: [] };
  if (/Frames|Speed|Rate|Damage|Range|Count|Limit/i.test(k)) {
    return { valueType: { kind: 'int', evidence: 'heuristic:name-int' }, evidence: evidence('name-int'), conflicts: [] };
  }
  if (/(Sound|Voice)/i.test(k)) {
    return {
      valueType: { kind: 'string', evidence: 'heuristic:name-sound（soundmo.ini 外部）' },
      evidence: evidence('name-sound'),
      conflicts: [],
    };
  }
  if (/Anim/i.test(k)) {
    return {
      valueType: { kind: 'sectionRef', targetRegistry: 'Animations', evidence: 'heuristic:name-anim' },
      evidence: evidence('name-anim'),
      conflicts: [],
    };
  }
  if (/Image|Cameo|Icon/i.test(k)) {
    return {
      valueType: { kind: 'sectionRef', targetRegistry: 'artmo', evidence: 'heuristic:name-image' },
      evidence: evidence('name-image'),
      conflicts: [],
    };
  }
  if (/Owner|Houses/i.test(k)) {
    return {
      valueType: { kind: 'list', itemType: 'string', evidence: 'heuristic:name-owner-list' },
      evidence: evidence('name-owner-list'),
      conflicts: [],
    };
  }
  return null;
}

/** 同一类值类型族（用于判断教程与实测是否冲突） */
function typeFamily(kind: ValueTypeKind): string {
  if (kind === 'int' || kind === 'float' || kind === 'percent') return 'number';
  if (kind === 'bool') return 'bool';
  if (kind === 'color') return 'color';
  if (kind === 'enum') return 'enum';
  if (kind === 'sectionRef' || kind === 'list') return 'reference';
  if (kind === 'string') return 'string';
  return 'unknown';
}

/**
 * 推断字段值类型。observed 为空（字段在当前 ini 未出现）时退化到教程/规则/启发式。
 */
export function inferValueType(
  field: InferFieldInput,
  observed: ObservedStats | null,
  ctx?: DependencyDiscoveryContext,
): ValueInference {
  const tutorial = inferFromTutorial(field, ctx);
  const observedInference = observed ? inferFromObserved(field, observed, ctx) : null;

  if (tutorial && observedInference) {
    const familyA = typeFamily(tutorial.valueType.kind);
    const familyB = typeFamily(observedInference.valueType.kind);
    if (familyA === familyB) {
      // 同一类（如教程给 int、实测也是数字）：保留教程结论，但补上实测 min/max 范围
      const mergedType: ValueType = { ...tutorial.valueType };
      if (
        (mergedType.kind === 'int' || mergedType.kind === 'float') &&
        observed &&
        observed.flags.allNumber
      ) {
        if (observed.numericMin !== null) mergedType.min = observed.numericMin;
        if (observed.numericMax !== null) mergedType.max = observed.numericMax;
      }
      return {
        valueType: mergedType,
        evidence: [...tutorial.evidence, ...observedInference.evidence].slice(0, 4),
        conflicts: [],
      };
    }
    // 教程优先（KB-SCHEMA §4.1 规定优先级），但记录冲突
    return {
      valueType: tutorial.valueType,
      evidence: [...tutorial.evidence, ...observedInference.evidence].slice(0, 4),
      conflicts: [
        `教程示例推断为 ${tutorial.valueType.kind}，实测值推断为 ${observedInference.valueType.kind}（按优先级取教程）`,
      ],
    };
  }
  if (tutorial) return tutorial;
  if (observedInference) return observedInference;

  // 结构化规则兜底：字段在当前 ini 未出现，但规则表明确它是名字引用
  const rules = matchDependencyRules(field.key, field.scope);
  const verifiable = rules.filter((rule) => !isExternalTargetRegistry(rule.targetRegistry));
  const external = rules.filter((rule) => isExternalTargetRegistry(rule.targetRegistry));
  if (verifiable.length > 0) {
    const registry = primaryTargetRegistry(verifiable);
    const evidence = `rule:${field.key}->${registry}`;
    return {
      valueType: { kind: 'sectionRef', targetRegistry: registry, evidence },
      evidence: [evidence],
      conflicts: [],
    };
  }
  if (external.length > 0) {
    const evidence = `rule:${field.key}->${external[0].targetRegistry}（外部资源）`;
    return { valueType: { kind: 'string', evidence }, evidence: [evidence], conflicts: [] };
  }

  const heuristic = inferFromFieldName(field.scope, field.key);
  if (heuristic) return heuristic;
  return { valueType: { kind: 'unknown', evidence: 'none' }, evidence: [], conflicts: [] };
}

// ══════════════════════════════════════════════════════════════════════════
// 依赖发现
// ══════════════════════════════════════════════════════════════════════════

export interface FieldIdentity {
  scope: string;
  key: string;
}

/**
 * 按规则表 + 实测值发现字段依赖。
 * 返回每个字段 1 条（或外部资源各 1 条）DependencyRef：
 * - targetRegistry 取「命中最多」的候选注册表；
 * - resolved 表示所有真实引用 token 都能在任一候选注册表解析；
 * - unresolvedCount = 未能解析的「不同 token」数量（构建/统计时再按出现次数加权）。
 */
export function discoverDependencies(
  field: FieldIdentity,
  observed: ObservedStats | null,
  ctx: DependencyDiscoveryContext,
): DependencyRef[] {
  const rules = matchDependencyRules(field.key, field.scope);
  if (rules.length === 0) return [];
  const refs: DependencyRef[] = [];
  const realValues = (observed ? observed.values.map((v) => v.value) : []).filter(
    (v) => splitReferenceTokens(v).length > 0,
  );
  const displaySamples = dedupe((observed ? observed.values.map((v) => v.value) : []).slice(0, 4));

  // kind='field'：目标名从字段名捕获
  const fieldRules = rules.filter((rule) => rule.kind === 'field');
  for (const rule of dedupeRules(fieldRules)) {
    const captured = capturedFieldTarget(rule, field.key).split('.')[0];
    const set = ctx.registries.get(rule.targetRegistry);
    const resolved = !!captured && !!set && set.has(captured.trim().toUpperCase());
    refs.push({
      kind: 'field',
      fromField: field.key,
      targetRegistry: rule.targetRegistry,
      resolved,
      samples: captured ? [captured] : [],
      unresolvedCount: resolved ? 0 : 1,
    });
  }

  // 可在当前 ini 解析的候选注册表
  const verifiable = rules.filter(
    (rule) => rule.kind !== 'field' && !isExternalTargetRegistry(rule.targetRegistry),
  );
  if (verifiable.length > 0) {
    const registries = candidateRegistries(verifiable);
    const tokens: string[] = [];
    for (const value of realValues) tokens.push(...splitReferenceTokens(value));
    const distinctTokens = dedupe(tokens);
    const best = bestRegistryForTokens(distinctTokens, registries, ctx);
    const samples = dedupe([...best.unresolved, ...tokens]).slice(0, 4);
    refs.push({
      kind: verifiable[0].kind,
      fromField: field.key,
      targetRegistry: best.registry || registries[0],
      resolved: best.unresolved.length === 0,
      samples,
      unresolvedCount: best.unresolved.length,
    });
  }

  // 外部资源（CSF / soundmo / pcx）：单列一条，固定 resolved=false
  const externalRules = rules.filter(
    (rule) => rule.kind !== 'field' && isExternalTargetRegistry(rule.targetRegistry),
  );
  for (const group of groupRulesByTarget(externalRules)) {
    refs.push({
      kind: group.rule.kind,
      fromField: field.key,
      targetRegistry: group.targetRegistry,
      resolved: false,
      samples: displaySamples,
      unresolvedCount: observed ? observed.distinctCount : 0,
    });
  }
  return refs;
}

function dedupeRules(rules: ReturnType<typeof matchDependencyRules>): ReturnType<typeof matchDependencyRules> {
  const seen = new Set<string>();
  const out: ReturnType<typeof matchDependencyRules> = [];
  for (const rule of rules) {
    const key = `${rule.kind}\u0001${rule.targetRegistry}\u0001${rule.fromField}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(rule);
  }
  return out;
}

function groupRulesByTarget(
  rules: ReturnType<typeof matchDependencyRules>,
): { targetRegistry: string; rule: (typeof rules)[number] }[] {
  const out: { targetRegistry: string; rule: (typeof rules)[number] }[] = [];
  for (const rule of rules) {
    if (out.some((g) => g.targetRegistry === rule.targetRegistry)) continue;
    out.push({ targetRegistry: rule.targetRegistry, rule });
  }
  return out;
}

// ══════════════════════════════════════════════════════════════════════════
// 可信度
// ══════════════════════════════════════════════════════════════════════════

export interface ConfidenceInput {
  hasDesc: boolean;
  /** v1 自动收集占位行（desc 为空、chapter 以「自动收集」开头） */
  autoCollected: boolean;
  required: string;
  defaultValue: string;
  example: string;
  valueTypeKind: ValueTypeKind;
  occurrences: number;
  distinctCount: number;
  /** 该字段的依赖是否全部可解析（无依赖时视为 true） */
  dependencyResolved: boolean;
  /** 教程与实测类型冲突 */
  conflict: boolean;
}

export const CONFIDENCE_SCORES: Record<ConfidenceLevel, number> = {
  verified: 1.0,
  documented: 0.85,
  observed: 0.55,
  inferred: 0.3,
  unknown: 0.1,
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * 可信度打分（KB-SCHEMA.md §5）：
 * - 有实质教程说明 → documented 0.85~0.95（有缺省值/必填/示例/明确类型加成）；
 * - 自动收集占位 → inferred 0.30~0.40（实测类型/出现次数/依赖可解析加成）；
 * - 无说明但实测类型明确 → observed 0.55~0.70；
 * - 否则 unknown 0.10。
 * verified(1.0) 由人工审核（review.applyDecision）给出，构建基线不产出。
 */
export function scoreConfidence(input: ConfidenceInput): Confidence {
  const typeKnown = input.valueTypeKind !== 'unknown';
  if (input.hasDesc) {
    let score = 0.85;
    if (input.defaultValue) score += 0.03;
    if (input.required) score += 0.03;
    if (input.example) score += 0.02;
    if (typeKnown) score += 0.02;
    if (input.conflict) score -= 0.05;
    if (score < 0.85) score = 0.85;
    if (score > 0.95) score = 0.95;
    return { level: 'documented', score: round2(score) };
  }
  if (input.autoCollected) {
    if (!typeKnown && input.occurrences === 0) {
      return { level: 'unknown', score: 0.1 };
    }
    let score = 0.3;
    if (typeKnown) score += 0.04;
    if (input.occurrences >= 10) score += 0.03;
    if (input.dependencyResolved) score += 0.02;
    if (input.distinctCount > 0 && input.distinctCount <= 16) score += 0.01;
    if (score < 0.3) score = 0.3;
    if (score > 0.4) score = 0.4;
    return { level: 'inferred', score: round2(score) };
  }
  if (typeKnown && input.occurrences > 0) {
    let score = 0.55;
    if (input.occurrences >= 50) score += 0.05;
    if (input.distinctCount >= 3) score += 0.05;
    if (input.distinctCount > 0 && input.distinctCount <= 16) score += 0.03;
    if (input.dependencyResolved) score += 0.02;
    if (score > 0.7) score = 0.7;
    return { level: 'observed', score: round2(score) };
  }
  if (input.occurrences > 0) {
    // 有实测但类型未判定：不满足「实测明确」，按自动收集的最低档对待
    return { level: 'inferred', score: 0.3 };
  }
  return { level: 'unknown', score: 0.1 };
}

// ══════════════════════════════════════════════════════════════════════════
// 必填规则（沿用 v1 SPEC_V7 §1）
// ══════════════════════════════════════════════════════════════════════════

export type RequiredRule = '' | 'always' | 'aircraft' | 'ammo!=none';

export interface StrictRequiredRule {
  scope: string;
  key: string;
  required: Exclude<RequiredRule, ''>;
  note: string;
}

/** v1 的 3 条硬性必填规则（fields.tsv 第 10/11 列即由此而来） */
export const STRICT_REQUIRED_RULES: StrictRequiredRule[] = [
  { scope: 'unit', key: 'Owner', required: 'always', note: '不写时单位无法建造' },
  { scope: 'unit', key: 'Ammo', required: 'aircraft', note: '机场战机不可缺省或为 none' },
  { scope: 'unit', key: 'Reload', required: 'ammo!=none', note: 'Ammo 不为 none 时不可缺省' },
];

/** 规整 required 单元格：只接受 always / aircraft / ammo!=none */
export function normalizeRequired(value: string): RequiredRule {
  const v = (value || '').trim().toLowerCase();
  if (v === 'always') return 'always';
  if (v === 'aircraft') return 'aircraft';
  if (v === 'ammo!=none' || v === 'ammo != none') return 'ammo!=none';
  return '';
}

/** 计算字段的必填规则：TSV 有值用 TSV，否则回退到 v1 的 3 条规则 */
export function inferRequired(row: {
  scope: string;
  key: string;
  required?: string;
  requiredNote?: string;
}): { required: RequiredRule; requiredNote: string } {
  const provided = normalizeRequired(row.required || '');
  if (provided) {
    let note = (row.requiredNote || '').trim();
    if (!note) {
      const rule = STRICT_REQUIRED_RULES.find(
        (r) => r.required === provided && r.key.toLowerCase() === row.key.toLowerCase(),
      );
      if (rule) note = rule.note;
    }
    return { required: provided, requiredNote: note };
  }
  const rule = STRICT_REQUIRED_RULES.find(
    (r) =>
      r.scope.toLowerCase() === (row.scope || '').toLowerCase() &&
      r.key.toLowerCase() === (row.key || '').toLowerCase(),
  );
  if (rule) return { required: rule.required, requiredNote: rule.note };
  return { required: '', requiredNote: '' };
}

// ══════════════════════════════════════════════════════════════════════════
// v2.1 统一要求模型（必填项 + 适用范围 → 非必填 / X类必填 / 依赖性必填 / X类禁填）
// ══════════════════════════════════════════════════════════════════════════

/** 可建造大类（「X类」的取值范围） */
export const BUILDABLE_TYPES: BuildableType[] = ['building', 'infantry', 'vehicle', 'aircraft'];

export const BUILDABLE_LABEL: Record<BuildableType, string> = {
  building: '建筑',
  infantry: '步兵',
  vehicle: '载具',
  aircraft: '飞行器',
};

const WORD_TO_BUILDABLE: Record<string, BuildableType> = {
  建筑单位: 'building',
  建筑: 'building',
  载具单位: 'vehicle',
  载具: 'vehicle',
  步兵: 'infantry',
  机场战机: 'aircraft',
  飞机: 'aircraft',
  飞行器: 'aircraft',
  空军: 'aircraft',
};
const BUILDABLE_WORD_ALTS = '建筑单位|建筑|载具单位|载具|步兵|机场战机|飞行器|飞机|空军';

function sortBuildable(list: string[]): BuildableType[] {
  const out: BuildableType[] = [];
  for (const type of BUILDABLE_TYPES) {
    if (list.indexOf(type) >= 0 && out.indexOf(type) < 0) out.push(type);
  }
  return out;
}

/** 空要求（默认非必填） */
export function emptyRequirement(): Requirement {
  return { kind: 'none', classes: [], evidence: '说明中无必填/禁填约束，按非必填处理' };
}

/** 大类中文标签串，如「建筑/载具」 */
export function requirementClassesLabel(classes: BuildableType[]): string {
  return sortBuildable(classes)
    .map((type) => BUILDABLE_LABEL[type])
    .join('/');
}

/** 要求的可读中文描述（用于提示/日志） */
export function describeRequirement(requirement: Requirement | null | undefined): string {
  if (!requirement) return '非必填';
  const classes = requirement.classes || [];
  switch (requirement.kind) {
    case 'required':
      if (classes.length >= 4) return '可建造单位必填';
      return `${requirementClassesLabel(classes)}必填`;
    case 'dependency': {
      const dep = requirement.dependency;
      if (!dep) return '依赖性必填';
      return `依赖性必填（${dep.field} ${dep.condition === 'not-none' ? '不为 none' : '存在'} 时必填）`;
    }
    case 'forbidden':
      if (classes.length >= 4) return '可建造单位禁填';
      return `${requirementClassesLabel(classes)}禁填`;
    case 'none':
    default:
      return '非必填';
  }
}

/**
 * 规整外部传入的 requirement（patch / 旧数据兼容）：
 * - 非法 kind → null（调用方忽略该 patch）；
 * - required/forbidden 的 classes 只保留 4 个可建造大类；空 classes 视为非法 → null；
 * - dependency 必须有合法字段名。
 */
export function normalizeRequirement(input: unknown): Requirement | null {
  if (input == null || typeof input !== 'object') return null;
  const raw = input as Partial<Requirement> & { kind?: string };
  const kind = String(raw.kind || '');
  if (kind === 'none') return { kind: 'none', classes: [], note: typeof raw.note === 'string' ? raw.note : undefined };
  if (kind === 'required' || kind === 'forbidden') {
    const classes = sortBuildable(Array.isArray(raw.classes) ? (raw.classes as string[]) : []);
    if (classes.length === 0) return null;
    const requirement: Requirement = { kind, classes };
    if (typeof raw.evidence === 'string') requirement.evidence = raw.evidence;
    if (typeof raw.note === 'string') requirement.note = raw.note;
    return requirement;
  }
  if (kind === 'dependency') {
    const dep = raw.dependency;
    const field = dep && typeof dep.field === 'string' ? dep.field.trim() : '';
    if (!field) return null;
    const condition = dep && dep.condition === 'exists' ? 'exists' : 'not-none';
    const requirement: Requirement = {
      kind: 'dependency',
      classes: [],
      dependency: { field, condition, note: dep && typeof dep.note === 'string' ? dep.note : undefined },
    };
    if (typeof raw.evidence === 'string') requirement.evidence = raw.evidence;
    if (typeof raw.note === 'string') requirement.note = raw.note;
    return requirement;
  }
  return null;
}

/** 从说明中解析依赖字段（「X 不为 none 时…」「X 存在时…」） */
function parseDependencyFromDesc(desc: string): RequirementDependency | null {
  const text = desc || '';
  if (!text) return null;
  // 1) 「Ammo 不为 none 时不可缺省」/「X 不是 none 时必填」
  let match = /([A-Za-z][\w.]*)\s*(?:不为|不是|非)\s*(?:none|null|None|NULL|空)\b/.exec(text);
  if (match && /(不可缺省|不能缺省|必须|必填|必需|需要填写)/.test(text)) {
    return { field: match[1], condition: 'not-none', note: `${match[1]} 不为 none 时必填` };
  }
  // 2) 「当 X 存在时必填」
  match = /当\s*([A-Za-z][\w.]*)\s*存在时/.exec(text);
  if (match) return { field: match[1], condition: 'exists', note: `${match[1]} 存在时必填` };
  // 3) 「X 存在时（必须/必填）」
  match = /([A-Za-z][\w.]*)\s*存在时/.exec(text);
  if (match && /(必须|必填|必需|不可缺省)/.test(text)) {
    return { field: match[1], condition: 'exists', note: `${match[1]} 存在时必填` };
  }
  return null;
}

const OPTIONAL_HINTS_RE = /(不建议|不推荐|可选|可以不写|可以不填|无需|不需要|非必填|不是必须)/;
const REQUIRED_HINTS_RE = /(不能缺省|不可缺省|不得缺省|缺省时不能建造|缺省时无法建造|缺省.{0,6}不能建造|必须填写|必须设置|必需|必须指定)/;

/**
 * v2.1 统一要求推断（task 5 分类方法）：
 * 1. 明确必填规则（always / aircraft / ammo!=none，来自 v1 fields.tsv）；
 * 2. 「X 不为 none 时不可缺省」等 → 依赖性必填；
 * 3. 「不能缺省 / 缺省时不能建造」等 → 可建造单位必填（4 大类）；
 * 4. 「飞机/飞行器 必须…」→ 飞行器必填；
 * 5. 原适用范围（exclude/only）+「X 无效/禁用」说明 → X 类禁填；
 * 6. 其余 → 非必填。
 */
export function inferRequirement(row: {
  scope?: string;
  key?: string;
  desc?: string;
  chapter?: string;
  required?: string;
  requiredNote?: string;
  applicability?: Applicability | null;
}): Requirement {
  const desc = row.desc || '';
  const required = normalizeRequired(row.required || '');
  const requiredNote = (row.requiredNote || '').trim();
  const applicability = row.applicability || { onlyTypes: [], excludeTypes: [], requiresJumpjet: false };

  // 1) 明确必填规则（v1 的 3 条）
  if (required === 'always') {
    return {
      kind: 'required',
      classes: [...BUILDABLE_TYPES],
      evidence: requiredNote || '旧必填规则 always：不写时单位无法建造',
      note: requiredNote || '可建造单位必填',
    };
  }
  if (required === 'aircraft') {
    return {
      kind: 'required',
      classes: ['aircraft'],
      evidence: requiredNote || '旧必填规则 aircraft：机场战机不可缺省',
      note: requiredNote || '飞行器必填',
    };
  }
  if (required === 'ammo!=none') {
    return {
      kind: 'dependency',
      classes: [],
      dependency: { field: 'Ammo', condition: 'not-none', note: requiredNote || 'Ammo 不为 none 时必填' },
      evidence: requiredNote || '旧必填规则 ammo!=none：Ammo 不为 none 时不可缺省',
      note: '依赖性必填',
    };
  }

  // 2) 依赖性必填（说明文本）
  const dependency = parseDependencyFromDesc(desc);
  if (dependency) {
    return {
      kind: 'dependency',
      classes: [],
      dependency,
      evidence: `说明命中依赖句式：${dependency.note}`,
      note: '依赖性必填',
    };
  }

  const optional = OPTIONAL_HINTS_RE.test(desc);
  const requiredHint = REQUIRED_HINTS_RE.test(desc);

  // 3) 可建造单位必填
  if (!optional && requiredHint) {
    return {
      kind: 'required',
      classes: [...BUILDABLE_TYPES],
      evidence: '说明命中「不能缺省/缺省时不能建造/必须填写」等句式',
      note: '可建造单位必填',
    };
  }

  // 4) 飞行器必填（仅飞机依赖/必须）
  if (!optional && /(空袭战机|机场战机|飞行器|飞机)[^。；\n]{0,24}(必须|必需|不可缺省|不能缺省|必填)/.test(desc)) {
    return {
      kind: 'required',
      classes: ['aircraft'],
      evidence: '说明命中「飞机/飞行器 必须…」句式',
      note: '飞行器必填',
    };
  }

  // 4.5) JumpJet 限定：仅飞行单位（JumpJet=yes）有效，四类模型无法表达，按非必填并保留提示
  if (applicability.requiresJumpjet) {
    return {
      kind: 'none',
      classes: [],
      evidence: '旧适用范围：仅飞行单位（JumpJet=yes）有效',
      note: '非必填（仅对 JumpJet 单位有效）',
    };
  }

  // 5) X 类禁填：先从旧适用范围列，再从说明句式补充
  const forbidden = new Set<BuildableType>();
  for (const type of applicability.excludeTypes || []) {
    if ((BUILDABLE_TYPES as string[]).indexOf(type) >= 0) forbidden.add(type as BuildableType);
  }
  const only = (applicability.onlyTypes || []).filter((type) => (BUILDABLE_TYPES as string[]).indexOf(type) >= 0);
  if (only.length > 0) {
    for (const type of BUILDABLE_TYPES) if (only.indexOf(type) < 0) forbidden.add(type);
  }
  const invalidRe = new RegExp(`(${BUILDABLE_WORD_ALTS})[^。；\\n]{0,8}(无效|禁用|不可用|不能使用|不起作用|不生效)`, 'g');
  let match = invalidRe.exec(desc);
  while (match) {
    const word = match[1].replace(/(?:单位)$/, '');
    const start = match.index;
    const prev = start > 0 ? desc.slice(Math.max(0, start - 2), start) : '';
    const type = WORD_TO_BUILDABLE[word];
    // 「非X无效」= 仅 X 有效，交给 only/complement 逻辑；「飞行X无效」= JumpJet 限定，四类模型不表达
    if (type && prev.slice(-1) !== '非' && prev.slice(-2) !== '飞行') forbidden.add(type);
    match = invalidRe.exec(desc);
  }
  // 「不能使用在建筑单位上」等句式 → X 类禁填
  const cannotUseRe = /(?:不能使用|不能用于|不可用于|无法使用|不能用在|不能用在)[^。；\\n]{0,4}?(建筑单位|建筑|载具单位|载具|步兵|机场战机|飞行器|飞机|空军)/g;
  match = cannotUseRe.exec(desc);
  while (match) {
    const word = match[1].replace(/(?:单位)$/, '');
    const type = WORD_TO_BUILDABLE[word];
    if (type) forbidden.add(type);
    match = cannotUseRe.exec(desc);
  }
  if (forbidden.size > 0) {
    const classes = sortBuildable(Array.from(forbidden));
    return {
      kind: 'forbidden',
      classes,
      evidence: `说明/旧适用范围命中「${requirementClassesLabel(classes)}无效或禁用」`,
      note: `${requirementClassesLabel(classes)}禁填`,
    };
  }

  return emptyRequirement();
}

/** requirement → 旧 11 列 TSV 兼容字段（导出/兼容 v1 用） */
export function requirementToLegacy(requirement: Requirement | null | undefined, applicability?: Applicability | null): {
  required: '' | 'always' | 'aircraft' | 'ammo!=none';
  requiredNote: string;
  onlyTypes: string[];
  excludeTypes: string[];
  requiresJumpjet: boolean;
} {
  const base = {
    required: '' as '' | 'always' | 'aircraft' | 'ammo!=none',
    requiredNote: '',
    onlyTypes: [...((applicability && applicability.onlyTypes) || [])],
    excludeTypes: [...((applicability && applicability.excludeTypes) || [])],
    requiresJumpjet: Boolean(applicability && applicability.requiresJumpjet),
  };
  if (!requirement) return base;
  const classes = requirement.classes || [];
  if (requirement.kind === 'required') {
    if (classes.length >= 4) base.required = 'always';
    else if (classes.length === 1 && classes[0] === 'aircraft') base.required = 'aircraft';
    base.requiredNote = requirement.note || describeRequirement(requirement);
  } else if (requirement.kind === 'dependency' && requirement.dependency) {
    if (requirement.dependency.field.toLowerCase() === 'ammo' && requirement.dependency.condition === 'not-none') {
      base.required = 'ammo!=none';
    }
    base.requiredNote = requirement.dependency.note || describeRequirement(requirement);
  } else if (requirement.kind === 'forbidden') {
    base.excludeTypes = sortBuildable(classes);
  }
  return base;
}

// ══════════════════════════════════════════════════════════════════════════
// 适用类型限制（v1 SPEC_V4 §1 / extract_kb.py extract_type_limits）
// ══════════════════════════════════════════════════════════════════════════

const TYPE_WORD_MAP: Record<string, string> = {
  建筑单位: 'building',
  建筑: 'building',
  载具单位: 'vehicle',
  载具: 'vehicle',
  步兵: 'infantry',
  机场战机: 'aircraft',
  飞机: 'aircraft',
};
const TYPE_WORD_ALTS = '建筑单位|建筑|载具单位|载具|步兵|机场战机|飞机';
const JUMPJET_TOKENS = ['非飞行载具和飞行步兵无效', '非飞行单位无效'];
const ONLY_NOT_INVALID_RE = new RegExp(`非(${TYPE_WORD_ALTS})无效`);
const ONLY_DEDICATED_RE = new RegExp(`(${TYPE_WORD_ALTS})专用`);
const ONLY_TABLE_RE = /仅适用于\s*(VehicleTypes|BuildingTypes|InfantryTypes|AircraftTypes)/;
const TABLE_ONLY_MAP: Record<string, string> = {
  VehicleTypes: 'vehicle',
  BuildingTypes: 'building',
  InfantryTypes: 'infantry',
  AircraftTypes: 'aircraft',
};
const EXCLUDE_RE = new RegExp(`((?:${TYPE_WORD_ALTS})(?:(?:和|与)(?:${TYPE_WORD_ALTS}))*)无效`, 'g');

function sortTypes(list: string[]): string[] {
  const order = TYPE_ORDER as string[];
  return dedupe(list).sort((a, b) => order.indexOf(a) - order.indexOf(b));
}

/** 从 fields.tsv 的 only_types / exclude_types / requires_jumpjet 三列构造 Applicability */
export function applicabilityFromColumns(
  onlyTypes: string,
  excludeTypes: string,
  requiresJumpjet: boolean,
): Applicability {
  const split = (text: string): string[] =>
    (text || '')
      .split(',')
      .map((t) => t.trim().toLowerCase())
      .filter((t) => (TYPE_ORDER as string[]).indexOf(t) >= 0);
  const only = sortTypes(split(onlyTypes));
  const exclude = sortTypes(split(excludeTypes));
  const applicability: Applicability = {
    onlyTypes: only,
    excludeTypes: exclude,
    requiresJumpjet: requiresJumpjet === true,
  };
  if (only.length > 0) applicability.note = `仅适用于 ${only.map((t) => t).join('/')}`;
  if (exclude.length > 0) {
    applicability.note = `不适用于 ${exclude.join('/')}`;
  }
  return applicability;
}

/**
 * 从说明文本解析适用类型限制（复刻 v1 extract_kb.py 的 A/B/C 规则）。
 * 说明：构建时以 fields.tsv 的三列为准（v1 抽取结果），本函数供测试与人工复核使用。
 */
export function parseApplicabilityFromDesc(desc: string): Applicability {
  const result: Applicability = { onlyTypes: [], excludeTypes: [], requiresJumpjet: false };
  const text = desc || '';
  if (!text) return result;

  for (const token of JUMPJET_TOKENS) {
    if (text.indexOf(token) >= 0) {
      result.requiresJumpjet = true;
      break;
    }
  }
  let only = '';
  let match = ONLY_NOT_INVALID_RE.exec(text);
  if (match) only = TYPE_WORD_MAP[match[1]];
  if (!only) {
    match = ONLY_DEDICATED_RE.exec(text);
    if (match) only = TYPE_WORD_MAP[match[1]];
  }
  if (!only) {
    match = ONLY_TABLE_RE.exec(text);
    if (match) only = TABLE_ONLY_MAP[match[1]];
  }
  if (only) result.onlyTypes = [only];

  const exclude: string[] = [];
  EXCLUDE_RE.lastIndex = 0;
  let em: RegExpExecArray | null = EXCLUDE_RE.exec(text);
  while (em) {
    const group = em[1];
    // group1 从整个匹配的开头开始，故 base 即 em.index
    const base = em.index;
    let offset = 0;
    for (const part of group.split(/(和|与)/)) {
      const position = base + offset;
      offset += part.length;
      if (!part || part === '和' || part === '与') continue;
      if (text.slice(Math.max(0, position - 1), position) === '非') continue;
      if (
        (part === '载具' || part === '步兵') &&
        text.slice(Math.max(0, position - 2), position) === '飞行'
      ) {
        continue;
      }
      const type = TYPE_WORD_MAP[part];
      if (type && exclude.indexOf(type) < 0) exclude.push(type);
    }
    em = EXCLUDE_RE.exec(text);
  }
  result.excludeTypes = sortTypes(exclude);
  if (result.onlyTypes.length > 0) result.note = `仅适用于 ${result.onlyTypes.join('/')}`;
  else if (result.excludeTypes.length > 0) result.note = `不适用于 ${result.excludeTypes.join('/')}`;
  if (result.requiresJumpjet) {
    result.note = result.note ? `${result.note}；仅飞行单位（JumpJet=yes）` : '仅飞行单位（JumpJet=yes）';
  }
  return result;
}

// ══════════════════════════════════════════════════════════════════════════
// 工具
// ══════════════════════════════════════════════════════════════════════════

/** 与运行环境无关的稳定文本比较（码点序，不依赖区域设置） */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 校验 ValueType 结构（供构建自检 / 测试使用） */
export function isValueTypeShape(value: unknown): value is ValueType {
  if (!value || typeof value !== 'object') return false;
  const vt = value as ValueType;
  if (typeof vt.kind !== 'string') return false;
  return KNOWN_TYPE_NAMES.indexOf(vt.kind as ValueTypeKind) >= 0;
}
