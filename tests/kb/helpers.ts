/**
 * tests/kb/helpers.ts —— 知识库测试公共工具（不被 node --test 直接执行）
 *
 * - 项目路径 / 测试 fixture 路径
 * - 临时目录与清理
 * - `runBuild(args)`：以子进程运行 tools/build-kb.mjs
 * - `buildFixture()`：用 tests/kb/fixtures 的小样本完整跑一遍构建
 * - `validateKbShape(kb)`：按 src/types.ts 的 KbFile 结构做运行时校验
 * - `ctxWith(registries)` / `obs(values)`：推断与依赖测试的上下文构造
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import type { KbFile, KbField, KbStats } from '../../src/types.ts';
import type { DependencyDiscoveryContext, ObservedStats } from '../../src/kb/infer.ts';
import { buildObservation } from '../../src/kb/infer.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(HERE, '..', '..');
export const FIXTURES_DIR = path.join(HERE, 'fixtures');
export const FIXTURE_GAME = path.join(FIXTURES_DIR, 'game');
export const FIXTURE_FIELDS = path.join(FIXTURES_DIR, 'fields.tsv');
export const FIXTURE_SECTIONS = path.join(FIXTURES_DIR, 'sections.tsv');
export const BUILD_SCRIPT = path.join(PROJECT_ROOT, 'tools', 'build-kb.mjs');

/** 创建临时目录（调用方负责 rmrf） */
export function makeTempDir(prefix = 'kb-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 递归删除目录（测试清理用） */
export function rmrf(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 忽略清理失败 */
  }
}

export interface RunBuildResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** 以子进程运行构建脚本；返回状态与输出 */
export function runBuild(args: string[]): RunBuildResult {
  const result = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', BUILD_SCRIPT, ...args],
    { cwd: PROJECT_ROOT, encoding: 'utf8' },
  );
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

export interface FixtureBuildResult {
  dir: string;
  kb: KbFile;
  stats: KbStats;
  report: string;
  result: RunBuildResult;
}

/**
 * 用 tests/kb/fixtures 的小样本构建到临时目录（固定 generatedAt 以便复现）。
 * 失败时抛出带 stderr 的错误，便于定位。
 */
export function buildFixture(generatedAt = '2026-01-01T00:00:00.000Z'): FixtureBuildResult {
  const dir = makeTempDir('kb-fixture-build-');
  const result = runBuild([
    '--root',
    FIXTURE_GAME,
    '--fields',
    FIXTURE_FIELDS,
    '--sections',
    FIXTURE_SECTIONS,
    '--out',
    dir,
    '--generated-at',
    generatedAt,
  ]);
  assert.equal(result.status, 0, `构建失败：${result.stderr || result.stdout}`);
  const kb = JSON.parse(fs.readFileSync(path.join(dir, 'kb.json'), 'utf8')) as KbFile;
  const stats = JSON.parse(fs.readFileSync(path.join(dir, 'stats.json'), 'utf8')) as KbStats;
  const report = fs.readFileSync(path.join(dir, 'build-report.md'), 'utf8');
  return { dir, kb, stats, report, result };
}

/** 推断/依赖测试用的注册表上下文：{ BuildingTypes: ['GAPILE'] } → Map(Set) */
export function ctxWith(registries: Record<string, string[]>): DependencyDiscoveryContext {
  const map = new Map<string, Set<string>>();
  for (const [id, names] of Object.entries(registries)) {
    map.set(id, new Set(names.map((name) => name.toUpperCase())));
  }
  return { registries: map };
}

/** 由出现值列表构造观测统计（测试用） */
export function obs(values: string[]): ObservedStats {
  return buildObservation(values);
}

