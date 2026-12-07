/**
 * AppContext：应用组装层（服务端唯一"知道所有部件"的地方）。
 *
 * 负责：
 * 1. 设置加载（SQLite settings）与游戏根目录探测（--root > settings.gameRoot > 程序目录向上 6 层）；
 * 2. 打开 SQLite（data/userdata.db）并完成 v1 数据迁移；
 * 3. 加载知识库（data/kb/kb.json）；缺失时给出可读警告并降级；
 * 4. 组装 INI 服务（IniDocument/FileStore/SectionIndex/ReferenceIndex/Edit/Clone/Import/Restore/Backup）；
 * 5. 向 HTTP 层暴露业务方法；服务未就绪时抛 AppError(INTERNAL, notReady)。
 *
 * 说明：src/ini、src/services、src/kb 由 backend-ini / kb-schema 并行开发；
 * 本文件中的 `backend` 检测会在这些模块出现后接线（见 TODO 标记）。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  BackupInfo,
  ClonePreview,
  CloneRequest,
  CreatedDeleteRequest,
  CreatedDeleteResult,
  CreatedIcon,
  CreatedIconRecord,
  CreatedLink,
  CreatedPageData,
  CreatedSectionRef,
  FileId,
  FileStat,
  FieldRow,
  ImportInspect,
  KbFile,
  KbMeta,
  KbStats,
  IconCatalog,
  IconPlan,
  IconPlanRequest,
  IconSaveResult,
  IconTarget,
  CsfSearchResult,
  PreviewResult,
  ReviewAuditItem,
  SaveChange,
  RefEdge,
  SearchResult,
  SectionMeta,
  SectionType,
  SectionView,
  Settings,
  KeyValue,
} from '../types.ts';
import { openDatabase, type DatabaseHandle } from '../db/open.ts';
import type { FieldOverrideRow } from '../db/repositories.ts';
import { BackupService } from '../services/BackupService.ts';
import type { ChangeLog } from '../services/ChangeLog.ts';
import { CloneService } from '../services/CloneService.ts';
import { EditService } from '../services/EditService.ts';
import { FileStore } from '../services/FileStore.ts';
import { ImportService } from '../services/ImportService.ts';
import { ReferenceIndex } from '../services/ReferenceIndex.ts';
import { RestoreService } from '../services/RestoreService.ts';
import { SectionIndex, defaultSectionsTsvPath } from '../services/SectionIndex.ts';
import { KnowledgeBase, sectionScope, type FieldOverride } from '../kb/knowledge.ts';
import { IconService } from '../icon/IconService.ts';
import { CameoAssetService } from '../icon/CameoAssetService.ts';
import { describeRequirement } from '../kb/infer.ts';
import {
  importSummaryText,
  parseFieldOverridesFromTsv,
  renderFieldsTsv,
} from '../kb/export.ts';
import { scanLiveIni, type LiveScanResult } from '../kb/stats.ts';
import type { ReviewQueueFilter } from '../kb/review.ts';
import { MirroredChangeLog } from './change-log-sink.ts';
import {
  persistFieldOverride,
  rowsToFieldOverrides,
  sanitizeDecision,
  sanitizeFieldPatch,
} from './field-overrides.ts';
import { AppError, badRequest, notFound, notReady } from './errors.ts';
import { splitKeyValue } from '../ini/document.ts';
import { ServiceError } from '../ini/errors.ts';

export const APP_VERSION_FALLBACK = '1.10.0';
export const WIN_BACKUP_DIR_NAME = '工具备份';
export const WIN_ORIGINAL_BACKUP_DIR_NAME = '原版ini文件备份';

/** 后端模块就绪状态（并行开发期间用于降级提示） */
export interface BackendStatus {
  iniReady: boolean;
  kbReady: boolean;
  missing: string[];
  warnings: string[];
}

/** 游戏根目录探测候选（由近及远） */
export function detectGameRootCandidates(programDir: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const push = (dir: string) => {
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    candidates.push(resolved);
  };
  push(programDir);
  let current = path.resolve(programDir);
  for (let i = 0; i < 6; i += 1) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
    push(current);
  }
  // data-dir 也可能指向游戏根目录之外的仓库目录，向上探测同样适用
  return candidates;
}

/** 是否为游戏根目录：同时存在 rulesmo.ini 与 artmo.ini（与 v1 兼容：rulesmo.ini 必需） */
export function isGameRoot(dir: string): boolean {
  if (!dir) return false;
  try {
    return existsSync(path.join(dir, 'rulesmo.ini')) && existsSync(path.join(dir, 'artmo.ini'));
  } catch {
    return false;
  }
}

export function defaultBackupDir(gameRoot: string): string {
  if (!gameRoot) return '';
  return path.join(gameRoot, 'iniviewer', WIN_BACKUP_DIR_NAME);
}

/** child 是否在 parent 目录之内（含相等；大小写不敏感，Windows 友好） */
export function isPathUnder(child: string, parent: string): boolean {
  if (!child || !parent) return false;
  try {
    const c = path.resolve(child).toLowerCase();
    const p = path.resolve(parent).toLowerCase();
    return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
  } catch {
    return false;
  }
}

export function defaultOriginalBackupDir(gameRoot: string): string {
  if (!gameRoot) return '';
  return path.join(gameRoot, 'iniviewer', WIN_ORIGINAL_BACKUP_DIR_NAME);
}

/** v1 用户数据目录：%APPDATA%\INI快速编辑器 */
export function defaultLegacyDir(): string {
  const appData =
    process.env.APPDATA ||
    (process.platform === 'win32' ? path.join(os.homedir(), 'AppData', 'Roaming') : '');
  if (!appData) return '';
  return path.join(appData, 'INI快速编辑器');
}

/** 读取 package.json 的 version（读不到用默认值） */
export function readAppVersion(projectRoot: string): string {
  try {
    const pkg = JSON.parse(readFileSync(path.join(projectRoot, 'package.json'), 'utf8')) as { version?: string };
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : APP_VERSION_FALLBACK;
  } catch {
    return APP_VERSION_FALLBACK;
  }
}

export interface FileSnapshot {
  file: FileId;
  path: string;
  exists: boolean;
  bytes: number;
  lines: number;
  sha256: string;
  mtime: string;
  /** 轻量段计数（仅当完整索引未就绪时使用）；-1 表示未知 */
  sectionCount: number;
}

/** 轻量统计一个 ini 文件（不解析、不改动）：字节数/行数/sha256/mtime/段头行数 */
export function snapshotIniFile(file: FileId, filePath: string): FileSnapshot {
  const base: FileSnapshot = {
    file,
    path: filePath,
    exists: false,
    bytes: 0,
    lines: 0,
    sha256: '',
    mtime: '',
    sectionCount: -1,
  };
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return base;
    const buffer = readFileSync(filePath);
    let lines = 0;
    let sections = 0;
    let lineStart = 0;
    for (let i = 0; i < buffer.length; i += 1) {
      if (buffer[i] !== 0x0a) continue;
      const line = buffer.subarray(lineStart, i).toString('latin1');
      if (/^\s*(?:\[|;\s*\[)/.test(line)) {
        // 仅统计真正的段头行（注释里带 [ ] 的不算）
        if (/^\s*\[[^\]]+\]/.test(line)) sections += 1;
      }
      lines += 1;
      lineStart = i + 1;
    }
    if (lineStart < buffer.length) {
      const tail = buffer.subarray(lineStart).toString('latin1');
      if (/^\s*\[[^\]]+\]/.test(tail)) sections += 1;
      lines += 1;
    }
    return {
      file,
      path: filePath,
      exists: true,
      bytes: buffer.length,
      lines,
      sha256: createHash('sha256').update(buffer).digest('hex'),
      mtime: stat.mtime.toISOString(),
      sectionCount: sections,
    };
  } catch {
    return base;
  }
}

/** 探测 web/src 是否比 web/dist 新（用于启动时自动增量构建） */
export function hasBackendModule(projectRoot: string, relPath: string): boolean {
  return existsSync(path.join(projectRoot, relPath));
}

export interface AppContextOptions {
  /** 程序目录（package.json / src / web / data 所在目录） */
  projectRoot: string;
  /** 数据目录（默认 <projectRoot>/data），放 userdata.db；kb.json 默认在程序根 data/kb/ */
  dataDir?: string;
  /** --root 指定的游戏根目录（可无效，会记录警告后继续探测） */
  root?: string | null;
  /** --backup-dir 显式指定的备份目录（优先于设置与默认值） */
  backupDir?: string | null;
  /** 监听端口（写入 meta） */
  port?: number;
  /** v1 数据目录；null 表示跳过迁移（测试/隔离环境） */
  legacyDir?: string | null;
  /** 是否自动探测游戏根目录（默认 true） */
  autoDetect?: boolean;
}

