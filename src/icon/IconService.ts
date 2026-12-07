/**
 * IconService —— 图标工坊服务（v2.2）
 *
 * 职责：
 * 1) 图标库目录：扫描 artmo CameoPCX / AltCameoPCX 与 rulesmo SidebarPCX，
 *    结合四个单位注册表、Image= 反查与 ra2md.csf，得到「图标 ↔ 单位 ↔ 中文名」映射；
 * 2) 目标解析：rulesmo 单位/超武段 → ART 段（Image= 或同名）→ 当前 Cameo/Alt/Sidebar、
 *    UIName/CSF 标签、共享情况、建议文件名/标签；
 * 3) 计划（preview）：把前端缩放好的 60×48 RGBA 量化成 8bpp 调色板 → PCX，
 *    计算将写入的 PCX / CSF / artmo / rulesmo 字段差异与备份清单（不落盘）；
 * 4) 保存（save）：备份 → 写 PCX → 写 CSF（重新解析自校验）→ 经 EditService 写 ini → 返回结果；
 *    任一步失败尽力回滚已写 PCX/CSF。
 *
 * 安全约束：
 * - 只写游戏根目录散装 .pcx、ra2md.csf、rulesmo.ini、artmo.ini（用户点击保存时）；
 * - 所有文件写前备份到「工具备份」，ini 变化沿用 EditService 的 7 列变更日志；
 * - 本服务不直接操作 SQLite（由 app 层记录备份/变更历史）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import type {
  BackupInfo,
  CreatedIconRecord,
  CreatedIconSnapshot,
  CsfSearchResult,
  CsfSummary,
  FileId,
  FileStat,
  IconCatalog,
  IconEntry,
  IconFieldChange,
  IconFile,
  IconImageData,
  IconKind,
  IconPlan,
  IconPlanChanges,
  IconPlanRequest,
  IconSaveOptions,
  IconSaveResult,
  IconTarget,
  SaveChange,
  SectionType,
} from '../types.ts';
import { splitKeyValue, computeSha256 } from '../ini/document.ts';
import { writeFileAtomicSync } from '../ini/atomic.ts';
import { ServiceError } from '../ini/errors.ts';
import { ensureDir, formatDateTime, formatFileTimestamp, sanitizeFilePart } from '../services/utils.ts';
import type { BackupService } from '../services/BackupService.ts';
import type { EditService, EditRegistrationMarkerChange, EditSectionMarkerChange } from '../services/EditService.ts';
import type { FileStore } from '../services/FileStore.ts';
import type { SectionIndex } from '../services/SectionIndex.ts';
import { CsfDocument, parseCsf } from './csf.ts';
import { decodePcx, encodePcx, indexedToPng, quantizeRgba, readPcxSize } from './pcx.ts';

const ICON_KINDS: IconKind[] = ['CameoPCX', 'AltCameoPCX', 'SidebarPCX'];
const REGISTRY_TABLES: { table: string; type: SectionType }[] = [
  { table: 'InfantryTypes', type: 'infantry' },
  { table: 'VehicleTypes', type: 'vehicle' },
  { table: 'AircraftTypes', type: 'aircraft' },
  { table: 'BuildingTypes', type: 'building' },
];
const TYPE_ORDER: SectionType[] = ['building', 'infantry', 'vehicle', 'aircraft', 'superweapon', 'weapon', 'projectile', 'warhead', 'animation', 'art', 'global', 'other'];
const PCX_NAME_RE = /^[A-Za-z0-9_.-]{1,64}\.pcx$/i;
const CSF_LABEL_RE = /^[\x20-\x7e]{1,255}$/;
const ICON_WIDTH = 60;
const ICON_HEIGHT = 48;
const ALLOWED_TARGET_TYPES: SectionType[] = ['building', 'infantry', 'vehicle', 'aircraft', 'superweapon'];

interface SectionKey {
  key: string;
  value: string;
}

interface PlanInternal {
  plan: IconPlan;
  mode: 'replace' | 'register';
  pcxBuffer: Buffer;
  pcxPath: string;
  pcxExists: boolean;
  altPcxPath: string;
  altPcxExists: boolean;
  /** AltCameoPCX 的图像数据（普通/精英双图）；altCameo 关闭时为 null */
  altPcxBuffer: Buffer | null;
  /** AltCameo 量化预览 PNG（给前端展示） */
  altPng: Buffer | null;
  writePcx: boolean;
  csf?: { path: string; previous: Buffer | null; next: Buffer; label: string; action: 'add' | 'update' | 'unchanged' };
  changes: SaveChange[];
  newSections: { file: FileId; raw: string }[];
  /** v1.10：自建图标关键词（段首注释 / 注册行尾注释） */
  markers: EditSectionMarkerChange[];
  registrationMarkers: EditRegistrationMarkerChange[];
  /** v1.10：保存成功后登记到 created_icons 的记录 */
  createdIcon: CreatedIconRecord | null;
  expectedSha: Partial<Record<'rulesmo' | 'artmo' | 'csf', string>> | null;
  iniWarnings: string[];
}

export interface IconServiceOptions {
  /** 游戏根目录（含 rulesmo.ini / artmo.ini / ra2md.csf） */
  gameRoot: string;
  /** 缩略图资源目录（默认 <gameRoot>/iniviewer/缩略图资源） */
  resourceDir?: string;
  /** 备份目录（写前备份 PCX/CSF） */
  backupDir: string;
  store: FileStore;
  sectionIndex: SectionIndex;
  backup: BackupService;
  editService: EditService | null;
  now?: () => Date;
}

