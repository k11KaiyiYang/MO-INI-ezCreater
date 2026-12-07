/**
 * src/ini/document.ts —— 字节保真解析 / 编辑 / 原子保存 测试
 * 运行：node --disable-warning=ExperimentalWarning --test tests/backend/document.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  IniDocument,
  computeSha256,
  decodeIniBytes,
  parseKeyLine,
  parseSectionHeader,
  replaceKeyValue,
  splitIniLines,
  splitKeyValue,
} from '../../src/ini/document.ts';
import { ServiceError } from '../../src/ini/errors.ts';
import { readFixture, makeWorkspace } from './helpers.ts';

// ---------------------------------------------------------------- 加载 / 往返

test('加载后原样保存：fixture 字节不变（UTF-8 / CRLF / 末尾换行）', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  for (const filePath of [ws.rulesPath, ws.artPath]) {
    const before = fs.readFileSync(filePath);
    const doc = IniDocument.load(filePath);
    assert.equal(doc.encoding, 'utf8');
    assert.equal(doc.hasBom, false);
    assert.equal(doc.defaultEol, '\r\n');
    assert.equal(doc.endsWithNewline, true);
    assert.equal(doc.loadedHash, computeSha256(before));
    assert.ok(doc.toBytes().equals(before), '无编辑时 toBytes 必须与原文逐字节一致');
    const saved = doc.save();
    assert.equal(saved.skipped, true, '无变更保存应跳过');
    assert.ok(fs.readFileSync(filePath).equals(before));
  }
});

test('UTF-8 BOM 保留：加载识别 BOM，编辑保存后 BOM 仍在', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const body = Buffer.from('[A]\r\nK=1\r\n', 'utf8');
  const filePath = path.join(ws.dir, 'bom.ini');
  fs.writeFileSync(filePath, Buffer.concat([bom, body]));
  const doc = IniDocument.load(filePath);
  assert.equal(doc.hasBom, true);
  assert.equal(doc.encoding, 'utf8');
  assert.ok(doc.toBytes().equals(Buffer.concat([bom, body])));
  doc.setValue('A', 'K', '2');
  doc.save();
  const after = fs.readFileSync(filePath);
  assert.deepEqual([...after.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(after.subarray(3).toString('utf8'), '[A]\r\nK=2\r\n');
});

test('非 UTF-8 字节自动退回 Latin-1，且逐字节往返', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  // 0xFF 0xFE 不是合法 UTF-8
  const bytes = Buffer.from([0x5b, 0x41, 0x5d, 0x0d, 0x0a, 0x4b, 0x3d, 0x31, 0x0d, 0x0a, 0x3b, 0xff, 0xfe]);
  const filePath = path.join(ws.dir, 'latin1.ini');
  fs.writeFileSync(filePath, bytes);
  const doc = IniDocument.load(filePath);
  assert.equal(doc.encoding, 'latin1');
  assert.equal(doc.isUtf8Text, false);
  assert.ok(doc.toBytes().equals(bytes));
  doc.setValue('A', 'K', '9');
  doc.save();
  const after = IniDocument.load(filePath);
  assert.equal(after.encoding, 'latin1');
  assert.equal(after.getValue('A', 'K'), '9');
  assert.ok(after.toBytes().equals(fs.readFileSync(filePath)));
});

test('LF 换行 + 文件末尾无换行：往返保持，编辑后仍保持无末尾换行', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const filePath = path.join(ws.dir, 'lf.ini');
  const original = readFixture('lf-noeol.ini');
  fs.writeFileSync(filePath, original);
  const doc = IniDocument.load(filePath);
  assert.equal(doc.defaultEol, '\n');
  assert.equal(doc.endsWithNewline, false);
  assert.ok(doc.toBytes().equals(original));
  doc.setValue('A', 'K', '100');
  doc.save();
  const text = fs.readFileSync(filePath, 'utf8');
  assert.equal(text, '[A]\nK=100\n[B]\nK=2');
  assert.equal(text.endsWith('\n'), false);
});

test('空文件：可加载、不崩溃、往返为空', () => {
  const doc = IniDocument.fromBytes(Buffer.alloc(0), 'empty.ini');
  assert.equal(doc.lineCount, 0);
  assert.equal(doc.sections.length, 0);
  assert.equal(doc.endsWithNewline, false);
  assert.equal(doc.toBytes().length, 0);
});

test('混合换行（CRLF/LF/CR）逐行保留，新行使用占多数的风格', () => {
  const mixed = 'a=1\r\nb=2\nc=3\rd=4';
  const doc = IniDocument.fromBytes(Buffer.from(mixed, 'utf8'));
  assert.ok(doc.toBytes().equals(Buffer.from(mixed, 'utf8')));
  assert.equal(doc.defaultEol, '\r\n');
  assert.equal(doc.lineCount, 4);
  const split = splitIniLines('x\r\ny\r\nz');
  assert.deepEqual(split.lines, ['x', 'y', 'z']);
  assert.deepEqual(split.eols, ['\r\n', '\r\n', '']);
});

// ---------------------------------------------------------------- 解析规则

test('段头判定严格：] 后只允许空白或 ;/: 注释', () => {
  assert.equal(parseSectionHeader('[HTNK]'), 'HTNK');
  assert.equal(parseSectionHeader('  [HTNK] ; 注释'), 'HTNK');
  assert.equal(parseSectionHeader('[HTNK]: 说明'), 'HTNK');
  assert.equal(parseSectionHeader('[HTNK]junk'), null);
  assert.equal(parseSectionHeader('[]'), null);
  assert.equal(parseSectionHeader('; [HTNK]'), null);
  assert.equal(parseSectionHeader('KEY=1'), null);
});

test('键行判定与键值拆分：保留缩进/行尾注释', () => {
  assert.equal(parseKeyLine('Key=1'), 'Key');
  assert.equal(parseKeyLine('  Key = 1 ; c'), 'Key');
  assert.equal(parseKeyLine('; Key=1'), null);
  assert.equal(parseKeyLine('=1'), null);
  assert.equal(parseKeyLine(''), null);
  const parts = splitKeyValue('  Key  =  value  ; 行尾注释');
  assert.equal(parts.left, '  Key  ');
  assert.equal(parts.lead, '  ');
  assert.equal(parts.value, 'value');
  assert.equal(parts.pad, '  ');
  assert.equal(parts.comment, '; 行尾注释');
  assert.equal(replaceKeyValue('  Key  =  value  ; 注释', '新值'), '  Key  =  新值  ; 注释');
  assert.equal(replaceKeyValue('Image=HTNK', 'NEW'), 'Image=NEW');
});

// ---------------------------------------------------------------- 编辑语义

test('SetValue 保留缩进/等号两侧空白/行尾注释；无变化不产生变更', () => {
  const doc = IniDocument.fromText('[S]\r\n  Key  =  old  ; 行尾注释\r\nOther=1\r\n', 'rulesmo.ini');
  doc.setValue('S', 'Key', 'new');
  assert.equal(doc.getRawLine(2), '  Key  =  new  ; 行尾注释');
  assert.equal(doc.getValue('S', 'Key'), 'new');
  assert.equal(doc.pendingChanges.length, 1);
  assert.equal(doc.pendingChanges[0].kind, '修改');
  assert.equal(doc.pendingChanges[0].line, 2);
  assert.equal(doc.pendingChanges[0].file, 'rulesmo');
  // 同值再设置：不产生新变更
  doc.setValue('S', 'Key', 'new');
  assert.equal(doc.pendingChanges.length, 1);
});

test('AddOrSetKey 追加到段内最后一个非空行之后', () => {
  const doc = IniDocument.fromText('[S]\r\nA=1\r\nB=2\r\n\r\n[T]\r\nC=3\r\n', 'rulesmo.ini');
  doc.addOrSetKey('S', 'C', '3');
  assert.equal(doc.getRawLine(4), 'C=3');
  assert.equal(doc.getKeyLine('S', 'C'), 4);
  assert.equal(doc.pendingChanges[0].kind, '新增');
  assert.equal(doc.pendingChanges[0].newValue, '3');
  // 已存在的键走 SetValue
  doc.addOrSetKey('S', 'A', '10');
  assert.equal(doc.getValue('S', 'A'), '10');
});

test('RemoveKey 删除段内所有同名键行，记录首个行号与最后旧值', () => {
  const doc = IniDocument.fromText('[DUP]\r\nMode=1\r\nOther=0\r\nMode=2\r\n', 'rulesmo.ini');
  assert.deepEqual(doc.getDuplicateKeys('DUP'), ['Mode']);
  doc.removeKey('DUP', 'mode');
  assert.equal(doc.getValue('DUP', 'Mode'), null);
  assert.equal(doc.lineCount, 2);
  const change = doc.pendingChanges[0];
  assert.equal(change.kind, '删除');
  assert.equal(change.line, 2);
  assert.equal(change.oldValue, '2');
});

test('getKeyValues 同名键后值覆盖前值，行号取生效行', () => {
  const doc = IniDocument.fromText('[S]\r\nA=1\r\nB=2\r\nA=3\r\n', 'rulesmo.ini');
  const values = doc.getKeyValues('S');
  assert.deepEqual(
    values.map((v) => [v.key, v.value, v.line]),
    [
      ['A', '3', 4],
      ['B', '2', 3],
    ],
  );
});

test('AppendSection：前一行非空时自动补空行、返回段头行号、末尾换行', () => {
  const doc = IniDocument.fromText('[A]\r\nK=1\r\n', 'rulesmo.ini');
  const headerLine = doc.appendSection('B', ['X=1', 'Y=2']);
  assert.equal(headerLine, 4); // A(1) K=1(2) 空行(3) [B](4)
  assert.equal(doc.toText(), '[A]\r\nK=1\r\n\r\n[B]\r\nX=1\r\nY=2\r\n');
  assert.equal(doc.endsWithNewline, true);
  const change = doc.pendingChanges[0];
  assert.equal(change.kind, '新增段');
  assert.equal(change.section, 'B');
  assert.equal(change.newValue, '新建段');
  assert.equal(change.line, 4);
  // 重复段名拒绝
  assert.throws(() => doc.appendSection('b'), (err: unknown) => (err as ServiceError).code === 'CONFLICT');
});

test('AppendSectionText 解析含段头文本，去掉末尾空行', () => {
  const doc = IniDocument.fromText('[A]\r\nK=1\r\n', 'rulesmo.ini');
  doc.appendSectionText('[NEW]\r\n; [INI快速编辑器] 创建于：2026-11-22 15:40:12\r\nX=1\r\n');
  assert.equal(doc.getValue('NEW', 'X'), '1');
  assert.equal(doc.findSection('NEW')?.lines.length, 2);
});

test('AppendRegistration：编号=最大+1，沿用缩进/等号风格，行尾注释', () => {
  const doc = IniDocument.fromText('[VehicleTypes]\r\n  0 = HTNK\r\n  5 = APOC\r\n', 'rulesmo.ini');
  const id = doc.appendRegistration('VehicleTypes', 'NEWUNIT', '[INI快速编辑器] 中文名：新单位');
  assert.equal(id, 6);
  assert.equal(doc.getRawLine(4), '  6 = NEWUNIT ; [INI快速编辑器] 中文名：新单位');
  assert.equal(doc.getRegistrationLine('VehicleTypes', 'newunit'), 4);
  assert.ok(doc.isRegisteredName('NEWUNIT'));
  assert.equal(doc.findRegistryTable('APOC'), 'VehicleTypes');
  assert.equal(doc.maxRegistrationNumber('VehicleTypes'), 6);
  // 重名注册拒绝
  assert.throws(
    () => doc.appendRegistration('VehicleTypes', 'htnk'),
    (err: unknown) => (err as ServiceError).code === 'CONFLICT',
  );
  // 注册表不存在
  assert.throws(
    () => doc.appendRegistration('NoSuchTable', 'X'),
    (err: unknown) => (err as ServiceError).code === 'BAD_REQUEST',
  );
});

// ---------------------------------------------------------------- 标记注释

test('FindCreatedSections / GetCloneSource 解析段内标记', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const doc = IniDocument.load(ws.rulesPath);
  const created = doc.findCreatedSections();
  assert.equal(created.length, 1);
  const info = created[0];
  assert.equal(info.section, 'SelfMade');
  assert.equal(info.cloneFrom, 'HTNK');
  assert.equal(info.createdAt, '2026-11-22 15:40:12');
  assert.equal(info.cn, '自制坦克');
  assert.equal(info.en, 'Self Tank');
  assert.equal(info.line, doc.getSectionStartLine('SelfMade'));
  assert.equal(info.file, 'rulesmo');
  assert.equal(doc.getCloneSource('SelfMade'), 'HTNK');
  assert.equal(doc.getCloneSource('HTNK'), '');
});

test('标记注释支持一行多键与全角/半角冒号，兼容 来源：', () => {
  const doc = IniDocument.fromText(
    '[X]\r\n; [INI快速编辑器] 创建于: 2026-01-01 00:00:00 克隆自：BASE 中文名:测试 英文名：Test\r\nK=1\r\n',
    'artmo.ini',
  );
  const created = doc.findCreatedSections();
  assert.equal(created.length, 1);
  assert.equal(created[0].createdAt, '2026-01-01 00:00:00');
  assert.equal(created[0].cloneFrom, 'BASE');
  assert.equal(created[0].cn, '测试');
  assert.equal(created[0].en, 'Test');
});

// ---------------------------------------------------------------- 保存 / 原子写

test('Save 检测外部改动（STALE_FILE），不覆盖用户修改', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const doc = IniDocument.load(ws.rulesPath);
  doc.setValue('HTNK', 'Strength', '999');
  fs.writeFileSync(ws.rulesPath, Buffer.from('[General]\r\nName=外部修改\r\n', 'utf8'));
  assert.throws(
    () => doc.save(),
    (err: unknown) => (err as ServiceError).code === 'STALE_FILE',
  );
  assert.equal(IniDocument.load(ws.rulesPath).getValue('General', 'Name'), '外部修改');
});

test('Save 使用原子写：目录中不残留临时文件', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const doc = IniDocument.load(ws.rulesPath);
  doc.setValue('HTNK', 'Strength', '450');
  doc.save();
  const leftovers = fs.readdirSync(ws.dir).filter((name) => name.startsWith('.rulesmo.ini.tmp'));
  assert.deepEqual(leftovers, []);
});

test('decodeIniBytes 严格 UTF-8 判定 / 编码回写', () => {
  const utf8 = Buffer.from('中文 ; comment\r\n', 'utf8');
  const decoded = decodeIniBytes(utf8);
  assert.equal(decoded.encoding, 'utf8');
  assert.equal(decoded.hasBom, false);
  assert.equal(decoded.text, '中文 ; comment\r\n');
  const latin = decodeIniBytes(Buffer.from([0xc4, 0xe3, 0xba, 0xc3]));
  assert.equal(latin.encoding, 'latin1');
});

// ---------------------------------------------------------------- v1.10 成段删除 / 自建内容标记

test('removeSection：删除段头与正文，并记录删除日志', () => {
  const doc = IniDocument.fromText('[A]\r\nX=1\r\n\r\n[B]\r\nY=2\r\n\r\n[C]\r\nZ=3\r\n', 'rulesmo.ini');
  assert.equal(doc.removeSection('B'), true);
  assert.equal(doc.hasSection('B'), false);
  assert.equal(doc.getValue('C', 'Z'), '3');
  const change = doc.pendingChanges.find((item) => item.kind === '删除' && item.section === 'B');
  assert.ok(change);
  assert.equal(change?.key, '(整段)');
  assert.equal(change?.oldValue, '整段');
  assert.equal(doc.removeSection('NOPE'), false);
});

test('setSectionMarker：写入/替换/移除自建图标关键词', () => {
  const doc = IniDocument.fromText('[ART]\r\nCameoPCX=a.pcx\r\n\r\n[T]', 'artmo.ini');
  const prefix = '; [INI快速编辑器] 自建图标';
  assert.equal(doc.setSectionMarker('ART', prefix, `${prefix}：x.pcx`), true);
  assert.equal(doc.getSectionMarkerLine('ART', prefix), `${prefix}：x.pcx`);
  assert.equal(doc.setSectionMarker('ART', prefix, `${prefix}：y.pcx`), true);
  assert.equal(doc.getSectionMarkerLine('ART', prefix), `${prefix}：y.pcx`);
  assert.equal(doc.setSectionMarker('ART', prefix, null), true);
  assert.equal(doc.getSectionMarkerLine('ART', prefix), '');
});

test('setRegistrationMarker：追加/移除关键词后恢复原始注册行', () => {
  const original = '[VehicleTypes]\r\n172\t=\tPANTHER\r\n';
  const doc = IniDocument.fromText(original, 'rulesmo.ini');
  const prefix = '; [INI快速编辑器] 自建图标';
  assert.equal(doc.setRegistrationMarker('VehicleTypes', 'PANTHER', prefix, `${prefix}：p.pcx`), true);
  assert.match(doc.getRawLine(2), /自建图标：p\.pcx/);
  assert.equal(doc.setRegistrationMarker('VehicleTypes', 'PANTHER', prefix, null), true);
  assert.equal(doc.getRawLine(2), '172\t=\tPANTHER');
  assert.equal(doc.toText(), original);
});

test('removeRegistration：删除指定注册行（用于成段删除）', () => {
  const doc = IniDocument.fromText('[WeaponTypes]\r\n0=A\r\n1=B\r\n2=C\r\n', 'rulesmo.ini');
  const removed = doc.removeRegistration('WeaponTypes', 'b');
  assert.equal(removed?.line, 3);
  assert.equal(doc.getRegistrationLine('WeaponTypes', 'B'), -1);
  assert.equal(doc.getRegistrationLine('WeaponTypes', 'C'), 3);
  assert.equal(doc.removeRegistration('WeaponTypes', 'NOPE'), null);
});
