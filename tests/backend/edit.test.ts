/**
 * src/services/EditService.ts（变更集预览/保存）测试
 * 运行：node --disable-warning=ExperimentalWarning --test tests/backend/edit.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { IniDocument } from '../../src/ini/document.ts';
import { ServiceError } from '../../src/ini/errors.ts';
import { EditService } from '../../src/services/EditService.ts';
import { persistDirtyDocuments } from '../../src/services/persistence.ts';
import { makeStack, makeWorkspace } from './helpers.ts';

function makeEdit(stack: ReturnType<typeof makeStack>): EditService {
  return new EditService({ store: stack.store, backup: stack.backup, changeLog: stack.changeLog });
}

test('预览：按文件/段聚合 add/modify/delete，行号正确，不落盘', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const edit = makeEdit(stack);
  const before = fs.readFileSync(ws.rulesPath);
  const preview = edit.preview([
    { file: 'rulesmo', section: 'HTNK', key: 'Strength', value: '450' },
    { file: 'rulesmo', section: 'HTNK', key: '新键', value: '1' },
    { file: 'rulesmo', section: 'HTNK', key: 'UIName', value: null },
    { file: 'artmo', section: 'HTNK', key: 'CameoPCX', value: 'new.pcx' },
  ]);
  assert.ok(fs.readFileSync(ws.rulesPath).equals(before), '预览不能修改磁盘');
  assert.equal(preview.files.length, 2);
  assert.deepEqual(preview.warnings, []);
  const rules = preview.files[0];
  assert.equal(rules.file, 'rulesmo');
  const htnk = rules.sections[0];
  assert.equal(htnk.name, 'HTNK');
  assert.equal(htnk.exists, true);
  assert.equal(htnk.added, false);
  const actions = htnk.changes.map((c) => `${c.key}:${c.action}`);
  assert.deepEqual(actions, ['Strength:modify', '新键:add', 'UIName:delete']);
  const modify = htnk.changes[0];
  assert.equal(modify.oldValue, '400');
  assert.equal(modify.newValue, '450');
  assert.equal(modify.line, stack.store.requireDoc('rulesmo').getKeyLine('HTNK', 'Strength'));
  const add = htnk.changes[1];
  assert.equal(add.line, stack.store.requireDoc('rulesmo').getInsertLine('HTNK'));
  const del = htnk.changes[2];
  assert.equal(del.oldValue, 'NAME:HTNK');
  assert.equal(del.newValue, null);
  assert.equal(del.line, stack.store.requireDoc('rulesmo').getKeyLine('HTNK', 'UIName'));

  // 同值修改不产生变更
  const noChange = edit.preview([{ file: 'rulesmo', section: 'HTNK', key: 'Strength', value: '400' }]);
  assert.deepEqual(noChange.files, []);
  // 段不存在 → warning 且跳过
  const missing = edit.preview([{ file: 'rulesmo', section: 'NOPE', key: 'X', value: '1' }]);
  assert.equal(missing.warnings.length, 1);
  assert.ok(missing.warnings[0].includes('NOPE'));
});

test('预览：新段标记 added，已存在的新段给出 warning', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const edit = makeEdit(stack);
  const preview = edit.preview([], [
    { file: 'rulesmo', raw: '[新段A]\r\nK=1\r\n' },
    { file: 'rulesmo', raw: '[HTNK]\r\nK=1\r\n' },
  ]);
  const sections = preview.files[0].sections;
  const added = sections.find((s) => s.name === '新段A');
  assert.equal(added?.added, true);
  assert.equal(added?.exists, false);
  const existing = sections.find((s) => s.name === 'HTNK');
  assert.equal(existing?.added, false);
  assert.equal(existing?.exists, true);
  assert.ok(preview.warnings.some((w) => w.includes('HTNK') && w.includes('已存在')));
});

test('保存：应用变更 → 自动备份 → 变更日志 → 更新文档/FileStore', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const edit = makeEdit(stack);
  const expectedSha = { rulesmo: stack.store.sha256('rulesmo'), artmo: stack.store.sha256('artmo') };
  const result = edit.save({
    changes: [
      { file: 'rulesmo', section: 'HTNK', key: 'Strength', value: '450' },
      { file: 'rulesmo', section: 'HTNK', key: 'UIName', value: null },
      { file: 'artmo', section: 'HTNK', key: 'CameoPCX', value: 'new.pcx' },
    ],
    expectedSha,
  });
  assert.equal(result.applied, 3);
  assert.equal(result.backups.length, 2, '两个文件都被修改，各备份一次');
  for (const backup of result.backups) assert.match(backup.name, /_保存_.*\.ini$/);
  assert.equal(result.changeLogRows, 3);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.files.length, 2);

  // 磁盘内容已更新且可重新加载
  const rules = IniDocument.load(ws.rulesPath);
  assert.equal(rules.getValue('HTNK', 'Strength'), '450');
  assert.equal(rules.getValue('HTNK', 'UIName'), null);
  assert.equal(IniDocument.load(ws.artPath).getValue('HTNK', 'CameoPCX'), 'new.pcx');
  // 内存文档与磁盘一致（markSaved 更新 loadedHash）
  assert.equal(stack.store.doc('rulesmo')?.loadedHash, stack.store.sha256('rulesmo'));
  assert.equal(stack.store.doc('rulesmo')?.pendingChanges.length, 0);
  // 变更日志 7 列且含三条记录
  const logRows = fs.readFileSync(ws.changelogPath, 'utf8').split('\r\n').filter((line) => line.length > 0);
  assert.equal(logRows.length, 4); // 表头 + 3 行
  assert.ok(logRows[1].split('\t').length === 7);
  // 备份文件存在
  for (const backup of result.backups) assert.ok(fs.existsSync(backup.path));
});

test('保存：sha256 不一致拒绝（STALE_FILE），文件不被覆盖', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const edit = makeEdit(stack);
  const before = fs.readFileSync(ws.rulesPath).toString('hex');
  assert.throws(
    () =>
      edit.save({
        changes: [{ file: 'rulesmo', section: 'HTNK', key: 'Strength', value: '999' }],
        expectedSha: { rulesmo: 'deadbeef', artmo: stack.store.sha256('artmo') },
      }),
    (err: unknown) => (err as ServiceError).code === 'STALE_FILE',
  );
  assert.equal(fs.readFileSync(ws.rulesPath).toString('hex'), before);
  assert.equal(stack.store.doc('rulesmo')?.pendingChanges.length, 0, '校验失败不能留下内存变更');
  assert.equal(stack.backup.listBackups().length, 0, '校验失败不能产生备份');
});

test('保存：无变更不写盘不备份；段不存在的变更跳过并 warning', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const edit = makeEdit(stack);
  const noop = edit.save({ changes: [], expectedSha: { rulesmo: stack.store.sha256('rulesmo') } });
  assert.equal(noop.applied, 0);
  assert.equal(noop.backups.length, 0);
  assert.equal(noop.changeLogRows, 0);

  const skipped = edit.save({
    changes: [{ file: 'rulesmo', section: 'NOPE', key: 'X', value: '1' }],
    expectedSha: { rulesmo: stack.store.sha256('rulesmo') },
  });
  assert.equal(skipped.applied, 0);
  assert.equal(skipped.backups.length, 0);
  assert.equal(skipped.warnings.length, 1);
});

test('保存：支持一次性追加新段（newSections）', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const edit = makeEdit(stack);
  const result = edit.save({
    changes: [],
    newSections: [{ file: 'rulesmo', raw: '[新武器]\r\nDamage=10\r\nROF=5\r\n' }],
    expectedSha: { rulesmo: stack.store.sha256('rulesmo') },
  });
  assert.equal(result.applied, 1);
  assert.equal(result.changeLogRows, 1);
  const doc = IniDocument.load(ws.rulesPath);
  assert.equal(doc.getValue('新武器', 'Damage'), '10');
  const rows = fs.readFileSync(ws.changelogPath, 'utf8').split('\r\n').filter((l) => l.length > 0);
  assert.ok(rows[1].includes('新建段'));
});

test('保存：新段文本非法 → BAD_REQUEST，内存文档回滚（无半成品变更）', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const edit = makeEdit(stack);
  const shaBefore = stack.store.sha256('rulesmo');
  assert.throws(
    () =>
      edit.save({
        changes: [{ file: 'rulesmo', section: 'HTNK', key: 'Strength', value: '450' }],
        newSections: [{ file: 'rulesmo', raw: '这不是段头' }],
        expectedSha: { rulesmo: shaBefore },
      }),
    (err: unknown) => (err as ServiceError).code === 'BAD_REQUEST',
  );
  assert.equal(stack.store.sha256('rulesmo'), shaBefore);
  assert.equal(stack.store.doc('rulesmo')?.pendingChanges.length, 0);
  assert.equal(edit.save({ changes: [], expectedSha: { rulesmo: shaBefore } }).backups.length, 0);
});

test('persistDirtyDocuments：直接落盘并返回统计（底层工具）', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const stack = makeStack(ws);
  const doc = stack.store.requireDoc('rulesmo');
  doc.setValue('HTNK', 'Strength', '777');
  const result = persistDirtyDocuments(['rulesmo'], {
    store: stack.store,
    backup: stack.backup,
    changeLog: stack.changeLog,
    expectedSha: { rulesmo: stack.store.sha256('rulesmo') },
  });
  assert.equal(result.backups.length, 1);
  assert.equal(result.changeLogRows, 1);
  assert.equal(IniDocument.load(ws.rulesPath).getValue('HTNK', 'Strength'), '777');
});
