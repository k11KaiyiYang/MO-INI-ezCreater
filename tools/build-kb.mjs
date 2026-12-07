#!/usr/bin/env node
/**
 * tools/build-kb.mjs —— 知识库结构化 Schema 构建脚本（零第三方依赖）
 *
 * 管线（KB-SCHEMA.md §2）：
 *   1) 读 data/raw/fields.tsv（11 列，2274 条）与 data/raw/sections.tsv（9271 段）；
 *   2) 只读扫描游戏根目录的 rulesmo.ini + artmo.ini（默认 ../../，可用 --root 覆盖），
 *      统计每个字段的出现次数/取值/段类型/依赖解析率；
 *   3) 值类型推断（src/kb/infer.ts）、依赖规则匹配（src/kb/dependency-rules.ts）、
 *      可信度打分、必填与适用规则；
 *   4) 合并实测段列表 + sections.tsv 的中英文名 → data/kb/kb.json（KbFile）；
 *   5) 输出 data/kb/stats.json（KbStats）与 data/kb/build-report.md（统计摘要）。
 *
 * 安全：只读两个 ini，绝不写入游戏目录；所有输出都写在 --out（默认 data/kb）。
 *
 * 用法：
 *   node tools/build-kb.mjs
 *   node tools/build-kb.mjs --root "<游戏根目录>" --out data\kb
 *   node tools/build-kb.mjs --generated-at 2026-01-01T00:00:00.000Z --quiet
 *   node tools/build-kb.mjs --fields data\raw\fields.tsv --sections data\raw\sections.tsv
 *   node tools/build-kb.mjs --rules <rulesmo.ini> --art <artmo.ini>
 *
 * 确定性：同一输入 + 同一 --generated-at → 输出文件逐字节一致；字段/段/统计均稳定排序，
 * 不依赖本地时区与文件系统顺序（默认 generatedAt 取当前 UTC ISO 时间）。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { parseFieldsTsv, parseSectionsTsv } from '../src/kb/tsv.ts';
import { scanIniText, buildRegistryTypeMap, buildRegistrySets, classifySection, isValidFieldKey } from '../src/kb/ini-scan.ts';
import { DEPENDENCY_RULES, REGISTRY_SOURCES, isExternalTargetRegistry, ruleCountsByTarget, matchDependencyRules } from '../src/kb/dependency-rules.ts';
import { TYPE_ORDER, TYPE_TO_SCOPE, SCOPE_ORDER, preferredScope } from '../src/kb/taxonomy.ts';
import {
  observationFromCounts,
  inferValueType,
  discoverDependencies,
  scoreConfidence,
  inferRequired,
  applicabilityFromColumns,
  inferRequirement,
  describeRequirement,
  requirementClassesLabel,
  BUILDABLE_TYPES,
  compareText,
} from '../src/kb/infer.ts';
import { applyRequirementReview, isRequirementReviewed, REVIEWED_REQUIREMENTS } from '../src/kb/requirement-review.ts';
import { scanLiveIni, computeKbStats } from '../src/kb/stats.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const TUTORIAL_DOC = 'iniviewer/教程内容/心灵终结3.3.6 ini 修改总纲.md';
const OFFICIAL_BACKUP_DIR = 'iniviewer/原版ini文件备份';
const GENERATOR = 'tools/build-kb.mjs';
const SCHEMA_VERSION = 3;

// ══════════════════════════════════════════════════════════════════════════
// 参数
// ══════════════════════════════════════════════════════════════════════════

function parseArgs(argv) {
  const opts = {
    root: path.resolve(PROJECT_ROOT, '..', '..'),
    out: path.resolve(PROJECT_ROOT, 'data', 'kb'),
    fields: path.resolve(PROJECT_ROOT, 'data', 'raw', 'fields.tsv'),
    sections: path.resolve(PROJECT_ROOT, 'data', 'raw', 'sections.tsv'),
    rules: '',
    art: '',
    generatedAt: '',
    quiet: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) fail(`参数 ${arg} 缺少值`);
      return argv[++i];
    };
    if (arg === '--root') opts.root = path.resolve(next());
    else if (arg === '--out') opts.out = path.resolve(next());
    else if (arg === '--fields') opts.fields = path.resolve(next());
    else if (arg === '--sections') opts.sections = path.resolve(next());
    else if (arg === '--rules') opts.rules = path.resolve(next());
    else if (arg === '--art') opts.art = path.resolve(next());
    else if (arg === '--generated-at') opts.generatedAt = next();
    else if (arg === '--quiet') opts.quiet = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else fail(`未知参数：${arg}（用 --help 查看用法）`);
  }
  opts.rules = opts.rules || path.join(opts.root, 'rulesmo.ini');
  opts.art = opts.art || path.join(opts.root, 'artmo.ini');
  return opts;
}

function fail(message) {
  console.error(`[build-kb] 错误：${message}`);
  process.exit(1);
}

const USAGE = `用法：node tools/build-kb.mjs [选项]

  --root <dir>           游戏根目录（含 rulesmo.ini / artmo.ini；默认项目上级两级）
  --out <dir>            输出目录（默认 data/kb）
  --fields <file>        字段 TSV（默认 data/raw/fields.tsv）
  --sections <file>      段 TSV（默认 data/raw/sections.tsv）
  --rules <file>         覆盖 rulesmo.ini 路径
  --art <file>           覆盖 artmo.ini 路径
  --generated-at <ISO>   固定生成时间（测试用；默认当前 UTC 时间）
  --quiet                只输出错误
  --help                 显示本帮助
`;

// ══════════════════════════════════════════════════════════════════════════
// 工具
// ══════════════════════════════════════════════════════════════════════════

function readText(file, label) {
  if (!fs.existsSync(file)) fail(`缺少${label}：${file}`);
  return fs.readFileSync(file, 'utf8');
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function round(n, digits = 2) {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

function stableJson(value) {
  return JSON.stringify(value, null, 2) + '\n';
}

function sortedRecord(record, keyOrder) {
  const keys = Object.keys(record).sort((a, b) => {
    const ia = keyOrder.indexOf(a);
    const ib = keyOrder.indexOf(b);
    if (ia >= 0 || ib >= 0) return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
    return compareText(a, b);
  });
  const out = {};
  for (const key of keys) out[key] = record[key];
  return out;
}

function assert(condition, message) {
  if (!condition) fail(`自检失败：${message}`);
}

function sortByType(list) {
  return list.slice().sort((a, b) => {
    const ia = TYPE_ORDER.indexOf(a.type);
    const ib = TYPE_ORDER.indexOf(b.type);
    if (ia !== ib) return ia - ib;
    if (a.line !== b.line) return a.line - b.line;
    return compareText(a.name.toLowerCase(), b.name.toLowerCase());
  });
}

// ══════════════════════════════════════════════════════════════════════════
// 主流程
// ══════════════════════════════════════════════════════════════════════════

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  const verbose = (line) => {
    if (!opts.quiet) console.log(line);
  };
  const started = Date.now();
  const generatedAt = opts.generatedAt || new Date().toISOString();
  assert(!Number.isNaN(Date.parse(generatedAt)), `--generated-at 不是合法 ISO 时间：${generatedAt}`);

  // ── 1. 读输入 ────────────────────────────────────────────────────────────
  verbose('[1/6] 读取 TSV 与 ini ...');
  const fieldsText = readText(opts.fields, '字段 TSV（fields.tsv）');
  const sectionsText = readText(opts.sections, '段 TSV（sections.tsv）');
  const rulesText = readText(opts.rules, 'rulesmo.ini');
  const artText = readText(opts.art, 'artmo.ini');

  const fieldsParse = parseFieldsTsv(fieldsText);
  const sectionsParse = parseSectionsTsv(sectionsText);
  if (fieldsParse.errors.length > 0) {
    verbose(`  fields.tsv 解析告警 ${fieldsParse.errors.length} 条（前 5 条）：`);
    for (const err of fieldsParse.errors.slice(0, 5)) console.log(`    行 ${err.line}：${err.message}`);
  }
  if (fieldsParse.rows.length === 0) fail('fields.tsv 没有可用数据行');

  // 去重（scope + key 小写），保留首行
  const fieldRowByKey = new Map();
  const duplicateFieldRows = [];
  for (const row of fieldsParse.rows) {
    const identity = `${row.scope}\u0001${row.key.toLowerCase()}`;
    if (fieldRowByKey.has(identity)) {
      duplicateFieldRows.push(row);
      continue;
    }
    fieldRowByKey.set(identity, row);
  }

  // ── 2. 扫描 ini ──────────────────────────────────────────────────────────
  verbose('[2/6] 只读扫描 rulesmo.ini / artmo.ini ...');
  const rules = scanIniText(rulesText, 'rulesmo', opts.rules);
  const art = scanIniText(artText, 'artmo', opts.art);
  const registryType = buildRegistryTypeMap(rules);
  const registrySets = buildRegistrySets(rules, art);
  const ctx = { registries: registrySets };

  for (const section of rules.sections) section.type = classifySection(section, registryType.typeMap);
  for (const section of art.sections) section.type = 'art';

  // 实测字段统计：scope+key(小写) → 次数 / 取值 / 段类型
  const observedMap = new Map();
  const recordOccurrence = (scope, key, value, sectionType) => {
    const identity = `${scope}\u0001${key.toLowerCase()}`;
    let entry = observedMap.get(identity);
    if (!entry) {
      entry = {
        scope,
        key,
        occurrences: 0,
        emptyCount: 0,
        valueCounts: new Map(),
        sectionTypes: new Set(),
      };
      observedMap.set(identity, entry);
    }
    entry.occurrences++;
    entry.sectionTypes.add(sectionType);
    const v = (value || '').trim();
    if (!v) entry.emptyCount++;
    else entry.valueCounts.set(v, (entry.valueCounts.get(v) || 0) + 1);
  };
  const scanForObservations = (scan) => {
    for (const section of scan.sections) {
      const scope = TYPE_TO_SCOPE[section.type];
      if (!scope) continue;
      for (const keyLine of section.keys) {
        if (!isValidFieldKey(keyLine.key)) continue;
        recordOccurrence(scope, keyLine.key, keyLine.value, section.type);
      }
    }
  };
  scanForObservations(rules);
  scanForObservations(art);

  // sections.tsv 映射：(file, name 小写) → 名称行
  const tsvSectionMap = new Map();
  for (const row of sectionsParse.rows) {
    const file = /artmo/i.test(row.file) ? 'artmo' : 'rulesmo';
    const identity = `${file}\u0001${row.name.toLowerCase()}`;
    if (!tsvSectionMap.has(identity)) tsvSectionMap.set(identity, { ...row, file });
  }

  // ── 3. 段列表（实时扫描为准，名称来自 sections.tsv）─────────────────────
  verbose('[3/6] 合并段列表与中英文名 ...');
  const kbSections = [];
  let sectionsFromTsv = 0;
  const pushSections = (scan) => {
    for (const section of scan.sections) {
      const identity = `${scan.file}\u0001${section.name.toLowerCase()}`;
      const tsv = tsvSectionMap.get(identity);
      let type = section.type;
      if (tsv && (!type || type === 'other')) {
        const tsvType = (tsv.type || '').trim();
        if ((TYPE_ORDER).indexOf(tsvType) >= 0) type = tsvType;
      }
      if (tsv) sectionsFromTsv++;
      kbSections.push({
        file: scan.file,
        type,
        name: section.name,
        cn: tsv ? tsv.cn : '',
        en: tsv ? tsv.en : section.headerNote,
        label: tsv ? tsv.label : '',
        line: section.line,
      });
    }
  };
  pushSections(rules);
  pushSections(art);
  // 排序：rulesmo 先 artmo 后；同文件内按 v1 TYPE_ORDER 再行号
  kbSections.sort((a, b) => {
    if (a.file !== b.file) return a.file === 'rulesmo' ? -1 : 1;
    return 0;
  });
  const sectionsByFile = {
    rulesmo: sortByType(kbSections.filter((s) => s.file === 'rulesmo')),
    artmo: sortByType(kbSections.filter((s) => s.file === 'artmo')),
  };
  const orderedSections = [...sectionsByFile.rulesmo, ...sectionsByFile.artmo];
  const sectionTypeCounts = {};
  for (const section of orderedSections) sectionTypeCounts[section.type] = (sectionTypeCounts[section.type] || 0) + 1;
  const sectionNameMap = new Map();
  for (const section of orderedSections) {
    const identity = `${section.file}\u0001${section.name.toLowerCase()}`;
    if (!sectionNameMap.has(identity)) sectionNameMap.set(identity, section);
  }

  // ── 4. 字段 Schema ───────────────────────────────────────────────────────
  verbose(`[4/6] 推断 ${fieldRowByKey.size} 个字段的值类型 / 依赖 / 可信度 ...`);
  const kbFields = [];
  const requirementStats = { nonNone: 0, reviewed: 0 };
  const inferenceStats = {
    conflicts: 0,
    unknownType: 0,
    notObserved: 0,
    evidence: {},
    conflictsList: [],
  };
  const ruleHits = new Map(); // fromField → 次数
  for (const row of fieldRowByKey.values()) {
    const identity = `${row.scope}\u0001${row.key.toLowerCase()}`;
    const observed = observedMap.get(identity);
    const distinctEntries = observed
      ? [...observed.valueCounts.entries()].map(([value, count]) => ({ value, count }))
      : [];
    // 稳定：次数降序、值码点升序（输出统计可复现）
    distinctEntries.sort((a, b) => (b.count - a.count) || compareText(a.value, b.value));
    const obs = observed
      ? observationFromCounts(distinctEntries, observed.emptyCount)
      : observationFromCounts([]);
    if (observed) obs.sectionTypes = [...observed.sectionTypes].sort(
      (a, b) => TYPE_ORDER.indexOf(a) - TYPE_ORDER.indexOf(b),
    );

    const inference = inferValueType(
      {
        scope: row.scope,
        key: row.key,
        desc: row.desc,
        example: row.ref,
        defaultValue: row.defaultValue,
      },
      obs,
      ctx,
    );
    const dependencies = discoverDependencies({ scope: row.scope, key: row.key }, obs, ctx);
    const required = inferRequired(row);
    const applicability = applicabilityFromColumns(row.onlyTypes, row.excludeTypes, row.requiresJumpjet);
    const autoRequirement = inferRequirement({
      scope: row.scope,
      key: row.key,
      desc: row.desc,
      chapter: row.chapter,
      required: required.required,
      requiredNote: required.requiredNote,
      applicability,
    });
    const requirement = applyRequirementReview(row.scope, row.key, autoRequirement);
    if (requirement.kind !== 'none') requirementStats.nonNone++;
    if (isRequirementReviewed(row.scope, row.key)) requirementStats.reviewed++;
    const hasDesc = row.desc.trim().length > 0;
    const autoCollected = !hasDesc && (row.chapter.startsWith('自动收集') || !row.chapter);
    const dependencyResolved = dependencies.every((dep) => dep.resolved);
    const confidence = scoreConfidence({
      hasDesc,
      autoCollected,
      required: required.required,
      defaultValue: row.defaultValue,
      example: row.ref,
      valueTypeKind: inference.valueType.kind,
      occurrences: obs.occurrences,
      distinctCount: obs.distinctCount,
      dependencyResolved,
      conflict: inference.conflicts.length > 0,
    });
    if (inference.conflicts.length > 0) {
      inferenceStats.conflicts++;
      inferenceStats.conflictsList.push({ scope: row.scope, key: row.key, conflicts: inference.conflicts });
    }
    if (inference.valueType.kind === 'unknown') inferenceStats.unknownType++;
    if (obs.occurrences === 0) inferenceStats.notObserved++;
    for (const rule of matchDependencyRules(row.key, row.scope)) {
      ruleHits.set(rule.fromField, (ruleHits.get(rule.fromField) || 0) + 1);
    }

    const sampleValues = [];
    for (const entry of distinctEntries) {
      if (sampleValues.length >= 8) break;
      if (entry.value.length > 80) continue;
      sampleValues.push(entry.value);
    }
    const tutorialSource = {
      kind: hasDesc ? 'tutorial' : 'auto-collected',
      chapter: row.chapter,
      file: TUTORIAL_DOC,
      line: row.line,
    };
    if (hasDesc && row.chapter) tutorialSource.detail = row.chapter;

    kbFields.push({
      scope: row.scope,
      key: row.key,
      desc: row.desc,
      example: row.ref,
      chapter: row.chapter,
      defaultValue: row.defaultValue,
      valueType: inference.valueType,
      confidence,
      source: tutorialSource,
      applicability,
      required: required.required,
      requiredNote: required.requiredNote,
      requirement,
      dependencies,
      review: { state: 'unreviewed' },
      stats: {
        occurrences: obs.occurrences,
        sampleValues,
        sectionTypes: observed ? [...observed.sectionTypes].sort(
          (a, b) => TYPE_ORDER.indexOf(a) - TYPE_ORDER.indexOf(b),
        ) : [],
      },
    });
    const evidenceKind = inference.evidence[0] || 'none';
    inferenceStats.evidence[evidenceKind] = (inferenceStats.evidence[evidenceKind] || 0) + 1;
  }

  const scopeIndex = (scope) => {
    const i = SCOPE_ORDER.indexOf(scope);
    return i >= 0 ? i : SCOPE_ORDER.length;
  };
  kbFields.sort((a, b) => {
    const sa = scopeIndex(a.scope);
    const sb = scopeIndex(b.scope);
    if (sa !== sb) return sa - sb;
    const c = compareText(a.key.toLowerCase(), b.key.toLowerCase());
    return c !== 0 ? c : compareText(a.key, b.key);
  });

  // ── 5. 组装 KbFile / KbStats ─────────────────────────────────────────────
  verbose('[5/6] 生成统计与产物 ...');
  const byScope = {};
  const byValueType = {};
  const byConfidence = {};
  const byRequirement = {};
  for (const field of kbFields) {
    byScope[field.scope] = (byScope[field.scope] || 0) + 1;
    byValueType[field.valueType.kind] = (byValueType[field.valueType.kind] || 0) + 1;
    byConfidence[field.confidence.level] = (byConfidence[field.confidence.level] || 0) + 1;
    byRequirement[field.requirement.kind] = (byRequirement[field.requirement.kind] || 0) + 1;
  }
  const meta = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt,
    generator: GENERATOR,
    fields: kbFields.length,
    sections: orderedSections.length,
    byScope: sortedRecord(byScope, SCOPE_ORDER),
    byValueType: sortedRecord(byValueType, [
      'int', 'float', 'bool', 'enum', 'string', 'color', 'list', 'sectionRef', 'percent', 'unknown',
    ]),
    byConfidence: sortedRecord(byConfidence, ['verified', 'documented', 'observed', 'inferred', 'unknown']),
    byRequirement: sortedRecord(byRequirement, ['none', 'required', 'dependency', 'forbidden']),
    tutorialDoc: TUTORIAL_DOC,
    officialBackupDir: OFFICIAL_BACKUP_DIR,
  };
  const kb = {
    meta,
    sections: orderedSections,
    fields: kbFields,
    dependencyRules: DEPENDENCY_RULES.map((rule) => ({ ...rule })),
  };

  // live 统计（同一份扫描结果，不再二次读盘）
  const live = scanLiveIni(rulesText, artText, {
    rulesPath: opts.rules,
    artPath: opts.art,
  });
  // 用构建期已算好的 sections 覆盖 live 的 cn/en 映射来源
  live.kbSections = orderedSections;
  const kbStats = computeKbStats(kb, live);
  kbStats.generatedAt = generatedAt;

  // ── 6. 自检 + 写出 ──────────────────────────────────────────────────────
  verbose('[6/6] 结构自检并写盘 ...');
  runSelfChecks(kb, opts);
  fs.mkdirSync(opts.out, { recursive: true });
  const kbPath = path.join(opts.out, 'kb.json');
  const statsPath = path.join(opts.out, 'stats.json');
  const reportPath = path.join(opts.out, 'build-report.md');
  const requirementReportPath = path.join(opts.out, 'requirement-report.md');
  fs.writeFileSync(kbPath, stableJson(kb), 'utf8');
  fs.writeFileSync(statsPath, safeJson(kbStats), 'utf8');
  const report = buildReport({
    kb,
    kbStats,
    opts,
    rules,
    art,
    registryType,
    sectionsParse,
    fieldsParse,
    duplicateFieldRows,
    inferenceStats,
    requirementStats,
    ruleHits,
    sectionsFromTsv,
    inputs: {
      fields: { path: opts.fields, bytes: Buffer.byteLength(fieldsText, 'utf8'), sha256: sha256(fieldsText) },
      sections: { path: opts.sections, bytes: Buffer.byteLength(sectionsText, 'utf8'), sha256: sha256(sectionsText) },
      rules: { path: opts.rules, bytes: Buffer.byteLength(rulesText, 'utf8'), sha256: sha256(rulesText) },
      art: { path: opts.art, bytes: Buffer.byteLength(artText, 'utf8'), sha256: sha256(artText) },
    },
  });
  fs.writeFileSync(reportPath, report, 'utf8');
  fs.writeFileSync(requirementReportPath, buildRequirementReport(kb, requirementStats), 'utf8');
  const elapsed = Date.now() - started;
  if (!opts.quiet) {
    printSummary({ kb, kbStats, opts, rules, art, elapsed, reportPath, requirementReportPath });
  }
  return 0;
}

function safeJson(value) {
  // stats.json 与 kb.json 同规则：2 空格缩进、末尾换行、无注释
  return stableJson(value);
}

// ══════════════════════════════════════════════════════════════════════════
// 自检
// ══════════════════════════════════════════════════════════════════════════

function runSelfChecks(kb, opts) {
  assert(kb.meta.schemaVersion === 3, 'schemaVersion 应为 3');
  assert(typeof kb.meta.generatedAt === 'string', 'generatedAt 应为字符串');
  assert(!Number.isNaN(Date.parse(kb.meta.generatedAt)), 'generatedAt 应为合法 ISO 时间');
  assert(kb.meta.fields === kb.fields.length, `meta.fields=${kb.meta.fields} 与 fields.length 不一致`);
  assert(kb.meta.sections === kb.sections.length, `meta.sections=${kb.meta.sections} 与 sections.length 不一致`);
  assert(Array.isArray(kb.dependencyRules) && kb.dependencyRules.length > 0, 'dependencyRules 不能为空');
  const seen = new Set();
  for (const field of kb.fields) {
    const identity = `${field.scope}\u0001${field.key.toLowerCase()}`;
    assert(!seen.has(identity), `字段 (scope,key) 重复：${field.scope}/${field.key}`);
    seen.add(identity);
    assert(typeof field.desc === 'string', `字段 ${field.key} desc 非字符串`);
    assert(typeof field.valueType === 'object' && typeof field.valueType.kind === 'string', `字段 ${field.key} valueType 非法`);
    assert(['verified', 'documented', 'observed', 'inferred', 'unknown'].indexOf(field.confidence.level) >= 0, `字段 ${field.key} confidence.level 非法`);
    assert(field.confidence.score >= 0 && field.confidence.score <= 1, `字段 ${field.key} confidence.score 越界`);
    assert(['', 'always', 'aircraft', 'ammo!=none'].indexOf(field.required) >= 0, `字段 ${field.key} required 非法`);
    const requirement = field.requirement;
    assert(requirement && ['none', 'required', 'dependency', 'forbidden'].indexOf(requirement.kind) >= 0, `字段 ${field.key} requirement.kind 非法`);
    assert(Array.isArray(requirement.classes), `字段 ${field.key} requirement.classes 非数组`);
    if (requirement.kind === 'required' || requirement.kind === 'forbidden') {
      assert(requirement.classes.length > 0, `字段 ${field.key} requirement.classes 不能为空`);
      for (const type of requirement.classes) assert(BUILDABLE_TYPES.indexOf(type) >= 0, `字段 ${field.key} requirement.classes 含非法大类 ${type}`);
    }
    if (requirement.kind === 'dependency') {
      assert(requirement.dependency && typeof requirement.dependency.field === 'string' && requirement.dependency.field.length > 0, `字段 ${field.key} requirement.dependency 非法`);
    }
    assert(Array.isArray(field.dependencies), `字段 ${field.key} dependencies 非数组`);
    assert(field.review && field.review.state === 'unreviewed', `字段 ${field.key} review.state 应为 unreviewed`);
    assert(Array.isArray(field.stats.sampleValues), `字段 ${field.key} stats.sampleValues 非数组`);
    assert(field.stats.sampleValues.length <= 8, `字段 ${field.key} sampleValues 超过 8 个`);
    const vt = field.valueType;
    if (vt.kind === 'enum') assert(Array.isArray(vt.values) && vt.values.length > 0, `枚举字段 ${field.key} 缺 values`);
    if (vt.kind === 'list') assert(typeof vt.itemType === 'string', `列表字段 ${field.key} 缺 itemType`);
    if (vt.kind === 'sectionRef') assert(typeof vt.targetRegistry === 'string' && vt.targetRegistry.length > 0, `引用字段 ${field.key} 缺 targetRegistry`);
  }
  for (const rule of kb.dependencyRules) {
    assert(typeof rule.fromField === 'string' && rule.fromField.length > 0, '依赖规则 fromField 为空');
    assert(['section', 'registry', 'field', 'csf', 'sound'].indexOf(rule.kind) >= 0, `依赖规则 kind 非法：${rule.kind}`);
    assert(typeof rule.targetRegistry === 'string' && rule.targetRegistry.length > 0, '依赖规则 targetRegistry 为空');
  }
  for (const section of kb.sections) {
    assert(['rulesmo', 'artmo'].indexOf(section.file) >= 0, `段 file 非法：${section.file}`);
    assert(TYPE_ORDER.indexOf(section.type) >= 0, `段 type 非法：${section.type}`);
    assert(typeof section.name === 'string' && section.name.length > 0, '段 name 为空');
    assert(Number.isInteger(section.line) && section.line > 0, `段 ${section.name} line 非法`);
  }
  // 关键字段存在性 / 必填数量：完整数据集（>1000 字段）按 v1 基线断言；
  // 小样本（--fields 指向测试 fixture）只做形状断言，便于自动化测试。
  const fullDataset = kb.fields.length > 1000;
  if (fullDataset) {
    for (const key of ['Prerequisite', 'Owner', 'Strength', 'TechLevel']) {
      assert(kb.fields.some((f) => f.key === key), `缺少关键字段 ${key}`);
    }
    const requiredKeys = kb.fields.filter((f) => f.required).map((f) => `${f.scope}/${f.key}`);
    assert(requiredKeys.length === 3, `required 字段应恰为 3 个，实际 ${requiredKeys.length}：${requiredKeys.join(',')}`);
    const owner = kb.fields.find((f) => f.key === 'Owner');
    assert(owner && owner.requirement.kind === 'required' && owner.requirement.classes.length === 4, 'Owner 应分类为可建造单位必填');
    const ammo = kb.fields.find((f) => f.key === 'Ammo');
    assert(ammo && ammo.requirement.kind === 'required' && ammo.requirement.classes.length === 1 && ammo.requirement.classes[0] === 'aircraft', 'Ammo 应分类为飞行器必填');
    const reload = kb.fields.find((f) => f.key === 'Reload');
    assert(reload && reload.requirement.kind === 'dependency' && reload.requirement.dependency && reload.requirement.dependency.field === 'Ammo', 'Reload 应分类为依赖性必填（Ammo）');
    const jumpjet = kb.fields.filter((f) => f.applicability.requiresJumpjet);
    assert(jumpjet.length === 6, `requiresJumpjet 字段应恰为 6 个，实际 ${jumpjet.length}`);
  } else {
    assert(kb.fields.filter((f) => f.required).length <= 3, 'required 字段不应超过 3 个');
    assert(kb.fields.filter((f) => f.applicability.requiresJumpjet).length <= 6, 'requiresJumpjet 字段不应超过 6 个');
  }
}

// ══════════════════════════════════════════════════════════════════════════
// 报告
// ══════════════════════════════════════════════════════════════════════════

function pct(part, total) {
  if (!total) return '0.0%';
  return `${((part / total) * 100).toFixed(1)}%`;
}

function topEntries(record, limit) {
  return Object.entries(record)
    .sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]))
    .slice(0, limit);
}

function selfCheckCount(kb, opts) {
  const checks = [];
  const ids = new Set(kb.fields.map((f) => `${f.scope}\u0001${f.key.toLowerCase()}`));
  checks.push(`字段 (scope,key) 唯一：${ids.size === kb.fields.length ? 'OK' : '失败'}`);
  checks.push(`fields/sections 计数与 meta 一致：${kb.meta.fields === kb.fields.length && kb.meta.sections === kb.sections.length ? 'OK' : '失败'}`);
  const enumWithValues = kb.fields.filter((f) => f.valueType.kind === 'enum' && (f.valueType.values || []).length > 0).length;
  const enumCount = kb.fields.filter((f) => f.valueType.kind === 'enum').length;
  checks.push(`enum 字段带候选值：${enumWithValues}/${enumCount}`);
  return checks;
}

// ══════════════════════════════════════════════════════════════════════════
// 主流程（续）：报告
// ══════════════════════════════════════════════════════════════════════════

function buildReport(ctx) {
  const { kb, kbStats, opts, rules, art, registryType, sectionsParse, fieldsParse, duplicateFieldRows, inferenceStats, requirementStats, ruleHits } = ctx;
  const lines = [];
  const now = kb.meta.generatedAt;
  lines.push('# 知识库构建报告（data/kb/build-report.md）');
  lines.push('');
  lines.push(`- 生成时间：${now}`);
  lines.push(`- 生成脚本：${GENERATOR}`);
  lines.push(`- 游戏根目录：${opts.root}`);
  lines.push(`- 输出目录：${opts.out}`);
  lines.push('');

  lines.push('## 1. 输入');
  lines.push('');
  lines.push('| 输入 | 路径 | 字节 | SHA-256（前 16 位） |');
  lines.push('| --- | --- | ---: | --- |');
  for (const [name, info] of [
    ['fields.tsv', ctx.inputs.fields],
    ['sections.tsv', ctx.inputs.sections],
    ['rulesmo.ini', ctx.inputs.rules],
    ['artmo.ini', ctx.inputs.art],
  ]) {
    lines.push(`| ${name} | ${info.path} | ${info.bytes} | ${info.sha256.slice(0, 16)} |`);
  }
  lines.push('');
  lines.push(`- rulesmo.ini：${rules.lines} 行 / ${rules.sections.length} 段`);
  lines.push(`- artmo.ini：${art.lines} 行 / ${art.sections.length} 段`);
  lines.push(`- fields.tsv：${fieldsParse.rows.length} 行（去重后 ${kb.meta.fields} 个字段；重复行 ${duplicateFieldRows.length}）`);
  lines.push(`- sections.tsv：${sectionsParse.rows.length} 行（与实测段匹配 ${kb.sections.length} 个）`);
  lines.push('');

  lines.push('## 2. 产物规模');
  lines.push('');
  lines.push(`- 字段数：${kb.meta.fields}`);
  lines.push(`- 段数：${kb.meta.sections}（rulesmo ${rules.sections.length} + artmo ${art.sections.length}）`);
  lines.push(`- 依赖规则数：${kb.dependencyRules.length}`);
  lines.push(`- 字段 scope 分布：${Object.entries(kb.meta.byScope).map(([k, v]) => `${k} ${v}`).join('，')}`);
  lines.push(`- 段类型分布：${Object.entries(kbStats.live.byType).map(([k, v]) => `${k} ${v}`).join('，')}`);
  lines.push('');

  lines.push('## 3. 值类型分布（byValueType）');
  lines.push('');
  const valueTypeTotal = kb.fields.length;
  for (const [kind, count] of topEntries(kb.meta.byValueType, 99)) {
    lines.push(`- ${kind}：${count}（${pct(count, valueTypeTotal)}）`);
  }
  lines.push('');
  lines.push('值类型推断证据 Top（evidence[0]）：');
  for (const [kind, count] of topEntries(inferenceStats.evidence, 12)) {
    lines.push(`- ${kind}：${count}`);
  }
  lines.push('');
  if (inferenceStats.conflictsList.length > 0) {
    lines.push(`### 教程与实测类型冲突（${inferenceStats.conflictsList.length} 条，按优先级取教程结论）`);
    lines.push('');
    for (const item of inferenceStats.conflictsList.slice(0, 20)) {
      lines.push(`- ${item.scope}/${item.key}：${item.conflicts[0]}`);
    }
    lines.push('');
  }

  lines.push('## 4. 可信度分布（byConfidence）');
  lines.push('');
  for (const [level, count] of topEntries(kb.meta.byConfidence, 9)) {
    lines.push(`- ${level}：${count}（${pct(count, valueTypeTotal)}）`);
  }
  lines.push('');
  lines.push('说明：构建基线不产出 verified（1.0）；verified 由人工审核（review.applyDecision）产生。');
  lines.push('');

  lines.push('## 4.5 统一要求分类（v2.1：非必填 / X类必填 / 依赖性必填 / X类禁填）');
  lines.push('');
  lines.push('> 说明：本版把原「必填规则」与「适用范围」合并为统一要求模型（requirement）。');
  lines.push('> 分类方法（Lead 人工审阅规则）：说明含「不为 none 时不可缺省」等 → 依赖性必填；');
  lines.push('> 含「不能缺省 / 缺省时不能建造」→ 可建造单位必填；飞机/飞行器必须 → 飞行器必填；');
  lines.push('> 「X 无效/禁用」或旧适用范围 → X 类禁填；其余非必填。详见 data/kb/requirement-report.md。');
  lines.push('');
  for (const [kind, count] of topEntries(kb.meta.byRequirement, 4)) {
    lines.push(`- ${kind}：${count}（${pct(count, valueTypeTotal)}）`);
  }
  lines.push('');
  const nonNone = kb.fields.filter((field) => field.requirement && field.requirement.kind !== 'none');
  lines.push(`非必填以外的字段共 ${nonNone.length} 个（其中人工审阅修正 ${requirementStats ? requirementStats.reviewed : 0} 个），清单见 requirement-report.md。`);
  lines.push('');
  lines.push('## 5. 依赖规则');
  lines.push('');
  lines.push(`规则表：src/kb/dependency-rules.ts（${kb.dependencyRules.length} 条）`);
  lines.push('');
  lines.push('口径修订（2026-11-25 第 2 版，与 ReferenceIndex 对齐）：');
  lines.push('- 新增 5 条规则（4 条 MO 单位段武器字段 + 1 条弹头粒子系统）：');
  lines.push('  Primary / Secondary / ElitePrimary / EliteSecondary → WeaponTypes（unit scope；参考 backend-ini 反馈：');
  lines.push('  MO 单位段主要用这 4 个字段引用武器，Weapon= / WeaponN= 只是少数写法）；');
  lines.push('  Particle → ParticleSystems（warhead scope；弹头 Particle= 实测 42 处/18 个取值全部命中 [ParticleSystems]，');
  lines.push('  如 PromeLightSys/SpotLightSys，不是 [Particles] 粒子名）；');
  lines.push('- 注册表条目名放宽：允许数字开头（如 [WeaponTypes] 的 105mm/120mm）与连字符（如 [Animations] 的 MGUN-N），');
  lines.push('  这类名字在 ini 中有同名段，之前被严格键名正则漏掉，导致依赖 resolved 率与未解析榜单偏低；');
  lines.push('- 因此本版「依赖边总数 / 未解析数」相对上一版变化，属口径修正而非数据变化。');
  lines.push('');
  lines.push('resolved 定义（重要，两个榜单不要混用）：');
  lines.push('- 本报告 / KB 统计：字段值 token 能在**目标注册表的注册条目**中找到即 resolved=true（注册即可用）；');
  lines.push('- 运行时关联链接页 ReferenceIndex：resolved = 目标段在两个 ini 中**真实存在（可跳转）**。');
  lines.push('  因此 ArmorTypes 的护甲名、[GenericPrerequisites] 别名（如 SOVWEAP，真实文件里只有别名无同名段）');
  lines.push('  在链接页可能 resolved=false，而 KB 统计 resolved=true；外部资源（CSF/soundmo/PCX）链接页不建边、KB 记 unresolved 但不计入本报告依赖边数。');
  lines.push('- 已知极少量残余（2026-11-25 与 backend-ini 逐 token 对账确认）：如 `TurretAnim=YAGGUN` 指向 artmo 中真实存在的段，');
  lines.push('  但 YAGGUN 不在 [Animations] 注册表（注册表里是 YAGGUN_A）→ 链接页按「同名段存在」兜底记 resolved，');
  lines.push('  KB 按「注册表条目存在」口径记 unresolved；属兜底策略差异（仅此 1 处），KB 口径保持不变。');
  lines.push('');
  lines.push('依赖边数口径（KB 统计 vs ReferenceIndex）：');
  lines.push('- 本报告逐 token 计数：同一段同字段里重复出现的 token 各计 1 边，但只统计有字段 scope 的段（unit/weapon/...）；');
  lines.push('- ReferenceIndex 按 v1 语义每个 (段,字段,目标段) 只保留 1 条边，且会索引 global/other 段（关联页需要这些链接）；');
  lines.push('- 因此两边「依赖边总数」会差 ±(重复 token 去重数 + global/other 段边数)，对账时需按同一口径换算。');
  lines.push('');
  lines.push('| 目标注册表 | 规则数 | 说明 |');
  lines.push('| --- | ---: | --- |');
  for (const [target, count] of topEntries(ruleCountsByTarget(), 99)) {
    const src = REGISTRY_SOURCES[target];
    lines.push(`| ${target} | ${count} | ${src ? src.note : '未登记'} |`);
  }
  lines.push('');
  lines.push('依赖规则命中字段 Top：');
  for (const [fromField, count] of [...ruleHits.entries()].sort((a, b) => b[1] - a[1] || compareText(a[0], b[0])).slice(0, 15)) {
    lines.push(`- ${fromField}：${count} 个字段`);
  }
  lines.push('');
  lines.push('实测依赖边（仅可校验注册表；外部资源 CSF / soundmo / PCX 不计入）：');
  lines.push(`- 依赖边总数：${kbStats.live.dependencyEdges}`);
  lines.push(`- 未解析依赖边：${kbStats.live.unresolvedDependencyEdges}（${pct(kbStats.live.unresolvedDependencyEdges, kbStats.live.dependencyEdges)}）`);
  lines.push('');
  lines.push('未解析依赖 Top 20（按出现次数）：');
  lines.push('');
  lines.push('| 字段 | 目标注册表 | 次数 |');
  lines.push('| --- | --- | ---: |');
  for (const item of kbStats.topUnresolved) {
    lines.push(`| ${item.field} | ${item.targetRegistry} | ${item.count} |`);
  }
  lines.push('');

  lines.push('## 6. 实测数据质量');
  lines.push('');
  lines.push(`- 字段已观测 / 未观测：${kb.fields.filter((f) => f.stats.occurrences > 0).length} / ${inferenceStats.notObserved}`);
  lines.push(`- 类型 unknown：${inferenceStats.unknownType}`);
  lines.push(`- 缺说明（desc 为空）：${kb.fields.filter((f) => !f.desc).length}`);
  lines.push(`- 缺缺省值（defaultValue 为空）：${kb.fields.filter((f) => !f.defaultValue).length}`);
  lines.push(`- 有硬性必填规则：${kb.fields.filter((f) => f.required).length}`);
  lines.push(`- 有适用类型限制：${kb.fields.filter((f) => (f.applicability.onlyTypes || []).length || (f.applicability.excludeTypes || []).length || f.applicability.requiresJumpjet).length}`);
  lines.push(`- 段重复键（同段内同名 Key 出现多次）：${kbStats.live.duplicateKeys}`);
  lines.push(`- 中文名覆盖率：${(kbStats.live.cnCoverage * 100).toFixed(1)}%`);
  lines.push(`- 英文名覆盖率：${(kbStats.live.enCoverage * 100).toFixed(1)}%`);
  lines.push(`- 字段覆盖率（当前 ini 出现过的字段 / KB 字段）：${(kbStats.live.fieldCoverage * 100).toFixed(1)}%`);
  lines.push('  - 说明：fields.tsv 的「自动收集」部分本身取自当前 ini，因此已知字段键基本都会出现；');
  lines.push(`    覆盖不到的 ${kb.meta.fields - kbStats.live.knownFieldKeys} 个字段是教程里有、但当前 ini 未观测到的键`);
  lines.push('    （多为版本差异/已废弃键，或仅战役地图使用的键），保留为 unknown/inferred 进入审核队列即可。');
  lines.push(`- 实测未收录字段键数（live.unknownFieldKeys）：${kbStats.live.unknownFieldKeys}`);
  lines.push('  - 说明：0 表示当前 ini 的每个字段键都能在 fields.tsv 找到词条，这是**预期结果**——');
  lines.push('    v1 自动收集已遍历当前 ini 全部键并写入 fields.tsv；不是统计没扫到（本次实际扫描字段出现次数');
  lines.push(`    live.fieldsSeen = ${kbStats.live.fieldsSeen}）。若 ini 被外部修改新增了键，这里会变为正数并在`);
  lines.push('    「未知字段 Top」中列出，届时重跑构建即可补词条。');
  lines.push(`- 审核待审（pending）：${kbStats.review.pending}（口径与审核队列一致：未审核且 confidence<0.6 或说明为空）；`);
  lines.push(`  已审核 approved/edited/deferred：${kbStats.review.approved}/${kbStats.review.edited}/${kbStats.review.deferred}`);
  lines.push('');
  lines.push('未知字段 Top 20（当前 ini 出现但 KB 无词条）：');
  lines.push('');
  lines.push('| scope | key | 次数 |');
  lines.push('| --- | --- | ---: |');
  for (const item of kbStats.topUnknownFields) {
    lines.push(`| ${item.scope} | ${item.key} | ${item.count} |`);
  }
  lines.push('');
  lines.push('数据质量问题清单：');
  lines.push('');
  const noDescNotAuto = kb.fields.filter((f) => !f.desc && f.confidence.level !== 'inferred').length;
  if (noDescNotAuto > 0) lines.push(`- ${noDescNotAuto} 个字段有教程来源但说明为空（需补充）；`);
  if (noDescNotAuto === 0) lines.push('- 有教程来源的字段均有说明；自动收集字段（desc 空）按 observed/inferred 进入审核队列；');
  const unresolvedFields = kb.fields.filter((f) => f.dependencies.some((d) => !d.resolved && !isExternalTargetRegistry(d.targetRegistry)));
  if (unresolvedFields.length > 0) {
    lines.push(`- ${unresolvedFields.length} 个字段的值在实测中未能全部解析到注册表（见「未解析依赖 Top」）；`);
  }
  const externalFields = kb.fields.filter((f) => f.dependencies.some((d) => isExternalTargetRegistry(d.targetRegistry)));
  lines.push(`- ${externalFields.length} 个字段的依赖目标是外部资源（ra2md.csf / soundmo.ini / PCX），标记为 unresolved 但不参与未解析统计；`);
  const enumFields = kb.fields.filter((f) => f.valueType.kind === 'enum');
  if (enumFields.length > 0) {
    lines.push(`- ${enumFields.length} 个字段判定为 enum（不同取值 ≤16 的短 token），候选值已写入 valueType.values；`);
  }
  const conflicts = kb.fields.filter((f) => (f.valueType.evidence || '').indexOf('tutorial') >= 0 && (f.valueType.evidence || '').indexOf('observed') >= 0);
  lines.push(`- ${conflicts.length} 个字段同时命中教程与实测证据（结构冲突 ${inferenceStats.conflicts} 条）；`);
  lines.push('');
  lines.push('## 7. 构建自检');
  lines.push('');
  for (const check of selfCheckCount(kb, opts)) lines.push(`- ${check}`);
  lines.push('');
  lines.push('## 8. 复现方式');
  lines.push('');
  lines.push('```bat');
  lines.push('cd iniviewer\\INI快速编辑器');
  lines.push('node tools\\build-kb.mjs');
  lines.push('node tools\\build-kb.mjs --generated-at 2026-01-01T00:00:00.000Z   :: 固定时间戳，产物逐字节可复现');
  lines.push('```');
  lines.push('');
  lines.push('> 时间戳：默认 `generatedAt` 取本次构建的真实 UTC 时间（new Date().toISOString()）；');
  lines.push('> `--generated-at <ISO>` 只用于测试/确定性构建（固定后同一输入的产物逐字节一致）。');
  lines.push('> 构建报告、kb.json.meta.generatedAt、stats.json.generatedAt 三处使用同一个时间戳。');
  lines.push('> 确定性范围：产物内容只依赖输入文件与参数；报告内的「游戏根目录 / 输出目录」行会随');
  lines.push('> `--root` / `--out` 变化，因此逐字节比对需使用相同参数（测试见 tests/kb/build.test.ts）。');
  lines.push('');
  lines.push('> 本文件由 tools/build-kb.mjs 自动生成，请勿手工修改；重新构建会覆盖。');
  lines.push('');
  return lines.join('\n');
}

// ══════════════════════════════════════════════════════════════════════════
// 统一要求分类报告（requirement-report.md）
// ══════════════════════════════════════════════════════════════════════════

function buildRequirementReport(kb, requirementStats) {
  const lines = [];
  lines.push('# 字段统一要求分类报告（data/kb/requirement-report.md）');
  lines.push('');
  lines.push(`- 生成时间：${kb.meta.generatedAt}`);
  lines.push('- 分类模型：非必填 / X类必填（建筑·载具·步兵·飞行器）/ 依赖性必填 / X类禁填');
  lines.push('- 分类方法（task 5）：');
  lines.push('  1. 说明含「X 不为 none 时不可缺省」等 → 依赖性必填（被依赖项存在时必填）；');
  lines.push('  2. 说明含「不能缺省 / 缺省时不能建造 / 必须填写」等 → 可建造单位（4 大类）必填；');
  lines.push('  3. 说明含「飞机/飞行器 必须…」→ 飞行器必填；');
  lines.push('  4. 说明含「X 无效/禁用/不可用」或旧适用范围 only/exclude → 对应的 X 类禁填；');
  lines.push('  5. 其余 → 非必填。');
  lines.push('');
  const counts = kb.meta.byRequirement || {};
  lines.push('## 分类统计');
  lines.push('');
  for (const [kind, count] of Object.entries(counts)) lines.push(`- ${kind}：${count}`);
  lines.push('');
  lines.push('## 人工审阅（Lead，2026-11-26）');
  lines.push('');
  lines.push(`- 人工修正表：src/kb/requirement-review.ts（${Object.keys(REVIEWED_REQUIREMENTS).length} 条）；本次实际命中并覆盖分类：${requirementStats ? requirementStats.reviewed : 0} 条；`);
  lines.push('- 审阅方法：逐条核对教程说明/旧适用范围，按 task 5 规则归类；修正表只列与自动推断不同或需补充语义的字段；');
  lines.push('- 其余自动分类结果也经人工抽查（见下方清单），用户可在字段词典继续修改（SQLite 覆盖）。');
  lines.push('');
  const nonNone = kb.fields.filter((field) => field.requirement && field.requirement.kind !== 'none');
  lines.push('## 非必填以外的字段清单（' + nonNone.length + ' 个）');
  lines.push('');
  lines.push('| scope | 字段 | 分类 | 大类 | 依赖 | 依据 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const field of nonNone) {
    const requirement = field.requirement;
    const kindLabel = { none: '非必填', required: 'X类必填', dependency: '依赖性必填', forbidden: 'X类禁填' }[requirement.kind] || requirement.kind;
    const classes = requirement.kind === 'required' || requirement.kind === 'forbidden'
      ? (requirement.classes.length >= 4 ? '可建造单位' : requirementClassesLabel(requirement.classes))
      : '—';
    const dep = requirement.dependency ? `${requirement.dependency.field} ${requirement.dependency.condition === 'not-none' ? '≠ none' : '存在'}` : '—';
    const evidence = String(requirement.evidence || requirement.note || '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
    lines.push(`| ${field.scope} | ${field.key} | ${kindLabel} | ${classes} | ${dep} | ${evidence.slice(0, 160)} |`);
  }
  lines.push('');
  lines.push('> 其余字段 ' + (kb.fields.length - nonNone.length) + ' 个按「非必填」处理。');
  lines.push('> 该分类为构建期前期分类结果，用户可在「字段词典」页面人工审核修改；');
  lines.push('> 修改写入 SQLite 覆盖表（field_overrides.requirement_json），不改内置 kb.json。');
  lines.push('');
  lines.push('> 本文件由 tools/build-kb.mjs 自动生成，请勿手工修改；重新构建会覆盖。');
  lines.push('');
  return lines.join('\n');
}

// ══════════════════════════════════════════════════════════════════════════
// 控制台摘要
// ══════════════════════════════════════════════════════════════════════════

function printSummary({ kb, kbStats, opts, rules, art, elapsed, requirementReportPath }) {
  console.log('');
  console.log('== 知识库构建完成 ==');
  console.log(`  字段：${kb.meta.fields}；段：${kb.meta.sections}（rulesmo ${rules.sections.length} / artmo ${art.sections.length}）；依赖规则：${kb.dependencyRules.length}`);
  console.log(`  scope：${Object.entries(kb.meta.byScope).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  console.log(`  值类型：${Object.entries(kb.meta.byValueType).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  console.log(`  可信度：${Object.entries(kb.meta.byConfidence).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  console.log(`  要求分类：${Object.entries(kb.meta.byRequirement).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  console.log(`  实测依赖边：${kbStats.live.dependencyEdges}，未解析：${kbStats.live.unresolvedDependencyEdges}`);
  console.log(`  段类型：${Object.entries(kbStats.live.byType).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  console.log(`  中文覆盖：${(kbStats.live.cnCoverage * 100).toFixed(1)}%；英文覆盖：${(kbStats.live.enCoverage * 100).toFixed(1)}%；字段覆盖：${(kbStats.live.fieldCoverage * 100).toFixed(1)}%`);
  console.log(`  输出：${path.join(opts.out, 'kb.json')}`);
  console.log(`        ${path.join(opts.out, 'stats.json')}`);
  console.log(`        ${path.join(opts.out, 'build-report.md')}`);
  console.log(`        ${requirementReportPath || path.join(opts.out, 'requirement-report.md')}`);
  console.log(`  耗时：${elapsed} ms`);
}

// ══════════════════════════════════════════════════════════════════════════

try {
  process.exitCode = main(process.argv.slice(2));
} catch (err) {
  console.error('[build-kb] 未捕获异常：');
  console.error(err && err.stack ? err.stack : String(err));
  process.exitCode = 1;
}
