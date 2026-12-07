/**
 * E2E / 集成测试专用「游戏根目录」副本准备脚本。
 *
 * 真实游戏根：<游戏根目录>（含 rulesmo.ini / artmo.ini）
 * 默认副本：  tests\e2e\fixture-root\
 *   ├─ rulesmo.ini / artmo.ini                   ← 从真实根复制（只读源）
 *   └─ iniviewer\
 *        ├─ 工具备份\变更日志.tsv                  ← 7 列表头（v1 格式）
 *        └─ 原版ini文件备份\rulesmo.ini artmo.ini ← 从 iniviewer\原版ini文件备份 复制
 *
 * 用法：
 *   node tests/e2e/setup-fixture.mjs             # 不存在时创建
 *   node tests/e2e/setup-fixture.mjs --force     # 强制重建（会删除旧副本）
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '../..');
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};

const sourceRoot = path.resolve(arg('--source-root', path.resolve(projectRoot, '../..')));
const destRoot = path.resolve(arg('--dest', path.join(here, 'fixture-root')));
const force = args.includes('--force');

const files = ['rulesmo.ini', 'artmo.ini'];
const originalDir = path.join(sourceRoot, 'iniviewer', '原版ini文件备份');
// 图标工坊需要：ra2md.csf + 缩略图资源（复制真实文件的只读副本，测试不会写源文件）
const csfSource = path.join(sourceRoot, 'ra2md.csf');
const iconSourceDir = path.join(sourceRoot, 'iniviewer', '缩略图资源');
const ICON_SAMPLES = ['palaicon.pcx', 'palauico.pcx', 'phnticon.pcx', 'phntuico.pcx', 'giicon.pcx', 'powricon.pcx', 'nukeicon.pcx', 'dogicon.pcx'];

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}

function copyIfNeeded(src, dst) {
  if (!existsSync(src)) throw new Error('源文件不存在：' + src);
  if (!existsSync(dst) || force) {
    copyFileSync(src, dst);
    return true;
  }
  return false;
}

if (force && existsSync(destRoot)) {
  rmSync(destRoot, { recursive: true, force: true });
  console.log('[setup] 已删除旧 fixture：' + destRoot);
}

ensureDir(destRoot);
const backupDir = path.join(destRoot, 'iniviewer', '工具备份');
const officialDir = path.join(destRoot, 'iniviewer', '原版ini文件备份');
const iconDestDir = path.join(destRoot, 'iniviewer', '缩略图资源');
ensureDir(backupDir);
ensureDir(officialDir);
ensureDir(iconDestDir);

let copied = 0;
for (const name of files) {
  if (copyIfNeeded(path.join(sourceRoot, name), path.join(destRoot, name))) {
    copied += 1;
    console.log('[setup] 复制 ' + name);
  }
}

for (const name of files) {
  const src = path.join(originalDir, name);
  if (existsSync(src) && copyIfNeeded(src, path.join(officialDir, name))) {
    copied += 1;
    console.log('[setup] 复制原版备份 ' + name);
  }
}

// CSF 字符串表（图标工坊写 CSF 的测试对象）
if (existsSync(csfSource) && copyIfNeeded(csfSource, path.join(destRoot, 'ra2md.csf'))) {
  copied += 1;
  console.log('[setup] 复制 ra2md.csf');
}

// 缩略图资源样本（图标库/替换模式用）
for (const name of ICON_SAMPLES) {
  const src = path.join(iconSourceDir, name);
  if (existsSync(src) && copyIfNeeded(src, path.join(iconDestDir, name))) {
    copied += 1;
  }
}
console.log(`[setup] 图标资源样本：${ICON_SAMPLES.filter((name) => existsSync(path.join(iconDestDir, name))).length} 个`);

const logPath = path.join(backupDir, '变更日志.tsv');
if (!existsSync(logPath) || force) {
  writeFileSync(logPath, '时间\t文件\t段\t字段\t旧值\t新值\t行号\r\n', { encoding: 'utf8' });
  console.log('[setup] 写入 变更日志.tsv 表头');
}

// 清理上次运行残留的临时数据目录
const tmpData = path.join(here, 'tmp-data');
if (existsSync(tmpData)) {
  rmSync(tmpData, { recursive: true, force: true });
}

function countIni(dir) {
  return readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.ini')).length;
}

const rulesStat = statSync(path.join(destRoot, 'rulesmo.ini'));
const artStat = statSync(path.join(destRoot, 'artmo.ini'));
console.log(`[setup] fixture 就绪：${destRoot}`);
console.log(`[setup] rulesmo.ini ${rulesStat.size} bytes / artmo.ini ${artStat.size} bytes / 备份目录现有 ${countIni(backupDir)} 个 ini / 本次复制 ${copied} 个文件`);
