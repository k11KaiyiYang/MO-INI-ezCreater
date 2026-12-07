/**
 * SQLite field_overrides ↔ 知识库 FieldOverride 的相互转换。
 *
 * - 读取：FieldOverrideRow → FieldOverride（供 KnowledgeBase.load / setOverrides 合并）；
 * - 写入：FieldOverride（KnowledgeBase.applyPatch / applyDecision 的产物）→ FieldOverrideRepo.upsert 参数。
 *
 * 语义（与 v1 字段说明补丁一致）：数据库列 NULL = 不覆盖；空串 = 显式清空（对应 v1 的 `<空>`）。
 */
import type { Applicability, Confidence, DependencyRef, Requirement, ValueType } from '../types.ts';
import { normalizeRequirement } from '../kb/infer.ts';
import type { FieldOverrideRow } from '../db/repositories.ts';
import type { FieldPatch, FieldOverride } from '../kb/knowledge.ts';
import type { ReviewDecision } from '../kb/review.ts';

/** 逗号分隔字符串 → 去空数组 */
function splitCsv(value: string | null): string[] {
  if (value == null) return [];
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

function applicabilityOfRow(row: FieldOverrideRow): Applicability | undefined {
  if (row.applicability != null) return row.applicability;
  const onlyTypes = splitCsv(row.onlyTypes);
  const excludeTypes = splitCsv(row.excludeTypes);
  const requiresJumpjet = row.requiresJumpjet === true;
  if (onlyTypes.length === 0 && excludeTypes.length === 0 && !requiresJumpjet) return undefined;
  const applicability: Applicability = {};
  if (onlyTypes.length > 0) applicability.onlyTypes = onlyTypes;
  if (excludeTypes.length > 0) applicability.excludeTypes = excludeTypes;
  if (requiresJumpjet) applicability.requiresJumpjet = true;
  return applicability;
}

function confidenceOfRow(row: FieldOverrideRow): Confidence | undefined {
  if (row.confidenceLevel == null) return undefined;
  const score =
    row.confidenceScore != null
      ? row.confidenceScore
      : row.confidenceLevel === 'verified'
        ? 1
        : row.confidenceLevel === 'documented'
          ? 0.85
          : row.confidenceLevel === 'observed'
            ? 0.55
            : row.confidenceLevel === 'inferred'
              ? 0.3
              : 0.1;
  return { level: row.confidenceLevel, score };
}

/** 数据库覆盖行 → 知识库 FieldOverride */
export function rowToFieldOverride(row: FieldOverrideRow): FieldOverride {
  const override: FieldOverride = { scope: row.scope, key: row.key };
  if (row.desc !== null) override.desc = row.desc;
  if (row.example !== null) override.example = row.example;
  if (row.chapter !== null) override.chapter = row.chapter;
  if (row.defaultValue !== null) override.defaultValue = row.defaultValue;
  const applicability = applicabilityOfRow(row);
  if (applicability !== undefined) override.applicability = applicability;
  if (row.valueType !== null) override.valueType = row.valueType as ValueType;
  if (row.required !== null) override.required = row.required as '' | 'always' | 'aircraft' | 'ammo!=none';
  if (row.requirement !== null) override.requirement = row.requirement as Requirement;
  if (row.requiredNote !== null) override.requiredNote = row.requiredNote;
  if (row.dependencies !== null) override.dependencies = row.dependencies as DependencyRef[];
  const confidence = confidenceOfRow(row);
  if (confidence !== undefined) override.confidence = confidence;
  if (row.reviewState !== null) {
    override.reviewState = row.reviewState as 'unreviewed' | 'approved' | 'edited' | 'deferred';
  }
  if (row.reviewer !== null) override.reviewer = row.reviewer;
  if (row.reviewedAt !== null) override.reviewedAt = row.reviewedAt;
  if (row.note !== null) override.reviewNote = row.note;
  if (row.updatedAt) override.updatedAt = row.updatedAt;
  return override;
}

/** 数据库全部覆盖行 → KnowledgeBase.load 需要的 FieldOverride[] */
export function rowsToFieldOverrides(rows: FieldOverrideRow[]): FieldOverride[] {
  return rows.map(rowToFieldOverride);
}

/** FieldOverride → FieldOverrideRepo.upsert 参数（只包含已定义字段） */
export function fieldOverrideToInput(override: FieldOverride): Record<string, unknown> {
  const input: Record<string, unknown> = { scope: override.scope, key: override.key };
  if (override.desc !== undefined) input.desc = override.desc;
  if (override.example !== undefined) input.example = override.example;
  if (override.chapter !== undefined) input.chapter = override.chapter;
  if (override.defaultValue !== undefined) input.defaultValue = override.defaultValue;
  if (override.valueType !== undefined) input.valueType = override.valueType;
  if (override.required !== undefined) input.required = override.required;
  if (override.requiredNote !== undefined) input.requiredNote = override.requiredNote;
  if (override.requirement !== undefined) input.requirement = override.requirement;
  if (override.dependencies !== undefined) input.dependencies = override.dependencies;
  if (override.confidence !== undefined) {
    input.confidenceLevel = override.confidence.level;
    input.confidenceScore = override.confidence.score;
  }
  if (override.applicability !== undefined) {
    const applicability = override.applicability;
    input.applicability = applicability;
    input.onlyTypes = (applicability.onlyTypes ?? []).join(',');
    input.excludeTypes = (applicability.excludeTypes ?? []).join(',');
    input.requiresJumpjet = applicability.requiresJumpjet === true;
  }
  if (override.reviewState !== undefined) input.reviewState = override.reviewState;
  if (override.reviewer !== undefined) input.reviewer = override.reviewer;
  if (override.reviewedAt !== undefined) input.reviewedAt = override.reviewedAt;
  if (override.reviewNote !== undefined) input.note = override.reviewNote;
  if (override.updatedAt !== undefined) input.updatedAt = override.updatedAt;
  return input;
}

/** 持久化一个 FieldOverride 到 SQLite */
export function persistFieldOverride(
  repo: { upsert(input: unknown): FieldOverrideRow },
  override: FieldOverride
): FieldOverrideRow {
  return repo.upsert(fieldOverrideToInput(override));
}

/** POST /api/kb/field 的 patch 白名单过滤（拒绝未知列） */
const PATCH_KEYS = new Set([
  'desc',
  'example',
  'defaultValue',
  'chapter',
  'valueType',
  'applicability',
  'required',
  'requiredNote',
  'requirement',
  'dependencies',
  'confidence',
]);

export function sanitizeFieldPatch(raw: unknown): FieldPatch {
  const patch: Record<string, unknown> = {};
  if (raw != null && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (PATCH_KEYS.has(key)) patch[key] = value;
    }
  }
  // v2.1：requirement 统一要求需要结构校验（非法值忽略，避免写坏覆盖）
  if ('requirement' in patch) {
    const normalized = normalizeRequirement(patch.requirement);
    if (normalized) patch.requirement = normalized;
    else delete patch.requirement;
  }
  return patch as FieldPatch;
}

export function sanitizeDecision(raw: unknown): ReviewDecision {
  if (raw === 'approve' || raw === 'edit' || raw === 'defer') return raw;
  throw new Error(`无效的审核决策：${String(raw)}（应为 approve/edit/defer）`);
}
