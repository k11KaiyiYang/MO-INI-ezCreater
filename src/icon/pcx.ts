/**
 * PCX / PNG 编解码（图标工坊后端，零第三方依赖）
 *
 * 支持：
 * - PCX 8bpp / 1 plane（RLE 或未压缩）解码 → 256 色调色板 + 索引像素；
 * - PCX 8bpp 编码（RA2/YR 缩略图规格：60×48、单平面、RLE、769 字节尾部调色板）；
 * - PNG 编码（真彩色 RGB，用于浏览器预览 PCX 图标 / 量化结果）；
 * - RGBA → 256 色自适应调色板（median cut）量化。
 *
 * 本文件只使用 Node 内置模块；不读写磁盘（纯函数）。
 */
import zlib from 'node:zlib';

export interface IndexedImage {
  width: number;
  height: number;
  /** 每像素调色板索引，长度 = width*height */
  indexed: Uint8Array;
  /** 768 字节 RGB 调色板 */
  palette: Uint8Array;
  bytesPerLine: number;
}

export interface PcxEncodeInput {
  width: number;
  height: number;
  indexed: Uint8Array;
  palette: Uint8Array;
}

const PCX_HEADER_SIZE = 128;
const PCX_PALETTE_MARKER = 0x0c;
const PCX_MAX_RUN = 63;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** 解码 8bpp / 1 plane PCX；格式不符时抛出中文错误。 */
export function decodePcx(data: Uint8Array | Buffer): IndexedImage {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  assert(buf.length >= PCX_HEADER_SIZE, 'PCX 文件过短（不足 128 字节文件头）');
  assert(buf[0] === 0x0a, '不是 PCX 文件（首字节应为 0x0A）');
  const bpp = buf[3];
  const xmin = buf.readUInt16LE(4);
  const ymin = buf.readUInt16LE(6);
  const xmax = buf.readUInt16LE(8);
  const ymax = buf.readUInt16LE(10);
  const nplanes = buf[65];
  const bytesPerLine = buf.readUInt16LE(66);
  const width = xmax - xmin + 1;
  const height = ymax - ymin + 1;
  assert(bpp === 8, `仅支持 8bpp PCX（实际 ${bpp}bpp）`);
  assert(nplanes === 1, `仅支持单平面 PCX（实际 ${nplanes} plane）`);
  assert(width > 0 && height > 0 && width <= 4096 && height <= 4096, `PCX 尺寸异常：${width}×${height}`);
  assert(bytesPerLine >= width, `PCX bytesPerLine 非法：${bytesPerLine} < ${width}`);

  const total = height * bytesPerLine;
  const decoded = Buffer.alloc(total);
  let pos = PCX_HEADER_SIZE;
  let out = 0;
  while (out < total) {
    assert(pos < buf.length, 'PCX 像素数据被截断');
    const b = buf[pos];
    pos += 1;
    if (b >= 0xc0) {
      const run = b & 0x3f;
      assert(pos < buf.length, 'PCX RLE 数据被截断');
      assert(run > 0, 'PCX RLE 游程非法（0）');
      const value = buf[pos];
      pos += 1;
      for (let i = 0; i < run && out < total; i += 1) decoded[out++] = value;
    } else {
      decoded[out++] = b;
    }
  }

  const palette = new Uint8Array(768);
  const markerPos = buf.length - 769;
  if (markerPos >= PCX_HEADER_SIZE && buf[markerPos] === PCX_PALETTE_MARKER) {
    palette.set(buf.subarray(markerPos + 1, markerPos + 1 + 768));
  } else {
    // 未带调色板的 PCX（非 RA2 规格）：用灰度调色板兜底，保证预览不崩
    for (let i = 0; i < 256; i += 1) {
      palette[i * 3] = i;
      palette[i * 3 + 1] = i;
      palette[i * 3 + 2] = i;
    }
  }

  const indexed = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    indexed.set(decoded.subarray(y * bytesPerLine, y * bytesPerLine + width), y * width);
  }
  return { width, height, indexed, palette, bytesPerLine };
}

