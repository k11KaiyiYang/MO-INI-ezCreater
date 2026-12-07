/**
 * 点阵字体 / 精英角标资产与渲染逻辑测试（node:test，零依赖）
 *
 * 直接 import 构建产物 web/dist/js/views/cameo-font.js，读取 web/public/fonts/*.bdf 源文件，
 * 校验真实字体资源被正确解析、排版宽度与游戏原版一致（参照 ra2-cameo-gen 的渲染规则）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(HERE, '..', '..');
const PUBLIC_FONTS = path.join(projectRoot, 'web', 'public', 'fonts');
const badgePath = path.join(projectRoot, 'web', 'public', 'raiting-sign.png');
const modulePath = path.join(projectRoot, 'web', 'dist', 'js', 'views', 'cameo-font.js');

const cameoFont = await import(pathToFileURL(modulePath).href);
const enText = readFileSync(path.join(PUBLIC_FONTS, 'zpix-8.bdf'), 'utf8');
const chText = readFileSync(path.join(PUBLIC_FONTS, 'zpix-9.bdf'), 'utf8');

function buildFonts() {
  const en = cameoFont.parseBdf(enText);
  const ch = cameoFont.parseBdf(chText);
  return { en, ch };
}

const fonts = buildFonts();

test('英文 BDF（Bavaria 8px）解析出 96 个字形', () => {
  assert.equal(fonts.en.glyphs.size, 96);
  // FONTBOUNDINGBOX 7 9 0 -1：像素尺寸 8px，包围盒高 9（含下沿）
  assert.equal(fonts.en.meta.width, 7);
  assert.equal(fonts.en.meta.height, 9);
  assert.ok(fonts.en.glyphs.has('A'.codePointAt(0)), '英文点阵应包含 ASCII A');
});

test('中文 BDF（Zpix 9px）解析出 17267 个字形', () => {
  assert.equal(fonts.ch.glyphs.size, 17267);
  assert.equal(fonts.ch.meta.height, 9, '中文点阵高度应为 9px');
  assert.ok(fonts.ch.glyphs.has('圣'.codePointAt(0)), '中文点阵应包含「圣」');
});

test('drawGlyph 输出字形位图尺寸符合点阵字体', () => {
  const sheng = cameoFont.drawGlyph(fonts.ch, '圣'.codePointAt(0));
  assert.equal(sheng.width, 9);
  assert.equal(sheng.height, 9);
  assert.equal(sheng.bits.length, 9 * 9);
  const ascii = cameoFont.drawGlyph(fonts.en, 'A'.codePointAt(0));
  assert.equal(ascii.height, fonts.en.meta.height);
  assert.ok(ascii.width > 0);
  assert.ok(Array.from(ascii.bits).some((bit) => bit === 1), '字形位图不应为空');
});

test('measureLine 与游戏原版字间距规则一致', () => {
  assert.equal(cameoFont.measureLine(fonts, '圣骑士坦克'), 49);
  assert.equal(cameoFont.measureLine(fonts, '盟军大兵'), 39);
  // 2 字文本：中文间距 +4px
  const twoChar = cameoFont.measureLine(fonts, '坦克');
  const glyphWidth = cameoFont.drawGlyph(fonts.ch, '坦'.codePointAt(0)).width;
  assert.equal(twoChar, glyphWidth * 2 + 4);
});

test('measureCaption 支持多行（\\n）并返回各行宽度', () => {
  const result = cameoFont.measureCaption(fonts, '坦克\n大兵');
  assert.equal(result.lines.length, 2);
  assert.equal(result.lineHeight, 9);
  assert.equal(result.maxWidth, Math.max(result.lines[0], result.lines[1]));
  const empty = cameoFont.measureCaption(fonts, '');
  assert.equal(empty.lines.length, 1);
  assert.equal(empty.maxWidth, 0);
});

test('精英角标真实资源存在且为 PNG', () => {
  assert.ok(existsSync(badgePath), '缺少 web/public/raiting-sign.png');
  const buffer = readFileSync(badgePath);
  assert.ok(buffer.length > 100, '角标 PNG 体积异常');
  assert.deepEqual(Array.from(buffer.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10], '角标应为 PNG');
});

test('渲染常量与资源 URL 符合契约', () => {
  assert.equal(cameoFont.CAMEO_LINE_HEIGHT, 9);
  assert.equal(cameoFont.CAMEO_FONT_EN_URL, '/api/cameo-assets/font-en');
  assert.equal(cameoFont.CAMEO_FONT_CH_URL, '/api/cameo-assets/font-ch');
  assert.equal(cameoFont.CAMEO_BADGE_URL, '/api/cameo-assets/badge');
  assert.equal(typeof cameoFont.resetCameoAssets, 'function', '应导出 resetCameoAssets() 供导入后刷新缓存');
  assert.equal(cameoFont.CAMEO_COLOR_MAP.length, 8);
  assert.equal(cameoFont.CAMEO_COLOR_MAP[7], '#949494');
  // ASCII 走英文点阵，中文走中文点阵
  assert.equal(cameoFont.fontForCode(fonts, 'A'.codePointAt(0)), fonts.en);
  assert.equal(cameoFont.fontForCode(fonts, '圣'.codePointAt(0)), fonts.ch);
});
