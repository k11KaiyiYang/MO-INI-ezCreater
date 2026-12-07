/**
 * stats.ts —— 知识库自动统计（内置 schema 分布 + 当前 ini 实测 + 审核统计）
 *
 * 对应 `GET /api/kb/stats` 与 `data/kb/stats.json` 的数据来源；返回 src/types.ts 的 KbStats。
 *
 * 口径说明：
 * - 「内置」= kb.json 里的基线 Schema（字段/段/值类型/可信度分布）；
 * - 「实时」= 对传入的 rulesmo.ini / artmo.ini 文本做一次宽松扫描得到的当前实测，
 *   与 kb.json 可能不同（ini 被外部修改后运行时以实时索引为准，统计页会提示过期）；
 * - 依赖边只统计「可在当前两个 ini 内校验」的注册表引用；CSF / soundmo.ini / PCX 属外部
 *   资源，计入字段的 dependencies（标记 resolved=false），但不计入 dependencyEdges /
 *   unresolvedDependencyEdges，避免未解析榜单被外部资源淹没（构建报告单独列出数量）。
 *
 * 导出：
 * - `scanLiveIni(rulesText, artText, opts?)` → LiveScanResult（宽松扫描 + 注册表集合 + 段类型）
 * - `readAndScanIni(rulesPath, artPath)` → LiveScanResult（按路径读取，供服务层调用）
 * - `computeKbStats(kb, live?)` → KbStats
 * - `computeKbLiveStats(kb, live)` / `computeReviewStats(kb)`（拆分函数，便于单测）
 * - `collectLiveSectionIndex(live)` → 段名查询辅助（server 组装层可选）
 * - `LOW_CONFIDENCE_THRESHOLD`：审核队列「低可信」阈值 0.6（KB-SCHEMA §7）
 *
 * 本文件只包含可被 Node 类型擦除的语法；只读文件，不写任何 ini。
 */

import fs from 'node:fs';
import type {
  FileId,
  KbField,
  KbFile,
  KbLiveStats,
  KbSectionEntry,
  KbStats,
  ReviewStats,
  SectionType,
} from '../types.ts';
import {
  classifySection,
  buildRegistrySets,
  buildRegistryTypeMap,
  isValidFieldKey,
  scanIniText,
  type IniKeyLine,
  type IniScanResult,
} from './ini-scan.ts';
import { TYPE_TO_SCOPE, TYPE_ORDER } from './taxonomy.ts';
import {
  candidateRegistries,
  isExternalTargetRegistry,
  matchDependencyRules,
} from './dependency-rules.ts';
import { compareText, resolveTokenInRegistries, splitReferenceTokens } from './infer.ts';
import { isPendingField } from './review.ts';

/** 审核队列「低可信」阈值（KB-SCHEMA §7：confidence < 0.6 进 pending 队列） */
export const LOW_CONFIDENCE_THRESHOLD = 0.6;

/** 实时扫描出的一段（带分类与键行） */
export interface LiveSection {
  file: FileId;
  name: string;
  type: SectionType;
  /** 1-based 段头行号 */
  line: number;
  keys: IniKeyLine[];
}

export interface LiveScanResult {
  rules: IniScanResult | null;
  art: IniScanResult | null;
  sections: LiveSection[];
  /** 段类型 → 段数 */
  byType: Record<string, number>;
  /** 目标注册表 id → 可解析名字集合（大写） */
  registrySets: Map<string, Set<string>>;
  /** 同段内出现多次的 Key 的额外出现次数（重复键数） */
  duplicateKeys: number;
  /** 可由调用方注入的段名称映射（默认由调用方 set，或留空） */
  kbSections?: KbSectionEntry[];
}

/** 扫描一段 ini 文本（宽松、只读）并把段分类 */
function scanWithTypes(scan: IniScanResult, typeMap: Map<string, SectionType>): LiveSection[] {
  const out: LiveSection[] = [];
  for (const section of scan.sections) {
    out.push({
      file: scan.file,
      name: section.name,
      type: classifySection(section, typeMap),
      line: section.line,
      keys: section.keys,
    });
  }
  return out;
}

/** 统计同段内重复 Key（第二次及以后出现次数之和） */
function countDuplicateKeys(sections: LiveSection[]): number {
  let duplicates = 0;
  for (const section of sections) {
    if (section.keys.length < 2) continue;
    const seen = new Set<string>();
    for (const keyLine of section.keys) {
      const lower = keyLine.key.toLowerCase();
      if (seen.has(lower)) duplicates++;
      else seen.add(lower);
    }
  }
  return duplicates;
}

/**
 * 扫描当前两个 ini 文本（宽松只读）。
 * 传 null 表示该文件不可用（跳过）；至少一个可用即可。
 */