export interface MetaPayload {
  appVersion: string;
  nodeVersion: string;
  port: number;
  gameRoot: string;
  backupDir: string;
  officialBackupDir: string;
  dataDir: string;
  dbPath: string;
  files: { rulesmo: FileStat; artmo: FileStat };
  kb: { generatedAt: string; fields: number; sections: number; paths: { kbJson: string; dataDir: string } };
  reviewPending: number;
  warnings: string[];
}

export class AppContext {
  readonly projectRoot: string;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly appVersion: string;
  readonly nodeVersion: string;
  port: number;
  readonly startedAt = Date.now();

  gameRoot = '';
  backupDir = '';
  officialBackupDir = '';

  readonly db: DatabaseHandle;
  readonly backend: BackendStatus;
  /** 字体 / 角标素材服务（v2.3：素材由用户本地导入，不再随仓库分发） */
  readonly cameoAssets: CameoAssetService;
  warnings: string[] = [];

  #kbMeta: KbMeta | null = null;
  #kb: KnowledgeBase | null = null;
  #kbJsonPath = '';
  #backupService: BackupService | null = null;
  #changeLog: MirroredChangeLog | null = null;
  #store: FileStore | null = null;
  #editService: EditService | null = null;
  #cloneService: CloneService | null = null;
  #importService: ImportService | null = null;
  #restoreService: RestoreService | null = null;
  #iconService: IconService | null = null;
  #sectionIndex: SectionIndex;
  #refIndex: ReferenceIndex;
  #indexesReady = false;
  /** --backup-dir 指定值（空串=未指定） */
  readonly #cliBackupDir: string;
  /** 是否以显式 --root 启动（此时备份目录默认落在该 root 下，且 legacy 配置不覆盖） */
  #explicitRoot = false;