/** 读取 PCX 头部的宽高（不解码像素；用于图标库列表）。 */
export function readPcxSize(data: Uint8Array | Buffer): { width: number; height: number; bytesPerLine: number } | null {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (buf.length < PCX_HEADER_SIZE || buf[0] !== 0x0a) return null;
  const xmin = buf.readUInt16LE(4);
  const ymin = buf.readUInt16LE(6);
  const xmax = buf.readUInt16LE(8);
  const ymax = buf.readUInt16LE(10);
  const width = xmax - xmin + 1;
  const height = ymax - ymin + 1;
  if (width <= 0 || height <= 0 || width > 4096 || height > 4096) return null;
  return { width, height, bytesPerLine: buf.readUInt16LE(66) };
}

/** 编码 RA2/YR 规格的 8bpp 单平面 RLE PCX。 */
export function encodePcx(input: PcxEncodeInput): Buffer {
  const { width, height } = input;
  assert(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0, 'PCX 尺寸非法');
  assert(width <= 4096 && height <= 4096, 'PCX 尺寸过大');
  assert(input.indexed.length === width * height, 'PCX 索引像素数量与尺寸不匹配');
  assert(input.palette.length === 768, 'PCX 调色板必须是 768 字节');

  const bytesPerLine = width % 2 === 0 ? width : width + 1;
  const header = Buffer.alloc(PCX_HEADER_SIZE);
  header[0] = 0x0a; // manufacturer
  header[1] = 5; // version
  header[2] = 1; // encoding = RLE
  header[3] = 8; // bits per pixel
  header.writeUInt16LE(0, 4); // xmin
  header.writeUInt16LE(0, 6); // ymin
  header.writeUInt16LE(width - 1, 8); // xmax
  header.writeUInt16LE(height - 1, 10); // ymax
  header.writeUInt16LE(300, 12); // hdpi
  header.writeUInt16LE(300, 14); // vdpi
  header[64] = 0; // reserved
  header[65] = 1; // planes
  header.writeUInt16LE(bytesPerLine, 66);
  header.writeUInt16LE(1, 68); // palette info = color
  header.writeUInt16LE(0, 70);
  header.writeUInt16LE(0, 72);

  const rowBytes = Buffer.alloc(bytesPerLine);
  const chunks: Buffer[] = [header];
  for (let y = 0; y < height; y += 1) {
    rowBytes.fill(0);
    rowBytes.set(input.indexed.subarray(y * width, y * width + width), 0);
    const encoded: number[] = [];
    let x = 0;
    while (x < bytesPerLine) {
      const value = rowBytes[x];
      let run = 1;
      while (x + run < bytesPerLine && run < PCX_MAX_RUN && rowBytes[x + run] === value) run += 1;
      if (run > 1 || value >= 0xc0) {
        encoded.push(0xc0 | run, value);
      } else {
        encoded.push(value);
      }
      x += run;
    }
    chunks.push(Buffer.from(encoded));
  }
  const paletteChunk = Buffer.alloc(769);
  paletteChunk[0] = PCX_PALETTE_MARKER;
  paletteChunk.set(input.palette, 1);
  chunks.push(paletteChunk);
  return Buffer.concat(chunks);
}

/* ============================================================
 * PNG 编码（真彩色 RGB）
 * ============================================================ */

let crcTable: Uint32Array | null = null;

function crc32(buf: Uint8Array): number {
  if (crcTable == null) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, payload: Uint8Array): Buffer {
  const typeBuf = Buffer.from(type, 'latin1');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(payload.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, payload])), 0);
  return Buffer.concat([len, typeBuf, Buffer.from(payload), crc]);
}

