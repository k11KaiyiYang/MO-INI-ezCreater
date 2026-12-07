/**
 * 服务层统一错误（backend-ini 作用域）
 *
 * 为什么单独定义：架构约定服务层抛结构化错误（ARCH §5 提到 AppError 由 app 层提供，
 * 但 src/app 属于 server-db 作用域且可能尚未就绪）。本文件提供一个“鸭子类型”兼容的
 * ServiceError：携带 `code`（与 src/types.ts 的 ApiError['code'] 完全一致）与 `details`，
 * HTTP 层与 app 层既可原样透传，也可 catch 后转换成自己的 AppError。
 *
 * 本文件只含可被 Node 类型擦除的语法（interface / class 字段声明 / type）。
 */
import type { ApiError } from '../types.ts';

/** 与 src/types.ts 的 ApiError.code 保持一致 */
export type ServiceErrorCode = ApiError['code'];

/**
 * 服务层错误：code 决定 HTTP 状态码（由 server 层映射），message 为面向用户的中文说明。
 */
export class ServiceError extends Error {
  /** 错误码（与 ApiError['code'] 一致） */
  code: ServiceErrorCode;
  /** 附加细节（如当前 sha256、文件路径等；可直接放进 ApiFail.details） */
  details: unknown;

  constructor(code: ServiceErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'ServiceError';
    this.code = code;
    this.details = details;
  }
}

/** 判断任意捕获值是否为本模块的错误（供 app 层区分业务错误与未知异常） */
export function isServiceError(err: unknown): err is ServiceError {
  return (
    err instanceof ServiceError ||
    (typeof err === 'object' &&
      err !== null &&
      typeof (err as { code?: unknown }).code === 'string' &&
      typeof (err as { message?: unknown }).message === 'string' &&
      ['BAD_REQUEST', 'NOT_FOUND', 'CONFLICT', 'STALE_FILE', 'WRITE_DENIED', 'INVALID_INI', 'PORT_IN_USE', 'INTERNAL'].includes(
        (err as { code: string }).code,
      ))
  );
}

/** 把任意异常规整为 ServiceError（未知异常归为 INTERNAL） */
export function toServiceError(err: unknown, fallbackCode: ServiceErrorCode = 'INTERNAL'): ServiceError {
  if (isServiceError(err)) return err as ServiceError;
  const message = err instanceof Error ? err.message : String(err);
  return new ServiceError(fallbackCode, message || '未知错误');
}
