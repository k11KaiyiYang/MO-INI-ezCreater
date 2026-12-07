/**
 * SectionIndex —— 按当前 ini 实际内容实时重建段索引 + 搜索（backend-ini 作用域）
 *
 * 分类算法与 v1.07 LiveSections.cs / extract_kb.py 保持一致：
 * - rulesmo：按 12 张注册表（InfantryTypes → infantry … ParticleSystems → animation）把注册名映射到类型；
 *   已知全局规则段（62 个）→ global；其余 → other；
 * - artmo：所有段 → art；
 * - 输出顺序：rulesmo 按（类型顺序, 段头行号），随后 artmo 按段头行号；
 * - 中文名/英文名/标签来自 sections.tsv（构建后的 KB 也可注入）只按 file+name 精确匹配，
 *   找不到就是空串（不会用其它段的名称顶替，避免张冠李戴）。
 *
 * 搜索：注册名 / 中文名 / 英文名 / 段头注释子串，大小写不敏感；星标在同匹配度下置顶。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  CreatedMarker,
  FileId,
  SearchItem,
  SearchResult,
  SectionMeta,
  SectionType,
} from '../types.ts';
import { IniDocument, splitKeyValue } from '../ini/document.ts';
import { ServiceError } from '../ini/errors.ts';

/** 12 张注册表 → 段类型（顺序即优先级：同名先注册者生效，与 extract_kb.py 一致） */
export const SECTION_REGISTRIES: readonly { table: string; type: SectionType }[] = [
  { table: 'InfantryTypes', type: 'infantry' },
  { table: 'VehicleTypes', type: 'vehicle' },
  { table: 'BuildingTypes', type: 'building' },
  { table: 'AircraftTypes', type: 'aircraft' },
  { table: 'WeaponTypes', type: 'weapon' },
  { table: 'Projectiles', type: 'projectile' },
  { table: 'Warheads', type: 'warhead' },
  { table: 'SuperWeaponTypes', type: 'superweapon' },
  { table: 'Animations', type: 'animation' },
  { table: 'VoxelAnims', type: 'animation' },
  { table: 'Particles', type: 'animation' },
  { table: 'ParticleSystems', type: 'animation' },
];

/** 类型输出顺序（与 sections.tsv 一致） */
export const SECTION_TYPE_ORDER: readonly SectionType[] = [
  'building',
  'infantry',
  'vehicle',
  'aircraft',
  'weapon',
  'projectile',
  'warhead',
  'superweapon',
  'animation',
  'art',
  'global',
  'other',
];

/** 已知全局规则段清单（extract_kb.py 的 GLOBAL_SECTIONS，共 62 个） */
export const GLOBAL_SECTIONS: readonly string[] = [
  'General', 'JumpjetControls', 'SpecialWeapons', 'GenericPrerequisites',
  'AudioVisual', 'CrateRules', 'Powerups', 'CombatDamage', 'Radiation',
  'ElevationModel', 'WallModel', 'GlobalControls', 'MultiplayerDialogSettings',
  'Maximums', 'AI', 'IQ', 'Easy', 'Normal', 'Difficult', 'MouseCursors',
  'Colors', 'ColorAdd', 'TunnelTypes', 'FatalTunnel', 'BasicTunnel',
  'ArmorTypes',
  'InfantryTypes', 'VehicleTypes', 'AircraftTypes', 'BuildingTypes',
  'TerrainTypes', 'SmudgeTypes', 'OverlayTypes',
  'Animations', 'VoxelAnims', 'Particles', 'ParticleSystems',
  'SuperWeaponTypes', 'Warheads', 'WeaponTypes', 'Projectiles',
  'Sides', 'GDI', 'Nod', 'ThirdSide', 'FourthSide', 'Civilian', 'Mutant',
  'Countries', 'UnitedStates', 'Europeans', 'Pacific', 'USSR', 'Latin',
  'Chinese', 'PsiCorps', 'ScorpionCell', 'Headquaters',
  'Guild1', 'Guild2', 'Guild3', 'Neutral',
];

