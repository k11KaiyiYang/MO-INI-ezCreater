/**
 * 图标工坊 —— 浏览器端图片处理（零依赖，仅 canvas / createImageBitmap）。
 *
 * 职责：解码用户导入的图片 → 按选项重绘到 60×48 画布（缩放方式 / 重采样 / 像素块 /
 * 背景色 / 亮度对比度饱和度）→ 输出 RGBA 与预览 dataURL。
 *
 * 注意：PCX 是 8bpp 无 alpha；这里把透明像素合成到所选背景色上，保证进游戏不出现黑边/透明洞。
 *
 * v2.2.2：名称文字/精英角标改为真实点阵字体与开源角标资产（见 ./cameo-font.ts）：
 * - 中文 Zpix 9px / 英文 Bavaria 8px、底部半透明黑条、行渐变白→灰、1px 右移黑阴影；
 * - 精英图叠加 60×48 raiting-sign.png（真实黄色 V 形军衔标，带透明通道）；
 * - assets 未加载时跳过 overlay（UI 显示加载状态，加载完成后重绘），不回退旧字体。
 */
import {
  CAMEO_LINE_HEIGHT,
  drawCameoCaption,
  drawEliteBadge,
  measureCaption as measureCameoCaption,
  type CameoAssets,
} from './cameo-font.js';

export const ICON_WIDTH = 60;
export const ICON_HEIGHT = 48;

export type IconFitMode = 'contain' | 'cover' | 'stretch';
export type IconResample = 'nearest' | 'bilinear';
export type IconPixelBlock = 1 | 2 | 3 | 4;
export type IconBackgroundMode = 'white' | 'black' | 'magenta' | 'custom';

export interface IconImageOptions {
  fit: IconFitMode;
  resample: IconResample;
  blockSize: IconPixelBlock;
  background: IconBackgroundMode;
  customColor: string;
  /** -100 ~ 100 */
  brightness: number;
  /** -100 ~ 100 */
  contrast: number;
  /** -100 ~ 100 */
  saturation: number;
}

export const DEFAULT_ICON_OPTIONS: IconImageOptions = {
  fit: 'contain',
  resample: 'bilinear',
  blockSize: 1,
  background: 'white',
  customColor: '#2a0a3d',
  brightness: 0,
  contrast: 0,
  saturation: 0,
};

export const BACKGROUND_PRESETS: { id: IconBackgroundMode; label: string; color: string }[] = [
  { id: 'white', label: '白色', color: '#ffffff' },
  { id: 'black', label: '黑色', color: '#000000' },
  { id: 'magenta', label: '魔晶紫', color: '#2a0a3d' },
  { id: 'custom', label: '自定义', color: '#1a0033' },
];

export const ACCEPTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

export function resolveBackgroundColor(options: IconImageOptions): string {
  if (options.background === 'custom') return normalizeHexColor(options.customColor, '#1a0033');
  const preset = BACKGROUND_PRESETS.find((item) => item.id === options.background);
  return preset ? preset.color : '#ffffff';
}

export function normalizeHexColor(value: string, fallback: string): string {
  const text = String(value || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(text)) return text.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(text)) {
    return ('#' + text[1] + text[1] + text[2] + text[2] + text[3] + text[3]).toLowerCase();
  }
  return fallback;
}

export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const value = normalizeHexColor(hex, '#ffffff').slice(1);
  return {
    r: parseInt(value.slice(0, 2), 16),
    g: parseInt(value.slice(2, 4), 16),
    b: parseInt(value.slice(4, 6), 16),
  };
}

function buildFilter(options: IconImageOptions): string {
  const brightness = Math.max(-100, Math.min(100, Number(options.brightness) || 0));
  const contrast = Math.max(-100, Math.min(100, Number(options.contrast) || 0));
  const saturation = Math.max(-100, Math.min(100, Number(options.saturation) || 0));
  if (brightness === 0 && contrast === 0 && saturation === 0) return 'none';
  // brightness(0%) = 黑，100% = 原图；用 100% + 偏移；对比度同理
  const brightnessPct = Math.round(100 + brightness);
  const contrastPct = Math.round(100 + contrast);
  const saturationPct = Math.round(100 + saturation);
  return `brightness(${brightnessPct}%) contrast(${contrastPct}%) saturate(${saturationPct}%)`;
}

