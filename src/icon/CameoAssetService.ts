/**
 * CameoAssetService —— 字体 / 角标素材服务（v2.3）
 *
 * 背景：图标工坊名称文字的字体（zpix-8.bdf / zpix-9.bdf）与精英角标
 * （raiting-sign.png）受版权限制，不再随公开仓库分发。用户首次使用时通过
 * POST /api/cameo-assets/import 把文件导入数据目录，之后由本服务提供给前端。
 *
 * 职责：
 * 1) 目录：用户导入的素材写入 <dataDir>/user-assets/cameo/<规范文件名>，
 *    manifest.json 记录 originalName / importedAt / sha256；查询时导入文件优先；
 * 2) 回退：导入目录没有时，回退到开发机本地副本（projectRoot/web/public/...），
 *    该副本只在开发者机器上存在，公开版通常没有；
 * 3) 校验：import 时校验 kind、扩展名、base64、大小上限与内容格式
 *    （BDF 严格 UTF-8 + STARTFONT/FONTBOUNDINGBOX + 字形数下限；PNG 签名 + IHDR 且 60×48）；
 * 4) 原子性：临时文件 + rename 原子写，先写素材再更新 manifest，失败时清理临时文件。
 *
 * 安全约束：
 * - 只读写数据目录下的 user-assets/cameo 与（只读）projectRoot/web/public；
 * - 任何对外响应都不含服务器绝对路径；
 * - 文件名只取 basename，杜绝目录穿越。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import type {
  CameoAssetInfo,
  CameoAssetKind,
  CameoAssetsStatus,
} from '../types.ts';
import { AppError, badRequest, internalError, notFound } from '../app/errors.ts';
import { writeFileAtomicSync } from '../ini/atomic.ts';

/** 素材种类顺序固定，前端按此顺序展示 */
export const CAMEO_ASSET_KINDS: readonly CameoAssetKind[] = ['font-en', 'font-ch', 'badge'];

/** 字体文件大小上限（8 MiB）：zpix-9.bdf 约 1.8 MiB */
const MAX_FONT_BYTES = 8 * 1024 * 1024;
/** 角标 PNG 大小上限（1 MiB） */
const MAX_BADGE_BYTES = 1 * 1024 * 1024;
/** BDF 字形数下限：英文 32、中文 1000 */
const MIN_EN_GLYPHS = 32;
const MIN_CH_GLYPHS = 1000;
/** 精英角标固定尺寸 */
const BADGE_WIDTH = 60;
const BADGE_HEIGHT = 48;
/** PNG 签名（8 字节） */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface KindSpec {
  /** 规范文件名（用户目录内使用的名字） */
  canonicalName: string;
  /** legacy 副本相对 projectRoot 的路径片段 */
  legacyParts: readonly string[];
  /** 只接受该扩展名（小写，含点） */
  extension: string;
  maxBytes: number;
  contentType: string;
  /** BDF 字形数下限；角标无此限制 */
  minGlyphs?: number;
  label: string;
}

const KIND_SPECS: Record<CameoAssetKind, KindSpec> = {
  'font-en': {
    canonicalName: 'zpix-8.bdf',
    legacyParts: ['web', 'public', 'fonts', 'zpix-8.bdf'],
    extension: '.bdf',
    maxBytes: MAX_FONT_BYTES,
    contentType: 'text/plain; charset=utf-8',
    minGlyphs: MIN_EN_GLYPHS,
    label: '英文点阵字体（BDF）',
  },
  'font-ch': {
    canonicalName: 'zpix-9.bdf',
    legacyParts: ['web', 'public', 'fonts', 'zpix-9.bdf'],
    extension: '.bdf',
    maxBytes: MAX_FONT_BYTES,
    contentType: 'text/plain; charset=utf-8',
    minGlyphs: MIN_CH_GLYPHS,
    label: '中文点阵字体（BDF）',
  },
  badge: {
    canonicalName: 'raiting-sign.png',
    legacyParts: ['web', 'public', 'raiting-sign.png'],
    extension: '.png',
    maxBytes: MAX_BADGE_BYTES,
    contentType: 'image/png',
    label: '精英角标（PNG）',
  },
};

/** manifest.json 的一条记录（不落绝对路径） */
interface ManifestEntry {
  originalName: string;
  importedAt: string;
  sha256: string;
  bytes: number;
  width?: number;
  height?: number;
}

interface Manifest {
  version: 1;
  assets: Partial<Record<CameoAssetKind, ManifestEntry>>;
}

