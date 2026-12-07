/**
 * 本地 HTTP 服务入口（CLI）。
 *
 * 用法：
 *   node --disable-warning=ExperimentalWarning src/server/main.ts [--root <游戏根>] [--port 721]
 *        [--data-dir <数据目录>] [--backup-dir <备份目录>] [--no-open] [--no-build]
 *        [--appdata <v1 数据目录>] [--no-legacy-import]
 *
 * - 只绑定 127.0.0.1；端口被占用时自动 +1（默认最多到 17800）；
 * - 启动时按需构建 web/dist（tools/build-web.mjs）；
 * - SIGINT/SIGTERM 优雅关闭：等待写队列、关闭 HTTP、关闭 SQLite。
 */
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppContext, defaultLegacyDir, type AppContextOptions } from '../app/context.ts';
import { ensureWebDist } from './buildWeb.ts';
import { WriteQueue } from './http.ts';
import { createRequestHandler } from './routes.ts';
import { createStaticHandler } from './static.ts';

export interface CliOptions {
  projectRoot: string;
  root: string | null;
  port: number | null;
  dataDir: string | null;
  backupDir: string | null;
  noOpen: boolean;
  noBuild: boolean;
  /** v1 数据目录覆盖；undefined=使用默认 %APPDATA%，null=跳过迁移 */
  legacyDir: string | null | undefined;
  help: boolean;
}

export const DEFAULT_PORT = 721;
export const MAX_AUTO_PORT = 17800;
export const HOST = '127.0.0.1';

/** 解析命令行参数（未知参数收集到 warnings） */
export function parseArgs(argv: string[], projectRoot: string): { options: CliOptions; warnings: string[] } {
  const options: CliOptions = {
    projectRoot,
    root: null,
    port: null,
    dataDir: null,
    backupDir: null,
    noOpen: false,
    noBuild: false,
    legacyDir: undefined,
    help: false,
  };
  const warnings: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const readValue = (): string => {
      const next = argv[i + 1];
      if (next == null || next.startsWith('--')) {
        warnings.push(`参数 ${arg} 缺少取值`);
        return '';
      }
      i += 1;
      return next;
    };
    switch (arg) {
      case '--root':
        options.root = readValue() || null;
        break;
      case '--port': {
        const n = Number(readValue());
        if (Number.isFinite(n) && n > 0 && n <= 65535) options.port = Math.trunc(n);
        else warnings.push('--port 需要 1-65535 的整数');
        break;
      }
      case '--data-dir':
        options.dataDir = readValue() || null;
        break;
      case '--backup-dir':
        options.backupDir = readValue() || null;
        break;
      case '--appdata':
        options.legacyDir = readValue() || null;
        break;
      case '--no-legacy-import':
        options.legacyDir = null;
        break;
      case '--no-open':
        options.noOpen = true;
        break;
      case '--no-build':
        options.noBuild = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        if (arg.startsWith('--')) warnings.push(`未知参数：${arg}`);
        break;
    }
  }
  return { options, warnings };
}

export function helpText(): string {
  return [
    '心灵终结 INI 快速编辑器 v2 —— 本地服务',
    '',
    '用法：node --disable-warning=ExperimentalWarning src/server/main.ts [参数]',
    '',
    '参数：',
    `  --root <目录>        游戏根目录（含 rulesmo.ini / artmo.ini）；默认自动探测`,
    `  --port <端口>        监听端口（默认 ${DEFAULT_PORT}，被占用自动 +1）`,
    '  --data-dir <目录>    数据目录（默认 <程序目录>/data，存放 userdata.db；kb.json 默认取程序根 data/kb/）',
    '  --backup-dir <目录>  备份目录（默认 <游戏根>/iniviewer/工具备份；测试/E2E 用临时目录隔离）',
    '  --appdata <目录>     v1 用户数据目录（默认 %APPDATA%\\INI快速编辑器，用于一次性迁移）',
    '  --no-legacy-import   跳过 v1 用户数据迁移',
    '  --no-open            启动后不自动打开浏览器',
    '  --no-build           启动时不自动构建前端',
    '  --help               显示本帮助',
  ].join('\n');
}

export interface RunningServer {
  server: Server;
  ctx: AppContext;
  writeQueue: WriteQueue;
  port: number;
  host: string;
  url: string;
  warnings: string[];
  close(): Promise<void>;
}

export interface StartServerOptions {
  projectRoot: string;
  root?: string | null;
  port?: number | null;
  dataDir?: string | null;
  /** 备份目录覆盖（--backup-dir）；不传则按设置/游戏根推导 */
  backupDir?: string | null;
  legacyDir?: string | null | undefined;
  noBuild?: boolean;
  autoDetect?: boolean;
  /** 静态资源目录覆盖（默认 <projectRoot>/web/dist；测试用） */
  webDistDir?: string | null;
  /** 启动时是否打印日志（默认 true；测试可关） */
  quiet?: boolean;
  onWarn?: (message: string) => void;
}

/** 在 127.0.0.1 上从 startPort 起找可用端口（最多尝试 24 个，且不超过 17800/start+23） */
async function listenWithFallback(server: Server, startPort: number): Promise<number> {
  const maxPort = Math.max(MAX_AUTO_PORT, startPort + 23);
  let port = startPort;
  let lastError: NodeJS.ErrnoException | null = null;
  while (port <= maxPort) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, HOST);
      });
      return port;
    } catch (err) {
      lastError = err as NodeJS.ErrnoException;
      if (lastError.code !== 'EADDRINUSE') throw err;
      try {
        server.close();
      } catch {
        /* ignore */
      }
      port += 1;
    }
  }
  throw new Error(`端口 ${startPort}-${maxPort} 均被占用，无法启动本地服务。最后错误：${lastError?.message ?? '未知'}`);
}