const VALUE_TYPE_KINDS = ['int', 'float', 'bool', 'enum', 'string', 'color', 'list', 'sectionRef', 'percent', 'unknown'];
const CONFIDENCE_LEVELS = ['verified', 'documented', 'observed', 'inferred', 'unknown'];
const SOURCE_KINDS = ['tutorial', 'ini-observed', 'auto-collected', 'csf', 'manual', 'legacy-tsv', 'derived'];
const DEPENDENCY_KINDS = ['section', 'registry', 'field', 'csf', 'sound'];
const SECTION_TYPES = [
  'building', 'infantry', 'vehicle', 'aircraft', 'weapon', 'projectile', 'warhead',
  'superweapon', 'animation', 'art', 'global', 'other',
];
/** DependencyRule.scope 取值是 fields.tsv 的 scope（unit/weapon/.../art） */
const FIELD_SCOPES = ['unit', 'weapon', 'projectile', 'warhead', 'sw', 'particle', 'art', 'register'];
const REQUIRED_VALUES = ['', 'always', 'aircraft', 'ammo!=none'];
const REVIEW_STATES = ['unreviewed', 'approved', 'edited', 'deferred'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 校验一个 KbField 是否严格符合 src/types.ts 的 KbField 形状 */
export function validateKbField(field: unknown, where = ''): asserts field is KbField {
  assert.ok(isRecord(field), `${where} 字段不是对象`);
  const f = field as Record<string, unknown>;
  assert.equal(typeof f.scope, 'string', `${where} scope 非字符串`);
  assert.equal(typeof f.key, 'string', `${where} key 非字符串`);
  assert.equal(typeof f.desc, 'string', `${where} desc 非字符串`);
  assert.equal(typeof f.example, 'string', `${where} example 非字符串`);
  assert.equal(typeof f.chapter, 'string', `${where} chapter 非字符串`);
  assert.equal(typeof f.defaultValue, 'string', `${where} defaultValue 非字符串`);
  // valueType
  assert.ok(isRecord(f.valueType), `${where} valueType 非对象`);
  const vt = f.valueType as Record<string, unknown>;
  assert.ok(VALUE_TYPE_KINDS.includes(String(vt.kind)), `${where} valueType.kind 非法：${String(vt.kind)}`);
  if (vt.values !== undefined) assert.ok(Array.isArray(vt.values), `${where} valueType.values 非数组`);
  if (vt.min !== undefined) assert.equal(typeof vt.min, 'number', `${where} valueType.min 非数字`);
  if (vt.max !== undefined) assert.equal(typeof vt.max, 'number', `${where} valueType.max 非数字`);
  if (vt.kind === 'list') assert.ok(VALUE_TYPE_KINDS.includes(String(vt.itemType)), `${where} valueType.itemType 非法`);
  if (vt.kind === 'sectionRef') assert.equal(typeof vt.targetRegistry, 'string', `${where} sectionRef 缺 targetRegistry`);
  // confidence
  assert.ok(isRecord(f.confidence), `${where} confidence 非对象`);
  const confidence = f.confidence as Record<string, unknown>;
  assert.ok(CONFIDENCE_LEVELS.includes(String(confidence.level)), `${where} confidence.level 非法`);
  assert.equal(typeof confidence.score, 'number', `${where} confidence.score 非数字`);
  assert.ok((confidence.score as number) >= 0 && (confidence.score as number) <= 1, `${where} confidence.score 越界`);
  if (confidence.level === 'verified') assert.equal(confidence.score, 1, `${where} verified 分数应为 1.0`);
  // source
  assert.ok(isRecord(f.source), `${where} source 非对象`);
  assert.ok(SOURCE_KINDS.includes(String((f.source as Record<string, unknown>).kind)), `${where} source.kind 非法`);
  // applicability
  assert.ok(isRecord(f.applicability), `${where} applicability 非对象`);
  const app = f.applicability as Record<string, unknown>;
  for (const name of ['onlyTypes', 'excludeTypes']) {
    const list = app[name];
    if (list !== undefined) {
      assert.ok(Array.isArray(list), `${where} applicability.${name} 非数组`);
      for (const type of list as unknown[]) assert.ok(SECTION_TYPES.includes(String(type)), `${where} applicability.${name} 含非法类型 ${String(type)}`);
    }
  }
  if (app.requiresJumpjet !== undefined) assert.equal(typeof app.requiresJumpjet, 'boolean', `${where} requiresJumpjet 非布尔`);
  // required（旧字段）
  assert.ok(REQUIRED_VALUES.includes(String(f.required)), `${where} required 非法：${String(f.required)}`);
  assert.equal(typeof f.requiredNote, 'string', `${where} requiredNote 非字符串`);
  // v2.1 requirement 统一要求
  assert.ok(isRecord(f.requirement), `${where} requirement 非对象`);
  const requirement = f.requirement as Record<string, unknown>;
  assert.ok(['none', 'required', 'dependency', 'forbidden'].includes(String(requirement.kind)), `${where} requirement.kind 非法`);
  assert.ok(Array.isArray(requirement.classes), `${where} requirement.classes 非数组`);
  for (const type of requirement.classes as unknown[]) {
    assert.ok(['building', 'infantry', 'vehicle', 'aircraft'].includes(String(type)), `${where} requirement.classes 含非法大类 ${String(type)}`);
  }
  if (requirement.kind === 'dependency') {
    assert.ok(isRecord(requirement.dependency), `${where} requirement.dependency 非对象`);
    assert.equal(typeof (requirement.dependency as Record<string, unknown>).field, 'string', `${where} requirement.dependency.field 非字符串`);
  }
  // dependencies
  assert.ok(Array.isArray(f.dependencies), `${where} dependencies 非数组`);
  for (const dep of f.dependencies as unknown[]) {
    assert.ok(isRecord(dep), `${where} dependency 非对象`);
    const d = dep as Record<string, unknown>;
    assert.ok(DEPENDENCY_KINDS.includes(String(d.kind)), `${where} dependency.kind 非法`);
    assert.equal(typeof d.fromField, 'string', `${where} dependency.fromField 非字符串`);
    assert.equal(typeof d.resolved, 'boolean', `${where} dependency.resolved 非布尔`);
    if (d.samples !== undefined) assert.ok(Array.isArray(d.samples), `${where} dependency.samples 非数组`);
    if (d.unresolvedCount !== undefined) assert.equal(typeof d.unresolvedCount, 'number', `${where} dependency.unresolvedCount 非数字`);
  }
  // review
  assert.ok(isRecord(f.review), `${where} review 非对象`);
  assert.ok(REVIEW_STATES.includes(String((f.review as Record<string, unknown>).state)), `${where} review.state 非法`);
  // stats
  assert.ok(isRecord(f.stats), `${where} stats 非对象`);
  const stats = f.stats as Record<string, unknown>;
  assert.equal(typeof stats.occurrences, 'number', `${where} stats.occurrences 非数字`);
  assert.ok(Array.isArray(stats.sampleValues), `${where} stats.sampleValues 非数组`);
  assert.ok((stats.sampleValues as unknown[]).length <= 8, `${where} stats.sampleValues 超过 8 个`);
  if (stats.sectionTypes !== undefined) {
    assert.ok(Array.isArray(stats.sectionTypes), `${where} stats.sectionTypes 非数组`);
    for (const type of stats.sectionTypes as unknown[]) assert.ok(SECTION_TYPES.includes(String(type)), `${where} stats.sectionTypes 含非法类型`);
  }
}

/** 校验 kb.json 严格符合 src/types.ts 的 KbFile 结构，并检查计数/唯一性约束 */
export function validateKbShape(kb: unknown): asserts kb is KbFile {
  assert.ok(isRecord(kb), 'kb.json 根不是对象');
  const file = kb as Record<string, unknown>;
  // meta
  assert.ok(isRecord(file.meta), 'kb.json 缺 meta');
  const meta = file.meta as Record<string, unknown>;
  assert.equal(meta.schemaVersion, 3, 'meta.schemaVersion 应为 3');
  assert.equal(typeof meta.generatedAt, 'string', 'meta.generatedAt 非字符串');
  assert.ok(!Number.isNaN(Date.parse(String(meta.generatedAt))), 'meta.generatedAt 非合法 ISO 时间');
  assert.equal(typeof meta.generator, 'string', 'meta.generator 非字符串');
  assert.equal(typeof meta.tutorialDoc, 'string', 'meta.tutorialDoc 非字符串');
  assert.equal(typeof meta.officialBackupDir, 'string', 'meta.officialBackupDir 非字符串');
  for (const name of ['byScope', 'byValueType', 'byConfidence', 'byRequirement']) {
    assert.ok(isRecord(meta[name]), `meta.${name} 非对象`);
    for (const value of Object.values(meta[name] as Record<string, unknown>)) {
      assert.equal(typeof value, 'number', `meta.${name} 的值非数字`);
    }
  }
  // sections
  assert.ok(Array.isArray(file.sections), 'sections 非数组');
  const sections = file.sections as unknown[];
  assert.equal(meta.sections, sections.length, 'meta.sections 与 sections.length 不一致');
  for (const section of sections) {
    assert.ok(isRecord(section), 'section 非对象');
    const s = section as Record<string, unknown>;
    assert.ok(s.file === 'rulesmo' || s.file === 'artmo', `section.file 非法：${String(s.file)}`);
    assert.ok(SECTION_TYPES.includes(String(s.type)), `section.type 非法：${String(s.type)}`);
    assert.equal(typeof s.name, 'string', 'section.name 非字符串');
    assert.equal(typeof s.cn, 'string', 'section.cn 非字符串');
    assert.equal(typeof s.en, 'string', 'section.en 非字符串');
    assert.equal(typeof s.label, 'string', 'section.label 非字符串');
    assert.equal(typeof s.line, 'number', 'section.line 非数字');
    assert.ok((s.line as number) > 0, 'section.line 应为正数');
  }
  // fields
  assert.ok(Array.isArray(file.fields), 'fields 非数组');
  const fields = file.fields as unknown[];
  assert.equal(meta.fields, fields.length, 'meta.fields 与 fields.length 不一致');
  const identities = new Set<string>();
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    validateKbField(field, `fields[${i}]`);
    const f = field as KbField;
    const identity = `${f.scope}\u0001${f.key.toLowerCase()}`;
    assert.ok(!identities.has(identity), `字段 (scope,key) 重复：${f.scope}/${f.key}`);
    identities.add(identity);
  }
  // dependencyRules
  assert.ok(Array.isArray(file.dependencyRules), 'dependencyRules 非数组');
  for (const rule of file.dependencyRules as unknown[]) {
    assert.ok(isRecord(rule), 'dependencyRule 非对象');
    const r = rule as Record<string, unknown>;
    assert.equal(typeof r.fromField, 'string', 'dependencyRule.fromField 非字符串');
    assert.ok(DEPENDENCY_KINDS.includes(String(r.kind)), `dependencyRule.kind 非法：${String(r.kind)}`);
    assert.equal(typeof r.targetRegistry, 'string', 'dependencyRule.targetRegistry 非字符串');
    assert.equal(typeof r.evidence, 'string', 'dependencyRule.evidence 非字符串');
    if (r.scope !== undefined) {
      assert.ok(
        FIELD_SCOPES.includes(String(r.scope)) || SECTION_TYPES.includes(String(r.scope)),
        `dependencyRule.scope 非法：${String(r.scope)}`,
      );
    }
  }
  // 分布合计
  const sum = (record: unknown): number =>
    Object.values(record as Record<string, number>).reduce((total, value) => total + value, 0);
  assert.equal(sum(meta.byScope), fields.length, 'meta.byScope 合计应等于字段数');
  assert.equal(sum(meta.byValueType), fields.length, 'meta.byValueType 合计应等于字段数');
  assert.equal(sum(meta.byConfidence), fields.length, 'meta.byConfidence 合计应等于字段数');
  assert.equal(sum(meta.byRequirement), fields.length, 'meta.byRequirement 合计应等于字段数');
}

