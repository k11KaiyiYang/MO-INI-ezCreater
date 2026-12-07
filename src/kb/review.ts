/**
 * review.ts —— 人工审核的纯逻辑：覆盖合并 / 决策（approve/edit/defer）/ 队列筛选
 *
 * 数据流（KB-SCHEMA.md §7）：
 *   内置基线 kb.json（只读）
 *     + SQLite field_overrides（FieldOverride[] 纯数据，结构见 knowledge.ts 顶部注释）
 *     = 合并后的 KbField（review.state / confidence 体现用户覆盖与审核结果）
 *   每次决策由 server-db 写 review_audit（before/after 由调用方用 KbField 序列化）。
 *
 * 本文件不接触磁盘 / SQLite / HTTP，只做纯函数；持久化由 src/db 的 repo 负责。
 *
 * 导出：
 * - 类型：`ReviewDecision` / `FieldPatch` / `ReviewDecisionInput` / `ReviewDecisionResult` /
 *   `ReviewQueueFilter`。
 * - `emptyBaseField(scope, key)`：为「覆盖新增字段」构造空基线。
 * - `mergeOverride(base, override)`：基线 + 覆盖 → KbField（合并置信度/审核状态）。
 * - `applyPatchToOverride(current, patch, opts)`：把 API 补丁累加进覆盖（不丢已有列）。
 * - `applyDecision(base, currentOverride, input)`：内置 approve/edit/defer 规则。
 * - `confidenceForDecision(decision, baseConfidence)`：决策后的置信度。
 * - `isPendingField(field)` / `matchesReviewFilter(field, filter)` / `sortReviewQueue(fields)`。
 * - `cloneField(field)`：深拷贝（防止调用方误改基线）。
 * - `FALLBACK_OVERRIDE_AT` / `defaultReviewer`：默认值（测试可覆盖）。
 *
 * 本文件只包含可被 Node 类型擦除的语法。
 */

import type {
  Applicability,
  Confidence,
  DependencyRef,
  KbField,
  Requirement,
  ReviewStatus,
  ValueType,
} from '../types.ts';
import { CONFIDENCE_SCORES } from './infer.ts';
import type { FieldOverride } from './knowledge.ts';

/** 审核决策（docs/API.md §5） */
export type ReviewDecision = 'approve' | 'edit' | 'defer';

/**
 * 审核可编辑的字段列（API POST /api/kb/field 的 patch）。
 * 属性缺省（undefined）表示不修改；字符串传空串表示显式清空该列。
 */
export interface FieldPatch {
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
  /** v2.1 统一要求（非必填 / X类必填 / 依赖性必填 / X类禁填） */
  requirement?: Requirement;
}

export interface ReviewDecisionInput {
  scope: string;
  key: string;
  decision: ReviewDecision;
  patch?: FieldPatch;
  note?: string;
  reviewer?: string;
}

export interface ReviewDecisionResult {
  override: FieldOverride;
  base: KbField;
}

/** 审核队列筛选（docs/API.md：pending|low-confidence|missing-desc|missing-default|unknown-type） */
export type ReviewQueueFilter =
  | 'pending'
  | 'low-confidence'
  | 'missing-desc'
  | 'missing-default'
  | 'unknown-type'
  | 'all';

/** 审核状态（可额外作为 reviewQueue 的筛选值，如按 approved 查看已审核列表） */
export type ReviewStateFilter = 'unreviewed' | 'approved' | 'edited' | 'deferred';

/** reviewQueue 接受的筛选值：队列筛选或审核状态 */
export type ReviewQueueFilterInput = ReviewQueueFilter | ReviewStateFilter;

export const REVIEW_QUEUE_FILTERS: ReviewQueueFilter[] = [
  'pending',
  'low-confidence',
  'missing-desc',
  'missing-default',
  'unknown-type',
  'all',
];

/** 低可信阈值（KB-SCHEMA §7：confidence < 0.6 进 pending 队列） */
export const LOW_CONFIDENCE = 0.6;

/** 默认审核人（server-db 未传 reviewer 时使用） */
export const DEFAULT_REVIEWER = 'user';

