/**
 * 图标工坊编解码单元测试：PCX 解码/编码/量化 + CSF 解析/写回（含 WRTS 保留）。
 *
 * 运行：node --disable-warning=ExperimentalWarning --test tests/icon/codec.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { decodePcx, encodePcx, indexedToPng, quantizeRgba, readPcxSize } from '../../src/icon/pcx.ts';
import { CsfDocument, parseCsf } from '../../src/icon/csf.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = path.resolve(HERE, '..', '..');
const GAME_ROOT = path.resolve(PROJECT, '..', '..');
const REAL_ICON_DIR = path.join(GAME_ROOT, 'iniviewer', '缩略图资源');
const REAL_CSF = path.join(GAME_ROOT, 'ra2md.csf');

function makeImage(width: number, height: number): { indexed: Uint8Array; palette: Uint8Array } {
  const indexed = new Uint8Array(width * height);
  const palette = new Uint8Array(768);
  for (let i = 0; i < 256; i += 1) {
    palette[i * 3] = i;
    palette[i * 3 + 1] = 255 - i;
    palette[i * 3 + 2] = (i * 7) & 0xff;
  }
  for (let i = 0; i < indexed.length; i += 1) indexed[i] = (i * 13 + (i % 7)) & 0xff;
  return { indexed, palette };
}

test('PCX：60×48 编码→解码往返保持像素与调色板', () => {
  const { indexed, palette } = makeImage(60, 48);
  const bytes = encodePcx({ width: 60, height: 48, indexed, palette });
  const decoded = decodePcx(bytes);
  assert.equal(decoded.width, 60);
  assert.equal(decoded.height, 48);
  assert.deepEqual(Buffer.from(decoded.indexed), Buffer.from(indexed));
  assert.deepEqual(Buffer.from(decoded.palette), Buffer.from(palette));
  assert.ok(bytes.length > 128 + 769);
  // 头部字段
  assert.equal(readPcxSize(bytes)?.width, 60);
  assert.equal(readPcxSize(bytes)?.height, 48);
  assert.equal(bytes[0], 0x0a);
  assert.equal(bytes[2], 1); // RLE
  assert.equal(bytes[3], 8); // 8bpp
  assert.equal(bytes[65], 1); // 1 plane
  assert.equal(bytes[bytes.length - 769], 0x0c);
});

test('PCX：RLE 长游程与 0xC0+ 像素值可正确往返', () => {
  const width = 64;
  const height = 4;
  const indexed = new Uint8Array(width * height);
  for (let i = 0; i < indexed.length; i += 1) indexed[i] = i % 2 === 0 ? 0xc0 : 0xff;
  indexed[10] = 0x0c; // 避免与调色板标记无关，仅测试像素
  indexed[11] = 0x0d;
  const palette = new Uint8Array(768).fill(3);
  const bytes = encodePcx({ width, height, indexed, palette });
  const decoded = decodePcx(bytes);
  assert.deepEqual(Buffer.from(decoded.indexed), Buffer.from(indexed));
  assert.deepEqual(Buffer.from(decoded.palette), Buffer.from(palette));
});

test('PCX：真实缩略图样本可解码（60×48、8bpp）', (t) => {
  if (!fs.existsSync(REAL_ICON_DIR)) {
    t.skip?.('缩略图资源目录不存在');
    return;
  }
  const samples = ['palaicon.pcx', 'phnticon.pcx', 'giicon.pcx'];
  let count = 0;
  for (const name of samples) {
    const file = path.join(REAL_ICON_DIR, name);
    if (!fs.existsSync(file)) continue;
    const image = decodePcx(fs.readFileSync(file));
    assert.equal(image.width, 60);
    assert.equal(image.height, 48);
    assert.equal(image.palette.length, 768);
    count += 1;
  }
  assert.ok(count > 0, '至少应解码 1 个真实 PCX 样本');
});

test('量化：≤256 色精确保留；>256 色 median cut 后仍可编码', () => {
  const width = 60;
  const height = 48;
  // 32 色（精确）
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = (i % 4) * 60;
    rgba[i * 4 + 1] = (i % 8) * 30;
    rgba[i * 4 + 2] = (i % 2) * 200;
    rgba[i * 4 + 3] = 255;
  }
  const exact = quantizeRgba(rgba, width, height);
  assert.ok(exact.colors <= 32);
  assert.equal(exact.indexed.length, width * height);
  const decodedExact = decodePcx(encodePcx({ width, height, indexed: exact.indexed, palette: exact.palette }));
  assert.equal(decodedExact.width, width);
  // 大量不同颜色（>256）→ 调色板 256 色
  const many = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    many[i * 4] = i & 0xff;
    many[i * 4 + 1] = (i * 3) & 0xff;
    many[i * 4 + 2] = (i * 7) & 0xff;
    many[i * 4 + 3] = 255;
  }
  const reduced = quantizeRgba(many, width, height);
  assert.equal(reduced.colors, 256);
  const pcx = encodePcx({ width, height, indexed: reduced.indexed, palette: reduced.palette });
  assert.equal(decodePcx(pcx).width, width);
});

test('量化：透明像素按白底合成', () => {
  const rgba = new Uint8Array(4 * 4);
  rgba.set([10, 20, 30, 0, 10, 20, 30, 255, 10, 20, 30, 0, 10, 20, 30, 255]);
  const result = quantizeRgba(rgba, 2, 2);
  // 透明像素变成白色，不透明像素保持原色 → 2 种颜色
  assert.equal(result.colors, 2);
});

test('PNG：索引图转 PNG（含放大）头部合法', () => {
  const { indexed, palette } = makeImage(60, 48);
  const png = indexedToPng({ width: 60, height: 48, indexed, palette }, 4);
  assert.deepEqual(Array.from(png.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  // IHDR 宽高：偏移 16/20 大端
  assert.equal(png.readUInt32BE(16), 240);
  assert.equal(png.readUInt32BE(20), 192);
  // 小块 PNG 解码也应当能通过 CRC（由 parse 不做校验，此处只检查 IEND 存在）
  assert.equal(png.subarray(-8, -4).toString('latin1'), 'IEND');
});

/* ============================================================
 * CSF
 * ============================================================ */

