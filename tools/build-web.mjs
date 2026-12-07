#!/usr/bin/env node
/**
 * 前端构建脚本（零第三方依赖）
 *
 * 作用：
 *   web/src/**\/*.ts   --(node:module stripTypeScriptTypes)-->  web/dist/js/**.js（保持目录结构）
 *   web/css/*.css                                          -->  web/dist/assets/*.css
 *   web/index.html                                         -->  web/dist/index.html
 *   web/public/**                                          -->  web/dist/**（可选，静态文件）
 *
 * 用法：
 *   node tools/build-web.mjs              构建（增量：内容未变则跳过）
 *   node tools/build-web.mjs --check      只校验产物是否与源码一致，不写盘（过期则退出码 1）
 *   node tools/build-web.mjs --force      强制重写全部产物
 *   node tools/build-web.mjs --verbose    打印每个产物文件
 *
 * 说明：
 *   - 前端相对导入必须写 .js 扩展名（浏览器加载的是生成后的 js）。
 *   - 只允许可擦除 TS 语法（type/interface/类型注解/import type），不得使用 enum/namespace 等。
 *   - 幂等：同样输入产生 byte-identical 产物；源未变时跳过写盘。
 *   - 该脚本同时被 src/server/buildWeb.ts 在服务启动时调用，必须保证退出码语义正确。
 */
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);

/** 程序根目录（tools/ 的上一级） */
export const projectRoot = path.resolve(HERE, '..');
export const WEB_DIR = path.join(projectRoot, 'web');
export const SRC_DIR = path.join(WEB_DIR, 'src');
export const CSS_DIR = path.join(WEB_DIR, 'css');
export const PUBLIC_DIR = path.join(WEB_DIR, 'public');
export const DIST_DIR = path.join(WEB_DIR, 'dist');
export const JS_DIR = path.join(DIST_DIR, 'js');
export const ASSETS_DIR = path.join(DIST_DIR, 'assets');
export const INDEX_HTML = path.join(WEB_DIR, 'index.html');

/**
 * 源码文件（相对 web/ 的 posix 路径）→ 产物路径（相对 web/dist 的 posix 路径）。
 * 无法映射时返回 null。
 * @param {string} rel
 * @returns {string|null}
 */
export function toDistRel(rel) {
  const norm = String(rel).split('\\').join('/');
  if (norm === 'index.html') return 'index.html';
  if (norm.startsWith('src/') && norm.endsWith('.ts') && !norm.endsWith('.d.ts')) {
    return 'js/' + norm.slice('src/'.length, -'.ts'.length) + '.js';
  }
  if (norm.startsWith('css/') && norm.endsWith('.css')) {
    return 'assets/' + norm.slice('css/'.length);
  }
  if (norm.startsWith('public/')) return norm.slice('public/'.length);
  return null;
}

