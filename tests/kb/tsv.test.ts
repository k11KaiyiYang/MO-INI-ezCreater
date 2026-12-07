/**
 * tests/kb/tsv.test.ts —— TSV 解析 / 生成工具测试
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  FIELD_COLUMNS,
  FIELD_COLUMNS_9,
  joinTsvRow,
  parseFieldsTsv,
  parseSectionsTsv,
  parseTsvTable,
  splitTsvLines,
  tsvCell,
  toTsvText,
} from '../../src/kb/tsv.ts';

const HEADER = FIELD_COLUMNS.join('\t');

test('splitTsvLines：去 BOM、统一 CRLF/CR、忽略末尾换行', () => {
  assert.deepEqual(splitTsvLines('\uFEFFa\tb\r\nc\rd\n\n'), ['a\tb', 'c', 'd']);
  assert.deepEqual(splitTsvLines(''), []);
  assert.deepEqual(splitTsvLines('x\ry\n'), ['x', 'y']);
});

test('parseFieldsTsv：11 列含 required 与 applicability 原始列', () => {
  const text =
    HEADER +
    '\r\nunit\tOwner\t说明\tUnitedStates\t章节\t\t\t\t\talways\t不写时单位无法建造\r\n' +
    'unit\tJumpjetHeight\t说明\t800\t章节\t\t\t\t1\t\t\r\n';
  const parsed = parseFieldsTsv(text);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.rows.length, 2);
  const owner = parsed.rows[0];
  assert.equal(owner.scope, 'unit');
  assert.equal(owner.key, 'Owner');
  assert.equal(owner.desc, '说明');
  assert.equal(owner.ref, 'UnitedStates');
  assert.equal(owner.required, 'always');
  assert.equal(owner.requiredNote, '不写时单位无法建造');
  assert.equal(owner.requiresJumpjet, false);
  const jump = parsed.rows[1];
  assert.equal(jump.requiresJumpjet, true);
  assert.equal(jump.required, '');
});

test('parseFieldsTsv：旧 9 列（无 required/required_note）自然兼容', () => {
  const text = FIELD_COLUMNS_9.join('\t') + '\nunit\tStrength\t说明\t1000\t章节\t\t\t\t\n';
  const parsed = parseFieldsTsv(text);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].key, 'Strength');
  assert.equal(parsed.rows[0].required, '');
  assert.equal(parsed.rows[0].requiredNote, '');
});

test('parseFieldsTsv：缺少 scope/key 的行报错并跳过', () => {
  const text = HEADER + '\n\t\t说明\nunit\tStrength\t说明\t1\t章节\n';
  const parsed = parseFieldsTsv(text);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.errors.length, 1);
  assert.match(parsed.errors[0].message, /缺少 scope 或 key/);
});

test('parseTsvTable：无表头时按实际列数裁剪旧格式列映射', () => {
  // 首行各单元格不能恰好等于已知列名（否则按 v1 口径会被识别成表头）
  const nine = 'unit\tStrength\t说明\t1000\t单位属性\t\t\t\t\n';
  const table = parseTsvTable(nine);
  assert.equal(table.hadHeader, false);
  assert.equal(table.columns.scope, 0);
  assert.equal(table.columns.required, undefined, '旧 9 列不应含 required 列');
  assert.equal(table.maxColumns, 9);
});

test('parseSectionsTsv：7 列与行号校验', () => {
  const text =
    'file\ttype\tname\tcn\ten\tlabel\tline\n' +
    'rulesmo\tbuilding\tGAPOWR\t发电厂\tPower Plant\tNAME:GAPOWR\t22632\n' +
    'artmo\tart\tBAD\t\t\t\t\n';
  const parsed = parseSectionsTsv(text);
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[0].file, 'rulesmo');
  assert.equal(parsed.rows[0].cn, '发电厂');
  assert.equal(parsed.rows[0].line, 22632);
  assert.equal(parsed.rows[1].line, 0);
  assert.equal(parsed.errors.length, 1);
  assert.match(parsed.errors[0].message, /行号无效/);
});

test('tsvCell / joinTsvRow / toTsvText：清洗 Tab 与换行，可用 CRLF', () => {
  assert.equal(tsvCell(' a\tb\nc '), 'a b c');
  assert.equal(joinTsvRow(['a', 'b']), 'a\tb');
  const text = toTsvText([['unit', 'Owner']], ['scope', 'key'], '\n');
  assert.equal(text, 'scope\tkey\nunit\tOwner\n');
  assert.ok(text.endsWith('\n'));
});
