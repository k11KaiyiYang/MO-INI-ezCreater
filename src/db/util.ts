/**
 * 数据层通用小工具：时间戳格式、JSON 安全解析、文件 id 归一化。
 * 不依赖任何业务模块，保证 src/db 可独立测试。
 */
import type { FileId } from '../types.ts';

/** 本地时间 yyyy-MM-dd HH:mm:ss（与 v1 变更日志 / 审计时间格式一致） */
export function formatLocalStamp(date: Date = new Date()): string {
  const p2 = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${p2(date.getMonth() + 1)}-${p2(date.getDate())} ` +
    `${p2(date.getHours())}:${p2(date.getMinutes())}:${p2(date.getSeconds())}`
  );
}

/** 本地时间 yyyyMMdd-HHmmss-fff（v1 备份文件名时间戳格式） */
export function formatBackupStamp(date: Date = new Date()): string {
  const p2 = (n: number) => String(n).padStart(2, '0');
  const p3 = (n: number) => String(n).padStart(3, '0');
  return (
    `${date.getFullYear()}${p2(date.getMonth() + 1)}${p2(date.getDate())}-` +
    `${p2(date.getHours())}${p2(date.getMinutes())}${p2(date.getSeconds())}-` +
    `${p3(date.getMilliseconds())}`
  );
}

/** ISO 时间字符串（UTC），用于 created_at/updated_at */
export function nowIso(date: Date = new Date()): string {
  return date.toISOString();
}

export function parseJsonSafe<T = unknown>(text: string | null | undefined): T | null {
  if (text == null) return null;
  const s = String(text).trim();
  if (!s) return null;
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
}

/**
 * 把各种写法的文件标识归一化为 'rulesmo' / 'artmo'：
 * 接受 "rulesmo"、"rulesmo.ini"、路径、"RULESMO.INI" 等；无法识别返回 null。
 */
export function normalizeFileId(raw: string | null | undefined): FileId | null {
  if (raw == null) return null;
  let s = String(raw).trim();
  if (!s) return null;
  const slash = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  if (slash >= 0) s = s.slice(slash + 1);
  s = s.replace(/\.ini$/i, '').trim().toLowerCase();
  if (s === 'rulesmo') return 'rulesmo';
  if (s === 'artmo') return 'artmo';
  return null;
}

/** 把 JS 值编码为 settings/ui_state 表存放的文本（对象/数组用 JSON，字符串原样） */
export function encodeValue(value: unknown): string {
  if (value == null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  try {
    return JSON.stringify(value) ?? 'null';
  } catch {
    return 'null';
  }
}

/** encodeValue 的逆操作：先按 JSON 解析，失败则原样返回字符串 */
export function decodeValue(text: string | null | undefined): unknown {
  if (text == null) return null;
  const parsed = parseJsonSafe(text);
  if (parsed !== null) return parsed;
  return text;
}

/** 数值参数收敛（DB 参数只接受 number/string/null/bigint，其余转 null） */
export function paramValue(value: unknown): string | number | null | bigint {
  if (value == null) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return JSON.stringify(value) ?? null;
}