/** 校验 KbStats（stats.json）结构；KbStats 继承 KbMeta，meta 字段在根层 */
export function validateKbStatsShape(stats: unknown): asserts stats is KbStats {
  assert.ok(isRecord(stats), 'stats.json 根不是对象');
  const root = stats as Record<string, unknown>;
  // KbMeta 展平在 stats 根层
  assert.equal(root.schemaVersion, 3, 'stats.schemaVersion 应为 3');
  assert.equal(typeof root.generatedAt, 'string', 'stats.generatedAt 非字符串');
  assert.ok(!Number.isNaN(Date.parse(String(root.generatedAt))), 'stats.generatedAt 非合法 ISO 时间');
  assert.equal(typeof root.generator, 'string', 'stats.generator 非字符串');
  assert.equal(typeof root.fields, 'number', 'stats.fields 非数字');
  assert.equal(typeof root.sections, 'number', 'stats.sections 非数字');
  assert.equal(typeof root.tutorialDoc, 'string', 'stats.tutorialDoc 非字符串');
  assert.equal(typeof root.officialBackupDir, 'string', 'stats.officialBackupDir 非字符串');
  for (const name of ['byScope', 'byValueType', 'byConfidence', 'byRequirement']) {
    assert.ok(isRecord(root[name]), `stats.${name} 非对象`);
    for (const value of Object.values(root[name] as Record<string, unknown>)) {
      assert.equal(typeof value, 'number', `stats.${name} 的值非数字`);
    }
  }
  const live = root.live;
  assert.ok(isRecord(live), 'stats.live 非对象');
  for (const name of [
    'sections', 'fieldsSeen', 'knownFieldKeys', 'unknownFieldKeys', 'cnCoverage', 'enCoverage',
    'fieldCoverage', 'dependencyEdges', 'unresolvedDependencyEdges', 'duplicateKeys',
  ]) {
    assert.equal(typeof (live as Record<string, unknown>)[name], 'number', `stats.live.${name} 非数字`);
  }
  assert.ok(isRecord((live as Record<string, unknown>).byType), 'stats.live.byType 非对象');
  const review = root.review;
  assert.ok(isRecord(review), 'stats.review 非对象');
  for (const name of ['pending', 'approved', 'edited', 'deferred', 'lowConfidence', 'missingDesc', 'missingDefault', 'unknownType']) {
    assert.equal(typeof (review as Record<string, unknown>)[name], 'number', `stats.review.${name} 非数字`);
  }
  assert.ok(Array.isArray(root.topUnresolved), 'stats.topUnresolved 非数组');
  assert.ok(Array.isArray(root.topUnknownFields), 'stats.topUnknownFields 非数组');
  for (const item of root.topUnresolved as unknown[]) {
    assert.ok(isRecord(item), 'topUnresolved 项非对象');
    const entry = item as Record<string, unknown>;
    assert.equal(typeof entry.field, 'string', 'topUnresolved.field 非字符串');
    assert.equal(typeof entry.targetRegistry, 'string', 'topUnresolved.targetRegistry 非字符串');
    assert.equal(typeof entry.count, 'number', 'topUnresolved.count 非数字');
  }
  for (const item of root.topUnknownFields as unknown[]) {
    assert.ok(isRecord(item), 'topUnknownFields 项非对象');
    const entry = item as Record<string, unknown>;
    assert.equal(typeof entry.scope, 'string', 'topUnknownFields.scope 非字符串');
    assert.equal(typeof entry.key, 'string', 'topUnknownFields.key 非字符串');
    assert.equal(typeof entry.count, 'number', 'topUnknownFields.count 非数字');
  }
}

/** 在 kb.fields 中按 (scope,key) 查找（测试断言用），不存在返回 undefined */
export function findField(kb: KbFile, scope: string, key: string): KbField | undefined {
  return kb.fields.find(
    (field) => field.scope.toLowerCase() === scope.toLowerCase() && field.key.toLowerCase() === key.toLowerCase(),
  );
}
