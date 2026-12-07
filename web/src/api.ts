/**
 * HTTP API 封装。
 *
 * 契约唯一来源：docs/API.md。统一响应 { ok:true, data } / { ok:false, error:{code,message,details} }。
 * 所有失败都抛 ApiError（含中文可读 message），并由全局错误处理器（main.ts 注册）弹 Toast/状态条；
 * 调用方需要自行处理时传 { silent: true }。
 */
import type {
  ApiErrorCode,
  ApiResult,
  BackupsResult,
  BackupInfo,
  CameoAssetImportRequest,
  CameoAssetKind,
  CameoAssetsStatus,
  ChangeLogResult,
  CloneExecuteResult,
  CloneOptionsData,
  ClonePreview,
  CloneRequest,
  CreatedLinkUpdateResult,
  CreatedLinksResult,
  CreatedDeleteRequest,
  CreatedDeleteResult,
  CreatedResult,
  FileId,
  IconCatalog,
  IconCsfResult,
  IconPlan,
  IconPreviewRequest,
  IconSaveResult,
  IconTarget,
  ImportExecuteResult,
  ImportInspect,
  ImportTsvResult,
  KbField,
  KbFieldDetail,
  KbFieldsResult,
  KbStats,
  Meta,
  PreviewResult,
  RefsResult,
  ReloadResult,
  RestoreResult,
  ReviewQueueFilter,
  ReviewQueueResult,
  SaveChange,
  SaveResult,
  SearchResult,
  SectionType,
  SectionView,
  Settings,
  StarsResult,
  StarUpdateResult,
  UiState,
  ApiErrorShape,
} from './types.js';

export class ApiError extends Error {
  code: ApiErrorCode;
  details: unknown;
  status: number;
  constructor(error: ApiErrorShape, status = 0) {
    super(error.message || '接口调用失败');
    this.name = 'ApiError';
    this.code = error.code;
    this.details = error.details;
    this.status = status;
  }

  /** 是否属于「文件被外部修改」冲突 */
  get isStale(): boolean {
    return this.code === 'STALE_FILE';
  }
}

export interface RequestOptions {
  /** 不触发全局错误提示 */
  silent?: boolean;
  /** 超时毫秒（默认 20 秒；保存/导入用更长） */
  timeout?: number;
  signal?: AbortSignal;
}

type ErrorHandler = (error: ApiError) => void;

let globalErrorHandler: ErrorHandler | null = null;

/** 注册全局错误处理（main.ts 用于 Toast + 状态条）。 */
export function setApiErrorHandler(handler: ErrorHandler | null): void {
  globalErrorHandler = handler;
}

const DEFAULT_TIMEOUT = 20_000;
const LONG_TIMEOUT = 90_000;
const API_BASE = '/api';

function buildQuery(params: Record<string, unknown> | undefined): string {
  if (!params) return '';
  const search = new URLSearchParams();
  for (const key of Object.keys(params)) {
    const value = params[key];
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      search.set(key, value.join(','));
    } else if (typeof value === 'boolean') {
      search.set(key, value ? '1' : '0');
    } else {
      search.set(key, String(value));
    }
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

async function http<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, options?: RequestOptions): Promise<T> {
  const timeout = options?.timeout ?? DEFAULT_TIMEOUT;
  const controller = new AbortController();
  let timedOut = false;
  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeout);
  const external = options?.signal;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }

  const init: RequestInit = {
    method,
    headers: { Accept: 'application/json' },
    signal: controller.signal,
    cache: 'no-store',
  };
  if (body !== undefined) {
    init.headers = { Accept: 'application/json', 'Content-Type': 'application/json; charset=utf-8' };
    init.body = JSON.stringify(body);
  }

  let response: Response;
  try {
    response = await fetch(API_BASE + path, init);
  } catch (error) {
    window.clearTimeout(timer);
    if (external) external.removeEventListener('abort', onExternalAbort);
    const aborted = (error as { name?: string } | null)?.name === 'AbortError';
    const shape: ApiErrorShape = aborted
      ? timedOut
        ? { code: 'TIMEOUT', message: `请求超时（${Math.round(timeout / 1000)} 秒）：${path}` }
        : { code: 'NETWORK_ERROR', message: '请求已取消' }
      : {
          code: 'NETWORK_ERROR',
          message: '无法连接本地服务。请确认已运行 启动.bat（或 node src/server/main.ts），然后刷新页面。',
        };
    const apiError = new ApiError(shape);
    if (!options?.silent && globalErrorHandler && shape.code !== 'NETWORK_ERROR') globalErrorHandler(apiError);
    throw apiError;
  }
  window.clearTimeout(timer);
  if (external) external.removeEventListener('abort', onExternalAbort);

  const text = await response.text();
  let envelope: ApiResult<T> | null = null;
  if (text) {
    try {
      envelope = JSON.parse(text) as ApiResult<T>;
    } catch {
      envelope = null;
    }
  }

  if (!envelope || typeof envelope !== 'object' || !('ok' in envelope)) {
    const shape: ApiErrorShape = {
      code: response.status === 404 ? 'NOT_FOUND' : 'BAD_RESPONSE',
      message:
        response.status === 404
          ? `接口不存在：${path}（后端可能尚未实现该路由）`
          : `服务返回了无法解析的响应（HTTP ${response.status}）`,
      details: text.slice(0, 500),
    };
    const apiError = new ApiError(shape, response.status);
    if (!options?.silent && globalErrorHandler) globalErrorHandler(apiError);
    throw apiError;
  }

  if (envelope.ok === true) return envelope.data;

  const apiError = new ApiError(envelope.error || { code: 'INTERNAL', message: `请求失败（HTTP ${response.status}）` }, response.status);
  if (!options?.silent && globalErrorHandler) globalErrorHandler(apiError);
  throw apiError;
}

