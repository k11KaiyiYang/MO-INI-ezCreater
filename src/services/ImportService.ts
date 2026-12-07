/**
 * ImportService —— 导入 INI（backend-ini 作用域）
 *
 * 流程（对齐 v1.07 AppState.cs IniImportService 与 docs/API.md §6）：
 * Inspect：读取来源文件 → bytes/lines/sections/sha256 → 按文件名 + 内容特征识别 rulesmo/artmo
 *          → 标出「与当前目标文件相同」；坏文件（空/无任何段）给出 warnings。
 * Execute：校验 expectedSha → 拒绝源=目标 → 备份当前文件（`-导入前_`）→ Buffer 原子覆盖
 *          → 追加 7 列变更日志 → 重新加载目标文件。
 *
 * 安全：绝不写游戏根的两个 ini 以外的文件；导入源与目标路径比较使用解析后绝对路径。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BackupInfo, FileId, FileStat, ImportInspect } from '../types.ts';
import { IniDocument, computeSha256 } from '../ini/document.ts';
import { copyFileAtomicSync } from '../ini/atomic.ts';
import { ServiceError } from '../ini/errors.ts';
import type { BackupService } from './BackupService.ts';
import type { ChangeLog } from './ChangeLog.ts';
import type { FileStore } from './FileStore.ts';
import { isSamePath } from './utils.ts';
import { validateExpectedSha } from './persistence.ts';

/** 判定 rulesmo 的注册表特征（与 v1 一致） */
const RULES_REGISTRY_NAMES: readonly string[] = [
  'InfantryTypes',
  'VehicleTypes',
  'BuildingTypes',
  'AircraftTypes',
  'WeaponTypes',
];

export interface ImportServiceOptions {
  store: FileStore;
  backup: BackupService | null;
  changeLog?: ChangeLog | null;
}

export interface ImportExecuteRequest {
  /** 要导入的来源文件路径 */
  path: string;
  /** 目标逻辑文件（rulesmo / artmo） */
  target: FileId;
  /** 客户端当前两个文件的 sha256（提供才校验） */
  expectedSha?: Partial<Record<FileId, string>> | null;
}

export interface ImportExecuteResult {
  files: FileStat[];
  backup: BackupInfo | null;
  detectedFile: FileId;
  changeLogRows: number;
  warnings: string[];
}

export class ImportService {
  private readonly store: FileStore;
  private readonly backup: BackupService | null;
  private readonly changeLog: ChangeLog | null;

  constructor(options: ImportServiceOptions) {
    if (!options || !options.store) throw new ServiceError('BAD_REQUEST', 'ImportService 需要 FileStore');
    this.store = options.store;
    this.backup = options.backup ?? null;
    this.changeLog = options.changeLog ?? null;
  }

  /**
   * 检查导入文件：存在性/大小/行数/段数/sha256/识别结果/是否与当前一致，并给出 warnings。
   * 文件不存在或不可读不抛错，用 exists=false + warnings 表达（API 直接返回给前端展示）。
   */
  inspect(sourcePath: string): ImportInspect {
    const absolute = sourcePath ? path.resolve(sourcePath) : '';
    const fileName = absolute ? path.basename(absolute) : '';
    const warnings: string[] = [];
    const result: ImportInspect = {
      path: absolute,
      exists: false,
      fileName,
      bytes: 0,
      lines: 0,
      sections: 0,
      sha256: '',
      detectedFile: null,
      sameAsCurrent: false,
      warnings,
    };
    if (!absolute) {
      warnings.push('未指定导入文件');
      return result;
    }
    let bytes: Buffer;
    try {
      const stat = fs.statSync(absolute);
      if (!stat.isFile()) {
        warnings.push(`不是文件：${absolute}`);
        return result;
      }
      bytes = fs.readFileSync(absolute);
    } catch {
      warnings.push(`文件不存在或不可读：${absolute}`);
      return result;
    }
    result.exists = true;
    result.bytes = bytes.length;
    result.sha256 = computeSha256(bytes);
    if (bytes.length === 0) {
      warnings.push('文件为空，无法导入');
      return result;
    }
    const doc = IniDocument.fromBytes(bytes, absolute);
    result.lines = doc.lineCount;
    result.sections = doc.sections.length;
    result.detectedFile = this.detectByDoc(fileName, doc);
    if (doc.sections.length === 0) {
      warnings.push('文件中没有任何 [段]，不是有效的 ini');
    }
    if (result.detectedFile == null) {
      warnings.push('无法识别该文件是 rulesmo 还是 artmo（可手动指定目标）');
    }
    const currentSha = result.detectedFile != null ? this.store.sha256(result.detectedFile) : '';
    if (currentSha.length > 0 && currentSha === result.sha256) {
      result.sameAsCurrent = true;
      warnings.push('文件内容与当前目标文件完全一致');
    }
    return result;
  }

