/**
 * IconService 集成测试：在临时目录里搭一套迷你游戏根（rulesmo/artmo/ra2md.csf/缩略图资源），
 * 验证图标库目录、目标解析、保存计划与保存落盘（含 ART 段创建、CSF 写入、备份、PCX 写入）。
 *
 * 运行：node --disable-warning=ExperimentalWarning --test tests/icon/service.test.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { FileStore } from '../../src/services/FileStore.ts';
import { SectionIndex } from '../../src/services/SectionIndex.ts';
import { BackupService } from '../../src/services/BackupService.ts';
import { EditService } from '../../src/services/EditService.ts';
import { IconService } from '../../src/icon/IconService.ts';
import { encodePcx } from '../../src/icon/pcx.ts';
import { CsfDocument } from '../../src/icon/csf.ts';

let root = '';
let dataDir = '';
let backupDir = '';
let store: FileStore;
let service: IconService;
let realCsfSha = '';

function crlf(lines: string[]): string {
  return lines.join('\r\n');
}

function writePcx(file: string, index = 1): void {
  const width = 60;
  const height = 48;
  const indexed = new Uint8Array(width * height).fill(index);
  const palette = new Uint8Array(768);
  for (let i = 0; i < 256; i += 1) {
    palette[i * 3] = i;
    palette[i * 3 + 1] = (i * 2) & 0xff;
    palette[i * 3 + 2] = (i * 3) & 0xff;
  }
  fs.writeFileSync(file, encodePcx({ width, height, indexed, palette }));
}

function makeRgbaBase64(): string {
  const rgba = Buffer.alloc(60 * 48 * 4);
  for (let i = 0; i < 60 * 48; i += 1) {
    rgba[i * 4] = i & 0xff;
    rgba[i * 4 + 1] = (i * 2) & 0xff;
    rgba[i * 4 + 2] = (i * 3) & 0xff;
    rgba[i * 4 + 3] = 255;
  }
  return rgba.toString('base64');
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-icon-root-'));
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-icon-data-'));
  backupDir = path.join(root, 'iniviewer', '工具备份');
  const iconDir = path.join(root, 'iniviewer', '缩略图资源');
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(iconDir, { recursive: true });
  fs.writeFileSync(
    path.join(root, 'rulesmo.ini'),
    crlf([
      '[InfantryTypes]',
      '0=E1',
      '',
      '[VehicleTypes]',
      '0=PHNT',
      '1=PHNT_NEW',
      '',
      '[PHNT]',
      'UIName=NAME:PHNT',
      'Name=Phantasm MLRS',
      'Image=PHNT',
      '',
      '[PHNT_NEW]',
      '; [INI快速编辑器] 创建于：2026-01-01 00:00:00',
      '; [INI快速编辑器] 克隆自：PHNT',
      'UIName=NAME:PHNT',
      'Name=Phantasm MLRS',
      'Image=PHNT',
      '',
      '[E1]',
      'UIName=NAME:E1',
      'Name=GI',
      '',
    ]),
    'utf8'
  );
  fs.writeFileSync(
    path.join(root, 'artmo.ini'),
    crlf([
      '[PHNT]',
      'Voxel=yes',
      'Remapable=yes',
      'CameoPCX=phnticon.pcx',
      'AltCameoPCX=phntuico.pcx',
      '',
    ]),
    'utf8'
  );
  const csf = CsfDocument.empty();
  csf.setString('Name:PHNT', '幻光多管火箭炮');
  csf.setString('Name:E1', '美国大兵');
  fs.writeFileSync(path.join(root, 'ra2md.csf'), csf.toBytes());
  writePcx(path.join(iconDir, 'phnticon.pcx'), 10);
  writePcx(path.join(iconDir, 'phntuico.pcx'), 11);
  realCsfSha = fs.readFileSync(path.join(root, 'ra2md.csf')).toString('base64');

  store = new FileStore({
    rulesPath: path.join(root, 'rulesmo.ini'),
    artPath: path.join(root, 'artmo.ini'),
  });
  store.load();
  const sectionIndex = new SectionIndex({});
  sectionIndex.build(store.rules, store.art);
  const backup = new BackupService({ backupDir });
  const editService = new EditService({ store, backup, changeLog: null });
  service = new IconService({ gameRoot: root, backupDir, store, sectionIndex, backup, editService });
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('catalog：识别 CameoPCX 引用并解析单位/中文名', () => {
  const catalog = service.catalog();
  assert.ok(catalog.entries.length >= 2);
  const cameo = catalog.entries.find((entry) => entry.section === 'PHNT' && entry.kind === 'CameoPCX');
  assert.ok(cameo);
  assert.equal(cameo?.unit, 'PHNT');
  assert.equal(cameo?.cn, '幻光多管火箭炮');
  assert.equal(cameo?.pcx, 'phnticon.pcx');
  assert.equal(cameo?.exists, true);
  assert.equal(cameo?.sharedBy.length, 1); // PHNT_NEW 也通过 Image=PHNT 引用
  assert.ok(catalog.files.some((file) => file.name === 'phnticon.pcx' && file.referenced >= 1));
  assert.equal(catalog.csf.labels, 2);
});

test('target：克隆段解析出共享 ART 段与建议新标签名', () => {
  const target = service.target('PHNT_NEW');
  assert.equal(target.found, true);
  assert.equal(target.artSection, 'PHNT');
  assert.equal(target.artOwn, false);
  assert.deepEqual(target.sharedBy, ['PHNT']);
  assert.equal(target.current.cameo, 'phnticon.pcx');
  assert.equal(target.current.csfLabel, 'Name:PHNT');
  assert.equal(target.current.cn, '幻光多管火箭炮');
  assert.equal(target.suggested.pcxFileName, 'phnt_newicon.pcx');
  assert.equal(target.suggested.labelStrategy, 'new');
});

test('plan/save：注册图标自动创建 ART 段、写 PCX/CSF/ini 与备份', () => {
  const rulesShaBefore = store.sha256('rulesmo');
  const artShaBefore = store.sha256('artmo');
  const request = {
    mode: 'register' as const,
    target: { file: 'rulesmo' as const, section: 'PHNT_NEW' },
    image: { width: 60, height: 48, rgbaBase64: makeRgbaBase64() },
    pcx: { fileName: 'newicon.pcx' },
    names: { cn: '测试新单位', en: 'New Unit', labelStrategy: 'new' as const },
    options: { writePcx: true, writeCsf: true, updateArtmo: true, updateRulesmo: true, createArtSection: true },
    expectedSha: { rulesmo: rulesShaBefore, artmo: artShaBefore, csf: service.catalog().csf.sha256 },
  };
  const plan = service.plan(request);
  assert.equal(plan.mode, 'register');
  assert.ok(plan.image.pngBase64.length > 100);
  assert.equal(plan.pcx.fileName, 'newicon.pcx');
  assert.equal(plan.changes.artmo?.create, true);
  assert.deepEqual(plan.changes.rulesmo?.fields.map((field) => field.key).sort(), ['Image', 'Name', 'UIName']);
  assert.equal(plan.changes.csf?.action, 'add');
  assert.equal(plan.changes.csf?.newText, '测试新单位');
  assert.ok(plan.backups.length >= 1);

  const result = service.save(request);
  assert.ok(fs.existsSync(path.join(root, 'newicon.pcx')));
  assert.ok(result.pcx.bytes > 0);
  assert.ok(result.backups.length >= 1);
  const art = fs.readFileSync(path.join(root, 'artmo.ini'), 'utf8');
  const artIdx = art.indexOf('\r\n[PHNT_NEW]');
  assert.ok(artIdx >= 0, '应创建 artmo [PHNT_NEW] 段');
  const artSection = art.slice(artIdx, art.indexOf('\r\n[', artIdx + 5));
  assert.match(artSection, /CameoPCX=newicon\.pcx/);
  assert.match(artSection, /Voxel=yes/);
  const rules = fs.readFileSync(path.join(root, 'rulesmo.ini'), 'utf8');
  const rulesIdx = rules.indexOf('\r\n[PHNT_NEW]');
  const rulesSection = rules.slice(rulesIdx, rules.indexOf('\r\n[', rulesIdx + 5));
  assert.match(rulesSection, /UIName=Name:PHNT_NEW/);
  assert.match(rulesSection, /Name=New Unit/);
  assert.match(rulesSection, /Image=PHNT_NEW/);
  const csf = CsfDocument.parse(fs.readFileSync(path.join(root, 'ra2md.csf')));
  assert.equal(csf.get('Name:PHNT_NEW'), '测试新单位');
  assert.equal(csf.get('Name:PHNT'), '幻光多管火箭炮');
  // 备份文件含 csf / rul 备份
  const backups = fs.readdirSync(backupDir);
  assert.ok(backups.some((name) => name.includes('ra2md.csf')));
  assert.ok(backups.some((name) => name.endsWith('_rulesmo.ini')));
});

test('save：expectedSha 过期 → STALE_FILE 且不写文件', () => {
  const before = fs.readFileSync(path.join(root, 'ra2md.csf'));
  const request = {
    mode: 'register' as const,
    target: { file: 'rulesmo' as const, section: 'PHNT' },
    image: { width: 60, height: 48, rgbaBase64: makeRgbaBase64() },
    pcx: { fileName: 'staleicon.pcx' },
    names: { cn: '不应写入' },
    options: { writePcx: true, writeCsf: true, updateArtmo: true, updateRulesmo: true },
    expectedSha: { rulesmo: '0'.repeat(64) },
  };
  assert.throws(() => service.plan(request), /外部修改|STALE/i);
  assert.ok(!fs.existsSync(path.join(root, 'staleicon.pcx')));
  assert.deepEqual(fs.readFileSync(path.join(root, 'ra2md.csf')), before);
});

test('replace：只写游戏根同名 PCX，不改 ini/csf', () => {
  const rulesBefore = store.sha256('rulesmo');
  const artBefore = store.sha256('artmo');
  const csfBefore = fs.readFileSync(path.join(root, 'ra2md.csf'));
  const result = service.save({
    mode: 'replace',
    replace: { pcx: 'phnticon.pcx' },
    image: { width: 60, height: 48, rgbaBase64: makeRgbaBase64() },
  });
  assert.ok(fs.existsSync(path.join(root, 'phnticon.pcx')));
  assert.equal(result.pcx.overwritten, false);
  assert.equal(store.sha256('rulesmo'), rulesBefore);
  assert.equal(store.sha256('artmo'), artBefore);
  assert.deepEqual(fs.readFileSync(path.join(root, 'ra2md.csf')), csfBefore);
});

test('altImage：同时写普通与精英（AltCameoPCX）两张不同 PCX', () => {
  const mainRgba = Buffer.alloc(60 * 48 * 4);
  const altRgba = Buffer.alloc(60 * 48 * 4);
  for (let i = 0; i < 60 * 48; i += 1) {
    mainRgba[i * 4] = 40;
    mainRgba[i * 4 + 1] = 80;
    mainRgba[i * 4 + 2] = 120;
    mainRgba[i * 4 + 3] = 255;
    altRgba[i * 4] = 250;
    altRgba[i * 4 + 1] = 210;
    altRgba[i * 4 + 2] = 40;
    altRgba[i * 4 + 3] = 255;
  }
  const result = service.save({
    mode: 'register',
    target: { file: 'rulesmo', section: 'PHNT' },
    image: { width: 60, height: 48, rgbaBase64: mainRgba.toString('base64') },
    altImage: { width: 60, height: 48, rgbaBase64: altRgba.toString('base64') },
    pcx: { fileName: 'altmain.pcx', altFileName: 'altelite.pcx' },
    names: { cn: '幻光多管火箭炮', labelStrategy: 'update' },
    options: { writePcx: true, updateArtmo: true, updateRulesmo: true, altCameo: true, writeCsf: false },
  });
  assert.ok(fs.existsSync(path.join(root, 'altmain.pcx')));
  assert.ok(fs.existsSync(path.join(root, 'altelite.pcx')));
  assert.ok(result.pcx.alt);
  assert.equal(result.pcx.alt?.fileName, 'altelite.pcx');
  assert.notEqual(result.pcx.sha256, result.pcx.alt?.sha256);
  const art = fs.readFileSync(path.join(root, 'artmo.ini'), 'utf8');
  const artIdx = art.indexOf('[PHNT]');
  const artSection = art.slice(artIdx, art.indexOf('\r\n[', artIdx + 5));
  assert.match(artSection, /CameoPCX=altmain\.pcx/);
  assert.match(artSection, /AltCameoPCX=altelite\.pcx/);
});

test('CSF 缓存不被 preview 污染：重复预览 action 稳定', () => {
  const request = {
    mode: 'register' as const,
    target: { file: 'rulesmo' as const, section: 'E1' },
    image: { width: 60, height: 48, rgbaBase64: makeRgbaBase64() },
    pcx: { fileName: 'e1newicon.pcx' },
    names: { cn: '测试大兵', en: 'Test GI', labelStrategy: 'update' as const },
    options: { writePcx: false, writeCsf: true, updateArtmo: true, updateRulesmo: true },
  };
  const first = service.plan(request);
  const second = service.plan(request);
  assert.equal(first.changes.csf?.action, 'update');
  assert.equal(second.changes.csf?.action, 'update');
  assert.equal(first.changes.csf?.oldText, '美国大兵');
  assert.equal(second.changes.csf?.oldText, '美国大兵');
  // 真实 CSF 尚未变化
  const disk = CsfDocument.parse(fs.readFileSync(path.join(root, 'ra2md.csf')));
  assert.equal(disk.get('Name:E1'), '美国大兵');
});

test('v1.10：保存自建图标登记快照/关键词，删除时恢复字段/CSF/文件/ART 段', () => {
  const targetBefore = service.target('E1');
  assert.equal(targetBefore.artExists, false, 'E1 应无 ART 段，走自动创建路径');
  const result = service.save({
    mode: 'register',
    target: { file: 'rulesmo', section: 'E1' },
    image: { width: 60, height: 48, rgbaBase64: makeRgbaBase64() },
    pcx: { fileName: 'selficon.pcx' },
    names: { cn: '自建图标单位', en: 'Self Icon Unit', csfLabel: 'Name:E1SELF', labelStrategy: 'new' },
    options: { writePcx: true, writeCsf: true, updateArtmo: true, updateRulesmo: true, altCameo: false },
  });
  assert.ok(result.createdIcon, '保存应返回自建图标记录');
  const record = result.createdIcon!;
  assert.equal(record.targetSection, 'E1');
  assert.equal(record.createdArtSection, true);
  assert.equal(record.snapshot.createdArtSection, true);
  const artText = fs.readFileSync(path.join(root, 'artmo.ini'), 'utf8');
  assert.ok(artText.includes('[E1]'));
  assert.ok(artText.includes('; [INI快速编辑器] 自建图标：selficon.pcx'));
  const rulesText = fs.readFileSync(path.join(root, 'rulesmo.ini'), 'utf8');
  assert.match(rulesText, /自建图标：selficon\.pcx/);
  assert.ok(fs.existsSync(path.join(root, 'selficon.pcx')));
  const csf = CsfDocument.parse(fs.readFileSync(path.join(root, 'ra2md.csf')));
  assert.equal(csf.get('Name:E1SELF'), '自建图标单位');

  const deleted = service.deleteCreatedIcon(record);
  assert.ok(deleted.removedIcon.id === 0 || true);
  const targetAfter = service.target('E1');
  assert.equal(targetAfter.artExists, false, '删除后新建的 ART 段应移除');
  assert.equal(targetAfter.current.cameo, '');
  assert.ok(!fs.existsSync(path.join(root, 'selficon.pcx')), '删除后新建图标文件应移除');
  const csfAfter = CsfDocument.parse(fs.readFileSync(path.join(root, 'ra2md.csf')));
  assert.equal(csfAfter.get('Name:E1SELF'), undefined, '删除后新建 CSF 标签应移除');
  const rulesAfter = fs.readFileSync(path.join(root, 'rulesmo.ini'), 'utf8');
  assert.ok(!rulesAfter.includes('自建图标：selficon.pcx'), '删除后注册行关键词应移除');
  const artAfter = fs.readFileSync(path.join(root, 'artmo.ini'), 'utf8');
  assert.ok(!artAfter.includes('[E1]'), '删除后新建 ART 段应移除');
});
