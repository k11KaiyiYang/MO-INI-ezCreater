/**
 * HTTP 基础工具：请求读取、统一 JSON 响应、路由模式匹配、写操作串行队列。
 * 只依赖 node:http / node:url / node:fs 等内置模块。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { asAppError, badRequest, toApiFail } from '../app/errors.ts';

/** 请求体上限（8 MiB）：保存/导入变更集足够，防止本地误发大包 */
export const MAX_BODY_BYTES = 8 * 1024 * 1024;

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

export function sendOk(res: ServerResponse, data: unknown, status = 200): void {
  sendJson(res, status, { ok: true, data });
}

export function sendFail(res: ServerResponse, err: unknown): void {
  const { status, body } = toApiFail(err);
  sendJson(res, status, body);
}

export function sendText(
  res: ServerResponse,
  text: string,
  contentType = 'text/plain; charset=utf-8',
  status = 200,
  extraHeaders: Record<string, string> = {}
): void {
  if (res.headersSent) return;
  const body = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

export function sendBinary(
  res: ServerResponse,
  status: number,
  body: Buffer,
  contentType: string,
  cacheControl = 'no-cache'
): void {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': body.length,
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

export function sendNoContent(res: ServerResponse, status = 204): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'Cache-Control': 'no-store' });
  res.end();
}

/** 读取请求体（Buffered） */
export function readBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let finished = false;
    req.on('data', (chunk: Buffer) => {
      if (finished) return;
      size += chunk.length;
      if (size > limit) {
        finished = true;
        reject(badRequest(`请求体过大（超过 ${Math.floor(limit / 1024 / 1024)} MiB）`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (finished) return;
      finished = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (finished) return;
      finished = true;
      reject(err);
    });
  });
}

/** 读取并解析 JSON 请求体；空体返回 {}；非法 JSON 抛 BAD_REQUEST */
export async function readJsonBody<T = Record<string, unknown>>(
  req: IncomingMessage,
  limit = MAX_BODY_BYTES
): Promise<T> {
  const buffer = await readBody(req, limit);
  if (buffer.length === 0) return {} as T;
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  try {
    return JSON.parse(text) as T;
  } catch {
    throw badRequest('请求体不是合法 JSON');
  }
}

// ============================================================
// 查询参数
// ============================================================

export function queryValue(url: URL, name: string): string {
  return url.searchParams.get(name) ?? '';
}

export function queryInt(url: URL, name: string, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const raw = url.searchParams.get(name);
  if (raw == null || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function queryFlag(url: URL, name: string): boolean {
  const raw = url.searchParams.get(name);
  if (raw == null) return false;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

/** 逗号分隔参数 → 去空数组 */
export function queryList(url: URL, name: string): string[] {
  const raw = url.searchParams.get(name);
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// ============================================================
// 路由匹配
// ============================================================

export type PathParams = Record<string, string>;

/**
 * 匹配路径模式：'/api/sections/:file/:name'。
 * 段参数自动 decodeURIComponent（失败时保留原文）。
 */
export function matchPath(pattern: string, pathname: string): PathParams | null {
  const patternParts = pattern.split('/').filter(Boolean);
  const pathParts = pathname.split('/').filter(Boolean);
  if (patternParts.length !== pathParts.length) return null;
  const params: PathParams = {};
  for (let i = 0; i < patternParts.length; i += 1) {
    const p = patternParts[i];
    const actual = pathParts[i];
    if (p.startsWith(':')) {
      let decoded = actual;
      try {
        decoded = decodeURIComponent(actual);
      } catch {
        decoded = actual;
      }
      if (decoded === '') return null;
      params[p.slice(1)] = decoded;
    } else if (p !== actual) {
      return null;
    }
  }
  return params;
}

// ============================================================
// 写操作串行队列
// ============================================================

/**
 * 单进程串行执行写操作：同一时刻只跑一个任务，后续排队。
 * 任务失败不会阻塞后续任务；队列长度可用于优雅关闭时等待。
 */
export class WriteQueue {
  #tail: Promise<unknown> = Promise.resolve();
  #pending = 0;
  #closed = false;

  get pending(): number {
    return this.#pending;
  }

  get closed(): boolean {
    return this.#closed;
  }

  run<T>(task: () => Promise<T> | T): Promise<T> {
    if (this.#closed) {
      return Promise.reject(new Error('服务正在关闭，写操作被拒绝'));
    }
    this.#pending += 1;
    const next = this.#tail.then(
      () => task(),
      () => task()
    );
    this.#tail = next
      .catch(() => undefined)
      .finally(() => {
        this.#pending -= 1;
      });
    return next;
  }

  /** 停止接收新任务，并等待已排队任务完成 */
  async drain(timeoutMs = 5000): Promise<boolean> {
    this.#closed = true;
    const started = Date.now();
    while (this.#pending > 0 && Date.now() - started < timeoutMs) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return this.#pending === 0;
  }
}

// ============================================================
// 请求包装：超时/异常兜底
// ============================================================

export type RouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  params: PathParams
) => Promise<void> | void;

/** 统一捕获处理函数异常并输出 JSON 错误 */
export async function runHandler(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  params: PathParams,
  handler: RouteHandler
): Promise<void> {
  try {
    await handler(req, res, url, params);
  } catch (err) {
    if (!res.headersSent) {
      const appErr = asAppError(err);
      // 记录到控制台，便于排查（不打印到响应体）
      console.error(`[api] ${req.method ?? 'GET'} ${url.pathname} 失败：`, appErr.message);
      sendFail(res, appErr);
    } else {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
  }
}
