/**
 * 测试运行器：发现 tests/ 下所有 *.test.ts / *.test.mjs / *.test.js，交给 node --test 执行。
 * 用法：node tools/run-tests.mjs [--filter=关键字] [--e2e]
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const filterArg = args.find((a) => a.startsWith('--filter='));
const filter = filterArg ? filterArg.slice('--filter='.length) : '';
const includeE2E = args.includes('--e2e');

function walk(dir, out = []) {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (/\.test\.(ts|mjs|js)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const testsDir = path.join(projectRoot, 'tests');
let files = walk(testsDir).sort();

if (!includeE2E) {
  files = files.filter((f) => !f.includes(`${path.sep}e2e${path.sep}`) && !/userdata|\.db$/.test(f));
} else {
  files = files.filter((f) => !/run-e2e/.test(path.basename(f)));
}

if (filter) {
  files = files.filter((f) => f.toLowerCase().includes(filter.toLowerCase()));
}

if (files.length === 0) {
  console.error(`在 ${testsDir} 下没有找到测试文件${filter ? `（过滤：${filter}）` : ''}。`);
  process.exit(1);
}

console.log(`[run-tests] 共 ${files.length} 个测试文件：`);
for (const f of files) console.log('  - ' + path.relative(projectRoot, f));
console.log('');

const result = spawnSync(
  process.execPath,
  ['--disable-warning=ExperimentalWarning', '--test-force-exit', '--test', ...files],
  { cwd: projectRoot, stdio: 'inherit', env: { ...process.env, MO_TEST: '1' } }
);

if (result.error) {
  console.error('[run-tests] 启动失败：', result.error);
  process.exit(1);
}
process.exit(result.status === null ? 1 : result.status);
