/**
 * src/services/FileStore.ts / ImportService.ts / RestoreService.ts 测试
 * 运行：node --disable-warning=ExperimentalWarning --test tests/backend/import-restore.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { IniDocument } from '../../src/ini/document.ts';
import { ServiceError } from '../../src/ini/errors.ts';
import { FileStore, type FileChangeReason } from '../../src/services/FileStore.ts';
import { ImportService } from '../../src/services/ImportService.ts';
import { RestoreService } from '../../src/services/RestoreService.ts';
import { readFixture, makeStack, makeWorkspace } from './helpers.ts';

function makeImport(stack: ReturnType<typeof makeStack>): ImportService {
  return new ImportService({ store: stack.store, backup: stack.backup, changeLog: stack.changeLog });
}

function makeRestore(stack: ReturnType<typeof makeStack>): RestoreService {
  return new RestoreService({ store: stack.store, backup: stack.backup, changeLog: stack.changeLog });
}

// ---------------------------------------------------------------- FileStore

test('FileStore：加载两个 ini、统计、sha256、reload、onChange 回调', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const events: string[] = [];
  const store = new FileStore({
    rulesPath: ws.rulesPath,
    artPath: ws.artPath,
    officialBackupDir: ws.officialDir,
    onChange: (file, reason: FileChangeReason) => events.push(`${file}:${reason}`),
  });
  const stats = store.load();
  assert.equal(stats.length, 2);
  assert.equal(stats[0].file, 'rulesmo');
  assert.equal(stats[0].exists, true);
  assert.ok(stats[0].bytes > 0);
  assert.ok(stats[0].lines > 0);
  assert.ok(stats[0].sections > 0);
  assert.equal(stats[0].sha256.length, 64);
  assert.equal(stats[1].file, 'artmo');
  assert.deepEqual(events.sort(), ['artmo:load', 'rulesmo:load']);
  assert.equal(store.rules?.fileId, 'rulesmo');
  assert.equal(store.art?.fileId, 'artmo');
  assert.equal(store.pathOf('rulesmo'), path.resolve(ws.rulesPath));
  assert.equal(store.originalPathOf('artmo'), path.join(path.resolve(ws.officialDir), 'artmo.ini'));
  assert.equal(store.fileOfPath('D:/x/artmo.ini'), 'artmo');
  assert.equal(store.fileOfPath('D:/x/other.ini'), null);
  assert.equal(store.loadedState('rulesmo')?.sha256, store.sha256('rulesmo'));

  // reload 后得到新文档对象
  const oldDoc = store.doc('rulesmo');
  store.reload();
  assert.notEqual(store.doc('rulesmo'), oldDoc);
  assert.equal(IniDocument.load(ws.rulesPath).loadedHash, store.sha256('rulesmo'));
});

test('FileStore：文件不存在时 exists=false 且 doc 为 null', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const store = new FileStore({
    rulesPath: path.join(ws.dir, '没有这个_rulesmo.ini'),
    artPath: path.join(ws.dir, '没有这个_artmo.ini'),
  });
  const stats = store.load();
  assert.equal(stats[0].exists, false);
  assert.equal(stats[0].lines, 0);
  assert.equal(store.doc('rulesmo'), null);
  assert.throws(
    () => store.requireDoc('rulesmo'),
    (err: unknown) => (err as ServiceError).code === 'NOT_FOUND',
  );
});

// ---------------------------------------------------------------- Import

test('导入 Inspect：识别文件名/内容，标出与当前一致，坏文件给 warning', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const service = makeImport(stack);

  // 按文件名识别
  const byName = ws.writeFile('新_rulesmo.ini', readFixture('rulesmo.ini'));
  const inspect1 = service.inspect(byName);
  assert.equal(inspect1.exists, true);
  assert.equal(inspect1.detectedFile, 'rulesmo');
  assert.equal(inspect1.sections, 23);
  assert.equal(inspect1.sha256.length, 64);
  assert.equal(inspect1.sameAsCurrent, true);
  assert.ok(inspect1.warnings.some((w) => w.includes('完全一致')));

  // 文件名无法识别时按内容识别
  const contentOnly = ws.writeFile('unknown.ini', readFixture('rulesmo.ini'));
  assert.equal(service.inspect(contentOnly).detectedFile, 'rulesmo');

  // 空文件 / 无段文件
  const empty = ws.writeFile('empty.ini', '');
  const inspectEmpty = service.inspect(empty);
  assert.equal(inspectEmpty.exists, true);
  assert.equal(inspectEmpty.bytes, 0);
  assert.ok(inspectEmpty.warnings.some((w) => w.includes('为空')));
  const noSections = ws.writeFile('no-sections.ini', '; 只有注释\r\n');
  const inspectNoSections = service.inspect(noSections);
  assert.equal(inspectNoSections.sections, 0);
  assert.ok(inspectNoSections.warnings.some((w) => w.includes('没有任何 [段]')));

  // 不存在
  const missing = service.inspect(path.join(ws.dir, '不存在.ini'));
  assert.equal(missing.exists, false);
  assert.equal(missing.detectedFile, null);
  assert.ok(missing.warnings.length > 0);
});

test('导入执行：备份当前（-导入前_）→ 覆盖 → 变更日志 → 重新加载', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const service = makeImport(stack);
  const source = ws.writeFile(
    '导入源_rulesmo.ini',
    readFixture('rulesmo.ini').toString('utf8').replace('Name=测试规则', 'Name=导入后的规则'),
  );
  const expectedSha = { rulesmo: stack.store.sha256('rulesmo'), artmo: stack.store.sha256('artmo') };
  const result = service.execute({ path: source, target: 'rulesmo', expectedSha });
  assert.equal(result.detectedFile, 'rulesmo');
  assert.ok(result.backup);
  assert.match(result.backup!.name, /-导入前_rulesmo\.ini$/);
  assert.ok(fs.existsSync(result.backup!.path));
  assert.equal(result.changeLogRows, 1);
  assert.deepEqual(result.warnings, []);
  // 目标已被覆盖并重新加载
  assert.equal(IniDocument.load(ws.rulesPath).getValue('General', 'Name'), '导入后的规则');
  assert.equal(stack.store.doc('rulesmo')?.getValue('General', 'Name'), '导入后的规则');
  // 变更日志：导入占位行
  const logText = fs.readFileSync(ws.changelogPath, 'utf8');
  assert.ok(logText.includes('导入 INI'));
  assert.ok(logText.includes('来源='));
});

test('导入执行：源=目标拒绝、坏文件拒绝、sha 不一致拒绝', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const service = makeImport(stack);
  const sha = () => ({ rulesmo: stack.store.sha256('rulesmo'), artmo: stack.store.sha256('artmo') });
  assert.throws(
    () => service.execute({ path: ws.rulesPath, target: 'rulesmo', expectedSha: sha() }),
    (err: unknown) => (err as ServiceError).code === 'CONFLICT',
  );
  const empty = ws.writeFile('empty2.ini', '');
  assert.throws(
    () => service.execute({ path: empty, target: 'rulesmo', expectedSha: sha() }),
    (err: unknown) => (err as ServiceError).code === 'INVALID_INI',
  );
  const source = ws.writeFile('另一份_rulesmo.ini', readFixture('rulesmo.ini'));
  assert.throws(
    () => service.execute({ path: source, target: 'rulesmo', expectedSha: { rulesmo: 'deadbeef' } }),
    (err: unknown) => (err as ServiceError).code === 'STALE_FILE',
  );
  // 拒绝后原文件未被覆盖
  assert.equal(IniDocument.load(ws.rulesPath).getValue('General', 'Name'), '测试规则');
});

test('导入执行：内容识别与目标不一致时给出 warning 但仍按用户选择执行', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const service = makeImport(stack);
  const source = ws.writeFile('来源文件.ini', readFixture('rulesmo.ini'));
  const result = service.execute({ path: source, target: 'artmo' });
  assert.equal(result.detectedFile, 'rulesmo');
  assert.ok(result.warnings.some((w) => w.includes('看起来是 rulesmo')));
  assert.equal(stack.store.doc('artmo')?.getValue('General', 'Name'), '测试规则');
});

// ---------------------------------------------------------------- 回滚

test('回滚检查：两个原版备份都存在；当前文件与原版比较', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const restore = makeRestore(stack);
  const items = restore.inspect();
  assert.equal(items.length, 2);
  for (const item of items) {
    assert.equal(item.exists, true);
    assert.ok(item.bytes > 0);
    assert.equal(item.sameAsCurrent, true);
    assert.equal(item.sha256.length, 64);
  }
  // 修改当前后不再一致
  stack.store.requireDoc('rulesmo').setValue('General', 'Name', '改过了');
  stack.store.requireDoc('rulesmo').save();
  stack.store.reload();
  assert.equal(restore.inspect()[0].sameAsCurrent, false);
});

test('回滚执行：备份当前（-回滚前_）→ 恢复原版 → 变更日志', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const importService = makeImport(stack);
  const source = ws.writeFile(
    '改过的_rulesmo.ini',
    readFixture('rulesmo.ini').toString('utf8').replace('Name=测试规则', 'Name=被改过'),
  );
  importService.execute({ path: source, target: 'rulesmo' });
  assert.equal(stack.store.doc('rulesmo')?.getValue('General', 'Name'), '被改过');

  const restore = makeRestore(stack);
  const result = restore.execute({ file: 'rulesmo' });
  assert.equal(result.backups.length, 1);
  assert.match(result.backups[0].name, /-回滚前_rulesmo\.ini$/);
  assert.equal(result.changeLogRows, 1);
  assert.equal(IniDocument.load(ws.rulesPath).getValue('General', 'Name'), '测试规则');
  assert.equal(stack.store.doc('rulesmo')?.getValue('General', 'Name'), '测试规则');
  assert.ok(fs.readFileSync(ws.changelogPath, 'utf8').includes('回滚为原版'));

  // 已一致时再回滚：跳过并 warning
  const again = restore.execute({ file: 'rulesmo' });
  assert.equal(again.backups.length, 0);
  assert.ok(again.warnings.some((w) => w.includes('已与原版一致')));
});

test('回滚执行：both 回滚两个文件；缺少原版备份时跳过并 warning', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  // 先改两个文件
  stack.store.requireDoc('rulesmo').setValue('General', 'Name', 'R-修改');
  stack.store.requireDoc('rulesmo').save();
  stack.store.requireDoc('artmo').setValue('HTNK', 'CameoPCX', 'x.pcx');
  stack.store.requireDoc('artmo').save();
  stack.store.reload();
  const restore = makeRestore(stack);
  const result = restore.execute({ file: 'both' });
  assert.equal(result.backups.length, 2);
  assert.equal(result.changeLogRows, 2);
  assert.equal(IniDocument.load(ws.rulesPath).getValue('General', 'Name'), '测试规则');
  assert.equal(IniDocument.load(ws.artPath).getValue('HTNK', 'CameoPCX'), 'htnk.pcx');

  // 删除 artmo 原版备份后：跳过并 warning
  fs.rmSync(path.join(ws.officialDir, 'artmo.ini'));
  stack.store.requireDoc('artmo').setValue('HTNK', 'CameoPCX', 'y.pcx');
  stack.store.requireDoc('artmo').save();
  stack.store.reload();
  const missing = restore.execute({ file: 'artmo' });
  assert.equal(missing.backups.length, 0);
  assert.ok(missing.warnings.some((w) => w.includes('未找到原版备份文件')));
  assert.equal(IniDocument.load(ws.artPath).getValue('HTNK', 'CameoPCX'), 'y.pcx');
});

test('回滚执行：未配置原版备份目录时报错；validateOriginals 报告问题', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const noOfficial = new RestoreService({
    store: new FileStore({ rulesPath: ws.rulesPath, artPath: ws.artPath }),
    backup: stack.backup,
    changeLog: stack.changeLog,
  });
  assert.throws(
    () => noOfficial.execute({ file: 'rulesmo' }),
    (err: unknown) => (err as ServiceError).code === 'BAD_REQUEST',
  );
  fs.rmSync(path.join(ws.officialDir, 'rulesmo.ini'));
  const problems = makeRestore(stack).validateOriginals();
  assert.ok(problems.some((p) => p.file === 'rulesmo' && p.error.includes('不存在')));

  // 空的原版文件也被识别
  fs.writeFileSync(path.join(ws.officialDir, 'rulesmo.ini'), '');
  const problems2 = makeRestore(stack).validateOriginals();
  assert.ok(problems2.some((p) => p.file === 'rulesmo' && p.error.includes('为空')));
});
