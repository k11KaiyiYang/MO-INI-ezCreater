/**
 * 游戏内 Cameo 图标文字/精英角标渲染（v2.2.2 重写：真实点阵字体 + 原版布局）
 *
 * 实现参考（用户指定开源仓库）：
 * - iamapig120/ra2-cameo-gen（AGPL-3.0，https://github.com/iamapig120/ra2-cameo-gen）
 *   的 `src/index.js` 文字渲染与 `public/raiting_sign.png` 精英角标；
 * - 字体文件为该仓库 public/ 下的 `zpix-9.bdf`（Zpix，© SolidZORO，中文 9px 点阵）
 *   与 `zpix-8.bdf`（Bavaria Regular，© 2005 Michael Schmidt，英文 8px）。
 *
 * 本项目只复用其「美术资产 + 排版算法思路」，代码为 TypeScript 重写（未直接拷贝 AGPL 源码）；
 * BDF 解析按公开 BDF 规范实现，行为对齐 zswang/bdfjs（MPL-2.0）。
 *
 * 渲染要点（与游戏内真实 Cameo 一致）：
 * 1. 底部半透明黑条：rgba(0,0,0,0.60)，高度 = 行数×9+1；
 * 2. 文字为 9px 点阵，逐字符绘制；中文用 Zpix，ASCII 用 Bavaria；
 * 3. 字间距按原版：ASCII +2px；中文 +1px（2 字文本 +4px，≥6 字每字 -1px）；
 * 4. 先画 1px 右移的黑色阴影，再画按行渐变的文字色（顶部白色 → 底部灰色）；
 * 5. 精英图标在最上层叠加 60×48 的 `raiting_sign.png`（黄色 V 形军衔标）。
 *
 * 资源不随公开仓库分发（授权原因），由用户在「字体与角标素材」面板导入到本机；
 * 运行时通过后端接口读取：/api/cameo-assets/font-en、/font-ch、/badge。
 * 未导入时接口返回 404，前端显示“素材未导入”而不是静默失败。
 */

export const CAMEO_LINE_HEIGHT = 9;
export const CAMEO_COLOR_MAP = ['#ffffff', '#ffffff', '#ffffff', '#ffffff', '#ffffff', '#d1d1d1', '#b2b2b2', '#949494'];
export const CAMEO_FONT_EN_URL = '/api/cameo-assets/font-en';
export const CAMEO_FONT_CH_URL = '/api/cameo-assets/font-ch';
export const CAMEO_BADGE_URL = '/api/cameo-assets/badge';

export interface BdfGlyph {
  code: number;
  /** device width（DWIDTH） */
  dw: number;
  /** bounding box：宽/高/偏移 */
  bw: number;
  bh: number;
  bx: number;
  by: number;
  /** 每行 1bpp 像素位（长度 = bw） */
  rows: Uint8Array[];
}

export interface BdfFont {
  meta: {
    /** FONTBOUNDINGBOX 宽/高/x/y */
    width: number;
    height: number;
    x: number;
    y: number;
    defaultChar: number;
  };
  glyphs: Map<number, BdfGlyph>;
}

export interface CameoFonts {
  en: BdfFont;
  ch: BdfFont;
}

export interface CameoAssets {
  fonts: CameoFonts;
  badge: HTMLImageElement;
}

export interface GlyphBitmap {
  width: number;
  height: number;
  /** width×height 个 0/1 像素 */
  bits: Uint8Array;
}

let assetsPromise: Promise<CameoAssets> | null = null;
let loadedAssets: CameoAssets | null = null;
let loadError = '';
/** 素材重新导入后递增，用于绕过浏览器缓存 */
let assetVersion = 0;

/** 已加载的资源（未加载/失败时为 null） */
export function getCameoAssets(): CameoAssets | null {
  return loadedAssets;
}

export function getCameoAssetsError(): string {
  return loadError;
}

/**
 * 清空已缓存的字体/角标资源，下次 ensureCameoAssets 会重新请求。
 * 用户导入新素材后必须调用，否则仍会命中旧资源。
 */
