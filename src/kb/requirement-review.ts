/**
 * v2.1 统一要求分类的「人工审阅修正表」（Lead 逐条审阅 2026-11-26）
 *
 * 说明：
 * - 自动推断（src/kb/infer.ts → inferRequirement）覆盖绝大多数说明；
 * - 本表记录自动推断之后**由人（Lead）逐条核对教程说明并修正**的字段，
 *   在 tools/build-kb.mjs 构建时应用，最终写入 data/kb/kb.json；
 * - 键为 `${scope}/${key}`（均小写）；值可覆盖 kind/classes/dependency/note/evidence；
 * - 其余自动分类结果也经过人工抽查（见 data/kb/requirement-report.md），
 *   用户仍可在「字段词典」页面继续修改（写入 SQLite 覆盖，不改本文件）。
 */
import type { BuildableType, Requirement, RequirementKind } from '../types.ts';

export interface RequirementReviewEntry {
  kind: RequirementKind;
  classes?: BuildableType[];
  dependency?: { field: string; condition: 'not-none' | 'exists'; note?: string };
  note?: string;
  evidence: string;
}

/** 人工修正表：只列与自动推断不同或需要补充语义的字段 */
export const REVIEWED_REQUIREMENTS: Record<string, RequirementReviewEntry> = {
  // ── 可建造单位必填 ────────────────────────────────────────────────
  'unit/owner': {
    kind: 'required',
    classes: ['building', 'infantry', 'vehicle', 'aircraft'],
    note: '可建造单位必填（不写时单位无法建造）',
    evidence: '人工审阅：原文「不写时单位无法建造」→ 可建造单位必填',
  },
  // ── 飞行器必填 ────────────────────────────────────────────────────
  'unit/ammo': {
    kind: 'required',
    classes: ['aircraft'],
    note: '飞行器必填（机场战机不可缺省或为 none）',
    evidence: '人工审阅：原文「机场战机类单位不可缺省或为 none」→ 飞行器必填',
  },
  // ── 依赖性必填 ────────────────────────────────────────────────────
  'unit/reload': {
    kind: 'dependency',
    dependency: { field: 'Ammo', condition: 'not-none', note: 'Ammo 不为 none 时必填（机场战机无效）' },
    note: '依赖性必填；机场战机无效',
    evidence: '人工审阅：按「不为 none 时不可缺省」归依赖性必填；「机场战机无效」保留为附注',
  },
  // ── X 类禁填 ──────────────────────────────────────────────────────
  'unit/defaulttoguardarea': {
    kind: 'forbidden',
    classes: ['building'],
    note: '建筑禁填',
    evidence: '人工审阅：原文「不能使用在建筑单位上」→ 建筑禁填（自动规则未覆盖此句式）',
  },
  'unit/speed': {
    kind: 'forbidden',
    classes: ['building'],
    note: '建筑禁填（「飞行载具和飞行步兵无效」属 JumpJet 限定，四类模型不单列）',
    evidence: '人工审阅：旧适用范围 exclude=building；补注 JumpJet 限定说明',
  },
  // ── 仅建议、不构成必填 ────────────────────────────────────────────
  'unit/rot': {
    kind: 'none',
    classes: [],
    note: '非必填（原文「非常不建议在非建筑单位上缺省」属建议，不是硬性要求）',
    evidence: '人工审阅：不建议缺省 ≠ 不能缺省',
  },
  'unit/crashable': {
    kind: 'none',
    classes: [],
    note: '非必填（原文「这三类单位不建议缺省」属建议）',
    evidence: '人工审阅：不建议缺省 ≠ 不能缺省',
  },
  'unit/jumpjetturn': {
    kind: 'none',
    classes: [],
    note: '非必填（原文明确「可缺省」；飞行载具/飞行步兵需填 yes 属取值要求，不是字段必填）',
    evidence: '人工审阅：可缺省',
  },
  // ── JumpJet 参数：仅飞行单位有效，四类模型不单列 ────────────────────
  'unit/jumpjetaccel': {
    kind: 'none',
    classes: [],
    note: '非必填（仅飞行单位 JumpJet=yes 有效，原文「可缺省」）',
    evidence: '人工审阅：飞行单位参数，可缺省',
  },
  'unit/jumpjetclimb': {
    kind: 'none',
    classes: [],
    note: '非必填（仅飞行单位 JumpJet=yes 有效，原文「可缺省」）',
    evidence: '人工审阅：飞行单位参数，可缺省',
  },
  'unit/jumpjetheight': {
    kind: 'none',
    classes: [],
    note: '非必填（仅飞行单位 JumpJet=yes 有效，原文「可缺省」）',
    evidence: '人工审阅：飞行单位参数，可缺省',
  },
  'unit/jumpjetnowobbles': {
    kind: 'none',
    classes: [],
    note: '非必填（仅飞行单位 JumpJet=yes 有效，原文「可缺省」）',
    evidence: '人工审阅：飞行单位参数，可缺省',
  },
  'unit/jumpjetspeed': {
    kind: 'none',
    classes: [],
    note: '非必填（仅飞行单位 JumpJet=yes 有效，原文「可缺省」）',
    evidence: '人工审阅：飞行单位参数，可缺省',
  },
  'unit/jumpjetturnrate': {
    kind: 'none',
    classes: [],
    note: '非必填（仅飞行单位 JumpJet=yes 有效，原文「可缺省」）',
    evidence: '人工审阅：飞行单位参数，可缺省',
  },
  'unit/jumpjetwobbles': {
    kind: 'none',
    classes: [],
    note: '非必填（仅飞行单位 JumpJet=yes 有效；「不能为 0」是取值约束）',
    evidence: '人工审阅：飞行单位参数，取值约束不等于字段必填',
  },
};

/** 应用人工修正（返回新 Requirement，不修改入参） */
export function applyRequirementReview(scope: string, key: string, auto: Requirement): Requirement {
  const entry = REVIEWED_REQUIREMENTS[`${scope}/${key}`.toLowerCase()];
  if (!entry) return auto;
  const requirement: Requirement = {
    kind: entry.kind,
    classes: entry.classes ? [...entry.classes] : [],
    evidence: entry.evidence,
  };
  if (entry.dependency) {
    requirement.dependency = { field: entry.dependency.field, condition: entry.dependency.condition };
    if (entry.dependency.note) requirement.dependency.note = entry.dependency.note;
  }
  if (entry.note) requirement.note = entry.note;
  return requirement;
}

/** 是否被人工审阅过（报告统计用） */
export function isRequirementReviewed(scope: string, key: string): boolean {
  return Boolean(REVIEWED_REQUIREMENTS[`${scope}/${key}`.toLowerCase()]);
}
