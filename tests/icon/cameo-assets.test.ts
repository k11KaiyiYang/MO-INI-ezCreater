/**
 * CameoAssetService 测试：字体 / 角标素材的导入、校验、优先级与 legacy 回退。
 *
 * 全部用临时 projectRoot / dataDir 搭环境，不读写真实游戏文件，也不依赖
 * web/public 下的素材是否实际存在。
 *
 * 运行：node --disable-warning=ExperimentalWarning --test tests/icon/cameo-assets.test.ts
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { after, test } from 'node:test';

import { CameoAssetService } from '../../src/icon/CameoAssetService.ts';
import { AppError } from '../../src/app/errors.ts';

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 临时目录清理失败不影响测试结论 */
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// ------------------------------------------------------------------
// 合成素材：BDF 文本 / 60×48 PNG
// ------------------------------------------------------------------

/** 生成含 glyphCount 个 STARTCHAR 的合法 BDF 文本 */
function makeBdf(glyphCount: number, boundingBox = '8 8 0 0'): string {
  const lines = [
    'STARTFONT 2.1',
    'COMMENT synthetic test font',
    `FONTBOUNDINGBOX ${boundingBox}`,
    'STARTPROPERTIES 0',
    'ENDPROPERTIES',
    `CHARS ${glyphCount}`,
  ];
  for (let i = 0; i < glyphCount; i += 1) {
    lines.push(
      `STARTCHAR C${i}`,
      `ENCODING ${i}`,
      'SWIDTH 500 0',
      'DWIDTH 8 0',
      'BBX 8 8 0 0',
      'BITMAP',
      i % 2 === 0 ? '18' : '3C',
      'ENDCHAR',
    );
  }
  lines.push('ENDFONT');
  return `${lines.join('\n')}\n`;
}

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const byte of bytes) {
    c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

/** 生成指定尺寸的合法 PNG（RGBA，无过滤行） */
function makePng(width = 60, height = 48): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 4);
    row[0] = 0; // filter type: None
    for (let x = 0; x < width; x += 1) {
      const offset = 1 + x * 4;
      row[offset] = (x * 4) & 0xff;
      row[offset + 1] = (y * 5) & 0xff;
      row[offset + 2] = 200;
      row[offset + 3] = 255;
    }
    rows.push(row);
  }
  const idat = zlib.deflateSync(Buffer.concat(rows));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function base64(bytes: Buffer | string): string {
  return (typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes).toString('base64');
}

function expectAppError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof AppError, `期望 AppError，实际：${String(err)}`);
    assert.equal(err.code, code, `期望错误码 ${code}，实际 ${err.code}（${err.message}）`);
    return;
  }
  assert.fail(`期望抛出 ${code}，但调用成功`);
}

// ------------------------------------------------------------------
// 环境
// ------------------------------------------------------------------

interface Fixture {
  projectRoot: string;
  dataDir: string;
  service: CameoAssetService;
}

/** 建临时 projectRoot/dataDir；withLegacy 时在 web/public 下写一套 legacy 副本 */
function createFixture(options: { withLegacy?: boolean } = {}): Fixture {
  const projectRoot = makeTempDir('mo-cameo-root-');
  const dataDir = makeTempDir('mo-cameo-data-');
  if (options.withLegacy) {
    const fontsDir = path.join(projectRoot, 'web', 'public', 'fonts');
    fs.mkdirSync(fontsDir, { recursive: true });
    fs.writeFileSync(path.join(fontsDir, 'zpix-8.bdf'), makeBdf(40, '7 9 0 -1'));
    fs.writeFileSync(path.join(fontsDir, 'zpix-9.bdf'), makeBdf(1000, '9 9 0 -1'));
    fs.writeFileSync(path.join(projectRoot, 'web', 'public', 'raiting-sign.png'), makePng());
  }
  const service = new CameoAssetService({
    dataDir,
    projectRoot,
    now: () => new Date('2026-01-02T03:04:05.000Z'),
  });
  return { projectRoot, dataDir, service };
}