/** RGBA 字节 → base64（无 data: 前缀；分块避免超长参数） */
export function rgbaToBase64(data: Uint8ClampedArray): string {
  const chunk = 0x8000;
  let binary = '';
  for (let index = 0; index < data.length; index += chunk) {
    const slice = data.subarray(index, Math.min(data.length, index + chunk));
    binary += String.fromCharCode.apply(null, Array.from(slice) as unknown as number[]);
  }
  return btoa(binary);
}

/** base64 → Uint8Array（预览量化图等场景，目前仅测试/扩展用） */
export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function countColors(data: Uint8ClampedArray): number {
  const seen = new Set<number>();
  for (let index = 0; index < data.length; index += 4) {
    seen.add((data[index] << 16) | (data[index + 1] << 8) | data[index + 2]);
    if (seen.size > 4096) break;
  }
  return seen.size;
}

export interface IconRenderResult {
  /** 60×48 RGBA */
  data: Uint8ClampedArray;
  /** 不同 RGB 数量（最多统计到 4096） */
  colors: number;
  /** 原尺寸 PNG dataURL（用于 img 预览） */
  dataUrl: string;
}

/* ============================ 名称文字 / 精英角标（v2.2.2 真实点阵字体） ============================ */

/** 图标底部烤入的名称文字（游戏点阵字体 + 半透明黑条 + 渐变白字） */
export interface IconOverlayOptions {
  /** 是否在底部叠加名称文字 */
  captionEnabled: boolean;
  /** 任意文本（支持多行 \n） */
  captionText: string;
  /** 是否生成精英版（文字 + 真实 raiting-sign.png 角标） */
  eliteBadge: boolean;
}

export const DEFAULT_OVERLAY_OPTIONS: IconOverlayOptions = {
  captionEnabled: true,
  captionText: '',
  eliteBadge: false,
};

/** 名称文字测量结果（真实点阵字体：各行宽度 / 最大宽度 / 行高） */
export interface IconCaptionMetrics {
  lines: number[];
  maxWidth: number;
  lineHeight: number;
}

/** 精英版渲染结果集合：普通图 + 精英图（未勾选角标或资源未就绪时 elite 为 null） */
export interface IconRenderSet {
  normal: IconRenderResult;
  elite: IconRenderResult | null;
}