export interface CameoAssetServiceOptions {
  /** 数据目录：用户导入素材写到 <dataDir>/user-assets/cameo */
  dataDir: string;
  /** 程序根目录：legacy 素材位于 <projectRoot>/web/public 下 */
  projectRoot: string;
  /** 注入时钟（测试用） */
  now?: () => Date;
}

interface LocatedAsset {
  kind: CameoAssetKind;
  filePath: string;
  source: 'imported' | 'legacy';
}

interface AssetPayload {
  info: CameoAssetInfo;
  bytes: Buffer;
}

function isCameoAssetKind(value: unknown): value is CameoAssetKind {
  return value === 'font-en' || value === 'font-ch' || value === 'badge';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** 读取 ISO 修改时间；失败返回空串（不让一个坏 stat 拖垮整个接口） */
function fileMtimeIso(filePath: string): string {
  try {
    return fs.statSync(filePath).mtime.toISOString();
  } catch {
    return '';
  }
}

/**
 * 严格 UTF-8 解码：BDF 必须是合法 UTF-8 文本（不允许替换字符）。
 * 失败时抛 BAD_REQUEST。
 */
function decodeStrictUtf8(bytes: Buffer, label: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw badRequest(`${label} 必须是合法的 UTF-8 文本`);
  }
}

function countBdfGlyphs(text: string): number {
  const matches = text.match(/^STARTCHAR\b/gm);
  return matches ? matches.length : 0;
}

/** 解析 BDF 的 FONTBOUNDINGBOX 宽高；解析不了返回 null（不阻断读取） */
function readBdfDimensions(bytes: Buffer): { width: number; height: number } | null {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  const match = /^FONTBOUNDINGBOX\s+(\d+)\s+(\d+)/m.exec(text);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return null;
  return { width, height };
}

/** 校验 BDF 内容：STARTFONT / FONTBOUNDINGBOX / 字形数下限 */
function validateBdf(kind: CameoAssetKind, bytes: Buffer): { width: number; height: number } {
  const spec = KIND_SPECS[kind];
  const text = decodeStrictUtf8(bytes, spec.label);
  if (!/^STARTFONT\b/m.test(text)) {
    throw badRequest(`${spec.label} 缺少 STARTFONT 声明`);
  }
  const dimensions = readBdfDimensions(bytes);
  if (!/^FONTBOUNDINGBOX\b/m.test(text) || !dimensions) {
    throw badRequest(`${spec.label} 缺少合法的 FONTBOUNDINGBOX`);
  }
  const glyphs = countBdfGlyphs(text);
  const minGlyphs = spec.minGlyphs ?? 0;
  if (glyphs < minGlyphs) {
    throw badRequest(`${spec.label} 字形数不足：${glyphs} < ${minGlyphs}`);
  }
  return dimensions;
}

/** 解析 PNG 签名 + IHDR 宽高；不是合法 PNG 返回 null */
function readPngDimensions(bytes: Buffer): { width: number; height: number } | null {
  // 签名 8 + 长度 4 + 类型 4 + IHDR 数据 13 + CRC 4
  if (bytes.length < 33) return null;
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (bytes.readUInt32BE(8) !== 13) return null;
  if (bytes.toString('latin1', 12, 16) !== 'IHDR') return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width === 0 || height === 0) return null;
  return { width, height };
}

/** 校验角标 PNG：签名 + IHDR + 60×48 */
function validatePng(kind: CameoAssetKind, bytes: Buffer): { width: number; height: number } {
  const spec = KIND_SPECS[kind];
  const dimensions = readPngDimensions(bytes);
  if (!dimensions) {
    throw badRequest(`${spec.label} 不是合法 PNG（签名或 IHDR 校验失败）`);
  }
  if (dimensions.width !== BADGE_WIDTH || dimensions.height !== BADGE_HEIGHT) {
    throw badRequest(
      `${spec.label} 尺寸必须是 ${BADGE_WIDTH}×${BADGE_HEIGHT}，收到 ${dimensions.width}×${dimensions.height}`,
    );
  }
  return dimensions;
}

/** 校验导入内容并返回固有尺寸 */
function validateAssetContent(kind: CameoAssetKind, bytes: Buffer): { width: number; height: number } {
  return kind === 'badge' ? validatePng(kind, bytes) : validateBdf(kind, bytes);
}

const BASE64_VALUES: Int8Array = (() => {
  const table = new Int8Array(128).fill(-1);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < alphabet.length; i += 1) table[alphabet.charCodeAt(i)] = i;
  return table;
})();

/** 线性校验 Base64 字符集与填充位置（不用正则，避免大文件回溯爆栈） */
function isValidBase64Text(text: string): boolean {
  if (text.length === 0 || text.length % 4 !== 0) return false;
  let padding = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x3d /* = */) {
      padding += 1;
      if (padding > 2) return false;
      continue;
    }
    if (padding > 0) return false; // '=' 之后不允许再出现数据字符
    if (code > 0x7f || BASE64_VALUES[code] < 0) return false;
  }
  return true;
}

