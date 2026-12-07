#!/usr/bin/env node
/**
 * 前端独立调试服务器（不依赖后端）：静态服务 web/dist + 内置 mock API。
 *
 * 用途：后端尚未就绪或只想改前端样式时，双击运行：
 *   node tests/web/serve-dist.mjs --port 18777
 * 然后浏览器打开 http://127.0.0.1:18777/ ，可完整浏览全部页面与交互（写操作返回成功但不落盘）。
 * 也供 headless 浏览器截图/冒烟使用：
 *   msedge --headless=new --screenshot=shot.png --window-size=1600,1000 http://127.0.0.1:18777/
 */
import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const DIST = path.join(ROOT, 'web', 'dist');

const args = process.argv.slice(2);
const portIndex = args.indexOf('--port');
const PORT = portIndex >= 0 ? Number(args[portIndex + 1]) : 18777;

const now = new Date().toISOString();
const FAKE_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678abcdef';

/* ----------------------------- mock 数据 ----------------------------- */

function meta() {
  const rulesmo = { file: 'rulesmo', path: 'D:\\Mental Omega\\rulesmo.ini', exists: true, bytes: 1782345, lines: 51234, sections: 4735, sha256: FAKE_SHA, mtime: now };
  const artmo = { file: 'artmo', path: 'D:\\Mental Omega\\artmo.ini', exists: true, bytes: 923456, lines: 31234, sections: 4536, sha256: FAKE_SHA, mtime: now };
  return {
    appVersion: '1.10.0',
    nodeVersion: 'v24.16.0',
    port: PORT,
    gameRoot: 'D:\\Mental Omega',
    backupDir: 'D:\\Mental Omega\\iniviewer\\工具备份',
    officialBackupDir: 'D:\\Mental Omega\\iniviewer\\原版ini文件备份',
    dataDir: 'D:\\Mental Omega\\iniviewer\\INI快速编辑器\\data',
    dbPath: 'D:\\Mental Omega\\iniviewer\\INI快速编辑器\\data\\userdata.db',
    files: { rulesmo, artmo },
    kb: { generatedAt: now, fields: 2274, sections: 9271, paths: { json: 'data/kb/kb.json' } },
    reviewPending: 1812,
    warnings: ['知识库生成时间早于 ini 修改时间（示例提示，可关闭）'],
  };
}

const SECTIONS = [
  { file: 'rulesmo', type: 'vehicle', name: 'PANTHER', cn: '黑豹坦克', en: 'Panther Tank', label: 'NAME:PANTHER', line: 21106, starred: true, created: null },
  { file: 'rulesmo', type: 'building', name: 'GAPOWR', cn: '盟军电厂', en: 'Allied Power Plant', label: 'NAME:GAPOWR', line: 26357, starred: false, created: null },
  { file: 'rulesmo', type: 'infantry', name: 'E1', cn: '美国大兵', en: 'GI', label: 'NAME:E1', line: 1420, starred: false, created: null },
  { file: 'rulesmo', type: 'aircraft', name: 'ORCA', cn: '奥卡战机', en: 'Orca', label: 'NAME:ORCA', line: 1943, starred: false, created: null },
  { file: 'rulesmo', type: 'weapon', name: '120mm', cn: '120mm 炮', en: '120mm Cannon', label: 'NAME:120mm', line: 6910, starred: false, created: null },
  { file: 'rulesmo', type: 'warhead', name: 'AP', cn: '穿甲弹头', en: 'Armor Piercing', label: 'NAME:AP', line: 6171, starred: false, created: null },
  { file: 'rulesmo', type: 'superweapon', name: 'LightningStorm', cn: '闪电风暴', en: 'Lightning Storm', label: 'NAME:LightningStorm', line: 5200, starred: false, created: null },
  { file: 'artmo', type: 'art', name: 'PANTHER', cn: '黑豹坦克模型', en: 'Panther Art', label: 'NAME:PANTHER', line: 8800, starred: false, created: null },
  { file: 'artmo', type: 'animation', name: 'NAFURY', cn: '怒焰地雷动画', en: 'Fury Mine Anim', label: 'NAME:NAFURY', line: 22632, starred: false, created: null },
  { file: 'rulesmo', type: 'vehicle', name: 'PANTHER2', cn: '黑豹坦克改', en: 'Panther Mk II', label: 'NAME:PANTHER2', line: 51500, starred: false, created: { createdAt: '2026-11-25T14:02:11.000Z', cloneFrom: 'PANTHER', cn: '黑豹坦克改', en: 'Panther Mk II' } },
  // 克隆出的武器段：cn/en 为空（真实数据中常见），用于回归 appendChild(null) 崩溃
  { file: 'rulesmo', type: 'weapon', name: 'PANTHER2_M1', cn: '', en: '', label: '', line: 79640, starred: false, created: { createdAt: '2026-11-25T14:03:00.000Z', cloneFrom: '120mm', cn: '', en: '' } },
];

function searchMeta(item) {
  return item;
}