/** 中文/英文名映射条目（来自 sections.tsv / 构建后的 KB） */
export interface SectionNameEntry {
  file: FileId;
  name: string;
  cn: string;
  en: string;
  label: string;
}

/** 星标查询：函数 或 Set<`file\u0001段名小写`> */
export type StarLookup = ((file: FileId, name: string) => boolean) | ReadonlySet<string> | null;

/** 段唯一键：`file\u0001段名小写`（星标 Set 也用它） */
export function sectionKey(file: FileId, name: string): string {
  return file + '\u0001' + name.trim().toLowerCase();
}

export interface SectionIndexOptions {
  /** 直接注入名称映射（优先于 sectionsTsvPath） */
  nameMap?: readonly SectionNameEntry[] | null;
  /** sections.tsv 路径（默认不自动加载；app 层可传 defaultSectionsTsvPath()） */
  sectionsTsvPath?: string | null;
  /** 星标查询 */
  stars?: StarLookup;
}

export interface SectionSearchOptions {
  types?: readonly SectionType[] | null;
  starredOnly?: boolean;
  limit?: number;
  offset?: number;
}

/** 解析 sections.tsv（7 列：file/type/name/cn/en/label/line） */
export function parseSectionsTsv(text: string): SectionNameEntry[] {
  const entries: SectionNameEntry[] = [];
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length === 0) continue;
    const cells = line.split('\t');
    if (i === 0 && cells[0].trim().toLowerCase() === 'file') continue;
    if (cells.length < 3) continue;
    const fileRaw = (cells[0] ?? '').trim().toLowerCase();
    const file: FileId | null = fileRaw.includes('artmo') ? 'artmo' : fileRaw.includes('rulesmo') ? 'rulesmo' : null;
    if (file == null) continue;
    const name = (cells[2] ?? '').trim();
    if (name.length === 0) continue;
    entries.push({
      file,
      name,
      cn: (cells[3] ?? '').trim(),
      en: (cells[4] ?? '').trim(),
      label: (cells[5] ?? '').trim(),
    });
  }
  return entries;
}

/** 默认 sections.tsv 路径（<项目根>/data/raw/sections.tsv，由本文件位置推导） */
export function defaultSectionsTsvPath(): string {
  const here = import.meta.dirname;
  return path.resolve(here, '..', '..', 'data', 'raw', 'sections.tsv');
}

function globalLowerSet(): Set<string> {
  const set = new Set<string>();
  for (const name of GLOBAL_SECTIONS) set.add(name.toLowerCase());
  return set;
}

function typeOrderIndex(type: SectionType): number {
  const idx = SECTION_TYPE_ORDER.indexOf(type);
  return idx >= 0 ? idx : 99;
}

function isStarred(lookup: StarLookup, file: FileId, name: string): boolean {
  if (lookup == null) return false;
  if (typeof lookup === 'function') return lookup(file, name) === true;
  return lookup.has(sectionKey(file, name));
}

/**
 * 实时段索引：build(rules, art) 后提供段列表、按名查询、搜索、创建段列表与类型统计。
 * app 层在文件加载/保存/导入/回滚后重新 build 即可（每次都是全量重建，成本很低）。
 */
export class SectionIndex {
  private nameMap = new Map<string, SectionNameEntry>();
  private stars: StarLookup;
  private items: SectionMeta[] = [];
  private byKey = new Map<string, SectionMeta>();
  private typeMap = new Map<string, SectionType>();
  /** 加载名称映射时的告警（sections.tsv 缺失等） */
  readonly warnings: string[] = [];

  constructor(options?: SectionIndexOptions) {
    this.stars = options?.stars ?? null;
    if (options?.nameMap != null) {
      this.setNameMap(options.nameMap);
    } else if (options?.sectionsTsvPath != null && options.sectionsTsvPath.length > 0) {
      this.loadNameMapFromTsv(options.sectionsTsvPath);
    }
  }

