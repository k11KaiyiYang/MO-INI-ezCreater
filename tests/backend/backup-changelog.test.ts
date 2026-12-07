/**
 * src/services/BackupService.ts / ChangeLog.ts 测试
 * 运行：node --disable-warning=ExperimentalWarning --test tests/backend/backup-changelog.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BackupService } from '../../src/services/BackupService.ts';
import { CHANGE_LOG_HEADER, ChangeLog } from '../../src/services/ChangeLog.ts';
import type { ChangeRecord } from '../../src/ini/document.ts';
import { ServiceError } from '../../src/ini/errors.ts';
import { formatDateTime } from '../../src/services/utils.ts';
import { makeClock, makeWorkspace } from './helpers.ts';

const TIMESTAMP_RE = /^\d{8}-\d{6}-\d{3}/;

test('备份命名：自动/手动/导入前/回滚前，说明写入文件名', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const backup = new BackupService({ backupDir: ws.backupDir, retainCount: 50, now: makeClock() });

  const auto = backup.backupFile(ws.rulesPath, { kind: 'auto', note: '保存' });
  assert.match(auto.name, /^\d{8}-\d{6}-\d{3}_保存_rulesmo\.ini$/);
  assert.equal(auto.reason, '保存');
  assert.equal(auto.file, 'rulesmo');
  assert.equal(auto.bytes, fs.statSync(ws.rulesPath).size);
  assert.ok(fs.readFileSync(auto.path).equals(fs.readFileSync(ws.rulesPath)));

  const manual = backup.backupFile(ws.artPath, { kind: 'manual', note: '我的备份' });
  assert.match(manual.name, /_我的备份_artmo\.ini$/);
  assert.equal(manual.reason, '我的备份');
  assert.equal(manual.file, 'artmo');

  const manualNoNote = backup.backupFile(ws.artPath, { kind: 'manual' });
  assert.match(manualNoNote.name, /_手动备份_artmo\.ini$/);

  const imported = backup.backupFile(ws.rulesPath, { kind: 'import' });
  assert.match(imported.name, /^\d{8}-\d{6}-\d{3}-导入前_rulesmo\.ini$/);
  assert.equal(imported.reason, '导入前');

  const restored = backup.backupFile(ws.rulesPath, { kind: 'restore' });
  assert.match(restored.name, /^\d{8}-\d{6}-\d{3}-回滚前_rulesmo\.ini$/);
  assert.equal(restored.reason, '回滚前');

  assert.throws(
    () => backup.backupFile(path.join(ws.dir, '不存在.ini')),
    (err: unknown) => (err as ServiceError).code === 'NOT_FOUND',
  );
  assert.equal(BackupService.isAutoBackupName(auto.name), true);
  assert.equal(BackupService.isAutoBackupName('my_rulesmo.ini'), false);
  assert.equal(BackupService.isAutoBackupName('变更日志.tsv'), false);
  assert.ok(TIMESTAMP_RE.test(auto.name));
});

test('备份列表：只列程序命名备份，按时间倒序，支持按文件过滤', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const backup = new BackupService({ backupDir: ws.backupDir, now: makeClock() });
  // 用户自己的文件不应被识别为备份
  fs.writeFileSync(path.join(ws.backupDir, 'my_rulesmo.ini'), 'user');
  fs.writeFileSync(path.join(ws.backupDir, '变更日志.tsv'), 'user');
  const first = backup.backupFile(ws.rulesPath, { kind: 'auto', note: '一' });
  const second = backup.backupFile(ws.rulesPath, { kind: 'auto', note: '二' });
  const third = backup.backupFile(ws.artPath, { kind: 'auto', note: '三' });

  const all = backup.listBackups();
  assert.deepEqual(
    all.map((b) => b.name),
    [third.name, second.name, first.name],
  );
  const rulesOnly = backup.listBackups({ file: 'rulesmo' });
  assert.deepEqual(
    rulesOnly.map((b) => b.name),
    [second.name, first.name],
  );
  assert.equal(backup.listBackups({ limit: 1 }).length, 1);
});

test('保留份数清理：只删程序备份，用户文件与变更日志不动', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const backup = new BackupService({ backupDir: ws.backupDir, retainCount: 3, now: makeClock() });
  fs.writeFileSync(path.join(ws.backupDir, 'my_rulesmo.ini'), 'user');
  fs.writeFileSync(path.join(ws.backupDir, '变更日志.tsv'), 'log');
  const created = [];
  for (let i = 0; i < 5; i++) created.push(backup.backupFile(ws.rulesPath, { kind: 'auto', note: '保存' }));
  assert.equal(backup.listBackups().length, 5);
  const removed = backup.prune();
  assert.equal(removed, 2);
  const names = backup.listBackups().map((b) => b.name);
  assert.equal(names.length, 3);
  // 时间戳递增，保留最后 3 个（名字最大的 3 个）
  assert.deepEqual(new Set(names), new Set(created.slice(2).map((b) => b.name)));
  assert.ok(fs.existsSync(path.join(ws.backupDir, 'my_rulesmo.ini')));
  assert.ok(fs.existsSync(path.join(ws.backupDir, '变更日志.tsv')));
  // 再清理一次不重复删除
  assert.equal(backup.prune(), 0);
});

// ---------------------------------------------------------------- 变更日志

function makeRecord(overrides: Partial<ChangeRecord> = {}): ChangeRecord {
  return {
    file: 'rulesmo',
    fileName: 'rulesmo.ini',
    section: 'HTNK',
    key: 'Strength',
    oldValue: '400',
    newValue: '450',
    line: 37,
    kind: '修改',
    ...overrides,
  };
}

test('变更日志：首次写表头、7 列 Tab、UTF-8 无 BOM、CRLF', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const time = new Date('2026-01-02T03:04:05.678Z');
  const log = new ChangeLog({ path: ws.changelogPath, now: () => time });
  const result = log.appendRecords([makeRecord()]);
  assert.equal(result.rows, 1);
  assert.equal(result.items.length, 1);
  assert.deepEqual(
    { ...result.items[0] },
    {
      ts: formatDateTime(time),
      file: 'rulesmo',
      section: 'HTNK',
      field: 'Strength',
      oldValue: '400',
      newValue: '450',
      line: 37,
    },
  );
  const bytes = fs.readFileSync(ws.changelogPath);
  assert.notEqual(bytes[0], 0xef, '不得带 UTF-8 BOM');
  const text = bytes.toString('utf8');
  const rows = text.split('\r\n');
  assert.equal(rows[0], CHANGE_LOG_HEADER);
  assert.equal(rows[1], `${formatDateTime(time)}\trulesmo.ini\tHTNK\tStrength\t400\t450\t37`);
  assert.equal(rows[2], '');
  assert.equal(text.includes('\n') && !text.includes('\r\n'), false);

  // 第二次追加不重复写表头
  log.appendRecords([makeRecord({ key: 'ROF', oldValue: '40', newValue: '30', line: 38 })]);
  const text2 = fs.readFileSync(ws.changelogPath, 'utf8');
  assert.equal(text2.split(CHANGE_LOG_HEADER).length, 2, '表头只应出现一次');
  assert.equal(text2.split('\r\n').filter((line) => line.length > 0).length, 3);
});

test('变更日志：单元格清洗制表符/换行，导入/回滚使用整文件占位行', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const log = new ChangeLog({ path: ws.changelogPath, now: makeClock() });
  log.appendRecords([
    makeRecord({ section: '段\t带制表符', key: '键\n带换行', oldValue: 'a\r\nb', newValue: 'c\td' }),
  ]);
  const text = fs.readFileSync(ws.changelogPath, 'utf8');
  const secondLine = text.split('\r\n')[1];
  assert.equal(secondLine.split('\t').length, 7);
  assert.ok(!secondLine.includes('\n'));
  assert.ok(secondLine.includes('段 带制表符'));
  assert.ok(secondLine.includes('键 带换行'));

  const imported = log.appendImport('rulesmo', ws.rulesPath, path.join(ws.dir, '来源.ini'));
  assert.equal(imported.rows, 1);
  assert.equal(imported.items[0].file, 'rulesmo');
  assert.equal(imported.items[0].section, '(整文件)');
  assert.equal(imported.items[0].field, '导入 INI');
  assert.equal(imported.items[0].line, -1);
  const rollback = log.appendRollback('artmo', ws.artPath);
  assert.equal(rollback.items[0].field, '回滚为原版');
  const rows = log.readRows(100);
  const importRow = rows.find((r) => r.field === '导入 INI');
  assert.ok(importRow);
  assert.equal(importRow?.line, null);
  assert.ok(importRow?.newValue.startsWith('来源='));
  const rollbackRow = rows.find((r) => r.field === '回滚为原版');
  assert.deepEqual(
    { section: rollbackRow?.section, old: rollbackRow?.oldValue, next: rollbackRow?.newValue },
    { section: '(整文件)', old: '当前版本', next: '原版备份' },
  );
});

test('变更日志：目录不存在时自动创建', (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  const nestedPath = path.join(ws.dir, '深层目录', '变更日志.tsv');
  const log = new ChangeLog({ path: nestedPath, now: makeClock() });
  log.appendRecords([makeRecord()]);
  assert.ok(fs.existsSync(nestedPath));
});
