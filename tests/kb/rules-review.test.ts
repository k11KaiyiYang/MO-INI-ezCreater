/**
 * tests/kb/rules-review.test.ts —— 依赖规则表 + 审核决策纯逻辑测试
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEPENDENCY_RULES,
  REGISTRY,
  REGISTRY_SOURCES,
  matchDependencyRules,
  matchFieldPattern,
  isExactFieldPattern,
  candidateRegistries,
  primaryTargetRegistry,
  capturedFieldTarget,
  isExternalTargetRegistry,
  targetRegistryInfo,
  ruleCountsByTarget,
} from '../../src/kb/dependency-rules.ts';
import {
  applyDecision,
  applyPatchToOverride,
  cloneField,
  emptyBaseField,
  mergeOverride,
  mergeConfidence,
  isPendingField,
  matchesReviewFilter,
  sortReviewQueue,
} from '../../src/kb/review.ts';
import type { FieldOverride } from '../../src/kb/knowledge.ts';

// ── 规则表 ────────────────────────────────────────────────────────────────

test('DEPENDENCY_RULES：非空、目标注册表都有来源定义、kind 合法', () => {
  assert.ok(DEPENDENCY_RULES.length > 0);
  const kinds = ['section', 'registry', 'field', 'csf', 'sound'];
  for (const rule of DEPENDENCY_RULES) {
    assert.ok(kinds.includes(rule.kind), `kind 非法：${rule.kind}`);
    assert.ok(rule.fromField.length > 0);
    assert.ok(rule.targetRegistry.length > 0);
    assert.ok(REGISTRY_SOURCES[rule.targetRegistry], `目标注册表未登记来源：${rule.targetRegistry}`);
  }
  // 规则数分布与规则表一致
  const counts = ruleCountsByTarget();
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  assert.equal(total, DEPENDENCY_RULES.length);
});

test('matchFieldPattern：精确 / 前缀星号 / 后缀星号 / # 数字占位', () => {
  assert.equal(matchFieldPattern('Weapon', 'Weapon'), true);
  assert.equal(matchFieldPattern('Weapon', 'Weapon1'), false);
  assert.equal(matchFieldPattern('*Warhead', 'SW.Warhead'), true);
  assert.equal(matchFieldPattern('*Warhead', 'Warhead'), true);
  assert.equal(matchFieldPattern('Image', 'AlphaImage'), false);
  assert.equal(matchFieldPattern('*Image', 'AlphaImage'), true);
  assert.equal(matchFieldPattern('Weapon#', 'Weapon1'), true);
  assert.equal(matchFieldPattern('Weapon#', 'Weapon12'), true);
  assert.equal(matchFieldPattern('Weapon#', 'WeaponCount'), false);
  assert.equal(matchFieldPattern('Weapon#', 'Weapon1FLH'), false);
  assert.equal(matchFieldPattern('Weapon#', 'weapon3'), true, '不区分大小写');
  assert.equal(matchFieldPattern('Prerequisite.List*', 'Prerequisite.List1'), true);
  assert.equal(matchFieldPattern('Prerequisite.List*', 'Prerequisite.StolenTechs'), false);
  assert.equal(isExactFieldPattern('Prerequisite'), true);
  assert.equal(isExactFieldPattern('Weapon#'), false);
});

test('matchDependencyRules：精确名、通配、scope 收窄', () => {
  const weapon = matchDependencyRules('Weapon1', 'unit');
  assert.ok(weapon.some((rule) => rule.targetRegistry === REGISTRY.weapon));
  // Prerequisite 只在 unit scope 生效
  assert.ok(matchDependencyRules('Prerequisite', 'unit').length >= 1);
  assert.equal(matchDependencyRules('Prerequisite', 'art').length, 0);
  // 避免误报：这些字段不应命中任何规则
  for (const key of ['WeaponCount', 'Weapon1FLH', 'ProjectileRange', 'AffectsOwner', 'MakeInfantryOwner', 'Name']) {
    assert.deepEqual(matchDependencyRules(key, 'unit'), [], `${key} 不应命中规则`);
  }
  // 有意不纳管的字段
  assert.deepEqual(matchDependencyRules('Versus.light', 'warhead'), []);
  assert.deepEqual(matchDependencyRules('Locomotor', 'unit'), []);
});

test('matchDependencyRules：MO 单位段 4 个武器字段 → WeaponTypes（仅 unit scope）', () => {
  for (const key of ['Primary', 'Secondary', 'ElitePrimary', 'EliteSecondary']) {
    const rules = matchDependencyRules(key, 'unit');
    assert.ok(
      rules.some((rule) => rule.kind === 'section' && rule.targetRegistry === REGISTRY.weapon),
      `${key} 应命中 WeaponTypes 规则`,
    );
    // art/Primary 是 artmo 段里的坐标/数值字段（非武器引用），不应套用 unit 规则
    assert.equal(matchDependencyRules(key, 'art').length, 0, `${key} 不应在 art scope 命中`);
    // 精确规则不应被其它武器规则重复命中
    assert.equal(rules.filter((rule) => rule.targetRegistry === REGISTRY.weapon).length, 1, `${key} 规则重复`);
  }
});

test('matchDependencyRules：warhead.Particle→ParticleSystems（精确 scope 先于 *Particle 通配）', () => {
  const warheadRules = matchDependencyRules('Particle', 'warhead');
  assert.ok(warheadRules.length >= 1);
  // 候选顺序：精确规则先声明 → ParticleSystems 为主候选，*Particle 的 Particles 为次候选
  assert.deepEqual(candidateRegistries(warheadRules), ['ParticleSystems', 'Particles']);
  assert.equal(warheadRules[0].fromField, 'Particle');
  assert.equal(warheadRules[0].scope, 'warhead');
  assert.equal(warheadRules[0].kind, 'section');
  // 其它 scope 的 *Particle 仍只指向 Particles（不受 warhead 精确规则影响）
  const unitRules = matchDependencyRules('Particle', 'unit');
  assert.deepEqual(candidateRegistries(unitRules), ['Particles']);
  for (const key of ['SpawnsParticle', 'NextParticle', 'SpawnsParticleSystem']) {
    const rules = matchDependencyRules(key, 'unit');
    assert.ok(rules.length > 0, `${key} 应命中粒子规则`);
    assert.ok(rules.every((rule) => rule.scope !== 'warhead'), `${key} 不应套用 warhead 规则`);
  }
});

test('matchDependencyRules：多候选注册表按声明顺序（Spawns 首选 AircraftTypes）', () => {
  const rules = matchDependencyRules('Spawns', 'unit');
  assert.deepEqual(candidateRegistries(rules), ['AircraftTypes', 'VehicleTypes']);
  assert.equal(primaryTargetRegistry(rules), 'AircraftTypes');
  assert.equal(rules[0].targetRegistry, 'AircraftTypes');
});

test('*Warhead / *Image / *Sound / UIName 等后缀规则覆盖常见字段', () => {
  assert.ok(matchDependencyRules('SW.Warhead', 'weapon').length > 0);
  assert.ok(matchDependencyRules('IvanBomb.Warhead', 'weapon').length > 0);
  assert.ok(matchDependencyRules('AlphaImage', 'unit').length > 0);
  assert.ok(matchDependencyRules('WaterImage', 'vehicle').length > 0, '*Image 规则不限定 scope');
  assert.ok(matchDependencyRules('DieSound', 'unit').length > 0);
  assert.ok(matchDependencyRules('VoiceSelect', 'unit').length > 0);
  assert.ok(matchDependencyRules('EnemyUIName', 'unit').length > 0);
});

test('外部目标注册表标记：csf / soundmo / PCX', () => {
  for (const id of [REGISTRY.csf, REGISTRY.sound, REGISTRY.pcx]) {
    assert.equal(isExternalTargetRegistry(id), true, `${id} 应为外部资源`);
  }
  for (const id of [REGISTRY.building, REGISTRY.weapon, REGISTRY.artmo, REGISTRY.particles]) {
    assert.equal(isExternalTargetRegistry(id), false, `${id} 应为可校验注册表`);
  }
  assert.equal(targetRegistryInfo(REGISTRY.weapon).file, 'rulesmo');
  assert.equal(targetRegistryInfo(REGISTRY.artmo).file, 'artmo');
});

test('capturedFieldTarget：kind=field 时从字段名捕获目标', () => {
  const rule = { fromField: 'Versus.*', kind: 'field' as const, targetRegistry: 'ArmorTypes', evidence: 'x' };
  assert.equal(capturedFieldTarget(rule, 'Versus.light'), 'light');
  assert.equal(capturedFieldTarget(rule, 'Versus.harv'), 'harv');
});

// ── 覆盖合并 ──────────────────────────────────────────────────────────────

function demoField() {
  const field = emptyBaseField('unit', 'Strength');
  field.desc = '最大生命值';
  field.defaultValue = '100';
  field.valueType = { kind: 'int', evidence: 'observed:all-int' };
  field.confidence = { level: 'documented', score: 0.9 };
  return field;
}

test('mergeOverride：undefined 不覆盖、空串显式清空', () => {
  const base = demoField();
  const merged = mergeOverride(base, { scope: 'unit', key: 'Strength', desc: '新的说明', defaultValue: '' });
  assert.equal(merged.desc, '新的说明');
  assert.equal(merged.defaultValue, '');
  assert.equal(merged.valueType.kind, 'int');
  // 基线不被修改
  assert.equal(base.desc, '最大生命值');
});

test('mergeOverride：内容覆盖 → review.state=edited 且可信度提升 verified；approve 覆盖 → verified(1.0)', () => {
  const base = demoField();
  const edited = mergeOverride(base, { scope: 'unit', key: 'Strength', desc: '改过' });
  assert.equal(edited.review.state, 'edited');
  assert.deepEqual(edited.confidence, { level: 'verified', score: 1 });
  assert.equal(base.confidence.level, 'documented');

  const approved = mergeOverride(base, {
    scope: 'unit',
    key: 'Strength',
    reviewState: 'approved',
    reviewer: 'tester',
    reviewedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(approved.review.state, 'approved');
  assert.equal(approved.review.reviewer, 'tester');
  assert.deepEqual(approved.confidence, { level: 'verified', score: 1 });
});

test('mergeConfidence：覆盖置信度优先，其余沿用基线', () => {
  const base = demoField();
  assert.deepEqual(mergeConfidence(base.confidence, { scope: 'unit', key: 's', confidence: { level: 'observed', score: 0.6 } }), {
    level: 'observed',
    score: 0.6,
  });
  assert.deepEqual(mergeConfidence(base.confidence, undefined), base.confidence);
});

test('applyPatchToOverride：累加补丁，未提供的列保持不变', () => {
  const first = applyPatchToOverride(undefined, { desc: 'A' }, { scope: 'unit', key: 'K' });
  assert.deepEqual(first, { scope: 'unit', key: 'K', desc: 'A' });
  const second = applyPatchToOverride(first, { defaultValue: '5' }, { scope: 'unit', key: 'K' });
  assert.equal(second.desc, 'A');
  assert.equal(second.defaultValue, '5');
  const cleared = applyPatchToOverride(second, { desc: '' });
  assert.equal(cleared.desc, '');
});

// ── 审核决策 ──────────────────────────────────────────────────────────────

test('applyDecision：approve → approved + verified(1.0) + 审核人/时间', () => {
  const base = demoField();
  const { override } = applyDecision(base, undefined, {
    scope: 'unit',
    key: 'Strength',
    decision: 'approve',
    note: '确认',
    reviewer: 'yb',
  });
  assert.equal(override.reviewState, 'approved');
  assert.equal(override.reviewer, 'yb');
  assert.deepEqual(override.confidence, { level: 'verified', score: 1 });
  assert.equal(override.reviewNote, '确认');
  assert.ok(override.reviewedAt && !Number.isNaN(Date.parse(override.reviewedAt)));
  const merged = mergeOverride(base, override);
  assert.equal(merged.review.state, 'approved');
  assert.equal(merged.confidence.score, 1);
});

test('applyDecision：edit → edited + verified；defer → deferred 不提升置信度', () => {
  const base = demoField();
  const edit = applyDecision(base, undefined, {
    scope: 'unit',
    key: 'Strength',
    decision: 'edit',
    patch: { desc: '人工修正', defaultValue: '0' },
    reviewer: 'yb',
  }).override;
  assert.equal(edit.reviewState, 'edited');
  assert.equal(edit.desc, '人工修正');
  assert.equal(edit.defaultValue, '0');
  assert.deepEqual(edit.confidence, { level: 'verified', score: 1 });

  const defer = applyDecision(base, undefined, { scope: 'unit', key: 'Strength', decision: 'defer' }).override;
  assert.equal(defer.reviewState, 'deferred');
  assert.equal(defer.confidence?.level, 'documented');
});

test('applyDecision：可在已有覆盖上继续决策（保留未触碰列）', () => {
  const base = demoField();
  const first = applyDecision(base, undefined, {
    scope: 'unit',
    key: 'Strength',
    decision: 'edit',
    patch: { desc: '第一次' },
  }).override;
  const second = applyDecision(base, first, {
    scope: 'unit',
    key: 'Strength',
    decision: 'approve',
  }).override;
  assert.equal(second.desc, '第一次');
  assert.equal(second.reviewState, 'approved');
});

test('cloneField：深拷贝，修改不影响原对象', () => {
  const base = demoField();
  const copy = cloneField(base);
  copy.desc = '变了';
  copy.valueType.kind = 'string';
  assert.equal(base.desc, '最大生命值');
  assert.equal(base.valueType.kind, 'int');
});

// ── 审核队列 ──────────────────────────────────────────────────────────────

function queueField(overrides: Partial<ReturnType<typeof demoField>> = {}) {
  return { ...demoField(), ...overrides } as ReturnType<typeof demoField>;
}

test('isPendingField：未审核且（低可信或说明为空）', () => {
  const documented = demoField();
  assert.equal(isPendingField(documented), false, '有教程说明的字段不进 pending');
  const inferred = queueField({ desc: '', confidence: { level: 'inferred', score: 0.35 }, valueType: { kind: 'unknown' } });
  assert.equal(isPendingField(inferred), true);
  const lowConf = queueField({ desc: '有说明', confidence: { level: 'observed', score: 0.55 } });
  assert.equal(isPendingField(lowConf), true);
  const approved = queueField({ desc: '', review: { state: 'approved' }, confidence: { level: 'verified', score: 1 } });
  assert.equal(isPendingField(approved), false, '已审核字段不再进 pending');
});

test('matchesReviewFilter：五种筛选与 all', () => {
  const field = queueField({ desc: '', defaultValue: '', confidence: { level: 'inferred', score: 0.35 }, valueType: { kind: 'unknown' } });
  assert.equal(matchesReviewFilter(field, 'pending'), true);
  assert.equal(matchesReviewFilter(field, 'low-confidence'), true);
  assert.equal(matchesReviewFilter(field, 'missing-desc'), true);
  assert.equal(matchesReviewFilter(field, 'missing-default'), true);
  assert.equal(matchesReviewFilter(field, 'unknown-type'), true);
  assert.equal(matchesReviewFilter(field, 'all'), true);
  const documented = demoField();
  documented.defaultValue = '';
  assert.equal(matchesReviewFilter(documented, 'low-confidence'), false);
  assert.equal(matchesReviewFilter(documented, 'missing-default'), true);
});

test('sortReviewQueue：出现次数降序 → 置信度升序 → scope/key', () => {
  const a = queueField({ key: 'A', stats: { occurrences: 10, sampleValues: [], sectionTypes: [] }, confidence: { level: 'inferred', score: 0.4 } });
  const b = queueField({ key: 'B', stats: { occurrences: 100, sampleValues: [], sectionTypes: [] }, confidence: { level: 'inferred', score: 0.35 } });
  const c = queueField({ key: 'C', stats: { occurrences: 10, sampleValues: [], sectionTypes: [] }, confidence: { level: 'inferred', score: 0.3 } });
  const sorted = sortReviewQueue([a, b, c]).map((field) => field.key);
  assert.deepEqual(sorted, ['B', 'C', 'A']);
});