/** 把 RGB 像素（无 alpha，长度 w*h*3）编码为 PNG。 */
export function encodePngRgb(width: number, height: number, rgb: Uint8Array): Buffer {
  assert(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0, 'PNG 尺寸非法');
  assert(rgb.length === width * height * 3, 'RGB 数据长度与尺寸不匹配');
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    Buffer.from(rgb.buffer, rgb.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const idat = zlib.deflateSync(raw, { level: 6 });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 索引图像（可选放大，最近邻）→ RGB PNG。scale 为整数倍。 */
export function indexedToPng(
  image: { width: number; height: number; indexed: Uint8Array; palette: Uint8Array },
  scale = 1,
): Buffer {
  const factor = Math.max(1, Math.min(8, Math.trunc(scale) || 1));
  const outW = image.width * factor;
  const outH = image.height * factor;
  const rgb = new Uint8Array(outW * outH * 3);
  for (let y = 0; y < outH; y += 1) {
    const srcY = Math.floor(y / factor);
    for (let x = 0; x < outW; x += 1) {
      const srcX = Math.floor(x / factor);
      const idx = image.indexed[srcY * image.width + srcX];
      const o = (y * outW + x) * 3;
      rgb[o] = image.palette[idx * 3];
      rgb[o + 1] = image.palette[idx * 3 + 1];
      rgb[o + 2] = image.palette[idx * 3 + 2];
    }
  }
  return encodePngRgb(outW, outH, rgb);
}

/* ============================================================
 * RGBA → 256 色量化（median cut）
 * ============================================================ */

export interface QuantizeResult {
  width: number;
  height: number;
  indexed: Uint8Array;
  palette: Uint8Array;
  colors: number;
}

const MAX_PALETTE = 256;

function packRgb(r: number, g: number, b: number): number {
  return (r << 16) | (g << 8) | b;
}

interface ColorBucket {
  colors: { rgb: number; count: number }[];
  total: number;
  min: [number, number, number];
  max: [number, number, number];
}

function makeBucket(colors: { rgb: number; count: number }[]): ColorBucket {
  const min: [number, number, number] = [255, 255, 255];
  const max: [number, number, number] = [0, 0, 0];
  let total = 0;
  for (const item of colors) {
    const r = (item.rgb >> 16) & 0xff;
    const g = (item.rgb >> 8) & 0xff;
    const b = item.rgb & 0xff;
    min[0] = Math.min(min[0], r);
    min[1] = Math.min(min[1], g);
    min[2] = Math.min(min[2], b);
    max[0] = Math.max(max[0], r);
    max[1] = Math.max(max[1], g);
    max[2] = Math.max(max[2], b);
    total += item.count;
  }
  return { colors, total, min, max };
}

function bucketRange(bucket: ColorBucket): { channel: number; range: number } {
  let channel = 0;
  let range = bucket.max[0] - bucket.min[0];
  for (let c = 1; c < 3; c += 1) {
    const current = bucket.max[c] - bucket.min[c];
    if (current > range) {
      range = current;
      channel = c;
    }
  }
  return { channel, range };
}

/**
 * RGBA（60×48 等）→ 索引像素 + 256 色调色板。
 * - 透明像素以白色底合成（前端通常已自行处理）；
 * - 颜色数 ≤ 256 时精确保留，否则 median cut。
 */
export function quantizeRgba(rgba: Uint8Array, width: number, height: number): QuantizeResult {
  assert(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0, '量化尺寸非法');
  const pixelCount = width * height;
  assert(rgba.length >= pixelCount * 4, 'RGBA 数据长度不足');

  const counts = new Map<number, number>();
  for (let i = 0; i < pixelCount; i += 1) {
    const o = i * 4;
    const alpha = rgba[o + 3];
    let r = rgba[o];
    let g = rgba[o + 1];
    let b = rgba[o + 2];
    if (alpha < 255) {
      const a = alpha / 255;
      r = Math.round(r * a + 255 * (1 - a));
      g = Math.round(g * a + 255 * (1 - a));
      b = Math.round(b * a + 255 * (1 - a));
    }
    const key = packRgb(r, g, b);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const unique = Array.from(counts.entries())
    .map(([rgb, count]) => ({ rgb, count }))
    .sort((a, b) => b.count - a.count || a.rgb - b.rgb);

  let paletteColors: number[];
  if (unique.length <= MAX_PALETTE) {
    paletteColors = unique.map((item) => item.rgb);
  } else {
    let buckets: ColorBucket[] = [makeBucket(unique)];
    while (buckets.length < MAX_PALETTE) {
      let bestIndex = -1;
      let bestScore = -1;
      let bestChannel = 0;
      for (let i = 0; i < buckets.length; i += 1) {
        const bucket = buckets[i];
        if (bucket.colors.length <= 1) continue;
        const { channel, range } = bucketRange(bucket);
        if (range <= 0) continue;
        const score = range * bucket.total;
        if (score > bestScore) {
          bestScore = score;
          bestIndex = i;
          bestChannel = channel;
        }
      }
      if (bestIndex < 0) break;
      const bucket = buckets[bestIndex];
      const sorted = bucket.colors.slice().sort((a, b) => {
        const av = (a.rgb >> (16 - bestChannel * 8)) & 0xff;
        const bv = (b.rgb >> (16 - bestChannel * 8)) & 0xff;
        return av - bv || a.rgb - b.rgb;
      });
      const half = bucket.total / 2;
      let acc = 0;
      let split = 1;
      for (let i = 0; i < sorted.length; i += 1) {
        acc += sorted[i].count;
        if (acc >= half) {
          split = Math.min(sorted.length - 1, Math.max(1, i + 1));
          break;
        }
      }
      buckets = [...buckets.slice(0, bestIndex), makeBucket(sorted.slice(0, split)), makeBucket(sorted.slice(split)), ...buckets.slice(bestIndex + 1)];
    }
    paletteColors = buckets.map((bucket) => {
      let r = 0;
      let g = 0;
      let b = 0;
      for (const item of bucket.colors) {
        r += ((item.rgb >> 16) & 0xff) * item.count;
        g += ((item.rgb >> 8) & 0xff) * item.count;
        b += (item.rgb & 0xff) * item.count;
      }
      const total = bucket.total || 1;
      return packRgb(Math.round(r / total), Math.round(g / total), Math.round(b / total));
    });
  }

  // 调色板（不足 256 时尾部补黑，保持 768 字节）
  const palette = new Uint8Array(768);
  paletteColors.forEach((rgb, i) => {
    palette[i * 3] = (rgb >> 16) & 0xff;
    palette[i * 3 + 1] = (rgb >> 8) & 0xff;
    palette[i * 3 + 2] = rgb & 0xff;
  });

  // 精确颜色 → 调色板索引缓存；median cut 后需要最近色匹配
  const exact = new Map<number, number>();
  paletteColors.forEach((rgb, i) => exact.set(rgb, i));
  const nearestCache = new Map<number, number>();
  const nearest = (rgb: number): number => {
    const hit = nearestCache.get(rgb);
    if (hit != null) return hit;
    const r = (rgb >> 16) & 0xff;
    const g = (rgb >> 8) & 0xff;
    const b = rgb & 0xff;
    let best = 0;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < paletteColors.length; i += 1) {
      const pr = palette[i * 3];
      const pg = palette[i * 3 + 1];
      const pb = palette[i * 3 + 2];
      const dist = (pr - r) * (pr - r) + (pg - g) * (pg - g) + (pb - b) * (pb - b);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    }
    nearestCache.set(rgb, best);
    return best;
  };

  const indexed = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i += 1) {
    const o = i * 4;
    const alpha = rgba[o + 3];
    let r = rgba[o];
    let g = rgba[o + 1];
    let b = rgba[o + 2];
    if (alpha < 255) {
      const a = alpha / 255;
      r = Math.round(r * a + 255 * (1 - a));
      g = Math.round(g * a + 255 * (1 - a));
      b = Math.round(b * a + 255 * (1 - a));
    }
    const key = packRgb(r, g, b);
    const exactIndex = exact.get(key);
    indexed[i] = exactIndex != null ? exactIndex : nearest(key);
  }
  return { width, height, indexed, palette, colors: paletteColors.length };
}