export function scanLiveIni(
  rulesText: string | null,
  artText: string | null,
  opts: { rulesPath?: string; artPath?: string } = {},
): LiveScanResult {
  const rules = rulesText === null ? null : scanIniText(rulesText, 'rulesmo', opts.rulesPath || '');
  const art = artText === null ? null : scanIniText(artText, 'artmo', opts.artPath || '');
  const typeMap = buildRegistryTypeMap(
    rules || { file: 'rulesmo', path: '', lines: 0, sections: [], byName: new Map() },
  ).typeMap;
  const sections: LiveSection[] = [];
  if (rules) sections.push(...scanWithTypes(rules, typeMap));
  if (art) sections.push(...scanWithTypes(art, new Map()));
  const byType: Record<string, number> = {};
  for (const section of sections) byType[section.type] = (byType[section.type] || 0) + 1;
  const orderedByType: Record<string, number> = {};
  for (const type of TYPE_ORDER) {
    if (byType[type]) orderedByType[type] = byType[type];
  }
  const registrySets = buildRegistrySets(
    rules || { file: 'rulesmo', path: '', lines: 0, sections: [], byName: new Map() },
    art || { file: 'artmo', path: '', lines: 0, sections: [], byName: new Map() },
  );
  return {
    rules,
    art,
    sections,
    byType: orderedByType,
    registrySets,
    duplicateKeys: countDuplicateKeys(sections),
  };
}

/** 按路径读取并扫描（文件不存在或读取失败时该文件为 null） */
export function readAndScanIni(rulesPath: string, artPath: string): LiveScanResult {
  const read = (file: string): string | null => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  };
  return scanLiveIni(read(rulesPath), read(artPath), { rulesPath, artPath });
}

/** 字段索引 key：scope + key 小写 */
function fieldIdentity(scope: string, key: string): string {
  return `${scope}\u0001${key.toLowerCase()}`;
}

/** 构建 kb.fields 的 (scope,key) 索引 */
export function fieldKeyIndex(fields: KbField[]): Map<string, KbField> {
  const map = new Map<string, KbField>();
  for (const field of fields) {
    const identity = fieldIdentity(field.scope, field.key);
    if (!map.has(identity)) map.set(identity, field);
  }
  return map;
}

/** 由实时扫描结果汇总 KbLiveStats + 未解析依赖 Top + 未知字段 Top */
export function computeKbLiveStats(
  kb: KbFile,
  live: LiveScanResult,
): { live: KbLiveStats; topUnresolved: { field: string; targetRegistry: string; count: number }[]; topUnknownFields: { scope: string; key: string; count: number }[] } {
  const fieldIndex = fieldKeyIndex(kb.fields);
  const sectionIndex = new Map<string, KbSectionEntry>();
  const kbSections = live.kbSections && live.kbSections.length > 0 ? live.kbSections : kb.sections;
  for (const section of kbSections) {
    const identity = `${section.file}\u0001${section.name.toLowerCase()}`;
    if (!sectionIndex.has(identity)) sectionIndex.set(identity, section);
  }

  let fieldsSeen = 0;
  let cnCovered = 0;
  let enCovered = 0;
  let sectionsTotal = 0;
  const knownFields = new Set<string>();
  const unknownFields = new Set<string>();
  const unknownCounts = new Map<string, { scope: string; key: string; count: number }>();
  const depEdgeCounts = new Map<string, { field: string; targetRegistry: string; count: number }>();
  let dependencyEdges = 0;
  let unresolvedDependencyEdges = 0;

  for (const section of live.sections) {
    sectionsTotal++;
    const sectionIdentity = `${section.file}\u0001${section.name.toLowerCase()}`;
    const kbSection = sectionIndex.get(sectionIdentity);
    if (kbSection && kbSection.cn) cnCovered++;
    if (kbSection && kbSection.en) enCovered++;

    const scope = TYPE_TO_SCOPE[section.type];
    for (const keyLine of section.keys) {
      if (!isValidFieldKey(keyLine.key)) continue;
      if (!scope) continue; // global/other 段不参与字段覆盖统计
      fieldsSeen++;
      const identity = fieldIdentity(scope, keyLine.key);
      if (fieldIndex.has(identity)) {
        knownFields.add(identity);
      } else {
        unknownFields.add(identity);
        const unknownKey = `${scope}\u0001${keyLine.key.toLowerCase()}`;
        const item = unknownCounts.get(unknownKey);
        if (item) item.count++;
        else unknownCounts.set(unknownKey, { scope, key: keyLine.key, count: 1 });
      }

      // 依赖边：只统计可在两个 ini 内校验的注册表引用
      const rules = matchDependencyRules(keyLine.key, scope).filter(
        (rule) => rule.kind !== 'field' && !isExternalTargetRegistry(rule.targetRegistry),
      );
      if (rules.length === 0) continue;
      const registries = candidateRegistries(rules);
      const primary = registries[0];
      for (const token of splitReferenceTokens(keyLine.value)) {
        dependencyEdges++;
        if (resolveTokenInRegistries(token, registries, { registries: live.registrySets })) continue;
        unresolvedDependencyEdges++;
        const depKey = `${keyLine.key.toLowerCase()}\u0001${primary}`;
        const item = depEdgeCounts.get(depKey);
        if (item) item.count++;
        else depEdgeCounts.set(depKey, { field: keyLine.key, targetRegistry: primary, count: 1 });
      }
    }
  }

  const liveStats: KbLiveStats = {
    sections: sectionsTotal,
    byType: live.byType,
    fieldsSeen,
    knownFieldKeys: knownFields.size,
    unknownFieldKeys: unknownFields.size,
    cnCoverage: sectionsTotal > 0 ? cnCovered / sectionsTotal : 0,
    enCoverage: sectionsTotal > 0 ? enCovered / sectionsTotal : 0,
    fieldCoverage: kb.fields.length > 0 ? knownFields.size / kb.fields.length : 0,
    dependencyEdges,
    unresolvedDependencyEdges,
    duplicateKeys: live.duplicateKeys,
  };

  const topUnresolved = [...depEdgeCounts.values()]
    .sort((a, b) => b.count - a.count || compareText(a.field, b.field) || compareText(a.targetRegistry, b.targetRegistry))
    .slice(0, 20);
  const topUnknownFields = [...unknownCounts.values()]
    .sort((a, b) => b.count - a.count || compareText(a.scope, b.scope) || compareText(a.key, b.key))
    .slice(0, 20);

  return { live: liveStats, topUnresolved, topUnknownFields };
}

