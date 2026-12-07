/**
 * 应用层错误类型：服务层 / HTTP 层统一使用。
 *
 * - code 使用 docs/API.md 的 ApiError.code 枚举；
 * - HTTP 层用 toApiFail() 转成统一 JSON 错误结构；
 * - details 可携带定位信息（如 409 STALE_FILE 的当前 sha）。
 */
import type { ApiError, ApiFail } from '../types.ts';

export type AppErrorCode = ApiError['code'];

const HTTP_STATUS: Record<AppErrorCode, number> = {
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  CONFLICT: 409,
  STALE_FILE: 409,
  WRITE_DENIED: 403,
  INVALID_INI: 400,
  PORT_IN_USE: 500,
  INTERNAL: 500,
};

export class AppError extends Error {
  code: AppErrorCode;
  details: unknown;
  status: number;

  constructor(code: AppErrorCode, message: string, details?: unknown, status?: number) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.details = details;
    this.status = status ?? HTTP_STATUS[code] ?? 500;
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

const KNOWN_CODES = new Set<string>([
  'BAD_REQUEST',
  'NOT_FOUND',
  'CONFLICT',
  'STALE_FILE',
  'WRITE_DENIED',
  'INVALID_INI',
  'PORT_IN_USE',
  'INTERNAL',
]);

/**
 * 把任意异常转成 AppError。
 * - 后端服务（src/ini、src/services）抛的 ServiceError 结构与 ApiError 一致，
 *   这里按 code 识别并保留 details；
 * - 未知异常记为 INTERNAL（保留原始消息）。
 */
export function asAppError(err: unknown): AppError {
  if (isAppError(err)) return err;
  if (err != null && typeof err === 'object') {
    const candidate = err as { code?: unknown; message?: unknown; details?: unknown };
    if (typeof candidate.code === 'string' && KNOWN_CODES.has(candidate.code)) {
      const message =
        typeof candidate.message === 'string' && candidate.message
          ? candidate.message
          : '服务处理失败';
      return new AppError(
        candidate.code as AppErrorCode,
        message,
        candidate.details,
        HTTP_STATUS[candidate.code as AppErrorCode]
      );
    }
  }
  if (err instanceof Error) {
    return new AppError('INTERNAL', err.message || '服务器内部错误', { stack: err.stack });
  }
  return new AppError('INTERNAL', String(err ?? '服务器内部错误'));
}

export function toApiFail(err: unknown): { status: number; body: ApiFail } {
  const appErr = asAppError(err);
  return {
    status: appErr.status,
    body: {
      ok: false,
      error: {
        code: appErr.code,
        message: appErr.message,
        ...(appErr.details === undefined ? {} : { details: appErr.details }),
      },
    },
  };
}

export function badRequest(message: string, details?: unknown): AppError {
  return new AppError('BAD_REQUEST', message, details);
}

export function notFound(message: string, details?: unknown): AppError {
  return new AppError('NOT_FOUND', message, details);
}

export function staleFile(message: string, details?: unknown): AppError {
  return new AppError('STALE_FILE', message, details);
}

export function conflict(message: string, details?: unknown): AppError {
  return new AppError('CONFLICT', message, details);
}

export function internalError(message: string, details?: unknown): AppError {
  return new AppError('INTERNAL', message, details);
}

/** 后端模块（src/ini、src/services、src/kb）尚未就绪时的统一错误 */
export function notReady(what: string): AppError {
  return new AppError(
    'INTERNAL',
    `后端模块尚未就绪：${what}。请等待 src/ini、src/services、src/kb 接线完成后重试。`,
    { notReady: true }
  );
}