function searchResult(query, types) {
  const q = String(query || '').toLowerCase();
  const typeList = String(types || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const items = SECTIONS.filter((item) => {
    if (typeList.length > 0 && !typeList.includes(item.type)) return false;
    if (!q) return true;
    return [item.name, item.cn, item.en, item.label].join(' ').toLowerCase().includes(q);
  }).map((item) => ({ meta: item, matched: 'name' }));
  return { total: items.length, items, limit: 500, offset: 0 };
}

function fieldRow(key, value, line, extra = {}) {
  return {
    key,
    value,
    line,
    desc: extra.desc || '',
    defaultValue: extra.defaultValue || '',
    descFrom: extra.descFrom || 'tutorial',
    valueType: extra.valueType || { kind: 'string' },
    confidence: extra.confidence || { level: 'documented', score: 0.85 },
    source: extra.source || { kind: 'tutorial', chapter: '建造核心代码', file: 'iniviewer/教程内容/心灵终结3.3.6 ini 修改总纲.md' },
    applicability: extra.applicability || {},
    applicabilityState: extra.applicabilityState || { state: 'applicable', reason: '' },
    required: Boolean(extra.required),
    requiredNote: extra.requiredNote || '',
    dependencies: extra.dependencies || [],
  };
}

const PANTHER_VIEW = {
  meta: SECTIONS[0],
  keys: [
    { key: 'UIName', value: 'NAME:PANTHER', line: 21107 },
    { key: 'Owner', value: 'PsiCorps,Headquaters', line: 21108 },
    { key: 'Prerequisite', value: 'GAWEAP,GAPILE', line: 21109 },
    { key: 'Image', value: 'PANTHER', line: 21110 },
    { key: 'Weapon', value: '120mm', line: 21111 },
    { key: 'EliteWeapon', value: '120mmE', line: 21112 },
    { key: 'Speed', value: '6', line: 21113 },
    { key: 'Cost', value: '1200', line: 21114 },
    { key: 'Armor', value: 'heavy', line: 21115 },
    { key: 'Strength', value: '420', line: 21116 },
    { key: 'FooBarUnknown', value: '1', line: 21117 },
    { key: 'Speed', value: '7', line: 21118 },
  ],
  fields: [
    fieldRow('UIName', 'NAME:PANTHER', 21107, { desc: '单位显示名（CSF 键），决定游戏内中文/英文名。', defaultValue: '', valueType: { kind: 'string', targetRegistry: 'CSF' }, dependencies: [{ kind: 'csf', fromField: 'UIName', resolved: false }] }),
    fieldRow('Owner', 'PsiCorps,Headquaters', 21108, { desc: '指定单位的所属（不是所属方），不写时单位无法建造。', defaultValue: '', valueType: { kind: 'list', itemType: 'string' }, required: true, requiredNote: '不写时单位无法建造', dependencies: [{ kind: 'registry', fromField: 'Owner', targetRegistry: 'Countries', resolved: true, samples: ['PsiCorps'] }] }),
    fieldRow('Prerequisite', 'GAWEAP,GAPILE', 21109, { desc: '建造所需要的建筑。等号后留空意味着不需要任何建筑建造前提。', defaultValue: '', valueType: { kind: 'sectionRef', targetRegistry: 'BuildingTypes' }, dependencies: [{ kind: 'section', fromField: 'Prerequisite', targetRegistry: 'BuildingTypes', resolved: true, samples: ['GAWEAP', 'GAPILE'] }] }),
    fieldRow('Image', 'PANTHER', 21110, { desc: '使用哪个美术模型（artmo.ini 段名）。', defaultValue: '', valueType: { kind: 'sectionRef', targetRegistry: 'artmo' }, dependencies: [{ kind: 'section', fromField: 'Image', targetRegistry: 'artmo', resolved: true }] }),
    fieldRow('Weapon', '120mm', 21111, { desc: '主武器注册名。', valueType: { kind: 'sectionRef', targetRegistry: 'WeaponTypes' }, dependencies: [{ kind: 'section', fromField: 'Weapon', targetRegistry: 'WeaponTypes', resolved: true }] }),
    fieldRow('EliteWeapon', '120mmE', 21112, { desc: '精英武器注册名（_P 后缀）。', valueType: { kind: 'sectionRef', targetRegistry: 'WeaponTypes' }, dependencies: [{ kind: 'section', fromField: 'EliteWeapon', targetRegistry: 'WeaponTypes', resolved: false }] }),
    fieldRow('Speed', '6', 21113, { desc: '移动速度（数值越大越快）。', valueType: { kind: 'int', min: 1, max: 12 }, confidence: { level: 'observed', score: 0.55 } }),
    fieldRow('Cost', '1200', 21114, { desc: '建造成本。', defaultValue: '1000', valueType: { kind: 'int' } }),
    fieldRow('Armor', 'heavy', 21115, { desc: '护甲类型，决定受到各类弹头的伤害系数。', valueType: { kind: 'enum', values: ['none', 'light', 'medium', 'heavy'] } }),
    fieldRow('Strength', '420', 21116, { desc: '生命值。', valueType: { kind: 'int' } }),
    fieldRow('FooBarUnknown', '1', 21117, { desc: '', descFrom: 'none', valueType: { kind: 'unknown' }, confidence: { level: 'unknown', score: 0.1 }, source: { kind: 'derived' }, applicabilityState: { state: 'unknown', reason: '词典中未收录该字段' } }),
    fieldRow('Speed', '7', 21118, { desc: '移动速度（重复键）。', valueType: { kind: 'int' }, confidence: { level: 'observed', score: 0.55 } }),
  ],
  duplicateKeys: ['Speed'],
  missingRequired: [{ key: 'Owner', note: '不写时单位无法建造' }],
  outgoing: [
    { direction: 'out', field: 'Prerequisite', value: 'GAWEAP', targetFile: 'rulesmo', targetName: 'GAWEAP', targetType: 'building', resolved: true },
    { direction: 'out', field: 'Weapon', value: '120mm', targetFile: 'rulesmo', targetName: '120mm', targetType: 'weapon', resolved: true },
    { direction: 'out', field: 'EliteWeapon', value: '120mmE', targetFile: 'rulesmo', targetName: '120mmE', targetType: 'weapon', resolved: false },
    { direction: 'out', field: 'Image', value: 'PANTHER', targetFile: 'artmo', targetName: 'PANTHER', targetType: 'art', resolved: true },
  ],
  incoming: [
    { direction: 'in', field: 'Prerequisite', value: 'PANTHER', targetFile: 'rulesmo', targetName: 'PANTHER', targetType: 'vehicle', resolved: true },
    { direction: 'in', field: 'Spawns', value: 'PANTHER', targetFile: 'rulesmo', targetName: 'PANTHER', targetType: 'vehicle', resolved: true },
  ],
  raw: '[PANTHER]\nUIName=NAME:PANTHER\nOwner=PsiCorps,Headquaters\nPrerequisite=GAWEAP,GAPILE\nImage=PANTHER\nWeapon=120mm\nEliteWeapon=120mmE\nSpeed=6\nCost=1200\nArmor=heavy\nStrength=420\nFooBarUnknown=1\nSpeed=7\n',
  startLine: 21106,
  endLine: 21119,
  warnings: ['该段存在重复键：Speed（保存时会保留第一处修改，重复键需手工处理）'],
  unknownKeys: ['FooBarUnknown'],
};

function sectionView(file, name) {
  if (file === 'rulesmo' && name === 'PANTHER') return PANTHER_VIEW;
  const metaItem = SECTIONS.find((item) => item.file === file && item.name === name) || SECTIONS[0];
  return {
    meta: metaItem,
    keys: [{ key: 'UIName', value: `NAME:${metaItem.name}`, line: metaItem.line + 1 }],
    fields: [
      fieldRow('UIName', `NAME:${metaItem.name}`, metaItem.line + 1, { desc: '单位显示名（CSF 键）。' }),
      fieldRow('Name', metaItem.en, metaItem.line + 2, { desc: '英文名。' }),
    ],
    duplicateKeys: [],
    missingRequired: [],
    outgoing: [],
    incoming: [],
    raw: `[${metaItem.name}]\nUIName=NAME:${metaItem.name}\nName=${metaItem.en}\n`,
    startLine: metaItem.line,
    endLine: metaItem.line + 3,
    warnings: [],
    unknownKeys: [],
  };
}

function kbField(key, extra = {}) {
  return {
    scope: extra.scope || 'unit',
    key,
    desc: extra.desc || '示例字段说明。',
    example: extra.example || '',
    chapter: extra.chapter || '建造核心代码',
    defaultValue: extra.defaultValue || '',
    valueType: extra.valueType || { kind: 'string' },
    confidence: extra.confidence || { level: 'documented', score: 0.85 },
    source: { kind: 'tutorial', chapter: '建造核心代码' },
    applicability: extra.applicability || {},
    required: extra.required || '',
    requiredNote: extra.requiredNote || '',
    requirement:
      extra.requirement ||
      (extra.required === 'always'
        ? { kind: 'required', classes: ['building', 'infantry', 'vehicle', 'aircraft'], note: extra.requiredNote || '可建造单位必填' }
        : extra.required === 'aircraft'
          ? { kind: 'required', classes: ['aircraft'], note: extra.requiredNote || '飞行器必填' }
          : extra.required === 'ammo!=none'
            ? { kind: 'dependency', classes: [], dependency: { field: 'Ammo', condition: 'not-none' }, note: '依赖性必填' }
            : { kind: 'none', classes: [] }),
    dependencies: extra.dependencies || [],
    review: extra.review || { state: 'unreviewed' },
    stats: { occurrences: extra.occurrences || 42, sampleValues: ['GAPOWR', 'GAPILE'], sectionTypes: ['building', 'vehicle'] },
  };
}

const KB_FIELDS = [
  kbField('Owner', { required: 'always', requiredNote: '不写时单位无法建造', valueType: { kind: 'list', itemType: 'string' }, occurrences: 812, confidence: { level: 'documented', score: 0.9 } }),
  kbField('Prerequisite', { valueType: { kind: 'sectionRef', targetRegistry: 'BuildingTypes' }, occurrences: 631 }),
  kbField('UIName', { valueType: { kind: 'string' }, occurrences: 1540 }),
  kbField('Speed', { valueType: { kind: 'int', min: 1, max: 12 }, occurrences: 465, confidence: { level: 'observed', score: 0.55 } }),
  kbField('Cost', { valueType: { kind: 'int' }, occurrences: 1520 }),
  kbField('Image', { valueType: { kind: 'sectionRef', targetRegistry: 'artmo' }, occurrences: 720 }),
  kbField('Weapon', { valueType: { kind: 'sectionRef', targetRegistry: 'WeaponTypes' }, occurrences: 690 }),
  kbField('Armor', { valueType: { kind: 'enum', values: ['none', 'light', 'medium', 'heavy'] }, occurrences: 430 }),
  kbField('FooBarUnknown', { desc: '', review: { state: 'unreviewed' }, confidence: { level: 'unknown', score: 0.1 }, valueType: { kind: 'unknown' }, occurrences: 2 }),
  kbField('ImmuneToVeins', { desc: '自动收集字段，待补充说明。', confidence: { level: 'inferred', score: 0.32 }, occurrences: 87, review: { state: 'unreviewed' } }),
  kbField('CameoPCX', { scope: 'art', desc: '侧边栏图标文件名。', valueType: { kind: 'string' }, occurrences: 300, review: { state: 'approved' } }),
];

function kbStats() {
  return {
    schemaVersion: 3,
    generatedAt: now,
    generator: 'tools/build-kb.mjs',
    fields: 2274,
    sections: 9271,
    byScope: { unit: 822, art: 711, warhead: 414, sw: 165, weapon: 99, projectile: 44, particle: 19 },
    byValueType: { int: 900, enum: 300, string: 420, sectionRef: 210, bool: 120, list: 80, color: 40, unknown: 204 },
    byConfidence: { verified: 2, documented: 462, observed: 260, inferred: 1450, unknown: 100 },
    byRequirement: { none: 2242, required: 2, dependency: 1, forbidden: 29 },
    tutorialDoc: 'iniviewer/教程内容/心灵终结3.3.6 ini 修改总纲.md',
    officialBackupDir: 'iniviewer/原版ini文件备份',
    live: {
      sections: 9271,
      byType: { building: 1157, infantry: 151, vehicle: 366, aircraft: 52, weapon: 1069, projectile: 356, warhead: 733, superweapon: 135, animation: 187, art: 4536, global: 62, other: 467 },
      fieldsSeen: 18345,
      knownFieldKeys: 2090,
      unknownFieldKeys: 184,
      cnCoverage: 0.92,
      enCoverage: 0.87,
      fieldCoverage: 0.919,
      dependencyEdges: 12844,
      unresolvedDependencyEdges: 1633,
      duplicateKeys: 7,
    },
    review: { pending: 1812, approved: 462, edited: 12, deferred: 8, lowConfidence: 1550, missingDesc: 1812, missingDefault: 122, unknownType: 204 },
    topUnresolved: [
      { field: 'Image', targetRegistry: 'artmo', count: 312 },
      { field: 'Weapon', targetRegistry: 'WeaponTypes', count: 201 },
      { field: 'EliteWeapon', targetRegistry: 'WeaponTypes', count: 156 },
      { field: 'Prerequisite', targetRegistry: 'BuildingTypes', count: 98 },
      { field: 'Spawner', targetRegistry: 'AircraftTypes', count: 44 },
    ],
    topUnknownFields: [
      { scope: 'unit', key: 'ImmuneToVeins', count: 87 },
      { scope: 'unit', key: 'FooBarUnknown', count: 2 },
      { scope: 'art', key: 'PaletteOverride', count: 41 },
      { scope: 'weapon', key: 'BurstDelay', count: 12 },
    ],
  };
}

function reviewQueue(filter) {
  const all = [
    { scope: 'unit', key: 'ImmuneToVeins', desc: '自动收集字段，待补充说明。', confidence: { level: 'inferred', score: 0.32 }, valueType: { kind: 'unknown' }, occurrences: 87 },
    { scope: 'unit', key: 'FooBarUnknown', desc: '', confidence: { level: 'unknown', score: 0.1 }, valueType: { kind: 'unknown' }, occurrences: 2 },
    { scope: 'art', key: 'PaletteOverride', desc: '', confidence: { level: 'inferred', score: 0.35 }, valueType: { kind: 'enum', values: ['yes', 'no'] }, occurrences: 41 },
    { scope: 'weapon', key: 'BurstDelay', desc: '自动收集，待补充。', confidence: { level: 'inferred', score: 0.3 }, valueType: { kind: 'int' }, occurrences: 12 },
    { scope: 'unit', key: 'Speed', desc: '移动速度。', confidence: { level: 'observed', score: 0.55 }, valueType: { kind: 'int' }, occurrences: 465 },
  ];
  return { total: all.length, items: all.map((item) => kbField(item.key, { desc: item.desc, confidence: item.confidence, valueType: item.valueType, occurrences: item.occurrences, scope: item.scope })) };
}

const CREATED_SECTIONS = SECTIONS.filter((item) => item.created);
const CREATED_LINKS = [];
// v1.10 mock：补足 2~3 个自建段 + 挂载关系 + 自建图标
CREATED_SECTIONS.push(
  {
    file: 'rulesmo',
    type: 'building',
    name: 'GAPOWR2',
    cn: '盟军电厂改',
    en: 'Allied Power Plant Mk II',
    label: 'NAME:GAPOWR2',
    line: 51520,
    starred: false,
    created: { createdAt: '2026-11-27T13:20:00.000Z', cloneFrom: 'GAPOWR', cn: '盟军电厂改', en: 'Allied Power Plant Mk II' },
  },
  {
    file: 'rulesmo',
    type: 'weapon',
    name: '120mmX',
    cn: '120mm 改',
    en: '120mm X',
    label: 'NAME:120mmX',
    line: 51600,
    starred: false,
    created: { createdAt: '2026-11-27T13:21:00.000Z', cloneFrom: '120mm', cn: '120mm 改', en: '120mm X' },
  },
  {
    file: 'rulesmo',
    type: 'weapon',
    name: 'V3ROCKET2',
    cn: 'V3 火箭改',
    en: 'V3 Rocket Mk II',
    label: 'NAME:V3ROCKET2',
    line: 51620,
    starred: false,
    created: { createdAt: '2026-11-27T13:22:00.000Z', cloneFrom: 'V3ROCKET', cn: 'V3 火箭改', en: 'V3 Rocket Mk II' },
  }
);
CREATED_LINKS.push({
  childFile: 'rulesmo',
  childName: '120mmX',
  parentFile: 'rulesmo',
  parentName: 'GAPOWR2',
  createdAt: '2026-11-27T13:21:10.000Z',
});
const CREATED_ICONS = [
  {
    id: 1,
    targetFile: 'rulesmo',
    targetSection: 'PANTHER',
    mode: 'artmo',
    kind: 'CameoPCX',
    artSection: 'PANTHER',
    pcx: 'CAMEO_PANTHER.pcx',
    altPcx: 'CAMEO_PANTHERuico.pcx',
    cn: '圣骑士猎杀坦克',
    en: 'Paladin Tank Hunter',
    csfLabel: 'Name:PANTHER',
    createdArtSection: false,
    createdAt: '2026-11-28T10:00:00.000Z',
  },
  {
    id: 2,
    targetFile: 'rulesmo',
    targetSection: 'LightningStorm',
    mode: 'sidebar',
    kind: 'SidebarPCX',
    artSection: '',
    pcx: 'CAMEO_POWER.pcx',
    altPcx: '',
    cn: '闪电风暴',
    en: 'Lightning Storm',
    csfLabel: 'Name:LightningStorm',
    createdArtSection: false,
    createdAt: '2026-11-28T11:30:00.000Z',
  },
];
/** v1.10：记录最近一次 /api/created/delete 请求，供 smoke 断言 */
const MOCK_CREATED_DELETES = [];
const BACKUPS = [
  { name: '20261125-220501-123_保存修改_rulesmo.ini', path: 'D:\\Mental Omega\\iniviewer\\工具备份\\20261125-220501-123_保存修改_rulesmo.ini', bytes: 1780345, mtime: now, reason: '保存修改', file: 'rulesmo' },
  { name: '20261125-215533-002_手动备份_artmo.ini', path: 'D:\\Mental Omega\\iniviewer\\工具备份\\20261125-215533-002_手动备份_artmo.ini', bytes: 923300, mtime: now, reason: '手动备份', file: 'artmo' },
  { name: '20261125-210011-500_导入前_rulesmo.ini', path: 'D:\\Mental Omega\\iniviewer\\工具备份\\20261125-210011-500_导入前_rulesmo.ini', bytes: 1770000, mtime: now, reason: '导入前', file: 'rulesmo' },
];
const LOGS = Array.from({ length: 8 }).map((_, index) => ({
  ts: now,
  file: index % 2 === 0 ? 'rulesmo' : 'artmo',
  section: index % 2 === 0 ? 'PANTHER' : 'NAFURY',
  field: ['Speed', 'Cost', 'Weapon', 'UIName'][index % 4],
  oldValue: String(index),
  newValue: String(index + 1),
  line: 21106 + index,
}));

/* ----------------------------- 图标工坊 mock（v2.2） ----------------------------- */

const ICON_PATHS = {
  gameRoot: 'D:\\Mental Omega',
  resourceDir: 'D:\\Mental Omega\\iniviewer\\缩略图资源',
  csfPath: 'D:\\Mental Omega\\ra2md.csf',
  backupDir: 'D:\\Mental Omega\\iniviewer\\工具备份',
};
const ICON_CSF_SHA = 'c5f0a1b2c3d4e5f60718293a4b5c6d7e8f9012345678c5f0a1b2c3d4e5f60718';
const ICON_CSF_META = {
  path: ICON_PATHS.csfPath,
  exists: true,
  bytes: 123456,
  sha256: ICON_CSF_SHA,
  labels: 1280,
  strings: 1350,
  waveBlocks: 46,
  language: 'zh-CN',
};
const ICON_FILES = [
  { name: 'CAMEO_PANTHER.pcx', source: 'both', bytes: 3777, mtime: now, width: 60, height: 48, referenced: 1 },
  { name: 'CAMEO_POWER.pcx', source: 'resource', bytes: 3777, mtime: now, width: 60, height: 48, referenced: 1 },
  { name: 'ALT_NAFURY.pcx', source: 'resource', bytes: 3777, mtime: now, width: 60, height: 48, referenced: 1 },
  { name: 'CAMEO_HTNK.pcx', source: 'root', bytes: 3777, mtime: now, width: 60, height: 48, referenced: 2 },
];
const ICON_ENTRIES = [
  {
    kind: 'CameoPCX',
    file: 'artmo',
    section: 'PANTHER',
    type: 'vehicle',
    unit: 'PANTHER',
    cn: '圣骑士猎杀坦克',
    en: 'Paladin Tank Hunter',
    uiname: 'NAME:PANTHER',
    csfLabel: 'Name:PANTHER',
    csfText: '圣骑士猎杀坦克',
    pcx: 'CAMEO_PANTHER.pcx',
    source: 'both',
    exists: true,
    width: 60,
    height: 48,
    bytes: 3777,
    sharedBy: ['PANTHER'],
  },
  {
    kind: 'SidebarPCX',
    file: 'rulesmo',
    section: 'LightningStorm',
    type: 'superweapon',
    unit: 'LightningStorm',
    cn: '闪电风暴',
    en: 'Lightning Storm',
    uiname: 'NAME:LightningStorm',
    csfLabel: 'Name:LightningStorm',
    csfText: '闪电风暴',
    pcx: 'CAMEO_POWER.pcx',
    source: 'resource',
    exists: true,
    width: 60,
    height: 48,
    bytes: 3777,
    sharedBy: [],
  },
  {
    kind: 'AltCameoPCX',
    file: 'artmo',
    section: 'NAFURY',
    type: 'art',
    unit: '',
    cn: '怒焰地雷',
    en: 'Fury Mine',
    uiname: 'NAME:NAFURY',
    csfLabel: 'Name:NAFURY',
    csfText: '怒焰地雷',
    pcx: 'ALT_NAFURY.pcx',
    source: 'resource',
    exists: true,
    width: 60,
    height: 48,
    bytes: 3777,
    sharedBy: ['NAFURY'],
  },
  {
    kind: 'CameoPCX',
    file: 'artmo',
    section: 'HTNK',
    type: 'vehicle',
    unit: 'HTNK',
    cn: '磁能坦克',
    en: 'Tesla Tank',
    uiname: 'NAME:HTNK',
    csfLabel: 'Name:HTNK',
    csfText: '磁能坦克',
    pcx: 'CAMEO_HTNK.pcx',
    source: 'root',
    exists: true,
    width: 60,
    height: 48,
    bytes: 3777,
    sharedBy: ['HTNK', 'HTNK_TEST'],
  },
  {
    kind: 'CameoPCX',
    file: 'artmo',
    section: 'GHOST_UNIT',
    type: 'vehicle',
    unit: 'GHOST_UNIT',
    cn: '幽灵单位',
    en: 'Ghost Unit',
    uiname: 'NAME:GHOST',
    csfLabel: 'Name:GHOST',
    csfText: '幽灵单位',
    pcx: 'MISSING_GHOST.pcx',
    source: 'missing',
    exists: false,
    width: 0,
    height: 0,
    bytes: 0,
    sharedBy: [],
  },
];
const ICON_CSF_ITEMS = [
  { label: 'Name:PANTHER', text: '圣骑士猎杀坦克' },
  { label: 'Name:LightningStorm', text: '闪电风暴' },
  { label: 'Name:NAFURY', text: '怒焰地雷' },
  { label: 'Name:HTNK', text: '磁能坦克' },
  { label: 'Name:GHOST', text: '幽灵单位' },
  { label: 'Name:TEST_ICON', text: '测试图标' },
  { label: 'Name:Apocalypse', text: '天启坦克' },
  { label: 'Name:ZEP', text: '基洛夫空艇' },
  { label: 'NAME:GAPOWR', text: '盟军电厂' },
  { label: 'NAME:GAWEAP', text: '盟军战车工厂' },
];

function iconCatalog() {
  const referenced = ICON_ENTRIES.filter((entry) => entry.source !== 'missing').length;
  return {
    paths: ICON_PATHS,
    files: ICON_FILES,
    entries: ICON_ENTRIES,
    csf: ICON_CSF_META,
    stats: { files: ICON_FILES.length, entries: ICON_ENTRIES.length, referenced, missing: ICON_ENTRIES.length - referenced },
  };
}

/** 极简 PNG 生成（deflate + 逐行 filter=0），避免 mock 依赖二进制资源 */
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
let CRC_TABLE = null;
function crc32(buffer) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c;
    }
  }
  let crc = -1;
  for (let index = 0; index < buffer.length; index += 1) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buffer[index]) & 0xff];
  return (crc ^ -1) >>> 0;
}
function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}
function hslToRgb(hue, saturation, lightness) {
  const h = ((hue % 360) + 360) % 360;
  const s = Math.max(0, Math.min(1, saturation));
  const l = Math.max(0, Math.min(1, lightness));
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}
function iconPixel(seed, x, y) {
  let hash = 2166136261;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  const base = (hash >>> 0) % 360;
  const border = x < 3 || y < 3 || x > 56 || y > 44;
  const stripe = (x + y) % 12 < 5;
  const hue = base + x * 2 + y * 3;
  return hslToRgb(hue, border ? 0.85 : 0.7, border ? 0.24 : stripe ? 0.42 : 0.58);
}
const iconPngCache = new Map();
function makeIconPng(seed, scale = 1) {
  const cacheKey = `${seed}:${scale}`;
  if (iconPngCache.has(cacheKey)) return iconPngCache.get(cacheKey);
  const width = 60 * scale;
  const height = 48 * scale;
  const rowSize = width * 4 + 1;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowSize;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = iconPixel(seed, Math.floor(x / scale), Math.floor(y / scale));
      const offset = rowStart + 1 + x * 4;
      raw[offset] = r;
      raw[offset + 1] = g;
      raw[offset + 2] = b;
      raw[offset + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  iconPngCache.set(cacheKey, png);
  return png;
}

function iconTargetFor(sectionName) {
  const entry = ICON_ENTRIES.find((item) => item.section === sectionName || item.unit === sectionName);
  if (!entry) {
    return {
      found: false,
      file: 'rulesmo',
      section: sectionName,
      type: 'other',
      iconMode: 'artmo',
      artSection: '',
      artExists: false,
      artOwn: false,
      sharedBy: [],
      current: { cameo: '', altCameo: '', sidebarPcx: '', uiname: '', name: '', csfLabel: '', csfText: '', cn: '', en: '' },
      suggested: { pcxFileName: '', altPcxFileName: '', csfLabel: '', labelStrategy: 'new' },
      warnings: ['目标段未找到（mock 数据仅包含 PANTHER / LightningStorm / NAFURY / HTNK / GHOST_UNIT）'],
    };
  }
  const sidebarMode = entry.kind === 'SidebarPCX';
  const sharedBy = entry.sharedBy && entry.sharedBy.length ? entry.sharedBy : [entry.section];
  return {
    found: true,
    file: 'rulesmo',
    section: entry.unit || entry.section,
    type: entry.type,
    iconMode: sidebarMode ? 'sidebar' : 'artmo',
    artSection: sidebarMode ? '' : entry.section,
    artExists: !sidebarMode,
    artOwn: sharedBy.length <= 1,
    sharedBy,
    current: {
      cameo: entry.kind === 'CameoPCX' ? entry.pcx : '',
      altCameo: entry.kind === 'AltCameoPCX' ? entry.pcx : sidebarMode ? '' : altCameoFileName(entry.pcx || entry.section),
      sidebarPcx: entry.kind === 'SidebarPCX' ? entry.pcx : '',
      uiname: entry.uiname,
      name: entry.en,
      csfLabel: entry.csfLabel,
      csfText: entry.csfText,
      cn: entry.cn,
      en: entry.en,
    },
    suggested: {
      pcxFileName: `CAMEO_${entry.section}.pcx`,
      altPcxFileName: altCameoFileName(`CAMEO_${entry.section}.pcx`),
      csfLabel: `Name:${entry.section}`,
      labelStrategy: 'new',
    },
    warnings: sharedBy.length > 1 ? [`ART 段 [${entry.section}] 被 ${sharedBy.join('、')} 共享，更新 CameoPCX 会影响多个单位。`] : [],
  };
}

function joinRootPath(name) {
  return `${ICON_PATHS.gameRoot}\\${name}`;
}

function makeBackupInfo(fileName, reason, file) {
  return {
    name: `${fileName}_${reason}`,
    path: `${ICON_PATHS.backupDir}\\${fileName}`,
    bytes: 3777,
    mtime: now,
    reason,
    file,
  };
}

/** 主 PCX 文件名 → AltCameo 文件名（与后端派生规则一致：xxxicon.pcx → xxxuico.pcx） */
function altCameoFileName(mainName) {
  const name = String(mainName || '');
  if (/icon\.pcx$/i.test(name)) return name.replace(/icon\.pcx$/i, 'uico.pcx');
  if (/\.pcx$/i.test(name)) return name.replace(/\.pcx$/i, 'uico.pcx');
  return name;
}

/** 记录最近一次图标 preview/save 请求摘要，供 smoke 断言（不含大 base64） */
const MOCK_ICON_REQUESTS = { preview: null, save: null };

function summarizeIconRequest(body) {
  const altImage = body && body.altImage;
  return {
    mode: body.mode || '',
    hasAltImage: Boolean(altImage && altImage.rgbaBase64),
    altImage: altImage ? { width: altImage.width, height: altImage.height, length: String(altImage.rgbaBase64 || '').length } : null,
    imageLength: String((body.image && body.image.rgbaBase64) || '').length,
    options: body.options || null,
    names: body.names || null,
    pcx: body.pcx || null,
    replace: body.replace || null,
    target: body.target || null,
  };
}

/* ----------------------------- 字体与角标素材 mock（v2.2.3） ----------------------------- */

/**
 * 与真实后端一致：三类素材默认都“未导入”，即使 web/public 下仍留有开发用副本。
 * 冒烟测试通过「字体与角标素材」面板的 file input 导入真实文件（mock 只校验格式并记录）。
 */
const CAMEO_ASSET_KINDS = ['font-ch', 'font-en', 'badge'];
const CAMEO_ASSET_MAX_BYTES = 16 * 1024 * 1024;
/** kind → { fileName, originalName, buffer, bytes, sha256, importedAt, width?, height? } */
const CAMEO_ASSET_STATE = new Map();
/** 记录最近导入请求摘要（不含 base64），供 smoke 断言 */
const MOCK_CAMEO_IMPORTS = [];

function cameoAssetsStatus() {
  const assets = [];
  for (const kind of CAMEO_ASSET_KINDS) {
    const item = CAMEO_ASSET_STATE.get(kind);
    if (!item) continue;
    assets.push({
      kind,
      fileName: item.fileName,
      originalName: item.originalName,
      source: 'imported',
      bytes: item.bytes,
      sha256: item.sha256,
      importedAt: item.importedAt,
      ...(item.width ? { width: item.width, height: item.height } : {}),
    });
  }
  const missing = CAMEO_ASSET_KINDS.filter((kind) => !CAMEO_ASSET_STATE.has(kind));
  return { ready: missing.length === 0, missing, legacy: [], assets };
}

/** 解析 PNG IHDR 宽高（仅 badge 用；失败返回 null） */
function pngSize(buffer) {
  if (buffer.length < 24) return null;
  if (buffer[0] !== 137 || buffer[1] !== 80 || buffer[2] !== 78 || buffer[3] !== 71) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function importCameoAssetMock(body) {
  const kind = String(body.kind || '');
  if (!CAMEO_ASSET_KINDS.includes(kind)) return { code: 'BAD_REQUEST', message: `未知素材种类：${kind || '（空）'}` };
  const fileName = String(body.fileName || '').trim();
  if (!fileName) return { code: 'BAD_REQUEST', message: '缺少 fileName' };
  const dataBase64 = String(body.dataBase64 || '');
  if (!dataBase64) return { code: 'BAD_REQUEST', message: '缺少文件内容（dataBase64）' };
  let buffer;
  try {
    buffer = Buffer.from(dataBase64, 'base64');
  } catch {
    return { code: 'BAD_REQUEST', message: '文件内容不是合法 base64' };
  }
  if (buffer.length === 0) return { code: 'BAD_REQUEST', message: '文件内容为空' };
  if (buffer.length > CAMEO_ASSET_MAX_BYTES) return { code: 'BAD_REQUEST', message: '文件超过 16 MiB 限制' };
  if (kind === 'badge') {
    if (!pngSize(buffer)) return { code: 'BAD_REQUEST', message: '精英角标必须是 PNG 文件' };
  } else if (!buffer.toString('utf8', 0, Math.min(buffer.length, 400)).includes('STARTFONT')) {
    return { code: 'BAD_REQUEST', message: '点阵字体必须是 BDF 文件（缺少 STARTFONT）' };
  }
  const size = kind === 'badge' ? pngSize(buffer) : null;
  const item = {
    kind,
    fileName,
    originalName: fileName,
    buffer,
    bytes: buffer.length,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    importedAt: new Date().toISOString(),
    ...(size ? { width: size.width, height: size.height } : {}),
  };
  CAMEO_ASSET_STATE.set(kind, item);
  MOCK_CAMEO_IMPORTS.push({ kind, fileName, bytes: item.bytes, sha256: item.sha256 });
  return { status: cameoAssetsStatus() };
}

function buildIconPlan(body) {
  const mode = body.mode === 'register' ? 'register' : 'replace';
  const names = body.names || {};
  const options = body.options || {};
  const pcxName = mode === 'replace' ? String((body.replace && body.replace.pcx) || '') : String((body.pcx && body.pcx.fileName) || '');
  const existing = ICON_FILES.find((file) => file.name.toLowerCase() === pcxName.toLowerCase());
  const rootExists = Boolean(existing && (existing.source === 'root' || existing.source === 'both'));
  const target = mode === 'register' ? iconTargetFor(String((body.target && body.target.section) || '')) : undefined;
  const csfLabel = String(names.csfLabel || (target && target.suggested.csfLabel) || '');
  const cn = String(names.cn || '');
  const hasAltImage = Boolean(body.altImage && body.altImage.rgbaBase64);
  const altFileName = hasAltImage && mode === 'register' ? altCameoFileName(pcxName) : '';
  const altExisting = altFileName ? ICON_FILES.find((file) => file.name.toLowerCase() === altFileName.toLowerCase()) : undefined;
  const altRootExists = Boolean(altExisting && (altExisting.source === 'root' || altExisting.source === 'both'));
  const changes = {};
  if (target && target.found) {
    if (target.iconMode === 'artmo' && options.updateArtmo !== false) {
      changes.artmo = {
        section: target.artSection,
        create: !target.artExists,
        fields: [
          { key: 'CameoPCX', oldValue: target.current.cameo, newValue: pcxName },
          { key: 'AltCameoPCX', oldValue: target.current.altCameo, newValue: options.altCameo ? altFileName || target.suggested.altPcxFileName : '' },
        ],
      };
    }
    if (options.updateRulesmo !== false) {
      changes.rulesmo = {
        section: target.section,
        fields:
          target.iconMode === 'sidebar'
            ? [
                { key: 'SidebarPCX', oldValue: target.current.sidebarPcx, newValue: pcxName },
                { key: 'UIName', oldValue: target.current.uiname, newValue: csfLabel },
              ]
            : [{ key: 'UIName', oldValue: target.current.uiname, newValue: csfLabel }],
      };
    }
    if (options.writeCsf !== false) {
      changes.csf = {
        label: csfLabel,
        action: target.current.csfText && names.labelStrategy === 'update' ? 'update' : target.current.csfText ? 'update' : 'add',
        oldText: target.current.csfText,
        newText: cn,
        labelStrategy: names.labelStrategy === 'update' ? 'update' : 'new',
      };
    }
  }
  const backups = [];
  if (rootExists) backups.push(joinRootPath(pcxName));
  if (altRootExists) backups.push(joinRootPath(altFileName));
  if (mode === 'register') {
    backups.push(ICON_PATHS.csfPath);
    backups.push(joinRootPath('artmo.ini'));
    backups.push(joinRootPath('rulesmo.ini'));
  }
  const warnings = [];
  if (target && target.warnings.length) warnings.push(...target.warnings);
  if (target && target.iconMode === 'artmo' && !target.artOwn) warnings.push('该 ART 段被多个单位共享，建议新建独立 ART 段或确认影响范围。');
  if (hasAltImage && !altFileName) warnings.push('altImage 仅在注册模式下参与生成 AltCameoPCX。');
  return {
    mode,
    image: {
      width: 60,
      height: 48,
      colors: 46,
      bytes: 3777,
      pngBase64: makeIconPng(pcxName || 'preview', 1).toString('base64'),
      ...(hasAltImage ? { altPngBase64: makeIconPng(`${pcxName || 'preview'}:elite`, 1).toString('base64') } : {}),
    },
    pcx: {
      fileName: pcxName,
      path: joinRootPath(pcxName),
      exists: Boolean(existing),
      overwrite: rootExists,
      ...(altFileName
        ? {
            altFileName,
            altPath: joinRootPath(altFileName),
            altExists: Boolean(altExisting),
            altOverwrite: altRootExists,
          }
        : {}),
    },
    target,
    changes,
    backups,
    warnings,
  };
}

/* ----------------------------- HTTP ----------------------------- */

function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ ok: true, data }));
}
function fail(res, code, message, status = 400) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: false, error: { code, message } }));
}
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch {
        resolve({});
      }
    });
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const pathname = decodeURIComponent(url.pathname);
  try {
    if (pathname.startsWith('/api/')) {
      return await handleApi(req, res, url, pathname);
    }
    let filePath = path.join(DIST, pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, ''));
    if (!filePath.startsWith(DIST) || !existsSync(filePath) || statSync(filePath).isDirectory()) {
      filePath = path.join(DIST, 'index.html');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(readFileSync(filePath));
    return undefined;
  } catch (error) {
    console.error('[mock] 请求失败', pathname, error);
    return fail(res, 'INTERNAL', String(error), 500);
  }
});

