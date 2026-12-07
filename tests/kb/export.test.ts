/**
 * tests/kb/export.test.ts —— 11 列 TSV 导出/导入往返 + 完整 JSON 导出
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import {
  TSV_HEADER,
  TSV_COLUMNS,
  renderFieldsTsv,
  renderExtendedJson,
  parseFieldOverridesFromTsv,
  importSummaryText,
  dedupeOverrides,
} from '../../src/kb/export.ts';
import { KnowledgeBase } from '../../src/kb/knowledge.ts';
import { requirementToLegacy } from '../../src/kb/infer.ts';
import type { KbFile } from '../../src/types.ts';
import { buildFixture, rmrf, validateKbShape, type FixtureBuildResult } from './helpers.ts';

let fixture: FixtureBuildResult;

before(() => {
  fixture = buildFixture();
});

after(() => {
  rmrf(fixture.dir);
});

function kbFile(): KbFile {
  return fixture.kb;
}

test('renderFieldsTsv：11 列表头、CRLF、无 BOM、以行尾结束', () => {
  const text = renderFieldsTsv(kbFile().fields);
  assert.equal(text.charCodeAt(0) === 0xfeff, false, '不应有 BOM');
  assert.ok(text.startsWith(TSV_HEADER));
  assert.equal(TSV_COLUMNS.length, 11);
  assert.ok(text.includes('\r\n'));
  assert.ok(!/[^\r]\n/.test(text), '除 CRLF 外不应有裸 LF');
  assert.ok(text.endsWith('\r\n'));
  const lines = text.split('\r\n').filter((line) => line.length > 0);
  assert.equal(lines.length, kbFile().fields.length + 1);
  for (const line of lines) assert.equal(line.split('\t').length, 11);
});

test('导出 → 导入往返：与基线相同则 applied=0 / skipped=全部 / 无错误', () => {
  const kb = kbFile();
  const tsv = renderFieldsTsv(kb.fields);
  const result = parseFieldOverridesFromTsv(tsv, kb.fields);
  assert.equal(result.errors.length, 0);
  assert.equal(result.applied, 0);
  assert.equal(result.skipped, kb.fields.length);
  assert.equal(result.overrides.length, 0);
  assert.equal(result.info.hadHeader, true);
  assert.equal(result.info.columns, 11);
});

test('导出 → 修改一行 → 导入只产生该行的覆盖（含空串清空语义）', () => {
  const kb = kbFile();
  const tsv = renderFieldsTsv(kb.fields);
  const lines = tsv.split('\r\n');
  const index = lines.findIndex((line) => line.startsWith('unit\tStrength\t'));
  assert.ok(index > 0);
  const cells = lines[index].split('\t');
  cells[2] = '人工修正后的说明';
  lines[index] = cells.join('\t');
  const result = parseFieldOverridesFromTsv(lines.join('\r\n'), kb.fields);
  assert.equal(result.errors.length, 0);
  assert.equal(result.applied, 1);
  assert.equal(result.overrides.length, 1);
  assert.equal(result.overrides[0].scope, 'unit');
  assert.equal(result.overrides[0].key, 'Strength');
  assert.equal(result.overrides[0].desc, '人工修正后的说明');
  assert.equal(result.overrides[0].defaultValue, undefined, '未改动的列不应写入覆盖');
  // 应用到 KnowledgeBase 后生效
  const instance = KnowledgeBase.fromJson(kb, result.overrides);
  assert.equal(instance.field('unit', 'Strength')?.desc, '人工修正后的说明');
  assert.equal(instance.field('unit', 'Strength')?.review.state, 'edited');
});

test('旧 9 列导入：缺列不参与比较，不会误清空 required', () => {
  const kb = kbFile();
  const lines = ['scope\tkey\tdesc\tref\tchapter\tdefault\tonly_types\texclude_types\trequires_jumpjet'];
  for (const field of kb.fields) {
    // 9 列值按 v2.1 兼容口径（requirement → legacy）生成，与导出保持一致
    const legacy = field.requirement ? requirementToLegacy(field.requirement, field.applicability) : null;
    lines.push(
      [
        field.scope,
        field.key,
        field.desc,
        field.example,
        field.chapter,
        field.defaultValue,
        (legacy ? legacy.onlyTypes : field.applicability.onlyTypes || []).join(','),
        (legacy ? legacy.excludeTypes : field.applicability.excludeTypes || []).join(','),
        (legacy ? legacy.requiresJumpjet : Boolean(field.applicability.requiresJumpjet)) ? '1' : '',
      ].join('\t'),
    );
  }
  const result = parseFieldOverridesFromTsv(lines.join('\n'), kb.fields);
  assert.equal(result.errors.length, 0);
  assert.equal(result.applied, 0, '9 列与基线一致，不应产生覆盖');
  assert.equal(result.skipped, kb.fields.length);
  // Owner 的 always 必填规则未被清空
  assert.equal(kb.fields.find((field) => field.key === 'Owner')?.required, 'always');
});

test('导入新增字段：基线没有 (scope,key) → 整行写入覆盖', () => {
  const kb = kbFile();
  const text =
    TSV_HEADER +
    '\nunit\tBrandNewField\t新增字段说明\t12\t自定义\t7\t\t\t\t\t\n';
  const result = parseFieldOverridesFromTsv(text, kb.fields);
  assert.equal(result.errors.length, 0);
  assert.equal(result.applied, 1);
  const override = result.overrides[0];
  assert.equal(override.scope, 'unit');
  assert.equal(override.key, 'BrandNewField');
  assert.equal(override.desc, '新增字段说明');
  assert.equal(override.example, '12');
  assert.equal(override.defaultValue, '7');
  const instance = KnowledgeBase.fromJson(kb, result.overrides);
  assert.equal(instance.fieldCount, kb.fields.length + 1);
  assert.equal(instance.field('unit', 'BrandNewField')?.review.state, 'edited');
});

test('导入校验：required 非法 / 重复行 / 缺 scope-key 均给出行号错误', () => {
  const kb = kbFile();
  const text =
    TSV_HEADER +
    '\nunit\tStrength\t说明\t100\t章节\t\t\t\t\tbogus\t\n' + // required 非法
    'unit\tSpeed\t说明\t6\t章节\t\t\t\t\t\t\n' +
    'unit\tSpeed\t说明\t7\t章节\t\t\t\t\t\t\n' + // 重复
    '\t\t缺 scope\t章节\n';
  const result = parseFieldOverridesFromTsv(text, kb.fields);
  assert.ok(result.errors.length >= 3);
  assert.ok(result.errors.some((error) => /required 值/.test(error)));
  assert.ok(result.errors.some((error) => /重复出现/.test(error)));
  assert.ok(result.errors.some((error) => /缺少 scope 或 key/.test(error)));
  assert.equal(result.overrides.length, 1, '只有合法的 Speed 行产生覆盖（改值需要列存在）');
});

test('importSummaryText / dedupeOverrides：摘要与去重', () => {
  const summary = importSummaryText({ overrides: [], applied: 3, skipped: 2, errors: ['x'], info: { hadHeader: true, columns: 11, rows: 5 } });
  assert.match(summary, /应用到覆盖 3 行/);
  assert.match(summary, /错误 1 条/);
  const deduped = dedupeOverrides([
    { scope: 'unit', key: 'A', desc: '1' },
    { scope: 'UNIT', key: 'a', desc: '2' },
  ]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].desc, '2');
});

test('renderExtendedJson：完整 KbFile JSON 可解析且结构合法', () => {
  const kb = kbFile();
  const json = renderExtendedJson(kb);
  assert.equal(json.charCodeAt(0) === 0xfeff, false);
  assert.ok(json.endsWith('\n'));
  const parsed = JSON.parse(json);
  assert.deepEqual(parsed, kb);
  validateKbShape(parsed);
  // 合并后的 KnowledgeBase 导出同样合法
  const merged = KnowledgeBase.fromJson(kb, [{ scope: 'unit', key: 'Strength', desc: '覆盖' }]).toKbFile();
  validateKbShape(JSON.parse(renderExtendedJson(merged)));
});