function sha256(buf: Uint8Array | Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function trimOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 把 ini 值规整成图标文件名（去引号、去路径、去行尾注释残留） */
export function normalizeIconFileName(raw: string | null | undefined): string {
  let value = trimOrEmpty(raw);
  if (!value) return '';
  if (value.length >= 2 && value[0] === '"' && value[value.length - 1] === '"') value = value.slice(1, -1).trim();
  const semicolon = value.indexOf(';');
  if (semicolon >= 0) value = value.slice(0, semicolon).trim();
  value = value.replace(/\\/g, '/');
  const base = value.split('/').pop() || '';
  return base.trim();
}

function typeSortIndex(type: SectionType): number {
  const i = TYPE_ORDER.indexOf(type);
  return i < 0 ? TYPE_ORDER.length : i;
}

function kindSortIndex(kind: IconKind): number {
  return ICON_KINDS.indexOf(kind);
}

function asciiLower(value: string): string {
  return value.toLowerCase();
}

export class IconService {
  readonly gameRoot: string;
  readonly resourceDir: string;
  readonly backupDir: string;
  readonly csfPath: string;

  readonly #store: FileStore;
  readonly #sectionIndex: SectionIndex;
  readonly #backup: BackupService;
  readonly #editService: EditService | null;
  readonly #now: () => Date;

  #csfCache: {
    mtimeMs: number;
    size: number;
    doc: CsfDocument | null;
    bytes: Buffer | null;
    summary: CsfSummary;
  } | null = null;

  constructor(options: IconServiceOptions) {
    if (!options || !options.gameRoot) throw new ServiceError('BAD_REQUEST', '图标工坊需要游戏根目录');
    this.gameRoot = path.resolve(options.gameRoot);
    this.resourceDir = path.resolve(options.resourceDir || path.join(this.gameRoot, 'iniviewer', '缩略图资源'));
    this.backupDir = path.resolve(options.backupDir || path.join(this.gameRoot, 'iniviewer', '工具备份'));
    this.csfPath = path.join(this.gameRoot, 'ra2md.csf');
    this.#store = options.store;
    this.#sectionIndex = options.sectionIndex;
    this.#backup = options.backup;
    this.#editService = options.editService;
    this.#now = options.now == null ? () => new Date() : options.now;
  }

  private get rules() {
    return this.#store.requireDoc('rulesmo');
  }

  /* ============================================================
   * 基础扫描
   * ============================================================ */

  /** ini 段内若干键（大小写不敏感；重复键取第一条） */
  private sectionKeys(doc: ReturnType<FileStore['requireDoc']>, sectionName: string): Map<string, SectionKey> {
    const map = new Map<string, SectionKey>();
    const section = doc.findSection(sectionName);
    if (!section) return map;
    for (const line of section.keyLines) {
      const parts = splitKeyValue(line.raw);
      const key = parts.left.trim();
      if (!key) continue;
      const upper = key.toUpperCase();
      if (!map.has(upper)) map.set(upper, { key, value: parts.value });
    }
    return map;
  }

  private sectionHas(doc: ReturnType<FileStore['requireDoc']>, sectionName: string, key: string): boolean {
    return this.sectionKeys(doc, sectionName).has(key.toUpperCase());
  }

  /** 四个注册表：注册名（大写）→ 段名/类型 */
  private buildRegistry(): Map<string, { section: string; type: SectionType }> {
    const rules = this.rules;
    const map = new Map<string, { section: string; type: SectionType }>();
    for (const { table, type } of REGISTRY_TABLES) {
      const section = rules.findSection(table);
      if (!section) continue;
      for (const line of section.keyLines) {
        const parts = splitKeyValue(line.raw);
        const name = parts.value.trim();
        if (!name) continue;
        const upper = name.toUpperCase();
        if (!map.has(upper)) map.set(upper, { section: name, type });
      }
    }
    return map;
  }

  /** Image= 映射：ART 段名（大写）→ 引用它的单位段名列表 */
  private buildImageOwners(): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const section of this.rules.sections) {
      const keys = this.sectionKeys(this.rules, section.name);
      const image = normalizeIconFileName(keys.get('IMAGE')?.value || '');
      if (!image) continue;
      const upper = image.toUpperCase();
      const list = map.get(upper) || [];
      if (!list.includes(section.name)) list.push(section.name);
      map.set(upper, list);
    }
    return map;
  }

  /** 解析 UIName → CSF 实际 label（大小写以文件为准）与文本 */
  private resolveCsfLabel(csf: CsfDocument | null, uiname: string): { label: string; text: string } {
    const raw = trimOrEmpty(uiname);
    if (!csf || !raw) return { label: '', text: '' };
    const candidates = [raw];
    if (/^NAME:/i.test(raw)) candidates.push(`Name:${raw.slice(5)}`);
    if (/^Name:/i.test(raw)) candidates.push(`NAME:${raw.slice(5)}`);
    for (const candidate of candidates) {
      const actual = csf.actualLabel(candidate);
      if (actual) return { label: actual, text: csf.get(actual) ?? '' };
    }
    const fallback = /^NAME:/i.test(raw) ? `Name:${raw.slice(5)}` : raw;
    return { label: fallback, text: '' };
  }

  /* ============================================================
   * CSF 读取 / 缓存
   * ============================================================ */

  private loadCsf(force = false): { doc: CsfDocument | null; bytes: Buffer | null; summary: CsfSummary } {
    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(this.csfPath);
    } catch {
      stat = null;
    }
    if (!force && this.#csfCache != null) {
      if (stat == null && !this.#csfCache.summary.exists) return this.#cacheAsResult();
      if (stat != null && this.#csfCache.summary.exists && stat.mtimeMs === this.#csfCache.mtimeMs && stat.size === this.#csfCache.size) {
        return this.#cacheAsResult();
      }
    }
    const summary: CsfSummary = {
      path: this.csfPath,
      exists: false,
      bytes: 0,
      sha256: '',
      labels: 0,
      strings: 0,
      waveBlocks: 0,
      language: 0,
    };
    if (stat != null) {
      try {
        const bytes = fs.readFileSync(this.csfPath);
        const doc = CsfDocument.parse(bytes);
        summary.exists = true;
        summary.bytes = bytes.length;
        summary.sha256 = sha256(bytes);
        summary.labels = doc.count();
        summary.strings = doc.records.reduce((sum, record) => sum + record.chunks.length, 0);
        summary.waveBlocks = doc.records.reduce(
          (sum, record) => sum + record.chunks.filter((chunk) => chunk.type === 'WRTS').length,
          0
        );
        summary.language = doc.language;
        this.#csfCache = { mtimeMs: stat.mtimeMs, size: stat.size, doc, bytes, summary };
        return { doc, bytes, summary };
      } catch (err) {
        summary.exists = true;
        summary.bytes = stat.size;
        this.#csfCache = null;
        throw new ServiceError('INVALID_INI', `ra2md.csf 解析失败：${(err as Error).message}`, { path: this.csfPath });
      }
    }
    this.#csfCache = { mtimeMs: 0, size: 0, doc: null, bytes: null, summary };
    return { doc: null, bytes: null, summary };
  }

  #cacheAsResult(): { doc: CsfDocument | null; bytes: Buffer | null; summary: CsfSummary } {
    const cache = this.#csfCache as NonNullable<IconService['#csfCache']>;
    return { doc: cache.doc, bytes: cache.bytes, summary: cache.summary };
  }

  /* ============================================================
   * 图标文件扫描
   * ============================================================ */

  private listDirPcx(dir: string): Map<string, { name: string; bytes: number; mtime: string }> {
    const map = new Map<string, { name: string; bytes: number; mtime: string }>();
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return map;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.pcx')) continue;
      try {
        const stat = fs.statSync(path.join(dir, entry.name));
        map.set(entry.name.toLowerCase(), { name: entry.name, bytes: stat.size, mtime: stat.mtime.toISOString() });
      } catch {
        /* ignore */
      }
    }
    return map;
  }

  /** 游戏根目录散装 .pcx（root 优先） */
  private rootPcxMap(): Map<string, { name: string; bytes: number; mtime: string }> {
    return this.listDirPcx(this.gameRoot);
  }

  private resourcePcxMap(): Map<string, { name: string; bytes: number; mtime: string }> {
    return this.listDirPcx(this.resourceDir);
  }

  private readPcxInfo(absolutePath: string): { width: number; height: number; bytes: number } {
    try {
      const bytes = fs.readFileSync(absolutePath);
      const size = readPcxSize(bytes);
      return { width: size?.width ?? 0, height: size?.height ?? 0, bytes: bytes.length };
    } catch {
      return { width: 0, height: 0, bytes: 0 };
    }
  }

  /* ============================================================
   * 图标库 catalog
   * ============================================================ */

  catalog(): IconCatalog {
    const warnings: string[] = [];
    const rules = this.rules;
    const art = this.#store.requireDoc('artmo');
    const csf = this.loadCsf().doc;
    const csfSummary = this.loadCsf().summary;
    const rootMap = this.rootPcxMap();
    const resourceMap = this.resourcePcxMap();
    if (resourceMap.size === 0) {
      warnings.push(`图标资源目录为空或不存在：${this.resourceDir}（可参考 iniviewer\\缩略图资源 解包）`);
    }
    if (!csfSummary.exists) warnings.push(`未找到 ra2md.csf：${this.csfPath}（中文名将为空）`);
    const registry = this.buildRegistry();
    const imageOwners = this.buildImageOwners();

    const pcxInfoCache = new Map<string, { width: number; height: number; bytes: number; exists: boolean; source: 'root' | 'resource' | 'missing' }>();
    const resolvePcx = (name: string): { width: number; height: number; bytes: number; exists: boolean; source: 'root' | 'resource' | 'missing' } => {
      const key = asciiLower(name);
      const hit = pcxInfoCache.get(key);
      if (hit) return hit;
      const rootHit = rootMap.get(key);
      const resourceHit = resourceMap.get(key);
      let info: { width: number; height: number; bytes: number; exists: boolean; source: 'root' | 'resource' | 'missing' };
      if (rootHit) {
        const detail = this.readPcxInfo(path.join(this.gameRoot, rootHit.name));
        info = { ...detail, exists: true, source: 'root' };
      } else if (resourceHit) {
        const detail = this.readPcxInfo(path.join(this.resourceDir, resourceHit.name));
        info = { ...detail, exists: true, source: 'resource' };
      } else {
        info = { width: 0, height: 0, bytes: 0, exists: false, source: 'missing' };
      }
      pcxInfoCache.set(key, info);
      return info;
    };

    const entries: IconEntry[] = [];
    const entryKeys = new Set<string>();
    const pushArtEntry = (sectionName: string, kind: IconKind): void => {
      const keys = this.sectionKeys(art, sectionName);
      const rawValue = keys.get(kind.toUpperCase())?.value;
      if (rawValue == null || !rawValue.trim()) return;
      const pcx = normalizeIconFileName(rawValue);
      if (!pcx) return;
      const identity = `${kind}\u0001${sectionName}\u0001${pcx}`.toLowerCase();
      if (entryKeys.has(identity)) return;
      entryKeys.add(identity);
      const upper = sectionName.toUpperCase();
      const fromRegistry = registry.get(upper);
      const owners = imageOwners.get(upper) || [];
      const unit = fromRegistry ? fromRegistry.section : owners[0] || sectionName;
      const type = fromRegistry ? fromRegistry.type : this.#sectionIndex.typeOf('rulesmo', unit) ?? 'other';
      const unitKeys = this.sectionKeys(rules, unit);
      const uiname = unitKeys.get('UINAME')?.value?.trim() || '';
      const en = unitKeys.get('NAME')?.value?.trim() || '';
      const csfLabelHit = this.resolveCsfLabel(csf, uiname);
      const info = resolvePcx(pcx);
      const sharedBy = owners.filter((owner) => owner.toUpperCase() !== unit.toUpperCase());
      entries.push({
        kind,
        file: 'artmo',
        section: sectionName,
        type,
        unit,
        cn: csfLabelHit.text,
        en,
        uiname,
        csfLabel: csfLabelHit.label,
        csfText: csfLabelHit.text,
        pcx,
        source: info.source,
        exists: info.exists,
        width: info.width,
        height: info.height,
        bytes: info.bytes,
        sharedBy,
      });
    };

    for (const section of art.sections) {
      pushArtEntry(section.name, 'CameoPCX');
      pushArtEntry(section.name, 'AltCameoPCX');
    }

    const pushSidebarEntry = (sectionName: string): void => {
      const keys = this.sectionKeys(rules, sectionName);
      const rawValue = keys.get('SIDEBARPCX')?.value;
      if (rawValue == null || !rawValue.trim()) return;
      const pcx = normalizeIconFileName(rawValue);
      if (!pcx) return;
      const identity = `sidebarpcx\u0001${sectionName}\u0001${pcx}`.toLowerCase();
      if (entryKeys.has(identity)) return;
      entryKeys.add(identity);
      const upper = sectionName.toUpperCase();
      const fromRegistry = registry.get(upper);
      const unit = fromRegistry ? fromRegistry.section : sectionName;
      const type = fromRegistry ? fromRegistry.type : this.#sectionIndex.typeOf('rulesmo', sectionName) ?? 'superweapon';
      const unitKeys = this.sectionKeys(rules, unit);
      const uiname = unitKeys.get('UINAME')?.value?.trim() || '';
      const en = unitKeys.get('NAME')?.value?.trim() || '';
      const csfLabelHit = this.resolveCsfLabel(csf, uiname);
      const info = resolvePcx(pcx);
      entries.push({
        kind: 'SidebarPCX',
        file: 'rulesmo',
        section: sectionName,
        type,
        unit,
        cn: csfLabelHit.text,
        en,
        uiname,
        csfLabel: csfLabelHit.label,
        csfText: csfLabelHit.text,
        pcx,
        source: info.source,
        exists: info.exists,
        width: info.width,
        height: info.height,
        bytes: info.bytes,
        sharedBy: [],
      });
    };
    for (const section of rules.sections) pushSidebarEntry(section.name);

    entries.sort(
      (a, b) =>
        kindSortIndex(a.kind) - kindSortIndex(b.kind) ||
        typeSortIndex(a.type) - typeSortIndex(b.type) ||
        a.unit.localeCompare(b.unit, 'en') ||
        a.pcx.localeCompare(b.pcx, 'en')
    );

    const referencedByName = new Map<string, number>();
    for (const entry of entries) {
      const key = asciiLower(entry.pcx);
      referencedByName.set(key, (referencedByName.get(key) || 0) + 1);
    }
    const files: IconFile[] = [];
    const names = new Set<string>([...resourceMap.keys(), ...rootMap.keys()]);
    for (const key of names) {
      const rootHit = rootMap.get(key);
      const resourceHit = resourceMap.get(key);
      const chosen = rootHit || resourceHit;
      if (!chosen) continue;
      const info = this.readPcxInfo(path.join(rootHit ? this.gameRoot : this.resourceDir, chosen.name));
      files.push({
        name: chosen.name,
        source: rootHit && resourceHit ? 'both' : rootHit ? 'root' : 'resource',
        bytes: info.bytes,
        mtime: chosen.mtime,
        width: info.width,
        height: info.height,
        referenced: referencedByName.get(key) || 0,
      });
    }
    files.sort((a, b) => a.name.localeCompare(b.name, 'en'));

    const stats = {
      files: files.length,
      entries: entries.length,
      referenced: new Set(entries.map((entry) => asciiLower(entry.pcx))).size,
      missing: entries.filter((entry) => !entry.exists).length,
    };
    return {
      paths: {
        gameRoot: this.gameRoot,
        resourceDir: this.resourceDir,
        csfPath: this.csfPath,
        backupDir: this.backupDir,
      },
      files,
      entries,
      csf: csfSummary,
      stats,
      warnings,
    };
  }

  /** 读取指定 PCX 并转成 PNG（scale 倍最近邻放大）。 */
  imagePng(name: string, scale = 1): Buffer | null {
    const safe = normalizeIconFileName(name);
    if (!safe || /[\\/]/.test(name) || safe !== path.basename(name)) return null;
    const lower = asciiLower(safe);
    const rootMap = this.rootPcxMap();
    const resourceMap = this.resourcePcxMap();
    const rootHit = rootMap.get(lower);
    const resourceHit = resourceMap.get(lower);
    const filePath = rootHit
      ? path.join(this.gameRoot, rootHit.name)
      : resourceHit
        ? path.join(this.resourceDir, resourceHit.name)
        : '';
    if (!filePath) return null;
    try {
      const image = decodePcx(fs.readFileSync(filePath));
      return indexedToPng(image, scale);
    } catch (err) {
      throw new ServiceError('INVALID_INI', `PCX 解码失败：${(err as Error).message}`, { file: filePath });
    }
  }

  csfSearch(query: string, limit = 200, offset = 0): CsfSearchResult {
    const { doc, summary } = this.loadCsf();
    if (!doc) return { total: 0, items: [], meta: summary };
    const q = trimOrEmpty(query).toLowerCase();
    const items = doc.records
      .filter((record) => {
        if (!q) return true;
        const text = record.chunks[0]?.text ?? '';
        return record.label.toLowerCase().includes(q) || text.toLowerCase().includes(q);
      })
      .map((record) => ({ label: record.label, text: record.chunks[0]?.text ?? '' }));
    const safeLimit = Math.max(1, Math.min(1000, Math.trunc(limit) || 200));
    const safeOffset = Math.max(0, Math.trunc(offset) || 0);
    return { total: items.length, items: items.slice(safeOffset, safeOffset + safeLimit), meta: summary };
  }

  /* ============================================================
   * 目标解析
   * ============================================================ */

  target(sectionName: string): IconTarget {
    const section = trimOrEmpty(sectionName);
    const rules = this.rules;
    const art = this.#store.requireDoc('artmo');
    const { doc: csf } = this.loadCsf();
    const exists = Boolean(section) && rules.hasSection(section);
    const type = exists ? this.#sectionIndex.typeOf('rulesmo', section) ?? 'other' : 'other';
    const warnings: string[] = [];
    if (!exists) {
      return {
        found: false,
        file: 'rulesmo',
        section,
        type,
        iconMode: 'artmo',
        artSection: section,
        artExists: false,
        artOwn: true,
        sharedBy: [],
        current: { cameo: '', altCameo: '', sidebarPcx: '', uiname: '', name: '', csfLabel: '', csfText: '', cn: '', en: '' },
        suggested: {
          pcxFileName: this.suggestPcxFileName(section, ''),
          altPcxFileName: this.altNameFor(this.suggestPcxFileName(section, '')),
          csfLabel: `Name:${section}`,
          labelStrategy: 'new',
        },
        warnings: [`rulesmo.ini 中不存在段 [${section || '（空）'}]`],
      };
    }

    const keys = this.sectionKeys(rules, section);
    const sidebarPcx = normalizeIconFileName(keys.get('SIDEBARPCX')?.value || '');
    const iconMode: 'artmo' | 'sidebar' = keys.has('SIDEBARPCX') ? 'sidebar' : 'artmo';
    const uiname = keys.get('UINAME')?.value?.trim() || '';
    const en = keys.get('NAME')?.value?.trim() || '';
    const csfLabelHit = this.resolveCsfLabel(csf, uiname);
    const created = this.#sectionIndex.createdSections().some((meta) => meta.file === 'rulesmo' && asciiLower(meta.name) === asciiLower(section));

    if (!ALLOWED_TARGET_TYPES.includes(type)) {
      warnings.push(`段类型 ${type} 不是可注册图标的单位/超武类型（仍可尝试，但游戏可能不显示图标）`);
    }

    let artSection = section;
    let artExists = false;
    let artOwn = true;
    let sharedBy: string[] = [];
    let cameo = '';
    let altCameo = '';
    if (iconMode === 'artmo') {
      const image = normalizeIconFileName(keys.get('IMAGE')?.value || '');
      artSection = image || section;
      artExists = art.hasSection(artSection);
      const owners = this.buildImageOwners().get(artSection.toUpperCase()) || [];
      const registry = this.buildRegistry();
      const registrySelf = registry.get(artSection.toUpperCase());
      const others = owners.filter((owner) => asciiLower(owner) !== asciiLower(section));
      if (registrySelf && asciiLower(registrySelf.section) !== asciiLower(section) && registrySelf.section.toUpperCase() === artSection.toUpperCase()) {
        if (!others.some((owner) => asciiLower(owner) === asciiLower(registrySelf.section))) others.push(registrySelf.section);
      }
      sharedBy = others;
      artOwn = sharedBy.length === 0;
      if (artExists) {
        const artKeys = this.sectionKeys(art, artSection);
        cameo = normalizeIconFileName(artKeys.get('CAMEOPCX')?.value || '');
        altCameo = normalizeIconFileName(artKeys.get('ALTCAMEOPCX')?.value || '');
      } else {
        warnings.push(`未找到 ART 段 [${artSection}]（保存时可自动创建新 ART 段）`);
      }
      if (!artOwn && !created) {
        warnings.push(`ART 段 [${artSection}] 被 ${sharedBy.length} 个其它单位共用（改它会影响这些单位；建议自动创建新 ART 段）`);
      }
      if (created) {
        warnings.push(`该段是「我创建的段」：UIName 可能沿用原型 CSF 键，建议使用「新建独立标签」`);
      }
    } else if (!sidebarPcx) {
      warnings.push('SidebarPCX 键存在但值为空（建议保留原样或稍后设置）');
    }

    // CSF 标签共享情况（用于建议标签策略）
    const labelUsage = new Set<string>();
    if (csfLabelHit.label) {
      const want = csfLabelHit.label.toLowerCase();
      for (const rulesSection of rules.sections) {
        const ui = this.sectionKeys(rules, rulesSection.name).get('UINAME')?.value?.trim() || '';
        const hit = this.resolveCsfLabel(csf, ui);
        if (hit.label && hit.label.toLowerCase() === want) labelUsage.add(rulesSection.name.toLowerCase());
      }
    }
    let labelStrategy: 'new' | 'update' = 'new';
    if (!created && labelUsage.size <= 1 && csfLabelHit.label) labelStrategy = 'update';
    if (!csfLabelHit.label) labelStrategy = 'new';

    // register 模式默认建议一个全新文件名（避免无意覆盖原型/共享图标）；替换现有图标请用 replace 模式或手动填写
    const suggestedPcx = this.suggestPcxFileName(section, '');
    return {
      found: true,
      file: 'rulesmo',
      section,
      type,
      iconMode,
      artSection,
      artExists,
      artOwn,
      sharedBy,
      current: {
        cameo,
        altCameo,
        sidebarPcx,
        uiname,
        name: en,
        csfLabel: csfLabelHit.label,
        csfText: csfLabelHit.text,
        cn: csfLabelHit.text,
        en,
      },
      suggested: {
        pcxFileName: suggestedPcx,
        altPcxFileName: this.altNameFor(suggestedPcx),
        csfLabel: labelStrategy === 'update' && csfLabelHit.label ? csfLabelHit.label : `Name:${section}`,
        labelStrategy,
      },
      warnings,
    };
  }

  private suggestPcxFileName(section: string, current: string): string {
    if (current) return current;
    const base = sanitizeFilePart(section).toLowerCase().replace(/[^a-z0-9_.-]/g, '') || 'newicon';
    const candidates = [`${base}icon.pcx`, `${base}icon2.pcx`, `${base}icon3.pcx`];
    const root = this.rootPcxMap();
    const resource = this.resourcePcxMap();
    for (const candidate of candidates) {
      const key = candidate.toLowerCase();
      if (!root.has(key) && !resource.has(key)) return candidate;
    }
    return `${base}icon9.pcx`;
  }

  /** 生成不冲突的 ART 段名（artmo 中不存在即可） */
  private uniqueArtName(base: string): string {
    const art = this.#store.requireDoc('artmo');
    let name = base;
    let n = 2;
    while (art.hasSection(name)) {
      name = `${base}${n}`;
      n += 1;
      if (n > 999) break;
    }
    return name;
  }

  /* ============================================================
   * 计划构建
   * ============================================================ */

  plan(request: IconPlanRequest): IconPlan {
    return this.buildPlan(request).plan;
  }

  private decodeAndQuantize(image: IconImageData): { indexed: Uint8Array; palette: Uint8Array; colors: number; pcx: Buffer; png: Buffer } {
    if (image == null || typeof image !== 'object') throw new ServiceError('BAD_REQUEST', '缺少 image 参数');
    if (image.width !== ICON_WIDTH || image.height !== ICON_HEIGHT) {
      throw new ServiceError('BAD_REQUEST', `图片必须是 ${ICON_WIDTH}×${ICON_HEIGHT}（前端缩放到该尺寸后再提交）`);
    }
    if (typeof image.rgbaBase64 !== 'string' || !image.rgbaBase64) throw new ServiceError('BAD_REQUEST', '缺少 image.rgbaBase64');
    let rgba: Buffer;
    try {
      rgba = Buffer.from(image.rgbaBase64, 'base64');
    } catch {
      throw new ServiceError('BAD_REQUEST', 'image.rgbaBase64 不是合法 base64');
    }
    if (rgba.length < image.width * image.height * 4) {
      throw new ServiceError('BAD_REQUEST', `RGBA 数据长度不足：${rgba.length} < ${image.width * image.height * 4}`);
    }
    const quantized = quantizeRgba(rgba, image.width, image.height);
    const pcx = encodePcx({ width: quantized.width, height: quantized.height, indexed: quantized.indexed, palette: quantized.palette });
    const png = indexedToPng(
      { width: quantized.width, height: quantized.height, indexed: quantized.indexed, palette: quantized.palette },
      4
    );
    return { indexed: quantized.indexed, palette: quantized.palette, colors: quantized.colors, pcx, png };
  }

  private normalizePcxName(raw: string): string {
    const name = trimOrEmpty(raw);
    if (!name || !PCX_NAME_RE.test(name)) {
      throw new ServiceError('BAD_REQUEST', `PCX 文件名不合法（应为 字母/数字/下划线/点/短横线 + .pcx）：${name || '（空）'}`);
    }
    if (name.includes('..') || name.startsWith('.') || name.includes('/') || name.includes('\\')) {
      throw new ServiceError('BAD_REQUEST', `PCX 文件名不能包含路径或特殊片段：${name}`);
    }
    return name;
  }

  private validateExpectedSha(expected: IconPlanRequest['expectedSha']): void {
    if (!expected) return;
    for (const file of ['rulesmo', 'artmo'] as const) {
      const want = expected[file];
      if (!want) continue;
      const current = this.#store.sha256(file);
      if (current !== want) {
        throw new ServiceError('STALE_FILE', `${file}.ini 已被外部修改，请重新加载`, { file, expectedSha: want, currentSha: current });
      }
    }
    if (expected.csf) {
      const { summary } = this.loadCsf();
      if (summary.exists && summary.sha256 !== expected.csf) {
        throw new ServiceError('STALE_FILE', 'ra2md.csf 已被外部修改，请重新加载图标库', {
          file: 'ra2md.csf',
          expectedSha: expected.csf,
          currentSha: summary.sha256,
        });
      }
    }
  }

  private buildPlan(request: IconPlanRequest): PlanInternal {
    if (request == null || typeof request !== 'object') throw new ServiceError('BAD_REQUEST', '请求体必须是对象');
    const mode = request.mode === 'replace' || request.mode === 'register' ? request.mode : null;
    if (!mode) throw new ServiceError('BAD_REQUEST', 'mode 必须是 replace 或 register');
    this.validateExpectedSha(request.expectedSha ?? null);
    const image = this.decodeAndQuantize(request.image);
    const warnings: string[] = [];
    const changes: SaveChange[] = [];
    const newSections: { file: FileId; raw: string }[] = [];
    const options: IconSaveOptions = request.options || {};
    const names = request.names || {};

    if (mode === 'replace') {
      const replaceName = normalizeIconFileName(request.replace?.pcx || request.pcx?.fileName || '');
      if (!replaceName) throw new ServiceError('BAD_REQUEST', 'replace 模式需要 replace.pcx（要覆盖的图标文件名）');
      const pcxName = this.normalizePcxName(replaceName);
      const rootPath = path.join(this.gameRoot, pcxName);
      const exists = fs.existsSync(rootPath);
      const resourceMap = this.resourcePcxMap();
      const inResource = resourceMap.has(pcxName.toLowerCase());
      if (!exists && !inResource) {
        warnings.push(`该文件名既不在游戏根目录、也不在资源目录（将新建散装文件）：${pcxName}`);
      }
      const plan: IconPlan = {
        mode,
        image: {
          width: ICON_WIDTH,
          height: ICON_HEIGHT,
          colors: image.colors,
          bytes: image.pcx.length,
          pngBase64: image.png.toString('base64'),
        },
        pcx: { fileName: pcxName, path: rootPath, exists: exists || inResource, overwrite: exists },
        changes: {},
        backups: (exists ? [rootPath] : []),
        warnings,
      };
      return {
        plan,
        mode,
        pcxBuffer: image.pcx,
        pcxPath: rootPath,
        pcxExists: exists,
        altPcxPath: '',
        altPcxExists: false,
        altPcxBuffer: null,
        altPng: null,
        writePcx: true,
        changes,
        newSections,
        markers: [],
        registrationMarkers: [],
        createdIcon: null,
        expectedSha: request.expectedSha ?? null,
        iniWarnings: [],
      };
    }

    // ── register 模式 ────────────────────────────────────────────
    const targetFile = request.target?.file;
    const targetSection = trimOrEmpty(request.target?.section);
    if (targetFile !== 'rulesmo' || !targetSection) {
      throw new ServiceError('BAD_REQUEST', 'register 模式需要 target={ file:"rulesmo", section }');
    }
    const target = this.target(targetSection);
    if (!target.found) throw new ServiceError('NOT_FOUND', `目标段不存在：[${targetSection}]（rulesmo.ini）`);
    const rules = this.rules;
    const art = this.#store.requireDoc('artmo');
    const pcxName = this.normalizePcxName(request.pcx?.fileName || target.suggested.pcxFileName);
    const rootPath = path.join(this.gameRoot, pcxName);
    const rootExists = fs.existsSync(rootPath);
    const resourceHas = this.resourcePcxMap().has(pcxName.toLowerCase());
    const pcxExists = rootExists || resourceHas;
    if (rootExists) warnings.push(`游戏根目录已存在同名图标，保存前会备份并覆盖：${pcxName}`);
    else if (resourceHas) warnings.push(`资源目录已有同名图标（散装文件会覆盖它）：${pcxName}`);

    const writePcx = options.writePcx !== false;
    const updateArtmo = options.updateArtmo !== false;
    const updateRulesmo = options.updateRulesmo !== false;
    const createArtSection = options.createArtSection !== false;
    const altCameo = options.altCameo === true;
    const cn = trimOrEmpty(names.cn);
    const en = trimOrEmpty(names.en);
    const writeCsf = options.writeCsf != null ? options.writeCsf !== false : Boolean(cn);
    if (writeCsf && !cn) throw new ServiceError('BAD_REQUEST', '写入 CSF 需要填写中文名');
    if (!writePcx && !updateArtmo && !updateRulesmo && !writeCsf) warnings.push('全部写入选项都已关闭：保存将不会产生任何变化');

    // v1.10：自建图标关键词（供「自建内容」定位；写入段首注释 + 注册行尾注释）
    const ICON_MARKER_PREFIX = '; [INI快速编辑器] 自建图标';
    const iconMarkerText = `${ICON_MARKER_PREFIX}：${pcxName}${cn ? `（${cn}）` : ''}`;
    const markerUpdates: EditSectionMarkerChange[] = [];
    const registrationMarkerUpdates: EditRegistrationMarkerChange[] = [];

    // AltCameo：精英化图像（带黄色角标）由前端 canvas 绘制后作为 altImage 提交；缺省则复制主图（旧行为）
    let altPcxName = '';
    let altPcxPath = '';
    let altPcxExists = false;
    let altPcxBuffer: Buffer | null = null;
    let altPng: Buffer | null = null;
    if (altCameo) {
      altPcxName = request.pcx?.altFileName
        ? this.normalizePcxName(String(request.pcx.altFileName))
        : this.altNameFor(pcxName);
      if (asciiLower(altPcxName) === asciiLower(pcxName)) {
        throw new ServiceError('BAD_REQUEST', `AltCameo 文件名不能与主图标相同：${altPcxName}`);
      }
      altPcxPath = path.join(this.gameRoot, altPcxName);
      altPcxExists = fs.existsSync(altPcxPath);
      const altResourceHas = this.resourcePcxMap().has(altPcxName.toLowerCase());
      if (!altPcxExists && altResourceHas) {
        warnings.push(`资源目录已有同名精英化图标（散装文件会覆盖它）：${altPcxName}`);
      }
      const altDecoded = request.altImage ? this.decodeAndQuantize(request.altImage) : null;
      if (altDecoded) {
        altPcxBuffer = altDecoded.pcx;
        altPng = altDecoded.png;
        warnings.push(`同时生成精英化图标（AltCameoPCX）：${altPcxName}`);
      } else {
        altPcxBuffer = image.pcx;
        altPng = image.png;
        warnings.push(`未提供精英化图像（altImage），AltCameoPCX 将复制主图：${altPcxName}`);
      }
    }

    const changesArtmo: IconFieldChange[] = [];
    const changesRulesmo: IconFieldChange[] = [];
    const planChanges: IconPlanChanges = {};
    let createdArt = false;
    let artSection = target.artSection;

    if (target.iconMode === 'artmo') {
      if (!updateArtmo) {
        warnings.push('未勾选「更新 artmo」：新图标不会被 ART 段引用（仅写 PCX / CSF）');
      } else {
        // 需要新建 ART 段：ART 不存在，或 ART 被其它单位共用（改它会波及其它单位）
        const needsNewArt = !target.artExists || !target.artOwn;
        if (needsNewArt) {
          if (!createArtSection) {
            throw new ServiceError(
              'CONFLICT',
              target.artExists
                ? `ART 段 [${target.artSection}] 被 ${target.sharedBy.length} 个其它单位共用；请勾选「自动创建 ART 段」以避免影响其它单位`
                : `缺少 ART 段 [${target.artSection}]；请勾选「自动创建 ART 段」`,
              { artSection: target.artSection, sharedBy: target.sharedBy }
            );
          }
          let newArtName = target.section;
          if (art.hasSection(newArtName)) {
            if (asciiLower(newArtName) === asciiLower(target.artSection)) {
              // 同名 ART 段正好是被共享的那个：换一个不冲突的名字（例如 [XXXART]）
              newArtName = this.uniqueArtName(`${target.section}ART`);
            }
          }
          if (art.hasSection(newArtName)) {
            artSection = newArtName;
            createdArt = false;
          } else {
            const altForNew = altCameo ? altPcxName : '';
            const raw = this.buildNewArtSectionRaw(newArtName, {
              prototype: target.artExists ? target.artSection : '',
              cn,
              en,
              cameo: pcxName,
              alt: altForNew,
              iconMarker: iconMarkerText,
            });
            newSections.push({ file: 'artmo', raw });
            artSection = newArtName;
            createdArt = true;

          }
        }
        if (createdArt) {
          changesArtmo.push({ key: 'CameoPCX', oldValue: '', newValue: pcxName });
          if (altCameo) changesArtmo.push({ key: 'AltCameoPCX', oldValue: '', newValue: altPcxName });
        } else {
          const artKeys = this.sectionKeys(art, artSection);
          const oldCameo = normalizeIconFileName(artKeys.get('CAMEOPCX')?.value || '');
          const oldAlt = normalizeIconFileName(artKeys.get('ALTCAMEOPCX')?.value || '');
          if (oldCameo !== pcxName) changesArtmo.push({ key: 'CameoPCX', oldValue: oldCameo, newValue: pcxName });
          if (altCameo) {
            if (oldAlt !== altPcxName) changesArtmo.push({ key: 'AltCameoPCX', oldValue: oldAlt, newValue: altPcxName });
          }
        }
        if (changesArtmo.length > 0) {
          planChanges.artmo = { section: artSection, create: createdArt, fields: changesArtmo };
          if (!createdArt) {
            for (const field of changesArtmo) {
              changes.push({ file: 'artmo', section: artSection, key: field.key, value: field.newValue });
            }
          }
        }
        if (updateRulesmo && createdArt) {
          const currentImage = normalizeIconFileName(this.sectionKeys(rules, target.section).get('IMAGE')?.value || '');
          if (asciiLower(currentImage) !== asciiLower(artSection)) {
            changesRulesmo.push({ key: 'Image', oldValue: currentImage, newValue: artSection });
          }
        }
      }
    } else {
      if (updateRulesmo) {
        const currentSidebar = normalizeIconFileName(this.sectionKeys(rules, target.section).get('SIDEBARPCX')?.value || '');
        if (currentSidebar !== pcxName) {
          changesRulesmo.push({ key: 'SidebarPCX', oldValue: currentSidebar, newValue: pcxName });
        }
      }
      if (altCameo) {
        warnings.push('超武段没有 AltCameoPCX 字段，已忽略「精英化图标」选项');
        altPcxName = '';
        altPcxPath = '';
        altPcxExists = false;
        altPcxBuffer = null;
        altPng = null;
      }
    }

    // ── CSF ──────────────────────────────────────────────────────
    let csfPlan: PlanInternal['csf'];
    if (writeCsf) {
      const { bytes, summary } = this.loadCsf();
      // 重要：plan 不能修改缓存的 CSF 文档（否则 preview 会污染后续 save 的 oldText/action）
      const base = bytes ? CsfDocument.parse(bytes) : CsfDocument.empty();
      const strategy: 'new' | 'update' = names.labelStrategy === 'new' ? 'new' : names.labelStrategy === 'update' ? 'update' : target.suggested.labelStrategy;
      let label = trimOrEmpty(names.csfLabel) || (strategy === 'update' ? target.suggested.csfLabel : `Name:${target.section}`);
      if (!CSF_LABEL_RE.test(label)) throw new ServiceError('BAD_REQUEST', `CSF 标签不合法（只允许 ASCII 可见字符）：${label}`);
      const existing = base.has(label);
      if (strategy === 'new' && existing) {
        const currentText = base.get(label) ?? '';
        if (currentText !== cn) {
          throw new ServiceError('CONFLICT', `CSF 标签已存在：${label}（当前文本「${currentText}」）；请换一个标签或选择「更新现有标签」`, { label });
        }
      }
      if (strategy === 'update' && !existing) warnings.push(`CSF 标签不存在（将新增）：${label}`);
      const oldText = existing ? base.get(label) ?? '' : '';
      const action = base.setString(label, cn);
      const next = base.toVerifiedBytes();
      csfPlan = { path: this.csfPath, previous: summary.exists ? bytes : null, next, label, action };
      planChanges.csf = { label, action, oldText, newText: cn, labelStrategy: strategy };
      // UIName 指向新标签
      if (updateRulesmo) {
        const currentUiname = trimOrEmpty(this.sectionKeys(rules, target.section).get('UINAME')?.value || '');
        if (asciiLower(currentUiname) !== asciiLower(label)) {
          changesRulesmo.push({ key: 'UIName', oldValue: currentUiname, newValue: label });
        }
      }
    }

    // ── 英文名（Name=） ─────────────────────────────────────────
    if (updateRulesmo && en) {
      const currentName = trimOrEmpty(this.sectionKeys(rules, target.section).get('NAME')?.value || '');
      if (currentName !== en) changesRulesmo.push({ key: 'Name', oldValue: currentName, newValue: en });
    }

    if (changesRulesmo.length > 0 && !updateRulesmo) {
      throw new ServiceError('BAD_REQUEST', '存在 rulesmo 变更但 updateRulesmo=false');
    }
    if (changesRulesmo.length > 0) {
      planChanges.rulesmo = { section: target.section, fields: changesRulesmo };
      for (const field of changesRulesmo) {
        changes.push({ file: 'rulesmo', section: target.section, key: field.key, value: field.newValue });
      }
    }
    if (updateRulesmo && changesRulesmo.length === 0) {
      // 允许无变化
    }

    // ── 自建图标记录/关键词（v1.10） ─────────────────────────────
    const iconRegistered = target.iconMode === 'sidebar' ? updateRulesmo : updateArtmo;
    let createdIcon: CreatedIconRecord | null = null;
    const markers: EditSectionMarkerChange[] = [];
    const registrationMarkers: EditRegistrationMarkerChange[] = [];
    const artKeys = this.sectionKeys(art, target.artSection);
    const rulesKeys = this.sectionKeys(rules, target.section);
    if (iconRegistered) {
      const markerFile: FileId = target.iconMode === 'sidebar' ? 'rulesmo' : 'artmo';
      const markerSection = target.iconMode === 'sidebar' ? target.section : artSection;
      if (!createdArt) markers.push({ file: markerFile, section: markerSection, prefix: ICON_MARKER_PREFIX, text: iconMarkerText });
      const registryTable = rules.findRegistryTable(target.section);
      const oldRegistryComment = registryTable ? rules.getRegistrationComment(registryTable, target.section) : '';
      if (registryTable) {
        registrationMarkers.push({ file: 'rulesmo', table: registryTable, name: target.section, prefix: ICON_MARKER_PREFIX, text: iconMarkerText });
      }
      const csfInfo = planChanges.csf;
      const snapshot: CreatedIconSnapshot = {
        iconFile: target.iconMode === 'sidebar' ? 'rulesmo' : 'artmo',
        iconSection: markerSection,
        createdArtSection: createdArt,
        artSectionExisted: target.artExists,
        oldCameo: normalizeIconFileName(artKeys.get('CAMEOPCX')?.value || ''),
        oldAltCameo: normalizeIconFileName(artKeys.get('ALTCAMEOPCX')?.value || ''),
        oldSidebarPcx: normalizeIconFileName(rulesKeys.get('SIDEBARPCX')?.value || ''),
        oldImage: normalizeIconFileName(rulesKeys.get('IMAGE')?.value || ''),
        oldUiname: trimOrEmpty(rulesKeys.get('UINAME')?.value || ''),
        oldName: trimOrEmpty(rulesKeys.get('NAME')?.value || ''),
        hadCameo: artKeys.has('CAMEOPCX'),
        hadAltCameo: artKeys.has('ALTCAMEOPCX'),
        hadSidebarPcx: rulesKeys.has('SIDEBARPCX'),
        hadImage: rulesKeys.has('IMAGE'),
        hadUiname: rulesKeys.has('UINAME'),
        hadName: rulesKeys.has('NAME'),
        csfLabel: csfInfo?.label || target.current.csfLabel || '',
        csfExisted: csfInfo ? csfInfo.action !== 'add' : Boolean(target.current.csfLabel),
        csfOldText: csfInfo ? csfInfo.oldText : target.current.csfText || '',
        csfTouched: Boolean(csfInfo),
        pcxExisted: rootExists,
        altPcxExisted: Boolean(altPcxName) && altPcxExists,
        pcxBackupPath: '',
        altPcxBackupPath: '',
        csfBackupPath: '',
        registry: registryTable ? { table: registryTable, name: target.section } : null,
        markers: [
          ...(createdArt ? [] : [{ file: markerFile, section: markerSection, prefix: ICON_MARKER_PREFIX, registry: null }]),
          ...(registryTable ? [{ file: 'rulesmo' as FileId, section: registryTable, prefix: ICON_MARKER_PREFIX, registry: { table: registryTable, name: target.section } }] : []),
        ],
      };
      createdIcon = {
        id: 0,
        targetFile: 'rulesmo',
        targetSection: target.section,
        mode: target.iconMode,
        kind: target.iconMode === 'sidebar' ? 'SidebarPCX' : 'CameoPCX',
        artSection: artSection || target.section,
        pcx: pcxName,
        altPcx: altCameo ? altPcxName : '',
        cn,
        en,
        csfLabel: csfInfo?.label || target.current.csfLabel || '',
        createdArtSection: createdArt,
        createdAt: formatDateTime(this.#now()),
        snapshot,
      };
    }
    if (markers.length > 0 || registrationMarkers.length > 0) {
      if (changes.some((change) => change.file === 'artmo') || newSections.some((section) => section.file === 'artmo')) {
        /* 已自动包含 artmo */
      }
      if (registrationMarkers.length > 0) warnings.push(`已在注册表写入自建图标关键词：${registrationMarkers[0].table}/${target.section}`);
    }

    const backups: string[] = [];
    if (csfPlan && csfPlan.previous) backups.push(this.csfPath);
    if (rootExists) backups.push(rootPath);
    if (altPcxExists && altPcxPath) backups.push(altPcxPath);
    if (changes.some((change) => change.file === 'rulesmo')) backups.push(this.#store.pathOf('rulesmo'));
    if (changes.some((change) => change.file === 'artmo') || newSections.some((section) => section.file === 'artmo')) {
      backups.push(this.#store.pathOf('artmo'));
    }

    const plan: IconPlan = {
      mode,
      image: {
        width: ICON_WIDTH,
        height: ICON_HEIGHT,
        colors: image.colors,
        bytes: image.pcx.length,
        pngBase64: image.png.toString('base64'),
        altPngBase64: altPng ? altPng.toString('base64') : undefined,
      },
      pcx: {
        fileName: pcxName,
        path: rootPath,
        exists: pcxExists,
        overwrite: rootExists,
        altFileName: altPcxName || undefined,
        altPath: altPcxPath || undefined,
        altExists: altPcxName ? altPcxExists : undefined,
        altOverwrite: altPcxName ? altPcxExists : undefined,
      },
      target,
      changes: planChanges,
      backups,
      warnings,
    };
    return {
      plan,
      mode,
      pcxBuffer: image.pcx,
      pcxPath: rootPath,
      pcxExists: rootExists,
      altPcxPath,
      altPcxExists,
      altPcxBuffer,
      altPng,
      writePcx,
      csf: csfPlan,
      changes,
      newSections,
      markers,
      registrationMarkers,
      createdIcon,
      expectedSha: request.expectedSha ?? null,
      iniWarnings: [],
    };
  }

  private altNameFor(pcxName: string): string {
    const base = pcxName.replace(/\.pcx$/i, '');
    if (/icon$/i.test(base)) return `${base.replace(/icon$/i, 'uico')}.pcx`;
    return `${base}uico.pcx`;
  }

  private buildNewArtSectionRaw(
    name: string,
    opts: { prototype: string; cn: string; en: string; cameo: string; alt: string; iconMarker?: string }
  ): string {
    const lines: string[] = [];
    lines.push(`; [INI快速编辑器] 创建于：${formatDateTime(this.#now())}`);
    if (opts.prototype) lines.push(`; [INI快速编辑器] 克隆自：${opts.prototype}`);
    if (opts.cn) lines.push(`; [INI快速编辑器] 中文名：${opts.cn}`);
    if (opts.en) lines.push(`; [INI快速编辑器] 英文名：${opts.en}`);
    if (opts.iconMarker) lines.push(opts.iconMarker);
    if (opts.prototype) {
      const art = this.#store.requireDoc('artmo');
      const section = art.findSection(opts.prototype);
      if (section) {
        for (const line of section.lines) {
          const raw = line.raw;
          const parts = splitKeyValue(raw);
          const key = parts.left.trim().toUpperCase();
          if (key === 'CAMEOPCX' || key === 'ALTCAMEOPCX') continue;
          lines.push(raw);
        }
      }
    }
    lines.push(`CameoPCX=${opts.cameo}`);
    if (opts.alt) lines.push(`AltCameoPCX=${opts.alt}`);
    // 去掉原型末尾的空行，避免新段内出现多余空行
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return [`[${name}]`, ...lines].join('\r\n');
  }

  /* ============================================================
   * 保存
   * ============================================================ */

  save(request: IconPlanRequest): IconSaveResult {
    const plan = this.buildPlan(request);
    const warnings: string[] = [...plan.plan.warnings];
    const backups: BackupInfo[] = [];
    const needIni = plan.changes.length > 0 || plan.newSections.length > 0 || plan.markers.length > 0 || plan.registrationMarkers.length > 0;

    // 1) 外部备份：CSF / 游戏根同名 PCX
    if (plan.csf && plan.csf.previous) backups.push(this.backupExternal(this.csfPath, '图标前'));
    if (plan.writePcx && plan.pcxExists) backups.push(this.backupExternal(plan.pcxPath, '图标前'));
    if (plan.writePcx && plan.altPcxExists && plan.altPcxPath) backups.push(this.backupExternal(plan.altPcxPath, '图标前'));

    let wrotePcx = false;
    let wroteAlt = false;
    let wroteCsf = false;
    try {
      // 2) 写 PCX
      if (plan.writePcx) {
        this.assertRootPath(plan.pcxPath);
        writeFileAtomicSync(plan.pcxPath, plan.pcxBuffer);
        wrotePcx = true;
        const verify = fs.readFileSync(plan.pcxPath);
        const size = readPcxSize(verify);
        if (!size || size.width !== ICON_WIDTH || size.height !== ICON_HEIGHT) {
          throw new ServiceError('INTERNAL', `PCX 写入校验失败（尺寸 ${size?.width ?? 0}×${size?.height ?? 0}）`);
        }
        if (plan.altPcxPath && plan.altPcxBuffer) {
          this.assertRootPath(plan.altPcxPath);
          writeFileAtomicSync(plan.altPcxPath, plan.altPcxBuffer);
          wroteAlt = true;
          warnings.push(`精英化图标已写入：${plan.altPcxPath}`);
        }
      }
      // 3) 写 CSF（写入后重新解析自校验）
      if (plan.csf) {
        writeFileAtomicSync(plan.csf.path, plan.csf.next);
        wroteCsf = true;
        parseCsf(fs.readFileSync(plan.csf.path));
      }
      // 4) 写 ini（EditService：备份 + 7 列变更日志 + 原子写）
      let editResult: { files: FileStat[]; backups: BackupInfo[]; changeLogRows: number; warnings: string[] } | null = null;
      if (needIni) {
        if (!this.#editService) throw new ServiceError('INTERNAL', '编辑服务未就绪，无法写 ini');
        editResult = this.#editService.save({
          changes: plan.changes,
          newSections: plan.newSections,
          markers: plan.markers,
          registrationMarkers: plan.registrationMarkers,
          expectedSha: { rulesmo: plan.expectedSha?.rulesmo, artmo: plan.expectedSha?.artmo },
        });
        backups.push(...editResult.backups);
        warnings.push(...editResult.warnings);
      }
      const pcxBytes = fs.readFileSync(plan.pcxPath);
      const resultBackups = backups.filter((item, index) => backups.findIndex((other) => other.path === item.path) === index);
      return {
        files: editResult?.files ?? this.#store.stats(),
        backups: resultBackups,
        pcx: {
          fileName: plan.plan.pcx.fileName,
          path: plan.pcxPath,
          bytes: pcxBytes.length,
          sha256: sha256(pcxBytes),
          overwritten: plan.pcxExists,
          alt:
            plan.altPcxPath && plan.altPcxBuffer
              ? (() => {
                  const altBytes = fs.readFileSync(plan.altPcxPath);
                  return {
                    fileName: path.basename(plan.altPcxPath),
                    path: plan.altPcxPath,
                    bytes: altBytes.length,
                    sha256: sha256(altBytes),
                    overwritten: plan.altPcxExists,
                  };
                })()
              : undefined,
        },
        csf: plan.csf
          ? {
              path: plan.csf.path,
              bytes: plan.csf.next.length,
              sha256: sha256(plan.csf.next),
              label: plan.csf.label,
              action: plan.csf.action === 'add' ? 'add' : 'update',
            }
          : undefined,
        changes: plan.plan.changes,
        createdIcon: plan.createdIcon
          ? (() => {
              const record = plan.createdIcon;
              const findBackup = (name: string): string => {
                const hit = resultBackups.find((item) => path.basename(item.path).toLowerCase().includes(name.toLowerCase()));
                return hit ? hit.path : '';
              };
              record.snapshot.pcxBackupPath = findBackup(path.basename(plan.pcxPath));
              record.snapshot.altPcxBackupPath = plan.altPcxPath ? findBackup(path.basename(plan.altPcxPath)) : '';
              record.snapshot.csfBackupPath = findBackup(path.basename(this.csfPath));
              return record;
            })()
          : undefined,
        warnings,
      };
    } catch (err) {
      // 尽力回滚已写 PCX/CSF；ini 由 EditService 自身备份保证可恢复
      const rollbackNotes: string[] = [];
      try {
        if (wroteCsf && plan.csf) {
          if (plan.csf.previous) writeFileAtomicSync(plan.csf.path, plan.csf.previous);
          else fs.rmSync(plan.csf.path, { force: true });
          rollbackNotes.push('ra2md.csf 已回滚');
        }
      } catch (rollbackErr) {
        rollbackNotes.push(`ra2md.csf 回滚失败：${(rollbackErr as Error).message}`);
      }
      try {
        if (wroteAlt && plan.altPcxPath) {
          if (plan.altPcxExists) {
            const backup = backups.find((item) => item.path.toLowerCase() === plan.altPcxPath.toLowerCase());
            if (backup) writeFileAtomicSync(plan.altPcxPath, fs.readFileSync(backup.path));
          } else {
            fs.rmSync(plan.altPcxPath, { force: true });
          }
          rollbackNotes.push('备用图标 PCX 已回滚');
        }
      } catch (rollbackErr) {
        rollbackNotes.push(`备用图标 PCX 回滚失败：${(rollbackErr as Error).message}`);
      }
      try {
        if (wrotePcx) {
          if (plan.pcxExists) {
            const backup = backups.find((item) => item.path.toLowerCase() === plan.pcxPath.toLowerCase());
            if (backup) writeFileAtomicSync(plan.pcxPath, fs.readFileSync(backup.path));
          } else {
            fs.rmSync(plan.pcxPath, { force: true });
          }
          rollbackNotes.push('PCX 已回滚');
        }
      } catch (rollbackErr) {
        rollbackNotes.push(`PCX 回滚失败：${(rollbackErr as Error).message}`);
      }
      const message = err instanceof ServiceError ? err.message : err instanceof Error ? err.message : String(err);
      const code = err instanceof ServiceError ? err.code : 'INTERNAL';
      if (rollbackNotes.length > 0) warnings.push(...rollbackNotes);
      throw new ServiceError(code, `图标保存失败：${message}${warnings.length ? `；${warnings.join('；')}` : ''}`, {
        warnings,
      });
    }
  }

  /**
   * 删除一个自建图标：按快照恢复旧字段/CSF/文件，移除关键词注释，必要时删除新建 ART 段。
   * 由 app 层在删除 created_icons 记录前调用；成功后由调用方删除 DB 行。
   */
  deleteCreatedIcon(record: CreatedIconRecord, expectedSha?: Partial<Record<'rulesmo' | 'artmo' | 'csf', string>> | null): {
    files: FileStat[];
    backups: BackupInfo[];
    removedIcon: CreatedIconRecord;
    warnings: string[];
  } {
    if (!record || !record.snapshot) throw new ServiceError('BAD_REQUEST', '自建图标记录缺少回滚快照');
    const snapshot = record.snapshot;
    this.validateExpectedSha(expectedSha ?? null);
    const warnings: string[] = [];
    const backups: BackupInfo[] = [];
    const changes: SaveChange[] = [];
    const markers: EditSectionMarkerChange[] = [];
    const registrationMarkers: EditRegistrationMarkerChange[] = [];

    const currentValue = (file: FileId, section: string, key: string): string | null => {
      const doc = this.#store.doc(file);
      if (!doc || !doc.hasSection(section)) return null;
      const keys = this.sectionKeys(doc, section);
      const hit = keys.get(key.toUpperCase());
      return hit ? hit.value.trim() : null;
    };
    const pushRestore = (file: FileId, section: string, key: string, oldValue: string, had: boolean): void => {
      const current = currentValue(file, section, key);
      const desired = had ? oldValue : null;
      if (current === desired) return;
      changes.push({ file, section, key, value: desired });
    };

    if (snapshot.iconFile === 'artmo') {
      pushRestore('artmo', snapshot.iconSection, 'CameoPCX', snapshot.oldCameo, snapshot.hadCameo);
      pushRestore('artmo', snapshot.iconSection, 'AltCameoPCX', snapshot.oldAltCameo, snapshot.hadAltCameo);
    } else {
      pushRestore('rulesmo', snapshot.iconSection, 'SidebarPCX', snapshot.oldSidebarPcx, snapshot.hadSidebarPcx);
    }
    pushRestore('rulesmo', record.targetSection, 'Image', snapshot.oldImage, snapshot.hadImage);
    pushRestore('rulesmo', record.targetSection, 'UIName', snapshot.oldUiname, snapshot.hadUiname);
    pushRestore('rulesmo', record.targetSection, 'Name', snapshot.oldName, snapshot.hadName);

    for (const marker of snapshot.markers ?? []) {
      if (marker.registry) {
        registrationMarkers.push({ file: 'rulesmo', table: marker.registry.table, name: marker.registry.name, prefix: marker.prefix, text: null });
      } else if (!(snapshot.createdArtSection && marker.file === 'artmo' && marker.section.toLowerCase() === snapshot.iconSection.toLowerCase())) {
        markers.push({ file: marker.file, section: marker.section, prefix: marker.prefix, text: null });
      }
    }
    if (snapshot.registry && !registrationMarkers.some((m) => m.table === snapshot.registry!.table && m.name === snapshot.registry!.name)) {
      registrationMarkers.push({
        file: 'rulesmo',
        table: snapshot.registry.table,
        name: snapshot.registry.name,
        prefix: '; [INI快速编辑器] 自建图标',
        text: null,
      });
    }
    const removeSections: { file: FileId; name: string }[] = [];
    if (snapshot.createdArtSection && this.#store.doc('artmo')?.hasSection(snapshot.iconSection)) {
      removeSections.push({ file: 'artmo', name: snapshot.iconSection });
    }

    // 文件原状态（失败回滚）
    const previousFiles = new Map<string, Buffer | null>();
    const snapshotFile = (p: string): void => {
      if (previousFiles.has(p)) return;
      try { previousFiles.set(p, fs.readFileSync(p)); } catch { previousFiles.set(p, null); }
    };
    const restoreFile = (p: string): void => {
      const bytes = previousFiles.get(p);
      if (bytes === undefined) return;
      if (bytes === null) fs.rmSync(p, { force: true });
      else writeFileAtomicSync(p, bytes);
    };

    const csfPath = this.csfPath;
    let csfTouched = false;
    let csfPrevious: Buffer | null = null;
    if (snapshot.csfTouched && snapshot.csfLabel) {
      try {
        const bytes = fs.readFileSync(csfPath);
        csfPrevious = bytes;
        snapshotFile(csfPath);
        const doc = CsfDocument.parse(bytes);
        if (snapshot.csfExisted) {
          if (doc.get(snapshot.csfLabel) !== snapshot.csfOldText) doc.setString(snapshot.csfLabel, snapshot.csfOldText);
        } else {
          doc.removeLabel(snapshot.csfLabel);
        }
        const next = doc.toVerifiedBytes();
        if (!next.equals(bytes)) {
          backups.push(this.backupExternal(csfPath, '图标删除前'));
          writeFileAtomicSync(csfPath, next);
          parseCsf(fs.readFileSync(csfPath));
          csfTouched = true;
        }
      } catch (err) {
        throw new ServiceError('INTERNAL', `回滚 CSF 失败：${(err as Error).message}`);
      }
    }

    const restorePcx = (filePath: string, existed: boolean, backupPath: string): void => {
      if (!filePath) return;
      try {
        if (existed) {
          if (!backupPath || !fs.existsSync(backupPath)) {
            warnings.push(`旧图标文件已不存在备份，保留当前文件：${path.basename(filePath)}`);
            return;
          }
          snapshotFile(filePath);
          backups.push(this.backupExternal(filePath, '图标删除前'));
          writeFileAtomicSync(filePath, fs.readFileSync(backupPath));
        } else if (fs.existsSync(filePath)) {
          snapshotFile(filePath);
          backups.push(this.backupExternal(filePath, '图标删除前'));
          fs.rmSync(filePath, { force: true });
        }
      } catch (err) {
        throw new ServiceError('WRITE_DENIED', `恢复图标文件失败：${(err as Error).message}`);
      }
    };
    restorePcx(record.pcx ? path.join(this.gameRoot, record.pcx) : '', snapshot.pcxExisted, snapshot.pcxBackupPath);
    if (record.altPcx) restorePcx(path.join(this.gameRoot, record.altPcx), snapshot.altPcxExisted, snapshot.altPcxBackupPath);

    let editResult: { files: FileStat[]; backups: BackupInfo[]; warnings: string[] } | null = null;
    try {
      if (changes.length > 0 || markers.length > 0 || registrationMarkers.length > 0 || removeSections.length > 0) {
        if (!this.#editService) throw new ServiceError('INTERNAL', '编辑服务未就绪');
        editResult = this.#editService.save({
          changes,
          markers,
          registrationMarkers,
          removeSections,
          expectedSha: expectedSha ? { rulesmo: expectedSha.rulesmo, artmo: expectedSha.artmo } : null,
        });
        backups.push(...(editResult.backups ?? []));
        warnings.push(...(editResult.warnings ?? []));
      }
    } catch (err) {
      // 回滚已改的 PCX/CSF
      for (const p of previousFiles.keys()) {
        try { restoreFile(p); } catch { /* ignore */ }
      }
      throw err instanceof ServiceError ? err : new ServiceError('INTERNAL', `删除自建图标失败：${(err as Error).message}`);
    }
    const mergedBackups = backups.filter((item, index) => backups.findIndex((other) => other.path === item.path) === index);
    return {
      files: editResult?.files ?? this.#store.stats(),
      backups: mergedBackups,
      removedIcon: record,
      warnings: [...warnings, `已删除自建图标：${record.pcx} → ${record.targetSection}`],
    };
  }

  private assertRootPath(filePath: string): void {
    const resolved = path.resolve(filePath);
    const root = this.gameRoot.endsWith(path.sep) ? this.gameRoot : this.gameRoot + path.sep;
    if (!resolved.toLowerCase().startsWith(root.toLowerCase())) {
      throw new ServiceError('WRITE_DENIED', `拒绝写入游戏根目录之外的文件：${resolved}`);
    }
  }

  /** 通用文件备份（CSF/PCX 等非 ini 文件）：时间戳-图标前_文件名 */
  private backupExternal(filePath: string, label: string): BackupInfo {
    const abs = path.resolve(filePath);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      throw new ServiceError('NOT_FOUND', `要备份的文件不存在：${abs}`);
    }
    if (!stat.isFile()) throw new ServiceError('BAD_REQUEST', `要备份的路径不是文件：${abs}`);
    ensureDir(this.backupDir);
    const stamp = formatFileTimestamp(this.#now());
    const fileName = path.basename(abs);
    let dest = path.join(this.backupDir, `${stamp}-${sanitizeFilePart(label)}_${fileName}`);
    let n = 1;
    while (fs.existsSync(dest)) {
      dest = path.join(this.backupDir, `${stamp}-${sanitizeFilePart(label)}-${n}_${fileName}`);
      n += 1;
      if (n > 9999) throw new ServiceError('CONFLICT', `备份文件重名过多：${fileName}`);
    }
    try {
      fs.copyFileSync(abs, dest, fs.constants.COPYFILE_EXCL);
    } catch (err) {
      throw new ServiceError('WRITE_DENIED', `备份文件失败：${(err as Error).message}`, { source: abs, dest });
    }
    return {
      name: path.basename(dest),
      path: dest,
      bytes: stat.size,
      mtime: stat.mtime.toISOString(),
      reason: label,
      file: null,
    };
  }
}
