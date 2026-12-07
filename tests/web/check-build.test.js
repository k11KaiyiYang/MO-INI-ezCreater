/**
 * 前端构建测试（node:test，零依赖）
 *
 * 覆盖：
 *  1. tools/build-web.mjs 的路径映射纯函数
 *  2. 构建可执行、幂等（第二次无写入）
 *  3. --check 校验模式在产物最新时退出码为 0
 *  4. web/dist/js 下每个产物都能通过 `node --check`（语法正确）
 *  5. 入口 main.js 与关键视图文件存在
 *  6. index.html 引用 assets/app.css 与 js/main.js，且产物存在
 *  7. 生成后的 ES Module 相对导入全部能解析到真实文件（防漏复制/漏改名）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { toDistRel, projectRoot } from '../../tools/build-web.mjs';

const BUILD_SCRIPT = path.join(projectRoot, 'tools', 'build-web.mjs');
const DIST_DIR = path.join(projectRoot, 'web', 'dist');
const JS_DIR = path.join(DIST_DIR, 'js');

function runNode(args) {
  return spawnSync(process.execPath, args, { cwd: projectRoot, encoding: 'utf8' });
}

function walkFiles(dir, out = []) {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function relFromDist(file) {
  return path.relative(DIST_DIR, file).split(path.sep).join('/');
}

test('构建脚本路径映射规则', () => {
  assert.equal(toDistRel('index.html'), 'index.html');
  assert.equal(toDistRel('src/main.ts'), 'js/main.js');
  assert.equal(toDistRel('src/views/editor.ts'), 'js/views/editor.js');
  assert.equal(toDistRel('src/types.ts'), 'js/types.js');
  assert.equal(toDistRel('css/app.css'), 'assets/app.css');
  assert.equal(toDistRel('public/favicon.svg'), 'favicon.svg');
  assert.equal(toDistRel('src/types.d.ts'), null);
  assert.equal(toDistRel('src/main.js'), null);
  assert.equal(toDistRel('docs/readme.md'), null);
  // Windows 分隔符也应可映射
  assert.equal(toDistRel('src\\views\\editor.ts'), 'js/views/editor.js');
});

test('前端构建成功且幂等', () => {
  const first = runNode([BUILD_SCRIPT]);
  assert.equal(first.error, undefined, `启动构建失败：${first.error && first.error.message}`);
  assert.equal(first.status, 0, `构建失败：\nstdout: ${first.stdout}\nstderr: ${first.stderr}`);
  assert.match(first.stdout, /\[build-web\].*(写入|跳过)/, '构建应打印文件数与耗时统计');

  const second = runNode([BUILD_SCRIPT]);
  assert.equal(second.status, 0, `第二次构建失败：${second.stderr}`);
  assert.match(second.stdout, /写入 0，跳过 \d+/, '源文件未变时第二次构建不应写盘');
});

test('--check 校验模式在产物最新时返回 0', () => {
  const result = runNode([BUILD_SCRIPT, '--check']);
  assert.equal(result.status, 0, `校验失败：\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stdout, /产物已是最新/);
});

test('入口与关键视图产物存在', () => {
  const required = [
    'index.html',
    'assets/app.css',
    'js/main.js',
    'js/api.js',
    'js/store.js',
    'js/types.js',
    'js/components.js',
    'js/dom.js',
    'js/view.js',
    'js/views/editor.js',
    'js/views/clone.js',
    'js/views/created.js',
    'js/views/dictionary.js',
    'js/views/review.js',
    'js/views/stats.js',
    'js/views/backup.js',
    'js/views/settings.js',
    'js/views/icons.js',
    'js/views/icon-image.js',
  ];
  for (const rel of required) {
    const full = path.join(DIST_DIR, rel);
    assert.ok(existsSync(full), `缺少产物：web/dist/${rel}`);
    assert.ok(statSync(full).size > 0, `产物为空：web/dist/${rel}`);
  }
});

test('index.html 使用 UTF-8 且引用正确的静态资源', () => {
  const html = readFileSync(path.join(DIST_DIR, 'index.html'), 'utf8');
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /<html lang="zh-CN"/);
  assert.match(html, /<meta charset="utf-8"/i);
  assert.match(html, /href="assets\/app\.css"/);
  assert.match(html, /src="js\/main\.js"/);
  assert.match(html, /type="module"/);
  // 中文界面文案存在
  assert.match(html, /INI 快速编辑器/);
  // 不应引用任何远程资源（零联网要求）：属性值不得以 http(s):// 开头
  assert.doesNotMatch(html, /(?:src|href)\s*=\s*["']https?:\/\//i, 'index.html 不应引用远程资源');
});

for (const file of walkFiles(JS_DIR).filter((item) => item.endsWith('.js'))) {
  const rel = relFromDist(file);
  test(`产物语法正确：${rel}`, () => {
    const result = runNode(['--check', file]);
    assert.equal(result.status, 0, `node --check 失败：${rel}\n${result.stderr}`);
  });
}

test('生成后的相对导入全部可解析', () => {
  const files = walkFiles(JS_DIR).filter((item) => item.endsWith('.js'));
  assert.ok(files.length > 0, '没有找到任何产物 js 文件');
  const importPattern = /(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g;
  const problems = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    let match;
    while ((match = importPattern.exec(source)) !== null) {
      const spec = match[1];
      if (!spec.startsWith('.')) {
        problems.push(`${relFromDist(file)} 引用了非相对模块：${spec}`);
        continue;
      }
      const target = path.resolve(path.dirname(file), spec);
      if (!existsSync(target)) {
        problems.push(`${relFromDist(file)} → 找不到 ${spec}`);
      }
    }
  }
  assert.deepEqual(problems, [], `模块导入解析失败：\n${problems.join('\n')}`);
});

test('生成后的 ES Module 可在运行时链接（导出名匹配）', async () => {
  // main.js 会在导入时启动应用（依赖真实 DOM），其余模块必须可被 ESM 正常链接，
  // 捕获 node --check 发现不了的「导入了不存在的命名导出」问题。
  const files = walkFiles(JS_DIR)
    .filter((item) => item.endsWith('.js') && !item.endsWith(`${path.sep}main.js`))
    .sort();
  assert.ok(files.length >= 14, `产物数量异常：${files.length}`);
  for (const file of files) {
    await import(pathToFileURL(file).href);
  }
});

test('公开点阵字体与精英角标资源被构建复制，且与 web/public 源字节一致', () => {
  const items = ['fonts/zpix-8.bdf', 'fonts/zpix-9.bdf', 'raiting-sign.png'];
  for (const rel of items) {
    const distPath = path.join(DIST_DIR, rel);
    const srcPath = path.join(projectRoot, 'web', 'public', rel);
    assert.ok(existsSync(srcPath), `缺少源资源：web/public/${rel}`);
    assert.ok(existsSync(distPath), `缺少构建产物：web/dist/${rel}`);
    const source = readFileSync(srcPath);
    const dist = readFileSync(distPath);
    assert.equal(dist.length, source.length, `产物大小与源不一致：web/dist/${rel}`);
    assert.ok(dist.equals(source), `产物字节与源不一致：web/dist/${rel}`);
  }
});

test('点阵字体渲染模块产物存在（js/views/cameo-font.js）', () => {
  const modulePath = path.join(JS_DIR, 'views', 'cameo-font.js');
  assert.ok(existsSync(modulePath), '缺少产物：web/dist/js/views/cameo-font.js');
  assert.ok(statSync(modulePath).size > 500, 'cameo-font.js 体积异常');
});

test('BDF 解析与排版常量符合游戏原版约定', async () => {
  const cameoFont = await import(pathToFileURL(path.join(JS_DIR, 'views', 'cameo-font.js')).href);
  assert.equal(cameoFont.CAMEO_LINE_HEIGHT, 9);
  assert.deepEqual(
    Array.from(cameoFont.CAMEO_COLOR_MAP).slice(0, 5).every((color) => color === '#ffffff'),
    true,
    '前 5 行文字应为白色'
  );
  assert.equal(cameoFont.CAMEO_FONT_EN_URL, '/api/cameo-assets/font-en');
  assert.equal(cameoFont.CAMEO_FONT_CH_URL, '/api/cameo-assets/font-ch');
  assert.equal(cameoFont.CAMEO_BADGE_URL, '/api/cameo-assets/badge');
  assert.equal(typeof cameoFont.resetCameoAssets, 'function', '应导出 resetCameoAssets()');
});

test('页面版本标注为 v1.10，导航含「自建内容」', () => {
  const html = readFileSync(path.join(DIST_DIR, 'index.html'), 'utf8');
  assert.match(html, /v1\.10/, 'index.html 应标注 v1.10');
  assert.ok(!/编辑器 v2/.test(html), 'index.html 不应残留旧版本 v2');
  const mainJs = readFileSync(path.join(JS_DIR, 'main.js'), 'utf8');
  assert.match(mainJs, /v1\.10/, 'main.js 应标注 v1.10');
  assert.ok(!/编辑器 v2/.test(mainJs), 'main.js 不应残留旧版本 v2');
  assert.match(mainJs, /自建内容/, '导航应含「自建内容」');
  assert.ok(!/我创建的段/.test(mainJs), '导航不应残留「我创建的段」');
});

test('TS 源文件只使用可擦除语法（无 enum/namespace/参数属性）', () => {
  const srcDir = path.join(projectRoot, 'web', 'src');
  const files = walkFiles(srcDir).filter((item) => item.endsWith('.ts'));
  assert.ok(files.length > 0, 'web/src 下没有 TS 源文件');
  const forbidden = [
    { pattern: /^\s*(?:export\s+)?enum\s+/m, name: 'enum' },
    { pattern: /^\s*(?:export\s+)?(?:declare\s+)?namespace\s+/m, name: 'namespace' },
    { pattern: /^\s*@[A-Za-z]/m, name: '装饰器' },
    { pattern: /(?:class\s+\w+[^{]*\([^)]*\b(?:public|private|protected|readonly)\s+\w+\s*[):,])/m, name: '构造函数参数属性' },
  ];
  const problems = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const rule of forbidden) {
      if (rule.pattern.test(source)) problems.push(`${path.relative(projectRoot, file)} 使用了不可擦除语法：${rule.name}`);
    }
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});