/** 是否为「已被用户覆盖过内容列」（决定合并后 review.state 的默认值） */
export function hasContentOverride(override: FieldOverride | null | undefined): boolean {
  if (!override) return false;
  return (
    override.desc !== undefined ||
    override.example !== undefined ||
    override.defaultValue !== undefined ||
    override.chapter !== undefined ||
    override.valueType !== undefined ||
    override.applicability !== undefined ||
    override.required !== undefined ||
    override.requiredNote !== undefined ||
    override.dependencies !== undefined ||
    override.confidence !== undefined
  );
}

/** 深拷贝一个 KbField（基线对象不允许被调用方改动） */
export function cloneField(field: KbField): KbField {
  return JSON.parse(JSON.stringify(field)) as KbField;
}

/** 为「覆盖新增字段」构造空基线（没有内置词条时使用） */
export function emptyBaseField(scope: string, key: string): KbField {
  return {
    scope,
    key,
    desc: '',
    example: '',
    chapter: '',
    defaultValue: '',
    valueType: { kind: 'unknown', evidence: 'base:none' },
    confidence: { level: 'unknown', score: 0.1 },
    source: { kind: 'manual', detail: '用户覆盖新增字段（无内置词条）' },
    applicability: { onlyTypes: [], excludeTypes: [], requiresJumpjet: false },
    required: '',
    requiredNote: '',
    dependencies: [],
    requirement: { kind: 'none', classes: [], evidence: '用户覆盖新增字段' },
    review: { state: 'unreviewed' },
    stats: { occurrences: 0, sampleValues: [], sectionTypes: [] },
  };
}

/** 合并审核状态：覆盖显式状态 > 内容覆盖→edited > 基线状态 */
export function mergeReview(base: ReviewStatus, override: FieldOverride | null | undefined): ReviewStatus {
  if (!override) return { ...base };
  const state = override.reviewState || (hasContentOverride(override) ? 'edited' : base.state);
  const review: ReviewStatus = { state };
  const reviewer = override.reviewer !== undefined ? override.reviewer : base.reviewer;
  const reviewedAt = override.reviewedAt !== undefined ? override.reviewedAt : base.reviewedAt;
  const note = override.reviewNote !== undefined ? override.reviewNote : base.note;
  if (reviewer !== undefined && reviewer !== '') review.reviewer = reviewer;
  if (reviewedAt !== undefined && reviewedAt !== '') review.reviewedAt = reviewedAt;
  if (note !== undefined && note !== '') review.note = note;
  return review;
}

/**
 * 合并置信度：覆盖置信度 > approve/edit→verified(1.0) > 基线。
 * 语义：人工审核通过（approved）与人工内容编辑（edited，含 /api/kb/field 普通保存）
 * 都视为用户已核实，可信度提升为 verified；defer 不提升。
 */
export function mergeConfidence(
  base: Confidence,
  override: FieldOverride | null | undefined,
): Confidence {
  if (override && override.confidence !== undefined) return { ...override.confidence };
  if (override) {
    // 显式 approved/edited，或有内容覆盖（合并后 review.state 会变 edited）→ verified
    const state = override.reviewState || (hasContentOverride(override) ? 'edited' : undefined);
    if (state === 'approved' || state === 'edited') {
      return { level: 'verified', score: CONFIDENCE_SCORES.verified };
    }
  }
  return { ...base };
}

/**
 * 基线 + 用户覆盖 → 合并字段（深拷贝，不改动基线）。
 * 覆盖列语义：undefined=不覆盖；空串=显式清空；其余=取覆盖值。
 */
export function mergeOverride(base: KbField, override: FieldOverride | null | undefined): KbField {
  const merged = cloneField(base);
  if (!override) return merged;
  if (override.desc !== undefined) merged.desc = override.desc;
  if (override.example !== undefined) merged.example = override.example;
  if (override.defaultValue !== undefined) merged.defaultValue = override.defaultValue;
  if (override.chapter !== undefined) merged.chapter = override.chapter;
  if (override.valueType !== undefined) merged.valueType = JSON.parse(JSON.stringify(override.valueType)) as ValueType;
  if (override.applicability !== undefined) {
    merged.applicability = JSON.parse(JSON.stringify(override.applicability)) as Applicability;
  }
  if (override.required !== undefined) merged.required = override.required;
  if (override.requiredNote !== undefined) merged.requiredNote = override.requiredNote;
  if (override.dependencies !== undefined) {
    merged.dependencies = JSON.parse(JSON.stringify(override.dependencies)) as DependencyRef[];
  }
  if (override.requirement !== undefined) {
    merged.requirement = JSON.parse(JSON.stringify(override.requirement)) as Requirement;
  }
  merged.confidence = mergeConfidence(base.confidence, override);
  merged.review = mergeReview(base.review, override);
  return merged;
}