/** 下载文本响应（TSV 导出等）。 */
async function httpText(path: string, options?: RequestOptions): Promise<string> {
  const timeout = options?.timeout ?? DEFAULT_TIMEOUT;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(API_BASE + path, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) {
      const text = await response.text();
      let message = `导出失败（HTTP ${response.status}）`;
      try {
        const parsed = JSON.parse(text) as ApiResult<unknown>;
        if (parsed && parsed.ok === false && parsed.error) message = parsed.error.message;
      } catch {
        /* 非 JSON 错误体 */
      }
      const apiError = new ApiError({ code: 'INTERNAL', message }, response.status);
      if (!options?.silent && globalErrorHandler) globalErrorHandler(apiError);
      throw apiError;
    }
    return await response.text();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const apiError = new ApiError({ code: 'NETWORK_ERROR', message: '导出请求失败，请检查本地服务是否运行。' });
    if (!options?.silent && globalErrorHandler) globalErrorHandler(apiError);
    throw apiError;
  } finally {
    window.clearTimeout(timer);
  }
}

/* ============================ 具体接口 ============================ */

function enc(value: string): string {
  return encodeURIComponent(value);
}

export const api = {
  /* 健康 / 元信息 / 设置 / 界面记忆 / 星标 */
  health(options?: RequestOptions) {
    return http<{ ok: boolean; version: string; node: string; uptimeMs: number }>('GET', '/health', undefined, options);
  },
  meta(options?: RequestOptions) {
    return http<Meta>('GET', '/meta', undefined, options);
  },
  settings(options?: RequestOptions) {
    return http<Settings>('GET', '/settings', undefined, options);
  },
  updateSettings(patch: Partial<Settings>, options?: RequestOptions) {
    return http<Settings>('PUT', '/settings', patch, options);
  },
  uiState(options?: RequestOptions) {
    return http<Record<string, unknown>>('GET', '/ui-state', undefined, options);
  },
  saveUiState(state: UiState, options?: RequestOptions) {
    return http<{ saved: boolean }>('PUT', '/ui-state', state, { ...options, silent: options?.silent ?? true });
  },
  stars(options?: RequestOptions) {
    return http<StarsResult>('GET', '/stars', undefined, options);
  },
  setStar(file: FileId, name: string, starred: boolean, options?: RequestOptions) {
    return http<StarUpdateResult>('PUT', '/stars', { file, name, starred }, options);
  },

  /* 搜索 / 段 / 引用 */
  search(
    params: { q?: string; types?: SectionType[]; limit?: number; offset?: number; starredOnly?: boolean },
    options?: RequestOptions
  ) {
    return http<SearchResult>('GET', '/search' + buildQuery(params), undefined, options);
  },
  section(file: FileId, name: string, options?: RequestOptions) {
    return http<SectionView>('GET', `/sections/${enc(file)}/${enc(name)}`, undefined, options);
  },
  sectionRaw(file: FileId, name: string, options?: RequestOptions) {
    return http<{ raw: string }>('GET', `/sections/${enc(file)}/${enc(name)}/raw`, undefined, options);
  },
  created(options?: RequestOptions) {
    return http<CreatedResult>('GET', '/created', undefined, options);
  },
  createdLinks(options?: RequestOptions) {
    return http<CreatedLinksResult>('GET', '/created/links', undefined, options);
  },
  /** v1.10：成段/图标删除（后端先回滚图标再级联删除；写盘前自动备份） */
  deleteCreated(body: CreatedDeleteRequest, options?: RequestOptions) {
    return http<CreatedDeleteResult>('POST', '/created/delete', body, { ...options, timeout: options?.timeout ?? LONG_TIMEOUT });
  },
  setCreatedLink(
    child: { file: FileId; name: string },
    parent: { file: FileId; name: string } | null,
    options?: RequestOptions
  ) {
    return http<CreatedLinkUpdateResult>('PUT', '/created/links', { child, parent }, options);
  },
  refs(file: FileId, name: string, options?: RequestOptions) {
    return http<RefsResult>('GET', `/refs/${enc(file)}/${enc(name)}`, undefined, options);
  },
  reload(options?: RequestOptions) {
    return http<ReloadResult>('POST', '/reload', {}, { ...options, timeout: options?.timeout ?? 60_000 });
  },

  /* 预览 / 保存 */
  preview(changes: SaveChange[], newSections?: { file: FileId; raw: string }[], options?: RequestOptions) {
    return http<PreviewResult>('POST', '/preview', { changes, newSections }, options);
  },
  save(changes: SaveChange[], expectedSha: Record<FileId, string>, options?: RequestOptions) {
    return http<SaveResult>('POST', '/save', { changes, expectedSha }, { ...options, timeout: options?.timeout ?? LONG_TIMEOUT });
  },

  /* 克隆 */
  cloneOptions(file: FileId, name: string, options?: RequestOptions) {
    return http<CloneOptionsData>('GET', `/clone/options/${enc(file)}/${enc(name)}`, undefined, options);
  },
  clonePreview(request: CloneRequest, options?: RequestOptions) {
    return http<ClonePreview>('POST', '/clone/preview', request, options);
  },
  cloneExecute(request: CloneRequest, options?: RequestOptions) {
    return http<CloneExecuteResult>('POST', '/clone/execute', request, { ...options, timeout: options?.timeout ?? LONG_TIMEOUT });
  },

  /* 知识库 / 字段词典 / 审核 */
  kbStats(options?: RequestOptions) {
    return http<KbStats>('GET', '/kb/stats', undefined, options);
  },
  kbFields(
    params: {
      q?: string;
      scope?: string;
      type?: string;
      confidence?: string[];
      review?: string;
      limit?: number;
      offset?: number;
    },
    options?: RequestOptions
  ) {
    return http<KbFieldsResult>('GET', '/kb/fields' + buildQuery(params), undefined, options);
  },
  kbField(scope: string, key: string, options?: RequestOptions) {
    return http<KbFieldDetail>('GET', '/kb/field' + buildQuery({ scope, key }), undefined, options);
  },
  kbFieldPatch(
    body: {
      scope: string;
      key: string;
      patch: Record<string, unknown>;
      reviewer?: string;
      note?: string;
    },
    options?: RequestOptions
  ) {
    return http<{ field: KbField; auditId: number }>('POST', '/kb/field', body, options);
  },
  kbFieldRevert(scope: string, key: string, options?: RequestOptions) {
    return http<{ field: KbField }>('POST', '/kb/field/revert', { scope, key }, options);
  },
  kbFieldDecision(
    body: {
      scope: string;
      key: string;
      decision: 'approve' | 'edit' | 'defer';
      patch?: Record<string, unknown>;
      note?: string;
      reviewer?: string;
    },
    options?: RequestOptions
  ) {
    return http<{ field: KbField; auditId: number }>('POST', '/kb/field/decision', body, options);
  },
  reviewQueue(
    params: { filter: ReviewQueueFilter; scope?: string; limit?: number; offset?: number },
    options?: RequestOptions
  ) {
    return http<ReviewQueueResult>('GET', '/kb/review/queue' + buildQuery(params), undefined, options);
  },
  kbImportTsv(text: string, reviewer?: string, options?: RequestOptions) {
    return http<ImportTsvResult>('POST', '/kb/import-tsv', { text, reviewer }, options);
  },
  kbExportTsvText(options?: RequestOptions) {
    return httpText('/kb/export-kb.tsv', options);
  },

  /* 备份 / 导入 / 回滚 */
  backups(file: FileId, limit = 100, options?: RequestOptions) {
    return http<BackupsResult>('GET', '/backups' + buildQuery({ file, limit }), undefined, options);
  },
  createBackup(file: FileId, note?: string, options?: RequestOptions) {
    return http<BackupInfo>('POST', '/backups', { file, note }, options);
  },
  importInspect(path: string, options?: RequestOptions) {
    return http<ImportInspect>('POST', '/import/inspect', { path }, options);
  },
  importExecute(path: string, target: FileId, expectedSha: Record<FileId, string>, options?: RequestOptions) {
    return http<ImportExecuteResult>('POST', '/import/execute', { path, target, expectedSha }, {
      ...options,
      timeout: options?.timeout ?? LONG_TIMEOUT,
    });
  },
  restore(file: FileId | 'both', options?: RequestOptions) {
    return http<RestoreResult>('POST', '/restore', { file }, { ...options, timeout: options?.timeout ?? LONG_TIMEOUT });
  },

  /* 变更日志 */
  log(params: { file?: FileId; limit?: number; offset?: number }, options?: RequestOptions) {
    return http<ChangeLogResult>('GET', '/log' + buildQuery(params), undefined, options);
  },
  logExportTsvText(options?: RequestOptions) {
    return httpText('/log/export.tsv', options);
  },

  /* 图标工坊（v2.2，docs/API.md §10） */
  icons(options?: RequestOptions) {
    return http<IconCatalog>('GET', '/icons', undefined, { ...options, timeout: options?.timeout ?? 60_000 });
  },
  iconCsf(params: { q?: string; limit?: number; offset?: number }, options?: RequestOptions) {
    return http<IconCsfResult>('GET', '/icons/csf' + buildQuery(params), undefined, options);
  },
  iconTarget(file: 'rulesmo', section: string, options?: RequestOptions) {
    return http<IconTarget>('GET', '/icons/target' + buildQuery({ file, section }), undefined, options);
  },
  iconPreview(request: IconPreviewRequest, options?: RequestOptions) {
    return http<IconPlan>('POST', '/icons/preview', request, { ...options, timeout: options?.timeout ?? LONG_TIMEOUT });
  },
  iconSave(request: IconPreviewRequest, options?: RequestOptions) {
    return http<IconSaveResult>('POST', '/icons/save', request, { ...options, timeout: options?.timeout ?? LONG_TIMEOUT });
  },

  /* 字体与角标素材（v2.2.3：不随公开仓库分发，需用户在本机导入） */
  cameoAssets(options?: RequestOptions) {
    return http<CameoAssetsStatus>('GET', '/cameo-assets', undefined, options);
  },
  importCameoAsset(body: CameoAssetImportRequest, options?: RequestOptions) {
    return http<CameoAssetsStatus>('POST', '/cameo-assets/import', body, {
      ...options,
      timeout: options?.timeout ?? LONG_TIMEOUT,
    });
  },
};

/** 图标 PNG 预览地址（可直接用作 img.src；cacheBust 用于文件变化后强制刷新） */
export function iconImageUrl(name: string, scale = 2, cacheBust?: string | number): string {
  const params = new URLSearchParams({ name, scale: String(scale) });
  if (cacheBust !== undefined) params.set('v', String(cacheBust));
  return `${API_BASE}/icons/image?${params.toString()}`;
}

/**
 * 字体/角标素材地址（未导入时接口返回 404）。
 * 默认带 `v=时间戳` 绕过浏览器缓存；导入新素材后也可显式传 cacheBust。
 */
export function cameoAssetUrl(kind: CameoAssetKind, cacheBust?: string | number): string {
  const version = cacheBust === undefined ? Date.now() : cacheBust;
  return `${API_BASE}/cameo-assets/${kind}?v=${encodeURIComponent(String(version))}`;
}

/** 直接下载路由（浏览器原生下载，避免占用内存） */
export const downloadRoutes = {
  kbTsv: `${API_BASE}/kb/export-kb.tsv`,
  logTsv: `${API_BASE}/log/export.tsv`,
  kbJson: `${API_BASE}/kb/export-extended.json`,
};

export type ApiClient = typeof api;
