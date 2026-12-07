/**
 * tests/kb/infer.test.ts —— 值类型推断 / 依赖发现 / 可信度 / 必填 / 适用规则测试
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildObservation,
  observationFromCounts,
  literalValueType,
  inferValueType,
  inferFromFieldName,
  inferRequired,
  normalizeRequired,
  scoreConfidence,
  parseApplicabilityFromDesc,
  applicabilityFromColumns,
  discoverDependencies,
  splitReferenceTokens,
  isIgnoredReferenceToken,
  resolveTokenInRegistries,
  bestRegistryForTokens,
  isValueTypeShape,
  type InferFieldInput,
} from '../../src/kb/infer.ts';
import { ctxWith, obs } from './helpers.ts';

// 测试用注册表上下文（大小写不敏感解析）
const CTX = ctxWith({
  BuildingTypes: ['GAPILE', 'ANYPLUG', 'GAPOWR'],
  WeaponTypes: ['M60', 'MissileLauncher'],
  Warheads: ['SA'],
  Projectiles: ['Invisible'],
  artmo: ['GAPOWR', 'E1', 'HTNK'],
  Countries: ['UnitedStates', 'Europeans'],
  Animations: ['EXPL', 'TWLT100'],
  ArmorTypes: ['light', 'medium', 'flak_t1', 'special_2'],
  AircraftTypes: ['ORCA'],
  VehicleTypes: ['HTNK', 'HARV'],
  SuperWeaponTypes: ['NukeSpecial'],
  Particles: ['SmokeSparkPart1'],
  ParticleSystems: ['SparkSys'],
});

const field = (scope: string, key: string, extra: Partial<InferFieldInput> = {}): InferFieldInput => ({
  scope,
  key,
  desc: '',
  example: '',
  defaultValue: '',
  ...extra,
});

// ── 观测统计 ──────────────────────────────────────────────────────────────

test('buildObservation：计数、去空、flags、min/max', () => {
  const stats = buildObservation(['1', '2', '2', '', '-3']);
  assert.equal(stats.occurrences, 5);
  assert.equal(stats.emptyCount, 1);
  assert.equal(stats.distinctCount, 3);
  assert.equal(stats.flags.allInt, true);
  assert.equal(stats.flags.allNumber, true);
  assert.equal(stats.numericMin, -3);
  assert.equal(stats.numericMax, 2);
  assert.equal(stats.values.length, 3);
});

test('buildObservation：空集合 flags 全 false', () => {
  const stats = buildObservation(['', '']);
  assert.equal(stats.distinctCount, 0);
  assert.equal(stats.flags.allInt, false);
  assert.equal(stats.flags.allNumber, false);
});

test('observationFromCounts：聚合值与空值计数', () => {
  const stats = observationFromCounts([{ value: 'yes', count: 3 }, { value: 'no', count: 1 }], 2);
  assert.equal(stats.occurrences, 6);
  assert.equal(stats.emptyCount, 2);
  assert.equal(stats.flags.allBool, true);
});

// ── 字面量形状 ────────────────────────────────────────────────────────────

test('literalValueType：int/float/bool/color/percent/enum/list', () => {
  assert.equal(literalValueType('2300')?.kind, 'int');
  assert.equal(literalValueType('-5')?.kind, 'int');
  assert.equal(literalValueType('1.5')?.kind, 'float');
  assert.equal(literalValueType('yes')?.kind, 'bool');
  assert.equal(literalValueType('no')?.kind, 'bool');
  assert.equal(literalValueType('255,0,0')?.kind, 'color');
  assert.equal(literalValueType('50%')?.kind, 'percent');
  assert.deepEqual(literalValueType('0/1')?.values, ['0', '1']);
  assert.equal(literalValueType('0/1')?.kind, 'enum');
  // 3 个 0-255 整数按颜色三元组处理（与 r,g,b 规则一致）；4 个整数是列表
  assert.equal(literalValueType('1,2,3')?.kind, 'color');
  assert.equal(literalValueType('1,2,3,4')?.kind, 'list');
  assert.equal(literalValueType('1,2,3,4')?.itemType, 'int');
  assert.equal(literalValueType('一段中文说明')?.kind, undefined);
  assert.equal(literalValueType(''), null);
});

// ── 值类型推断（§4.1 优先级）─────────────────────────────────────────────

test('inferValueType：实测全整数 → int（含 min/max）', () => {
  const result = inferValueType(field('unit', 'Strength'), obs(['750', '600', '700']));
  assert.equal(result.valueType.kind, 'int');
  assert.equal(result.valueType.min, 600);
  assert.equal(result.valueType.max, 750);
  assert.match(result.valueType.evidence || '', /observed:all-int/);
});

test('inferValueType：实测小数 → float；整数+小数混合 → float', () => {
  assert.equal(inferValueType(field('weapon', 'Range'), obs(['5.5', '7.5'])).valueType.kind, 'float');
  const mixed = inferValueType(field('weapon', 'Range'), obs(['5.5', '7']));
  assert.equal(mixed.valueType.kind, 'float');
  assert.equal(mixed.valueType.min, 5.5);
  assert.equal(mixed.valueType.max, 7);
});

test('inferValueType：yes/no → bool；r,g,b → color；百分数 → percent', () => {
  assert.equal(inferValueType(field('unit', 'Hidden'), obs(['yes', 'no'])).valueType.kind, 'bool');
  assert.equal(inferValueType(field('unit', 'ColorField'), obs(['255,0,0', '0,255,0'])).valueType.kind, 'color');
  assert.equal(inferValueType(field('unit', 'PercentField'), obs(['50%', '100%'])).valueType.kind, 'percent');
});

test('inferValueType：依赖规则命中 + 实测可解析 → sectionRef（targetRegistry 取命中最多者）', () => {
  const result = inferValueType(field('unit', 'Weapon1'), obs(['M60']), CTX);
  assert.equal(result.valueType.kind, 'sectionRef');
  assert.equal(result.valueType.targetRegistry, 'WeaponTypes');
});

test('inferValueType：逗号名字列表 → list(sectionRef)', () => {
  const result = inferValueType(field('unit', 'Prerequisite'), obs(['GAPILE', 'GAPILE,ANYPLUG']), CTX);
  assert.equal(result.valueType.kind, 'list');
  assert.equal(result.valueType.itemType, 'sectionRef');
  assert.equal(result.valueType.targetRegistry, 'BuildingTypes');
});

test('inferValueType：多候选注册表按命中数选目标（Spawns）', () => {
  const aircraft = inferValueType(field('unit', 'Spawns'), obs(['ORCA']), CTX);
  assert.equal(aircraft.valueType.kind, 'sectionRef');
  assert.equal(aircraft.valueType.targetRegistry, 'AircraftTypes');
  const vehicle = inferValueType(field('unit', 'Spawns'), obs(['HTNK']), CTX);
  assert.equal(vehicle.valueType.targetRegistry, 'VehicleTypes');
});

test('inferValueType：部分值无法解析仍按规则判 sectionRef（解析率写进 evidence）', () => {
  const result = inferValueType(field('unit', 'Armor'), obs(['light', 'no_such_armor']), CTX);
  assert.equal(result.valueType.kind, 'sectionRef');
  assert.equal(result.valueType.targetRegistry, 'ArmorTypes');
  assert.match(result.valueType.evidence || '', /resolve=50\.0%/);
});

test('inferValueType：逗号分隔标量 → list(percent)（Verses）', () => {
  const result = inferValueType(field('warhead', 'Verses'), obs(['100%,100%,50%', '25%,50%,75%']));
  assert.equal(result.valueType.kind, 'list');
  assert.equal(result.valueType.itemType, 'percent');
});

test('inferValueType：≤16 个短 token → enum（值排序稳定）', () => {
  const result = inferValueType(field('unit', 'SpeedType'), obs(['Hover', 'Float', 'Hover']));
  assert.equal(result.valueType.kind, 'enum');
  assert.deepEqual(result.valueType.values, ['Float', 'Hover']);
});

test('inferValueType：混合长值且无规则 → string；无任何信息 → unknown', () => {
  assert.equal(inferValueType(field('unit', 'SomeName'), obs(['a long name', 'another name'])).valueType.kind, 'string');
  assert.equal(inferValueType(field('unit', 'WeaponX'), null).valueType.kind, 'unknown');
});

test('inferValueType：教程示例优先于实测，冲突记录但不覆盖优先级', () => {
  // example=yes（bool）与实测 1/2（int）冲突 → 按 §4.1 取教程 bool
  const result = inferValueType(field('unit', 'SomeFlag', { example: 'yes' }), obs(['1', '2']));
  assert.equal(result.valueType.kind, 'bool');
  assert.equal(result.conflicts.length, 1);
  assert.match(result.conflicts[0], /bool.*int/);
});

test('inferValueType：教程示例名字列表可解析 → list(sectionRef)（Owner）', () => {
  const result = inferValueType(
    field('unit', 'Owner', { example: 'UnitedStates,Europeans' }),
    obs(['UnitedStates']),
    CTX,
  );
  assert.equal(result.valueType.kind, 'list');
  assert.equal(result.valueType.itemType, 'sectionRef');
  assert.equal(result.valueType.targetRegistry, 'Countries');
});

test('inferValueType：外部资源依赖（UIName/sound）→ string + 证据', () => {
  const uiName = inferValueType(field('unit', 'UIName'), obs(['NAME:GAPOWR']), CTX);
  assert.equal(uiName.valueType.kind, 'string');
  assert.match(uiName.valueType.evidence || '', /csf/);
  const sound = inferValueType(field('unit', 'DieSound'), obs(['InfantryDie']), CTX);
  assert.equal(sound.valueType.kind, 'string');
  assert.match(sound.valueType.evidence || '', /soundmo/);
});

test('inferValueType：字段未观测时用规则表兜底（sectionRef）与字段名启发式', () => {
  const byRule = inferValueType(field('unit', 'Prerequisite'), null, CTX);
  assert.equal(byRule.valueType.kind, 'sectionRef');
  assert.equal(byRule.valueType.targetRegistry, 'BuildingTypes');
  const byName = inferValueType(field('unit', 'MovePercent'), null);
  assert.equal(byName.valueType.kind, 'percent');
});

test('inferFromFieldName：Percent/Color/Frames/Speed/Image/Owner 启发式', () => {
  assert.equal(inferFromFieldName('unit', 'XPercentY')?.valueType.kind, 'percent');
  assert.equal(inferFromFieldName('unit', 'XColor')?.valueType.kind, 'color');
  assert.equal(inferFromFieldName('unit', 'SpawnFrames')?.valueType.kind, 'int');
  assert.equal(inferFromFieldName('unit', 'SomeSpeed')?.valueType.kind, 'int');
  assert.equal(inferFromFieldName('unit', 'AlphaImage')?.valueType.kind, 'sectionRef');
  assert.equal(inferFromFieldName('unit', 'RequiredHouses')?.valueType.kind, 'list');
  assert.equal(inferFromFieldName('unit', 'SomethingElse'), null);
});

test('isValueTypeShape：合法/非法形状', () => {
  assert.equal(isValueTypeShape({ kind: 'int' }), true);
  assert.equal(isValueTypeShape({ kind: 'not-a-kind' }), false);
  assert.equal(isValueTypeShape(null), false);
});

// ── 依赖发现 ──────────────────────────────────────────────────────────────

test('splitReferenceTokens：拆分、去引号、忽略 none/纯数字/空', () => {
  assert.deepEqual(splitReferenceTokens('GAPILE, ANYPLUG  GAPOWR'), ['GAPILE', 'ANYPLUG', 'GAPOWR']);
  assert.deepEqual(splitReferenceTokens('none'), []);
  assert.deepEqual(splitReferenceTokens('<none>'), []);
  assert.deepEqual(splitReferenceTokens('3'), []);
  assert.deepEqual(splitReferenceTokens('"GAPILE"'), ['GAPILE']);
  assert.equal(isIgnoredReferenceToken('-1'), true);
  assert.equal(isIgnoredReferenceToken('GAPILE'), false);
});

test('resolveTokenInRegistries / bestRegistryForTokens：大小写不敏感、多候选选命中', () => {
  assert.equal(resolveTokenInRegistries('gapile', ['BuildingTypes'], CTX), 'BuildingTypes');
  assert.equal(resolveTokenInRegistries('NOPE', ['BuildingTypes'], CTX), null);
  const best = bestRegistryForTokens(['ORCA', 'HTNK'], ['AircraftTypes', 'VehicleTypes'], CTX);
  // 各命中 1 个 token → 同票取候选顺序靠前者（AircraftTypes）；两个 token 都在并集中解析成功
  assert.equal(best.registry, 'AircraftTypes');
  assert.equal(best.resolved, 1);
  assert.equal(best.unresolved.length, 0);
  const vehicleOnly = bestRegistryForTokens(['HTNK'], ['AircraftTypes', 'VehicleTypes'], CTX);
  assert.equal(vehicleOnly.registry, 'VehicleTypes');
  assert.equal(vehicleOnly.unresolved.length, 0);
});

test('discoverDependencies：可解析 → resolved=true 并给出目标注册表', () => {
  const deps = discoverDependencies({ scope: 'unit', key: 'Weapon1' }, obs(['M60']), CTX);
  assert.equal(deps.length, 1);
  assert.equal(deps[0].kind, 'section');
  assert.equal(deps[0].targetRegistry, 'WeaponTypes');
  assert.equal(deps[0].resolved, true);
  assert.equal(deps[0].fromField, 'Weapon1');
});

test('discoverDependencies：未解析 token 计入 unresolvedCount 与 samples', () => {
  const deps = discoverDependencies({ scope: 'unit', key: 'Weapon1' }, obs(['M60', 'NoSuchWeapon']), CTX);
  assert.equal(deps[0].resolved, false);
  assert.equal(deps[0].unresolvedCount, 1);
  assert.ok((deps[0].samples || []).includes('NoSuchWeapon'));
});

test('discoverDependencies：外部资源固定 resolved=false（csf / sound）', () => {
  const csf = discoverDependencies({ scope: 'unit', key: 'UIName' }, obs(['NAME:GAPOWR']), CTX);
  assert.equal(csf[0].kind, 'csf');
  assert.equal(csf[0].targetRegistry, 'ra2md.csf');
  assert.equal(csf[0].resolved, false);
  const sound = discoverDependencies({ scope: 'unit', key: 'DieSound' }, obs(['InfantryDie']), CTX);
  assert.equal(sound[0].kind, 'sound');
});

test('discoverDependencies：字段没有依赖规则时返回空数组', () => {
  assert.deepEqual(discoverDependencies({ scope: 'unit', key: 'Strength' }, obs(['100']), CTX), []);
});

// ── 可信度 ────────────────────────────────────────────────────────────────

const confidenceBase = {
  hasDesc: false,
  autoCollected: false,
  required: '',
  defaultValue: '',
  example: '',
  valueTypeKind: 'int' as const,
  occurrences: 0,
  distinctCount: 0,
  dependencyResolved: true,
  conflict: false,
};

test('scoreConfidence：documented 0.85~0.95，有默认值/必填/示例/类型加成', () => {
  const plain = scoreConfidence({ ...confidenceBase, hasDesc: true });
  assert.equal(plain.level, 'documented');
  assert.ok(plain.score >= 0.85 && plain.score < 0.9);
  const rich = scoreConfidence({
    ...confidenceBase,
    hasDesc: true,
    defaultValue: '0',
    required: 'always',
    example: '100',
  });
  assert.ok(rich.score > plain.score && rich.score <= 0.95);
});

test('scoreConfidence：自动收集 → inferred 0.30~0.40；实测明确 → observed 0.55~0.70；无信息 → unknown 0.10', () => {
  const inferred = scoreConfidence({ ...confidenceBase, autoCollected: true, occurrences: 12, distinctCount: 3 });
  assert.equal(inferred.level, 'inferred');
  assert.ok(inferred.score >= 0.3 && inferred.score <= 0.4);
  const observed = scoreConfidence({ ...confidenceBase, occurrences: 60, distinctCount: 5 });
  assert.equal(observed.level, 'observed');
  assert.ok(observed.score >= 0.55 && observed.score <= 0.7);
  const unknown = scoreConfidence({ ...confidenceBase, valueTypeKind: 'unknown', occurrences: 0 });
  assert.equal(unknown.level, 'unknown');
  assert.equal(unknown.score, 0.1);
});

test('scoreConfidence：教程/实测冲突在 documented 区间内降分（不低于 0.85）', () => {
  const plain = scoreConfidence({ ...confidenceBase, hasDesc: true, conflict: false });
  const conflict = scoreConfidence({ ...confidenceBase, hasDesc: true, conflict: true });
  assert.ok(conflict.score < plain.score);
  assert.ok(conflict.score >= 0.85);
});

// ── 必填规则 ──────────────────────────────────────────────────────────────

test('inferRequired：是否 owner=always / ammo=aircraft / reload=ammo!=none', () => {
  assert.equal(inferRequired({ scope: 'unit', key: 'Owner' }).required, 'always');
  assert.equal(inferRequired({ scope: 'unit', key: 'Ammo' }).required, 'aircraft');
  assert.equal(inferRequired({ scope: 'unit', key: 'Reload' }).required, 'ammo!=none');
  assert.equal(inferRequired({ scope: 'unit', key: 'Strength' }).required, '');
  assert.equal(inferRequired({ scope: 'weapon', key: 'Owner' }).required, '');
});

test('inferRequired：TSV 有值优先，无效值规整为空', () => {
  assert.equal(inferRequired({ scope: 'unit', key: 'X', required: 'AIRCRAFT' }).required, 'aircraft');
  assert.equal(inferRequired({ scope: 'unit', key: 'X', required: 'bogus' }).required, '');
  assert.equal(normalizeRequired('ammo != none'), 'ammo!=none');
});

// ── 适用规则（v1 SPEC_V4 §1）────────────────────────────────────────────

test('parseApplicabilityFromDesc：建筑无效 → exclude building（不含 JumpJet）', () => {
  const app = parseApplicabilityFromDesc('单位移动速度。建筑无效，飞行载具和飞行步兵无效。');
  assert.deepEqual(app.excludeTypes, ['building']);
  assert.equal(app.requiresJumpjet, false);
});

test('parseApplicabilityFromDesc：非建筑无效 → only building；建筑专用 → only building', () => {
  assert.deepEqual(parseApplicabilityFromDesc('非建筑无效，指定建筑是否会被 AI 建造。').onlyTypes, ['building']);
  assert.deepEqual(parseApplicabilityFromDesc('建筑专用，指定建筑反部署成什么载具。').onlyTypes, ['building']);
});

test('parseApplicabilityFromDesc：机场战机无效 → exclude aircraft；非载具无效 → only vehicle', () => {
  assert.deepEqual(
    parseApplicabilityFromDesc('指定单位多少帧补充一次弹药。机场战机无效；Ammo 不为 none 时不可缺省。').excludeTypes,
    ['aircraft'],
  );
  assert.deepEqual(parseApplicabilityFromDesc('非载具无效，指定该载具部署变成什么建筑。').onlyTypes, ['vehicle']);
});

test('parseApplicabilityFromDesc：非飞行载具和飞行步兵无效 → requiresJumpjet', () => {
  const app = parseApplicabilityFromDesc('指定飞行单位在移动中加速的比率。非飞行载具和飞行步兵无效且可缺省。');
  assert.equal(app.requiresJumpjet, true);
});

test('parseApplicabilityFromDesc：建筑和机场战机无效 → 两个 exclude；空说明无限制', () => {
  assert.deepEqual(
    parseApplicabilityFromDesc('建筑和机场战机无效，指定单位是否免疫高级碾压。').excludeTypes,
    ['building', 'aircraft'],
  );
  assert.deepEqual(parseApplicabilityFromDesc('').excludeTypes, []);
  assert.deepEqual(parseApplicabilityFromDesc('').onlyTypes, []);
});

test('applicabilityFromColumns：规整为规范顺序并去重', () => {
  const app = applicabilityFromColumns('vehicle,building', 'aircraft,infantry', true);
  assert.deepEqual(app.onlyTypes, ['building', 'vehicle']);
  assert.deepEqual(app.excludeTypes, ['infantry', 'aircraft']);
  assert.equal(app.requiresJumpjet, true);
  assert.match(app.note || '', /仅适用于|不适用于|JumpJet/);
});
