/**
 * 启动时前端构建保障：web/dist 缺失或源文件更新时调用 tools/build-web.mjs。
 *
 * - 零第三方依赖：用 node:child_process 的 spawnSync 直接调 `node tools/build-web.mjs`；
 * - 脚本尚不存在（并行开发期）时跳过并给出警告，不阻塞服务启动；
 * - 构建失败保留现有 web/dist，返回警告与输出尾部。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

export interface BuildWebResult {
  /** 是否执行了构建命令 */
  built: boolean;
  /** 是否因非过期/脚本缺失而跳过 */
  skipped: boolean;
  ok: boolean;
  warnings: string[];
  /** 构建脚本输出（截断） */
  output: string;
}

function newestMtime(dir: string): number {
  let newest = 0;
  const walk = (current: string) => {
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = path.join(current, name);
      let stat;
      try {
        stat = statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile()) newest = Math.max(newest, stat.mtimeMs);
    }
  };
  walk(dir);
  return newest;
}

/** 是否需要重建：dist/index.html 缺失，或 web 源文件比 dist 新 */
export function isWebDistStale(projectRoot: string): boolean {
  const distIndex = path.join(projectRoot, 'web', 'dist', 'index.html');
  if (!existsSync(distIndex)) return true;
  let distTime = 0;
  try {
    distTime = statSync(distIndex).mtimeMs;
  } catch {
    return true;
  }
  const sourceRoots = [
    path.join(projectRoot, 'web', 'src'),
    path.join(projectRoot, 'web', 'css'),
    path.join(projectRoot, 'web', 'index.html'),
  ];
  for (const source of sourceRoots) {
    if (!existsSync(source)) continue;
    let stat;
    try {
      stat = statSync(source);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      const newest = newestMtime(source);
      if (newest > distTime) return true;
    } else if (stat.mtimeMs > distTime) {
      return true;
    }
  }
  return false;
}

export interface EnsureWebOptions {
  /** 强制构建（不管是否过期） */
  force?: boolean;
  /** 跳过构建（--no-build） */
  skip?: boolean;
}

/** 必要时构建前端；返回结果用于启动日志 */
export function ensureWebDist(projectRoot: string, options: EnsureWebOptions = {}): BuildWebResult {
  const result: BuildWebResult = { built: false, skipped: false, ok: true, warnings: [], output: '' };
  const script = path.join(projectRoot, 'tools', 'build-web.mjs');
  if (options.skip) {
    result.skipped = true;
    return result;
  }
  if (!existsSync(script)) {
    result.skipped = true;
    result.warnings.push(`未找到前端构建脚本 ${script}，跳过自动构建（/ 可能返回"前端资源尚未构建"提示页）。`);
    return result;
  }
  if (!options.force && !isWebDistStale(projectRoot)) {
    result.skipped = true;
    return result;
  }
  const started = Date.now();
  const run = spawnSync(process.execPath, [script], {
    cwd: projectRoot,
    encoding: 'utf8',
    timeout: 180_000,
    windowsHide: true,
  });
  result.built = true;
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`.trim();
  result.output = output.length > 4000 ? output.slice(-4000) : output;
  if (run.error) {
    result.ok = false;
    result.warnings.push(`前端自动构建启动失败：${run.error.message}`);
  } else if (run.status !== 0) {
    result.ok = false;
    result.warnings.push(
      `前端自动构建失败（退出码 ${run.status}，耗时 ${Date.now() - started} ms）：${result.output || '（无输出）'}`
    );
  }
  if (result.ok && !existsSync(path.join(projectRoot, 'web', 'dist', 'index.html'))) {
    result.ok = false;
    result.warnings.push('前端构建完成但未找到 web/dist/index.html。');
  }
  return result;
}