/**
 * 严格解码 base64（允许 dataURL 前缀与空白），并执行大小上限。
 * 非法时抛 BAD_REQUEST。
 */
function decodeBase64(raw: unknown, maxBytes: number, label: string): Buffer {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw badRequest('dataBase64 不能为空');
  }
  let text = raw.trim();
  const dataUrlMatch = /^data:[^,]*;base64,/i.exec(text);
  if (dataUrlMatch) text = text.slice(dataUrlMatch[0].length);
  const normalized = text.replace(/\s+/g, '');
  if (!isValidBase64Text(normalized)) {
    throw badRequest('dataBase64 不是合法的 Base64 文本');
  }
  // 先按编码长度估算解码大小，避免为超大文件分配内存
  const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0;
  const estimatedBytes = (normalized.length / 4) * 3 - padding;
  if (estimatedBytes > maxBytes) {
    throw badRequest(
      `${label} 文件过大（约 ${formatBytes(estimatedBytes)}），上限 ${formatBytes(maxBytes)}`,
    );
  }
  const bytes = Buffer.from(normalized, 'base64');
  // 回环校验：Base64 解码会静默丢弃非法字符，必须核实一一对应
  if (bytes.toString('base64') !== normalized) {
    throw badRequest('dataBase64 不是合法的 Base64 文本');
  }
  if (bytes.length === 0) {
    throw badRequest('导入数据为空');
  }
  if (bytes.length > maxBytes) {
    throw badRequest(
      `${label} 文件过大（${formatBytes(bytes.length)}），上限 ${formatBytes(maxBytes)}`,
    );
  }
  return bytes;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** 只保留文件名部分，兼容 / 与 \ 两种分隔符 */
function sanitizeFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  return base.trim();
}

/**
 * 字体 / 角标素材服务。实例由 AppContext 创建，挂在 ctx.cameoAssets 上。
 */
export class CameoAssetService {
  /** 用户导入目录（<dataDir>/user-assets/cameo） */
  readonly importDir: string;

  readonly #projectRoot: string;
  readonly #now: () => Date;

  constructor(options: CameoAssetServiceOptions) {
    this.importDir = path.join(options.dataDir, 'user-assets', 'cameo');
    this.#projectRoot = path.resolve(options.projectRoot);
    this.#now = options.now ?? (() => new Date());
  }

  /** manifest.json 的绝对路径（仅服务内部使用） */
  get manifestPath(): string {
    return path.join(this.importDir, 'manifest.json');
  }

  /** 三类素材的当前状态（GET /api/cameo-assets） */
  status(): CameoAssetsStatus {
    const assets: CameoAssetInfo[] = [];
    const missing: CameoAssetKind[] = [];
    const legacy: CameoAssetKind[] = [];
    for (const kind of CAMEO_ASSET_KINDS) {
      const located = this.#locate(kind);
      if (!located) {
        missing.push(kind);
        continue;
      }
      try {
        const { info } = this.#load(kind, located);
        assets.push(info);
        if (info.source === 'legacy') legacy.push(kind);
      } catch {
        // 文件存在但读不出来（权限/坏盘）：按缺失处理，不让整个接口失败
        missing.push(kind);
      }
    }
    return { ready: missing.length === 0, missing, legacy, assets };
  }

  /** 读取素材内容（GET /api/cameo-assets/:kind） */
  read(kind: string): AssetPayload & { contentType: string } {
    const assetKind = this.#requireKind(kind);
    const spec = KIND_SPECS[assetKind];
    const located = this.#locate(assetKind);
    if (!located) {
      throw notFound(
        `素材不存在：${assetKind}（${spec.canonicalName}），请先通过 POST /api/cameo-assets/import 导入`,
      );
    }
    const payload = this.#load(assetKind, located);
    return { ...payload, contentType: spec.contentType };
  }