/** 审核统计（基于合并后的字段，含用户覆盖） */
export function computeReviewStats(kb: KbFile): ReviewStats {
  const stats: ReviewStats = {
    pending: 0,
    approved: 0,
    edited: 0,
    deferred: 0,
    lowConfidence: 0,
    missingDesc: 0,
    missingDefault: 0,
    unknownType: 0,
  };
  for (const field of kb.fields) {
    // pending 与 reviewQueue('pending') 同一口径（KB-SCHEMA §7）：
    // 未审核 且（confidence < 0.6 或说明为空）。已审核（approved/edited/deferred）不计入。
    if (isPendingField(field)) stats.pending++;
    const state = field.review ? field.review.state : 'unreviewed';
    if (state === 'approved') stats.approved++;
    else if (state === 'edited') stats.edited++;
    else if (state === 'deferred') stats.deferred++;
    // 以下各项独立于审核状态统计，供审核页展示数据质量
    if (field.confidence.score < LOW_CONFIDENCE_THRESHOLD) stats.lowConfidence++;
    if (!field.desc.trim()) stats.missingDesc++;
    if (!field.defaultValue.trim()) stats.missingDefault++;
    if (field.valueType.kind === 'unknown') stats.unknownType++;
  }
  return stats;
}

/**
 * 组装 KbStats：meta（内置分布）+ live（当前 ini 实测）+ review + 榜单。
 * live 为 null 时（如 ini 不可用）实时部分用 0 填充并保留 byType 为空对象。
 */
export function computeKbStats(kb: KbFile, live?: LiveScanResult | null): KbStats {
  const emptyLive: KbLiveStats = {
    sections: 0,
    byType: {},
    fieldsSeen: 0,
    knownFieldKeys: 0,
    unknownFieldKeys: 0,
    cnCoverage: 0,
    enCoverage: 0,
    fieldCoverage: 0,
    dependencyEdges: 0,
    unresolvedDependencyEdges: 0,
    duplicateKeys: 0,
  };
  const computed = live
    ? computeKbLiveStats(kb, live)
    : { live: emptyLive, topUnresolved: [], topUnknownFields: [] };
  return {
    ...kb.meta,
    byScope: { ...kb.meta.byScope },
    byValueType: { ...kb.meta.byValueType },
    byConfidence: { ...kb.meta.byConfidence },
    live: computed.live,
    review: computeReviewStats(kb),
    topUnresolved: computed.topUnresolved,
    topUnknownFields: computed.topUnknownFields,
  };
}

/** 段名索引（file + 小写名 → 段），供组装层/搜索辅助使用 */
export function collectLiveSectionIndex(live: LiveScanResult): Map<string, LiveSection> {
  const map = new Map<string, LiveSection>();
  for (const section of live.sections) {
    const identity = `${section.file}\u0001${section.name.toLowerCase()}`;
    if (!map.has(identity)) map.set(identity, section);
  }
  return map;
}