  /** 注入名称映射（覆盖已有映射） */
  setNameMap(entries: readonly SectionNameEntry[]): void {
    this.nameMap = new Map();
    for (const entry of entries) {
      if (entry == null || !entry.name) continue;
      const key = sectionKey(entry.file, entry.name);
      if (!this.nameMap.has(key)) this.nameMap.set(key, entry);
    }
  }

  /** 从 sections.tsv 加载名称映射；文件缺失只记 warning（中文名缺失不影响功能） */
  loadNameMapFromTsv(tsvPath: string): number {
    try {
      const text = fs.readFileSync(tsvPath, 'utf8');
      if (text.charCodeAt(0) === 0xfeff) {
        this.setNameMap(parseSectionsTsv(text.slice(1)));
      } else {
        this.setNameMap(parseSectionsTsv(text));
      }
      return this.nameMap.size;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.warnings.push(`读取段名称映射失败（${tsvPath}）：${message}`);
      return 0;
    }
  }

  /** 设置星标查询（app 层每次请求可更新） */
  setStars(stars: StarLookup): void {
    this.stars = stars;
    for (const item of this.items) item.starred = isStarred(stars, item.file, item.name);
  }

  /**
   * 按当前文档重建段索引。rules/art 任一可为 null（为 null 的跳过）。
   * 返回 SectionMeta[]（同时缓存，供 search/get 使用）。
   */
  build(rules: IniDocument | null, art: IniDocument | null): SectionMeta[] {
    const items: SectionMeta[] = [];
    this.byKey = new Map();
    this.typeMap = new Map();

    const createdMap = new Map<string, CreatedMarker>();
    if (rules != null) {
      for (const created of rules.findCreatedSections()) {
        createdMap.set(sectionKey('rulesmo', created.section), {
          createdAt: created.createdAt,
          cloneFrom: created.cloneFrom,
          cn: created.cn,
          en: created.en,
        });
      }
    }
    if (art != null) {
      for (const created of art.findCreatedSections()) {
        createdMap.set(sectionKey('artmo', created.section), {
          createdAt: created.createdAt,
          cloneFrom: created.cloneFrom,
          cn: created.cn,
          en: created.en,
        });
      }
    }

    const rulesRows: SectionMeta[] = [];
    if (rules != null) {
      const registryTypes = buildRegistryTypeMap(rules);
      const globals = globalLowerSet();
      for (const sec of rules.sections) {
        const lower = sec.name.toLowerCase();
        let type: SectionType;
        const fromRegistry = registryTypes.get(lower);
        if (fromRegistry != null) type = fromRegistry;
        else if (globals.has(lower)) type = 'global';
        else type = 'other';
        const key = sectionKey('rulesmo', sec.name);
        rulesRows.push(this.makeMeta('rulesmo', sec.name, type, sec.headerIndex + 1, key, createdMap));
        this.typeMap.set(key, type);
      }
      rulesRows.sort((a, b) => {
        const ca = typeOrderIndex(a.type);
        const cb = typeOrderIndex(b.type);
        if (ca !== cb) return ca - cb;
        return a.line - b.line;
      });
    }

    const artRows: SectionMeta[] = [];
    if (art != null) {
      for (const sec of art.sections) {
        const key = sectionKey('artmo', sec.name);
        artRows.push(this.makeMeta('artmo', sec.name, 'art', sec.headerIndex + 1, key, createdMap));
        this.typeMap.set(key, 'art');
      }
      artRows.sort((a, b) => a.line - b.line);
    }

    for (const meta of rulesRows) items.push(meta);
    for (const meta of artRows) items.push(meta);

    this.items = items;
    for (const meta of items) {
      const key = sectionKey(meta.file, meta.name);
      const list = this.byKey.get(key);
      if (list == null) this.byKey.set(key, [meta]);
      else list.push(meta);
    }
    return this.items;
  }

