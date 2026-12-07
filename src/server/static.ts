/**
 * 静态资源服务：web/dist 下的 index.html / assets / js。
 *
 * - 仅处理 GET/HEAD；
 * - 防目录穿越：解析后必须仍在 root 内；
 * - `/` → index.html；带扩展名但不存在 → 404；无扩展名路径回退 index.html（单页应用刷新友好）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import path from 'node:path';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

export function contentTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

export interface StaticHandler {
  /** 返回 true 表示已处理（含 404）；false 表示交给后续 404 逻辑 */
  handle(req: IncomingMessage, res: ServerResponse, url: URL): boolean;
}

function safeResolve(root: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const rel = decoded.replace(/^\/+/, '');
  const resolved = path.resolve(root, rel);
  const rootResolved = path.resolve(root);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) return null;
  return resolved;
}

function sendFile(req: IncomingMessage, res: ServerResponse, filePath: string): boolean {
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  const headers: Record<string, string | number> = {
    'Content-Type': contentTypeFor(filePath),
    'Content-Length': stat.size,
    'Cache-Control': filePath.endsWith('index.html') ? 'no-cache' : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  };
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  const stream = createReadStream(filePath);
  stream.on('error', () => {
    try {
      res.destroy();
    } catch {
      /* ignore */
    }
  });
  stream.pipe(res);
  return true;
}

/** 创建静态资源处理器；web/dist 不存在时返回 503 提示页 */
export function createStaticHandler(distDir: string): StaticHandler {
  const indexHtml = path.join(distDir, 'index.html');
  const available = existsSync(indexHtml);
  return {
    handle(req, res, url): boolean {
      if (req.method !== 'GET' && req.method !== 'HEAD') return false;
      if (!available) {
        if (url.pathname === '/' || !path.extname(url.pathname)) {
          const html =
            '<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
            '<title>INI 快速编辑器 v2</title>' +
            '<body style="font-family:sans-serif;padding:2rem;background:#1b1f27;color:#e6e6e6">' +
            '<h1>前端资源尚未构建</h1>' +
            `<p>未找到 <code>${indexHtml}</code>。</p>` +
            '<p>请运行 <code>node tools/build-web.mjs</code>，或等待启动时自动构建完成后刷新。</p>' +
            '</body></html>';
          res.writeHead(503, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(html);
          return true;
        }
        return false;
      }
      const target = safeResolve(distDir, url.pathname === '/' ? '/index.html' : url.pathname);
      if (target == null) return false;
      if (sendFile(req, res, target)) return true;
      // 无扩展名的前端路由 → 回退 index.html
      if (!path.extname(url.pathname)) {
        return sendFile(req, res, indexHtml);
      }
      return false;
    },
  };
}