export class IconImageRenderer {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private bitmap: ImageBitmap | null = null;
  private tempCanvas: HTMLCanvasElement;
  private workCanvas: HTMLCanvasElement;
  private readonly workCtx: CanvasRenderingContext2D;
  /** 最近一次基础图（文字/角标 overlay 的底图） */
  private baseImage: ImageData | null = null;
  sourceName = '';

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = ICON_WIDTH;
    this.canvas.height = ICON_HEIGHT;
    const context = this.canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('浏览器不支持 canvas 2D');
    this.ctx = context;
    this.tempCanvas = document.createElement('canvas');
    this.tempCanvas.width = ICON_WIDTH;
    this.tempCanvas.height = ICON_HEIGHT;
    this.workCanvas = document.createElement('canvas');
    this.workCanvas.width = ICON_WIDTH;
    this.workCanvas.height = ICON_HEIGHT;
    const workContext = this.workCanvas.getContext('2d', { willReadFrequently: true });
    if (!workContext) throw new Error('浏览器不支持 canvas 2D');
    this.workCtx = workContext;
  }

  get hasImage(): boolean {
    return this.bitmap !== null;
  }

  get sourceSize(): { width: number; height: number } | null {
    return this.bitmap ? { width: this.bitmap.width, height: this.bitmap.height } : null;
  }

  async loadFile(file: File): Promise<void> {
    const type = String(file.type || '').toLowerCase();
    const name = String(file.name || '').toLowerCase();
    const looksImage = ACCEPTED_IMAGE_TYPES.includes(type) || /\.(png|jpe?g|webp|gif)$/.test(name);
    if (!looksImage) {
      throw new Error('不支持的文件类型：请导入 PNG / JPG / WEBP / GIF 图片。');
    }
    if (file.size > 24 * 1024 * 1024) {
      throw new Error('图片过大（>24MB），请先压缩后再导入。');
    }
    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(file);
    } catch {
      throw new Error('图片解码失败：文件可能已损坏或格式不受浏览器支持。');
    }
    if (this.bitmap) this.bitmap.close();
    this.bitmap = bitmap;
    this.sourceName = file.name || '导入图片';
  }

  async loadUrl(url: string): Promise<void> {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error(`图片加载失败（HTTP ${response.status}）`);
    const blob = await response.blob();
    await this.loadFile(new File([blob], 'preview.png', { type: blob.type || 'image/png' }));
  }

  clear(): void {
    if (this.bitmap) this.bitmap.close();
    this.bitmap = null;
    this.baseImage = null;
    this.sourceName = '';
    this.ctx.clearRect(0, 0, ICON_WIDTH, ICON_HEIGHT);
  }

  /**
   * 按选项重绘 60×48 并返回「普通图 +（可选）精英图」。
   * 流水线：基础图（缩放/像素块/背景/亮度）→ 名称文字 overlay → 精英角标 overlay。
   * assets 未加载（null）时跳过全部 overlay，由 UI 在字体加载完成后重绘；不回退旧字体。
   */
  render(options: IconImageOptions, overlay: IconOverlayOptions = DEFAULT_OVERLAY_OPTIONS, assets: CameoAssets | null = null): IconRenderSet | null {
    if (!this.bitmap) return null;
    this.renderBase(options);
    this.baseImage = this.ctx.getImageData(0, 0, ICON_WIDTH, ICON_HEIGHT);
    const captionText = assets && overlay.captionEnabled ? String(overlay.captionText || '') : '';
    const normal = this.compose(captionText, false, assets);
    const elite = assets && overlay.eliteBadge ? this.compose(captionText, true, assets) : null;
    return { normal, elite };
  }

  /**
   * 名称文字测量（真实点阵字体）：返回各行宽度 / 最大宽度 / 行高。
   * assets 未加载时返回 null（UI 显示加载状态）。
   */
  measureCaption(text: string, assets: CameoAssets | null): IconCaptionMetrics | null {
    if (!assets) return null;
    const value = String(text ?? '');
    const result = measureCameoCaption(assets.fonts, value);
    return { lines: result.lines, maxWidth: result.maxWidth, lineHeight: result.lineHeight || CAMEO_LINE_HEIGHT };
  }

  /** 基础图（不含 overlay）绘制到 this.canvas */
  private renderBase(options: IconImageOptions): void {
    const bitmap = this.bitmap;
    if (!bitmap) return;
    const ctx = this.ctx;
    ctx.save();
    ctx.filter = 'none';
    ctx.globalAlpha = 1;
    ctx.imageSmoothingEnabled = true;
    ctx.clearRect(0, 0, ICON_WIDTH, ICON_HEIGHT);
    ctx.fillStyle = resolveBackgroundColor(options);
    ctx.fillRect(0, 0, ICON_WIDTH, ICON_HEIGHT);

    const filter = buildFilter(options);
    if (filter !== 'none') ctx.filter = filter;
    ctx.imageSmoothingEnabled = options.resample === 'bilinear';
    ctx.imageSmoothingQuality = 'high';

    const { width: sourceW, height: sourceH } = bitmap;
    let dx = 0;
    let dy = 0;
    let dw = ICON_WIDTH;
    let dh = ICON_HEIGHT;
    if (options.fit === 'contain') {
      const scale = Math.min(ICON_WIDTH / sourceW, ICON_HEIGHT / sourceH);
      dw = sourceW * scale;
      dh = sourceH * scale;
      dx = (ICON_WIDTH - dw) / 2;
      dy = (ICON_HEIGHT - dh) / 2;
    } else if (options.fit === 'cover') {
      const scale = Math.max(ICON_WIDTH / sourceW, ICON_HEIGHT / sourceH);
      dw = sourceW * scale;
      dh = sourceH * scale;
      dx = (ICON_WIDTH - dw) / 2;
      dy = (ICON_HEIGHT - dh) / 2;
    }
    ctx.drawImage(bitmap, dx, dy, dw, dh);
    ctx.restore();

    // 像素块：块内平均后回填（60×48 尺寸下 1~4 像素一块）
    const block = Math.max(1, Math.min(4, Number(options.blockSize) || 1));
    if (block > 1) this.applyPixelBlocks(block);

    const imageData = ctx.getImageData(0, 0, ICON_WIDTH, ICON_HEIGHT);
    // PCX 无 alpha：强制不透明（canvas 已合成背景，这里兜底）
    const data = imageData.data;
    for (let index = 3; index < data.length; index += 4) data[index] = 255;
    ctx.putImageData(imageData, 0, 0);
  }

  /** 基础图 + 名称文字（真实点阵字体）+（可选）真实精英角标 → 结果 */
  private compose(captionText: string, withBadge: boolean, assets: CameoAssets | null): IconRenderResult {
    const ctx = this.workCtx;
    if (this.baseImage) ctx.putImageData(this.baseImage, 0, 0);
    if (assets && captionText.trim()) drawCameoCaption(ctx, captionText, assets, ICON_WIDTH, ICON_HEIGHT);
    if (assets && withBadge) drawEliteBadge(ctx, assets, ICON_WIDTH, ICON_HEIGHT);
    const imageData = ctx.getImageData(0, 0, ICON_WIDTH, ICON_HEIGHT);
    const data = imageData.data;
    for (let index = 3; index < data.length; index += 4) data[index] = 255;
    return { data, colors: countColors(data), dataUrl: this.workCanvas.toDataURL('image/png') };
  }

  private applyPixelBlocks(block: number): void {
    const ctx = this.ctx;
    const imageData = ctx.getImageData(0, 0, ICON_WIDTH, ICON_HEIGHT);
    const data = imageData.data;
    for (let by = 0; by < ICON_HEIGHT; by += block) {
      for (let bx = 0; bx < ICON_WIDTH; bx += block) {
        const maxX = Math.min(ICON_WIDTH, bx + block);
        const maxY = Math.min(ICON_HEIGHT, by + block);
        let r = 0;
        let g = 0;
        let b = 0;
        let count = 0;
        for (let y = by; y < maxY; y += 1) {
          for (let x = bx; x < maxX; x += 1) {
            const offset = (y * ICON_WIDTH + x) * 4;
            r += data[offset];
            g += data[offset + 1];
            b += data[offset + 2];
            count += 1;
          }
        }
        if (count === 0) continue;
        r = Math.round(r / count);
        g = Math.round(g / count);
        b = Math.round(b / count);
        for (let y = by; y < maxY; y += 1) {
          for (let x = bx; x < maxX; x += 1) {
            const offset = (y * ICON_WIDTH + x) * 4;
            data[offset] = r;
            data[offset + 1] = g;
            data[offset + 2] = b;
            data[offset + 3] = 255;
          }
        }
      }
    }
    ctx.putImageData(imageData, 0, 0);
  }

  /** RGBA base64（POST /api/icons/preview 的 image.rgbaBase64） */
  toPayload(rendered: IconRenderResult): { width: number; height: number; rgbaBase64: string } {
    return { width: ICON_WIDTH, height: ICON_HEIGHT, rgbaBase64: rgbaToBase64(rendered.data) };
  }

  /** 放大后的 dataURL（最近邻，基于最近一次「普通图」合成结果；主预览现直接用 1× dataURL + CSS pixelated） */
  toScaledDataUrl(scale: number): string {
    const target = Math.max(1, Math.min(8, Math.floor(scale)));
    const temp = this.tempCanvas;
    temp.width = ICON_WIDTH * target;
    temp.height = ICON_HEIGHT * target;
    const context = temp.getContext('2d');
    if (!context) return this.workCanvas.toDataURL('image/png');
    context.imageSmoothingEnabled = false;
    context.clearRect(0, 0, temp.width, temp.height);
    context.drawImage(this.workCanvas, 0, 0, temp.width, temp.height);
    return temp.toDataURL('image/png');
  }
}

/** 生成一张纯色占位 PNG dataURL（无图片时画布区域提示用） */
export function makePlaceholderDataUrl(): string {
  const canvas = document.createElement('canvas');
  canvas.width = ICON_WIDTH;
  canvas.height = ICON_HEIGHT;
  const context = canvas.getContext('2d');
  if (!context) return '';
  context.fillStyle = '#1e242f';
  context.fillRect(0, 0, ICON_WIDTH, ICON_HEIGHT);
  context.strokeStyle = '#364052';
  context.strokeRect(0.5, 0.5, ICON_WIDTH - 1, ICON_HEIGHT - 1);
  return canvas.toDataURL('image/png');
}