function findAsset(fixture: Fixture, kind: string) {
  const info = fixture.service.status().assets.find((item) => item.kind === kind);
  assert.ok(info, `应存在素材 ${kind}`);
  return info;
}

// ------------------------------------------------------------------
// 用例
// ------------------------------------------------------------------

test('初始状态：三类素材都缺失，ready=false', () => {
  const fixture = createFixture();
  const status = fixture.service.status();
  assert.equal(status.ready, false);
  assert.deepEqual(status.missing, ['font-en', 'font-ch', 'badge']);
  assert.deepEqual(status.legacy, []);
  assert.deepEqual(status.assets, []);
});

test('导入三类素材：status / read / manifest / sha256 正确，且不泄露绝对路径', () => {
  const fixture = createFixture();
  const enBdf = Buffer.from(makeBdf(40, '7 9 0 -1'), 'utf8');
  const chBdf = Buffer.from(makeBdf(1000, '9 9 0 -1'), 'utf8');
  const png = makePng();

  fixture.service.import('font-en', 'tahoma-8.bdf', base64(enBdf));
  let status = fixture.service.status();
  assert.equal(status.ready, false);
  assert.deepEqual(status.missing, ['font-ch', 'badge']);
  assert.deepEqual(status.legacy, []);
  assert.equal(status.assets.length, 1);

  fixture.service.import('font-ch', 'zpix9-source.bdf', base64(chBdf));
  fixture.service.import('badge', 'raiting-sign.png', base64(png));

  status = fixture.service.status();
  assert.equal(status.ready, true);
  assert.deepEqual(status.missing, []);
  assert.deepEqual(status.legacy, []);
  assert.deepEqual(
    status.assets.map((item) => item.kind),
    ['font-en', 'font-ch', 'badge'],
  );

  const en = findAsset(fixture, 'font-en');
  assert.equal(en.source, 'imported');
  assert.equal(en.fileName, 'zpix-8.bdf');
  assert.equal(en.originalName, 'tahoma-8.bdf');
  assert.equal(en.bytes, enBdf.length);
  assert.equal(en.sha256, sha256Hex(enBdf));
  assert.equal(en.importedAt, '2026-01-02T03:04:05.000Z');
  assert.equal(en.width, 7);
  assert.equal(en.height, 9);

  const ch = findAsset(fixture, 'font-ch');
  assert.equal(ch.originalName, 'zpix9-source.bdf');
  assert.equal(ch.width, 9);
  assert.equal(ch.height, 9);

  const badge = findAsset(fixture, 'badge');
  assert.equal(badge.fileName, 'raiting-sign.png');
  assert.equal(badge.originalName, 'raiting-sign.png');
  assert.equal(badge.bytes, png.length);
  assert.equal(badge.sha256, sha256Hex(png));
  assert.equal(badge.width, 60);
  assert.equal(badge.height, 48);

  // read 返回原始内容与正确 Content-Type
  const readEn = fixture.service.read('font-en');
  assert.equal(readEn.contentType, 'text/plain; charset=utf-8');
  assert.equal(readEn.info.sha256, sha256Hex(enBdf));
  assert.ok(readEn.bytes.equals(enBdf));

  const readBadge = fixture.service.read('badge');
  assert.equal(readBadge.contentType, 'image/png');
  assert.ok(readBadge.bytes.equals(png));

  // 规范文件名落盘 + manifest 记录
  const importDir = path.join(fixture.dataDir, 'user-assets', 'cameo');
  assert.ok(fs.existsSync(path.join(importDir, 'zpix-8.bdf')));
  assert.ok(fs.existsSync(path.join(importDir, 'zpix-9.bdf')));
  assert.ok(fs.existsSync(path.join(importDir, 'raiting-sign.png')));
  const manifest = JSON.parse(fs.readFileSync(path.join(importDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, 1);
  assert.equal(manifest.assets['font-en'].originalName, 'tahoma-8.bdf');
  assert.equal(manifest.assets['font-en'].sha256, sha256Hex(enBdf));
  assert.equal(manifest.assets.badge.width, 60);

  // 对外响应不含服务器绝对路径
  const serialized = JSON.stringify(status) + JSON.stringify(readEn.info);
  assert.ok(!serialized.includes(fixture.dataDir), '响应不应包含 dataDir 绝对路径');
  assert.ok(!serialized.includes(fixture.projectRoot), '响应不应包含 projectRoot 绝对路径');
});

test('legacy 回退：导入目录为空时读取 web/public 副本', () => {
  const fixture = createFixture({ withLegacy: true });
  const status = fixture.service.status();

  assert.equal(status.ready, true);
  assert.deepEqual(status.missing, []);
  assert.deepEqual(status.legacy, ['font-en', 'font-ch', 'badge']);
  assert.equal(status.assets.length, 3);
  for (const info of status.assets) {
    assert.equal(info.source, 'legacy');
    assert.equal(info.originalName, info.fileName);
    assert.ok(info.importedAt.length > 0, 'legacy 素材应带文件修改时间');
    assert.ok(info.bytes > 0);
  }

  const read = fixture.service.read('font-ch');
  assert.equal(read.contentType, 'text/plain; charset=utf-8');
  assert.ok(read.bytes.length > 0);

  const serialized = JSON.stringify(status);
  assert.ok(!serialized.includes(fixture.projectRoot), '响应不应包含 projectRoot 绝对路径');
});

test('导入素材优先于 legacy 副本', () => {
  const fixture = createFixture({ withLegacy: true });
  fixture.service.import('font-en', 'custom-en.bdf', base64(makeBdf(33)));

  const status = fixture.service.status();
  assert.deepEqual(status.legacy, ['font-ch', 'badge']);
  const en = findAsset(fixture, 'font-en');
  assert.equal(en.source, 'imported');
  assert.equal(en.originalName, 'custom-en.bdf');
  assert.equal(en.width, 8);
  assert.equal(en.height, 8);
});

test('非法 kind：未知 kind 400；合法 kind 缺失 404', () => {
  const fixture = createFixture();
  expectAppError(() => fixture.service.read('unknown'), 'BAD_REQUEST');
  expectAppError(() => fixture.service.read('font-en'), 'NOT_FOUND');
  expectAppError(() => fixture.service.import('avatar', 'x.bdf', base64(makeBdf(40))), 'BAD_REQUEST');
});

test('导入参数校验：扩展名 / base64 / 空内容被拒绝，且失败不留文件', () => {
  const fixture = createFixture();
  const enBdf = base64(makeBdf(40));
  const png = base64(makePng());

  expectAppError(() => fixture.service.import('font-en', 'zpix-8.png', enBdf), 'BAD_REQUEST');
  expectAppError(() => fixture.service.import('badge', 'raiting-sign.bdf', png), 'BAD_REQUEST');
  expectAppError(() => fixture.service.import('font-en', 'zpix-8.bdf', ''), 'BAD_REQUEST');
  expectAppError(() => fixture.service.import('font-en', 'zpix-8.bdf', 'not base64!!'), 'BAD_REQUEST');
  expectAppError(() => fixture.service.import('font-en', 'zpix-8.bdf', 'AAAA'), 'BAD_REQUEST');

  assert.equal(fixture.service.status().assets.length, 0);
  assert.ok(!fs.existsSync(path.join(fixture.dataDir, 'user-assets', 'cameo', 'zpix-8.bdf')));

  // 目录穿越：只取 basename，落盘仍用规范文件名
  fixture.service.import('font-en', '../../evil.bdf', enBdf);
  const importDir = path.join(fixture.dataDir, 'user-assets', 'cameo');
  assert.ok(fs.existsSync(path.join(importDir, 'zpix-8.bdf')));
  assert.ok(!fs.existsSync(path.join(fixture.dataDir, 'evil.bdf')));
  assert.equal(findAsset(fixture, 'font-en').originalName, 'evil.bdf');
});

test('BDF 校验：非 UTF-8 / 缺 STARTFONT / 缺 FONTBOUNDINGBOX / 字形不足都被拒绝', () => {
  const fixture = createFixture();

  const invalidUtf8 = Buffer.concat([
    Buffer.from('STARTFONT 2.1\nFONTBOUNDINGBOX 8 8 0 0\n', 'latin1'),
    Buffer.from([0xff, 0xfe]),
  ]);
  expectAppError(() => fixture.service.import('font-en', 'x.bdf', base64(invalidUtf8)), 'BAD_REQUEST');

  expectAppError(
    () => fixture.service.import('font-en', 'x.bdf', base64('FONTBOUNDINGBOX 8 8 0 0\nSTARTCHAR A\nENDCHAR\n')),
    'BAD_REQUEST',
  );
  expectAppError(
    () => fixture.service.import('font-en', 'x.bdf', base64('STARTFONT 2.1\nSTARTCHAR A\nENDCHAR\n')),
    'BAD_REQUEST',
  );
  // 英文下限 32，中文下限 1000
  expectAppError(() => fixture.service.import('font-en', 'x.bdf', base64(makeBdf(31))), 'BAD_REQUEST');
  expectAppError(() => fixture.service.import('font-ch', 'x.bdf', base64(makeBdf(999))), 'BAD_REQUEST');

  // 边界值可通过
  fixture.service.import('font-en', 'x.bdf', base64(makeBdf(32, '7 9 0 -1')));
  fixture.service.import('font-ch', 'x.bdf', base64(makeBdf(1000, '9 9 0 -1')));
  assert.deepEqual(fixture.service.status().missing, ['badge']);
});

test('PNG 校验：签名 / 尺寸 / 截断都被拒绝', () => {
  const fixture = createFixture();

  const wrongSize = makePng(61, 48);
  expectAppError(() => fixture.service.import('badge', 'x.png', base64(wrongSize)), 'BAD_REQUEST');

  const badSignature = Buffer.from(makePng());
  badSignature[1] = 0x00;
  expectAppError(() => fixture.service.import('badge', 'x.png', base64(badSignature)), 'BAD_REQUEST');

  const truncated = makePng().subarray(0, 20);
  expectAppError(() => fixture.service.import('badge', 'x.png', base64(truncated)), 'BAD_REQUEST');

  fixture.service.import('badge', 'raiting-sign.png', base64(makePng()));
  const badge = findAsset(fixture, 'badge');
  assert.equal(badge.width, 60);
  assert.equal(badge.height, 48);
  assert.equal(badge.source, 'imported');
});

test('大小上限：字体 8 MiB、角标 1 MiB', () => {
  const fixture = createFixture();

  const bigFont = Buffer.alloc(8 * 1024 * 1024 + 1, 0x30);
  expectAppError(() => fixture.service.import('font-en', 'x.bdf', base64(bigFont)), 'BAD_REQUEST');

  const bigBadge = Buffer.alloc(1024 * 1024 + 1, 0x00);
  expectAppError(() => fixture.service.import('badge', 'x.png', base64(bigBadge)), 'BAD_REQUEST');

  assert.equal(fixture.service.status().assets.length, 0);
});

test('manifest 损坏时仍能读取已导入素材（回退文件名与 mtime）', () => {
  const fixture = createFixture();
  fixture.service.import('badge', 'raiting-sign.png', base64(makePng()));

  const importDir = path.join(fixture.dataDir, 'user-assets', 'cameo');
  fs.writeFileSync(path.join(importDir, 'manifest.json'), '{broken json');

  const status = fixture.service.status();
  assert.equal(status.ready, false);
  assert.deepEqual(status.missing, ['font-en', 'font-ch']);
  const badge = findAsset(fixture, 'badge');
  assert.equal(badge.source, 'imported');
  assert.equal(badge.originalName, 'raiting-sign.png');
  assert.ok(badge.importedAt.length > 0);
  assert.equal(badge.width, 60);
});