  /** 当前段列表（只读引用，调用方不要修改） */
  all(): readonly SectionMeta[] {
    return this.items;
  }

  /** 段总数 */
  get size(): number {
    return this.items.length;
  }

  /** 按 file+name 取段（大小写不敏感；同名取第一个） */
  get(file: FileId, name: string): SectionMeta | null {
    if (!name) return null;
    const list = this.byKey.get(sectionKey(file, name));
    return list != null && list.length > 0 ? list[0] : null;
  }

  /** 按 file+name 取段类型（未建索引返回 null） */
  typeOf(file: FileId, name: string): SectionType | null {
    return this.typeMap.get(sectionKey(file, name)) ?? null;
  }

  /** 程序创建（带标记注释）的段列表 */
  createdSections(): SectionMeta[] {
    return this.items.filter((item) => item.created != null);
  }

  /** 按类型统计段数 */
  countByType(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const type of SECTION_TYPE_ORDER) out[type] = 0;
    for (const item of this.items) out[item.type] = (out[item.type] ?? 0) + 1;
    return out;
  }

  /**
   * 搜索：注册名 / 中文名 / 英文名 / 段头 label 子串，大小写不敏感。
   * q 为空时返回全部（受 types/starredOnly 过滤）；结果按匹配度降序、同匹配度星标置顶。
   */
  search(query: string, options?: SectionSearchOptions): SearchResult {
    const q = (query ?? '').trim().toLowerCase();
    const types = options?.types != null && options.types.length > 0 ? new Set<SectionType>(options.types) : null;
    const starredOnly = options?.starredOnly === true;
    const limit = options?.limit != null && options.limit > 0 ? Math.trunc(options.limit) : 200;
    const offset = options?.offset != null && options.offset > 0 ? Math.trunc(options.offset) : 0;

    const matchedItems: { item: SectionMeta; matched: string; score: number }[] = [];
    for (const item of this.items) {
      if (types != null && !types.has(item.type)) continue;
      if (starredOnly && !item.starred) continue;
      const match = this.matchItem(item, q);
      if (match == null) continue;
      matchedItems.push({ item, matched: match.matched, score: match.score });
    }
    matchedItems.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      if (a.item.starred !== b.item.starred) return a.item.starred ? -1 : 1;
      if (a.item.name !== b.item.name) return a.item.name < b.item.name ? -1 : 1;
      // 同名段（rulesmo 与 artmo 各有一个）时 rulesmo 优先，便于直接打开规则段
      if (a.item.file !== b.item.file) return a.item.file === 'rulesmo' ? -1 : 1;
      return a.item.line - b.item.line;
    });

    const total = matchedItems.length;
    const sliced = matchedItems.slice(offset, offset + limit);
    const resultItems: SearchItem[] = sliced.map((entry) => ({ meta: entry.item, matched: entry.matched }));
    return { total, items: resultItems, limit, offset };
  }

  // ---------------------------------------------------------------- 内部

  private makeMeta(
    file: FileId,
    name: string,
    type: SectionType,
    line: number,
    key: string,
    createdMap: Map<string, CreatedMarker>,
  ): SectionMeta {
    const entry = this.nameMap.get(key);
    const created = createdMap.get(key) ?? null;
    const cn = entry != null && entry.cn.length > 0 ? entry.cn : created != null ? created.cn : '';
    const en = entry != null && entry.en.length > 0 ? entry.en : created != null ? created.en : '';
    return {
      file,
      name,
      type,
      cn,
      en,
      label: entry == null ? '' : entry.label,
      line,
      starred: isStarred(this.stars, file, name),
      created,
    };
  }

  /** 返回 {matched, score} 或 null（不匹配） */
  private matchItem(item: SectionMeta, q: string): { matched: string; score: number } | null {
    if (q.length === 0) return { matched: 'name', score: 0 };
    const name = item.name.toLowerCase();
    if (name === q) return { matched: 'name', score: 100 };
    if (name.startsWith(q)) return { matched: 'name', score: 90 };
    if (name.includes(q)) return { matched: 'name', score: 80 };
    const cn = item.cn.toLowerCase();
    if (cn.length > 0) {
      if (cn === q) return { matched: 'cn', score: 70 };
      if (cn.includes(q)) return { matched: 'cn', score: 60 };
    }
    const en = item.en.toLowerCase();
    if (en.length > 0) {
      if (en === q) return { matched: 'en', score: 55 };
      if (en.includes(q)) return { matched: 'en', score: 50 };
    }
    const label = item.label.toLowerCase();
    if (label.length > 0 && label.includes(q)) return { matched: 'label', score: 40 };
    return null;
  }
}

