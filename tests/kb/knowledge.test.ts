/**
 * tests/kb/knowledge.test.ts —— KnowledgeBase 服务 + 统计（KbStats）测试
 *
 * 依赖 tools/build-kb.mjs 用 tests/kb/fixtures 构建出的小样本 kb.json（每个文件只构建一次）。
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { KnowledgeBase, emptyKbFile, describeValueType } from '../../src/kb/knowledge.ts';
import { computeKbStats, computeReviewStats, scanLiveIni, readAndScanIni } from '../../src/kb/stats.ts';
import { LOW_CONFIDENCE_THRESHOLD } from '../../src/kb/stats.ts';
import { isPendingField } from '../../src/kb/review.ts';
import type { KbFile, KbField } from '../../src/types.ts';
import { buildFixture, makeTempDir, rmrf, validateKbStatsShape, findField, FIXTURE_GAME, type FixtureBuildResult } from './helpers.ts';

let fixture: FixtureBuildResult;
const extraDirs: string[] = [];

before(() => {
  fixture = buildFixture();
});

after(() => {
  rmrf(fixture.dir);
  for (const dir of extraDirs) rmrf(dir);
});

function kb(): KnowledgeBase {
  return KnowledgeBase.fromJson(fixture.kb);
}

// ── 加载 / 结构 ───────────────────────────────────────────────────────────

test('fromJson：加载小样本 KbFile，字段/段计数正确', () => {
  const instance = kb();
  assert.equal(instance.fieldCount, fixture.kb.meta.fields);
  assert.equal(instance.sectionCount, fixture.kb.meta.sections);
  assert.equal(instance.fieldCount, 31);
  assert.equal(instance.dependencyRules.length, fixture.kb.dependencyRules.length);
  assert.ok(instance.kbPath === '');
});

test('static load：从 kb.json 文件加载；非法 JSON 抛中文错误', async () => {
  const dir = makeTempDir('kb-load-');
  extraDirs.push(dir);
  const kbPath = path.join(dir, 'kb.json');
  fs.writeFileSync(kbPath, JSON.stringify(fixture.kb), 'utf8');
  const loaded = await KnowledgeBase.load(kbPath);
  assert.equal(loaded.fieldCount, 31);
  // 用覆盖加载
  const withOverride = await KnowledgeBase.load(kbPath, [
    { scope: 'unit', key: 'Strength', desc: '覆盖后的说明' },
  ]);
  assert.equal(withOverride.field('unit', 'Strength')?.desc, '覆盖后的说明');

  const badPath = path.join(dir, 'bad.json');
  fs.writeFileSync(badPath, '{ not json', 'utf8');
  await assert.rejects(() => KnowledgeBase.load(badPath), /不是合法 JSON/);

  assert.throws(() => KnowledgeBase.fromJson({ meta: {}, fields: null } as unknown as KbFile), /结构不合法/);
});

test('static empty：kb.json 缺失时的降级实例可查询/统计', () => {
  const instance = KnowledgeBase.empty('kb.json 不存在');
  assert.equal(instance.fieldCount, 0);
  assert.equal(instance.field('unit', 'Strength'), null);
  const stats = instance.stats(null);
  assert.equal(stats.live.sections, 0);
  assert.equal(stats.review.pending, 0);
  assert.equal(instance.searchFields('').total, 0);
});

// ── 查询 ──────────────────────────────────────────────────────────────────

test('field / byScope / allFields / fieldByKey：大小写不敏感、排序稳定', () => {
  const instance = kb();
  const strength = instance.field('unit', 'strength');
  assert.ok(strength);
  assert.equal(strength.valueType.kind, 'int');
  assert.equal(instance.field('unit', 'NOT-EXIST'), null);
  assert.equal(instance.byScope('weapon').length, 6);
  assert.equal(instance.byScope('nope').length, 0);
  const all = instance.allFields();
  assert.equal(all.length, 31);
  assert.equal(all[0].scope, 'unit', 'fields 按 scope 顺序（unit 在前）');
  assert.equal(instance.fieldByKey('strength')[0].key, 'Strength');
  // 返回的是拷贝：改返回值不影响内部状态
  all[0].desc = '被外部修改';
  assert.notEqual(instance.allFields()[0].desc, '被外部修改');
});

test('searchFields：关键字/过滤/分页与相关性排序', () => {
  const instance = kb();
  const byKey = instance.searchFields('prereq');
  assert.equal(byKey.total, 1);
  assert.equal(byKey.items[0].key, 'Prerequisite');
  assert.equal(instance.searchFields('Prerequisite', { scope: 'weapon' }).total, 0);
  assert.equal(instance.searchFields('', { scope: 'weapon' }).total, 6);
  assert.ok(instance.searchFields('', { type: 'percent' }).total >= 2);
  assert.ok(instance.searchFields('', { confidence: 'documented' }).total === 31);
  assert.equal(instance.searchFields('', { review: 'approved' }).total, 0);
  const paged = instance.searchFields('', { limit: 5, offset: 5 });
  assert.equal(paged.items.length, 5);
  assert.notEqual(instance.searchFields('', { limit: 5 }).items[4].key, paged.items[0].key);
});

test('sectionEntry：按 file+name 查段（中英文名来自 sections.tsv）', () => {
  const instance = kb();
  const gapowr = instance.sectionEntry('rulesmo', 'gapowr');
  assert.equal(gapowr?.cn, '发电厂');
  assert.equal(gapowr?.en, 'Power Plant');
  assert.equal(instance.sectionEntry('artmo', 'GAPOWR')?.file, 'artmo');
  assert.equal(instance.sectionEntry('rulesmo', 'NOPE'), null);
});

// ── 适用规则 ──────────────────────────────────────────────────────────────

test('applicabilityOf：段类型限制 / JumpJet 三态', () => {
  const instance = kb();
  const speed = instance.field('unit', 'Speed');
  assert.equal(instance.applicabilityOf(speed as KbField, 'building').state, 'not-applicable');
  assert.equal(instance.applicabilityOf(speed as KbField, 'vehicle').state, 'applicable');
  const jump = instance.field('unit', 'JumpjetHeight');
  assert.equal(instance.applicabilityOf(jump as KbField, 'aircraft').state, 'unknown');
  assert.equal(instance.applicabilityOf(jump as KbField, 'aircraft', { jumpjet: true }).state, 'applicable');
  assert.equal(instance.applicabilityOf(jump as KbField, 'aircraft', { jumpjet: false }).state, 'not-applicable');
  assert.equal(instance.applicabilityOf(speed as KbField, '不存在的类型').state, 'unknown');
});

test('applicabilityFor：段级聚合与单字段查询', () => {
  const instance = kb();
  const building = instance.applicabilityFor('building');
  assert.equal(building.state, 'applicable');
  assert.match(building.reason, /字段候选/);
  assert.equal(instance.applicabilityFor('unknown-type').state, 'unknown');
  const speed = instance.applicabilityFor('building', { key: 'Speed' });
  assert.equal(speed.state, 'not-applicable');
  const missing = instance.applicabilityFor('building', { key: 'NoSuchField' });
  assert.equal(missing.state, 'unknown');
});

test('requiredMissing：v2.1 统一要求（X类必填 / 依赖性必填）', () => {
  const instance = kb();
  // 未给段类型时无法判断 X 类必填 → 不误报
  assert.deepEqual(instance.requiredMissing([]), []);
  // 建筑段：Owner（可建造单位必填）+ Ammo 非 none 时 Reload（依赖性必填）
  const building = instance.requiredMissing([], { sectionType: 'building', values: { Ammo: '10' } });
  assert.deepEqual(building.map((item) => item.key).sort(), ['Owner', 'Reload']);
  // 飞行器段：Ammo（飞行器必填）+ Owner；Ammo=none 也要提示 Ammo 必填
  const aircraft = instance.requiredMissing([], { sectionType: 'aircraft', values: { Ammo: 'none' } });
  assert.deepEqual(aircraft.map((item) => item.key).sort(), ['Ammo', 'Owner']);
  // 已存在字段不重复提示
  assert.equal(instance.requiredMissing(['Owner'], { sectionType: 'building', values: { Ammo: 'none' } }).length, 0);
  // 非 4 大类段（武器/弹头等）不应用可建造单位必填
  assert.equal(instance.requiredMissing([], { sectionType: 'weapon' }).length, 0);
  // 禁填/非必填字段不会进入 requiredMissing
  const all = instance.requiredMissing([], { sectionType: 'aircraft', values: { Ammo: '10' } });
  assert.deepEqual(all.map((item) => item.key).sort(), ['Ammo', 'Owner', 'Reload']);
});

// ── 审核队列 / 覆盖合并 ───────────────────────────────────────────────────

test('reviewQueue：fixture 全为教程字段 → pending 为 0；支持按审核状态筛选', () => {
  const instance = kb();
  assert.equal(instance.reviewQueue('pending').total, 0);
  assert.equal(instance.reviewQueue('low-confidence').total, 0);
  assert.equal(instance.reviewQueue('missing-desc').total, 0);
  assert.equal(instance.reviewQueue('unreviewed').total, 31);
  assert.equal(instance.reviewQueue('approved').total, 0);
  instance.applyDecision('unit', 'Strength', 'approve');
  assert.equal(instance.reviewQueue('approved').total, 1);
  assert.equal(instance.reviewQueue('unreviewed').total, 30);
});

test('applyPatch / applyDecision / revert：审核合并与状态/置信度变化', () => {
  const instance = kb();
  const before = instance.field('unit', 'Strength') as KbField;
  assert.equal(before.review.state, 'unreviewed');
  assert.equal(before.confidence.level, 'documented');

  // 补丁：只改说明，进入 edited
  const patched = instance.applyPatch('unit', 'Strength', { desc: '人工补充说明' });
  assert.equal(patched.field.desc, '人工补充说明');
  assert.equal(patched.field.review.state, 'edited');
  assert.equal(patched.override.desc, '人工补充说明');
  assert.equal(patched.created, false);

  // approve：verified 1.0
  const approved = instance.applyDecision('unit', 'Strength', 'approve', { note: '确认无误', reviewer: 'tester' });
  assert.equal(approved.field.review.state, 'approved');
  assert.deepEqual(approved.field.confidence, { level: 'verified', score: 1 });
  assert.equal(approved.field.review.reviewer, 'tester');
  assert.equal(approved.audit.before.review.state, 'edited');
  assert.equal(approved.audit.after.review.state, 'approved');

  // 覆盖列表与 toKbFile 反映 verified
  assert.equal(instance.overrides().length, 1);
  const exported = instance.toKbFile();
  assert.equal(exported.fields.filter((item) => item.confidence.level === 'verified').length, 1);
  assert.equal(exported.meta.fields, 31);

  // revert：恢复内置
  const reverted = instance.revert('unit', 'Strength');
  assert.equal(reverted?.desc, before.desc);
  assert.equal(reverted?.review.state, 'unreviewed');
  assert.equal(instance.overrides().length, 0);
});

test('覆盖新增字段：applyPatch 创建、isOverrideOnly、revert 删除', () => {
  const instance = kb();
  const created = instance.applyPatch('unit', 'NewTestField', {
    desc: '新增字段',
    valueType: { kind: 'int' },
    defaultValue: '0',
  });
  assert.equal(created.created, true);
  assert.equal(instance.fieldCount, 32);
  assert.equal(instance.isOverrideOnly('unit', 'NewTestField'), true);
  assert.equal(created.field.review.state, 'edited');
  const removed = instance.revert('unit', 'NewTestField');
  assert.equal(removed, null);
  assert.equal(instance.fieldCount, 31);
});

test('setOverrides：批量替换覆盖并重建索引', () => {
  const instance = kb();
  const overrides = [
    { scope: 'unit', key: 'Strength', desc: '批量覆盖 A' },
    { scope: 'unit', key: 'Speed', desc: '批量覆盖 B' },
  ];
  instance.setOverrides(overrides);
  assert.equal(instance.field('unit', 'Strength')?.desc, '批量覆盖 A');
  assert.equal(instance.field('unit', 'Speed')?.desc, '批量覆盖 B');
  instance.setOverrides([]);
  assert.ok((instance.field('unit', 'Strength')?.desc || '').length > 0);
  assert.notEqual(instance.field('unit', 'Strength')?.desc, '批量覆盖 A');
});

test('override 语义：undefined 不覆盖、空串显式清空', () => {
  const instance = KnowledgeBase.fromJson(fixture.kb, [
    { scope: 'unit', key: 'Strength', desc: '' },
  ]);
  assert.equal(instance.field('unit', 'Strength')?.desc, '');
  const keep = KnowledgeBase.fromJson(fixture.kb, [{ scope: 'unit', key: 'Strength' }]);
  assert.ok((keep.field('unit', 'Strength')?.desc || '').length > 0);
});

test('describeValueType：常见值类型展示串', () => {
  assert.match(describeValueType({ kind: 'enum', values: ['a', 'b'] }), /enum\(a\|b\)/);
  assert.match(describeValueType({ kind: 'list', itemType: 'sectionRef', targetRegistry: 'BuildingTypes' }), /list<sectionRef:BuildingTypes>/);
  assert.match(describeValueType({ kind: 'sectionRef', targetRegistry: 'WeaponTypes' }), /ref:WeaponTypes/);
  assert.match(describeValueType({ kind: 'int', min: 0, max: 10 }), /int\[0\.\.10\]/);
});

// ── 统计 ──────────────────────────────────────────────────────────────────

function makeStatusField(scope: string, key: string, options: Partial<KbField> = {}): KbField {
  const base: KbField = {
    scope,
    key,
    desc: '',
    example: '',
    chapter: '',
    defaultValue: '',
    valueType: { kind: 'unknown' },
    confidence: { level: 'inferred', score: 0.35 },
    source: { kind: 'auto-collected' },
    applicability: { onlyTypes: [], excludeTypes: [], requiresJumpjet: false },
    required: '',
    requiredNote: '',
    dependencies: [],
    review: { state: 'unreviewed' },
    stats: { occurrences: 10, sampleValues: [], sectionTypes: [] },
  };
  return { ...base, ...options } as KbField;
}

test('computeReviewStats：pending 与审核队列同口径（仅低可信或缺说明）', () => {
  const documented = makeStatusField('unit', 'A', {
    desc: '有说明',
    confidence: { level: 'documented', score: 0.9 },
  });
  const inferred = makeStatusField('unit', 'B', { desc: '', confidence: { level: 'inferred', score: 0.35 } });
  const approved = makeStatusField('unit', 'C', {
    desc: '',
    review: { state: 'approved' },
    confidence: { level: 'verified', score: 1 },
  });
  const lowConf = makeStatusField('unit', 'D', { desc: '有说明', confidence: { level: 'observed', score: 0.5 } });
  const deferred = makeStatusField('unit', 'E', {
    desc: '',
    review: { state: 'deferred' },
  });
  const kbFile: KbFile = { ...emptyKbFile(), fields: [documented, inferred, approved, lowConf, deferred] };
  const review = computeReviewStats(kbFile);
  assert.equal(review.pending, 2, 'inferred(空说明) + lowConf(低可信) 进 pending');
  assert.equal(review.approved, 1);
  assert.equal(review.deferred, 1);
  assert.equal(review.edited, 0);
  assert.equal(review.lowConfidence, 3, 'inferred/observed(0.5)/deferred 都低于 0.6');
  assert.equal(review.missingDesc, 3);
  assert.equal(review.missingDefault, 5);
  assert.equal(review.unknownType, 5);
  // 与 reviewQueue 口径一致性：pending 字段即 isPendingField
  assert.equal([documented, inferred, approved, lowConf, deferred].filter((field) => isPendingField(field)).length, review.pending);
  assert.equal(LOW_CONFIDENCE_THRESHOLD, 0.6);
});

test('computeKbStats：内置分布 + live 实测 + review + 榜单', () => {
  const instance = kb();
  const rulesText = fs.readFileSync(path.join(FIXTURE_GAME, 'rulesmo.ini'), 'utf8');
  const artText = fs.readFileSync(path.join(FIXTURE_GAME, 'artmo.ini'), 'utf8');
  const stats = instance.statsFromTexts(rulesText, artText);
  const stats2 = instance.stats(null);
  assert.ok(stats.live.sections > 0);
  assert.ok(stats.live.fieldsSeen > 0);
  assert.ok(stats.live.dependencyEdges > 0);
  assert.ok(stats.live.cnCoverage >= 0 && stats.live.cnCoverage <= 1);
  assert.equal(stats.fields, 31);
  assert.equal(stats2.live.sections, 0);
  assert.equal(stats2.review.pending, 0);
});

test('scanLiveIni / readAndScanIni：段类型分类、重复键、注册表集合', () => {
  const rulesPath = path.join(FIXTURE_GAME, 'rulesmo.ini');
  const artPath = path.join(FIXTURE_GAME, 'artmo.ini');
  const live = readAndScanIni(rulesPath, artPath);
  assert.ok(live.sections.length > 0);
  assert.ok(live.byType.building >= 2);
  assert.ok(live.duplicateKeys > 0, 'fixture 中 GAPILE 有重复 Strength 键');
  assert.ok(live.registrySets.get('BuildingTypes')?.has('GAPOWR'));
  assert.ok(live.registrySets.get('ArmorTypes')?.has('SPECIAL_2'), '基础护甲名应加入可解析集合');
  assert.ok(live.registrySets.get('BuildingTypes')?.has('ANYPLUG'), 'GenericPrerequisites 键应可解析');
  // 段名缺失文件时返回空扫描
  const dir = makeTempDir('kb-scan-');
  extraDirs.push(dir);
  const empty = readAndScanIni(path.join(dir, 'no-rulesmo.ini'), path.join(dir, 'no-artmo.ini'));
  assert.equal(empty.sections.length, 0);
  // scanLiveIni 直接传文本
  const fromText = scanLiveIni(fs.readFileSync(rulesPath, 'utf8'), null);
  assert.equal(fromText.art, null);
  assert.ok(fromText.sections.length > 0);
});

test('buildRegistrySets：注册名允许数字开头与连字符（120mm / MGUN-N）', () => {
  const live = scanLiveIni(
    [
      '[WeaponTypes]',
      '0=120mm',
      '1=120mmE',
      '2=M60',
      '[Animations]',
      '0=MGUN-N',
      '1=TWLT100',
      '[120mm]',
      'Damage=50',
      '[M60]',
      'Damage=10',
      '',
    ].join('\r\n'),
    null,
  );
  const weapons = live.registrySets.get('WeaponTypes');
  assert.ok(weapons?.has('120MM'), '数字开头的武器注册名应可解析');
  assert.ok(weapons?.has('120MME'));
  assert.ok(weapons?.has('M60'));
  const animations = live.registrySets.get('Animations');
  assert.ok(animations?.has('MGUN-N'), '含连字符的动画注册名应可解析');
  // 数字开头的同名段仍正确分类为 weapon（用于依赖解析/关联）
  assert.equal(live.sections.find((section) => section.name === '120mm')?.type, 'weapon');
});

test('validateKbStatsShape：stats.json 结构合法', () => {
  const stats = JSON.parse(fs.readFileSync(path.join(fixture.dir, 'stats.json'), 'utf8'));
  validateKbStatsShape(stats);
  assert.equal(stats.fields, 31);
  assert.equal(stats.review.pending, 0);
  assert.ok(Array.isArray(stats.topUnresolved));
});

test('computeKbStats：字段分布合计与 meta 一致、字段自身可解释', () => {
  const stats = computeKbStats(fixture.kb, null);
  const field = findField(fixture.kb, 'unit', 'Prerequisite');
  assert.ok(field);
  assert.equal(field.valueType.kind, 'list');
  assert.equal(field.valueType.itemType, 'sectionRef');
  assert.equal(field.valueType.targetRegistry, 'BuildingTypes');
  assert.ok(field.dependencies.length > 0);
  assert.equal(stats.byScope.unit, 20);
  assert.equal(stats.byScope.weapon, 6);
});