  /**
   * 导入素材（POST /api/cameo-assets/import）。
   * 校验通过后原子写入用户目录并更新 manifest，最后返回最新状态。
   */
  import(kind: string, fileName: string, dataBase64: string): CameoAssetsStatus {
    const assetKind = this.#requireKind(kind);
    const spec = KIND_SPECS[assetKind];

    if (typeof fileName !== 'string' || fileName.trim() === '') {
      throw badRequest('fileName 不能为空');
    }
    const originalName = sanitizeFileName(fileName);
    if (!originalName) {
      throw badRequest('fileName 非法');
    }
    if (path.extname(originalName).toLowerCase() !== spec.extension) {
      throw badRequest(`${spec.label} 只接受 ${spec.extension} 文件，收到：${originalName}`);
    }

    const bytes = decodeBase64(dataBase64, spec.maxBytes, spec.label);
    const dimensions = validateAssetContent(assetKind, bytes);

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const targetPath = path.join(this.importDir, spec.canonicalName);
    const manifest = this.#readManifest();
    const entry: ManifestEntry = {
      originalName,
      importedAt: this.#now().toISOString(),
      sha256,
      bytes: bytes.length,
      width: dimensions.width,
      height: dimensions.height,
    };

    try {
      fs.mkdirSync(this.importDir, { recursive: true });
      writeFileAtomicSync(targetPath, bytes);
      const nextManifest: Manifest = { version: 1, assets: { ...manifest.assets, [assetKind]: entry } };
      writeFileAtomicSync(
        this.manifestPath,
        Buffer.from(`${JSON.stringify(nextManifest, null, 2)}\n`, 'utf8'),
      );
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw internalError(`素材写入失败：${(err as Error).message}`);
    }

    return this.status();
  }

  /** 校验并规范化 kind；未知 kind 抛 BAD_REQUEST */
  #requireKind(value: string): CameoAssetKind {
    if (typeof value !== 'string' || !isCameoAssetKind(value)) {
      throw badRequest(`未知素材类型：${String(value)}（可选：${CAMEO_ASSET_KINDS.join(' / ')}）`);
    }
    return value;
  }

  /** 定位素材：导入优先，其次 legacy；都没有返回 null */
  #locate(kind: CameoAssetKind): LocatedAsset | null {
    const spec = KIND_SPECS[kind];
    const importedPath = path.join(this.importDir, spec.canonicalName);
    if (isRegularFile(importedPath)) {
      return { kind, filePath: importedPath, source: 'imported' };
    }
    const legacyPath = path.join(this.#projectRoot, ...spec.legacyParts);
    if (isRegularFile(legacyPath)) {
      return { kind, filePath: legacyPath, source: 'legacy' };
    }
    return null;
  }

  /** 读取文件并组装元信息；不向调用方暴露服务器路径 */
  #load(kind: CameoAssetKind, located: LocatedAsset): AssetPayload {
    const spec = KIND_SPECS[kind];
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(located.filePath);
    } catch (err) {
      throw internalError(`读取素材失败：${spec.canonicalName}；${(err as Error).message}`);
    }
    const manifestEntry = located.source === 'imported' ? this.#manifestEntry(kind) : null;
    const dimensions =
      kind === 'badge' ? readPngDimensions(bytes) : readBdfDimensions(bytes);
    const info: CameoAssetInfo = {
      kind,
      fileName: spec.canonicalName,
      originalName: manifestEntry?.originalName ?? spec.canonicalName,
      source: located.source,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      importedAt: manifestEntry?.importedAt ?? fileMtimeIso(located.filePath),
      ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
    };
    return { info, bytes };
  }

  /** 读取 manifest 中某一类的有效记录；坏数据当不存在 */
  #manifestEntry(kind: CameoAssetKind): ManifestEntry | null {
    return this.#readManifest().assets[kind] ?? null;
  }

  /** 读取 manifest；文件缺失/损坏时返回空清单（不抛错） */
  #readManifest(): Manifest {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.manifestPath, 'utf8'));
    } catch {
      return { version: 1, assets: {} };
    }
    if (!isRecord(parsed) || !isRecord(parsed.assets)) {
      return { version: 1, assets: {} };
    }
    const assets: Partial<Record<CameoAssetKind, ManifestEntry>> = {};
    for (const kind of CAMEO_ASSET_KINDS) {
      const raw = parsed.assets[kind];
      if (!isRecord(raw)) continue;
      const entry = this.#manifestEntryFromRaw(raw);
      if (entry) assets[kind] = entry;
    }
    return { version: 1, assets };
  }

  #manifestEntryFromRaw(raw: Record<string, unknown>): ManifestEntry | null {
    if (typeof raw.originalName !== 'string' || raw.originalName === '') return null;
    if (typeof raw.importedAt !== 'string') return null;
    if (typeof raw.sha256 !== 'string') return null;
    if (typeof raw.bytes !== 'number') return null;
    const entry: ManifestEntry = {
      originalName: raw.originalName,
      importedAt: raw.importedAt,
      sha256: raw.sha256,
      bytes: raw.bytes,
    };
    if (typeof raw.width === 'number') entry.width = raw.width;
    if (typeof raw.height === 'number') entry.height = raw.height;
    return entry;
  }
}
