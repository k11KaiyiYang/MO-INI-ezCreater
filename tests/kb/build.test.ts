/**
 * tests/kb/build.test.ts —— tools/build-kb.mjs 端到端测试（fixture 构建 + 确定性 + 真实产物校验）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { buildFixture, findField, makeTempDir, PROJECT_ROOT, rmrf, runBuild, validateKbShape, validateKbStatsShape, FIXTURE_FIELDS, FIXTURE_GAME, FIXTURE_SECTIONS, type FixtureBuildResult } from './helpers.ts';
import type { KbFile, KbStats } from '../../src/types.ts';

const FIXED_TIME = '2026-01-01T00:00:00.000Z';

// ── fixture 构建 ──────────────────────────────────────────────────────────

test('build-kb：小样本构建成功、KbFile/KbStats 结构合法', () => {
  const result = buildFixture(FIXED_TIME);
  try {
    validateKbShape(result.kb);
    validateKbStatsShape(result.stats);
    assert.equal(result.kb.meta.fields, 31);
    assert.equal(result.kb.meta.schemaVersion, 3);
    assert.equal(result.kb.meta.generatedAt, FIXED_TIME);
    assert.equal(result.kb.meta.generator, 'tools/build-kb.mjs');
    assert.ok(result.kb.meta.sections > 0);
    assert.ok(result.kb.dependencyRules.length > 0);
    assert.equal(result.stats.generatedAt, FIXED_TIME);
    assert.ok(result.stats.live.sections > 0);
    assert.ok(result.stats.live.fieldsSeen > 0);
    assert.ok(result.stats.live.unknownFieldKeys > 0, 'fixture 的 ini 有字段键不在 fields.tsv 中');
    assert.ok(result.stats.review.pending >= 0);
    assert.ok(result.report.includes('# 知识库构建报告'));
    // 构建自检通过即代表 required<=3、jumpjet<=6 等断言成立
    assert.equal(result.kb.fields.filter((field) => field.required).length, 3);
    assert.equal(result.kb.fields.filter((field) => field.applicability.requiresJumpjet).length, 1);
  } finally {
    rmrf(result.dir);
  }
});

test('build-kb：fixture 推断结果符合预期（值类型/依赖/可信度/必填）', () => {
  const result = buildFixture(FIXED_TIME);
  try {
    const kb = result.kb;
    const prereq = findField(kb, 'unit', 'Prerequisite');
    assert.ok(prereq);
    assert.equal(prereq.valueType.kind, 'list');
    assert.equal(prereq.valueType.itemType, 'sectionRef');
    assert.equal(prereq.valueType.targetRegistry, 'BuildingTypes');
    assert.equal(prereq.confidence.level, 'documented');
    assert.ok(prereq.dependencies.length > 0);

    const owner = findField(kb, 'unit', 'Owner');
    assert.equal(owner?.valueType.kind, 'list');
    assert.equal(owner?.valueType.targetRegistry, 'Countries');
    assert.equal(owner?.required, 'always');
    assert.equal(owner?.requiredNote, '不写时单位无法建造');

    const weapon1 = findField(kb, 'unit', 'Weapon1');
    assert.equal(weapon1?.valueType.kind, 'sectionRef');
    assert.equal(weapon1?.valueType.targetRegistry, 'WeaponTypes');
    assert.equal(weapon1?.dependencies[0].resolved, true);

    const image = findField(kb, 'unit', 'Image');
    assert.equal(image?.valueType.kind, 'sectionRef');
    assert.equal(image?.valueType.targetRegistry, 'artmo');

    const armor = findField(kb, 'unit', 'Armor');
    assert.equal(armor?.valueType.kind, 'sectionRef');
    assert.equal(armor?.valueType.targetRegistry, 'ArmorTypes');
    assert.equal(armor?.dependencies[0].resolved, true, '基础护甲 light 应可解析');

    const speed = findField(kb, 'unit', 'Speed');
    assert.equal(speed?.valueType.kind, 'int', '教程 example=6 优先于实测 5.5');
    assert.ok(speed?.valueType.max !== undefined && (speed.valueType.max as number) >= 6, '应补上实测范围 max');
    assert.ok((speed?.valueType.evidence || '').includes('tutorial'));
    assert.equal(speed?.applicability.excludeTypes?.includes('building'), true, 'fixture 的 exclude_types 列应生效');

    const hidden = findField(kb, 'unit', 'Hidden');
    assert.equal(hidden?.valueType.kind, 'bool');
    const category = findField(kb, 'unit', 'Category');
    assert.equal(category?.valueType.kind, 'enum');
    const color = findField(kb, 'unit', 'ColorField');
    assert.equal(color?.valueType.kind, 'color');
    const percent = findField(kb, 'unit', 'PercentField');
    assert.equal(percent?.valueType.kind, 'percent');
    const floatField = findField(kb, 'unit', 'FloatField');
    assert.equal(floatField?.valueType.kind, 'float');
    const verses = findField(kb, 'warhead', 'Verses');
    assert.equal(verses?.valueType.kind, 'list');
    assert.equal(verses?.valueType.itemType, 'percent');
    const unknown = findField(kb, 'unit', 'WeaponX');
    assert.equal(unknown?.valueType.kind, 'unknown');
    assert.equal(unknown?.confidence.level, 'documented', '有教程说明仍标 documented，类型进审核页补充');

    const uiName = findField(kb, 'unit', 'UIName');
    assert.equal(uiName?.valueType.kind, 'string');
    assert.equal(uiName?.dependencies[0].kind, 'csf');
    assert.equal(uiName?.dependencies[0].resolved, false);
    const dieSound = findField(kb, 'unit', 'DieSound');
    assert.equal(dieSound?.dependencies[0].kind, 'sound');
  } finally {
    rmrf(result.dir);
  }
});

test('build-kb：同样输入 + 固定 --generated-at → kb.json/stats.json/build-report.md 逐字节一致', () => {
  const dir = makeTempDir('kb-build-determinism-');
  const args = [
    '--root', FIXTURE_GAME,
    '--fields', FIXTURE_FIELDS,
    '--sections', FIXTURE_SECTIONS,
    '--out', dir,
    '--generated-at', FIXED_TIME,
    '--quiet',
  ];
  try {
    const first = runBuild(args);
    assert.equal(first.status, 0, first.stderr);
    const snapshot = new Map<string, Buffer>();
    for (const name of ['kb.json', 'stats.json', 'build-report.md']) {
      snapshot.set(name, fs.readFileSync(path.join(dir, name)));
    }
    const second = runBuild(args);
    assert.equal(second.status, 0, second.stderr);
    for (const name of ['kb.json', 'stats.json', 'build-report.md']) {
      const after = fs.readFileSync(path.join(dir, name));
      assert.deepEqual(after, snapshot.get(name), `${name} 两次构建不一致（确定性被破坏）`);
    }
  } finally {
    rmrf(dir);
  }
});

test('build-kb：默认 generatedAt 取真实时间（UTC ISO），--generated-at 可覆盖', () => {
  const dir = makeTempDir('kb-build-time-');
  try {
    const result = runBuild([
      '--root', FIXTURE_GAME,
      '--fields', FIXTURE_FIELDS,
      '--sections', FIXTURE_SECTIONS,
      '--out', dir,
      '--quiet',
    ]);
    assert.equal(result.status, 0, result.stderr);
    const kb = JSON.parse(fs.readFileSync(path.join(dir, 'kb.json'), 'utf8')) as KbFile;
    const stats = JSON.parse(fs.readFileSync(path.join(dir, 'stats.json'), 'utf8')) as KbStats;
    assert.notEqual(kb.meta.generatedAt, FIXED_TIME);
    assert.ok(!Number.isNaN(Date.parse(kb.meta.generatedAt)));
    // 与当前时间相差不超过 1 小时（说明是构建真实时间而非写死）
    const drift = Math.abs(Date.now() - Date.parse(kb.meta.generatedAt));
    assert.ok(drift < 3600_000, `generatedAt 与当前时间相差过大：${kb.meta.generatedAt}`);
    assert.equal(stats.generatedAt, kb.meta.generatedAt);
    const report = fs.readFileSync(path.join(dir, 'build-report.md'), 'utf8');
    assert.ok(report.includes(kb.meta.generatedAt), '报告中的生成时间应与 kb.json 一致');
    assert.ok(report.includes('默认 `generatedAt` 取本次构建的真实 UTC 时间'));
  } finally {
    rmrf(dir);
  }
});

test('build-kb --help：输出用法并以 0 退出', () => {
  const result = runBuild(['--help']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--root/);
  assert.match(result.stdout, /--generated-at/);
});

test('build-kb：未知参数以非 0 退出并提示中文错误', () => {
  const result = runBuild(['--nope']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /未知参数/);
});

// ── 真实产物（data/kb/*）校验 ─────────────────────────────────────────────

const DATA_KB = path.join(PROJECT_ROOT, 'data', 'kb', 'kb.json');
const DATA_STATS = path.join(PROJECT_ROOT, 'data', 'kb', 'stats.json');
const DATA_REPORT = path.join(PROJECT_ROOT, 'data', 'kb', 'build-report.md');

test('真实产物：data/kb/kb.json 结构合法且统计数字可解释', { skip: !fs.existsSync(DATA_KB) }, () => {
  const kb = JSON.parse(fs.readFileSync(DATA_KB, 'utf8')) as KbFile;
  validateKbShape(kb);
  assert.equal(kb.meta.fields, 2274, 'fields.tsv 11 列 2274 条');
  assert.equal(kb.meta.sections, 9271, 'rulesmo 4735 + artmo 4536');
  assert.equal(kb.meta.byConfidence.documented, 462, '教程内置词条 462 条');
  assert.equal(kb.meta.byConfidence.inferred, 1812, '自动收集待补充 1812 条');
  assert.equal(kb.dependencyRules.length, 74, '基础 69 条 + MO 单位段 4 个武器字段 + warhead Particle→ParticleSystems');
  for (const key of ['Primary', 'Secondary', 'ElitePrimary', 'EliteSecondary']) {
    const rule = kb.dependencyRules.find((item) => item.fromField === key);
    assert.ok(rule, `缺少 ${key} 依赖规则`);
    assert.equal(rule.kind, 'section');
    assert.equal(rule.targetRegistry, 'WeaponTypes');
    assert.equal(rule.scope, 'unit');
  }
  const particleRule = kb.dependencyRules.find((item) => item.fromField === 'Particle');
  assert.ok(particleRule, '缺少 warhead Particle 依赖规则');
  assert.equal(particleRule.kind, 'section');
  assert.equal(particleRule.targetRegistry, 'ParticleSystems');
  assert.equal(particleRule.scope, 'warhead');
  // 真实数据的关键推断抽样
  const prereq = findField(kb, 'unit', 'Prerequisite');
  assert.equal(prereq?.valueType.kind, 'list');
  assert.equal(prereq?.valueType.targetRegistry, 'BuildingTypes');
  const weapon = findField(kb, 'art', 'Weapon');
  assert.equal(weapon?.valueType.kind, 'sectionRef');
  assert.equal(weapon?.valueType.targetRegistry, 'WeaponTypes');
  const verses = findField(kb, 'warhead', 'Verses');
  assert.equal(verses?.valueType.kind, 'list');
  assert.equal(verses?.valueType.itemType, 'percent');
  const explosion = findField(kb, 'unit', 'Explosion');
  assert.equal(explosion?.valueType.kind, 'list');
  assert.equal(explosion?.valueType.targetRegistry, 'Animations');
  // 弹头 Particle= 指向 [ParticleSystems]（backend-ini 反馈的真实 ini 事实，42 处）
  const warheadParticle = findField(kb, 'warhead', 'Particle');
  assert.equal(warheadParticle?.valueType.kind, 'sectionRef');
  assert.equal(warheadParticle?.valueType.targetRegistry, 'ParticleSystems');
  assert.equal(warheadParticle?.dependencies[0].targetRegistry, 'ParticleSystems');
  assert.equal(warheadParticle?.dependencies[0].resolved, true, '42 处 warhead Particle 应全部可解析');
  assert.equal(warheadParticle?.dependencies[0].unresolvedCount, 0);
  const armor = findField(kb, 'unit', 'Armor');
  assert.equal(armor?.dependencies[0].resolved, true);
  // MO 单位段 4 个武器字段：直接引用 WeaponTypes（backend-ini 反馈的口径缺口）
  for (const key of ['Primary', 'Secondary', 'ElitePrimary', 'EliteSecondary']) {
    const weaponField = findField(kb, 'unit', key);
    assert.ok(weaponField, `缺少字段 unit/${key}`);
    assert.equal(weaponField?.valueType.kind, 'sectionRef', `unit/${key} 应为 sectionRef`);
    assert.equal(weaponField?.valueType.targetRegistry, 'WeaponTypes');
    assert.equal(weaponField?.dependencies[0].resolved, true, `unit/${key} 实测应全部可解析（含 120mm 数字开头武器名）`);
    assert.equal(weaponField?.dependencies[0].unresolvedCount, 0);
  }
});

test('真实产物：data/kb/stats.json 结构合法，review.pending 与审核队列同口径（约 1812）', { skip: !fs.existsSync(DATA_STATS) }, () => {
  const stats = JSON.parse(fs.readFileSync(DATA_STATS, 'utf8')) as KbStats;
  validateKbStatsShape(stats);
  const kb = JSON.parse(fs.readFileSync(DATA_KB, 'utf8')) as KbFile;
  assert.equal(stats.generatedAt, kb.meta.generatedAt, 'stats 与 kb 的生成时间必须一致');
  // 审核口径（KB-SCHEMA §7）：pending = 未审核且（confidence<0.6 或 desc 为空）
  assert.equal(stats.review.pending, 1812, '462 条教程词条有说明且可信，不应进 pending');
  assert.equal(stats.review.pending, kb.fields.filter((field) => field.review.state === 'unreviewed' && (field.confidence.score < 0.6 || !field.desc.trim())).length);
  assert.equal(stats.review.lowConfidence, 1812);
  assert.equal(stats.review.missingDesc, 1812);
  assert.equal(stats.review.unknownType, 35);
  // live 口径说明
  assert.equal(stats.live.unknownFieldKeys, 0, 'v1 自动收集已覆盖当前 ini 全部字段键');
  assert.ok(stats.live.fieldsSeen > 100000);
  assert.ok(stats.live.fieldCoverage > 0.9 && stats.live.fieldCoverage < 1);
  assert.equal(stats.live.sections, 9271);
  assert.ok(stats.live.dependencyEdges > 30000);
  assert.ok(stats.live.unresolvedDependencyEdges >= 0);
  // 注册名放宽（数字开头/连字符）后：未解析边应显著低于旧口径（2422）→ 现约 1270
  assert.ok(stats.live.unresolvedDependencyEdges < 1500, `未解析依赖边应明显下降，实际 ${stats.live.unresolvedDependencyEdges}`);
  assert.ok(
    !stats.topUnresolved.some((item) => item.field === 'Particle'),
    'warhead Particle→ParticleSystems 后不应再出现在未解析 Top',
  );
  assert.ok(
    !stats.topUnresolved.some((item) => item.field === 'DebrisAnims'),
    'DebrisAnims 的 DBRI-WM*（连字符）应已可解析，不应再出现在未解析 Top',
  );
  assert.ok(stats.topUnresolved.length > 0);
  assert.ok(stats.topUnresolved.every((item) => item.count > 0));
});

test('真实产物：build-report.md 记录待审口径与字段覆盖/未知键说明（Lead 要求）', { skip: !fs.existsSync(DATA_REPORT) }, () => {
  const report = fs.readFileSync(DATA_REPORT, 'utf8');
  assert.match(report, /审核待审（pending）：1812/);
  assert.match(report, /口径与审核队列一致/);
  assert.match(report, /实测未收录字段键数（live\.unknownFieldKeys）：0/);
  assert.match(report, /v1 自动收集已遍历当前 ini 全部键/);
  assert.match(report, /字段覆盖率/);
  assert.match(report, /时间戳：默认 `generatedAt` 取本次构建的真实 UTC 时间/);
  // 第 2 版口径修订说明（5 条规则、注册名放宽、resolved/边数定义差异）
  assert.match(report, /口径修订（2026-11-25 第 2 版/);
  assert.match(report, /Primary \/ Secondary \/ ElitePrimary \/ EliteSecondary → WeaponTypes/);
  assert.match(report, /注册表条目名放宽/);
  assert.match(report, /120mm/);
  assert.match(report, /resolved 定义（重要，两个榜单不要混用）/);
  assert.match(report, /Particle → ParticleSystems（warhead scope/);
  assert.match(report, /依赖边数口径（KB 统计 vs ReferenceIndex）/);
});

test('真实产物：generatedAt 不应是测试用固定时间（Lead 要求 2）', { skip: !fs.existsSync(DATA_KB) }, () => {
  const kb = JSON.parse(fs.readFileSync(DATA_KB, 'utf8')) as KbFile;
  const fixed = ['2026-01-01T00:00:00.000Z', '2026-11-25T00:00:00.000Z'];
  assert.ok(!fixed.includes(kb.meta.generatedAt), `data/kb 的 generatedAt 仍是测试固定值：${kb.meta.generatedAt}`);
  assert.ok(Date.parse(kb.meta.generatedAt) > Date.parse('2026-01-01T00:00:00.000Z'));
});
