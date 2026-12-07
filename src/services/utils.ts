/**
 * 服务层通用小工具（backend-ini 作用域，零第三方依赖）
 * - 时间格式：变更日志 `yyyy-MM-dd HH:mm:ss`；备份文件名 `yyyyMMdd-HHmmss-fff`
 * - TSV 单元格清洗、文件名片段清洗、目录创建、路径比较
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FileId } from '../types.ts';

function pad(value: number, width: number): string {
  let s = String(Math.abs(Math.trunc(value)));
  while (s.length < width) s = '0' + s;
  return s;
}

/** 本地时间 `yyyy-MM-dd HH:mm:ss`（与 v1 变更日志格式一致） */
export function formatDateTime(date: Date = new Date()): string {
  const d = date;
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1, 2)}-${pad(d.getDate(), 2)}` +
    ` ${pad(d.getHours(), 2)}:${pad(d.getMinutes(), 2)}:${pad(d.getSeconds(), 2)}`
  );
}

/** 本地时间戳 `yyyyMMdd-HHmmss-fff`（备份文件名前缀，与 v1 一致） */
export function formatFileTimestamp(date: Date = new Date()): string {
  const d = date;
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1, 2)}${pad(d.getDate(), 2)}-` +
    `${pad(d.getHours(), 2)}${pad(d.getMinutes(), 2)}${pad(d.getSeconds(), 2)}-${pad(d.getMilliseconds(), 3)}`
  );
}

/** TSV 单元格清洗：制表符/换行替换为空格（与 v1 ChangeRecord.Clean 一致） */
export function sanitizeCell(value: string | null | undefined): string {
  if (value == null) return '';
  return String(value).replace(/\t/g, ' ').replace(/\r/g, ' ').replace(/\n/g, ' ');
}

/**
 * 文件名片段清洗：去掉 Windows 非法字符（\ / : * ? " < > |）与控制字符，
 * 换行/制表符替换为空格，压缩连续空白，去掉首尾空白与结尾的点。
 */
export function sanitizeFilePart(value: string | null | undefined): string {
  if (value == null) return '';
  let s = String(value)
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/[\u0000-\u001f]/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/[. ]+$/g, '');
  return s;
}

/** 递归创建目录（已存在不报错） */
export function ensureDir(dir: string): void {
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
}

/** 创建文件所在目录 */
export function ensureParentDir(filePath: string): void {
  ensureDir(path.dirname(filePath));
}

/** 两个路径是否指向同一文件（Windows 大小写不敏感，比较解析后的绝对路径） */
export function isSamePath(a: string, b: string): boolean {
  if (!a || !b) return false;
  const resolve = (p: string): string => {
    try {
      return path.resolve(p).toLowerCase();
    } catch {
      return p.toLowerCase();
    }
  };
  return resolve(a) === resolve(b);
}

/** FileId → ini 文件名 */
export function fileIdToIniName(file: FileId): string {
  return file === 'artmo' ? 'artmo.ini' : 'rulesmo.ini';
}

/** 逻辑文件标识规整：接受 rulesmo / rulesmo.ini / 路径等，未知返回 null */
export function normalizeFileId(value: string | null | undefined): FileId | null {
  if (value == null) return null;
  const t = value.trim().toLowerCase();
  if (t.length === 0) return null;
  if (t.includes('artmo')) return 'artmo';
  if (t.includes('rulesmo')) return 'rulesmo';
  return null;
}

/**
 * 拆分 ini 字段值里的引用 token（逗号 / 空格 / 制表符分隔），
 * 去掉两侧引号与括号残字符；返回去重后的非空 token。
 */
export function splitListTokens(value: string | null | undefined): string[] {
  if (value == null) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const piece of String(value).split(/[,\s]+/)) {
    let token = piece.trim();
    if (token.length === 0) continue;
    token = token.replace(/^["'(\[]+/, '').replace(/["')\]]+$/, '').trim();
    if (token.length === 0) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(token);
  }
  return out;
}

/** 是否为明显的数值 token（纯数字 / 小数 / 百分数；不含字母），与 v1 ReferenceIndex 一致 */
export function isNumericToken(token: string): boolean {
  if (!token) return false;
  let hasDigit = false;
  for (let i = 0; i < token.length; i++) {
    const c = token.charAt(i);
    if (c >= '0' && c <= '9') {
      hasDigit = true;
      continue;
    }
    if (c === '.' || c === '%' || c === '-' || c === '+') continue;
    return false;
  }
  return hasDigit;
}