  private constructor(opts: {
    projectRoot: string;
    dataDir: string;
    port: number;
    appVersion: string;
    db: DatabaseHandle;
    backend: BackendStatus;
    cliBackupDir: string;
  }) {
    this.projectRoot = opts.projectRoot;
    this.dataDir = opts.dataDir;
    this.dbPath = opts.db.dbPath;
    this.port = opts.port;
    this.appVersion = opts.appVersion;
    this.nodeVersion = process.version;
    this.db = opts.db;
    this.backend = opts.backend;
    this.#cliBackupDir = opts.cliBackupDir;
    // 素材服务只依赖目录，不依赖游戏 ini / 数据库就绪
    this.cameoAssets = new CameoAssetService({
      dataDir: this.dataDir,
      projectRoot: this.projectRoot,
    });
    this.warnings = [...opts.backend.warnings];

    // 实时段索引：中文/英文名映射来自 data/raw/sections.tsv（v1 抽取产物）
    this.#sectionIndex = new SectionIndex({
      stars: (file, name) => this.repos.stars.isStarred(file, name),
    });
    try {
      const loaded = this.#sectionIndex.loadNameMapFromTsv(defaultSectionsTsvPath());
      if (loaded <= 0) {
        this.warnings.push(`段名称映射为空（data/raw/sections.tsv 缺失或格式异常）：中文/英文名将只来自程序创建标记`);
      }
    } catch {
      this.warnings.push('段名称映射加载失败：data/raw/sections.tsv（中文/英文名将只来自程序创建标记）');
    }
    this.#refIndex = new ReferenceIndex({
      typeLookup: (file, name) => this.#sectionIndex.typeOf(file, name),
    });
  }

  get repos() {
    return this.db.repos;
  }

  /** 组装并初始化 AppContext */
  static async create(options: AppContextOptions): Promise<AppContext> {
    const projectRoot = path.resolve(options.projectRoot);
    const dataDir = path.resolve(options.dataDir ?? path.join(projectRoot, 'data'));
    const appVersion = readAppVersion(projectRoot);
    const cliBackupDir =
      options.backupDir != null && String(options.backupDir).trim()
        ? path.resolve(String(options.backupDir).trim())
        : '';
    // 显式 --root（且有效）或显式 --backup-dir：v1 config.ini 的旧游戏根/备份目录不得覆盖本次设定
    const rootArg = options.root != null && String(options.root).trim() ? String(options.root).trim() : '';
    const explicitRootValid = rootArg.length > 0 && isGameRoot(path.resolve(rootArg));
    const preserveRootSettings = explicitRootValid || cliBackupDir.length > 0;

    // 1) 打开 SQLite（含 v1 数据迁移；显式 --root 时保留本次根目录/备份目录设定）
    const db = openDatabase({
      dbPath: path.join(dataDir, 'userdata.db'),
      legacyDir: options.legacyDir ?? undefined,
      legacy: { preserveRootSettings },
    });

    // 2) 后端模块就绪检测（缺失时给出可读降级警告，不阻止启动）
    const missing: string[] = [];
    const warnings: string[] = [];
    const iniFiles = [
      'src/ini/document.ts',
      'src/services/FileStore.ts',
      'src/services/SectionIndex.ts',
      'src/services/ReferenceIndex.ts',
      'src/services/EditService.ts',
      'src/services/BackupService.ts',
      'src/services/ChangeLog.ts',
      'src/services/CloneService.ts',
      'src/services/ImportService.ts',
      'src/services/RestoreService.ts',
    ];
    const kbFiles = [
      'src/kb/knowledge.ts',
      'src/kb/stats.ts',
      'src/kb/export.ts',
      'src/kb/review.ts',
      'src/kb/dependency-rules.ts',
    ];
    for (const rel of [...iniFiles, ...kbFiles]) {
      if (!hasBackendModule(projectRoot, rel)) missing.push(rel);
    }
    const iniReady = iniFiles.every((rel) => hasBackendModule(projectRoot, rel));
    const kbReady = kbFiles.every((rel) => hasBackendModule(projectRoot, rel));
    if (!iniReady) {
      warnings.push(
        `后端 INI 服务未就绪（缺少 ${iniFiles.filter((f) => !hasBackendModule(projectRoot, f)).join('、')}）：` +
          '搜索/保存/克隆/导入/回滚接口暂不可用。'
      );
    }
    if (!kbReady) {
      warnings.push(
        `知识库服务未就绪（缺少 ${kbFiles.filter((f) => !hasBackendModule(projectRoot, f)).join('、')}）：` +
          '字段词典/审核/统计接口暂不可用。'
      );
    }

    const ctx = new AppContext({
      projectRoot,
      dataDir,
      port: options.port ?? 721,
      appVersion,
      db,
      backend: { iniReady, kbReady, missing, warnings },
      cliBackupDir,
    });
    ctx.#explicitRoot = explicitRootValid;

    // 3) 设置 + 游戏根探测（--root > settings.gameRoot > 程序目录向上 6 层）
    try {
      ctx.#resolveGameRoot(options.root ?? null, options.autoDetect !== false);
    } catch (err) {
      ctx.warnings.push(`游戏根目录探测失败：${(err as Error).message}`);
    }

    // 4) 知识库（kb.json + 用户覆盖合并；缺失时降级为空 KB）
    await ctx.#loadKnowledge();

    return ctx;
  }

  #resolveGameRoot(rootArg: string | null, autoDetect: boolean): void {
    const settings = this.repos.settings.get();
    let resolved = '';
    let source = '';
    if (rootArg && rootArg.trim()) {
      const candidate = path.resolve(rootArg.trim());
      if (isGameRoot(candidate)) {
        resolved = candidate;
        source = '--root 参数';
      } else {
        this.warnings.push(`--root 指定的目录无效（缺少 rulesmo.ini/artmo.ini）：${rootArg}`);
      }
    }
    if (!resolved && settings.gameRoot && isGameRoot(settings.gameRoot)) {
      resolved = path.resolve(settings.gameRoot);
      source = '已保存设置';
    }
    if (!resolved && autoDetect) {
      for (const candidate of detectGameRootCandidates(this.projectRoot)) {
        if (isGameRoot(candidate)) {
          resolved = candidate;
          source = '程序目录向上探测';
          break;
        }
      }
    }
    if (resolved) {
      this.gameRoot = resolved;
      this.#finishRootSettings(settings, source);
    } else {
      this.gameRoot = '';
      this.backupDir = settings.backupDir ? path.resolve(settings.backupDir) : '';
      this.officialBackupDir = '';
      this.#rebuildServices();
      this.warnings.push(
        '未找到游戏根目录（需要包含 rulesmo.ini 与 artmo.ini）：请用 --root 指定，或在 /api/settings 中设置 gameRoot。'
      );
    }
  }

  #finishRootSettings(settings: Settings, source: string | null): void {
    const root = this.gameRoot;
    let backupDir: string;
    if (this.#cliBackupDir) {
      // --backup-dir 优先级最高（测试/E2E 隔离）
      backupDir = this.#cliBackupDir;
    } else if (settings.backupDir && (!this.#explicitRoot || isPathUnder(settings.backupDir, root))) {
      backupDir = settings.backupDir;
    } else {
      // 未配置、或显式 --root 且旧备份目录不在该 root 下（避免误写真实游戏目录的备份）
      backupDir = defaultBackupDir(root);
    }
    this.backupDir = path.resolve(backupDir);
    this.officialBackupDir = defaultOriginalBackupDir(root);
    if (source) {
      this.warnings = this.warnings.filter((w) => !w.startsWith('游戏根目录：'));
      this.warnings.push(`游戏根目录：${root}（来源：${source}）`);
    }
    if (this.#explicitRoot && settings.backupDir && !isPathUnder(settings.backupDir, root) && !this.#cliBackupDir) {
      this.warnings.push(
        `已忽略旧的备份目录设置（不在 --root 指定的游戏根目录下）：${settings.backupDir}；改用 ${this.backupDir}`
      );
    }
    try {
      mkdirSync(this.backupDir, { recursive: true });
    } catch (err) {
      this.warnings.push(`无法创建备份目录：${this.backupDir}；${(err as Error).message}`);
    }
    this.#rebuildServices();
    this.#initIniServices();
    const current = this.repos.settings.get();
    if (current.gameRoot !== root || current.backupDir !== this.backupDir) {
      this.repos.settings.set({ gameRoot: root, backupDir: this.backupDir });
    }
  }

  /** 根据当前备份目录/保留份数重建 BackupService / 变更日志 / 编辑/克隆/导入/回滚服务 */
  #rebuildServices(): void {
    if (!this.backupDir) {
      this.#backupService = null;
      this.#changeLog = null;
      this.#editService = null;
      this.#cloneService = null;
      this.#importService = null;
      this.#restoreService = null;
      this.#iconService = null;
      return;
    }
    const retainCount = this.repos.settings.get().retainCount;
    this.#backupService = new BackupService({ backupDir: this.backupDir, retainCount });
    this.#changeLog = new MirroredChangeLog(
      { path: path.join(this.backupDir, '变更日志.tsv') },
      this.repos.changeLog,
      { source: 'save' }
    );
    const store = this.#store;
    const backup = this.#backupService;
    const changeLog = this.#changeLog;
    this.#editService = store ? new EditService({ store, backup, changeLog }) : null;
    this.#cloneService = store
      ? new CloneService({ store, backup, changeLog, sectionIndex: this.#sectionIndex })
      : null;
    this.#importService = store ? new ImportService({ store, backup, changeLog }) : null;
    this.#restoreService = store ? new RestoreService({ store, backup, changeLog }) : null;
    this.#iconService =
      store && this.gameRoot && this.#backupService
        ? new IconService({
            gameRoot: this.gameRoot,
            backupDir: this.backupDir,
            store,
            sectionIndex: this.#sectionIndex,
            backup: this.#backupService,
            editService: this.#editService,
          })
        : null;
  }

  #requireCloneService(): CloneService {
    if (!this.#cloneService) {
      throw notReady('克隆服务（src/services/CloneService.ts；需要已加载的 ini 与配置好的备份目录）');
    }
    return this.#cloneService;
  }

  #requireImportService(): ImportService {
    if (!this.#importService) {
      throw notReady('导入服务（src/services/ImportService.ts；需要已加载的 ini 与配置好的备份目录）');
    }
    return this.#importService;
  }

  #requireRestoreService(): RestoreService {
    if (!this.#restoreService) {
      throw notReady('回滚服务（src/services/RestoreService.ts；需要已加载的 ini 与配置好的备份目录）');
    }
    return this.#restoreService;
  }

  #requireKnowledge(): KnowledgeBase {
    if (!this.#kb) throw notReady('知识库（src/kb/knowledge.ts 或 data/kb/kb.json 未就绪）');
    return this.#kb;
  }

  /** 初始化/重建 INI 服务：FileStore 加载两个 ini → 实时段索引 → 引用索引 → 编辑服务 */
  #initIniServices(): void {
    if (!this.gameRoot) {
      this.#store = null;
      this.#editService = null;
      return;
    }
    try {
      const store = new FileStore({
        rulesPath: path.join(this.gameRoot, 'rulesmo.ini'),
        artPath: path.join(this.gameRoot, 'artmo.ini'),
        officialBackupDir: this.officialBackupDir,
        onChange: (file, reason) => {
          if (!this.#indexesReady) return;
          this.#rebuildIndexes();
          if (reason === 'save' || reason === 'import' || reason === 'restore') {
            this.warnings = this.warnings.filter((w) => !w.startsWith('文件变更：'));
          }
        },
      });
      this.#indexesReady = false;
      store.load();
      this.#store = store;
      this.#rebuildIndexes();
      this.#indexesReady = true;
      this.#rebuildServices();
    } catch (err) {
      this.#store = null;
      this.#editService = null;
      this.warnings.push(`INI 文件加载失败：${(err as Error).message}`);
    }
  }

  /** 重建实时段索引与引用索引（保存/导入/回滚/星标变化后调用） */
  #rebuildIndexes(): void {
    const store = this.#store;
    if (!store) return;
    try {
      this.#sectionIndex.build(store.rules, store.art);
      this.#refIndex.build(store.rules, store.art);
    } catch (err) {
      this.warnings.push(`索引重建失败：${(err as Error).message}`);
    }
  }

  // ==========================================================
  // 字段行组装（知识库说明/缺省值/类型/依赖/必填）
  // ==========================================================

  /**
   * 把段的键值行组装成 SectionView.fields。
   * 知识库可用时按 scope + 段类型合并说明书基线 + 用户覆盖；不可用时诚实降级为空说明。
   */
  #buildFieldRows(
    file: FileId,
    sectionName: string,
    sectionType: SectionType,
    keys: KeyValue[]
  ): {
    rows: FieldRow[];
    unknownKeys: string[];
    missingRequired: { key: string; note: string }[];
  } {
    const kb = this.#kb;
    const rows: FieldRow[] = [];
    const unknownKeys: string[] = [];
    const scope = sectionScope(sectionType);
    const values: Record<string, string> = {};
    for (const kv of keys) values[kv.key] = kv.value;
    const jumpjetRaw = (values.JumpJet ?? '').trim().toLowerCase();
    const jumpjet = jumpjetRaw === 'yes' || jumpjetRaw === 'true' || jumpjetRaw === '1';
    for (const kv of keys) {
      const key = kv.key;
      const value = kv.value;
      const field = kb ? this.#lookupField(kb, key, scope) : null;
      const override = field && kb ? kb.override(field.scope, field.key) : null;
      const desc = field?.desc ?? '';
      const descFrom: FieldRow['descFrom'] =
        override != null && override.desc !== undefined
          ? 'user'
          : desc
            ? 'tutorial'
            : field
              ? 'auto'
              : 'none';
      const applicabilityState = field && kb ? kb.applicabilityOf(field, sectionType, { jumpjet }) : { state: 'unknown' as const, reason: '' };
      const requirement = field?.requirement ?? { kind: 'none' as const, classes: [] };
      let requiredNow = false;
      if (requirement.kind === 'required') {
        requiredNow = (requirement.classes || []).indexOf(sectionType) >= 0;
      } else if (requirement.kind === 'dependency' && requirement.dependency) {
        const raw = values[requirement.dependency.field];
        if (raw !== undefined) {
          const depValue = String(raw).trim();
          requiredNow =
            requirement.dependency.condition === 'exists'
              ? depValue.length > 0
              : depValue.length > 0 && depValue.toLowerCase() !== 'none';
        }
      }
      if (field == null) unknownKeys.push(key);
      const requiredNote = requirement.kind !== 'none' ? requirement.note || describeRequirement(requirement) : field?.requiredNote ?? '';
      rows.push({
        key,
        value,
        line: kv.line,
        desc,
        defaultValue: field?.defaultValue ?? '',
        descFrom,
        valueType: field?.valueType ?? { kind: 'unknown' },
        confidence: field?.confidence ?? { level: 'unknown', score: 0.1 },
        source: field?.source ?? { kind: 'auto-collected' },
        applicability: field?.applicability ?? {},
        applicabilityState,
        required: requiredNow,
        requiredNote,
        requirement,
        dependencies: field?.dependencies ?? [],
      });
    }
    let missingRequired: { key: string; note: string }[] = [];
    if (kb) {
      try {
        missingRequired = kb.requiredMissing(
          keys.map((kv) => kv.key),
          { sectionType, values }
        );
      } catch {
        missingRequired = [];
      }
    }
    void file;
    void sectionName;
    return { rows, unknownKeys, missingRequired };
  }

  /** 按段类型 scope 优先查找字段；退回同名 key 的第一个候选 */
  #lookupField(kb: KnowledgeBase, key: string, scope: string) {
    if (scope) {
      const direct = kb.field(scope, key);
      if (direct) return direct;
    }
    const candidates = kb.fieldByKey(key, scope);
    return candidates.length > 0 ? candidates[0] : null;
  }

  /** 备份服务（未配置备份目录时抛 notReady） */
  get backupService(): BackupService {
    if (!this.#backupService) throw notReady('备份服务（未配置备份目录，请先设置游戏根目录）');
    return this.#backupService;
  }

  /** 变更日志服务（写 工具备份\\变更日志.tsv） */
  get changeLog(): ChangeLog {
    if (!this.#changeLog) throw notReady('变更日志服务（未配置备份目录，请先设置游戏根目录）');
    return this.#changeLog;
  }

  async #loadKnowledge(): Promise<void> {
    // kb.json 是程序资产，默认在 <程序根>/data/kb/kb.json；
    // 若 --data-dir 下也有 kb/kb.json（测试/隔离环境），优先使用它。
    const primaryPath = path.join(this.dataDir, 'kb', 'kb.json');
    const assetPath = path.join(this.projectRoot, 'data', 'kb', 'kb.json');
    const kbJsonPath = existsSync(primaryPath) ? primaryPath : assetPath;
    this.#kbJsonPath = kbJsonPath;
    const overrides = rowsToFieldOverrides(this.repos.fieldOverrides.all());
    if (!existsSync(kbJsonPath)) {
      this.#kb = KnowledgeBase.empty(`未找到知识库文件：${assetPath}`);
      this.#kbMeta = this.#kb.meta;
      this.warnings.push(
        `未找到知识库文件：${assetPath}（字段词典/统计已降级为空知识库；可运行 node tools/build-kb.mjs 生成）`
      );
      return;
    }
    try {
      this.#kb = await KnowledgeBase.load(kbJsonPath, overrides);
      this.#kbMeta = this.#kb.meta;
    } catch (err) {
      this.#kb = KnowledgeBase.empty(`知识库加载失败：${(err as Error).message}`);
      this.#kbMeta = this.#kb.meta;
      this.warnings.push(`知识库加载失败：${kbJsonPath}；${(err as Error).message}（已降级为空知识库）`);
    }
  }

  /** 知识库实例（未加载时为 null） */
  get knowledgeBase(): KnowledgeBase | null {
    return this.#kb;
  }

  /** 知识库可用（模块 + kb.json 就绪） */
  get kbReady(): boolean {
    return this.#kb != null;
  }

  /** 重新从 SQLite 读取用户覆盖并合并进知识库（启动/批量导入后） */
  refreshKnowledgeOverrides(): void {
    if (!this.#kb) return;
    try {
      this.#kb.setOverrides(rowsToFieldOverrides(this.repos.fieldOverrides.all()));
    } catch (err) {
      this.warnings.push(`知识库覆盖合并失败：${(err as Error).message}`);
    }
  }

  /** 当前两次 ini 的实时扫描结果（供知识库统计/字段出现位置） */
  #liveScan(): LiveScanResult {
    const rulesText = this.#store?.rules ? this.#store.rules.toText() : null;
    const artText = this.#store?.art ? this.#store.art.toText() : null;
    return scanLiveIni(rulesText, artText, {
      rulesPath: this.#store?.rulesPath,
      artPath: this.#store?.artPath,
    });
  }

  get kbJsonPath(): string {
    return this.#kbJsonPath;
  }

  get kbMeta(): KbMeta | null {
    return this.#kbMeta;
  }

  get uptimeMs(): number {
    return Date.now() - this.startedAt;
  }

  /** 当前两个 ini 的轻量快照（完整索引未就绪时的兜底） */
  snapshotFiles(): { rulesmo: FileSnapshot; artmo: FileSnapshot } {
    return {
      rulesmo: snapshotIniFile('rulesmo', path.join(this.gameRoot, 'rulesmo.ini')),
      artmo: snapshotIniFile('artmo', path.join(this.gameRoot, 'artmo.ini')),
    };
  }

  /** 转成 API 契约的 FileStat：FileStore 已加载时用其精确行数/段数/sha256 */
  fileStats(): { rulesmo: FileStat; artmo: FileStat } {
    if (this.#store) {
      const stats = this.#store.stats();
      const rules = stats.find((s) => s.file === 'rulesmo') as FileStat;
      const art = stats.find((s) => s.file === 'artmo') as FileStat;
      return { rulesmo: rules, artmo: art };
    }
    const snaps = this.snapshotFiles();
    const toStat = (snap: FileSnapshot): FileStat => ({
      file: snap.file,
      path: snap.path,
      exists: snap.exists,
      bytes: snap.bytes,
      lines: snap.lines,
      sections: snap.sectionCount < 0 ? 0 : snap.sectionCount,
      sha256: snap.sha256,
      mtime: snap.mtime,
    });
    return { rulesmo: toStat(snaps.rulesmo), artmo: toStat(snaps.artmo) };
  }

  health(): { ok: boolean; version: string; node: string; uptimeMs: number } {
    return { ok: true, version: this.appVersion, node: this.nodeVersion, uptimeMs: this.uptimeMs };
  }

  meta(): MetaPayload {
    const meta = this.#kbMeta;
    return {
      appVersion: this.appVersion,
      nodeVersion: this.nodeVersion,
      port: this.port,
      gameRoot: this.gameRoot,
      backupDir: this.backupDir,
      officialBackupDir: this.officialBackupDir,
      dataDir: this.dataDir,
      dbPath: this.dbPath,
      files: this.fileStats(),
      kb: {
        generatedAt: meta?.generatedAt ?? '',
        fields: meta?.fields ?? 0,
        sections: meta?.sections ?? 0,
        paths: { kbJson: this.#kbJsonPath, dataDir: this.dataDir },
      },
      reviewPending: this.reviewPending(),
      warnings: this.warnings,
    };
  }

  /** 待审核数量：知识库统计优先，否则以用户覆盖中未审核条目估算 */
  reviewPending(): number {
    if (this.#kb) {
      try {
        return this.#kb.stats(null).review.pending;
      } catch {
        /* 落到 DB 估算 */
      }
    }
    try {
      const states = this.repos.fieldOverrides.countByReviewState();
      return (states[''] ?? 0) + (states['unreviewed'] ?? 0);
    } catch {
      return 0;
    }
  }

  // ==========================================================
  // 设置 / 界面记忆 / 星标（DB 直连，不依赖并行模块）
  // ==========================================================

  getSettings(): Settings {
    const stored = this.repos.settings.get();
    return {
      ...stored,
      gameRoot: this.gameRoot || stored.gameRoot,
      backupDir: this.backupDir || stored.backupDir,
      port: this.port || stored.port,
    };
  }

  /**
   * 更新设置：校验目录存在/可写；gameRoot 变化时重新探测并 reload。
   * 返回最新 Settings。
   */
  async updateSettings(partial: Partial<Settings>): Promise<Settings> {
    const patch: Partial<Settings> = {};
    if (partial == null || typeof partial !== 'object' || Array.isArray(partial)) {
      throw badRequest('设置数据必须是 JSON 对象');
    }
    if (typeof partial.gameRoot === 'string' && partial.gameRoot.trim()) {
      const candidate = path.resolve(partial.gameRoot.trim());
      if (!isGameRoot(candidate)) {
        throw badRequest(`游戏根目录无效（需要包含 rulesmo.ini 与 artmo.ini）：${candidate}`);
      }
      patch.gameRoot = candidate;
    }
    if (typeof partial.backupDir === 'string') {
      const trimmed = partial.backupDir.trim();
      if (trimmed) {
        const candidate = path.isAbsolute(trimmed)
          ? path.resolve(trimmed)
          : path.resolve(this.gameRoot || this.projectRoot, trimmed);
        try {
          mkdirSync(candidate, { recursive: true });
        } catch (err) {
          throw badRequest(`无法创建备份目录：${candidate}；${(err as Error).message}`);
        }
        patch.backupDir = candidate;
      } else if (this.gameRoot) {
        patch.backupDir = defaultBackupDir(this.gameRoot);
      }
    }
    if (partial.retainCount !== undefined) {
      const n = Number(partial.retainCount);
      if (!Number.isFinite(n) || n < 1 || n > 999) throw badRequest('备份保留份数必须是 1-999 的整数');
      patch.retainCount = Math.trunc(n);
    }
    if (partial.port !== undefined) {
      const n = Number(partial.port);
      if (!Number.isFinite(n) || n < 1 || n > 65535) throw badRequest('端口必须是 1-65535 的整数');
      patch.port = Math.trunc(n);
    }
    if (typeof partial.autoOpenBrowser === 'boolean') patch.autoOpenBrowser = partial.autoOpenBrowser;
    if (typeof partial.lastOpenedTabs === 'string') patch.lastOpenedTabs = partial.lastOpenedTabs;

    const rootChanged = patch.gameRoot != null && path.resolve(patch.gameRoot) !== path.resolve(this.gameRoot || '');
    const servicesChanged = patch.backupDir != null || patch.retainCount != null;
    this.repos.settings.set(patch);
    if (rootChanged) {
      this.gameRoot = path.resolve(patch.gameRoot as string);
      this.#finishRootSettings(this.repos.settings.get(), null);
      await this.reload();
    } else if (servicesChanged) {
      if (patch.backupDir != null) this.backupDir = path.resolve(patch.backupDir);
      this.#rebuildServices();
    }
    return this.getSettings();
  }

  getUiState(): Record<string, unknown> {
    return this.repos.uiState.getObject();
  }

  saveUiState(body: unknown): { saved: true } {
    if (body == null || typeof body !== 'object' || Array.isArray(body)) {
      throw badRequest('界面状态必须是 JSON 对象');
    }
    this.repos.uiState.merge(body as Record<string, unknown>);
    return { saved: true };
  }

  getStars(): { rulesmo: string[]; artmo: string[] } {
    return this.repos.stars.all();
  }

  setStar(body: { file: FileId; name: string; starred: boolean }): { file: FileId; name: string; starred: boolean } {
    const file = body?.file;
    const name = body?.name;
    if (file !== 'rulesmo' && file !== 'artmo') throw badRequest('file 必须是 rulesmo 或 artmo');
    if (typeof name !== 'string' || !name.trim()) throw badRequest('name 不能为空');
    const starred = this.repos.stars.set(file, name.trim(), Boolean(body.starred));
    // 段索引里的 starred 标记需要重建（搜索排序依赖它）
    this.#rebuildIndexes();
    return { file, name: name.trim(), starred };
  }

  /** 「我创建的段」手动挂载关系（仅影响页面分组显示） */
  createdLinks(): CreatedLink[] {
    return this.repos.createdLinks.list();
  }

  /** 设置/解除挂载：parent 为 null 表示解除 */
  setCreatedLink(body: {
    child?: { file?: FileId; name?: string };
    parent?: { file?: FileId; name?: string } | null;
  }): { link: CreatedLink | null; removed: boolean } {
    const child = body?.child;
    if (!child || typeof child.name !== 'string' || !child.name.trim()) throw badRequest('child.name 不能为空');
    if (child.file !== 'rulesmo' && child.file !== 'artmo') throw badRequest('child.file 必须是 rulesmo 或 artmo');
    const childRef = { file: child.file, name: child.name.trim() };
    const parent = body?.parent;
    if (parent == null) {
      const removed = this.repos.createdLinks.remove(childRef);
      return { link: null, removed };
    }
    if (typeof parent.name !== 'string' || !parent.name.trim()) throw badRequest('parent.name 不能为空');
    if (parent.file !== 'rulesmo' && parent.file !== 'artmo') throw badRequest('parent.file 必须是 rulesmo 或 artmo');
    const parentRef = { file: parent.file, name: parent.name.trim() };
    if (childRef.file === parentRef.file && childRef.name.toLowerCase() === parentRef.name.toLowerCase()) {
      throw badRequest('不能把段挂载到它自己下面');
    }
    try {
      const link = this.repos.createdLinks.set(childRef, parentRef);
      return { link, removed: false };
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : String(err));
    }
  }

  /** 「自建内容」页数据：自建段 + 自建图标 */
  createdContent(): CreatedPageData {
    return { items: this.createdSections(), icons: this.repos.createdIcons.list() };
  }

  /**
   * 删除自建内容（v1.10）：
   * 1) 先删除关联的自建图标（按快照恢复旧字段/CSF/文件）；
   * 2) 再按 created_links + ini 引用推导的挂载关系级联删除自建段；
   * 3) 移除这些段的注册行与挂载关系记录；写盘统一走 EditService（备份/日志）。
   */
  deleteCreatedContent(body: CreatedDeleteRequest): CreatedDeleteResult {
    if (body == null || typeof body !== 'object' || Array.isArray(body)) throw badRequest('请求体必须是 JSON 对象');
    const store = this.#requireStore();
    const edit = this.#requireEditService();
    const expected = body.expectedSha ?? null;
    this.validateCreatedExpectedSha(expected);
    const cascade = body.cascade !== false;

    const createdList = this.createdSections();
    const createdMap = new Map(createdList.map((item) => [`${item.file}:${item.name.toLowerCase()}`, item]));
    const targets = new Map<string, SectionMeta>();
    const warnings: string[] = [];
    for (const ref of body.sections ?? []) {
      if (ref == null || (ref.file !== 'rulesmo' && ref.file !== 'artmo') || typeof ref.name !== 'string' || !ref.name.trim()) {
        throw badRequest('sections[].file/name 非法');
      }
      const key = `${ref.file}:${ref.name.trim().toLowerCase()}`;
      const hit = createdMap.get(key);
      if (!hit) throw badRequest(`只能删除带自建标记的段：[${ref.name.trim()}]`);
      targets.set(key, hit);
    }

    const links = this.repos.createdLinks.list();
    if (cascade && targets.size > 0) {
      let changed = true;
      while (changed) {
        changed = false;
        const keys = new Set(targets.keys());
        for (const link of links) {
          const parentKey = `${link.parentFile}:${link.parentName.toLowerCase()}`;
          const childKey = `${link.childFile}:${link.childName.toLowerCase()}`;
          if (!keys.has(parentKey) || targets.has(childKey)) continue;
          const child = createdMap.get(childKey);
          if (child) { targets.set(childKey, child); changed = true; }
        }
        // 兼容旧克隆（没有 created_links）：按段内引用值推断
        for (const item of [...targets.values()]) {
          const doc = store.doc(item.file);
          if (!doc) continue;
          const sec = doc.findSection(item.name);
          if (!sec) continue;
          for (const line of sec.keyLines) {
            const value = splitKeyValue(line.raw).value.trim();
            if (!value) continue;
            const childKey = `${item.file}:${value.toLowerCase()}`;
            if (targets.has(childKey)) continue;
            const child = createdMap.get(childKey);
            if (child) { targets.set(childKey, child); changed = true; }
          }
        }
      }
    }

    const iconRecords = body.iconIds?.length
      ? body.iconIds.map((id) => {
          const record = this.repos.createdIcons.getRecord(id);
          if (!record) throw notFound(`自建图标不存在：#${id}`);
          return record;
        })
      : [];
    const targetKeys = new Set(targets.keys());
    for (const record of this.repos.createdIcons.list()) {
      const targetKey = `${record.targetFile}:${record.targetSection.toLowerCase()}`;
      const artKey = `rulesmo:${record.targetSection.toLowerCase()}`;
      if (targetKeys.has(targetKey) || (record.artSection && [...targetKeys].some((key) => key.toLowerCase().endsWith(':' + record.artSection.toLowerCase())))) {
        if (!iconRecords.some((item) => item.id === record.id)) {
          const full = this.repos.createdIcons.getRecord(record.id);
          if (full) iconRecords.push(full);
        }
      }
    }

    let files: FileStat[] = [];
    const backups: BackupInfo[] = [];
    const removedIcons: CreatedIcon[] = [];
    let iconExpected = expected;
    for (const record of iconRecords) {
      const result = this.#requireIconService().deleteCreatedIcon(record, iconExpected);
      iconExpected = null;
      files = result.files;
      backups.push(...result.backups);
      warnings.push(...result.warnings);
      this.repos.createdIcons.remove(record.id);
      removedIcons.push({ ...record, snapshot: undefined } as unknown as CreatedIcon);
    }

    const removedSections: SectionMeta[] = [];
    const removedRegistrations: CreatedDeleteResult['removedRegistrations'] = [];
    const removeSections: { file: FileId; name: string }[] = [];
    const removeRegistrations: { file: FileId; table: string; name: string }[] = [];
    for (const item of targets.values()) {
      const doc = store.doc(item.file);
      if (!doc || !doc.hasSection(item.name)) continue;
      removedSections.push(item);
      removeSections.push({ file: item.file, name: item.name });
      const table = item.file === 'rulesmo' ? doc.findRegistryTable(item.name) : null;
      if (table) {
        const line = doc.getRegistrationLine(table, item.name);
        removeRegistrations.push({ file: item.file, table, name: item.name });
        removedRegistrations.push({ file: item.file, table, name: item.name, line });
      }
    }
    if (removeSections.length > 0) {
      const result = edit.save({
        changes: [],
        removeRegistrations,
        removeSections,
        expectedSha: iconRecords.length > 0 ? null : expected ? { rulesmo: expected.rulesmo, artmo: expected.artmo } : null,
      });
      files = result.files;
      backups.push(...result.backups);
      warnings.push(...result.warnings);
    }

    const removedKeys = new Set(removedSections.map((item) => `${item.file}:${item.name.toLowerCase()}`));
    const removedLinks: CreatedLink[] = [];
    for (const link of this.repos.createdLinks.list()) {
      const childKey = `${link.childFile}:${link.childName.toLowerCase()}`;
      const parentKey = `${link.parentFile}:${link.parentName.toLowerCase()}`;
      if (!removedKeys.has(childKey) && !removedKeys.has(parentKey)) continue;
      if (this.repos.createdLinks.remove({ file: link.childFile, name: link.childName })) {
        removedLinks.push(link);
      }
    }
    if (removedSections.length > 0 || removedIcons.length > 0) {
      this.#rebuildIndexes();
    }
    const dedup = (list: BackupInfo[]) => list.filter((item, index) => list.findIndex((other) => other.path === item.path) === index);
    return {
      files: files.length > 0 ? files : store.stats(),
      backups: dedup(backups),
      removedSections,
      removedRegistrations,
      removedIcons,
      removedLinks,
      warnings,
    };
  }

  /** 删除前校验 rulesmo/artmo 与磁盘 sha（CSF 由图标删除流程校验） */
  private validateCreatedExpectedSha(expected: CreatedDeleteRequest['expectedSha']): void {
    if (!expected) return;
    const store = this.#requireStore();
    for (const file of ['rulesmo', 'artmo'] as const) {
      const want = expected[file];
      if (!want) continue;
      const current = store.sha256(file);
      if (current !== want) {
        throw new ServiceError('STALE_FILE', `${file}.ini 已被外部修改，请重新加载`, {
          file,
          expectedSha: want,
          currentSha: current,
        });
      }
    }
  }

  // ==========================================================
  // INI 文件 / 搜索 / 段 / 预览 / 保存（已接线 backend-ini）
  // ==========================================================

  async reload(): Promise<{ files: { rulesmo: FileStat; artmo: FileStat }; sha256: Record<FileId, string> }> {
    if (this.#store) {
      this.#store.reload();
      this.#rebuildIndexes();
    }
    const files = this.fileStats();
    return { files, sha256: { rulesmo: files.rulesmo.sha256, artmo: files.artmo.sha256 } };
  }

  /** FileStore（未加载时抛 notReady） */
  #requireStore(): FileStore {
    if (!this.#store) throw notReady('INI 文件服务（src/services/FileStore.ts，可能未找到游戏根目录或 ini 缺失）');
    return this.#store;
  }

  #requireEditService(): EditService {
    if (!this.#editService) {
      throw notReady('编辑服务（src/services/EditService.ts；需要已加载的 ini 与配置好的备份目录）');
    }
    return this.#editService;
  }

  search(params: {
    q: string;
    types: string[];
    limit: number;
    offset: number;
    starredOnly: boolean;
  }): SearchResult {
    this.#requireStore();
    const typeSet = new Set<SectionType>();
    const valid: SectionType[] = [
      'building',
      'infantry',
      'vehicle',
      'aircraft',
      'weapon',
      'projectile',
      'warhead',
      'superweapon',
      'animation',
      'art',
      'global',
      'other',
    ];
    for (const type of params.types ?? []) {
      if ((valid as string[]).includes(type)) typeSet.add(type as SectionType);
    }
    return this.#sectionIndex.search(params.q ?? '', {
      types: typeSet.size > 0 ? [...typeSet] : null,
      starredOnly: params.starredOnly === true,
      limit: params.limit,
      offset: params.offset,
    });
  }

  sectionView(file: FileId, name: string): SectionView {
    const store = this.#requireStore();
    const doc = store.requireDoc(file);
    const meta = this.#sectionIndex.get(file, name);
    if (!meta) throw notFound(`段不存在：[${name}]（${file}）`, { file, name });
    const keys: KeyValue[] = doc.getKeyValues(name);
    const warnings: string[] = [];
    if (!this.#kb) warnings.push('知识库服务未就绪：说明/缺省值/值类型/依赖列为降级显示（空）');
    const fields = this.#buildFieldRows(file, name, meta.type, keys);
    return {
      meta,
      keys,
      fields: fields.rows,
      duplicateKeys: doc.getDuplicateKeys(name),
      missingRequired: fields.missingRequired,
      outgoing: this.#refIndex.outgoing(file, name),
      incoming: this.#refIndex.incoming(file, name),
      raw: doc.getSectionText(name),
      startLine: doc.getSectionStartLine(name),
      endLine: doc.getSectionEndLine(name),
      warnings,
      unknownKeys: fields.unknownKeys,
    };
  }

  sectionRaw(file: FileId, name: string): string {
    const store = this.#requireStore();
    const doc = store.requireDoc(file);
    if (!doc.hasSection(name)) throw notFound(`段不存在：[${name}]（${file}）`, { file, name });
    return doc.getSectionText(name);
  }

  createdSections(): SectionMeta[] {
    this.#requireStore();
    return this.#sectionIndex.createdSections();
  }

  refs(file: FileId, name: string): { outgoing: RefEdge[]; incoming: RefEdge[] } {
    this.#requireStore();
    return { outgoing: this.#refIndex.outgoing(file, name), incoming: this.#refIndex.incoming(file, name) };
  }

  preview(body: { changes?: SaveChange[]; newSections?: { file: FileId; raw: string }[] }): PreviewResult {
    const service = this.#requireEditService();
    const changes = Array.isArray(body?.changes) ? body.changes : [];
    const newSections = Array.isArray(body?.newSections) ? body.newSections : [];
    for (const change of changes) {
      if (change == null || (change.file !== 'rulesmo' && change.file !== 'artmo')) {
        throw badRequest('changes[].file 必须是 rulesmo 或 artmo');
      }
      if (typeof change.section !== 'string' || !change.section) throw badRequest('changes[].section 不能为空');
      if (typeof change.key !== 'string' || !change.key) throw badRequest('changes[].key 不能为空');
    }
    for (const ns of newSections) {
      if (ns == null || (ns.file !== 'rulesmo' && ns.file !== 'artmo')) {
        throw badRequest('newSections[].file 必须是 rulesmo 或 artmo');
      }
      if (typeof ns.raw !== 'string' || !ns.raw.trim()) throw badRequest('newSections[].raw 不能为空');
    }
    return service.preview(changes, newSections);
  }

  /** 保存变更集：sha256 冲突 → STALE_FILE（409）；成功后变更日志镜像进 SQLite */
  async save(body: {
    changes?: SaveChange[];
    newSections?: { file: FileId; raw: string }[];
    expectedSha?: Partial<Record<FileId, string>> | null;
  }): Promise<{
    files: FileStat[];
    backups: BackupInfo[];
    changeLogRows: number;
    warnings: string[];
    applied: number;
  }> {
    const service = this.#requireEditService();
    const changes = Array.isArray(body?.changes) ? body.changes : [];
    const newSections = Array.isArray(body?.newSections) ? body.newSections : [];
    if (changes.length === 0 && newSections.length === 0) {
      return {
        files: service ? this.#store!.stats() : [],
        backups: [],
        changeLogRows: 0,
        warnings: ['没有需要保存的变更'],
        applied: 0,
      };
    }
    for (const change of changes) {
      if (change == null || (change.file !== 'rulesmo' && change.file !== 'artmo')) {
        throw badRequest('changes[].file 必须是 rulesmo 或 artmo');
      }
    }
    this.#changeLog?.setSource('save');
    const result = service.save({
      changes,
      newSections,
      expectedSha: body?.expectedSha ?? null,
    });
    return result;
  }

  // ==========================================================
  // 克隆 / 知识库 / 导入 / 回滚（已接线 backend-ini 与 kb-schema）
  // ==========================================================

  cloneOptions(input: { file: FileId; name: string }) {
    const file = input?.file;
    if (file !== 'rulesmo' && file !== 'artmo') throw badRequest('file 必须是 rulesmo 或 artmo');
    if (typeof input.name !== 'string' || !input.name) throw badRequest('name 不能为空');
    return this.#requireCloneService().getOptions(file, input.name);
  }

  clonePreview(body: CloneRequest): ClonePreview {
    if (body == null || typeof body !== 'object') throw badRequest('请求体必须是 JSON 对象');
    if (body.base == null || typeof body.base !== 'object') throw badRequest('缺少 base（基础单位）');
    return this.#requireCloneService().preview(body);
  }

  /** 执行克隆：走 EditService 同一保存流程（备份/写盘/7 列日志/SQLite 镜像） */
  cloneExecute(body: CloneRequest) {
    const service = this.#requireCloneService();
    this.#changeLog?.setSource('clone');
    try {
      const result = service.execute(body, null);
      // v1.10：把克隆自动推导的挂载关系写入 SQLite（武器/弹头/抛射体 → 母段）
      const linked: string[] = [];
      for (const link of result.links ?? []) {
        try {
          this.repos.createdLinks.set(
            { file: link.childFile, name: link.childName },
            { file: link.parentFile, name: link.parentName }
          );
          linked.push(`${link.childName} → ${link.parentName}`);
        } catch (err) {
          result.warnings.push(`自动记录挂载关系失败：${link.childName} → ${link.parentName}（${(err as Error).message}）`);
        }
      }
      if (linked.length > 0) result.warnings.push(`已自动记录 ${linked.length} 条克隆挂载关系。`);
      return result;
    } finally {
      this.#changeLog?.setSource('save');
    }
  }

  // ---------------------------------------------------------- 知识库

  kbStats(): KbStats {
    const kb = this.#requireKnowledge();
    let live: LiveScanResult | null = null;
    if (this.#store) {
      try {
        live = this.#liveScan();
      } catch (err) {
        this.warnings.push(`实时扫描失败：${(err as Error).message}`);
      }
    }
    return kb.stats(live);
  }

  kbFields(query: {
    q?: string;
    scope?: string;
    type?: string;
    confidence?: string[];
    review?: string;
    limit?: number;
    offset?: number;
  }) {
    const kb = this.#requireKnowledge();
    return kb.searchFields(query.q ?? '', {
      scope: query.scope,
      type: query.type,
      confidence: (query.confidence ?? []).join(','),
      review: query.review,
      limit: query.limit,
      offset: query.offset,
    });
  }

  kbField(input: { scope: string; key: string }): {
    field: import('../types.ts').KbField;
    history: ReviewAuditItem[];
    appliedIn: { file: FileId; section: string; line: number }[];
  } {
    const kb = this.#requireKnowledge();
    const scope = String(input?.scope ?? '').trim();
    const key = String(input?.key ?? '').trim();
    if (!scope || !key) throw badRequest('需要 scope 与 key 参数');
    const field = kb.field(scope, key);
    if (!field) throw notFound(`知识库没有字段：${scope}/${key}`);
    const history: ReviewAuditItem[] = this.repos.reviewAudit.listForField(scope, key, 100).map((row) => ({
      id: row.id,
      ts: row.ts,
      scope: row.scope,
      key: row.key,
      action: row.action,
      before: row.before,
      after: row.after,
      note: row.note,
      reviewer: row.reviewer,
    }));
    const appliedIn: { file: FileId; section: string; line: number }[] = [];
    if (this.#store) {
      try {
        const live = this.#liveScan();
        const keyLower = key.toLowerCase();
        for (const section of live.sections) {
          if (appliedIn.length >= 100) break;
          const hit = section.keys.find((item) => item.key.toLowerCase() === keyLower);
          if (hit != null) appliedIn.push({ file: section.file, section: section.name, line: hit.line });
        }
      } catch {
        /* 扫描失败不影响字段详情返回 */
      }
    }
    return { field, history, appliedIn };
  }

  kbFieldSave(input: {
    scope: string;
    key: string;
    patch?: unknown;
    reviewer?: string;
    note?: string;
  }): { field: import('../types.ts').KbField; auditId: number } {
    const kb = this.#requireKnowledge();
    const scope = String(input?.scope ?? '').trim();
    const key = String(input?.key ?? '').trim();
    if (!scope || !key) throw badRequest('需要 scope 与 key');
    const patch = sanitizeFieldPatch(input?.patch);
    if (Object.keys(patch).length === 0) throw badRequest('patch 为空，没有可保存的修改');
    const before = kb.field(scope, key);
    const result = kb.applyPatch(scope, key, patch);
    persistFieldOverride(this.repos.fieldOverrides, result.override);
    const auditId = this.repos.reviewAudit.insert({
      scope,
      key,
      action: 'edit',
      before: before ?? null,
      after: result.field,
      note: input?.note ?? '',
      reviewer: input?.reviewer ?? '',
    });
    return { field: result.field, auditId };
  }

  kbFieldRevert(input: { scope: string; key: string }): { field: import('../types.ts').KbField | null } {
    const kb = this.#requireKnowledge();
    const scope = String(input?.scope ?? '').trim();
    const key = String(input?.key ?? '').trim();
    if (!scope || !key) throw badRequest('需要 scope 与 key');
    const before = kb.field(scope, key);
    if (!before && !kb.override(scope, key)) throw notFound(`知识库没有字段：${scope}/${key}`);
    this.repos.fieldOverrides.remove(scope, key);
    const field = kb.revert(scope, key);
    this.repos.reviewAudit.insert({
      scope,
      key,
      action: 'revert',
      before: before ?? null,
      after: field,
      note: '恢复内置基线',
      reviewer: '',
    });
    return { field };
  }

  kbFieldDecision(input: {
    scope: string;
    key: string;
    decision: string;
    patch?: unknown;
    note?: string;
    reviewer?: string;
  }): { field: import('../types.ts').KbField; auditId: number } {
    const kb = this.#requireKnowledge();
    const scope = String(input?.scope ?? '').trim();
    const key = String(input?.key ?? '').trim();
    if (!scope || !key) throw badRequest('需要 scope 与 key');
    let decision: ReturnType<typeof sanitizeDecision>;
    try {
      decision = sanitizeDecision(input?.decision);
    } catch (err) {
      throw badRequest((err as Error).message);
    }
    const patch = sanitizeFieldPatch(input?.patch);
    const result = kb.applyDecision(scope, key, decision, {
      patch: Object.keys(patch).length > 0 ? patch : undefined,
      note: input?.note,
      reviewer: input?.reviewer,
    });
    persistFieldOverride(this.repos.fieldOverrides, result.override);
    const auditId = this.repos.reviewAudit.insert({
      scope,
      key,
      action: decision,
      before: result.audit.before,
      after: result.audit.after,
      note: input?.note ?? '',
      reviewer: input?.reviewer ?? '',
    });
    return { field: result.field, auditId };
  }

  kbReviewQueue(query: { filter?: string; scope?: string; limit?: number; offset?: number }) {
    const kb = this.#requireKnowledge();
    const filter = (query.filter || 'pending') as ReviewQueueFilter;
    // docs/API.md 的队列筛选 + 审核状态直筛（kb-schema 均支持）
    const allowed = new Set([
      'pending',
      'low-confidence',
      'missing-desc',
      'missing-default',
      'unknown-type',
      'all',
      'unreviewed',
      'approved',
      'edited',
      'deferred',
    ]);
    if (!allowed.has(filter)) {
      throw badRequest(
        `filter 不合法：${filter}（应为 pending/low-confidence/missing-desc/missing-default/unknown-type/all 或 unreviewed/approved/edited/deferred）`
      );
    }
    return kb.reviewQueue(filter, {
      scope: query.scope,
      limit: query.limit,
      offset: query.offset,
    });
  }

  /** 11 列旧格式 TSV（含全部用户覆盖后的合并值；UTF-8 无 BOM / CRLF） */
  kbExportTsv(): string {
    const kb = this.#requireKnowledge();
    return renderFieldsTsv(kb.allFields(), { sort: true });
  }

  kbExportExtended(): KbFile {
    return this.#requireKnowledge().toKbFile();
  }

  kbImportTsv(input: { text?: string; reviewer?: string }): {
    applied: number;
    skipped: number;
    errors: string[];
    summary: string;
  } {
    const kb = this.#requireKnowledge();
    const text = typeof input?.text === 'string' ? input.text : '';
    if (!text.trim()) throw badRequest('需要 text（11 列字段说明 TSV 文本）');
    const parsed = parseFieldOverridesFromTsv(text, kb.allFields(), {
      reviewer: input?.reviewer,
    });
    for (const override of parsed.overrides) {
      const result = kb.applyPatch(override.scope, override.key, {
        desc: override.desc,
        example: override.example,
        defaultValue: override.defaultValue,
        chapter: override.chapter,
        valueType: override.valueType,
        applicability: override.applicability,
        required: override.required,
        requiredNote: override.requiredNote,
        dependencies: override.dependencies,
        confidence: override.confidence,
      });
      persistFieldOverride(this.repos.fieldOverrides, result.override);
    }
    return {
      applied: parsed.applied,
      skipped: parsed.skipped,
      errors: parsed.errors,
      summary: importSummaryText(parsed),
    };
  }

  listBackups(query: { file: FileId | ''; limit: number }): {
    dir: string;
    retainCount: number;
    total: number;
    items: BackupInfo[];
  } {
    const retainCount = this.getSettings().retainCount;
    const service = this.#backupService;
    if (!service) {
      // 未配置备份目录时退化为只读扫描（仍然诚实返回目录内容）
      return listBackupFiles(this.backupDir, retainCount, query.file, query.limit);
    }
    const all = service.listBackups({ file: query.file || null });
    return {
      dir: service.backupDir,
      retainCount,
      total: all.length,
      items: all.slice(0, Math.max(1, Math.trunc(query.limit))),
    };
  }

  /** 手动备份当前 ini，并按保留份数清理旧备份；记录 backup_history */
  createBackup(input: { file: FileId; note?: string }): BackupInfo {
    const file = input?.file;
    if (file !== 'rulesmo' && file !== 'artmo') throw badRequest('file 必须是 rulesmo 或 artmo');
    if (!this.gameRoot) throw notReady('手动备份（未找到游戏根目录，无法定位 ini 文件）');
    const targetPath = path.join(this.gameRoot, `${file}.ini`);
    if (!existsSync(targetPath)) {
      throw new AppError('NOT_FOUND', `找不到要备份的文件：${targetPath}`, { path: targetPath });
    }
    const service = this.backupService;
    const info = service.backupFile(targetPath, { kind: 'manual', note: input.note ?? '' });
    let pruned = 0;
    try {
      pruned = service.prune();
    } catch {
      /* 清理失败不影响备份结果 */
    }
    let sha256 = '';
    try {
      sha256 = createHash('sha256').update(readFileSync(info.path)).digest('hex');
    } catch {
      /* ignore */
    }
    this.repos.backups.insert({
      file,
      path: info.path,
      bytes: info.bytes,
      reason: info.reason || input.note || '手动备份',
      sha256,
    });
    if (pruned > 0) this.warnings.push(`已清理 ${pruned} 个超过保留份数的旧备份。`);
    return info;
  }

  importInspect(input: { path: string }): ImportInspect {
    const sourcePath = String(input?.path ?? '').trim();
    if (!sourcePath) throw badRequest('需要 path 参数');
    return this.#requireImportService().inspect(sourcePath);
  }

  /** 导入 INI：备份当前（-导入前_）→ 原子覆盖 → 7 列日志 → 重载；记录 import_history */
  async importExecute(input: {
    path: string;
    target: FileId;
    expectedSha?: Partial<Record<FileId, string>> | null;
  }): Promise<{ files: FileStat[]; backup: BackupInfo | null; detectedFile: FileId; warnings: string[] }> {
    const sourcePath = String(input?.path ?? '').trim();
    if (!sourcePath) throw badRequest('需要 path 参数');
    const target = input?.target;
    if (target !== 'rulesmo' && target !== 'artmo') throw badRequest('target 必须是 rulesmo 或 artmo');
    const service = this.#requireImportService();
    const store = this.#requireStore();
    const shaBefore = store.sha256(target);
    this.#changeLog?.setSource('import');
    try {
      const result = service.execute({
        path: sourcePath,
        target,
        expectedSha: input?.expectedSha ?? null,
      });
      const shaAfter = store.sha256(target);
      this.repos.imports.insert({
        sourcePath: path.resolve(sourcePath),
        targetFile: target,
        backupPath: result.backup?.path ?? '',
        shaBefore,
        shaAfter,
        note: '导入 INI',
      });
      if (result.backup) {
        this.repos.backups.insert({
          file: target,
          path: result.backup.path,
          bytes: result.backup.bytes,
          reason: result.backup.reason,
          sha256: '',
        });
      }
      return {
        files: result.files,
        backup: result.backup,
        detectedFile: result.detectedFile,
        warnings: result.warnings,
      };
    } finally {
      this.#changeLog?.setSource('save');
    }
  }

  /** 回滚为原版：备份当前（-回滚前_）→ 覆盖 → 日志 → 重载；记录 backup_history */
  async restore(input: { file: FileId | 'both' }): Promise<{
    files: FileStat[];
    backups: BackupInfo[];
    warnings: string[];
  }> {
    const target = input?.file;
    if (target !== 'rulesmo' && target !== 'artmo' && target !== 'both') {
      throw badRequest("file 必须是 rulesmo / artmo / 'both'");
    }
    const service = this.#requireRestoreService();
    this.#changeLog?.setSource('restore');
    try {
      const result = service.execute({ file: target, expectedSha: null });
      for (const backup of result.backups) {
        let sha256 = '';
        try {
          sha256 = createHash('sha256').update(readFileSync(backup.path)).digest('hex');
        } catch {
          /* ignore */
        }
        this.repos.backups.insert({
          file: backup.file,
          path: backup.path,
          bytes: backup.bytes,
          reason: backup.reason,
          sha256,
        });
      }
      return { files: result.files, backups: result.backups, warnings: result.warnings };
    } finally {
      this.#changeLog?.setSource('save');
    }
  }

  // ---------------------------------------------------------- 图标工坊（v2.2）

  #requireIconService(): IconService {
    if (!this.#iconService) {
      throw notReady('图标工坊（src/icon/IconService.ts；需要已加载的 ini 与配置好的备份目录）');
    }
    return this.#iconService;
  }

  /** 图标库：文件 + ini 引用 + CSF 概要 */
  iconCatalog(): IconCatalog {
    return this.#requireIconService().catalog();
  }

  /** PCX 图标转 PNG（浏览器预览用） */
  iconImagePng(name: string, scale = 1): Buffer {
    const png = this.#requireIconService().imagePng(name, scale);
    if (!png) throw notFound(`图标不存在：${name || '（空）'}`, { name });
    return png;
  }

  /** CSF 字符串表搜索（只读） */
  iconCsfSearch(query: string, limit = 200, offset = 0): CsfSearchResult {
    return this.#requireIconService().csfSearch(query, limit, offset);
  }

  /** 目标段解析（rulesmo 单位 / 超武） */
  iconTarget(section: string): IconTarget {
    if (typeof section !== 'string' || !section.trim()) throw badRequest('section 不能为空');
    return this.#requireIconService().target(section.trim());
  }

  /** 图标保存计划（不写盘） */
  iconPreview(body: unknown): IconPlan {
    if (body == null || typeof body !== 'object' || Array.isArray(body)) throw badRequest('请求体必须是 JSON 对象');
    return this.#requireIconService().plan(body as IconPlanRequest);
  }

  /** 图标保存：写 PCX / CSF / ini；写前备份，失败回滚；成功记录历史 */
  iconSave(body: unknown): IconSaveResult {
    if (body == null || typeof body !== 'object' || Array.isArray(body)) throw badRequest('请求体必须是 JSON 对象');
    const service = this.#requireIconService();
    this.#changeLog?.setSource('icon');
    let result: IconSaveResult;
    try {
      result = service.save(body as IconPlanRequest);
    } finally {
      this.#changeLog?.setSource('save');
    }
    // 记录备份历史到 SQLite（ini 字段变化由 MirroredChangeLog 记录；CSF/PCX 不写 7 列日志）
    try {
      for (const backup of result.backups) {
        let sha = '';
        try {
          sha = createHash('sha256').update(readFileSync(backup.path)).digest('hex');
        } catch {
          /* ignore */
        }
        this.repos.backups.insert({
          file: backup.file,
          path: backup.path,
          bytes: backup.bytes,
          reason: backup.reason,
          sha256: sha,
        });
      }
    } catch (err) {
      this.warnings.push(`图标操作历史记录失败：${(err as Error).message}`);
    }
    // v1.10：登记为「自建内容」中的自建图标（保存回滚快照，供删除时恢复）
    if (result.createdIcon) {
      try {
        this.repos.createdIcons.removeByTarget(result.createdIcon.targetFile, result.createdIcon.targetSection, result.createdIcon.kind);
        const id = this.repos.createdIcons.insert(result.createdIcon);
        result.createdIcon.id = id;
        result.warnings.push(`已在「自建内容」登记自建图标：${result.createdIcon.pcx} → ${result.createdIcon.targetSection}`);
      } catch (err) {
        result.warnings.push(`自建图标登记失败（图标已写入）：${(err as Error).message}`);
      }
    }
    return result;
  }

  close(): void {
    this.db.close();
  }
}