function buildCsfBytes(records: { label: string; chunks: { type: ' RTS' | 'WRTS'; text: string; wave?: Buffer }[] }[]): Buffer {
  const magic = Buffer.from([0x20, 0x46, 0x53, 0x43]);
  const header = (labels: number, strings: number): Buffer => {
    const out = Buffer.alloc(20);
    out.writeUInt32LE(3, 0);
    out.writeUInt32LE(labels, 4);
    out.writeUInt32LE(strings, 8);
    out.writeUInt32LE(0, 12);
    out.writeUInt32LE(0, 16);
    return out;
  };
  const strings = records.reduce((sum, record) => sum + record.chunks.length, 0);
  const chunks: Buffer[] = [magic, header(records.length, strings)];
  for (const record of records) {
    const label = Buffer.from(record.label, 'latin1');
    const len = Buffer.alloc(4);
    len.writeUInt32LE(label.length, 0);
    const nstr = Buffer.alloc(4);
    nstr.writeUInt32LE(record.chunks.length, 0);
    chunks.push(Buffer.from(' LBL', 'latin1'), nstr, len, label);
    for (const chunk of record.chunks) {
      const textBuf = Buffer.from(chunk.text, 'utf16le');
      const xored = Buffer.alloc(textBuf.length);
      for (let i = 0; i < textBuf.length; i += 1) xored[i] = textBuf[i] ^ 0xff;
      const count = Buffer.alloc(4);
      count.writeUInt32LE(chunk.text.length, 0);
      chunks.push(Buffer.from(chunk.type, 'latin1'), count, xored);
      if (chunk.type === 'WRTS') {
        const wave = chunk.wave ?? Buffer.from([0x01, 0x02, 0x03]);
        const waveLen = Buffer.alloc(4);
        waveLen.writeUInt32LE(wave.length, 0);
        chunks.push(waveLen, wave);
      }
    }
  }
  return Buffer.concat(chunks);
}

