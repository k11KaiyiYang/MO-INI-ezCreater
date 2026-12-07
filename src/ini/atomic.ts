/**
 * 原子文件写入工具（backend-ini 作用域）
 *
 * 所有落盘写操作统一走「临时文件 + rename 替换」：先写同目录隐藏临时文件，
 * 再 rename 覆盖目标，避免写到一半崩溃留下损坏的 rulesmo.ini / artmo.ini。
 * rename 在 Windows 上使用 MoveFileEx(REPLACE_EXISTING)，可以覆盖已存在的目标。
 *
 * 注意：本模块不负责把异常转成业务错误，由调用方包装成 ServiceError。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** 生成同目录唯一临时文件名 */
export function makeTempPath(filePath: string): string {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const rand = Math.random().toString(16).slice(2);
  return path.join(dir, `.${base}.tmp-${process.pid}-${Date.now()}-${rand}`);
}

/** Buffer 原子写入：临时文件 + rename 替换 */
export function writeFileAtomicSync(filePath: string, bytes: Uint8Array): void {
  const dir = path.dirname(filePath);
  const tmp = makeTempPath(filePath);
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // 清理临时文件失败不影响主错误
    }
    throw err;
  }
}

/** 复制文件为原子写入（用于导入/回滚覆盖） */
export function copyFileAtomicSync(sourcePath: string, destPath: string): void {
  const bytes = fs.readFileSync(sourcePath);
  writeFileAtomicSync(destPath, bytes);
}