  /** 识别来源文件应对应哪个 ini（文件名优先，其次内容特征） */
  detectTarget(sourcePath: string): FileId | null {
    const fileName = path.basename(sourcePath ?? '').toLowerCase();
    const byName = this.detectByName(fileName);
    if (byName != null) return byName;
    try {
      const bytes = fs.readFileSync(sourcePath);
      const doc = IniDocument.fromBytes(bytes, sourcePath);
      return this.detectByDoc(fileName, doc);
    } catch {
      return null;
    }
  }

  /**
   * 执行导入：备份当前 → 原子覆盖 → 记日志 → 重新加载。
   * 源=目标、坏文件、sha 不一致都会被拒绝（抛结构化错误）。
   */
  execute(request: ImportExecuteRequest): ImportExecuteResult {
    if (!request || !request.path) throw new ServiceError('BAD_REQUEST', '未指定导入文件');
    if (request.target !== 'rulesmo' && request.target !== 'artmo') {
      throw new ServiceError('BAD_REQUEST', '导入目标必须是 rulesmo 或 artmo');
    }
    // 先校验外部改动，避免用户手工修改被覆盖
    validateExpectedSha(this.store, request.expectedSha);

    const inspect = this.inspect(request.path);
    if (!inspect.exists) {
      throw new ServiceError('NOT_FOUND', inspect.warnings[0] ?? `导入文件不存在：${request.path}`, {
        path: inspect.path,
      });
    }
    if (inspect.bytes === 0 || inspect.sections === 0) {
      throw new ServiceError('INVALID_INI', inspect.warnings[0] ?? '导入文件不是有效的 ini', {
        path: inspect.path,
        sections: inspect.sections,
        bytes: inspect.bytes,
      });
    }
    const targetPath = this.store.pathOf(request.target);
    if (isSamePath(inspect.path, targetPath)) {
      throw new ServiceError('CONFLICT', '导入文件与目标文件是同一个文件，已取消', {
        path: inspect.path,
        target: targetPath,
      });
    }

    const warnings: string[] = [];
    if (inspect.detectedFile != null && inspect.detectedFile !== request.target) {
      warnings.push(
        `导入文件内容看起来是 ${inspect.detectedFile}，但目标选择了 ${request.target}，请确认这是你想要的`,
      );
    }
    for (const otherFile of ['rulesmo', 'artmo'] as FileId[]) {
      if (otherFile === request.target) continue;
      if (isSamePath(inspect.path, this.store.pathOf(otherFile))) {
        warnings.push(`导入来源正是另一个编辑器管理的 ini（${otherFile}），导入后请同时重新加载`);
      }
    }

    // 1) 备份当前目标文件（`-导入前_` 前缀）
    let backup: BackupInfo | null = null;
    if (this.backup != null && this.store.exists(request.target)) {
      backup = this.backup.backupFile(targetPath, { kind: 'import' });
    }

    // 2) Buffer 原子覆盖
    try {
      copyFileAtomicSync(inspect.path, targetPath);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ServiceError('WRITE_DENIED', `导入覆盖失败：${message}`, {
        source: inspect.path,
        target: targetPath,
        backup: backup?.path ?? '',
      });
    }

    // 3) 追加变更日志（失败不撤销已完成的导入，只记 warning）
    let changeLogRows = 0;
    if (this.changeLog != null) {
      try {
        changeLogRows = this.changeLog.appendImport(request.target, targetPath, inspect.path).rows;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        warnings.push(`变更日志写入失败（导入已完成）：${message}`);
      }
    }

    // 4) 重新加载目标文件（app 层通过 onChange 重建索引）
    try {
      this.store.reloadOne(request.target);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      warnings.push(`导入完成但重新加载失败：${message}`);
    }

    if (this.backup != null) {
      try {
        this.backup.prune();
      } catch {
        warnings.push('清理旧备份失败（不影响本次导入）');
      }
    }

    return {
      files: this.store.stats(),
      backup,
      detectedFile: inspect.detectedFile ?? request.target,
      changeLogRows,
      warnings,
    };
  }

  // ---------------------------------------------------------------- 内部

  private detectByName(fileNameLower: string): FileId | null {
    if (fileNameLower.includes('artmo')) return 'artmo';
    if (fileNameLower.includes('rulesmo')) return 'rulesmo';
    return null;
  }

  /** 内容特征：含 5 张单位注册表之一 → rulesmo；含 AudioVisual 或大量段却无注册表 → artmo */
  private detectByDoc(fileName: string, doc: IniDocument): FileId | null {
    const byName = this.detectByName(fileName.toLowerCase());
    if (byName != null) return byName;
    let hasAudioVisual = false;
    for (const sec of doc.sections) {
      const name = sec.name.trim();
      if (RULES_REGISTRY_NAMES.some((registry) => registry.toLowerCase() === name.toLowerCase())) return 'rulesmo';
      if (!hasAudioVisual && name.toLowerCase() === 'audiovisual') hasAudioVisual = true;
    }
    if (hasAudioVisual) return 'artmo';
    if (doc.sections.length > 100) return 'artmo';
    return null;
  }
}
