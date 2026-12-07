/**
 * src/services/SectionIndex.ts / ReferenceIndex.ts 测试
 * 运行：node --disable-warning=ExperimentalWarning --test tests/backend/index.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_DEPENDENCY_RULES, ReferenceIndex } from '../../src/services/ReferenceIndex.ts';
import {
  SectionIndex,
  makeSectionTypeLookup,
  parseSectionsTsv,
  sectionKey,
} from '../../src/services/SectionIndex.ts';
import { makeStack, makeWorkspace } from './helpers.ts';

// ---------------------------------------------------------------- SectionIndex

test('实时索引：按 12 张注册表分类，artmo 全部为 art，全局段/其它段正确', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const idx = stack.sectionIndex;
  assert.equal(idx.size, 23 + 5);

  const typeOf = (file: 'rulesmo' | 'artmo', name: string): string | null => idx.get(file, name)?.type ?? null;
  assert.equal(typeOf('rulesmo', 'GAPOWR'), 'building');
  assert.equal(typeOf('rulesmo', 'E1'), 'infantry');
  assert.equal(typeOf('rulesmo', 'HTNK'), 'vehicle');
  assert.equal(typeOf('rulesmo', 'ORCA'), 'aircraft');
  assert.equal(typeOf('rulesmo', 'Cannon120'), 'weapon');
  assert.equal(typeOf('rulesmo', 'CannonShot'), 'projectile');
  assert.equal(typeOf('rulesmo', 'AP'), 'warhead');
  assert.equal(typeOf('rulesmo', 'General'), 'global');
  assert.equal(typeOf('rulesmo', 'DUP'), 'other');
  // SelfMade 没有注册，但带标记注释 → other + created 信息
  const selfMade = idx.get('rulesmo', 'SelfMade');
  assert.equal(selfMade?.type, 'other');
  assert.deepEqual(selfMade?.created, {
    createdAt: '2026-11-22 15:40:12',
    cloneFrom: 'HTNK',
    cn: '自制坦克',
    en: 'Self Tank',
  });
  // artmo 全部 art，且带标记的段也解析出 created
  assert.equal(typeOf('artmo', 'HTNK'), 'art');
  assert.equal(idx.get('artmo', 'SelfMade')?.type, 'art');
  assert.equal(idx.get('artmo', 'SelfMade')?.created?.cn, '自制坦克');

  // 输出顺序：rulesmo 按类型顺序在前，artmo 按行号在后
  const all = idx.all();
  assert.equal(all[0].type, 'building');
  assert.equal(all.findIndex((s) => s.file === 'artmo'), idx.size - 5);
  // 按类型统计
  const counts = idx.countByType();
  assert.equal(counts.vehicle, 2);
  assert.equal(counts.weapon, 3); // Cannon120 / Cannon120_P / GhostGun
  assert.equal(counts.art, 5);
  assert.equal(idx.createdSections().length, 2);
  assert.equal(idx.typeOf('rulesmo', 'HTNK'), 'vehicle');
  assert.equal(idx.typeOf('artmo', 'HTNK'), 'art');
});

test('名称映射：中文名/英文名/标签来自注入的映射，缺失为空', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const htnk = stack.sectionIndex.get('rulesmo', 'HTNK');
  assert.equal(htnk?.cn, '灰熊坦克');
  assert.equal(htnk?.en, 'Grizzly Tank');
  assert.equal(htnk?.label, 'NAME:HTNK');
  assert.equal(stack.sectionIndex.get('rulesmo', 'APOC')?.cn, '天启坦克');
  // 无映射的段：中文/英文/标签为空
  const ap = stack.sectionIndex.get('rulesmo', 'AP');
  assert.equal(ap?.cn, '');
  assert.equal(ap?.en, '');
  assert.equal(ap?.label, '');
});

test('搜索：注册名/中文名/英文名/标签子串，大小写不敏感，类型过滤，星标置顶', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const idx = stack.sectionIndex;

  const byName = idx.search('htnk');
  assert.equal(byName.total, 2, 'rulesmo 与 artmo 各有一个 HTNK');
  assert.equal(byName.items[0].meta.file, 'rulesmo');
  assert.equal(byName.items[0].matched, 'name');

  const byCn = idx.search('灰熊');
  assert.equal(byCn.total, 1);
  assert.equal(byCn.items[0].meta.name, 'HTNK');
  assert.equal(byCn.items[0].matched, 'cn');

  const byEn = idx.search('grizzly');
  assert.equal(byEn.total, 1);
  assert.equal(byEn.items[0].matched, 'en');

  const byLabel = idx.search('NAME:HTNK');
  assert.equal(byLabel.total, 1);
  assert.equal(byLabel.items[0].matched, 'label');

  const vehicles = idx.search('', { types: ['vehicle'] });
  assert.deepEqual(
    vehicles.items.map((i) => i.meta.name).sort(),
    ['APOC', 'HTNK'],
  );

  idx.setStars(new Set([sectionKey('rulesmo', 'HTNK')]));
  const starredResult = idx.search('');
  assert.equal(starredResult.items[0].meta.name, 'HTNK');
  assert.equal(starredResult.items[0].meta.starred, true);
  const starredOnly = idx.search('', { starredOnly: true });
  assert.equal(starredOnly.total, 1);
  idx.setStars(null);
  assert.equal(idx.search('', { starredOnly: true }).total, 0);

  // 分页
  const page = idx.search('', { limit: 5, offset: 2 });
  assert.equal(page.items.length, 5);
  assert.equal(page.limit, 5);
  assert.equal(page.offset, 2);
  assert.equal(page.total, 28);
});

test('parseSectionsTsv 解析 7 列，未知 file 跳过', () => {
  const entries = parseSectionsTsv(
    'file\ttype\tname\tcn\ten\tlabel\tline\nrulesmo\tbuilding\tNAFURY\t怒焰地雷\tDeployed\tNAME:NAFURY\t10\nartmo\tart\tX\t\t\t\t0\nunknown\tother\tY\t\t\t\t0\n',
  );
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0], {
    file: 'rulesmo',
    name: 'NAFURY',
    cn: '怒焰地雷',
    en: 'Deployed',
    label: 'NAME:NAFURY',
  });
  assert.equal(entries[1].file, 'artmo');
});

// ---------------------------------------------------------------- ReferenceIndex

test('引用索引：outgoing/incoming 解析规则字段，目标类型准确', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const refs = new ReferenceIndex({ typeLookup: makeSectionTypeLookup(stack.sectionIndex) });
  refs.build(stack.store.rules, stack.store.art);

  const outgoing = refs.outgoing('rulesmo', 'HTNK');
  const summary = outgoing.map((edge) => `${edge.field}->${edge.targetFile}:${edge.targetName}:${edge.targetType}`);
  assert.ok(summary.includes('Primary->rulesmo:Cannon120:weapon'));
  assert.ok(summary.includes('ElitePrimary->rulesmo:Cannon120_P:weapon'));
  assert.ok(summary.includes('Prerequisite->rulesmo:GAPOWR:building'));
  assert.ok(summary.includes('Image->artmo:HTNK:art'));
  assert.ok(outgoing.every((edge) => edge.targetName.length > 0));

  const incoming = refs.incoming('rulesmo', 'GAPOWR');
  assert.deepEqual(
    incoming.map((edge) => edge.targetName).sort(),
    ['APOC', 'GHOST', 'HTNK'],
  );
  assert.equal(incoming[0].direction, 'in');
  assert.equal(incoming[0].targetType, 'vehicle');

  const stats = refs.stats();
  assert.ok(stats.total > 0);
  assert.ok(stats.unresolved >= 1, 'Armor=flak 在 ArmorTypes 中注册但无同名段，应为未解析');
  const armorEdge = refs.outgoing('rulesmo', 'E1').find((edge) => edge.field === 'Armor');
  assert.ok(armorEdge);
  assert.equal(armorEdge?.resolved, false);
  assert.equal(armorEdge?.targetName, 'flak');
  assert.ok(stats.byTargetRegistry.some((entry) => entry.targetRegistry === 'WeaponTypes' && entry.total > 0));
});

test('引用索引：自引用、数值、none 不生成边；同一 (段,字段,目标) 去重', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const refs = new ReferenceIndex();
  refs.build(stack.store.rules, stack.store.art);
  const out = refs.outgoing('rulesmo', 'HTNK');
  assert.equal(out.filter((e) => e.targetName === 'HTNK' && e.targetFile === 'rulesmo' && e.field !== 'Image').length, 0);
  // incoming 只包含 resolved 边
  const incoming = refs.incoming('rulesmo', 'Cannon120');
  assert.ok(incoming.length >= 1);
  assert.ok(incoming.every((edge) => edge.resolved));
  // 默认规则表已内置
  assert.ok(DEFAULT_DEPENDENCY_RULES.length >= 20);
});

test('引用索引：支持注入自定义规则表', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const custom = new ReferenceIndex({
    rules: [{ fromField: 'Prerequisite', scope: 'unit', kind: 'section', targetRegistry: 'BuildingTypes', evidence: '测试' }],
  });
  custom.build(stack.store.rules, stack.store.art);
  assert.ok(custom.size > 0);
  assert.ok(custom.all().every((edge) => edge.field === 'Prerequisite'));
  const htnk = custom.outgoing('rulesmo', 'HTNK');
  assert.equal(htnk.length, 1);
  assert.equal(htnk[0].targetName, 'GAPOWR');
});

test('引用索引：空文档/单文档不崩溃', () => {
  const refs = new ReferenceIndex();
  refs.build(null, null);
  assert.equal(refs.size, 0);
  assert.deepEqual(refs.outgoing('rulesmo', 'X'), []);
  assert.deepEqual(refs.incoming('rulesmo', 'X'), []);
  const stats = refs.stats();
  assert.equal(stats.total, 0);
});