/** 递归列举目录下所有文件（绝对路径），忽略隐藏文件与常见无关目录。 */
function walkFiles(dir, out = []) {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

/** 收集一份完整构建计划。 */
export function collectBuildPlan() {
  /** @type {{ source: string, rel: string, outRel: string, kind: 'ts'|'copy' }[]} */
  const plan = [];
  const seen = new Set();

  const push = (source, rel, kind) => {
    const outRel = toDistRel(rel);
    if (!outRel) return;
    if (seen.has(outRel)) {
      throw new Error(`产物路径冲突：${outRel}（来源 ${rel}）`);
    }
    seen.add(outRel);
    plan.push({ source, rel, outRel, kind });
  };

  if (existsSync(INDEX_HTML)) {
    push(INDEX_HTML, 'index.html', 'copy');
  }
  if (existsSync(SRC_DIR)) {
    for (const file of walkFiles(SRC_DIR)) {
      if (!/\.ts$/.test(file) || /\.d\.ts$/.test(file)) continue;
      push(file, 'src/' + path.relative(SRC_DIR, file).split(path.sep).join('/'), 'ts');
    }
  }
  if (existsSync(CSS_DIR)) {
    for (const file of walkFiles(CSS_DIR)) {
      if (!/\.css$/.test(file)) continue;
      push(file, 'css/' + path.relative(CSS_DIR, file).split(path.sep).join('/'), 'copy');
    }
  }
  if (existsSync(PUBLIC_DIR)) {
    for (const file of walkFiles(PUBLIC_DIR)) {
      push(file, 'public/' + path.relative(PUBLIC_DIR, file).split(path.sep).join('/'), 'copy');
    }
  }
  return plan;
}

/** 生成单个产物的字节内容（Buffer）。 */
export function renderEntry(entry) {
  const source = readFileSync(entry.source);
  if (entry.kind !== 'ts') return source;
  let text;
  try {
    text = source.toString('utf8');
  } catch (error) {
    throw new Error(`读取源码失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // 去掉 BOM
  let js;
  try {
    js = stripTypeScriptTypes(text, { mode: 'strip' });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${entry.rel} 类型擦除失败：${detail}`);
  }
  return Buffer.from(js, 'utf8');
}

/** 递归删除空目录（自底向上，仅处理 dist 内部）。 */
function pruneEmptyDirs(dir, keepRoot = true) {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      pruneEmptyDirs(path.join(dir, entry.name), false);
    }
  }
  if (keepRoot) return;
  try {
    if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

/** 清理不再对应任何源码的旧产物（只清理 dist/js 与 dist/assets）。 */
function pruneOrphans(plan) {
  const expected = new Set(plan.map((entry) => entry.outRel));
  let removed = 0;
  for (const root of [JS_DIR, ASSETS_DIR]) {
    if (!existsSync(root)) continue;
    for (const file of walkFiles(root)) {
      const rel = path.relative(DIST_DIR, file).split(path.sep).join('/');
      if (expected.has(rel)) continue;
      rmSync(file, { force: true });
      removed += 1;
    }
  }
  pruneEmptyDirs(JS_DIR);
  pruneEmptyDirs(ASSETS_DIR);
  return removed;
}

function relForLog(file) {
  const rel = path.relative(projectRoot, file).split(path.sep).join('/');
  return rel;
}

function fmtMs(ms) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

/** 构建入口；返回退出码。 */
export function build(options = {}) {
  const { check = false, force = false, verbose = false } = options;
  const started = performance.now();

  let plan;
  try {
    plan = collectBuildPlan();
  } catch (error) {
    console.error(`[build-web] 收集源码失败：${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  if (plan.length === 0) {
    console.error('[build-web] web/ 下没有找到可构建的源文件（src/*.ts、css/*.css、index.html）。');
    return 1;
  }

  const errors = [];
  const pending = [];
  const stale = [];

  for (const entry of plan) {
    let content;
    try {
      content = renderEntry(entry);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      continue;
    }
    const target = path.join(DIST_DIR, entry.outRel);
    let existing = null;
    try {
      existing = readFileSync(target);
    } catch {
      existing = null;
    }
    const same = existing !== null && existing.equals(content);
    pending.push({ entry, target, content, same });
    if (!same) stale.push(entry);
  }

  if (errors.length > 0) {
    console.error('[build-web] 构建失败：');
    for (const message of errors) console.error('  ✗ ' + message);
    return 1;
  }

  if (check) {
    if (stale.length === 0) {
      console.log(`[build-web] ✓ 产物已是最新（${plan.length} 个文件，耗时 ${fmtMs(performance.now() - started)}）`);
      return 0;
    }
    console.error(`[build-web] ✗ 有 ${stale.length} 个产物缺失或过期，请运行 node tools/build-web.mjs：`);
    for (const entry of stale.slice(0, 40)) console.error('  - ' + relForLog(path.join(DIST_DIR, entry.outRel)));
    if (stale.length > 40) console.error(`  … 其余 ${stale.length - 40} 个省略`);
    return 1;
  }

  let written = 0;
  let skipped = 0;
  for (const item of pending) {
    if (item.same && !force) {
      skipped += 1;
      if (verbose) console.log(`  = ${relForLog(item.target)}`);
      continue;
    }
    try {
      mkdirSync(path.dirname(item.target), { recursive: true });
      writeFileSync(item.target, item.content);
      written += 1;
      if (verbose) console.log(`  + ${relForLog(item.target)}`);
    } catch (error) {
      errors.push(`写入 ${relForLog(item.target)} 失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (errors.length > 0) {
    console.error('[build-web] 写入失败：');
    for (const message of errors) console.error('  ✗ ' + message);
    return 1;
  }

  const removed = pruneOrphans(plan);
  const elapsed = performance.now() - started;
  const totalBytes = pending.reduce((sum, item) => sum + item.content.length, 0);
  console.log(
    `[build-web] ✓ 源文件 ${plan.length} 个 → 写入 ${written}，跳过 ${skipped}` +
      (removed > 0 ? `，清理 ${removed}` : '') +
      `，产物 ${(totalBytes / 1024).toFixed(1)} KB，耗时 ${fmtMs(elapsed)}`
  );
  return 0;
}

// 仅当作为 CLI 直接运行时执行构建（测试可安全 import 本文件的纯函数）。
const isMain = (() => {
  try {
    return process.argv[1] ? path.resolve(process.argv[1]) === SELF : false;
  } catch {
    return false;
  }
})();

if (isMain) {
  const args = process.argv.slice(2);
  const code = build({
    check: args.includes('--check'),
    force: args.includes('--force'),
    verbose: args.includes('--verbose'),
  });
  process.exit(code);
}