// ============================================================
// 备份目录只读扫描（v1 命名兼容）
// ============================================================

/** 与 BackupService 保持一致的备份文件名识别（只列程序生成的备份） */
const BACKUP_NAME_PATTERN = /^\d{8}-\d{6}(-\d{3})?(-\d+)?(?:[-_][^\\/]*?)?_(?:rulesmo|artmo)\.ini$/i;

/** 扫描备份目录（只读）：返回倒序 BackupInfo 列表与总数 */
export function listBackupFiles(
  dir: string,
  retainCount: number,
  file: FileId | '',
  limit: number
): { dir: string; retainCount: number; total: number; items: BackupInfo[] } {
  const empty = { dir, retainCount, total: 0, items: [] as BackupInfo[] };
  if (!dir || !existsSync(dir)) return empty;
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.ini'));
  } catch {
    return empty;
  }
  const items: BackupInfo[] = [];
  for (const name of names) {
    const fullPath = path.join(dir, name);
    let stat;
    try {
      stat = statSync(fullPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (!BACKUP_NAME_PATTERN.test(name)) continue;
    const detectedFile: FileId | null = /rulesmo\.ini$/i.test(name)
      ? 'rulesmo'
      : /artmo\.ini$/i.test(name)
        ? 'artmo'
        : null;
    if (file && detectedFile !== file) continue;
    const base = name.replace(/_(rulesmo|artmo)\.ini$/i, '');
    let reason = '自动备份';
    if (/-导入前$/.test(base)) reason = '导入前';
    else if (/-回滚前$/.test(base)) reason = '回滚前';
    else {
      const withReason = /^\d{8}-\d{6}(?:-\d{3})?(?:-\d+)?_(.+)$/.exec(base);
      if (withReason) reason = withReason[1];
    }
    items.push({
      name,
      path: fullPath,
      bytes: stat.size,
      mtime: stat.mtime.toISOString(),
      reason,
      file: detectedFile,
    });
  }
  items.sort((a, b) => (a.mtime < b.mtime ? 1 : a.mtime > b.mtime ? -1 : 0));
  const total = items.length;
  const limited = Math.max(1, Math.trunc(limit));
  return { dir, retainCount, total, items: items.slice(0, limited) };
}