/** 12 张注册表：注册名（小写）→ 类型；先注册者优先（与 extract_kb.py build_type_map 一致） */
function buildRegistryTypeMap(doc: IniDocument): Map<string, SectionType> {
  const map = new Map<string, SectionType>();
  for (const sec of doc.sections) {
    const registry = SECTION_REGISTRIES.find((r) => r.table.toLowerCase() === sec.name.toLowerCase());
    if (registry == null) continue;
    for (const line of sec.keyLines) {
      const key = line.key as string;
      if (!/^\d+$/.test(key)) continue;
      const value = splitKeyValue(line.raw).value;
      if (value.length === 0) continue;
      const lower = value.toLowerCase();
      if (!map.has(lower)) map.set(lower, registry.type);
    }
  }
  return map;
}

/** 段名 → 类型查询函数（供 ReferenceIndex 注入；需先 build） */
export type SectionTypeLookup = (file: FileId, name: string) => SectionType | null;

/** 构造 SectionTypeLookup（未命中返回 null；ReferenceIndex 会再按注册表推断） */
export function makeSectionTypeLookup(index: SectionIndex): SectionTypeLookup {
  return (file: FileId, name: string): SectionType | null => {
    const type = index.typeOf(file, name);
    if (type != null) return type;
    const meta = index.get(file, name);
    return meta == null ? null : meta.type;
  };
}

/** 确保 sections.tsv 路径存在（不存在时返回 null，不抛错，供 app 层选择默认值） */
export function resolveSectionsTsvPath(candidate?: string | null): string | null {
  const p = candidate != null && candidate.length > 0 ? candidate : defaultSectionsTsvPath();
  try {
    return fs.statSync(p).isFile() ? p : null;
  } catch {
    return null;
  }
}

/** 校验段类型是否合法（API 参数校验用） */
export function isSectionType(value: string): value is SectionType {
  return (SECTION_TYPE_ORDER as readonly string[]).includes(value);
}

/** 类型名 → 中文显示名（供服务层错误提示用，不影响分类） */
export function sectionTypeLabel(type: SectionType): string {
  switch (type) {
    case 'building':
      return '建筑';
    case 'infantry':
      return '步兵';
    case 'vehicle':
      return '载具';
    case 'aircraft':
      return '飞行器';
    case 'weapon':
      return '武器';
    case 'projectile':
      return '抛射体';
    case 'warhead':
      return '弹头';
    case 'superweapon':
      return '超级武器';
    case 'animation':
      return '动画';
    case 'art':
      return '美术资源';
    case 'global':
      return '全局规则';
    default:
      return '其它';
  }
}

/** 名称映射条目构造（供测试/构建脚本使用） */
export function nameEntry(file: FileId, name: string, cn = '', en = '', label = ''): SectionNameEntry {
  return { file, name, cn, en, label };
}

/** 空索引实例的便捷构造（构造失败抛 ServiceError 的兜底，实际不会发生） */
export function emptySectionIndex(): SectionIndex {
  try {
    return new SectionIndex();
  } catch {
    throw new ServiceError('INTERNAL', '创建段索引失败');
  }
}
