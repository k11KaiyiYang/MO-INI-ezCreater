#!/usr/bin/env node
/**
 * 可选 UI 冒烟测试（不进入 node --test 自动发现，需手动运行）：
 *
 *   node tests/web/smoke-ui.mjs
 *
 * 原理：
 *   1. 启动 tests/web/serve-dist.mjs 的「静态 + mock API」服务（不写任何真实文件）
 *   2. 用本机 Edge/Chrome 的 headless + DevTools 协议驱动真实浏览器交互
 *   3. 断言外壳、搜索、多标签、字段编辑、变更预览、保存流程、星标、类型筛选、新增字段、
 *      克隆预览、导入检视、以及其余 7 个页面能正常渲染且无控制台脚本错误
 *
 * 依赖：仅零依赖 Node（含全局 WebSocket）+ 本机 Edge 或 Chrome。
 * 找不到浏览器时打印提示并以 0 退出（跳过），因此可安全放进任意 CI。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const MOCK_SCRIPT = path.join(HERE, 'serve-dist.mjs');
const SHOT_DIR = process.env.MO_SMOKE_SHOTS ? path.resolve(process.env.MO_SMOKE_SHOTS) : '';

const BROWSER_CANDIDATES = [
  process.env.MO_EDGE,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);
const BROWSER = BROWSER_CANDIDATES.find((candidate) => existsSync(candidate));

if (!BROWSER) {
  console.log('[smoke-ui] 未找到 Edge/Chrome，跳过 UI 冒烟。可用 MO_EDGE 环境变量指定浏览器路径。');
  process.exit(0);
}

const failures = [];
function check(name, condition, detail) {
  if (condition) console.log(`  ✓ ${name}`);
  else {
    failures.push(`${name}${detail ? ` → ${detail}` : ''}`);
    console.log(`  ✗ ${name}${detail ? ` → ${detail}` : ''}`);
  }
}

const tempDir = mkdtempSync(path.join(os.tmpdir(), 'mo-ini-smoke-'));
if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });

let mockProcess;
let browserProcess;
let ws;
let nextId = 1;
const pendingCalls = new Map();
const consoleErrors = [];

function send(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pendingCalls.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression, awaitPromise = true) {
  const result = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
  if (result.exceptionDetails) {
    throw new Error(`页面脚本异常：${result.exceptionDetails.text} ${result.exceptionDetails.exception?.description || ''}`);
  }
  return result.result?.value;
}

async function waitFor(expression, timeout = 8000, interval = 120) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      if (await evaluate(`!!(${expression})`)) return true;
    } catch {
      /* 页面可能仍在导航 */
    }
    await delay(interval);
  }
  return false;
}

async function screenshot(name) {
  if (!SHOT_DIR) return;
  try {
    const result = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path.join(SHOT_DIR, `${name}.png`), Buffer.from(result.data, 'base64'));
  } catch {
    /* 截图失败不影响断言 */
  }
}

/** 页面内 input/textarea 赋值并派发 input 事件（模拟用户输入） */
async function setInputValue(selector, value) {
  return evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return false;
    const proto = node.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(node, ${JSON.stringify(value)});
    node.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
}

/** 读取 mock 记录的最近一次 icons preview/save 请求摘要（含 altImage） */
async function getMockIconState() {
  return evaluate(`(async () => {
    const response = await fetch('/api/_mock/icons-state', { cache: 'no-store' });
    const json = await response.json();
    return json.data;
  })()`);
}

/** 读取 mock 记录的字体与角标素材导入请求 */
async function getMockCameoState() {
  return evaluate(`(async () => {
    const response = await fetch('/api/_mock/cameo-assets-state', { cache: 'no-store' });
    const json = await response.json();
    return json.data;
  })()`);
}

/**
 * 用 CDP 给隐藏的 file input 设置文件（浏览器安全限制下无法用脚本构造 FileList）。
 * selector 为空或取不到节点时抛错，便于在失败列表里看到原因。
 */
async function setFileInputFiles(selector, files) {
  const found = await send('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(selector)})` });
  const objectId = found.result?.objectId;
  if (!objectId) throw new Error(`找不到 file input：${selector}`);
  await send('DOM.setFileInputFiles', { files, objectId });
  // 个别浏览器版本在 setFileInputFiles 后不派发 change，这里兜底补一次
  await evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    if (input && input.files && input.files.length) input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
}

/** 把 web/public 下的开发副本当作“用户从上游下载的文件”导入（路径按平台拼接） */
const PUBLIC_FONT_CH = path.join(ROOT, 'web', 'public', 'fonts', 'zpix-9.bdf');
const PUBLIC_FONT_EN = path.join(ROOT, 'web', 'public', 'fonts', 'zpix-8.bdf');
const PUBLIC_BADGE = path.join(ROOT, 'web', 'public', 'raiting-sign.png');

/** 读取 mock 记录的自建内容删除请求与当前自建图标/段 */
async function getMockCreatedState() {
  return evaluate(`(async () => {
    const response = await fetch('/api/_mock/created-state', { cache: 'no-store' });
    const json = await response.json();
    return json.data;
  })()`);
}

/** 模拟全局 Alt+N 快捷键 */
async function pressAlt(key) {
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, altKey: true, bubbles: true }))`);
  await delay(750);
}

/** 按 field-label 文案取表单输入值 */
async function fieldValue(label) {
  return evaluate(`(() => {
    const field = [...document.querySelectorAll('.icon-editor-form .field')].find((el) => el.querySelector('.field-label')?.textContent === ${JSON.stringify(label)});
    return field ? field.querySelector('input, textarea')?.value || '' : '';
  })()`);
}

/** 按 field-label 文案给表单输入赋值 */
async function setFieldValue(label, value) {
  return evaluate(`(() => {
    const field = [...document.querySelectorAll('.icon-editor-form .field')].find((el) => el.querySelector('.field-label')?.textContent === ${JSON.stringify(label)});
    const node = field ? field.querySelector('input, textarea') : null;
    if (!node) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(node, ${JSON.stringify(value)});
    node.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
}

async function fetchOk(url, timeoutMs = 1200) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const response = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    return response.ok;
  } catch {
    return false;
  }
}