test('CSF：解析 label/中文/空串/WRTS 波名', () => {
  const bytes = buildCsfBytes([
    { label: 'Name:TEST', chunks: [{ type: ' RTS', text: '测试单位' }] },
    { label: 'GUI:Empty', chunks: [{ type: ' RTS', text: '' }] },
    { label: 'Name:Voice', chunks: [{ type: 'WRTS', text: '语音文本', wave: Buffer.from('wave1') }] },
  ]);
  const parsed = parseCsf(bytes);
  assert.equal(parsed.numLabels, 3);
  assert.equal(parsed.numStrings, 3);
  const doc = CsfDocument.parse(bytes);
  assert.equal(doc.count(), 3);
  assert.equal(doc.get('name:test'), '测试单位');
  assert.equal(doc.get('GUI:EMPTY'), '');
  assert.equal(doc.get('Name:Voice'), '语音文本');
});

test('CSF：setString 新增/更新/不变，写回后重新解析一致', () => {
  const bytes = buildCsfBytes([
    { label: 'Name:A', chunks: [{ type: ' RTS', text: '甲' }] },
    { label: 'Name:W', chunks: [{ type: 'WRTS', text: '带波名', wave: Buffer.from([0xaa, 0xbb]) }] },
  ]);
  const doc = CsfDocument.parse(bytes);
  assert.equal(doc.setString('Name:A', '甲'), 'unchanged');
  assert.equal(doc.setString('Name:A', '新甲'), 'update');
  assert.equal(doc.setString('Name:NEW', '新增中文'), 'add');
  const out = doc.toVerifiedBytes();
  const parsed = parseCsf(out);
  assert.equal(parsed.numLabels, 3);
  assert.equal(parsed.numStrings, 3);
  const back = CsfDocument.parse(out);
  assert.equal(back.get('Name:A'), '新甲');
  assert.equal(back.get('Name:NEW'), '新增中文');
  // WRTS 波名子块必须保留
  const waveRecord = back.records.find((record) => record.label === 'Name:W');
  assert.equal(waveRecord?.chunks[0].type, 'WRTS');
  assert.ok(waveRecord?.chunks[0].waveData?.equals(Buffer.from([0xaa, 0xbb])));
});

test('CSF：未修改文档写回与原文逐字节一致（规范样本）', () => {
  const bytes = buildCsfBytes([
    { label: 'Name:A', chunks: [{ type: ' RTS', text: '甲' }] },
    { label: 'WOL:Line', chunks: [{ type: 'WRTS', text: '文本', wave: Buffer.from([1, 2, 3, 4]) }] },
  ]);
  const out = CsfDocument.parse(bytes).toBytes();
  assert.deepEqual(Buffer.from(out), Buffer.from(bytes));
});

test('CSF：非法文件抛中文错误', () => {
  assert.throws(() => parseCsf(Buffer.alloc(30)), /CSF/);
  assert.throws(() => parseCsf(Buffer.from('NOTCSF' + 'x'.repeat(40), 'latin1')), /CSF/);
});

test('CSF：真实 ra2md.csf 只读解析（label/WRTS 与头部一致）', (t) => {
  if (!fs.existsSync(REAL_CSF)) {
    t.skip?.('ra2md.csf 不存在');
    return;
  }
  const bytes = fs.readFileSync(REAL_CSF);
  const parsed = parseCsf(bytes);
  // 真实文件可能被用户后续编辑（新增 label），以头部声明与结构校验为准
  assert.equal(parsed.numLabels, bytes.readUInt32LE(8));
  assert.equal(parsed.numStrings, bytes.readUInt32LE(12));
  assert.ok(parsed.numLabels > 4000, `label 数异常：${parsed.numLabels}`);
  const waves = parsed.records.reduce((sum, record) => sum + record.chunks.filter((c) => c.type === 'WRTS').length, 0);
  assert.ok(waves > 1000, `WRTS 数异常：${waves}`);
});