/** 启动服务（供 CLI 与测试共用）；失败抛 Error */
export async function startServer(options: StartServerOptions): Promise<RunningServer> {
  const projectRoot = path.resolve(options.projectRoot);
  const warnings: string[] = [];
  const warn = (message: string) => {
    warnings.push(message);
    options.onWarn?.(message);
  };

  // 1) 前端构建（web/dist 缺失/过期时）
  if (!options.webDistDir) {
    const build = ensureWebDist(projectRoot, { skip: options.noBuild });
    for (const message of build.warnings) warn(message);
    if (build.built && build.ok) console.log('[build-web] 前端已构建');
  }

  // 2) 打开数据库与组装上下文
  const legacyDir =
    options.legacyDir === undefined ? defaultLegacyDir() || null : options.legacyDir;
  const ctxOptions: AppContextOptions = {
    projectRoot,
    dataDir: options.dataDir ?? undefined,
    backupDir: options.backupDir ?? undefined,
    root: options.root ?? null,
    port: options.port ?? DEFAULT_PORT,
    legacyDir,
    autoDetect: options.autoDetect ?? true,
  };
  const ctx = await AppContext.create(ctxOptions);
  for (const message of ctx.warnings) warn(message);
  for (const imp of ctx.db.legacy.imports) {
    console.log(`[legacy] 已迁移 v1 数据：${imp.sourcePath}（${imp.items} 项）`);
  }
  for (const imp of ctx.db.legacy.warnings) warn(imp);

  // 3) HTTP 服务（API + 静态资源）
  const writeQueue = new WriteQueue();
  const distDir = options.webDistDir
    ? path.resolve(options.webDistDir)
    : path.join(projectRoot, 'web', 'dist');
  const staticHandler = createStaticHandler(distDir);
  const handler = createRequestHandler({ ctx, writeQueue, staticHandler });
  const server = createServer((req, res) => {
    handler(req, res).catch((err) => {
      console.error('[server] 未捕获请求异常：', err);
      if (!res.headersSent) {
        try {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        } catch {
          /* ignore */
        }
      }
      try {
        res.end(JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: '服务器内部错误' } }));
      } catch {
        /* ignore */
      }
    });
  });

  // 4) 端口选择：--port > settings.port > 默认 721
  const settings = ctx.getSettings();
  const requestedPort =
    options.port != null && options.port > 0
      ? options.port
      : settings.port > 0
        ? settings.port
        : DEFAULT_PORT;
  const port = await listenWithFallback(server, requestedPort);
  ctx.port = port;

  const url = `http://${HOST}:${port}/`;
  if (!options.quiet) {
    console.log('');
    console.log('============================================================');
    console.log('  心灵终结 INI 快速编辑器 v2 —— 本地服务已启动');
    console.log(`  地址：${url}`);
    console.log(`  游戏根目录：${ctx.gameRoot || '（未找到，请在设置中指定）'}`);
    console.log(`  备份目录：${ctx.backupDir || '（未设置）'}`);
    console.log(`  数据目录：${ctx.dataDir}`);
    console.log(`  数据库：${ctx.dbPath}`);
    if (warnings.length) {
      console.log('  警告：');
      for (const message of warnings) console.log(`    - ${message}`);
    }
    console.log('============================================================');
    console.log('');
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      await writeQueue.drain(3000);
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // 兜底：5s 内关闭不掉则强制
      setTimeout(resolve, 5000).unref();
    });
    ctx.close();
  };

  return { server, ctx, writeQueue, port, host: HOST, url, warnings, close };
}

/** 打开系统默认浏览器（失败静默） */
export function openBrowser(url: string): void {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '""', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    } else {
      const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    }
  } catch {
    /* 本地服务仍可用，手动打开 URL 即可 */
  }
}

/** 当前模块是否被直接执行（CLI 入口） */
function isMainModule(): boolean {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    const current = fileURLToPath(import.meta.url);
    return path.resolve(entry).toLowerCase() === path.resolve(current).toLowerCase();
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const projectRoot = path.resolve(fileURLToPath(import.meta.url), '..', '..', '..');
  const { options, warnings } = parseArgs(process.argv.slice(2), projectRoot);
  if (options.help) {
    console.log(helpText());
    return;
  }
  try {
    const running = await startServer({
      projectRoot,
      root: options.root,
      port: options.port,
      dataDir: options.dataDir,
      backupDir: options.backupDir,
      legacyDir: options.legacyDir,
      noBuild: options.noBuild,
    });
    for (const message of warnings) console.warn(`[启动警告] ${message}`);
    const settings = running.ctx.getSettings();
    if (!options.noOpen && settings.autoOpenBrowser) {
      openBrowser(running.url);
    }
    let shuttingDown = false;
    const shutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`\n[server] 收到 ${signal}，正在关闭…`);
      await running.close();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
    // 保持进程存活
    await new Promise<void>(() => {
      /* 服务运行中 */
    });
  } catch (err) {
    console.error('[server] 启动失败：', (err as Error).message);
    process.exitCode = 1;
  }
}

if (isMainModule()) {
  void main();
}