async function startMockServer() {
  for (const port of [18791, 18792, 18793, 18794, 18795]) {
    const child = spawn(process.execPath, [MOCK_SCRIPT, '--port', String(port)], { cwd: ROOT, stdio: 'ignore' });
    child.unref?.();
    for (let i = 0; i < 40; i += 1) {
      if (await fetchOk(`http://127.0.0.1:${port}/`)) return { child, port };
      await delay(120);
    }
    child.kill();
  }
  throw new Error('mock 服务启动失败（端口被占用？）');
}

async function connectBrowser(port) {
  for (let i = 0; i < 100; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await response.json();
      if (targets && targets.length) return targets.find((item) => item.type === 'page') || targets[0];
    } catch {
      /* 浏览器还没起来 */
    }
    await delay(250);
  }
  throw new Error('无法连接浏览器 DevTools');
}

async function main() {
  // 先确保 web/dist 是最新构建
  const build = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'build-web.mjs')], { cwd: ROOT, encoding: 'utf8' });
  if (build.status !== 0) throw new Error(`前端构建失败：${build.stderr || build.stdout}`);
  console.log('[smoke-ui] ' + String(build.stdout || '').trim().split('\n').pop());

  const { child: mock, port: mockPort } = await startMockServer();
  mockProcess = mock;
  console.log(`[smoke-ui] mock 服务：http://127.0.0.1:${mockPort}/（不写真实文件）`);

  const debugPort = 9400 + Math.floor(Math.random() * 300);
  browserProcess = spawn(
    BROWSER,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--hide-scrollbars',
      '--mute-audio',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${path.join(tempDir, 'profile')}`,
      '--window-size=1600,1000',
      `http://127.0.0.1:${mockPort}/`,
    ],
    { stdio: 'ignore' }
  );

  const page = await connectBrowser(debugPort);
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pendingCalls.has(message.id)) {
      const { resolve, reject } = pendingCalls.get(message.id);
      pendingCalls.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result || {});
      return;
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      consoleErrors.push(message.params.args.map((arg) => arg.value ?? arg.description ?? '').join(' '));
    }
    if (message.method === 'Runtime.exceptionThrown') {
      consoleErrors.push('EXCEPTION: ' + (message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text));
    }
    if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
      consoleErrors.push('LOG: ' + message.params.entry.text);
    }
  });
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  await send('DOM.enable');

  console.log('\n[1] 应用外壳与启动');
  check('顶栏渲染', await waitFor(`document.querySelector('.topbar') !== null`));
  check('导航 8 项', (await evaluate(`document.querySelectorAll('.nav-btn').length`)) === 8);
  const navLabels = await evaluate(`[...document.querySelectorAll('.nav-btn')].map((el) => el.textContent.trim())`);
  const expectedNav = ['编辑器', '图标工坊', '自建内容', '字段词典', '审核队列', '统计', '备份与导入', '设置'];
  check('导航顺序 v1.10（编辑器→图标工坊→自建内容→…）', JSON.stringify(navLabels) === JSON.stringify(expectedNav), JSON.stringify(navLabels));
  check('品牌版本标注 v1.10', (await evaluate(`document.querySelector('.brand-sub')?.textContent || ''`)).includes('v1.10'));
  check('页面标题 v1.10', (await evaluate(`document.title`)).includes('v1.10'));
  check('状态栏版本 1.10.0', (await evaluate(`document.querySelector('.statusbar-right')?.textContent || ''`)).includes('1.10.0'));
  // Alt+1..8 新顺序：2=图标工坊、3=自建内容、1=编辑器
  await pressAlt('2');
  check('Alt+2 → 图标工坊', await waitFor(`document.querySelector('.icons-view') !== null`));
  await pressAlt('3');
  check('Alt+3 → 自建内容', await waitFor(`document.querySelector('.created-view') !== null`));
  await pressAlt('1');
  check('Alt+1 → 编辑器', await waitFor(`document.querySelector('.editor-view') !== null`));
  check('状态栏渲染', await waitFor(`document.querySelector('.statusbar') !== null`));
  check('无启动错误横幅', (await evaluate(`document.querySelector('.banner-danger') === null`)) === true);
  check('状态栏显示知识库统计', (await evaluate(`document.querySelector('.statusbar-right')?.textContent || ''`)).includes('2,274'));
  await screenshot('01-editor');

  console.log('\n[2] 编辑器：多标签 / 搜索 / 字段表');
  check('恢复 2 个标签', await waitFor(`document.querySelectorAll('.tab').length === 2`));
  check('搜索结果 >= 10 条', await waitFor(`document.querySelectorAll('.result-item').length >= 10`));
  check('活动标签 PANTHER', (await evaluate(`document.querySelector('.tab.active .tab-title')?.textContent || ''`)).includes('PANTHER'));
  check('字段表渲染', await waitFor(`document.querySelectorAll('.field-table tbody tr').length >= 10`));
  check('必填警告可见', (await evaluate(`document.querySelector('.issue-danger')?.textContent || ''`)).includes('缺少必填字段'));
  check('重复键警告可见', (await evaluate(`document.querySelector('.issue-warn')?.textContent || ''`)).includes('重复键'));

  await evaluate(`(() => { const items = [...document.querySelectorAll('.result-item')]; const target = items.find(el => el.textContent.includes('E1')); if (target) target.click(); })()`);
  check('点击结果打开新标签（3 个）', await waitFor(`document.querySelectorAll('.tab').length === 3`));
  await evaluate(`(() => { const items = [...document.querySelectorAll('.result-item')]; const target = items.find(el => el.textContent.includes('E1')); if (target) target.click(); })()`);
  await delay(400);
  check('重复打开不新增标签', (await evaluate(`document.querySelectorAll('.tab').length`)) === 3);
  await evaluate(`(() => { const tab = [...document.querySelectorAll('.tab')].find(el => el.textContent.includes('PANTHER')); if (tab) tab.click(); })()`);
  await waitFor(`document.querySelector('.section-name')?.textContent === 'PANTHER'`);

  console.log('\n[3] 字段编辑 → 待保存 → 变更预览 → 撤销');
  await evaluate(`(() => {
    const input = document.querySelector('tr[data-key="Speed"] .value-input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '8');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  check('顶栏待保存计数 1', await waitFor(`document.querySelector('.pending-count')?.textContent === '1'`));
  check('标签出现脏标记', await waitFor(`document.querySelectorAll('.tab-dirty').length >= 1`));
  check('表格元信息更新', (await evaluate(`document.querySelector('.field-table-meta')?.textContent || ''`)).includes('待保存 1 项'));
  await evaluate(`(() => { const btn = [...document.querySelectorAll('.field-toolbar-right .btn')].find(el => el.textContent.includes('变更预览')); if (btn) btn.click(); })()`);
  check('变更预览面板出现', await waitFor(`document.querySelector('.preview-panel') !== null`));
  check('预览含修改行', (await evaluate(`document.querySelector('.preview-panel')?.textContent || ''`)).includes('修改'));
  await evaluate(`(() => {
    const input = document.querySelector('tr[data-key="Speed"] .value-input');
    input.focus();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  })()`);
  check('Esc 撤销后待保存为 0', await waitFor(`document.querySelector('.pending-count')?.textContent === '0'`));

  console.log('\n[4] 保存流程（预览 → 保存 → 清理）');
  await evaluate(`(() => {
    const input = document.querySelector('tr[data-key="Cost"] .value-input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '1500');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor(`document.querySelector('.pending-count')?.textContent === '1'`);
  await evaluate(`document.querySelector('.topbar-save')?.click()`);
  check('保存预览弹窗出现', await waitFor(`document.querySelector('.modal-overlay') !== null`));
  check('弹窗标题正确', (await evaluate(`document.querySelector('.modal-title')?.textContent || ''`)).includes('保存全部修改'));
  check('预览表格渲染', await waitFor(`document.querySelectorAll('.modal .preview-table tbody tr').length >= 1`));
  await screenshot('02-save-preview');
  await evaluate(`(() => { const btn = [...document.querySelectorAll('.modal-footer .btn')].find(el => el.textContent.includes('保存并备份')); if (btn) btn.click(); })()`);
  check('保存成功 Toast', await waitFor(`[...document.querySelectorAll('.toast')].some(el => el.textContent.includes('已保存'))`, 10000));
  check('保存后待保存清零', await waitFor(`document.querySelector('.pending-count')?.textContent === '0'`));

  console.log('\n[5] 星标 / 类型筛选 / 新增字段 / 撤销全部');
  await evaluate(`(() => { const target = [...document.querySelectorAll('.result-item')].find(el => el.textContent.includes('GAPOWR')); target?.querySelector('.result-star')?.click(); })()`);
  check('星标状态更新', await waitFor(`[...document.querySelectorAll('.result-item.starred')].some(el => el.textContent.includes('GAPOWR'))`));
  await evaluate(`document.querySelector('.type-filter-btn')?.click()`);
  check('类型多选浮层出现', await waitFor(`document.querySelector('.type-popover') !== null`));
  await evaluate(`document.querySelector('.type-popover .type-option input')?.click()`);
  check('类型筛选生效', await waitFor(`document.querySelectorAll('.result-item').length < 10`));
  await evaluate(`document.querySelector('.type-filter-btn')?.click()`);
  await evaluate(`(() => { const btn = [...document.querySelectorAll('.field-toolbar-right .btn')].find(el => el.textContent.includes('新增字段')); if (btn) btn.click(); })()`);
  check('新增字段弹窗出现', await waitFor(`document.querySelector('.modal .add-field-content') !== null`));
  check('候选字段列表非空', (await evaluate(`document.querySelectorAll('.modal .add-field-item').length`)) > 0);
  await evaluate(`document.querySelector('.modal .add-field-item.available')?.click()`);
  check('新增字段行出现', await waitFor(`document.querySelector('tr.row-added') !== null`));
  await evaluate(`(() => { const btn = [...document.querySelectorAll('.field-toolbar-right .btn')].find(el => el.textContent.includes('撤销本标签修改')); if (btn) btn.click(); })()`);
  check('撤销确认弹窗', await waitFor(`document.querySelector('.modal-overlay') !== null`));
  await evaluate(`(() => { const btn = [...document.querySelectorAll('.modal-footer .btn')].find(el => el.textContent.includes('撤销修改')); if (btn) btn.click(); })()`);
  check('撤销后待保存清零', await waitFor(`document.querySelector('.pending-count')?.textContent === '0'`));

  console.log('\n[6] 克隆预览（不执行写操作）');
  await evaluate(`location.hash = '#/clone/rulesmo/PANTHER'`);
  check('克隆页加载', await waitFor(`document.querySelector('.clone-form') !== null`));
  check('克隆选项渲染', (await evaluate(`document.querySelectorAll('.clone-options .checkbox').length`)) === 4, String(await evaluate(`document.querySelectorAll('.clone-options .checkbox').length`)));
  await evaluate(`(() => { const btn = [...document.querySelectorAll('.clone-actions .btn')].find(el => el.textContent.includes('预览克隆结果')); if (btn) btn.click(); })()`);
  check('克隆预览面板出现', await waitFor(`document.querySelector('[data-role="clone-preview"] .registration-preview') !== null`, 10000));
  check('预览含注册行', (await evaluate(`document.querySelector('.registration-preview')?.textContent || ''`)).includes('VehicleTypes'));
  check('预览含新段文本', (await evaluate(`document.querySelectorAll('.clone-new-section').length`)) >= 1);
  await screenshot('03-clone-preview');
  // v1.10：执行克隆后应显示自动记录的挂载关系（mock 不写真实文件）
  await evaluate(`(() => { const btn = [...document.querySelectorAll('.clone-actions .btn')].find(el => el.textContent.includes('执行克隆')); if (btn) btn.click(); })()`);
  check('执行克隆确认弹窗', await waitFor(`document.querySelector('.modal-overlay') !== null`));
  check('确认弹窗标题正确', (await evaluate(`document.querySelector('.modal-title')?.textContent || ''`)).includes('确认执行克隆'));
  await evaluate(`(() => { const btn = [...document.querySelectorAll('.modal-footer .btn')].find(el => el.textContent.includes('确认克隆')); if (btn) btn.click(); })()`);
  check('克隆完成弹窗出现', await waitFor(`(document.querySelector('.modal-title')?.textContent || '').includes('克隆完成')`, 15000));
  check('克隆完成显示自动挂载关系', (await evaluate(`document.querySelector('.modal-body')?.textContent || ''`)).includes('已自动记录 2 条挂载关系'));
  check('克隆完成列出 child→parent', (await evaluate(`document.querySelectorAll('[data-role="clone-links-result"] li').length`)) === 2);
  check('克隆完成含去自建内容按钮', (await evaluate(`[...document.querySelectorAll('.modal-footer .btn')].some(el => el.textContent.includes('去自建内容查看'))`)) === true);
  await screenshot('03b-clone-links');
  await evaluate(`(() => { const btn = [...document.querySelectorAll('.modal-footer .btn')].find(el => el.textContent.trim() === '关闭'); if (btn) btn.click(); })()`);
  await delay(300);

  console.log('\n[7] 备份 / 导入检视');
  await evaluate(`location.hash = '#/backup'`);
  check('备份页加载', await waitFor(`document.querySelector('.backup-body tbody tr') !== null`));
  check('真实备份条数渲染', (await evaluate(`document.querySelectorAll('.backup-body tbody tr').length`)) >= 2);
  await evaluate(`(() => { const btn = [...document.querySelectorAll('.backup-toolbar .btn')].find(el => el.textContent.includes('手动备份')); if (btn) btn.click(); })()`);
  check('手动备份备注弹窗', await waitFor(`document.querySelector('.modal-overlay') !== null`));
  await evaluate(`(() => { const btn = [...document.querySelectorAll('.modal-footer .btn')].find(el => el.textContent.trim() === '取消'); if (btn) btn.click(); })()`);
  await evaluate(`(() => {
    const input = document.querySelector('.import-path-input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'D:/<游戏根目录>/iniviewer/工具备份/20261125-220501-123_保存修改_rulesmo.ini');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const btn = [...document.querySelectorAll('.import-actions .btn')].find(el => el.textContent.includes('检视文件'));
    if (btn) btn.click();
  })()`);
  check('导入检视结果出现', await waitFor(`document.querySelector('.inspect-box') !== null`));
  check('检视结果含 SHA-256', (await evaluate(`document.querySelector('.inspect-box')?.textContent || ''`)).includes('SHA-256'));
  await screenshot('04-backup-import');

  console.log('\n[8] 其余页面渲染');
  const navTo = async (label) => {
    await evaluate(`(() => { const btn = [...document.querySelectorAll('.nav-btn')].find(el => el.textContent.includes(${JSON.stringify(label)})); if (btn) btn.click(); })()`);
    await delay(800);
  };
  await navTo('统计');
  check('统计卡片渲染', await waitFor(`document.querySelectorAll('.stats-cards .stat-card').length >= 6`));
  check('统计分布条形图', (await evaluate(`document.querySelectorAll('.bars .bar-row').length`)) > 10);
  await screenshot('05-stats');
  await navTo('字段词典');
  check('词典列表渲染', await waitFor(`document.querySelectorAll('.dictionary-list tbody tr').length >= 8`));
  await evaluate(`document.querySelector('.dictionary-list tbody tr')?.click()`);
  check('词典详情渲染', await waitFor(`document.querySelector('.detail-card') !== null`));
  check('词典详情含编辑表单', (await evaluate(`document.querySelectorAll('.detail-card textarea').length`)) >= 1);
  await screenshot('06-dictionary');
  await navTo('审核队列');
  check('审核队列渲染', await waitFor(`document.querySelectorAll('.review-card').length >= 3`));
  check('审核统计 8 项', (await evaluate(`document.querySelectorAll('.review-stats .stat-card').length`)) === 8);
  await screenshot('07-review');
  await navTo('自建内容');
  check('自建内容页标题', (await evaluate(`document.querySelector('.created-view .page-title')?.textContent || ''`)) === '自建内容');
  check('自建段渲染', await waitFor(`document.querySelectorAll('.created-item').length >= 2`));
  check('自建内容统计含自建图标', (await evaluate(`document.querySelector('.created-summary')?.textContent || ''`)).includes('自建图标'));
  check('自建段统计显示已挂载子段', (await evaluate(`document.querySelector('.created-summary')?.textContent || ''`)).includes('已挂载子段'));
  // 回归：展开「其他关联段」（含 cn/en 为空的自建武器）不应让列表消失
  const expandOther = await evaluate(
    `(() => { const heads = Array.from(document.querySelectorAll('.created-group-head')); const target = heads.find((h) => h.textContent.includes('其他关联段')); if (!target) return 'no-group'; target.click(); return 'clicked'; })()`
  );
  check('其他关联段可展开', expandOther === 'clicked', expandOther);
  check('展开其他关联段后自建段仍可见', await waitFor(`document.querySelectorAll('.created-item').length >= 2`));
  // v1.10：自建图标面板
  check('自建图标面板渲染', await waitFor(`document.querySelectorAll('.created-icon-row').length >= 2`));
  const createdIconText = await evaluate(`document.querySelector('.created-icons-panel')?.textContent || ''`);
  check('自建图标含 PCX 与目标段', createdIconText.includes('CAMEO_PANTHER.pcx') && createdIconText.includes('PANTHER'), createdIconText.slice(0, 160));
  check('自建图标含类型/ART 段/创建时间', createdIconText.includes('主图标') && createdIconText.includes('ART 段') && createdIconText.includes('2026'), createdIconText.slice(0, 220));
  // 多选：自建段 + 自建图标
  await evaluate(`document.querySelector('.created-item .created-item-check')?.click()`);
  await evaluate(`document.querySelector('.created-icon-row input[type="checkbox"]')?.click()`);
  await delay(350);
  check('多选计数显示', (await evaluate(`document.querySelector('[data-role="created-selection"]')?.textContent || ''`)).includes('已选 2 项'));
  check('删除按钮启用', (await evaluate(`document.querySelector('.created-toolbar .btn-danger')?.disabled === false`)) === true);
  await screenshot('08a-created-multi');
  // 批量删除确认弹窗
  await evaluate(`document.querySelector('.created-toolbar .btn-danger')?.click()`);
  check('删除确认弹窗出现', await waitFor(`document.querySelector('.modal-overlay') !== null`));
  const deleteModalText = await evaluate(`document.querySelector('.modal')?.textContent || ''`);
  check('删除确认展示段/图标数量', deleteModalText.includes('自建段 1') && deleteModalText.includes('自建图标 1'), deleteModalText.slice(0, 180));
  check('删除确认默认勾选级联', (await evaluate(`[...document.querySelectorAll('.modal .created-cascade-row input[type="checkbox"]')].every((el) => el.checked)`)) === true);
  check('删除确认提示备份与回滚', deleteModalText.includes('自动备份') && deleteModalText.includes('回滚'));
  await screenshot('08b-created-delete-confirm');
  await evaluate(`(() => { const btn = [...document.querySelectorAll('.modal-footer .btn')].find((el) => el.textContent.includes('确认删除')); if (btn) btn.click(); })()`);
  check('删除完成 Toast', await waitFor(`[...document.querySelectorAll('.toast')].some((el) => el.textContent.includes('已删除'))`, 15000));
  const createdState = await getMockCreatedState();
  const lastDelete = createdState?.deletes?.[createdState.deletes.length - 1];
  check('删除请求含 sections', Boolean(lastDelete && lastDelete.sections.length === 1), JSON.stringify(lastDelete || null));
  check('删除请求含 iconIds', Boolean(lastDelete && lastDelete.iconIds.length === 1));
  check('删除请求 cascade=true', lastDelete?.cascade === true);
  check('删除请求带 expectedSha', lastDelete?.hasExpectedSha === true);
  check('删除后自建图标刷新为 1 个', await waitFor(`document.querySelectorAll('.created-icon-row').length === 1`, 10000));
  await screenshot('08c-created-after-delete');
  await navTo('设置');
  check('设置表单渲染', await waitFor(`document.querySelector('input.settings-path') !== null`));
  check('文件状态卡片 2 个', (await evaluate(`document.querySelectorAll('.file-card').length`)) === 2);
  await screenshot('08-settings');

  console.log('\n[9] 图标工坊');
  await navTo('图标工坊');
  check('图标工坊渲染', await waitFor(`document.querySelector('.icons-view') !== null`));
  check('图标库条目渲染', await waitFor(`document.querySelectorAll('.icons-list .icon-entry').length >= 4`));
  check('图标缩略图加载', await waitFor(`document.querySelectorAll('.icon-thumb img').length >= 3`));
  check('统计显示缺失标记', (await evaluate(`document.querySelector('.icons-stats')?.textContent || ''`)).includes('缺失'));
  await evaluate(`document.querySelector('.icons-list .icon-entry')?.click()`);
  check('选中条目后编辑器出现', await waitFor(`document.querySelector('.icon-editor') !== null`));
  // 字体与角标素材面板：默认未导入（后端/mock 的 ready=false），不强行请求素材文件
  check('字体与角标素材面板存在', await waitFor(`document.querySelector('[data-role="cameo-assets-panel"]') !== null`));
  check('素材面板含 3 个素材条目', (await evaluate(`document.querySelectorAll('[data-role="cameo-asset-item"]').length`)) === 3);
  check(
    '素材面板初始状态提示未导入',
    await waitFor(`(document.querySelector('[data-role="cameo-assets-status"]')?.textContent || '').includes('尚未导入')`, 10000)
  );
  check(
    '三个素材条目均标记为未导入',
    (await evaluate(`[...document.querySelectorAll('[data-role="cameo-asset-state"]')].map((el) => el.textContent.trim()).every((text) => text === '未导入')`)) === true
  );
  check(
    '素材条目提供导入按钮',
    (await evaluate(`[...document.querySelectorAll('[data-role="cameo-asset-import"]')].filter((el) => el.offsetParent !== null).length`)) === 3
  );
  check(
    '素材面板展示上游链接与授权提示',
    (await evaluate(`document.querySelector('[data-role="cameo-assets-panel"]')?.textContent || ''`)).includes('github.com/iamapig120/ra2-cameo-gen')
  );
  // 通过隐藏 file input 依次导入开发副本，验证导入后素材就绪、名称文字与精英角标恢复
  await setFileInputFiles('[data-role="cameo-asset-input"][data-kind="font-ch"]', [PUBLIC_FONT_CH]);
  check(
    '导入中文点阵字体后标记为已导入',
    await waitFor(`document.querySelector('[data-role="cameo-asset-item"][data-kind="font-ch"] [data-role="cameo-asset-state"]')?.textContent === '已导入'`, 20000)
  );
  await setFileInputFiles('[data-role="cameo-asset-input"][data-kind="font-en"]', [PUBLIC_FONT_EN]);
  check(
    '导入英文点阵字体后标记为已导入',
    await waitFor(`document.querySelector('[data-role="cameo-asset-item"][data-kind="font-en"] [data-role="cameo-asset-state"]')?.textContent === '已导入'`, 20000)
  );
  await setFileInputFiles('[data-role="cameo-asset-input"][data-kind="badge"]', [PUBLIC_BADGE]);
  check(
    '导入精英角标后标记为已导入',
    await waitFor(`document.querySelector('[data-role="cameo-asset-item"][data-kind="badge"] [data-role="cameo-asset-state"]')?.textContent === '已导入'`, 20000)
  );
  check(
    '素材全部导入后显示已就绪',
    await waitFor(`(document.querySelector('[data-role="cameo-assets-status"]')?.textContent || '').includes('素材已就绪')`, 30000)
  );
  const cameoMockState = await getMockCameoState();
  check('mock 记录 3 次素材导入请求', cameoMockState?.imports?.length === 3, JSON.stringify(cameoMockState?.imports?.map((item) => item.kind)));
  // 截图留档：素材面板置于视口中央（需 MO_SMOKE_SHOTS 指定目录才写盘）
  await evaluate(`document.querySelector('[data-role="cameo-assets-panel"]')?.scrollIntoView({ block: 'center' })`);
  await delay(250);
  await screenshot('09a-icons-cameo-assets');
  // 真实点阵字体 + 精英角标资源加载状态（cameo-font.ts）
  check('点阵字体加载完成状态', await waitFor(`(document.querySelector('[data-role="caption-font-status"]')?.textContent || '').includes('点阵字体已加载')`, 20000));
  check('字体加载失败提示不出现', (await evaluate(`[...document.querySelectorAll('[data-role="caption-font-status"]')].some((el) => el.classList.contains('is-error'))`)) === false);
  check('字体状态标记为已就绪', (await evaluate(`document.querySelector('[data-role="caption-font-status"]')?.classList.contains('is-ready')`)) === true);
  check('替换目标自动填入 PCX', (await evaluate(`document.querySelector('.icon-pcx-input')?.value || ''`)).toLowerCase().endsWith('.pcx'));
  // 通过拖拽 DataTransfer 导入一张浏览器内生成的 PNG
  await evaluate(
    `(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 120; canvas.height = 90;
      const ctx = canvas.getContext('2d');
      const gradient = ctx.createLinearGradient(0, 0, 120, 90);
      gradient.addColorStop(0, '#ffcc00'); gradient.addColorStop(0.5, '#3388ff'); gradient.addColorStop(1, '#aa22cc');
      ctx.fillStyle = gradient; ctx.fillRect(0, 0, 120, 90);
      ctx.fillStyle = '#ffffff'; ctx.fillRect(18, 18, 40, 40);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      const file = new File([blob], 'smoke-icon.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const dz = document.querySelector('.icon-dropzone');
      dz.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      return true;
    })()`
  );
  check('图片导入并实时预览', await waitFor(`document.querySelector('.icon-big-img')?.src?.startsWith('data:image/png')`, 10000));
  check('侧边栏预览同步', (await evaluate(`document.querySelector('.cameo-icon')?.src || ''`)).startsWith('data:image/png'));
  check('显示颜色数统计', (await evaluate(`document.querySelector('.icon-image-meta-text')?.textContent || ''`)).includes('色'));
  // 调整像素块与滑块，验证实时重绘
  await evaluate(`(() => { const group = [...document.querySelectorAll('.icon-control-row')].find((row) => row.textContent.includes('像素块')); const block = [...group.querySelectorAll('.icon-seg-btn')].find((b) => b.textContent.trim() === '2px'); block?.click(); })()`);
  await evaluate(`(() => { const range = document.querySelector('.icon-range'); range.value = '20'; range.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await delay(300);
  check('调参后仍有预览', (await evaluate(`document.querySelector('.icon-big-img')?.src?.startsWith('data:image/png')`)) === true);

  // 名称文字叠加：默认开启、真实点阵字体、任意文本、实时重绘、多行、裁切提示、清空
  check('名称文字默认开启', (await evaluate(`document.querySelector('.icon-caption-box input[type="checkbox"]')?.checked`)) === true);
  check('名称文字输入为 textarea（支持多行）', (await evaluate(`document.querySelector('.caption-text-input')?.tagName`)) === 'TEXTAREA');
  const beforeCaption = await evaluate(`document.querySelector('.icon-big-img')?.src || ''`);
  check('输入名称文字', await setInputValue('.caption-text-input', '测试名称'));
  await delay(350);
  const afterCaption = await evaluate(`document.querySelector('.icon-big-img')?.src || ''`);
  check('名称文字触发重绘（dataURL 变化）', beforeCaption !== afterCaption && afterCaption.startsWith('data:image/png'));
  check('名称文字行宽提示', (await evaluate(`document.querySelector('[data-role="caption-hint"]')?.textContent || ''`)).includes('第1行'));
  check('名称文字提示点阵字体与行高', (await evaluate(`document.querySelector('[data-role="caption-hint"]')?.textContent || ''`)).includes('行高 9px'));
  await setInputValue('.caption-text-input', '这是一个非常长的名称文字');
  await delay(350);
  check('单行超宽裁切提示', (await evaluate(`document.querySelector('[data-role="caption-hint"]')?.textContent || ''`)).includes('会被裁切'));
  await setInputValue('.caption-text-input', '第一行\n第二行');
  await delay(350);
  const multiHint = await evaluate(`document.querySelector('[data-role="caption-hint"]')?.textContent || ''`);
  check('多行名称文字提示各行宽度', multiHint.includes('2 行') && multiHint.includes('第2行'), multiHint);
  check('多行名称文字仍实时预览', (await evaluate(`document.querySelector('.icon-big-img')?.src?.startsWith('data:image/png')`)) === true);
  await setInputValue('.caption-text-input', '');
  await delay(250);
  check('清空名称文字提示', (await evaluate(`document.querySelector('[data-role="caption-hint"]')?.textContent || ''`)).includes('未填写'));
  // 关闭/开启名称文字开关都能正常重绘
  await evaluate(`(() => { const box = document.querySelector('.icon-caption-box input[type="checkbox"]'); box?.click(); })()`);
  check('关闭名称文字', await waitFor(`document.querySelector('.icon-caption-box input[type="checkbox"]')?.checked === false`));
  await evaluate(`(() => { const box = document.querySelector('.icon-caption-box input[type="checkbox"]'); box?.click(); })()`);
  check('重新开启名称文字', await waitFor(`document.querySelector('.icon-caption-box input[type="checkbox"]')?.checked === true`));

  // 预览替换计划
  await evaluate(`document.querySelector('.btn-preview-plan')?.click()`);
  check('替换模式预览计划渲染', await waitFor(`document.querySelector('.icon-plan .plan-quantized') !== null`, 10000));
  check('预览含 PCX 路径', (await evaluate(`document.querySelector('.icon-plan')?.textContent || ''`)).includes('CAMEO_PANTHER.pcx'));
  check('预览含备份清单', (await evaluate(`document.querySelector('.icon-plan')?.textContent || ''`)).includes('将备份的文件'));
  await screenshot('09-icons-replace');
  // 切换注册模式并解析目标段
  await evaluate(`(() => { const tab = [...document.querySelectorAll('.icon-editor-head .seg-tab')].find((el) => el.textContent.includes('注册到单位')); tab?.click(); })()`);
  check('注册模式表单渲染', await waitFor(`document.querySelector('.icon-editor-form .searchbox input') !== null`));
  await evaluate(
    `(() => {
      const input = document.querySelector('.icon-editor-form .searchbox input');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'PANTHER');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`
  );
  check('目标搜索结果出现', await waitFor(`document.querySelectorAll('.target-result-item').length >= 1`));
  await evaluate(`document.querySelector('.target-result-item')?.click()`);
  check('目标解析卡片渲染', await waitFor(`document.querySelector('.icon-target-summary') !== null`));
  check('目标解析显示 ART 段', (await evaluate(`document.querySelector('.icon-target-summary')?.textContent || ''`)).includes('ART 段'));
  check('默认填充中文名', (await evaluate(`(() => { const field = [...document.querySelectorAll('.icon-editor-form .field')].find((el) => el.querySelector('.field-label')?.textContent === '中文名'); return field?.querySelector('input')?.value || ''; })()`)).length > 0);
  check('图片在模式切换后保留', (await evaluate(`document.querySelector('.icon-big-img')?.src?.startsWith('data:image/png')`)) === true);

  // 名称文字自动跟随中文名 / 手动编辑后停止跟随 / 填入中文名
  const cnValue = await fieldValue('中文名');
  check('中文名已填充', cnValue.length > 0, cnValue);
  await evaluate(`(() => { const btn = [...document.querySelectorAll('.icon-caption-box .btn')].find((el) => el.textContent.includes('填入中文名')); btn?.click(); })()`);
  await delay(250);
  check('名称文字自动跟随中文名', (await evaluate(`document.querySelector('.caption-text-input')?.value || ''`)) === cnValue, cnValue);
  await setFieldValue('中文名', '自动跟随测试');
  await delay(250);
  check('修改中文名后名称文字跟随', (await evaluate(`document.querySelector('.caption-text-input')?.value || ''`)) === '自动跟随测试');
  await setInputValue('.caption-text-input', '自定义称号');
  await delay(200);
  await setFieldValue('中文名', '新名字');
  await delay(250);
  check('手动编辑后停止跟随', (await evaluate(`document.querySelector('.caption-text-input')?.value || ''`)) === '自定义称号');
  check('跟随状态提示为手动', (await evaluate(`document.querySelector('[data-role="caption-follow"]')?.textContent || ''`)).includes('不再跟随'));
  await evaluate(`(() => { const btn = [...document.querySelectorAll('.icon-caption-box .btn')].find((el) => el.textContent.includes('填入中文名')); btn?.click(); })()`);
  await delay(250);
  check('填入中文名恢复跟随', (await evaluate(`document.querySelector('.caption-text-input')?.value || ''`)) === '新名字');
  check('跟随状态提示恢复', (await evaluate(`document.querySelector('[data-role="caption-follow"]')?.textContent || ''`)).includes('自动跟随'));

  // 精英化角标：目标已有 AltCameoPCX 时默认勾选，显示精英预览
  check('精英化默认勾选（目标已有 AltCameoPCX）', (await evaluate(`document.querySelector('.icon-elite-section input[type="checkbox"]')?.checked`)) === true);
  check('精英图标预览卡片出现', await waitFor(`document.querySelector('.elite-card') !== null`));
  await delay(350);
  const normalSrc = await evaluate(`document.querySelector('.icon-big-img')?.src || ''`);
  const eliteSrc = await evaluate(`document.querySelector('.icon-elite-img')?.src || ''`);
  check('精英预览图已生成', eliteSrc.startsWith('data:image/png'));
  check('精英图与普通图不同（含角标）', Boolean(eliteSrc) && eliteSrc !== normalSrc);
  await screenshot('10-icons-register');
  // 注册模式预览计划
  await evaluate(`document.querySelector('.btn-preview-plan')?.click()`);
  check('注册模式预览计划渲染', await waitFor(`document.querySelector('.icon-plan .plan-quantized') !== null`, 10000));
  const planText = await evaluate(`document.querySelector('.icon-plan')?.textContent || ''`);
  check('预览含 artmo 字段 diff', planText.includes('CameoPCX'), planText.slice(0, 120));
  check('预览含 CSF 变更', planText.includes('ra2md.csf'));
  check('预览显示精英量化图', (await evaluate(`document.querySelectorAll('.icon-plan .plan-figure.elite .plan-quantized').length`)) === 1);
  check('预览显示 AltCameo 文件信息', planText.includes('AltCameoPCX'), planText.slice(0, 200));
  const previewState = await getMockIconState();
  check('预览请求携带 altImage', previewState?.preview?.hasAltImage === true, JSON.stringify(previewState?.preview || null));
  check('altImage 尺寸 60×48', previewState?.preview?.altImage?.width === 60 && previewState?.preview?.altImage?.height === 48, JSON.stringify(previewState?.preview?.altImage || null));
  check('预览请求 options.altCameo=true', previewState?.preview?.options?.altCameo === true);
  check('主图 RGBA 已提交', Number(previewState?.preview?.imageLength || 0) >= 15000, String(previewState?.preview?.imageLength));
  await evaluate(`document.querySelector('[data-role="plan-host"]')?.scrollIntoView({ block: 'start' })`);
  await delay(500);
  await screenshot('11-icons-plan');
  // 确认写入（mock 不落盘）
  await evaluate(`(() => { const btn = [...document.querySelectorAll('.icon-plan-actions .btn, .icon-plan-footer .btn')].find((el) => el.textContent.includes('确认写入并备份')); btn?.click(); })()`);
  check('保存确认弹窗', await waitFor(`document.querySelector('.modal-overlay') !== null`));
  await evaluate(`(() => { const btn = [...document.querySelectorAll('.modal-footer .btn')].find((el) => el.textContent.includes('确认写入')); btn?.click(); })()`);
  check('保存结果面板渲染', await waitFor(`document.querySelector('.icon-save-result') !== null`, 12000));
  check('保存结果显示 PCX', (await evaluate(`document.querySelector('.icon-save-result')?.textContent || ''`)).includes('PCX 文件'));
  check('保存结果显示两张图', (await evaluate(`document.querySelectorAll('.icon-result-images .icon-result-img').length`)) === 2);
  check('保存结果显示精英 AltCameo 信息', (await evaluate(`document.querySelector('.icon-save-result')?.textContent || ''`)).includes('AltCameoPCX'));
  // v1.10：保存后图标登记到「自建内容」
  check('保存结果已登记到自建内容', (await evaluate(`document.querySelector('.icon-save-result')?.textContent || ''`)).includes('已登记到自建内容'));
  check('保存结果含去自建内容按钮', (await evaluate(`[...document.querySelectorAll('.icon-save-result .btn')].some((el) => el.textContent.includes('去自建内容查看'))`)) === true);
  const createdStateAfterSave = await getMockCreatedState();
  check('图标保存写入自建图标记录', Boolean(createdStateAfterSave?.icons?.some((item) => item.pcx === 'CAMEO_PANTHER.pcx')), JSON.stringify(createdStateAfterSave?.icons || null));
  const saveState = await getMockIconState();
  check('保存请求携带 altImage', saveState?.save?.hasAltImage === true);
  await evaluate(`document.querySelector('[data-role="plan-host"]')?.scrollIntoView({ block: 'start' })`);
  await delay(500);
  await screenshot('12-icons-saved');

  // 取消精英化：预览请求不再携带 altImage，计划不含精英图
  await evaluate(`(() => { const btn = [...document.querySelectorAll('.icon-save-actions .btn')].find((el) => el.textContent.includes('继续制作下一个图标')); btn?.click(); })()`);
  check('回到编辑态', await waitFor(`document.querySelector('.icon-save-result') === null`));
  await evaluate(`(() => { const box = document.querySelector('.icon-elite-section input[type="checkbox"]'); box?.click(); })()`);
  check('取消精英化后隐藏精英预览', await waitFor(`document.querySelector('.elite-card') === null`));
  await evaluate(`document.querySelector('.btn-preview-plan')?.click()`);
  check('无精英化预览计划渲染', await waitFor(`document.querySelector('.icon-plan .plan-quantized') !== null`, 10000));
  check('无精英化时计划不含精英图', (await evaluate(`document.querySelectorAll('.icon-plan .plan-figure.elite').length`)) === 0);
  const previewState2 = await getMockIconState();
  check('无精英化时请求不带 altImage', previewState2?.preview?.hasAltImage === false, JSON.stringify(previewState2?.preview || null));
  check('无精英化时 options.altCameo=false', previewState2?.preview?.options?.altCameo === false);

  // 超武 SidebarPCX 模式：目标解析应切到「侧边栏模式」
  await evaluate(
    `(() => {
      const input = document.querySelector('.icon-editor-form .searchbox input');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'LightningStorm');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`
  );
  check('超武目标搜索结果', await waitFor(`[...document.querySelectorAll('.target-result-item')].some((el) => el.textContent.includes('LightningStorm'))`, 10000));
  await evaluate(`(() => { const item = [...document.querySelectorAll('.target-result-item')].find((el) => el.textContent.includes('LightningStorm')); item?.click(); })()`);
  check('超武切到侧边栏模式', await waitFor(`(document.querySelector('.icon-target-summary')?.textContent || '').includes('侧边栏模式')`, 10000));
  check('侧边栏模式显示 SidebarPCX', (await evaluate(`document.querySelector('.icon-target-summary')?.textContent || ''`)).includes('CAMEO_POWER.pcx'));

  console.log('\n[10] 控制台错误检查');
  const realErrors = consoleErrors.filter((text) => !/favicon|ERR_|Could not establish connection/i.test(text));
  check('无页面脚本错误', realErrors.length === 0, realErrors.slice(0, 5).join(' | '));
}

try {
  await main();
} catch (error) {
  failures.push('冒烟脚本异常：' + (error instanceof Error ? error.message : String(error)));
  console.error(error);
} finally {
  try {
    ws?.close();
  } catch {
    /* ignore */
  }
  if (browserProcess) browserProcess.kill();
  if (mockProcess) mockProcess.kill();
  await delay(300);
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log('\n========================================');
if (failures.length === 0) {
  console.log('[smoke-ui] UI 冒烟全部通过');
  process.exit(0);
}
console.log(`[smoke-ui] 失败 ${failures.length} 项：`);
for (const failure of failures) console.log(' - ' + failure);
process.exit(1);
