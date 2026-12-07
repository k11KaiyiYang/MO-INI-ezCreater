/**
 * src/services/CloneService.ts（克隆计划/预览/执行/深度克隆）测试
 * 运行：node --disable-warning=ExperimentalWarning --test tests/backend/clone.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import type { CloneRequest } from '../../src/types.ts';
import { IniDocument } from '../../src/ini/document.ts';
import { ServiceError } from '../../src/ini/errors.ts';
import { CloneService } from '../../src/services/CloneService.ts';
import { readFixture, makeStack, makeWorkspace, type ServiceStack } from './helpers.ts';

function makeClone(stack: ServiceStack): CloneService {
  return new CloneService({
    store: stack.store,
    backup: stack.backup,
    changeLog: stack.changeLog,
    sectionIndex: stack.sectionIndex,
    now: () => new Date('2026-11-22T15:40:12Z'),
  });
}

function makeRequest(overrides: Partial<CloneRequest> = {}): CloneRequest {
  return {
    base: { file: 'rulesmo', name: 'HTNK' },
    newName: 'HTNK_X',
    cn: '测试坦克',
    en: 'Test Tank',
    options: { keepImage: true, keepUIName: true, deepWeapons: false, eliteWeapons: false },
    compareWith: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------- 选项

test('克隆选项：基础段/建议名/注册表编号/深度依赖/对比候选', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const clone = makeClone(stack);
  const view = clone.getOptions('rulesmo', 'HTNK');
  assert.equal(view.base.name, 'HTNK');
  assert.equal(view.base.type, 'vehicle');
  assert.equal(view.base.cn, '灰熊坦克');
  assert.equal(view.suggested.name, 'HTNK2');
  assert.equal(view.suggested.cn, '灰熊坦克（副本）');
  assert.equal(view.suggested.en, 'Grizzly Tank Copy');
  assert.deepEqual(view.registry, { file: 'rulesmo', name: 'VehicleTypes', nextId: 2 });
  assert.deepEqual(view.deep, {
    weapons: ['Cannon120'],
    projectiles: ['CannonShot'],
    warheads: ['AP'],
    eliteWeapons: ['Cannon120_P'],
  });
  assert.deepEqual(
    view.compareCandidates.map((meta) => meta.name),
    ['APOC'],
  );
  // artmo 段 / 未注册段不能克隆
  assert.throws(
    () => clone.getOptions('artmo', 'HTNK'),
    (err: unknown) => (err as ServiceError).code === 'BAD_REQUEST',
  );
  assert.throws(
    () => clone.getOptions('rulesmo', 'DUP'),
    (err: unknown) => (err as ServiceError).code === 'BAD_REQUEST',
  );
  assert.throws(
    () => clone.getOptions('rulesmo', 'NOPE'),
    (err: unknown) => (err as ServiceError).code === 'NOT_FOUND',
  );
});

// ---------------------------------------------------------------- 校验

test('克隆校验：新注册名非法/重复/基础段不存在', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const clone = makeClone(stack);
  const codeOf = (err: unknown): string => (err as ServiceError).code;
  assert.throws(() => clone.buildPlan(makeRequest({ newName: '' })), (err) => codeOf(err) === 'BAD_REQUEST');
  assert.throws(() => clone.buildPlan(makeRequest({ newName: '带 空格' })), (err) => codeOf(err) === 'BAD_REQUEST');
  assert.throws(
    () => clone.buildPlan(makeRequest({ newName: 'A'.repeat(32) })),
    (err) => codeOf(err) === 'BAD_REQUEST',
  );
  assert.throws(() => clone.buildPlan(makeRequest({ newName: 'HTNK' })), (err) => codeOf(err) === 'CONFLICT');
  assert.throws(() => clone.buildPlan(makeRequest({ newName: 'APOC' })), (err) => codeOf(err) === 'CONFLICT');
  assert.throws(
    () => clone.buildPlan(makeRequest({ base: { file: 'rulesmo', name: 'NOPE' } })),
    (err) => codeOf(err) === 'NOT_FOUND',
  );
  assert.throws(
    () => clone.buildPlan(makeRequest({ base: { file: 'artmo', name: 'HTNK' } })),
    (err) => codeOf(err) === 'BAD_REQUEST',
  );
  // 合法名称（数字/点/连字符）允许
  const plan = clone.buildPlan(makeRequest({ newName: 'HTNK_TEST.2' }));
  assert.equal(plan.newName, 'HTNK_TEST.2');
});

// ---------------------------------------------------------------- 预览

test('克隆预览：新段/注册行/标记注释，预览不落盘，行号与执行一致', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const clone = makeClone(stack);
  const shaBefore = stack.store.sha256('rulesmo');
  const preview = clone.preview(makeRequest());
  assert.ok(stack.store.sha256('rulesmo') === shaBefore, '预览不能改磁盘');
  assert.equal(preview.newSections.length, 1);
  const section = preview.newSections[0];
  assert.equal(section.file, 'rulesmo');
  assert.equal(section.name, 'HTNK_X');
  assert.equal(section.type, 'vehicle');
  assert.ok(section.raw.startsWith('[HTNK_X]'));
  assert.ok(section.raw.includes('; [INI快速编辑器] 创建于：'));
  assert.ok(section.raw.includes('; [INI快速编辑器] 克隆自：HTNK'));
  assert.ok(section.raw.includes('; [INI快速编辑器] 中文名：测试坦克'));
  assert.ok(section.raw.includes('; [INI快速编辑器] 英文名：Test Tank'));
  assert.equal(preview.registration.registry, 'VehicleTypes');
  assert.equal(preview.registration.id, 2);
  assert.ok(preview.registration.text.startsWith('2=HTNK_X ; [INI快速编辑器] 中文名：测试坦克 英文名：Test Tank'));
  assert.deepEqual(preview.compare, { added: [], removed: [], changed: [] });
  assert.deepEqual(preview.conflicts, []);

  const result = clone.execute(makeRequest());
  assert.equal(result.created.length, 1);
  assert.equal(result.created[0].line, preview.newSections[0].line, '预览行号应等于实际落盘行号');
  assert.equal(result.registration.line, preview.registration.line, '注册行行号应与预览一致');
  assert.equal(result.registration.id, 2);
});

// ---------------------------------------------------------------- 执行

test('执行克隆：追加段+注册行，写标记注释、备份与变更日志', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const clone = makeClone(stack);
  const result = clone.execute(makeRequest());
  assert.equal(result.backups.length, 1);
  assert.match(result.backups[0].name, /_克隆_rulesmo\.ini$/);
  assert.equal(result.created.length, 1);
  assert.deepEqual(result.created[0].created, {
    createdAt: '2026-11-22 23:40:12',
    cloneFrom: 'HTNK',
    cn: '测试坦克',
    en: 'Test Tank',
  });
  // 变更日志：1 个新增段 + 1 个注册行
  const rows = fs.readFileSync(ws.changelogPath, 'utf8').split('\r\n').filter((line) => line.length > 0);
  assert.equal(rows.length, 3);
  assert.ok(rows.some((row) => row.includes('新建段')));
  assert.ok(rows.some((row) => row.includes('2=HTNK_X')));

  const doc = IniDocument.load(ws.rulesPath);
  assert.ok(doc.hasSection('HTNK_X'));
  assert.equal(doc.getRegistrationLine('VehicleTypes', 'HTNK_X'), result.registration.line);
  assert.equal(doc.getCloneSource('HTNK_X'), 'HTNK');
  const body = doc.getSectionText('HTNK_X');
  assert.ok(body.includes('Image=HTNK'), 'keepImage=true 且原段有 Image= 时应保留');
  assert.ok(body.includes('UIName=NAME:HTNK'), 'keepUIName=true 时应保留');
  // 内存状态已更新
  assert.equal(stack.store.doc('rulesmo')?.loadedHash, stack.store.sha256('rulesmo'));
});

test('深度克隆：武器/弹头/抛射体整段复制并回写引用，注册表编号正确', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const clone = makeClone(stack);
  const result = clone.execute(
    makeRequest({ options: { keepImage: true, keepUIName: true, deepWeapons: true, eliteWeapons: true } }),
  );
  const doc = IniDocument.load(ws.rulesPath);
  // 新段：单位 + 4 个深度克隆段（子段先追加；Cannon120_P 的 seq=2 → M2）
  assert.deepEqual(
    result.created.map((meta) => meta.name),
    ['HTNK_X', 'CannonShotM1', 'APM1', 'Cannon120M1', 'Cannon120_PM2'],
  );
  assert.equal(result.backups.length, 1);
  const unitBody = doc.getSectionText('HTNK_X');
  assert.ok(unitBody.includes('Primary=Cannon120M1'));
  assert.ok(unitBody.includes('ElitePrimary=Cannon120_PM2'));
  // 子引用回写
  assert.equal(doc.getValue('Cannon120M1', 'Projectile'), 'CannonShotM1');
  assert.equal(doc.getValue('Cannon120M1', 'Warhead'), 'APM1');
  assert.equal(doc.getValue('Cannon120M1', 'Damage'), '100');
  assert.equal(doc.getValue('CannonShotM1', 'Speed'), '100');
  assert.equal(doc.getCloneSource('Cannon120M1'), 'Cannon120');
  assert.equal(doc.getCloneSource('Cannon120_PM2'), 'Cannon120_P');
  // 注册：单位行与 registration.line 一致；Cannon120M1/Cannon120_PM2 注册进 WeaponTypes；抛射体/弹头各 1
  assert.equal(doc.getRegistrationLine('VehicleTypes', 'HTNK_X'), result.registration.line);
  assert.ok(doc.getRegistrationLine('WeaponTypes', 'Cannon120M1') > 0);
  assert.ok(doc.getRegistrationLine('WeaponTypes', 'Cannon120_PM2') > 0);
  assert.ok(doc.getRegistrationLine('Projectiles', 'CannonShotM1') > 0);
  assert.ok(doc.getRegistrationLine('Warheads', 'APM1') > 0);
  // 变更日志：5 个新增段 + 5 个注册行
  const rows = fs.readFileSync(ws.changelogPath, 'utf8').split('\r\n').filter((line) => line.length > 0);
  assert.equal(rows.length, 1 + 10);
});

test('深度克隆：不复制精英武器（eliteWeapons=false）时精英引用保持原值', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const clone = makeClone(stack);
  clone.execute(makeRequest({ options: { keepImage: true, keepUIName: true, deepWeapons: true, eliteWeapons: false } }));
  const doc = IniDocument.load(ws.rulesPath);
  const body = doc.getSectionText('HTNK_X');
  assert.ok(body.includes('Primary=Cannon120M1'));
  assert.ok(body.includes('ElitePrimary=Cannon120_P'), '精英武器未深克隆时应保持原引用');
  assert.equal(doc.hasSection('Cannon120_PM2'), false);
  const names = doc
    .findCreatedSections()
    .map((info) => info.section)
    .filter((name) => name !== 'SelfMade'); // fixture 里本来就有自建段
  assert.deepEqual(names, ['HTNK_X', 'CannonShotM1', 'APM1', 'Cannon120M1']);
});

test('克隆选项：keepUIName=false 剔除 UIName，keepImage=false 剔除 Image', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const clone = makeClone(stack);
  clone.execute(makeRequest({ newName: 'HTNK_NOUI', options: { keepImage: true, keepUIName: false, deepWeapons: false, eliteWeapons: false } }));
  clone.execute(makeRequest({ newName: 'HTNK_NOIMG', options: { keepImage: false, keepUIName: true, deepWeapons: false, eliteWeapons: false } }));
  const doc = IniDocument.load(ws.rulesPath);
  assert.equal(doc.getValue('HTNK_NOUI', 'UIName'), null);
  assert.notEqual(doc.getValue('HTNK_NOUI', 'Strength'), null);
  assert.equal(doc.getValue('HTNK_NOIMG', 'Image'), null);
  assert.notEqual(doc.getValue('HTNK_NOIMG', 'UIName'), null);
});

test('克隆自建段：不复制旧标记注释，注册行可回退为「克隆自」注释', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  // 构造一个「已注册的自建段」环境：注册 SelfMade 到 VehicleTypes
  const rulesText = readFixture('rulesmo.ini')
    .toString('utf8')
    .replace('1=APOC\r\n', '1=APOC\r\n2=SelfMade\r\n');
  fs.writeFileSync(ws.rulesPath, Buffer.from(rulesText, 'utf8'));
  const stack = makeStack(ws);
  const clone = makeClone(stack);
  const result = clone.execute(makeRequest({ base: { file: 'rulesmo', name: 'SelfMade' }, newName: 'SELFMADE2', cn: '', en: '' }));
  assert.equal(result.registration.text, '3=SELFMADE2 ; [INI快速编辑器] 克隆自：SelfMade');
  const doc = IniDocument.load(ws.rulesPath);
  const body = doc.getSectionText('SELFMADE2');
  assert.ok(!body.includes('中文名：自制坦克'), '旧的中文名标记不能复制到新段');
  const markerLines = body.split('\r\n').filter((line) => line.includes('[INI快速编辑器]'));
  assert.deepEqual(
    markerLines.map((line) => line.replace(/^; \[INI快速编辑器\] /, '').split('：')[0]),
    ['创建于', '克隆自'],
  );
});

test('克隆对比差异：compareWith 返回 added/removed/changed', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const clone = makeClone(stack);
  const preview = clone.preview(makeRequest({ newName: 'HTNK_CMP', compareWith: { file: 'rulesmo', name: 'APOC' } }));
  // 基础 HTNK 比 APOC 多 ElitePrimary / Image；Strength 值不同
  assert.deepEqual(preview.compare.added, []);
  assert.deepEqual(preview.compare.removed.sort(), ['ElitePrimary', 'Image']);
  const changed = preview.compare.changed.find((c) => c.key === 'Strength');
  assert.deepEqual(changed, { key: 'Strength', base: '400', compare: '800' });
});

test('执行克隆：expectedSha 不一致拒绝（STALE_FILE），不落盘', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const clone = makeClone(stack);
  const before = fs.readFileSync(ws.rulesPath).toString('hex');
  assert.throws(
    () => clone.execute(makeRequest(), { rulesmo: 'deadbeef' }),
    (err: unknown) => (err as ServiceError).code === 'STALE_FILE',
  );
  assert.equal(fs.readFileSync(ws.rulesPath).toString('hex'), before);
  assert.equal(stack.store.doc('rulesmo')?.pendingChanges.length, 0);
});