async function handleApi(req, res, url, pathname) {
  const method = req.method || 'GET';
  if (method === 'GET') {
    if (pathname === '/api/health') return json(res, { ok: true, version: '1.10.0', node: process.version, uptimeMs: 1000 });
    if (pathname === '/api/meta') return json(res, meta());
    if (pathname === '/api/settings') return json(res, { gameRoot: 'D:\\Mental Omega', backupDir: 'D:\\Mental Omega\\iniviewer\\工具备份', retainCount: 50, port: PORT, autoOpenBrowser: true, lastOpenedTabs: '' });
    if (pathname === '/api/ui-state') {
      return json(res, {
        theme: 'dark',
        sidebarWidth: 330,
        route: 'editor',
        search: { q: '', types: [], starredOnly: false },
        editorTabs: [
          { file: 'rulesmo', name: 'PANTHER' },
          { file: 'rulesmo', name: 'GAPOWR' },
        ],
        activeTabId: 'rulesmo:PANTHER',
      });
    }
    if (pathname === '/api/stars') return json(res, { rulesmo: ['PANTHER'], artmo: [] });
    if (pathname === '/api/search') return json(res, searchResult(url.searchParams.get('q'), url.searchParams.get('types')));
    if (pathname.startsWith('/api/sections/')) {
      const parts = pathname.split('/');
      const file = parts[3] === 'artmo' ? 'artmo' : 'rulesmo';
      const name = parts.slice(4).join('/');
      if (name.endsWith('/raw')) {
        const view = sectionView(file, name.slice(0, -4));
        return json(res, { raw: view.raw });
      }
      return json(res, sectionView(file, name));
    }
    if (pathname.startsWith('/api/refs/')) {
      const view = PANTHER_VIEW;
      return json(res, { outgoing: view.outgoing, incoming: view.incoming });
    }
    if (pathname === '/api/created') return json(res, { items: CREATED_SECTIONS, icons: CREATED_ICONS });
    if (pathname === '/api/created/links') return json(res, { items: CREATED_LINKS });
    if (pathname === '/api/_mock/created-state') return json(res, { deletes: MOCK_CREATED_DELETES, icons: CREATED_ICONS, sections: CREATED_SECTIONS });
    if (pathname === '/api/kb/stats') return json(res, kbStats());
    if (pathname === '/api/kb/fields') {
      const q = String(url.searchParams.get('q') || '').toLowerCase();
      const scope = url.searchParams.get('scope') || '';
      let items = KB_FIELDS.filter((field) => (!scope || field.scope === scope) && (!q || field.key.toLowerCase().includes(q) || field.desc.includes(q)));
      const limit = Number(url.searchParams.get('limit') || 100);
      const offset = Number(url.searchParams.get('offset') || 0);
      return json(res, { total: items.length, items: items.slice(offset, offset + limit) });
    }
    if (pathname === '/api/kb/field') {
      const key = url.searchParams.get('key') || 'Owner';
      const field = KB_FIELDS.find((item) => item.key === key) || KB_FIELDS[0];
      return json(res, {
        field,
        history: [{ id: 1, ts: now, scope: field.scope, key: field.key, action: 'approve', before: '{}', after: '{}', note: '示例审核记录', reviewer: 'web' }],
        appliedIn: [
          { file: 'rulesmo', section: 'PANTHER', line: 21108 },
          { file: 'rulesmo', section: 'GAPOWR', line: 26360 },
        ],
      });
    }
    if (pathname === '/api/kb/review/queue') return json(res, reviewQueue(url.searchParams.get('filter')));
    if (pathname === '/api/kb/export-kb.tsv') {
      res.writeHead(200, { 'Content-Type': 'text/tab-separated-values; charset=utf-8' });
      res.end('scope\tkey\tdesc\ref\tchapter\tdefault\tonly_types\texclude_types\trequires_jumpjet\trequired\trequired_note\r\nunit\tOwner\t示例\tPsiCorps\t建造核心代码\t\t\t\t\talways\t不写时单位无法建造\r\n');
      return undefined;
    }
    if (pathname === '/api/kb/export-extended.json') return json(res, { schemaVersion: 3, fields: KB_FIELDS });
    if (pathname.startsWith('/api/clone/options/')) {
      const base = SECTIONS[0];
      return json(res, {
        base,
        suggested: { name: 'PANTHER2', cn: '黑豹坦克改', en: 'Panther Mk II' },
        registry: { file: 'rulesmo', name: 'VehicleTypes', nextId: 1941 },
        deep: { weapons: ['120mm'], projectiles: ['120mmP'], warheads: ['AP'], eliteWeapons: ['120mmE'] },
        compareCandidates: SECTIONS.filter((item) => item.type === 'vehicle'),
      });
    }
    if (pathname === '/api/backups') return json(res, { dir: 'D:\\Mental Omega\\iniviewer\\工具备份', retainCount: 50, total: BACKUPS.length, items: BACKUPS });
    if (pathname === '/api/log') return json(res, { total: LOGS.length, items: LOGS });
    if (pathname === '/api/log/export.tsv') {
      res.writeHead(200, { 'Content-Type': 'text/tab-separated-values; charset=utf-8' });
      res.end('时间\t文件\t段\t字段\t旧值\t新值\t行号\r\n');
      return undefined;
    }
    /* 图标工坊（v2.2，docs/API.md §10） */
    if (pathname === '/api/icons') return json(res, iconCatalog());
    if (pathname === '/api/icons/image') {
      const name = String(url.searchParams.get('name') || '');
      const scale = Math.max(1, Math.min(8, Number(url.searchParams.get('scale') || 1) || 1));
      const file = ICON_FILES.find((item) => item.name.toLowerCase() === name.toLowerCase());
      if (!file) return fail(res, 'NOT_FOUND', `图标文件不存在：${name || '（空）'}`, 404);
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      res.end(makeIconPng(name, scale));
      return undefined;
    }
    if (pathname === '/api/icons/csf') {
      const q = String(url.searchParams.get('q') || '').toLowerCase();
      const limit = Number(url.searchParams.get('limit') || 200);
      const offset = Number(url.searchParams.get('offset') || 0);
      const items = ICON_CSF_ITEMS.filter((item) => !q || item.label.toLowerCase().includes(q) || item.text.toLowerCase().includes(q));
      return json(res, { total: items.length, items: items.slice(offset, offset + limit), meta: ICON_CSF_META });
    }
    if (pathname === '/api/icons/target') {
      const file = String(url.searchParams.get('file') || 'rulesmo');
      const section = String(url.searchParams.get('section') || '');
      if (file !== 'rulesmo') return fail(res, 'BAD_REQUEST', '当前只支持 rulesmo 段（file=rulesmo）', 400);
      return json(res, iconTargetFor(section));
    }
    // v2.2.3：字体与角标素材（默认未导入；导入后返回真实字节）
    if (pathname === '/api/cameo-assets') return json(res, cameoAssetsStatus());
    if (pathname.startsWith('/api/cameo-assets/')) {
      const kind = pathname.slice('/api/cameo-assets/'.length);
      const item = CAMEO_ASSET_STATE.get(kind);
      if (!item) return fail(res, 'NOT_FOUND', `素材尚未导入：${kind}`, 404);
      res.writeHead(200, {
        'Content-Type': kind === 'badge' ? 'image/png' : 'application/octet-stream',
        'Cache-Control': 'no-store',
        'Content-Length': item.bytes,
      });
      res.end(item.buffer);
      return undefined;
    }
    // smoke 专用：读取素材导入记录
    if (pathname === '/api/_mock/cameo-assets-state') {
      return json(res, { imports: MOCK_CAMEO_IMPORTS, status: cameoAssetsStatus() });
    }
    // smoke 专用：读取最近一次 /api/icons/preview|save 的请求摘要（含是否带 altImage）
    if (pathname === '/api/_mock/icons-state') return json(res, MOCK_ICON_REQUESTS);
    return fail(res, 'NOT_FOUND', `mock 未实现：GET ${pathname}`, 404);
  }

  const body = await readBody(req);
  if (pathname === '/api/settings') return json(res, { ...(await Promise.resolve(body)), port: PORT });
  if (pathname === '/api/ui-state') return json(res, { saved: true });
  if (pathname === '/api/stars') return json(res, { file: body.file, name: body.name, starred: Boolean(body.starred) });
  if (pathname === '/api/reload') return json(res, { files: meta().files, sha256: { rulesmo: FAKE_SHA, artmo: FAKE_SHA } });
  if (pathname === '/api/preview') {
    const changes = Array.isArray(body.changes) ? body.changes : [];
    const sectionsByName = new Map();
    for (const change of changes) {
      if (!sectionsByName.has(change.section)) sectionsByName.set(change.section, []);
      sectionsByName.get(change.section).push({ key: change.key, oldValue: '6', newValue: change.value, line: 21113, action: change.value === null ? 'delete' : 'modify' });
    }
    return json(res, { files: [{ file: 'rulesmo', sections: Array.from(sectionsByName.entries()).map(([name, list]) => ({ name, exists: true, changes: list, added: false, removed: false })) }], warnings: [] });
  }
  if (pathname === '/api/save') return json(res, { files: [meta().files.rulesmo, meta().files.artmo], backups: [BACKUPS[0]], changeLogRows: 3, warnings: [] });
  if (pathname === '/api/clone/preview') {
    return json(res, {
      newSections: [{ file: 'rulesmo', name: body.newName, type: 'vehicle', raw: `[${body.newName}]\nUIName=NAME:PANTHER\nOwner=PsiCorps,Headquaters\nPrerequisite=GAWEAP,GAPILE\nImage=PANTHER\nWeapon=120mm\nSpeed=6\n`, line: 51500 }],
      registration: { file: 'rulesmo', registry: 'VehicleTypes', id: 1941, line: 1941, text: '1941=PANTHER2' },
      compare: { added: ['Prerequisite', 'Owner'], removed: [], changed: [{ key: 'Cost', base: '1200', compare: '1000' }] },
      warnings: [],
      conflicts: [],
    });
  }
  if (pathname === '/api/clone/execute') {
    const newName = String(body.newName || 'PANTHER2');
    return json(res, {
      files: [meta().files.rulesmo],
      backups: [BACKUPS[0]],
      created: [{ ...SECTIONS[0], name: newName, created: { createdAt: now, cloneFrom: 'PANTHER', cn: body.cn, en: body.en } }],
      registration: { file: 'rulesmo', registry: 'VehicleTypes', id: 1941, line: 1941, text: `1941=${newName}` },
      links: [
        { childFile: 'rulesmo', childName: `${newName}_W`, parentFile: 'rulesmo', parentName: newName, createdAt: now },
        { childFile: 'rulesmo', childName: `${newName}_WH`, parentFile: 'rulesmo', parentName: newName, createdAt: now },
      ],
      warnings: [],
    });
  }
  if (pathname === '/api/import/inspect') {
    const p = String(body.path || '');
    return json(res, { path: p, exists: true, fileName: p.split(/[\\/]/).pop() || 'rulesmo.ini', bytes: 1780345, lines: 51234, sections: 4735, sha256: FAKE_SHA, detectedFile: 'rulesmo', sameAsCurrent: false, warnings: [] });
  }
  if (pathname === '/api/import/execute') return json(res, { files: [meta().files.rulesmo, meta().files.artmo], backup: BACKUPS[0], detectedFile: 'rulesmo' });
  if (pathname === '/api/restore') return json(res, { files: [meta().files.rulesmo, meta().files.artmo], backups: [BACKUPS[2]] });
  if (pathname === '/api/backups') return json(res, BACKUPS[0]);
  if (pathname === '/api/kb/field/revert') {
    const field = KB_FIELDS.find((item) => item.key === body.key) || KB_FIELDS[0];
    return json(res, { field });
  }
  if (pathname === '/api/kb/field/decision') {
    const field = KB_FIELDS.find((item) => item.key === body.key) || KB_FIELDS[0];
    return json(res, { field, auditId: 2 });
  }
  if (pathname === '/api/kb/field') {
    const field = KB_FIELDS.find((item) => item.key === body.key) || KB_FIELDS[0];
    return json(res, { field: { ...field, ...(body.patch || {}) }, auditId: 2 });
  }
  if (pathname === '/api/created/links') {
    const child = body && body.child;
    const parent = body && body.parent;
    if (!child || !child.name) return fail(res, 'BAD_REQUEST', 'child.name 不能为空', 400);
    const idx = CREATED_LINKS.findIndex((item) => item.childName === child.name && item.childFile === child.file);
    if (!parent) {
      if (idx >= 0) CREATED_LINKS.splice(idx, 1);
      return json(res, { link: null, removed: idx >= 0 });
    }
    const link = { childFile: child.file, childName: child.name, parentFile: parent.file, parentName: parent.name, createdAt: now };
    if (idx >= 0) CREATED_LINKS[idx] = link;
    else CREATED_LINKS.push(link);
    return json(res, { link, removed: false });
  }
  if (pathname === '/api/kb/import-tsv') return json(res, { applied: 3, skipped: 1, errors: [] });
  /* 自建内容：成段/图标删除（v1.10） */
  if (pathname === '/api/created/delete') {
    const sections = Array.isArray(body.sections) ? body.sections : [];
    const iconIds = Array.isArray(body.iconIds) ? body.iconIds.map(Number) : [];
    const cascade = body.cascade !== false;
    MOCK_CREATED_DELETES.push({
      sections,
      iconIds,
      cascade,
      hasExpectedSha: Boolean(body.expectedSha && body.expectedSha.rulesmo),
      expectedSha: body.expectedSha || null,
      at: now,
    });
    const keyOf = (file, name) => `${file}:${String(name).toLowerCase()}`;
    const removeKeys = new Set(sections.map((item) => keyOf(item.file, item.name)));
    if (cascade) {
      let changed = true;
      while (changed) {
        changed = false;
        for (const link of CREATED_LINKS) {
          if (removeKeys.has(keyOf(link.parentFile, link.parentName)) && !removeKeys.has(keyOf(link.childFile, link.childName))) {
            removeKeys.add(keyOf(link.childFile, link.childName));
            changed = true;
          }
        }
      }
    }
    const removedSections = CREATED_SECTIONS.filter((item) => removeKeys.has(keyOf(item.file, item.name)));
    const removedIcons = CREATED_ICONS.filter((item) => iconIds.includes(item.id));
    const removedLinks = CREATED_LINKS.filter(
      (link) =>
        removeKeys.has(keyOf(link.parentFile, link.parentName)) ||
        removeKeys.has(keyOf(link.childFile, link.childName)) ||
        removedIcons.some((item) => item.targetSection === link.parentName)
    );
    for (let index = CREATED_SECTIONS.length - 1; index >= 0; index -= 1) {
      if (removeKeys.has(keyOf(CREATED_SECTIONS[index].file, CREATED_SECTIONS[index].name))) CREATED_SECTIONS.splice(index, 1);
    }
    for (let index = CREATED_ICONS.length - 1; index >= 0; index -= 1) {
      if (iconIds.includes(CREATED_ICONS[index].id)) CREATED_ICONS.splice(index, 1);
    }
    for (let index = CREATED_LINKS.length - 1; index >= 0; index -= 1) {
      if (removedLinks.includes(CREATED_LINKS[index])) CREATED_LINKS.splice(index, 1);
    }
    return json(res, {
      files: [meta().files.rulesmo, meta().files.artmo],
      backups: [BACKUPS[0]],
      removedSections,
      removedRegistrations: removedSections.map((item) => ({ file: item.file, table: 'VehicleTypes', name: item.name, line: item.line })),
      removedIcons,
      removedLinks,
      warnings: removedSections.length > 2 ? ['本次级联删除了多个段，已自动备份并记录日志'] : [],
    });
  }
  /* 图标工坊（v2.2） */
  if (pathname === '/api/icons/preview' || pathname === '/api/icons/save') {
    const image = body.image || {};
    if (!image.rgbaBase64) return fail(res, 'BAD_REQUEST', '缺少 image.rgbaBase64（请先在页面导入图片）', 400);
    if (body.mode === 'register' && !(body.target && body.target.section)) return fail(res, 'BAD_REQUEST', 'register 模式必须提供 target.section', 400);
    if (body.mode !== 'register' && !(body.replace && body.replace.pcx)) return fail(res, 'BAD_REQUEST', 'replace 模式必须提供 replace.pcx', 400);
    if (body.pcx && body.pcx.fileName && !/^[A-Za-z0-9_.-]+\.pcx$/.test(String(body.pcx.fileName))) {
      return fail(res, 'BAD_REQUEST', 'PCX 文件名不合法（mock 校验）', 400);
    }
    MOCK_ICON_REQUESTS[pathname.endsWith('/save') ? 'save' : 'preview'] = summarizeIconRequest(body);
    const plan = buildIconPlan(body);
    if (plan.mode === 'register' && plan.target && !plan.target.found) return fail(res, 'NOT_FOUND', `目标段不存在：${body.target.section}`, 404);
    if (pathname === '/api/icons/preview') return json(res, plan);
    const backups = plan.backups.slice(0, 4).map((backupPath, index) => ({
      name: String(backupPath).split(/[\\/]/).pop() || `backup-${index}.bak`,
      path: backupPath,
      bytes: 3777,
      mtime: now,
      reason: '图标保存前',
      file: null,
    }));
    return json(res, {
      files: [meta().files.rulesmo, meta().files.artmo],
      backups,
      pcx: {
        fileName: plan.pcx.fileName,
        path: plan.pcx.path,
        bytes: 3777,
        sha256: FAKE_SHA,
        overwritten: plan.pcx.overwrite,
        ...(plan.pcx.altFileName
          ? {
              alt: {
                fileName: plan.pcx.altFileName,
                path: plan.pcx.altPath,
                bytes: 3777,
                sha256: FAKE_SHA,
                overwritten: plan.pcx.altOverwrite,
              },
            }
          : {}),
      },
      csf: plan.changes.csf
        ? {
            path: ICON_PATHS.csfPath,
            bytes: 123500,
            sha256: ICON_CSF_SHA,
            label: plan.changes.csf.label,
            action: plan.changes.csf.action === 'update' ? 'update' : 'add',
          }
        : undefined,
      changes: plan.changes,
      warnings: plan.warnings,
      ...(plan.mode === 'register'
        ? {
            createdIcon: (() => {
              const createdIcon = {
                id: CREATED_ICONS.reduce((max, item) => Math.max(max, Number(item.id) || 0), 0) + 1,
                targetFile: 'rulesmo',
                targetSection: String((body.target && body.target.section) || plan.target?.section || ''),
                mode: plan.target && plan.target.iconMode === 'sidebar' ? 'sidebar' : 'artmo',
                kind: plan.target && plan.target.iconMode === 'sidebar' ? 'SidebarPCX' : plan.pcx.altFileName ? 'AltCameoPCX' : 'CameoPCX',
                artSection: String(plan.target?.artSection || ''),
                pcx: plan.pcx.fileName,
                altPcx: plan.pcx.altFileName || '',
                cn: String((body.names && body.names.cn) || plan.target?.current?.cn || ''),
                en: String((body.names && body.names.en) || plan.target?.current?.en || ''),
                csfLabel: String((body.names && body.names.csfLabel) || plan.target?.current?.csfLabel || ''),
                createdArtSection: Boolean(plan.target && !plan.target.artExists),
                createdAt: now,
              };
              CREATED_ICONS.push(createdIcon);
              return createdIcon;
            })(),
          }
        : {}),
    });
  }
  if (pathname === '/api/cameo-assets/import') {
    const result = importCameoAssetMock(body);
    if (result.code) return fail(res, result.code, result.message, 400);
    return json(res, result.status);
  }
  return fail(res, 'NOT_FOUND', `mock 未实现：${method} ${pathname}`, 404);
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock] 前端调试服务已启动：http://127.0.0.1:${PORT}/`);
  console.log('[mock] 静态目录：web/dist；API 为内置 mock，不会写任何真实文件。');
});
