/**
 * src/selftest.ts —— 后端核心自测入口（backend-ini 作用域）
 *
 * 运行：
 *   node --disable-warning=ExperimentalWarning src/selftest.ts
 *
 * 特点：
 * - 零第三方依赖，只用 node 内置模块；
 * - 所有写操作都在系统临时目录里的 fixture 副本上进行，绝不触碰真实 ini/备份目录；
 * - 覆盖：字节保真往返（UTF-8/CRLF/LF/BOM/Latin-1/末尾换行）、编辑语义、备份命名与保留、
 *   变更日志 7 列格式、实时段索引、引用索引、变更集预览/保存、克隆（含深度克隆/标记注释）、
 *   导入/回滚、未知段处理；
 * - 输出 PASS / FAIL 计数，任一 FAIL 时退出码为 1。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { IniDocument, computeSha256 } from './ini/document.ts';
import { ServiceError } from './ini/errors.ts';
import { BackupService } from './services/BackupService.ts';
import { CHANGE_LOG_HEADER, ChangeLog } from './services/ChangeLog.ts';
import { FileStore } from './services/FileStore.ts';
import { SectionIndex, makeSectionTypeLookup, sectionKey } from './services/SectionIndex.ts';
import { ReferenceIndex } from './services/ReferenceIndex.ts';
import { EditService } from './services/EditService.ts';
import { CloneService } from './services/CloneService.ts';
import { ImportService } from './services/ImportService.ts';
import { RestoreService } from './services/RestoreService.ts';
import { formatDateTime } from './services/utils.ts';

// ============================================================================
// 迷你测试框架
// ============================================================================

class SelfTestError extends Error {}

function check(condition: unknown, message: string): void {
  if (!condition) throw new SelfTestError(message);
}

function eq(actual: unknown, expected: unknown, message: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new SelfTestError(`${message}（期望 ${e}，实际 ${a}）`);
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof ServiceError) return err.code;
    return `UNEXPECTED:${err instanceof Error ? err.message : String(err)}`;
  }
  return 'NO_ERROR';
}

const FIXTURES_DIR = path.resolve(import.meta.dirname, '..', 'tests', 'fixtures');

function readFixture(name: string): Buffer {
  return fs.readFileSync(path.join(FIXTURES_DIR, name));
}

// ============================================================================
// 临时工作区（fixtures 副本）
// ============================================================================

interface Workspace {
  dir: string;
  rulesPath: string;
  artPath: string;
  backupDir: string;
  officialDir: string;
  changelogPath: string;
  write(name: string, data: string | Buffer): string;
  cleanup(): void;
}

function createWorkspace(): Workspace {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ini-selftest-'));
  const rulesPath = path.join(dir, 'rulesmo.ini');
  const artPath = path.join(dir, 'artmo.ini');
  const backupDir = path.join(dir, '工具备份');
  const officialDir = path.join(dir, '原版ini文件备份');
  fs.writeFileSync(rulesPath, readFixture('rulesmo.ini'));
  fs.writeFileSync(artPath, readFixture('artmo.ini'));
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(officialDir, { recursive: true });
  fs.writeFileSync(path.join(officialDir, 'rulesmo.ini'), readFixture('rulesmo.ini'));
  fs.writeFileSync(path.join(officialDir, 'artmo.ini'), readFixture('artmo.ini'));
  return {
    dir,
    rulesPath,
    artPath,
    backupDir,
    officialDir,
    changelogPath: path.join(backupDir, '变更日志.tsv'),
    write(name: string, data: string | Buffer): string {
      const target = path.join(dir, name);
      fs.writeFileSync(target, data);
      return target;
    },
    cleanup(): void {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // 忽略临时目录清理失败
      }
    },
  };
}

function makeClock(): () => Date {
  let current = new Date('2026-01-02T03:04:05.678Z').getTime();
  return () => {
    const d = new Date(current);
    current += 1000;
    return d;
  };
}

interface Stack {
  store: FileStore;
  backup: BackupService;
  changeLog: ChangeLog;
  sectionIndex: SectionIndex;
}

function createStack(workspace: Workspace): Stack {
  const store = new FileStore({
    rulesPath: workspace.rulesPath,
    artPath: workspace.artPath,
    officialBackupDir: workspace.officialDir,
  });
  store.load();
  const backup = new BackupService({ backupDir: workspace.backupDir, retainCount: 50, now: makeClock() });
  const changeLog = new ChangeLog({ path: workspace.changelogPath, now: makeClock() });
  const sectionIndex = new SectionIndex({
    nameMap: [
      { file: 'rulesmo', name: 'HTNK', cn: '灰熊坦克', en: 'Grizzly Tank', label: 'NAME:HTNK' },
      { file: 'rulesmo', name: 'APOC', cn: '天启坦克', en: 'Apocalypse Tank', label: 'NAME:APOC' },
      { file: 'rulesmo', name: 'GAPOWR', cn: '电厂', en: 'Tesla Reactor', label: 'NAME:GAPOWR' },
    ],
  });
  sectionIndex.build(store.rules, store.art);
  return { store, backup, changeLog, sectionIndex };
}

// ============================================================================
// 测试用例
// ============================================================================

interface TestCase {
  name: string;
  run: () => void;
}

const tests: TestCase[] = [];
function test(name: string, run: () => void): void {
  tests.push({ name, run });
}

// ---------------------------------------------------------------- 字节保真

test('解析后原样保存：两个 fixture 的 SHA-256 不变', () => {
  const ws = createWorkspace();
  try {
    for (const filePath of [ws.rulesPath, ws.artPath]) {
      const before = fs.readFileSync(filePath);
      const doc = IniDocument.load(filePath);
      eq(doc.loadedHash, computeSha256(before), '加载 hash 应等于原文 hash');
      check(doc.toBytes().equals(before), '无编辑时 toBytes 应与原文逐字节一致');
      check(doc.save().skipped, '无变更保存应跳过');
      check(fs.readFileSync(filePath).equals(before), '跳过保存不应改动文件');
    }
  } finally {
    ws.cleanup();
  }
});

test('CRLF / 末尾换行 / 默认换行风格识别', () => {
  const ws = createWorkspace();
  try {
    const rules = IniDocument.load(ws.rulesPath);
    eq(rules.defaultEol, '\r\n', 'rulesmo 默认换行应为 CRLF');
    eq(rules.endsWithNewline, true, 'rulesmo 末尾应有换行');
    const noEolPath = ws.write('lf-noeol.ini', readFixture('lf-noeol.ini'));
    const lf = IniDocument.load(noEolPath);
    eq(lf.defaultEol, '\n', 'LF 文件默认换行应为 LF');
    eq(lf.endsWithNewline, false, 'LF 样本末尾不应有换行');
    check(lf.toBytes().equals(readFixture('lf-noeol.ini')), 'LF/无末尾换行必须逐字节往返');
    lf.setValue('A', 'K', '100');
    lf.save();
    check(fs.readFileSync(noEolPath, 'utf8') === '[A]\nK=100\n[B]\nK=2', '编辑后仍保持 LF 且末尾无换行');
  } finally {
    ws.cleanup();
  }
});

test('UTF-8 BOM 状态保留', () => {
  const ws = createWorkspace();
  try {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const filePath = ws.write('bom.ini', Buffer.concat([bom, Buffer.from('[A]\r\nK=1\r\n', 'utf8')]));
    const doc = IniDocument.load(filePath);
    check(doc.hasBom === true && doc.encoding === 'utf8', '应识别 UTF-8 BOM');
    doc.setValue('A', 'K', '2');
    doc.save();
    const bytes = fs.readFileSync(filePath);
    eq([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], '保存后 BOM 应保留');
    eq(bytes.subarray(3).toString('utf8'), '[A]\r\nK=2\r\n', 'BOM 之后内容应正确');
  } finally {
    ws.cleanup();
  }
});

test('非 UTF-8 字节退回 Latin-1 并逐字节往返', () => {
  const ws = createWorkspace();
  try {
    const bytes = Buffer.from([0x5b, 0x41, 0x5d, 0x0d, 0x0a, 0x4b, 0x3d, 0x31, 0x0d, 0x0a, 0x3b, 0xff]);
    const filePath = ws.write('latin1.ini', bytes);
    const doc = IniDocument.load(filePath);
    eq(doc.encoding, 'latin1', '非法 UTF-8 应退回 Latin-1');
    check(doc.toBytes().equals(bytes), 'Latin-1 必须逐字节往返');
  } finally {
    ws.cleanup();
  }
});

// ---------------------------------------------------------------- 编辑语义

test('SetValue 保留缩进/行尾注释；AddOrSetKey / RemoveKey 行号正确', () => {
  const doc = IniDocument.fromText('[S]\r\n  Key  =  old  ; 行尾注释\r\n[Other]\r\nA=1\r\n', 'rulesmo.ini');
  doc.setValue('S', 'Key', 'new');
  eq(doc.getRawLine(2), '  Key  =  new  ; 行尾注释', 'SetValue 应保留缩进与行尾注释');
  eq(doc.pendingChanges[0].line, 2, '变更记录行号应为 1-based');
  eq(doc.pendingChanges[0].kind, '修改', '变更类型应为修改');
  doc.addOrSetKey('S', 'C', '3');
  eq(doc.getKeyLine('S', 'C'), 3, '新增键应插入段内最后一个非空行之后');
  doc.removeKey('S', 'C');
  eq(doc.getKeyLine('S', 'C'), -1, 'RemoveKey 后键应消失');
  eq(codeOf(() => doc.setValue('不存在段', 'K', '1')), 'BAD_REQUEST', '段不存在应报 BAD_REQUEST');
});

test('AppendSection：空行分隔、段头行号、末尾换行、重复段拒绝', () => {
  const doc = IniDocument.fromText('[A]\r\nK=1\r\n', 'rulesmo.ini');
  const headerLine = doc.appendSection('B', ['X=1']);
  eq(headerLine, 4, '段头应在第 4 行');
  eq(doc.getValue('B', 'X'), '1', '新段键值应可读');
  eq(doc.toText(), '[A]\r\nK=1\r\n\r\n[B]\r\nX=1\r\n', '新段格式应与 v1 一致');
  eq(doc.pendingChanges[0].newValue, '新建段', '新增段日志新值应为「新建段」');
  eq(codeOf(() => doc.appendSection('b')), 'CONFLICT', '重复段名应报 CONFLICT');
});

test('AppendRegistration：编号=最大+1、样式沿用、行尾中文标记、重名拒绝', () => {
  const doc = IniDocument.fromText('[VehicleTypes]\r\n  0 = HTNK\r\n  1 = APOC\r\n', 'rulesmo.ini');
  const id = doc.appendRegistration('VehicleTypes', 'NEWUNIT', '[INI快速编辑器] 中文名：新单位 英文名：New Unit');
  eq(id, 2, '注册编号应为最大编号+1');
  eq(doc.getRawLine(4), '  2 = NEWUNIT ; [INI快速编辑器] 中文名：新单位 英文名：New Unit', '注册行应沿用缩进/等号风格并带标记');
  eq(doc.getRegistrationLine('VehicleTypes', 'newunit'), 4, '注册行行号应为 4');
  eq(codeOf(() => doc.appendRegistration('VehicleTypes', 'HTNK')), 'CONFLICT', '重名注册应报 CONFLICT');
});

test('标记注释：FindCreatedSections / GetCloneSource', () => {
  const ws = createWorkspace();
  try {
    const doc = IniDocument.load(ws.rulesPath);
    const created = doc.findCreatedSections();
    eq(created.length, 1, 'fixture 应有 1 个自建段');
    eq(created[0].section, 'SelfMade', '自建段名应为 SelfMade');
    eq(created[0].cloneFrom, 'HTNK', '克隆来源应为 HTNK');
    eq(created[0].cn, '自制坦克', '中文名应解析');
    eq(created[0].en, 'Self Tank', '英文名应解析');
    eq(doc.getCloneSource('SelfMade'), 'HTNK', 'GetCloneSource 应返回 HTNK');
  } finally {
    ws.cleanup();
  }
});

// ---------------------------------------------------------------- 备份 / 日志

test('备份命名：自动/手动/导入前/回滚前 + 只清理程序备份', () => {
  const ws = createWorkspace();
  try {
    const backup = new BackupService({ backupDir: ws.backupDir, retainCount: 3, now: makeClock() });
    const auto = backup.backupFile(ws.rulesPath, { kind: 'auto', note: '保存' });
    check(/^\d{8}-\d{6}-\d{3}_保存_rulesmo\.ini$/.test(auto.name), '自动备份命名应为 时间戳_说明_文件');
    eq(auto.reason, '保存', '自动备份说明应为「保存」');
    const manual = backup.backupFile(ws.artPath, { kind: 'manual', note: '玩家备注' });
    check(manual.name.endsWith('_玩家备注_artmo.ini'), '手动备份说明应为用户备注');
    const imported = backup.backupFile(ws.rulesPath, { kind: 'import' });
    check(/^\d{8}-\d{6}-\d{3}-导入前_rulesmo\.ini$/.test(imported.name), '导入前备份命名约定');
    const restored = backup.backupFile(ws.rulesPath, { kind: 'restore' });
    check(/^\d{8}-\d{6}-\d{3}-回滚前_rulesmo\.ini$/.test(restored.name), '回滚前备份命名约定');
    // 保留份数：已有 4 个（自动/手动/导入前/回滚前），再生成 4 个 → 共 8，保留 3
    fs.writeFileSync(path.join(ws.backupDir, 'my_rulesmo.ini'), 'user');
    for (let i = 0; i < 4; i++) backup.backupFile(ws.rulesPath, { kind: 'auto', note: '保存' });
    eq(backup.listBackups().length, 8, '清理前应有 8 个程序备份');
    eq(backup.prune(), 5, '应清理掉 5 个旧备份');
    eq(backup.listBackups().length, 3, '保留份数应为 3');
    check(fs.existsSync(path.join(ws.backupDir, 'my_rulesmo.ini')), '用户文件不能被清理');
  } finally {
    ws.cleanup();
  }
});

test('变更日志：7 列 / CRLF / UTF-8 无 BOM / 表头只写一次', () => {
  const ws = createWorkspace();
  try {
    const time = new Date('2026-01-02T03:04:05.678Z');
    const log = new ChangeLog({ path: ws.changelogPath, now: () => time });
    log.appendRecords([
      { file: 'rulesmo', fileName: 'rulesmo.ini', section: 'HTNK', key: 'Strength', oldValue: '400', newValue: '450', line: 37, kind: '修改' },
    ]);
    const bytes = fs.readFileSync(ws.changelogPath);
    check(bytes[0] !== 0xef, '变更日志不应带 BOM');
    const text = bytes.toString('utf8');
    const lines = text.split('\r\n');
    eq(lines[0], CHANGE_LOG_HEADER, '表头应为 7 列');
    eq(lines[1], `${formatDateTime(time)}\trulesmo.ini\tHTNK\tStrength\t400\t450\t37`, '日志行格式应正确');
    log.appendRecords([
      { file: 'artmo', fileName: 'artmo.ini', section: 'HTNK', key: 'CameoPCX', oldValue: 'a', newValue: 'b', line: 2, kind: '修改' },
    ]);
    eq(fs.readFileSync(ws.changelogPath, 'utf8').split(CHANGE_LOG_HEADER).length, 2, '表头只应出现一次');
  } finally {
    ws.cleanup();
  }
});

// ---------------------------------------------------------------- 索引

test('实时段索引：12 张注册表分类 + 中文名搜索 + 星标置顶', () => {
  const ws = createWorkspace();
  try {
    const stack = createStack(ws);
    const idx = stack.sectionIndex;
    eq(idx.get('rulesmo', 'HTNK')?.type, 'vehicle', 'HTNK 应为载具');
    eq(idx.get('rulesmo', 'GAPOWR')?.type, 'building', 'GAPOWR 应为建筑');
    eq(idx.get('rulesmo', 'E1')?.type, 'infantry', 'E1 应为步兵');
    eq(idx.get('rulesmo', 'Cannon120')?.type, 'weapon', 'Cannon120 应为武器');
    eq(idx.get('rulesmo', 'General')?.type, 'global', 'General 应为全局规则');
    eq(idx.get('rulesmo', 'SelfMade')?.type, 'other', '未注册的自建段应为 other');
    check(idx.get('rulesmo', 'SelfMade')?.created != null, '自建段应带 created 信息');
    eq(idx.get('artmo', 'HTNK')?.type, 'art', 'artmo 段应全部为 art');
    eq(idx.search('灰熊').total, 1, '中文名搜索应命中 HTNK');
    eq(idx.search('灰熊').items[0].meta.name, 'HTNK', '中文名搜索命中段名');
    idx.setStars(new Set([sectionKey('rulesmo', 'HTNK')]));
    eq(idx.search('').items[0].meta.name, 'HTNK', '星标段应置顶');
  } finally {
    ws.cleanup();
  }
});

test('引用索引：outgoing/incoming 与未解析依赖', () => {
  const ws = createWorkspace();
  try {
    const stack = createStack(ws);
    const refs = new ReferenceIndex({ typeLookup: makeSectionTypeLookup(stack.sectionIndex) });
    refs.build(stack.store.rules, stack.store.art);
    const outgoing = refs.outgoing('rulesmo', 'HTNK').map((edge) => `${edge.field}=${edge.targetName}`);
    check(outgoing.includes('Primary=Cannon120'), 'Primary 应解析到武器 Cannon120');
    check(outgoing.includes('Prerequisite=GAPOWR'), 'Prerequisite 应解析到建筑 GAPOWR');
    check(outgoing.includes('Image=HTNK'), 'Image 应跨文件解析到 artmo HTNK');
    const incoming = refs.incoming('rulesmo', 'GAPOWR').map((edge) => edge.targetName);
    eq(incoming.sort(), ['APOC', 'GHOST', 'HTNK'], 'GAPOWR 的入边应来自 3 个载具');
    check(refs.stats().unresolved >= 1, 'Armor=flak 应记为未解析依赖');
  } finally {
    ws.cleanup();
  }
});

// ---------------------------------------------------------------- 变更集

test('变更集预览 + 保存：备份、日志、SHA 校验、磁盘更新', () => {
  const ws = createWorkspace();
  try {
    const stack = createStack(ws);
    const edit = new EditService({ store: stack.store, backup: stack.backup, changeLog: stack.changeLog });
    const preview = edit.preview([
      { file: 'rulesmo', section: 'HTNK', key: 'Strength', value: '450' },
      { file: 'rulesmo', section: 'HTNK', key: 'UIName', value: null },
    ]);
    eq(preview.files[0].sections[0].changes.map((c) => c.action), ['modify', 'delete'], '预览应有 修改+删除');
    const result = edit.save({
      changes: [
        { file: 'rulesmo', section: 'HTNK', key: 'Strength', value: '450' },
        { file: 'rulesmo', section: 'HTNK', key: 'UIName', value: null },
      ],
      expectedSha: { rulesmo: stack.store.sha256('rulesmo'), artmo: stack.store.sha256('artmo') },
    });
    eq(result.backups.length, 1, '应产生 1 个自动备份');
    eq(result.changeLogRows, 2, '应写 2 条变更日志');
    eq(IniDocument.load(ws.rulesPath).getValue('HTNK', 'Strength'), '450', '磁盘内容应更新');
    eq(IniDocument.load(ws.rulesPath).getValue('HTNK', 'UIName'), null, '删除的键应消失');
    // sha 不一致 → STALE_FILE 且不覆盖
    const code = codeOf(() =>
      edit.save({
        changes: [{ file: 'rulesmo', section: 'HTNK', key: 'Strength', value: '1' }],
        expectedSha: { rulesmo: 'deadbeef' },
      }),
    );
    eq(code, 'STALE_FILE', 'sha 不一致应报 STALE_FILE');
    eq(IniDocument.load(ws.rulesPath).getValue('HTNK', 'Strength'), '450', 'STALE 时不能覆盖文件');
  } finally {
    ws.cleanup();
  }
});

test('未知段处理：修改不存在的段被跳过并 warning，不产生备份', () => {
  const ws = createWorkspace();
  try {
    const stack = createStack(ws);
    const edit = new EditService({ store: stack.store, backup: stack.backup, changeLog: stack.changeLog });
    const result = edit.save({ changes: [{ file: 'rulesmo', section: '不存在的段', key: 'K', value: '1' }] });
    eq(result.applied, 0, '未知段的修改应被跳过');
    eq(result.backups.length, 0, '没有实际变更不应备份');
    eq(result.warnings.length, 1, '应给出 warning');
  } finally {
    ws.cleanup();
  }
});

// ---------------------------------------------------------------- 克隆

test('克隆：注册行编号 / 标记注释 / 深度克隆武器弹头抛射体', () => {
  const ws = createWorkspace();
  try {
    const stack = createStack(ws);
    const clone = new CloneService({
      store: stack.store,
      backup: stack.backup,
      changeLog: stack.changeLog,
      sectionIndex: stack.sectionIndex,
    });
    const request = {
      base: { file: 'rulesmo' as const, name: 'HTNK' },
      newName: 'HTNK_X',
      cn: '测试坦克',
      en: 'Test Tank',
      options: { keepImage: true, keepUIName: true, deepWeapons: true, eliteWeapons: false },
      compareWith: null,
    };
    const preview = clone.preview(request);
    check(preview.registration.text.startsWith('2=HTNK_X ; [INI快速编辑器] 中文名：测试坦克'), '注册行应带中文标记');
    const result = clone.execute(request);
    eq(result.registration.id, 2, '单位注册编号应为 2');
    eq(result.created.length, 4, '应创建 1 个单位段 + 3 个深度克隆段');
    eq(result.backups.length, 1, '克隆应产生备份');
    const doc = IniDocument.load(ws.rulesPath);
    check(doc.hasSection('HTNK_X'), '新单位段应存在');
    eq(doc.getCloneSource('HTNK_X'), 'HTNK', '新段应记录克隆来源');
    check(doc.getValue('HTNK_X', 'Primary') === 'Cannon120M1', '武器引用应改指向克隆武器');
    eq(doc.getCloneSource('Cannon120M1'), 'Cannon120', '深度克隆武器段应存在且记录来源');
    check(doc.hasSection('CannonShotM1') && doc.hasSection('APM1'), '深度克隆应复制抛射体与弹头');
    eq(result.created[0].line, preview.newSections[0].line, '预览行号应等于实际落盘行号');
  } finally {
    ws.cleanup();
  }
});

// ---------------------------------------------------------------- 导入 / 回滚

test('导入：Inspect 识别 / 源=目标拒绝 / 覆盖后重载', () => {
  const ws = createWorkspace();
  try {
    const stack = createStack(ws);
    const importer = new ImportService({ store: stack.store, backup: stack.backup, changeLog: stack.changeLog });
    const source = ws.write(
      '待导入_rulesmo.ini',
      readFixture('rulesmo.ini').toString('utf8').replace('Name=测试规则', 'Name=导入规则'),
    );
    const inspect = importer.inspect(source);
    eq(inspect.detectedFile, 'rulesmo', '应按文件名识别为 rulesmo');
    check(inspect.sections > 0 && inspect.sha256.length === 64, 'Inspect 应返回段数与 sha256');
    eq(codeOf(() => importer.execute({ path: ws.rulesPath, target: 'rulesmo' })), 'CONFLICT', '源=目标应拒绝');
    eq(codeOf(() => importer.execute({ path: ws.write('空.ini', ''), target: 'rulesmo' })), 'INVALID_INI', '空文件应拒绝');
    const result = importer.execute({ path: source, target: 'rulesmo' });
    check(result.backup != null && /-导入前_rulesmo\.ini$/.test(result.backup.name), '导入前应备份当前文件');
    eq(stack.store.doc('rulesmo')?.getValue('General', 'Name'), '导入规则', '导入后内存文档应重新加载');
  } finally {
    ws.cleanup();
  }
});

test('回滚为原版：备份当前（-回滚前_）并恢复原版内容', () => {
  const ws = createWorkspace();
  try {
    const stack = createStack(ws);
    const importer = new ImportService({ store: stack.store, backup: stack.backup, changeLog: stack.changeLog });
    importer.execute({
      path: ws.write('改过的_rulesmo.ini', readFixture('rulesmo.ini').toString('utf8').replace('Name=测试规则', 'Name=被改')),
      target: 'rulesmo',
    });
    const restore = new RestoreService({ store: stack.store, backup: stack.backup, changeLog: stack.changeLog });
    const inspect = restore.inspect();
    check(inspect.every((item) => item.exists), '原版备份应存在');
    const result = restore.execute({ file: 'rulesmo' });
    eq(result.backups.length, 1, '回滚前应备份当前文件');
    check(/-回滚前_rulesmo\.ini$/.test(result.backups[0].name), '回滚前备份命名约定');
    eq(IniDocument.load(ws.rulesPath).getValue('General', 'Name'), '测试规则', '回滚后应为原版内容');
    const again = restore.execute({ file: 'rulesmo' });
    eq(again.backups.length, 0, '已与原版一致时无需回滚');
    check(again.warnings.length > 0, '已一致时应给出 warning');
  } finally {
    ws.cleanup();
  }
});

test('FileStore：两个 ini 加载 / 统计 / 重载', () => {
  const ws = createWorkspace();
  try {
    const stack = createStack(ws);
    const stats = stack.store.stats();
    eq(stats.length, 2, '应有 2 个文件');
    check(stats[0].exists && stats[0].lines > 0 && stats[0].sections > 0, 'rulesmo 统计应有效');
    eq(stats[0].sha256, stack.store.sha256('rulesmo'), 'FileStore sha256 应与磁盘一致');
    const oldDoc = stack.store.doc('rulesmo');
    stack.store.reload();
    check(stack.store.doc('rulesmo') !== oldDoc, 'reload 应重新解析出新文档');
  } finally {
    ws.cleanup();
  }
});

test('原子写：保存后目录内无临时文件残留', () => {
  const ws = createWorkspace();
  try {
    const doc = IniDocument.load(ws.rulesPath);
    doc.setValue('HTNK', 'Strength', '451');
    doc.save();
    const leftovers = fs.readdirSync(ws.dir).filter((name) => name.includes('.tmp-'));
    eq(leftovers, [], '不应残留临时文件');
  } finally {
    ws.cleanup();
  }
});

// ============================================================================
// 运行
// ============================================================================

let pass = 0;
let fail = 0;
const failures: { name: string; message: string }[] = [];

if (!fs.existsSync(FIXTURES_DIR)) {
  console.error(`找不到 fixture 目录：${FIXTURES_DIR}`);
  console.error('请先确认 tests/fixtures/rulesmo.ini、artmo.ini、lf-noeol.ini 存在。');
  process.exitCode = 1;
} else {
  console.log('INI 快速编辑器 v2 —— 后端核心自测');
  console.log(`fixture 目录：${FIXTURES_DIR}`);
  console.log('');
  for (const testCase of tests) {
    try {
      testCase.run();
      pass += 1;
      console.log(`[PASS] ${testCase.name}`);
    } catch (err) {
      fail += 1;
      const message = err instanceof Error ? err.message : String(err);
      failures.push({ name: testCase.name, message });
      console.log(`[FAIL] ${testCase.name}`);
      console.log(`       ${message}`);
    }
  }
  console.log('');
  console.log(`自测结果：通过 ${pass} 项，失败 ${fail} 项（共 ${tests.length} 项）`);
  if (fail > 0) {
    console.log('');
    for (const failure of failures) console.log(`  ✘ ${failure.name} —— ${failure.message}`);
    process.exitCode = 1;
  } else {
    console.log('全部通过。');
  }
}