/**
 * 把补丁累加进现有覆盖（保留未被 patch 的列）：
 * - patch 属性 undefined = 不改；
 * - 字符串空串 = 显式清空；
 * 返回新的覆盖对象（不修改入参）。
 */
export function applyPatchToOverride(
  current: FieldOverride | undefined,
  patch: FieldPatch | undefined,
  opts: { scope?: string; key?: string } = {},
): FieldOverride {
  const next: FieldOverride = current ? { ...current } : {
    scope: opts.scope || '',
    key: opts.key || '',
  };
  if (!patch) return next;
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
  return next;
}

/** 决策后的置信度：approve→verified(1.0)；edit/defer 保持当前（或补丁指定） */
export function confidenceForDecision(
  decision: ReviewDecision,
  baseConfidence: Confidence,
  patch?: FieldPatch,
): Confidence {
  if (patch && patch.confidence !== undefined) return { ...patch.confidence };
  if (decision === 'approve' || decision === 'edit') {
    return { level: 'verified', score: CONFIDENCE_SCORES.verified };
  }
  return { ...baseConfidence };
}

/**
 * 应用一次审核决策（纯函数）：
 * - approve：review.state=approved，confidence=verified(1.0)（可同时带 patch 补说明/默认值）；
 * - edit：review.state=edited，patch 生效，confidence=verified(1.0)（人工编辑视为已核实；可用 patch.confidence 覆盖）；
 * - defer：review.state=deferred（不进入自动队列头，不提升置信度）。
 */
export function applyDecision(
  base: KbField,
  currentOverride: FieldOverride | undefined,
  input: ReviewDecisionInput,
): ReviewDecisionResult {
  const reviewer = input.reviewer && input.reviewer.trim() ? input.reviewer.trim() : DEFAULT_REVIEWER;
  const reviewedAt = new Date().toISOString();
  let override = applyPatchToOverride(currentOverride, input.patch, { scope: base.scope, key: base.key });
  override.scope = base.scope;
  override.key = base.key;
  override.reviewState =
    input.decision === 'approve' ? 'approved' : input.decision === 'defer' ? 'deferred' : 'edited';
  override.reviewer = reviewer;
  override.reviewedAt = reviewedAt;
  override.reviewNote = (input.note || '').trim();
  override.confidence = confidenceForDecision(
    input.decision,
    currentOverride && currentOverride.confidence ? currentOverride.confidence : base.confidence,
    input.patch,
  );
  override.updatedAt = reviewedAt;
  return { override, base };
}

/** 是否进入待审队列（KB-SCHEMA §7：未审核且（低可信或说明为空）） */
export function isPendingField(field: KbField): boolean {
  if (field.review.state !== 'unreviewed') return false;
  return field.confidence.score < LOW_CONFIDENCE || !field.desc.trim();
}

/** 判断字段是否命中审核队列筛选（也支持直接按审核状态筛选） */
export function matchesReviewFilter(field: KbField, filter: ReviewQueueFilterInput): boolean {
  switch (filter) {
    case 'pending':
      return isPendingField(field);
    case 'low-confidence':
      return field.confidence.score < LOW_CONFIDENCE;
    case 'missing-desc':
      return !field.desc.trim();
    case 'missing-default':
      return !field.defaultValue.trim();
    case 'unknown-type':
      return field.valueType.kind === 'unknown';
    case 'unreviewed':
    case 'approved':
    case 'edited':
    case 'deferred':
      return field.review.state === filter;
    case 'all':
    default:
      return true;
  }
}

/** 审核队列排序：出现次数降序 → 置信度升序 → scope/key（确定性） */
export function sortReviewQueue(fields: KbField[]): KbField[] {
  return fields.slice().sort((a, b) => {
    if (b.stats.occurrences !== a.stats.occurrences) return b.stats.occurrences - a.stats.occurrences;
    if (a.confidence.score !== b.confidence.score) return a.confidence.score - b.confidence.score;
    const scopeCompare = a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : 0;
    if (scopeCompare !== 0) return scopeCompare;
    const ka = a.key.toLowerCase();
    const kb = b.key.toLowerCase();
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}