export function resetCameoAssets(): void {
  assetsPromise = null;
  loadedAssets = null;
  loadError = '';
  assetVersion += 1;
}

function withCacheBust(url: string): string {
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}v=${assetVersion}`;
}

/**
 * 解析 BDF 文本（只解析本渲染需要的字段）。
 * 兼容 CRLF；行数固定；BITMAP 行按 BBX 宽度取高位。
 */
export function parseBdf(text: string): BdfFont {
  const lines = String(text).split(/\r?\n/);
  const meta = { width: 0, height: 0, x: 0, y: 0, defaultChar: 0x3f };
  const glyphs = new Map<number, BdfGlyph>();
  let current: BdfGlyph | null = null;
  let inBitmap = false;
  let rowIndex = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const parts = line.split(/\s+/).filter(Boolean);
    if (parts.length === 0) continue;
    const key = parts[0];
    if (inBitmap && current) {
      if (key === 'ENDCHAR') {
        // 补齐缺失行，避免坏字体导致越界
        while (current.rows.length < current.bh) current.rows.push(new Uint8Array(current.bw));
        glyphs.set(current.code, current);
        current = null;
        inBitmap = false;
        continue;
      }
      if (rowIndex < current.bh) {
        const row = new Uint8Array(current.bw);
        const byteCount = Math.ceil(current.bw / 8);
        const hex = key.length >= 2 ? key : '00';
        // BDF 每个 hex 字节对应 8 个像素，MSB 在左
        for (let byte = 0; byte < byteCount; byte += 1) {
          const start = byte * 2;
          const value = start + 1 < hex.length ? parseInt(hex.slice(start, start + 2), 16) : 0;
          if (Number.isNaN(value)) break;
          for (let bit = 0; bit < 8; bit += 1) {
            const x = byte * 8 + bit;
            if (x >= current.bw) break;
            row[x] = value & (1 << (7 - bit)) ? 1 : 0;
          }
        }
        current.rows.push(row);
        rowIndex += 1;
      }
      continue;
    }
    switch (key) {
      case 'FONTBOUNDINGBOX':
        meta.width = Number(parts[1]) || 0;
        meta.height = Number(parts[2]) || 0;
        meta.x = Number(parts[3]) || 0;
        meta.y = Number(parts[4]) || 0;
        break;
      case 'DEFAULT_CHAR':
        meta.defaultChar = Number(parts[1]) || meta.defaultChar;
        break;
      case 'STARTCHAR':
        current = { code: -1, dw: 0, bw: 0, bh: 0, bx: 0, by: 0, rows: [] };
        rowIndex = 0;
        inBitmap = false;
        break;
      case 'ENCODING':
        if (current) current.code = Number(parts[1]) || -1;
        break;
      case 'DWIDTH':
        if (current) current.dw = Number(parts[1]) || 0;
        break;
      case 'BBX':
        if (current) {
          current.bw = Number(parts[1]) || 0;
          current.bh = Number(parts[2]) || 0;
          current.bx = Number(parts[3]) || 0;
          current.by = Number(parts[4]) || 0;
        }
        break;
      case 'BITMAP':
        inBitmap = true;
        break;
      case 'ENDCHAR':
        // 没有 BITMAP 的空字符
        if (current) {
          if (current.code >= 0) glyphs.set(current.code, current);
          current = null;
        }
        inBitmap = false;
        break;
      default:
        break;
    }
  }
  if (meta.height <= 0) throw new Error('BDF 字体缺少 FONTBOUNDINGBOX');
  return { meta, glyphs };
}

/** 选择字体：ASCII 用英文点阵，其余用中文点阵 */
export function fontForCode(fonts: CameoFonts, code: number): BdfFont {
  return code <= 0x80 ? fonts.en : fonts.ch;
}

function pickGlyph(font: BdfFont, code: number): BdfGlyph | null {
  const direct = font.glyphs.get(code);
  if (direct) return direct;
  const fallback = font.glyphs.get(font.meta.defaultChar);
  if (fallback) return fallback;
  const question = font.glyphs.get(0x3f);
  if (question) return question;
  const first = font.glyphs.values().next();
  return first.done ? null : first.value;
}

/**
 * 绘制单个字符（对齐 zswang/bdfjs 的 draw 行为）：
 * 输出高度 = 字体 FONTBOUNDINGBOX 高度；宽度 = max(DWIDTH, BBX.width)（必要时加负 x 偏移）。
 */
export function drawGlyph(font: BdfFont, code: number): GlyphBitmap {
  const glyph = pickGlyph(font, code);
  if (!glyph) return { width: 0, height: font.meta.height, bits: new Uint8Array(0) };
  const height = font.meta.height;
  const baseline = height + font.meta.y;
  const rowStart = baseline - glyph.by - glyph.bh;
  let xpos = 0;
  let columns = Math.max(glyph.dw, glyph.bw);
  if (columns < -glyph.bx) {
    xpos = -glyph.bx;
    columns += xpos;
  }
  const width = Math.max(0, columns);
  const bits = new Uint8Array(width * height);
  for (let y = 0; y < glyph.bh; y += 1) {
    const targetRow = rowStart + y;
    if (targetRow < 0 || targetRow >= height) continue;
    const row = glyph.rows[y];
    if (!row) continue;
    for (let x = 0; x < glyph.bw; x += 1) {
      if (!row[x]) continue;
      const targetX = xpos + glyph.bx + x;
      if (targetX < 0 || targetX >= width) continue;
      bits[targetRow * width + targetX] = 1;
    }
  }
  return { width, height, bits };
}

/** 单行总宽度（含原版字间距规则） */
export function measureLine(fonts: CameoFonts, text: string): number {
  const chars = Array.from(text);
  let width = 0;
  for (let i = 0; i < chars.length; i += 1) {
    const code = chars[i].codePointAt(0) ?? 0;
    const font = fontForCode(fonts, code);
    width += drawGlyph(font, code).width;
    if (i < chars.length - 1) {
      if (code <= 0x80) width += 2;
      else width += chars.length === 2 ? 4 : 1;
      if (chars.length >= 6) width -= 1;
    }
  }
  return width;
}

/** 多行文本逐行宽度（供 UI 提示） */
export function measureCaption(fonts: CameoFonts, text: string): { lines: number[]; maxWidth: number; lineHeight: number } {
  const rows = String(text).split(/\r?\n/);
  const widths = rows.map((row) => measureLine(fonts, row));
  return { lines: widths, maxWidth: Math.max(0, ...widths), lineHeight: CAMEO_LINE_HEIGHT };
}

/**
 * 在 60×48 canvas 上绘制游戏风格名称文字（半透明黑条 + 渐变白字 + 1px 黑阴影）。
 * 调用方需已加载 CameoAssets（见 ensureCameoAssets）。
 */
export function drawCameoCaption(ctx: CanvasRenderingContext2D, text: string, assets: CameoAssets, width = 60, height = 48): void {
  const raw = String(text ?? '');
  if (!raw.trim()) return;
  const fonts = assets.fonts;
  const rows = raw.split(/\r?\n/).map((row) => row.replace(/\r$/, ''));
  const lineHeight = CAMEO_LINE_HEIGHT;
  const bgHeight = lineHeight * rows.length + 1;

  // 1) 底部半透明黑条
  ctx.save();
  ctx.fillStyle = 'rgba(0,0,0,0.60)';
  ctx.fillRect(0, height - bgHeight, width, bgHeight);

  // 2) 逐行绘制：先阴影（右移 1px），再按行渐变文字
  for (let lineIndex = 0; lineIndex < rows.length; lineIndex += 1) {
    const line = rows[lineIndex];
    if (!line) continue;
    const chars = Array.from(line);
    const totalWidth = measureLine(fonts, line);
    const startX = Math.ceil(width / 2 - totalWidth / 2);
    const startY = height - rows.length * lineHeight + lineIndex * lineHeight;
    const glyphs: { bitmap: GlyphBitmap; x: number }[] = [];
    let cursor = startX;
    for (let i = 0; i < chars.length; i += 1) {
      const code = chars[i].codePointAt(0) ?? 0;
      const font = fontForCode(fonts, code);
      const bitmap = drawGlyph(font, code);
      glyphs.push({ bitmap, x: cursor });
      cursor += bitmap.width;
      if (i < chars.length - 1) {
        if (code <= 0x80) cursor += 2;
        else cursor += chars.length === 2 ? 4 : 1;
        if (chars.length >= 6) cursor -= 1;
      }
    }

    // 黑色阴影（所有行）
    ctx.fillStyle = '#000000';
    for (const { bitmap, x } of glyphs) {
      for (let y = 0; y < bitmap.height; y += 1) {
        const py = startY + y;
        if (py < 0 || py >= height) continue;
        for (let gx = 0; gx < bitmap.width; gx += 1) {
          if (!bitmap.bits[y * bitmap.width + gx]) continue;
          const px = x + gx + 1;
          if (px < 0 || px >= width) continue;
          ctx.fillRect(px, py, 1, 1);
        }
      }
    }
    // 渐变文字（原版：前 5 行白、后 3 行灰；第 8 行保持阴影黑）
    for (const { bitmap, x } of glyphs) {
      for (let y = 0; y < bitmap.height && y < CAMEO_COLOR_MAP.length; y += 1) {
        const py = startY + y;
        if (py < 0 || py >= height) continue;
        ctx.fillStyle = CAMEO_COLOR_MAP[y] || '#ffffff';
        for (let gx = 0; gx < bitmap.width; gx += 1) {
          if (!bitmap.bits[y * bitmap.width + gx]) continue;
          const px = x + gx;
          if (px < 0 || px >= width) continue;
          ctx.fillRect(px, py, 1, 1);
        }
      }
    }
  }
  ctx.restore();
}

/** 绘制精英化角标（真实 60×48 rating sign，含透明通道） */
export function drawEliteBadge(ctx: CanvasRenderingContext2D, assets: CameoAssets, width = 60, height = 48): void {
  if (!assets.badge) return;
  ctx.drawImage(assets.badge, 0, 0, width, height);
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`图片加载失败：${url}`));
    image.src = url;
  });
}

/**
 * 加载并缓存 Cameo 字体与角标（只执行一次）。
 * 失败时 reject，可选择降级为不绘制文字/角标。
 */
export function ensureCameoAssets(): Promise<CameoAssets> {
  if (assetsPromise) return assetsPromise;
  assetsPromise = (async () => {
    const [enText, chText, badge] = await Promise.all([
      fetch(withCacheBust(CAMEO_FONT_EN_URL), { cache: 'no-store' }).then((res) => {
        if (!res.ok) throw new Error(`字体加载失败：HTTP ${res.status} ${CAMEO_FONT_EN_URL}（可能尚未导入素材）`);
        return res.text();
      }),
      fetch(withCacheBust(CAMEO_FONT_CH_URL), { cache: 'no-store' }).then((res) => {
        if (!res.ok) throw new Error(`字体加载失败：HTTP ${res.status} ${CAMEO_FONT_CH_URL}（可能尚未导入素材）`);
        return res.text();
      }),
      loadImage(withCacheBust(CAMEO_BADGE_URL)),
    ]);
    const fonts: CameoFonts = { en: parseBdf(enText), ch: parseBdf(chText) };
    if (fonts.ch.glyphs.size < 1000) throw new Error('中文点阵字体解析不完整（glyph 数异常）');
    const assets: CameoAssets = { fonts, badge };
    loadedAssets = assets;
    return assets;
  })().catch((error: unknown) => {
    loadError = error instanceof Error ? error.message : String(error);
    assetsPromise = null;
    throw error;
  });
  return assetsPromise;
}
