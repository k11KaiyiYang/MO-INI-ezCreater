/**
 * 图标工坊视图（v2.2）：
 *   - 左栏：缩略图库（ini 引用条目 / PCX 文件两个页签），搜索 + 类型/来源筛选、缩略图、缺失标记、
 *     右键打开对应段 / 用作替换 / 用作注册目标 / 放大预览。
 *   - 右栏双模式：
 *     a) 替换现有图标：只写游戏根同名 .pcx，不改 ini / csf；
 *     b) 注册到单位：选 rulesmo 单位/超武段 → /api/icons/target 解析 ART 段/现有 Cameo/CSF 标签 →
 *        填中英文名/CSF 标签/PCX 文件名/选项 → 预览计划 → 确认写入（PCX + CSF + artmo.ini + rulesmo.ini）。
 *   - 图片：createImageBitmap 解码 → 60×48 canvas 像素化重绘（缩放/重采样/像素块/背景/亮度对比度饱和度），
 *     实时大图预览 + 游戏侧边栏预览；保存前用 /api/icons/preview 返回的量化图核对 8bpp 效果。
 *
 * 契约：docs/API.md §10；写操作全部先 preview 再 save，失败用中文 toast / 弹窗提示。
 */
import type {
  CameoAssetInfo,
  CameoAssetKind,
  CameoAssetsStatus,
  IconCatalog,
  IconCsfItem,
  IconEntry,
  IconFile,
  IconKind,
  IconLabelStrategy,
  IconOptionsPayload,
  IconPlan,
  IconPreviewRequest,
  IconSaveMode,
  IconSaveResult,
  IconTarget,
  SectionType,
  SearchItem,
} from '../types.js';
import { ApiError, api, iconImageUrl } from '../api.js';
import { store } from '../store.js';
import {
  badge,
  button,
  checkbox,
  confirmDialog,
  contextMenu,
  emptyState,
  errorBlock,
  fieldRow,
  fileBadge,
  iconButton,
  infoRow,
  loadingBlock,
  openModal,
  pageHeader,
  panel,
  searchInput,
  segTabs,
  selectBox,
  textArea,
  textInput,
  toast,
  toastError,
  typeBadge,
} from '../components.js';
import type { ViewContext } from '../view.js';
import { clear, copyText, el, fmtBytes, fmtDateTime, fmtNum, icon, shortSha, truncate } from '../dom.js';
import {
  BACKGROUND_PRESETS,
  DEFAULT_ICON_OPTIONS,
  ICON_HEIGHT,
  ICON_WIDTH,
  IconImageRenderer,
  normalizeHexColor,
  type IconCaptionMetrics,
  type IconBackgroundMode,
  type IconFitMode,
  type IconImageOptions,
  type IconPixelBlock,
  type IconRenderResult,
  type IconResample,
} from './icon-image.js';
import { ensureCameoAssets, getCameoAssets, getCameoAssetsError, resetCameoAssets, type CameoAssets } from './cameo-font.js';

/* ============================ 常量 ============================ */

const TARGET_SEARCH_TYPES: SectionType[] = ['building', 'infantry', 'vehicle', 'aircraft', 'superweapon'];
const PCX_NAME_PATTERN = /^[A-Za-z0-9_.-]+\.pcx$/;
/** 列表一次渲染上限（真实数据 600+ 条，避免一次插入过多 DOM；搜索可缩小范围） */
const LIST_RENDER_LIMIT = 200;

const KIND_LABEL: Record<IconKind, string> = {
  CameoPCX: '主图标',
  AltCameoPCX: '备用图标',
  SidebarPCX: '侧边栏',
};

const SOURCE_LABEL: Record<string, string> = {
  root: '游戏根',
  resource: '资源库',
  both: '根+资源',
  missing: '缺失',
};

const FIT_OPTIONS: { id: IconFitMode; label: string }[] = [
  { id: 'contain', label: '完整显示' },
  { id: 'cover', label: '填满裁剪' },
  { id: 'stretch', label: '拉伸铺满' },
];

const RESAMPLE_OPTIONS: { id: IconResample; label: string }[] = [
  { id: 'bilinear', label: '双线性' },
  { id: 'nearest', label: '最近邻' },
];

const BLOCK_OPTIONS: { id: string; label: string }[] = [
  { id: '1', label: '1px' },
  { id: '2', label: '2px' },
  { id: '3', label: '3px' },
  { id: '4', label: '4px' },
];

/* 字体与角标素材：不随公开仓库分发（授权原因），由用户在本机导入 */
interface CameoAssetSpec {
  kind: CameoAssetKind;
  /** 面板标题 */
  title: string;
  /** 简短用途说明 */
  desc: string;
  /** file input 的 accept */
  accept: string;
  /** 中文种类名（提示/toast 用） */
  kindLabel: string;
}

const CAMEO_ASSET_LABEL: Record<CameoAssetKind, string> = {
  'font-ch': '中文点阵字体',
  'font-en': '英文点阵字体',
  badge: '精英角标',
};

const CAMEO_ASSET_SPECS: CameoAssetSpec[] = [
  {
    kind: 'font-ch',
    title: '中文点阵字体 Zpix 9px',
    kindLabel: '中文点阵字体',
    desc: '名称文字中的中文；Zpix（© SolidZORO），商用需购买授权',
    accept: '.bdf,application/octet-stream',
  },
  {
    kind: 'font-en',
    title: '英文点阵字体 Bavaria 8px',
    kindLabel: '英文点阵字体',
    desc: '名称文字中的英文与数字；Bavaria Regular（© 2005 Michael Schmidt）',
    accept: '.bdf,application/octet-stream',
  },
  {
    kind: 'badge',
    title: '精英角标 raiting-sign.png',
    kindLabel: '精英角标',
    desc: '精英化 AltCameo 的 60×48 黄色 V 形角标（带透明通道）',
    accept: '.png,image/png',
  },
];

/** 单文件导入上限（与后端一致：16 MiB） */
const CAMEO_ASSET_MAX_BYTES = 16 * 1024 * 1024;
const CAMEO_ASSET_UPSTREAM = 'https://github.com/iamapig120/ra2-cameo-gen';

/** ArrayBuffer → base64（分块拼接，避免超大数组 spread 导致栈溢出） */
function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunk = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    const slice = bytes.subarray(offset, offset + chunk);
    let part = '';
    for (let i = 0; i < slice.length; i += 1) part += String.fromCharCode(slice[i]);
    binary += part;
  }
  return btoa(binary);
}

/** 目录缓存：切页不重复加载，点刷新或保存成功后更新 */
let catalogCache: IconCatalog | null = null;
/** 目录加载时间戳：用作 /api/icons/image 的 cache-bust（文件更新后强制换图） */
let catalogStamp = 0;

function entryKey(entry: IconEntry): string {
  return `${entry.kind}:${entry.file}:${entry.section}`;
}

function sameEntry(a: IconEntry | null, b: IconEntry | null): boolean {
  return !!a && !!b && entryKey(a) === entryKey(b);
}

function isPcxName(value: string): boolean {
  return PCX_NAME_PATTERN.test(value.trim());
}

/** 主 PCX 文件名 → AltCameo 文件名（与后端派生规则一致：xxxicon.pcx → xxxuico.pcx） */
function deriveAltPcxName(mainName: string): string {
  const name = String(mainName || '').trim();
  if (/icon\.pcx$/i.test(name)) return name.replace(/icon\.pcx$/i, 'uico.pcx');
  if (/\.pcx$/i.test(name)) return name.replace(/\.pcx$/i, 'uico.pcx');
  return name;
}

function baseName(path: string): string {
  const parts = String(path || '').replace(/\\/g, '/').split('/');
  return parts[parts.length - 1] || path;
}

function pngDataUrl(base64: string): string {
  return base64 ? `data:image/png;base64,${base64}` : '';
}

/* ============================ 视图 ============================ */

class IconsView {
  private host: HTMLElement;
  private dispose: (fn: () => void) => void;

  private catalog: IconCatalog | null = catalogCache;
  private catalogLoading = false;
  private catalogError = '';

  /* 左栏筛选 */
  private libTab: 'entries' | 'files' = 'entries';
  private libQuery = '';
  private libSource = '';
  private libKind = '';
  private libType = '';
  private selectedEntry: IconEntry | null = null;
  private selectedFile: IconFile | null = null;

  /* 右栏 */
  private mode: IconSaveMode = 'replace';
  private replacePcx = '';

  private targetQuery = '';
  private targetResults: SearchItem[] = [];
  private targetSearching = false;
  private targetSearchHint = '';
  private target: IconTarget | null = null;
  private targetError = '';
  private targetLoading = false;

  private names: { cn: string; en: string; csfLabel: string; labelStrategy: IconLabelStrategy } = {
    cn: '',
    en: '',
    csfLabel: '',
    labelStrategy: 'new',
  };
  private registerOptions: Required<IconOptionsPayload> = {
    writePcx: true,
    writeCsf: true,
    updateArtmo: true,
    updateRulesmo: true,
    createArtSection: false,
    altCameo: false,
  };
  private pcxName = '';
  private altPcxName = '';
  private csfTextHint = '';

  /* 图片 */
  private renderer = new IconImageRenderer();
  private imageOptions: IconImageOptions = { ...DEFAULT_ICON_OPTIONS };
  private rendered: IconRenderResult | null = null;
  /** 精英图（文字 + 角标）；未勾选角标时为空 */
  private eliteRendered: IconRenderResult | null = null;
  /** 底部名称文字：默认开启并跟随中文名，用户手改后停止跟随 */
  private caption: { enabled: boolean; text: string; followCn: boolean } = { enabled: true, text: '', followCn: true };
  /** 精英化：同时生成 AltCameoPCX（注册模式可用） */
  private elite = false;
  private imageError = '';
  /** 真实点阵字体 + 精英角标资源（cameo-font.ts 加载） */
  private cameoAssets: CameoAssets | null = null;
  private cameoStatus: 'idle' | 'loading' | 'missing' | 'ready' | 'error' = 'idle';
  private cameoError = '';
  /** /api/cameo-assets 返回的素材状态（旧后端/请求失败时为 null） */
  private cameoAssetsStatus: CameoAssetsStatus | null = null;
  /** 正在导入的素材种类；null = 空闲 */
  private cameoImportBusy: CameoAssetKind | null = null;
  private cameoImportError = '';

  /* 计划 / 保存 */
  private plan: IconPlan | null = null;
  private planRequest: IconPreviewRequest | null = null;
  private planBusy = false;
  private planError = '';
  private saveBusy = false;
  private saveResult: IconSaveResult | null = null;
  /** 保存结果里用于「打开目标段」的目标注册名（保存成功后 plan 已清空） */
  private saveResultTarget = '';

  /* DOM 引用 */
  private layoutHost!: HTMLElement;
  private listHost!: HTMLElement;
  private listFoot!: HTMLElement;
  private statsHost!: HTMLElement;
  private editorHost!: HTMLElement;
  private searchHost!: HTMLElement;
  private filtersHost!: HTMLElement;
  private tabsHost!: HTMLElement;
  private imgRefs: {
    bigImg: HTMLImageElement;
    bigPlaceholder: HTMLElement;
    sidebarImg: HTMLImageElement;
    metaText: HTMLElement;
    paletteText: HTMLElement;
    cnText: HTMLElement;
    enText: HTMLElement;
    eliteImg?: HTMLImageElement;
    captionHint?: HTMLElement;
  } | null = null;
  private libSearchTimer = 0;
  private targetSearchTimer = 0;
  private csfLookupTimer = 0;

  constructor(ctx: ViewContext) {
    this.host = ctx.host;
    this.dispose = ctx.onDispose;
  }

  mount(): void {
    clear(this.host);
    this.host.classList.add('icons-view-host');
    this.buildLayout();
    this.dispose(store.registerUiProvider(() => ({ icons: { mode: this.mode, libTab: this.libTab } })));
    void this.loadCatalog(this.catalog === null);
    void this.loadCameoAssets();
  }

  /* ============================ 真实点阵字体资产（cameo-font.ts） ============================ */

  private async loadCameoAssets(): Promise<void> {
    this.cameoError = '';
    this.cameoImportError = '';
    this.cameoStatus = 'loading';
    this.refreshCameoFontStatus();
    this.refreshCameoAssetsPanel();
    // 先读取素材状态：未导入时不要强行 fetch 文件（否则控制台会出现无意义的 404）
    let status: CameoAssetsStatus | null = null;
    try {
      status = await api.cameoAssets({ silent: true });
    } catch {
      status = null; // 旧后端没有该接口时回退为直接加载文件
    }
    this.cameoAssetsStatus = status;
    if (status && !status.ready) {
      this.cameoAssets = null;
      this.cameoStatus = 'missing';
      this.refreshCameoFontStatus();
      this.refreshCameoAssetsPanel();
      this.updateCaptionHint();
      this.redrawImage();
      return;
    }
    const cached = getCameoAssets();
    if (cached) {
      this.cameoAssets = cached;
      this.cameoStatus = 'ready';
      this.refreshCameoFontStatus();
      this.refreshCameoAssetsPanel();
      this.updateCaptionHint();
      this.redrawImage();
      return;
    }
    try {
      const assets = await ensureCameoAssets();
      this.cameoAssets = assets;
      this.cameoStatus = 'ready';
      store.setStatus('ok', `图标工坊：点阵字体已加载（中文 Zpix 9px / 英文 Bavaria 8px）`);
    } catch (error) {
      this.cameoAssets = null;
      this.cameoStatus = 'error';
      this.cameoError = getCameoAssetsError() || (error instanceof Error ? error.message : String(error));
      store.setStatus('warn', `图标工坊：点阵字体加载失败（不影响图片编辑与保存）：${this.cameoError}`);
    }
    this.refreshCameoFontStatus();
    this.refreshCameoAssetsPanel();
    this.updateCaptionHint();
    this.redrawImage();
  }

  /** 更新名称文字字体状态行（data-role="caption-font-status"） */
  private refreshCameoFontStatus(): void {
    for (const node of Array.from(this.editorHost?.querySelectorAll<HTMLElement>('[data-role="caption-font-status"]') || [])) {
      node.classList.remove('is-loading', 'is-ready', 'is-error', 'is-missing');
      if (this.cameoStatus === 'ready') {
        node.textContent = '点阵字体已加载（中文 Zpix 9px / 英文 Bavaria 8px）';
        node.classList.add('is-ready');
      } else if (this.cameoStatus === 'missing') {
        node.textContent = '素材尚未导入：请在下方「字体与角标素材」面板导入点阵字体与精英角标';
        node.classList.add('is-missing');
      } else if (this.cameoStatus === 'error') {
        node.textContent = `点阵字体加载失败：${this.cameoError}（名称文字与精英角标暂不可预览，不影响图片编辑与保存）`;
        node.classList.add('is-error');
      } else {
        node.textContent = '点阵字体加载中…（中文 Zpix 9px / 英文 Bavaria 8px）';
        node.classList.add('is-loading');
      }
    }
  }

  /* ============================ 字体与角标素材面板 ============================ */

  private cameoAssetInfo(kind: CameoAssetKind): CameoAssetInfo | null {
    return this.cameoAssetsStatus?.assets.find((item) => item && item.kind === kind) || null;
  }

  private isCameoAssetLegacy(kind: CameoAssetKind): boolean {
    const info = this.cameoAssetInfo(kind);
    if (info?.source === 'legacy') return true;
    return Boolean(this.cameoAssetsStatus?.legacy?.includes(kind));
  }

  private cameoAssetsStatusText(): string {
    if (this.cameoStatus === 'loading') return '正在检查素材状态…';
    const status = this.cameoAssetsStatus;
    if (this.cameoStatus === 'ready') {
      return '素材已就绪：名称文字与精英角标均可预览（仍可重新导入覆盖）。';
    }
    if (status && !status.ready) {
      const missing = (status.missing || []).map((kind) => CAMEO_ASSET_LABEL[kind as CameoAssetKind] || kind).join('、');
      const legacy = (status.legacy || []).length
        ? `；检测到开发机本地副本：${status.legacy
            .map((kind) => CAMEO_ASSET_LABEL[kind as CameoAssetKind] || kind)
            .join('、')}（未随仓库分发）`
        : '';
      return `尚未导入：${missing || '字体/角标素材'}。素材因授权原因不随本仓库分发，请从上游下载后在此导入。${legacy}`;
    }
    if (this.cameoStatus === 'error') return `读取素材失败：${this.cameoError || '未知错误'}`;
    if (this.cameoStatus === 'missing') return '尚未导入字体/角标素材。';
    return '素材状态未知。';
  }

  private buildCameoAssetsPanel(): HTMLElement {
    const wrap = el('div', { class: 'icon-cameo-assets-box', dataset: { role: 'cameo-assets-panel' } });
    wrap.appendChild(el('h3', { class: 'field-table-title icon-cameo-assets-title' }, '字体与角标素材'));
    wrap.appendChild(
      el(
        'p',
        { class: 'icon-cameo-assets-desc dim' },
        '点阵字体与精英角标涉及第三方授权，不随公开仓库分发；请在本机导入后使用（不会自动下载，也不会写入游戏文件）。'
      )
    );
    wrap.appendChild(
      el(
        'div',
        {
          class: `icon-cameo-assets-status${
            this.cameoStatus === 'ready' ? ' is-ready' : this.cameoStatus === 'missing' ? ' is-missing' : ''
          }`,
          dataset: { role: 'cameo-assets-status' },
        },
        this.cameoAssetsStatusText()
      )
    );
    const list = el('div', { class: 'icon-cameo-assets-list' });
    for (const spec of CAMEO_ASSET_SPECS) list.appendChild(this.buildCameoAssetItem(spec));
    wrap.appendChild(list);
    wrap.appendChild(
      el(
        'p',
        { class: 'warn-text icon-cameo-assets-error', dataset: { role: 'cameo-import-error' }, hidden: !this.cameoImportError },
        this.cameoImportError ? `上次导入失败：${this.cameoImportError}` : ''
      )
    );
    wrap.appendChild(
      el(
        'div',
        { class: 'icon-cameo-assets-hint dim' },
        el('div', {}, '上游素材：ra2-cameo-gen（AGPL-3.0，仅本地使用）'),
        el(
          'div',
          { class: 'icon-cameo-assets-links' },
          el('a', {
            attrs: { href: CAMEO_ASSET_UPSTREAM, target: '_blank', rel: 'noopener noreferrer' },
            text: 'github.com/iamapig120/ra2-cameo-gen',
          }),
          el('span', {}, ' · public/zpix-9.bdf · public/zpix-8.bdf · public/raiting-sign.png')
        ),
        el('div', {}, 'Zpix（© SolidZORO）商用需向作者购买授权；Bavaria Regular（© 2005 Michael Schmidt）；角标请遵守上游项目许可。'),
        el('div', {}, '导入的素材只保存在本机（可随时重新导入覆盖）；公开仓库不提交这些文件。')
      )
    );
    return wrap;
  }

  private buildCameoAssetItem(spec: CameoAssetSpec): HTMLElement {
    const info = this.cameoAssetInfo(spec.kind);
    const legacy = this.isCameoAssetLegacy(spec.kind);
    const stateClass = legacy ? 'is-legacy' : info ? 'is-imported' : 'is-missing';
    const stateText = legacy ? '开发机本地副本（未随仓库分发）' : info ? '已导入' : '未导入';
    const item = el('div', { class: 'icon-cameo-asset-item', dataset: { role: 'cameo-asset-item', kind: spec.kind } });
    item.appendChild(
      el(
        'div',
        { class: 'icon-cameo-asset-head' },
        el('div', { class: 'icon-cameo-asset-name' }, spec.title),
        el('span', { class: `icon-cameo-asset-state ${stateClass}`, dataset: { role: 'cameo-asset-state' } }, stateText)
      )
    );
    item.appendChild(el('div', { class: 'icon-cameo-asset-desc dim' }, spec.desc));
    item.appendChild(
      el(
        'div',
        { class: 'icon-cameo-asset-meta dim' },
        info
          ? `${info.originalName || info.fileName} · ${fmtBytes(info.bytes)}${
              info.importedAt ? ` · ${fmtDateTime(info.importedAt)}` : ''
            }`
          : '尚未导入'
      )
    );
    const input = el('input', {
      type: 'file',
      accept: spec.accept,
      class: 'icon-cameo-asset-file',
      dataset: { role: 'cameo-asset-input', kind: spec.kind },
      attrs: { 'aria-label': `导入${spec.kindLabel}` },
    });
    input.hidden = true;
    input.addEventListener('change', () => {
      const file = input.files && input.files[0];
      input.value = '';
      if (file) void this.importCameoAssetFile(spec, file);
    });
    const uploadBtn = button(this.cameoImportBusy === spec.kind ? '导入中…' : info ? '重新导入' : '选择并导入', {
      kind: 'soft',
      icon: 'upload',
      sm: true,
      disabled: this.cameoImportBusy !== null,
      title: `选择本机的${spec.kindLabel}文件导入（仅保存在本机）`,
      onClick: () => input.click(),
    });
    uploadBtn.dataset.role = 'cameo-asset-import';
    uploadBtn.dataset.kind = spec.kind;
    item.appendChild(el('div', { class: 'icon-cameo-asset-actions' }, uploadBtn, input));
    return item;
  }

  /** 局部刷新素材面板（不重建编辑器，避免导入过程中丢失输入焦点） */
  private refreshCameoAssetsPanel(): void {
    const panel = this.editorHost?.querySelector<HTMLElement>('[data-role="cameo-assets-panel"]');
    if (!panel) return;
    const statusNode = panel.querySelector<HTMLElement>('[data-role="cameo-assets-status"]');
    if (statusNode) {
      statusNode.textContent = this.cameoAssetsStatusText();
      statusNode.classList.toggle('is-ready', this.cameoStatus === 'ready');
      statusNode.classList.toggle('is-missing', this.cameoStatus === 'missing' || this.cameoStatus === 'error');
    }
    const errorNode = panel.querySelector<HTMLElement>('[data-role="cameo-import-error"]');
    if (errorNode) {
      errorNode.textContent = this.cameoImportError ? `上次导入失败：${this.cameoImportError}` : '';
      errorNode.hidden = !this.cameoImportError;
    }
    for (const item of Array.from(panel.querySelectorAll<HTMLElement>('[data-role="cameo-asset-item"]'))) {
      const kind = item.dataset.kind as CameoAssetKind | undefined;
      if (!kind) continue;
      const info = this.cameoAssetInfo(kind);
      const legacy = this.isCameoAssetLegacy(kind);
      const stateNode = item.querySelector<HTMLElement>('[data-role="cameo-asset-state"]');
      if (stateNode) {
        stateNode.textContent = legacy ? '开发机本地副本（未随仓库分发）' : info ? '已导入' : '未导入';
        stateNode.classList.toggle('is-imported', Boolean(info) && !legacy);
        stateNode.classList.toggle('is-legacy', legacy);
        stateNode.classList.toggle('is-missing', !info);
      }
      const metaNode = item.querySelector<HTMLElement>('.icon-cameo-asset-meta');
      if (metaNode) {
        metaNode.textContent = info
          ? `${info.originalName || info.fileName} · ${fmtBytes(info.bytes)}${
              info.importedAt ? ` · ${fmtDateTime(info.importedAt)}` : ''
            }`
          : '尚未导入';
      }
      const importBtn = item.querySelector<HTMLButtonElement>('[data-role="cameo-asset-import"]');
      if (importBtn) {
        const busy = this.cameoImportBusy === kind;
        importBtn.disabled = this.cameoImportBusy !== null;
        importBtn.textContent = busy ? '导入中…' : info ? '重新导入' : '选择并导入';
      }
    }
  }

  private async importCameoAssetFile(spec: CameoAssetSpec, file: File): Promise<void> {
    if (this.cameoImportBusy) return;
    if (file.size > CAMEO_ASSET_MAX_BYTES) {
      toast(`「${spec.kindLabel}」文件过大（${fmtBytes(file.size)}），上限 ${fmtBytes(CAMEO_ASSET_MAX_BYTES)}`, 'warn', 3200);
      return;
    }
    this.cameoImportBusy = spec.kind;
    this.cameoImportError = '';
    this.refreshCameoAssetsPanel();
    store.setStatus('info', `图标工坊：正在导入${spec.kindLabel}（${file.name}）…`);
    try {
      const dataBase64 = arrayBufferToBase64(await file.arrayBuffer());
      const status = await api.importCameoAsset({ kind: spec.kind, fileName: file.name, dataBase64 }, { silent: true });
      this.cameoAssetsStatus = status;
      this.cameoImportBusy = null;
      // 导入后必须清空前端缓存并重新加载，否则仍会使用旧字体/角标
      resetCameoAssets();
      await this.loadCameoAssets();
      this.renderEditor();
      toast(`已导入${spec.kindLabel}：${file.name}`, 'ok', 2600);
      store.setStatus('ok', `图标工坊：${spec.kindLabel}已导入，名称文字/角标已重新加载`);
    } catch (error) {
      this.cameoImportBusy = null;
      this.cameoImportError = error instanceof Error ? error.message : String(error);
      this.refreshCameoAssetsPanel();
      toastError(error, `导入${spec.kindLabel}失败`);
      store.setStatus('warn', `图标工坊：${spec.kindLabel}导入失败（不影响图片编辑与保存）：${this.cameoImportError}`);
    }
  }

  /* ============================ 外壳 ============================ */

  private buildLayout(): void {
    const saved = store.state.ui.icons as { mode?: IconSaveMode; libTab?: 'entries' | 'files' } | undefined;
    if (saved && (saved.mode === 'replace' || saved.mode === 'register')) this.mode = saved.mode;
    if (saved && (saved.libTab === 'entries' || saved.libTab === 'files')) this.libTab = saved.libTab;

    const view = el('div', { class: 'view icons-view' });
    view.appendChild(
      pageHeader(
        '图标工坊',
        '浏览缩略图库、把图片做成 60×48 的 8bpp PCX 图标，并注册到单位/超武的 CameoPCX、AltCameoPCX 或 SidebarPCX。',
        [
          button('刷新图标库', { kind: 'ghost', icon: 'refresh', onClick: () => void this.loadCatalog(true) }),
          button('CSF 标签浏览器', { kind: 'ghost', icon: 'book', onClick: () => this.openCsfBrowser() }),
        ]
      )
    );
    view.appendChild(
      el(
        'div',
        { class: 'icon-safety-banner' },
        icon('shield', 18),
        el(
          'div',
          {},
          el('strong', {}, '写盘提示：'),
          el(
            'span',
            {},
            '「注册到单位」保存会写游戏根 PCX、ra2md.csf、artmo.ini / rulesmo.ini，写前自动备份；CSF 修改失败时会尽量回滚。'
          ),
          el('span', { class: 'dim' }, '「替换现有图标」只覆盖游戏根同名 .pcx，不改 ini / csf。建议先关闭游戏。')
        )
      )
    );

    /* 左栏图标库 */
    const libHeaderActions = el('div', { class: 'panel-actions' });
    this.statsHost = el('div', { class: 'icons-stats' });
    this.searchHost = searchInput('搜索：PCX 文件名 / 段名 / 注册名 / 中英文名', this.libQuery, (value) => {
      this.libQuery = value;
      window.clearTimeout(this.libSearchTimer);
      this.libSearchTimer = window.setTimeout(() => this.renderList(), 160);
    });
    this.tabsHost = el('div', { class: 'icons-list-tabs' });
    this.filtersHost = el('div', { class: 'icons-filters' });
    this.listHost = el('div', { class: 'icons-list scroll', role: 'listbox', 'aria-label': '图标库' });
    this.listFoot = el('div', { class: 'icons-list-foot dim' });
    const library = el(
      'aside',
      { class: 'icons-library panel' },
      el(
        'header',
        { class: 'panel-header' },
        el('h2', { class: 'panel-title' }, '图标库'),
        this.statsHost,
        libHeaderActions
      ),
      el('div', { class: 'icons-library-controls' }, this.searchHost, this.tabsHost, this.filtersHost),
      this.listHost,
      this.listFoot
    );
    libHeaderActions.appendChild(iconButton('refresh', '刷新图标库（重新扫描 PCX 与 ini 引用）', () => void this.loadCatalog(true), { sm: true }));

    this.editorHost = el('section', { class: 'icons-editor' });
    this.layoutHost = el('div', { class: 'icons-layout' }, library, this.editorHost);
    view.appendChild(this.layoutHost);
    this.host.appendChild(view);

    this.buildFilters();
    this.buildListTabs();
    this.renderStats();
    this.renderList();
    this.renderEditor();
  }

  private buildListTabs(): void {
    clear(this.tabsHost);
    this.tabsHost.appendChild(
      segTabs(
        [
          { id: 'entries', label: '图标引用（ini）' },
          { id: 'files', label: 'PCX 文件' },
        ],
        this.libTab,
        (id) => {
          this.libTab = id === 'files' ? 'files' : 'entries';
          this.renderStats();
          this.renderList();
          store.saveUi();
        }
      )
    );
  }

  private buildFilters(): void {
    clear(this.filtersHost);
    if (this.libTab === 'entries') {
      this.filtersHost.appendChild(
        selectBox(
          [
            { value: '', label: '全部类型' },
            { value: 'CameoPCX', label: '主图标 CameoPCX' },
            { value: 'AltCameoPCX', label: '备用图标 AltCameoPCX' },
            { value: 'SidebarPCX', label: '侧边栏 SidebarPCX' },
          ],
          this.libKind,
          (value) => {
            this.libKind = value;
            this.renderList();
          },
          { title: '按图标引用类型筛选', className: 'icons-filter-select' }
        )
      );
      this.filtersHost.appendChild(
        selectBox(
          [
            { value: '', label: '全部段类型' },
            { value: 'vehicle', label: '载具' },
            { value: 'building', label: '建筑' },
            { value: 'infantry', label: '步兵' },
            { value: 'aircraft', label: '飞行器' },
            { value: 'superweapon', label: '超级武器' },
            { value: 'art', label: '模型（artmo）' },
          ],
          this.libType,
          (value) => {
            this.libType = value;
            this.renderList();
          },
          { title: '按段类型筛选', className: 'icons-filter-select' }
        )
      );
    }
    this.filtersHost.appendChild(
      selectBox(
        [
          { value: '', label: '全部来源' },
          { value: 'root', label: '游戏根散装' },
          { value: 'resource', label: '缩略图资源库' },
          ...(this.libTab === 'entries' ? [{ value: 'missing', label: '缺失（无文件）' }] : []),
        ],
        this.libSource,
        (value) => {
          this.libSource = value;
          this.renderList();
        },
        { title: '按 PCX 来源筛选', className: 'icons-filter-select' }
      )
    );
  }

  /* ============================ 数据加载 ============================ */

  private async loadCatalog(force: boolean): Promise<void> {
    if (this.catalogLoading) return;
    if (!force && this.catalog) {
      this.renderStats();
      this.renderList();
      return;
    }
    this.catalogLoading = true;
    this.catalogError = '';
    if (!this.catalog) {
      clear(this.listHost);
      this.listHost.appendChild(loadingBlock('正在扫描图标与 ini 引用…'));
    }
    try {
      const catalog = await api.icons({ silent: true });
      this.catalog = catalog;
      catalogCache = catalog;
      catalogStamp = Date.now();
      this.catalogError = '';
      this.renderStats();
      this.renderList();
      this.renderEditor();
      store.setStatus('ok', `图标库已加载：${fmtNum(catalog.stats?.files ?? 0)} 个 PCX、${fmtNum(catalog.stats?.entries ?? 0)} 个图标引用`);
    } catch (error) {
      this.catalogError = error instanceof Error ? error.message : String(error);
      clear(this.listHost);
      this.listHost.appendChild(
        errorBlock(
          this.catalog
            ? `刷新图标库失败：${this.catalogError}`
            : `图标库加载失败：${this.catalogError}（若后端 /api/icons 尚未实现，请稍后刷新）`,
          () => void this.loadCatalog(true)
        )
      );
      this.listFoot.textContent = '';
    } finally {
      this.catalogLoading = false;
    }
  }

  private renderStats(): void {
    clear(this.statsHost);
    const stats = this.catalog?.stats;
    if (!stats) return;
    const items: { label: string; value: string; title?: string }[] = [
      { label: 'PCX', value: fmtNum(stats.files) },
      { label: '引用', value: fmtNum(stats.entries) },
      { label: '缺失', value: fmtNum(stats.missing), title: 'ini 引用了但 PCX 文件不存在的图标' },
      { label: 'CSF 标签', value: fmtNum(this.catalog?.csf?.labels ?? 0) },
    ];
    for (const item of items) {
      this.statsHost.appendChild(el('span', { class: `icons-stat ${item.label === '缺失' && Number(item.value.replace(/,/g, '')) > 0 ? 'warn' : ''}`.trim(), title: item.title }, `${item.label} ${item.value}`));
    }
  }

  /* ============================ 左栏列表 ============================ */

  private renderList(): void {
    clear(this.listHost);
    this.listFoot.textContent = '';
    if (!this.catalog) {
      if (!this.catalogLoading && this.catalogError) {
        this.listHost.appendChild(errorBlock(this.catalogError, () => void this.loadCatalog(true)));
      } else if (!this.catalogLoading) {
        this.listHost.appendChild(loadingBlock('正在加载图标库…'));
      }
      return;
    }
    const query = this.libQuery.trim().toLowerCase();
    if (this.libTab === 'entries') {
      const filtered = (this.catalog.entries || []).filter((entry) => {
        if (this.libSource === 'missing' && entry.source !== 'missing') return false;
        if (this.libSource && this.libSource !== 'missing' && entry.source !== this.libSource) return false;
        if (this.libKind && entry.kind !== this.libKind) return false;
        if (this.libType && entry.type !== this.libType) return false;
        if (!query) return true;
        return [entry.pcx, entry.section, entry.unit, entry.cn, entry.en, entry.uiname, entry.csfLabel, entry.csfText]
          .join(' ')
          .toLowerCase()
          .includes(query);
      });
      if (filtered.length === 0) {
        this.listHost.appendChild(
          emptyState({ icon: 'image', title: '没有匹配的图标引用', desc: '试试更短的关键词、切换类型/来源筛选，或切到「PCX 文件」页签浏览全部文件。' })
        );
      } else {
        for (const entry of filtered.slice(0, LIST_RENDER_LIMIT)) {
          this.listHost.appendChild(this.buildEntryItem(entry));
        }
        if (filtered.length > LIST_RENDER_LIMIT) {
          this.listHost.appendChild(
            el('p', { class: 'icons-limit-hint dim' }, `已显示前 ${LIST_RENDER_LIMIT} 条；输入关键词可缩小范围（共 ${fmtNum(filtered.length)} 条）。`)
          );
        }
      }
      this.listFoot.textContent = `共 ${fmtNum(filtered.length)} / ${fmtNum(this.catalog.entries.length)} 个图标引用 · 点击选中，右键更多操作`;
      return;
    }

    const files = (this.catalog.files || []).filter((file) => {
      if (this.libSource && this.libSource !== 'missing') {
        if (this.libSource === 'root' && file.source !== 'root' && file.source !== 'both') return false;
        if (this.libSource === 'resource' && file.source !== 'resource' && file.source !== 'both') return false;
      }
      if (!query) return true;
      return file.name.toLowerCase().includes(query);
    });
    if (files.length === 0) {
      this.listHost.appendChild(emptyState({ icon: 'image', title: '没有匹配的 PCX 文件', desc: '调整关键词或来源筛选后再试。' }));
    } else {
      for (const file of files.slice(0, LIST_RENDER_LIMIT)) {
        this.listHost.appendChild(this.buildFileItem(file));
      }
      if (files.length > LIST_RENDER_LIMIT) {
        this.listHost.appendChild(
          el('p', { class: 'icons-limit-hint dim' }, `已显示前 ${LIST_RENDER_LIMIT} 条；输入关键词可缩小范围（共 ${fmtNum(files.length)} 个）。`)
        );
      }
    }
    this.listFoot.textContent = `共 ${fmtNum(files.length)} / ${fmtNum(this.catalog.files.length)} 个 PCX 文件 · 点击选中替换目标`;
  }

  private thumb(src: string | null, alt: string, missing: boolean, size = 2): HTMLElement {
    const wrap = el('span', { class: `icon-thumb ${missing ? 'missing' : ''}`.trim(), title: alt });
    if (src && !missing) {
      const img = el('img', { src, alt, width: String(ICON_WIDTH * size), height: String(ICON_HEIGHT * size) });
      img.setAttribute('loading', 'lazy');
      img.setAttribute('decoding', 'async');
      wrap.appendChild(img);
    } else {
      wrap.appendChild(icon('image', 18));
    }
    return wrap;
  }

  private buildEntryItem(entry: IconEntry): HTMLElement {
    const selected = sameEntry(entry, this.selectedEntry);
    const imgSrc = entry.exists && entry.pcx ? iconImageUrl(entry.pcx, 2, catalogStamp) : null;
    const node = el(
      'div',
      {
        class: `icon-entry ${selected ? 'selected' : ''} ${entry.source === 'missing' ? 'missing' : ''}`.trim(),
        role: 'option',
        'aria-selected': selected ? 'true' : 'false',
        tabindex: '0',
        title: `${entry.pcx || '（无文件）'} · ${entry.unit || entry.section}${entry.cn ? ` · ${entry.cn}` : ''}`,
        on: {
          click: () => this.selectEntry(entry),
          keydown: (event) => {
            if ((event as KeyboardEvent).key === 'Enter' || (event as KeyboardEvent).key === ' ') {
              event.preventDefault();
              this.selectEntry(entry);
            }
          },
          contextmenu: (event) => {
            event.preventDefault();
            this.openEntryMenu(entry, event as MouseEvent);
          },
        },
      },
      this.thumb(imgSrc, entry.pcx || entry.section, entry.source === 'missing'),
      el(
        'span',
        { class: 'icon-entry-main' },
        el(
          'span',
          { class: 'icon-entry-name-row' },
          el('span', { class: 'icon-entry-name mono' }, entry.pcx || '（无文件）'),
          entry.source === 'missing' ? el('span', { class: 'badge badge-warn' }, '缺失') : null
        ),
        el(
          'span',
          { class: 'icon-entry-sub' },
          el('span', { class: 'mono' }, entry.unit || entry.section),
          el('span', { class: 'dim' }, entry.cn || entry.en || '（无中文名）')
        ),
        el(
          'span',
          { class: 'icon-badges' },
          badge(KIND_LABEL[entry.kind], `badge-kind kind-${entry.kind}`),
          fileBadge(entry.file),
          typeBadge(entry.type, false),
          entry.unit && entry.section !== entry.unit ? el('span', { class: 'badge', title: `来源段：${entry.section}` }, baseName(entry.section)) : null,
          entry.sharedBy && entry.sharedBy.length > 1 ? el('span', { class: 'badge badge-warn', title: `被 ${entry.sharedBy.join('、')} 共享` }, `共享 ${entry.sharedBy.length}`) : null
        )
      ),
      el(
        'span',
        { class: 'icon-entry-actions' },
        iconButton(
          'external',
          '在编辑器中打开对应段',
          (event) => {
            event.stopPropagation();
            this.openEntrySection(entry);
          },
          { sm: true }
        ),
        iconButton(
          'image',
          '放大预览',
          (event) => {
            event.stopPropagation();
            void this.openPreviewDialog(entry.pcx, entry.unit || entry.section);
          },
          { sm: true }
        )
      )
    );
    return node;
  }

  private buildFileItem(file: IconFile): HTMLElement {
    const selected = this.selectedFile?.name === file.name;
    const imgSrc = iconImageUrl(file.name, 2, catalogStamp);
    return el(
      'div',
      {
        class: `icon-entry ${selected ? 'selected' : ''}`.trim(),
        role: 'option',
        'aria-selected': selected ? 'true' : 'false',
        tabindex: '0',
        title: `${file.name}\n${fmtBytes(file.bytes)} · ${file.width}×${file.height} · 被 ${file.referenced} 个图标引用引用`,
        on: {
          click: () => this.selectFile(file),
          keydown: (event) => {
            if ((event as KeyboardEvent).key === 'Enter' || (event as KeyboardEvent).key === ' ') {
              event.preventDefault();
              this.selectFile(file);
            }
          },
          contextmenu: (event) => {
            event.preventDefault();
            this.openFileMenu(file, event as MouseEvent);
          },
        },
      },
      this.thumb(imgSrc, file.name, false),
      el(
        'span',
        { class: 'icon-entry-main' },
        el('span', { class: 'icon-entry-name-row' }, el('span', { class: 'icon-entry-name mono' }, file.name)),
        el(
          'span',
          { class: 'icon-entry-sub' },
          el('span', { class: 'dim' }, `${file.width}×${file.height} · ${fmtBytes(file.bytes)}`),
          el('span', { class: 'dim' }, `引用 ${file.referenced}`)
        ),
        el('span', { class: 'icon-badges' }, badge(SOURCE_LABEL[file.source] || file.source, 'badge-source'), file.mtime ? el('span', { class: 'dim mono icon-mtime' }, fmtDateTime(file.mtime)) : null)
      ),
      el('span', { class: 'icon-entry-actions' }, iconButton('image', '放大预览', (event) => {
        event.stopPropagation();
        void this.openPreviewDialog(file.name, file.name);
      }, { sm: true }))
    );
  }

  private openEntryMenu(entry: IconEntry, event: MouseEvent): void {
    const items = [
      { label: '在编辑器中打开对应段', icon: 'external', onClick: () => this.openEntrySection(entry) },
      { label: '用作「替换现有图标」目标', icon: 'edit', onClick: () => this.useAsReplaceTarget(entry) },
      {
        label: '用作「注册到单位」目标',
        icon: 'plus',
        disabled: !(entry.unit || entry.file === 'rulesmo'),
        onClick: () => this.useAsRegisterTarget(entry),
      },
      { separator: true },
      { label: '放大预览', icon: 'image', disabled: !entry.pcx || !entry.exists, onClick: () => void this.openPreviewDialog(entry.pcx, entry.unit || entry.section) },
      { label: '复制 PCX 文件名', icon: 'copy', onClick: () => void copyText(entry.pcx).then((ok) => toast(ok ? '已复制 PCX 文件名' : '复制失败', ok ? 'ok' : 'error', 1800)) },
      { label: '复制注册名', icon: 'copy', disabled: !entry.unit, onClick: () => void copyText(entry.unit).then((ok) => toast(ok ? '已复制注册名' : '复制失败', ok ? 'ok' : 'error', 1800)) },
    ];
    contextMenu(items, { x: event.clientX, y: event.clientY });
  }

  private openFileMenu(file: IconFile, event: MouseEvent): void {
    contextMenu(
      [
        { label: '用作「替换现有图标」目标', icon: 'edit', onClick: () => this.useAsReplaceTargetByFile(file) },
        { label: '放大预览', icon: 'image', onClick: () => void this.openPreviewDialog(file.name, file.name) },
        { separator: true },
        { label: '复制文件名', icon: 'copy', onClick: () => void copyText(file.name).then((ok) => toast(ok ? '已复制文件名' : '复制失败', ok ? 'ok' : 'error', 1800)) },
      ],
      { x: event.clientX, y: event.clientY }
    );
  }

  private selectEntry(entry: IconEntry): void {
    this.selectedEntry = entry;
    this.selectedFile = null;
    if (entry.pcx) this.replacePcx = entry.pcx;
    if (this.mode === 'register') {
      const section = entry.unit || (entry.file === 'rulesmo' ? entry.section : '');
      if (section) {
        this.targetQuery = section;
        this.renderEditor();
        void this.loadTarget(section);
        return;
      }
      toast('该图标是 artmo 模型引用，无法直接反查注册名；请切到「替换现有图标」或手动搜索目标单位。', 'warn', 3200);
    }
    this.invalidatePlan();
    this.renderList();
    this.renderEditor();
  }

  private selectFile(file: IconFile): void {
    this.mode = 'replace';
    this.selectedFile = file;
    this.selectedEntry = null;
    this.replacePcx = file.name;
    this.invalidatePlan();
    this.renderList();
    this.renderEditor();
  }

  private useAsReplaceTarget(entry: IconEntry): void {
    this.mode = 'replace';
    if (entry.pcx) this.replacePcx = entry.pcx;
    this.selectedEntry = entry;
    this.selectedFile = null;
    this.invalidatePlan();
    this.renderList();
    this.renderEditor();
  }

  private useAsReplaceTargetByFile(file: IconFile): void {
    this.mode = 'replace';
    this.replacePcx = file.name;
    this.selectedFile = file;
    this.selectedEntry = null;
    this.invalidatePlan();
    this.renderList();
    this.renderEditor();
  }

  private useAsRegisterTarget(entry: IconEntry): void {
    this.mode = 'register';
    const section = entry.unit || (entry.file === 'rulesmo' ? entry.section : '');
    if (!section) {
      toast('该图标引用无法反查注册名，请手动搜索目标段。', 'warn', 3000);
      return;
    }
    this.targetQuery = section;
    this.invalidatePlan();
    this.renderEditor();
    void this.loadTarget(section);
  }

  private openEntrySection(entry: IconEntry): void {
    const target = entry.unit || entry.section;
    if (!target) return;
    store.openSection(entry.file, target);
  }

  private async openPreviewDialog(pcxName: string, title: string): Promise<void> {
    if (!pcxName) return;
    const body = el(
      'div',
      { class: 'icon-zoom-dialog' },
      el(
        'div',
        { class: 'icon-zoom-stage' },
        el('img', { src: iconImageUrl(pcxName, 6, `${pcxName}-${Date.now()}`), alt: pcxName, class: 'icon-zoom-img' })
      ),
      el(
        'div',
        { class: 'info-list' },
        infoRow('文件名', pcxName, { mono: true }),
        infoRow('尺寸', `${ICON_WIDTH}×${ICON_HEIGHT}（60×48 8bpp PCX）`),
        infoRow('说明', title)
      )
    );
    openModal({
      title: `图标预览：${pcxName}`,
      subtitle: '最近邻放大 6×，仅用于查看像素细节；游戏内以原始 60×48 显示。',
      size: 'md',
      body,
      actions: [{ label: '关闭', kind: 'ghost' }],
    });
  }

  /* ============================ 右栏编辑器 ============================ */

  private renderEditor(): void {
    clear(this.editorHost);
    this.imgRefs = null;
    if (!this.catalog) {
      this.editorHost.appendChild(
        el(
          'div',
          { class: 'icon-editor-empty' },
          emptyState({
            icon: 'image',
            title: '图标工坊',
            desc: this.catalogLoading ? '正在加载图标库…' : this.catalogError || '等待图标库加载完成。',
            actions: [button('重试加载', { kind: 'soft', icon: 'refresh', onClick: () => void this.loadCatalog(true) })],
          })
        )
      );
      return;
    }

    const editor = el('div', { class: 'icon-editor' });
    editor.appendChild(this.buildEditorHead());
    const body = el('div', { class: 'icon-editor-body' });
    const form = el('div', { class: 'icon-editor-form' });
    if (this.mode === 'replace') this.buildReplaceForm(form);
    else this.buildRegisterForm(form);
    form.appendChild(this.buildImageSection());
    if (this.mode === 'register') form.appendChild(this.buildEliteSection());
    const previewCol = this.buildPreviewColumn();
    body.appendChild(form);
    body.appendChild(previewCol);
    editor.appendChild(body);
    editor.appendChild(this.buildPlanHost());
    this.editorHost.appendChild(editor);
    // 部分派生提示/目标卡片在构建时还未挂载到文档，挂载后补一次刷新
    if (this.mode === 'replace') {
      this.updateReplaceInfo();
    } else {
      this.updateLabelStrategyHint();
      this.updateCsfTextHint();
      this.updateOptionsAvailability();
      this.renderTargetBounds();
      this.updateAltPcxDisplay();
    }
    this.refreshCameoFontStatus();
    this.updateCaptionHint();
    this.redrawImage();
    this.updatePlanArea();
  }

  /** 目标搜索/卡片是按引用保存的，挂载后可按需重绘（不影响表单输入） */
  private renderTargetBounds(): void {
    this.renderTargetResults();
    this.renderTargetCard();
  }

  private buildEditorHead(): HTMLElement {
    const head = el('div', { class: 'icon-editor-head' });
    head.appendChild(
      segTabs(
        [
          { id: 'replace', label: '替换现有图标', hint: '只覆盖游戏根同名 .pcx，不改 ini / csf' },
          { id: 'register', label: '注册到单位', hint: '写 PCX + ra2md.csf + artmo.ini / rulesmo.ini' },
        ],
        this.mode,
        (id) => {
          this.mode = id === 'register' ? 'register' : 'replace';
          // 精英化只在注册模式生效；切到注册模式时若目标已有 AltCameo 则默认勾选
          this.elite = this.mode === 'register' && Boolean(this.target?.current?.altCameo);
          this.plan = null;
          this.saveResult = null;
          this.planError = '';
          if (this.mode === 'register' && this.caption.followCn && this.names.cn) this.caption.text = this.names.cn;
          this.renderEditor();
          store.saveUi();
        }
      )
    );
    const info = el('div', { class: 'icon-editor-head-info' });
    if (this.mode === 'register' && this.target) {
      info.appendChild(typeBadge(this.target.type));
      info.appendChild(el('span', { class: 'mono strong' }, this.target.section));
      info.appendChild(el('span', { class: 'dim' }, this.target.artSection ? `ART：${this.target.artSection}` : ''));
      info.appendChild(
        button('打开目标段', {
          kind: 'ghost',
          sm: true,
          icon: 'external',
          onClick: () => store.openSection('rulesmo', this.target!.section),
        })
      );
    } else if (this.mode === 'replace' && this.replacePcx) {
      info.appendChild(el('span', { class: 'dim' }, '当前替换目标：'));
      info.appendChild(el('span', { class: 'mono strong' }, this.replacePcx));
    }
    head.appendChild(info);
    return head;
  }

  /* ---------- 模式 A：替换现有图标 ---------- */

  private buildReplaceForm(container: HTMLElement): void {
    const catalog = this.catalog;
    const rootPaths = catalog?.paths;
    const fileInfo = (catalog?.files || []).find((file) => file.name.toLowerCase() === this.replacePcx.trim().toLowerCase());
    const rootExists = Boolean(fileInfo && (fileInfo.source === 'root' || fileInfo.source === 'both'));
    const pathPreview = rootPaths && isPcxName(this.replacePcx) ? joinPath(rootPaths.gameRoot, this.replacePcx.trim()) : '';

    const input = textInput({
      value: this.replacePcx,
      placeholder: '例如 CAMEO_NEW.pcx',
      className: 'mono icon-pcx-input',
      onInput: (value) => {
        this.replacePcx = value;
        this.plan = null;
        this.updateReplaceInfo();
        this.updateActionState();
      },
    });
    input.setAttribute('list', 'icon-pcx-names');
    const datalist = el('datalist', { id: 'icon-pcx-names' });
    for (const file of (catalog?.files || []).slice(0, 500)) {
      datalist.appendChild(el('option', { value: file.name }, file.source === 'root' || file.source === 'both' ? '游戏根/资源库' : '资源库'));
    }

    const infoHost = el('div', { class: 'icon-replace-info', dataset: { role: 'replace-info' } });
    const info = el(
      'div',
      { class: 'icon-form-section' },
      el('div', { class: 'icon-form-title' }, el('h3', {}, '替换目标'), el('span', { class: 'dim' }, '从左侧图标库选择，或直接输入游戏根中的 .pcx 文件名')),
      fieldRow('PCX 文件名', input, '保存时写入游戏根同名文件（覆盖散装文件），不会修改 artmo.ini / ra2md.csf。'),
      datalist,
      infoHost
    );
    container.appendChild(info);
    this.updateReplaceInfo();

    const pickHost = el('div', { class: 'icon-quick-pick' });
    const suggestions = (catalog?.files || []).filter((file) => file.name.toLowerCase() === this.replacePcx.trim().toLowerCase()).slice(0, 1);
    if (suggestions.length > 0) {
      pickHost.appendChild(el('span', { class: 'dim' }, '文件信息：'));
      pickHost.appendChild(el('span', { class: 'mono' }, `${suggestions[0].width}×${suggestions[0].height} · ${fmtBytes(suggestions[0].bytes)} · 引用 ${suggestions[0].referenced}`));
    }
    if (pathPreview) {
      pickHost.appendChild(el('span', { class: 'dim' }, '写入路径：'));
      pickHost.appendChild(el('span', { class: 'mono path-text', title: pathPreview }, pathPreview));
      pickHost.appendChild(
        button('放大查看现有图标', {
          kind: 'ghost',
          sm: true,
          icon: 'image',
          disabled: !this.replacePcx.trim() || !fileInfo,
          onClick: () => void this.openPreviewDialog(this.replacePcx.trim(), '替换前现有图标'),
        })
      );
    }
    container.appendChild(pickHost);
  }

  /** 配置（图片/名称/选项/目标）变化后作废旧的预览计划，避免显示过期结果 */
  private invalidatePlan(): void {
    if (this.saveResult || this.saveBusy) return;
    if (!this.plan && !this.planRequest && !this.planError) return;
    this.plan = null;
    this.planRequest = null;
    this.planError = '';
    this.updatePlanArea();
  }

  private updateReplaceInfo(): void {
    this.invalidatePlan();
    const host = this.editorHost.querySelector<HTMLElement>('[data-role="replace-info"]');
    if (!host) return;
    clear(host);
    const value = this.replacePcx.trim();
    if (!value) {
      host.appendChild(el('p', { class: 'field-hint' }, '请选择或输入要替换的 PCX 文件名。'));
      return;
    }
    if (!isPcxName(value)) {
      host.appendChild(el('p', { class: 'field-error' }, '文件名只能包含字母、数字、下划线、点、短横线，且必须以 .pcx 结尾。'));
      return;
    }
    const catalog = this.catalog;
    const file = (catalog?.files || []).find((item) => item.name.toLowerCase() === value.toLowerCase());
    const rootExists = Boolean(file && (file.source === 'root' || file.source === 'both'));
    host.appendChild(
      el(
        'div',
        { class: 'icon-replace-state' },
        rootExists
          ? el('span', { class: 'badge badge-warn' }, '游戏根同名文件将被覆盖并备份')
          : el('span', { class: 'badge badge-add' }, '游戏根暂无同名文件（保存时新建）'),
        file ? el('span', { class: 'dim' }, `来源：${SOURCE_LABEL[file.source] || file.source} · 被 ${file.referenced} 个引用使用`) : null
      )
    );
    const backupHint = rootExists && catalog?.paths
      ? el('p', { class: 'field-hint' }, `保存前自动备份现有文件到：${catalog.paths.backupDir}`)
      : null;
    if (backupHint) host.appendChild(backupHint);
  }

  /* ---------- 模式 B：注册到单位 ---------- */

  private buildRegisterForm(container: HTMLElement): void {
    const targetSection = el('div', { class: 'icon-form-section' });
    targetSection.appendChild(
      el(
        'div',
        { class: 'icon-form-title' },
        el('h3', {}, '① 选择目标段'),
        el('span', { class: 'dim' }, '规则单位 / 建筑 / 步兵 / 飞行器 / 超武（超武使用 SidebarPCX）')
      )
    );
    const search = searchInput(
      '搜索目标单位（中文名 / 英文名 / 注册名）',
      this.targetQuery,
      (value) => {
        this.targetQuery = value;
        window.clearTimeout(this.targetSearchTimer);
        if (value.trim().length === 0) {
          this.targetResults = [];
          this.renderTargetResults();
          return;
        }
        this.targetSearchTimer = window.setTimeout(() => void this.searchTargets(value.trim()), 260);
      }
    );
    targetSection.appendChild(search);
    const resultsHost = el('div', { class: 'target-results', dataset: { role: 'target-results' } });
    targetSection.appendChild(resultsHost);
    const targetCard = el('div', { class: 'icon-target-card', dataset: { role: 'target-card' } });
    targetSection.appendChild(targetCard);
    container.appendChild(targetSection);
    this.targetResultsHost = resultsHost;
    this.targetCardHost = targetCard;
    this.renderTargetResults();
    this.renderTargetCard();

    /* 名称与 CSF */
    const namesSection = el(
      'div',
      { class: 'icon-form-section' },
      el('div', { class: 'icon-form-title' }, el('h3', {}, '② 名称与 CSF 标签'), el('span', { class: 'dim' }, '决定游戏内显示名（ra2md.csf）')),
      el(
        'div',
        { class: 'form-grid-2' },
        fieldRow(
          '中文名',
          textInput({
            value: this.names.cn,
            placeholder: '例如 幻光多管火箭炮',
            onInput: (value) => {
              this.names.cn = value;
              this.syncCaptionFromNames();
              this.updateRealtimeNames();
              this.updateCaptionHint();
              this.redrawImage();
            },
          })
        ),
        fieldRow(
          '英文名',
          textInput({
            value: this.names.en,
            placeholder: '例如 Phantasm MLRS',
            onInput: (value) => {
              this.names.en = value;
              this.updateRealtimeNames();
              this.updateCsfTextHint();
            },
          })
        )
      ),
      fieldRow(
        'CSF 标签',
        el(
          'div',
          { class: 'icon-inline-row' },
          textInput({
            value: this.names.csfLabel,
            placeholder: '例如 Name:PANTHER；默认新建',
            className: 'mono icon-csf-input',
            onInput: (value) => {
              this.names.csfLabel = value;
              this.plan = null;
              this.updateCsfTextHint();
            },
          }),
          button('浏览 CSF', { kind: 'ghost', sm: true, icon: 'book', onClick: () => this.openCsfBrowser() })
        ),
        '标签只决定显示名；图标由 CameoPCX / SidebarPCX 决定，两者互不替代。'
      ),
      el('div', { class: 'icon-csf-hint', dataset: { role: 'csf-hint' } }),
      fieldRow(
        '标签策略',
        selectBox(
          [
            { value: 'new', label: '新建独立标签（推荐）' },
            { value: 'update', label: '更新现有标签' },
          ],
          this.names.labelStrategy,
          (value) => {
            this.names.labelStrategy = value === 'update' ? 'update' : 'new';
            this.updateLabelStrategyHint();
          },
          { title: '标签策略' }
        ),
        undefined
      ),
      el('div', { class: 'icon-strategy-hint', dataset: { role: 'strategy-hint' } })
    );
    container.appendChild(namesSection);

    /* PCX 名 */
    const pcxSection = el(
      'div',
      { class: 'icon-form-section' },
      el('div', { class: 'icon-form-title' }, el('h3', {}, '③ 图标文件与写入选项'), el('span', { class: 'dim' }, 'PCX 会写入游戏根目录；AltCameo 同时生成备用图标')),
      el(
        'div',
        { class: 'form-grid-2' },
        fieldRow(
          'PCX 文件名',
          textInput({
            value: this.pcxName,
            placeholder: '默认使用系统建议值，例如 CAMEO_PANTHER.pcx',
            className: 'mono',
            onInput: (value) => {
              this.pcxName = value;
              this.plan = null;
              this.updateAltPcxDisplay();
              this.updateActionState();
            },
          })
        ),
        fieldRow(
          'AltCameo 文件名',
          el(
            'div',
            { class: 'readonly-value mono' },
            el('span', { dataset: { role: 'alt-pcx-name' } }, this.effectiveAltPcxName() || '（勾选「同时生成 AltCameo」后由服务端按主文件名派生）')
          ),
          '由主 PCX 文件名派生（xxxicon.pcx → xxxuico.pcx），与后端规则一致；AltCameoPCX 是另一张图，不随主图自动生成。'
        )
      ),
      (() => {
        const group = el('div', { class: 'icon-options-grid' });
        const option = (key: keyof IconOptionsPayload, label: string, hint: string, disabled = false): HTMLElement =>
          el(
            'div',
            { class: 'icon-option' },
            checkbox(
              label,
              this.registerOptions[key],
              (checked) => {
                this.registerOptions[key] = checked;
                this.plan = null;
                this.updateOptionsAvailability();
                this.updateActionState();
              },
              { disabled, title: hint }
            ),
            el('span', { class: 'icon-option-hint' }, hint)
          );
        group.appendChild(option('writePcx', '写 PCX 文件', '新图标写入游戏根目录'));
        group.appendChild(option('writeCsf', '写 ra2md.csf', '写入 / 更新显示名标签'));
        group.appendChild(option('updateArtmo', '更新 artmo.ini', '设置 ART 段 CameoPCX'));
        group.appendChild(option('updateRulesmo', '更新 rulesmo.ini', '设置 UIName / SidebarPCX'));
        group.appendChild(option('createArtSection', '自动创建 ART 段', 'ART 段不存在时新建（需要更新 artmo）'));
        // AltCameo（精英图）由下方「⑤ 精英化角标」分组控制，避免两处重复开关
        this.optionsGrid = group;
        return group;
      })()
    );
    container.appendChild(pcxSection);

    this.updateLabelStrategyHint();
    this.updateCsfTextHint();
    this.updateOptionsAvailability();
  }

  private targetResultsHost: HTMLElement | null = null;
  private targetCardHost: HTMLElement | null = null;
  private optionsGrid: HTMLElement | null = null;

  private async searchTargets(query: string): Promise<void> {
    this.targetSearching = true;
    this.targetSearchHint = '';
    this.renderTargetResults();
    try {
      const result = await api.search({ q: query, types: TARGET_SEARCH_TYPES, limit: 40 }, { silent: true });
      this.targetResults = Array.isArray(result.items) ? result.items : [];
      this.targetSearchHint = this.targetResults.length === 0 ? '没有匹配的单位段（仅支持规则单位/建筑/步兵/飞行器/超武）。' : '';
    } catch (error) {
      this.targetResults = [];
      this.targetSearchHint = `搜索失败：${error instanceof Error ? error.message : String(error)}`;
    } finally {
      this.targetSearching = false;
      this.renderTargetResults();
    }
  }

  private renderTargetResults(): void {
    const host = this.targetResultsHost;
    if (!host) return;
    clear(host);
    if (this.targetSearching) {
      host.appendChild(loadingBlock('正在搜索目标段…'));
      return;
    }
    if (this.targetResults.length === 0) {
      if (this.targetSearchHint) host.appendChild(el('p', { class: 'field-hint' }, this.targetSearchHint));
      return;
    }
    const list = el('div', { class: 'target-result-list' });
    for (const item of this.targetResults.slice(0, 20)) {
      list.appendChild(
        el(
          'button',
          {
            class: `target-result-item ${this.target?.section === item.meta.name ? 'active' : ''}`.trim(),
            type: 'button',
            on: { click: () => void this.loadTarget(item.meta.name) },
          },
          typeBadge(item.meta.type, false),
          el('span', { class: 'mono strong' }, item.meta.name),
          el('span', { class: 'target-result-cn' }, item.meta.cn || item.meta.en || '（无译名）'),
          el('span', { class: 'dim mono' }, `L${fmtNum(item.meta.line)}`)
        )
      );
    }
    host.appendChild(list);
  }

  private async loadTarget(section: string): Promise<void> {
    this.targetSectionName = section;
    this.targetLoading = true;
    this.targetError = '';
    this.target = null;
    this.plan = null;
    this.renderTargetCard();
    try {
      const target = await api.iconTarget('rulesmo', section, { silent: true });
      this.target = target;
      if (target && target.found) {
        this.names.cn = target.current?.cn || '';
        this.names.en = target.current?.en || '';
        this.names.csfLabel = target.suggested?.csfLabel || target.current?.csfLabel || '';
        this.names.labelStrategy = target.suggested?.labelStrategy === 'update' ? 'update' : 'new';
        this.pcxName = target.suggested?.pcxFileName || this.pcxName;
        this.altPcxName = target.suggested?.altPcxFileName || this.altPcxName;
        const sidebarMode = target.iconMode === 'sidebar';
        this.registerOptions = {
          writePcx: true,
          writeCsf: true,
          updateArtmo: !sidebarMode,
          updateRulesmo: true,
          createArtSection: !sidebarMode && !target.artExists,
          altCameo: Boolean(target.current?.altCameo),
        };
        this.csfTextHint = target.current?.csfText || '';
        // 名称文字默认跟随中文名；精英化默认勾选当目标已有 AltCameoPCX
        if (this.caption.followCn) this.caption.text = this.names.cn || '';
        this.elite = this.mode === 'register' && Boolean(target.current?.altCameo);
      }
    } catch (error) {
      this.targetError = error instanceof Error ? error.message : String(error);
    } finally {
      this.targetLoading = false;
      this.renderEditor();
    }
  }

  private targetSectionName = '';

  private renderTargetCard(): void {
    const host = this.targetCardHost;
    if (!host) return;
    clear(host);
    if (this.targetLoading) {
      host.appendChild(loadingBlock('正在解析目标段（Image= / CameoPCX / CSF）…'));
      return;
    }
    if (this.targetError) {
      host.appendChild(el('p', { class: 'danger-text' }, `目标解析失败：${this.targetError}`));
      return;
    }
    const target = this.target;
    if (!target) {
      host.appendChild(el('p', { class: 'field-hint' }, '先在上方搜索并选择一个单位/超武段。'));
      return;
    }
    if (!target.found) {
      host.appendChild(el('p', { class: 'warn-text' }, `目标段 [${target.section || this.targetSectionName}] 未找到或不是可注册的规则段。`));
      return;
    }
    const card = el(
      'div',
      { class: 'icon-target-summary' },
      el(
        'div',
        { class: 'icon-target-head' },
        typeBadge(target.type),
        el('span', { class: 'mono strong' }, target.section),
        badge(target.iconMode === 'sidebar' ? '侧边栏模式' : 'ART 模式', `badge-mode mode-${target.iconMode}`),
        target.artOwn ? badge('ART 专属', 'badge-ok') : badge(`ART 共享（${target.sharedBy.length}）`, 'badge-warn'),
        el('div', { class: 'spacer' }),
        button('打开目标段', { kind: 'ghost', sm: true, icon: 'external', onClick: () => store.openSection('rulesmo', target.section) })
      ),
      el(
        'div',
        { class: 'info-grid-2' },
        infoRow('ART 段', target.artSection || '—', { mono: true }),
        infoRow('ART 段状态', target.artExists ? (target.artOwn ? '存在（专属）' : `存在（共享：${target.sharedBy.join('、') || '多个单位'}）`) : '不存在（保存时可自动创建）'),
        infoRow('当前 Cameo', target.current?.cameo || '—', { mono: true }),
        infoRow('当前 AltCameo', target.current?.altCameo || '—', { mono: true }),
        infoRow('当前 SidebarPCX', target.current?.sidebarPcx || '—', { mono: true }),
        infoRow('UIName', target.current?.uiname || '—', { mono: true }),
        infoRow('CSF 标签', target.current?.csfLabel || '—', { mono: true }),
        infoRow('现有显示名', target.current?.csfText || '—')
      )
    );
    if (target.warnings && target.warnings.length > 0) {
      card.appendChild(
        el(
          'div',
          { class: 'icon-target-warnings' },
          ...target.warnings.map((warning) => el('div', { class: 'issue-banner issue-warn' }, icon('alert', 14), el('span', {}, warning)))
        )
      );
    }
    host.appendChild(card);
  }

  private updateRealtimeNames(): void {
    this.invalidatePlan();
    if (!this.imgRefs) return;
    this.imgRefs.cnText.textContent = this.names.cn || '（中文名）';
    this.imgRefs.enText.textContent = this.names.en || 'English Name';
  }

  private updateCsfTextHint(): void {
    this.invalidatePlan();
    const host = this.editorHost.querySelector<HTMLElement>('[data-role="csf-hint"]');
    if (host) {
      clear(host);
      if (this.csfTextHint) {
        host.appendChild(el('span', { class: 'dim' }, '现有标签文本：'));
        host.appendChild(el('span', {}, this.csfTextHint));
      }
    }
    const label = this.names.csfLabel.trim();
    if (!label) return;
    window.clearTimeout(this.csfLookupTimer);
    this.csfLookupTimer = window.setTimeout(() => {
      void api
        .iconCsf({ q: label, limit: 10 }, { silent: true })
        .then((result) => {
          const match = (result.items || []).find((item) => item.label === label);
          if (match && this.names.csfLabel.trim() === label) {
            this.csfTextHint = match.text;
            const targetHost = this.editorHost.querySelector<HTMLElement>('[data-role="csf-hint"]');
            if (targetHost) {
              clear(targetHost);
              targetHost.appendChild(el('span', { class: 'dim' }, '现有标签文本：'));
              targetHost.appendChild(el('span', {}, match.text));
            }
          }
        })
        .catch(() => undefined);
    }, 420);
  }

  private updateLabelStrategyHint(): void {
    this.invalidatePlan();
    const host = this.editorHost.querySelector<HTMLElement>('[data-role="strategy-hint"]');
    if (!host) return;
    clear(host);
    host.appendChild(
      el(
        'p',
        { class: this.names.labelStrategy === 'update' ? 'warn-text' : 'field-hint' },
        this.names.labelStrategy === 'update'
          ? '更新现有标签：所有引用该 CSF 标签的单位显示名都会一起改变（例如共享标签 Name:XXX）。仅在你确认影响范围时使用。'
          : '新建独立标签：会生成专属标签（如 Name:SECTION），不会影响其它单位。'
      )
    );
  }

  private updateOptionsAvailability(): void {
    this.invalidatePlan();
    const grid = this.optionsGrid;
    if (!grid) return;
    const children = Array.from(grid.querySelectorAll<HTMLInputElement>('.icon-option input[type="checkbox"]'));
    // 顺序：writePcx, writeCsf, updateArtmo, updateRulesmo, createArtSection
    if (children.length >= 5) {
      children[4].disabled = !this.registerOptions.updateArtmo;
      if (!this.registerOptions.updateArtmo && this.registerOptions.createArtSection) {
        this.registerOptions.createArtSection = false;
        children[4].checked = false;
      }
    }
    // 不写 PCX 时无法生成精英图
    if (!this.registerOptions.writePcx && this.elite) {
      this.elite = false;
      this.registerOptions.altCameo = false;
      this.renderEditor();
    }
  }

  /* ---------- 图片编辑（双模式共用） ---------- */

  private buildImageSection(): HTMLElement {
    const section = el('div', { class: 'icon-form-section icon-image-section' });
    section.appendChild(
      el(
        'div',
        { class: 'icon-form-title' },
        el('h3', {}, this.mode === 'replace' ? '④ 导入图片并像素化' : '④ 导入图片并像素化'),
        el('span', { class: 'dim' }, `输出固定 ${ICON_WIDTH}×${ICON_HEIGHT}，透明像素会合成到背景色（PCX 8bpp 无 alpha）`)
      )
    );

    const fileInput = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', class: 'icon-file-input' });
    fileInput.addEventListener('change', () => {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (file) void this.importImage(file);
    });
    const dz = el(
      'div',
      {
        class: `icon-dropzone ${this.renderer.hasImage ? 'has-image' : ''}`.trim(),
        title: '拖拽图片到此，或点击选择图片',
        on: {
          click: (event) => {
            if ((event.target as HTMLElement).closest('button')) return;
            fileInput.click();
          },
          dragover: (event) => {
            event.preventDefault();
            dz.classList.add('dragover');
          },
          dragleave: () => dz.classList.remove('dragover'),
          drop: (event) => {
            event.preventDefault();
            dz.classList.remove('dragover');
            const files = (event as DragEvent).dataTransfer?.files;
            if (files && files[0]) void this.importImage(files[0]);
          },
        },
      },
      fileInput,
      icon('upload', 22),
      el(
        'div',
        { class: 'icon-dropzone-text' },
        el('strong', {}, this.renderer.hasImage ? this.renderer.sourceName : '拖拽图片到这里，或点击选择'),
        el('span', { class: 'dim' }, this.renderer.hasImage ? this.renderer.sourceSize ? `${this.renderer.sourceSize.width}×${this.renderer.sourceSize.height} → ${ICON_WIDTH}×${ICON_HEIGHT}` : '' : '支持 PNG / JPG / WEBP / GIF（GIF 取第一帧）')
      ),
      el(
        'div',
        { class: 'icon-dropzone-actions' },
        button('选择图片', { kind: 'soft', sm: true, icon: 'image', onClick: () => fileInput.click() }),
        this.renderer.hasImage ? button('清除图片', { kind: 'ghost', sm: true, icon: 'trash', onClick: () => this.clearImage() }) : null
      )
    );
    section.appendChild(dz);
    if (this.imageError) section.appendChild(el('p', { class: 'field-error' }, this.imageError));

    section.appendChild(this.buildImageControls());
    section.appendChild(this.buildCaptionControls());
    section.appendChild(this.buildCameoAssetsPanel());
    return section;
  }

  /* ---------- 名称文字（烤入图标底部的白字 + 黑描边） ---------- */

  private buildCaptionControls(): HTMLElement {
    const wrap = el('div', { class: 'icon-caption-box' });
    wrap.appendChild(
      el(
        'div',
        { class: 'icon-form-title icon-caption-title' },
        el('h3', {}, '名称文字'),
        el('span', { class: 'dim' }, '使用游戏点阵字体（中文 Zpix 9px / 英文 Bavaria 8px）、自动居中、半透明黑条、行渐变白→灰')
      )
    );
    const status = el('div', { class: 'icon-caption-font-status', dataset: { role: 'caption-font-status' } }, '点阵字体加载中…');
    wrap.appendChild(status);
    const textNode = textArea({
      value: this.caption.text,
      rows: 2,
      placeholder: '图标底部名称（支持多行：回车换行；默认跟随中文名）',
      className: 'mono caption-text-input',
      disabled: !this.caption.enabled,
      onInput: (value) => {
        this.caption.text = value;
        this.caption.followCn = false;
        this.updateCaptionFollowState();
        this.updateCaptionHint();
        this.redrawImage();
      },
    });
    const enabledToggle = checkbox(
      '在图标底部叠加名称文字（游戏点阵字体 + 半透明黑条）',
      this.caption.enabled,
      (checked) => {
        this.caption.enabled = checked;
        textNode.disabled = !checked;
        this.updateCaptionFollowState();
        this.updateCaptionHint();
        this.redrawImage();
      },
      { title: '无图片时忽略；支持多行；单行宽度 >60px 会被裁切（可换行或缩短）' }
    );
    const fillButton = button('填入中文名', {
      kind: 'ghost',
      sm: true,
      icon: 'arrow-down',
      title: '把「中文名」填入名称文字，并恢复自动跟随',
      onClick: () => {
        this.caption.text = this.names.cn || '';
        this.caption.followCn = true;
        textNode.value = this.caption.text;
        this.updateCaptionFollowState();
        this.updateCaptionHint();
        this.redrawImage();
      },
    });
    const followHint = el('span', { class: 'caption-follow-hint', dataset: { role: 'caption-follow' } });
    const hint = el('div', { class: 'icon-caption-hint dim', dataset: { role: 'caption-hint' } });
    wrap.appendChild(el('div', { class: 'icon-caption-row' }, enabledToggle, followHint));
    wrap.appendChild(el('div', { class: 'icon-caption-row icon-caption-input-row' }, textNode, fillButton));
    wrap.appendChild(hint);
    this.updateCaptionFollowState();
    this.updateCaptionHint();
    return wrap;
  }

  private updateCaptionFollowState(): void {
    const host = this.editorHost.querySelector<HTMLElement>('[data-role="caption-follow"]');
    if (!host) return;
    host.textContent = this.caption.followCn ? '自动跟随「中文名」输入（手动编辑后停止跟随）' : '已手动编辑，不再跟随中文名（可点「填入中文名」恢复）';
    host.classList.toggle('manual', !this.caption.followCn);
  }

  private updateCaptionHint(): void {
    const host = this.editorHost.querySelector<HTMLElement>('[data-role="caption-hint"]');
    if (!host) return;
    clear(host);
    if (!this.caption.enabled) {
      host.textContent = '已关闭名称文字叠加。';
      return;
    }
    const text = this.caption.text;
    if (!text.trim()) {
      host.textContent = '未填写名称文字（不会叠加）；可输入任意文本（支持多行）或点「填入中文名」。';
      return;
    }
    host.appendChild(el('div', { class: 'icon-caption-hint-main' }, '使用游戏点阵字体（中文 Zpix 9px / 英文 Bavaria 8px）· 自动居中 · 半透明黑条 · 行渐变白→灰'));
    if (this.cameoStatus === 'loading') {
      host.appendChild(el('div', { class: 'dim' }, '点阵字体加载中，加载完成后自动重绘…'));
      return;
    }
    if (this.cameoStatus === 'missing') {
      host.appendChild(el('div', { class: 'warn-text' }, '字体素材尚未导入：请在下方「字体与角标素材」面板导入点阵字体后预览名称文字。'));
      return;
    }
    if (this.cameoStatus === 'error' || !this.cameoAssets) {
      host.appendChild(el('div', { class: 'warn-text' }, `点阵字体未加载（${this.cameoError || '未知错误'}），暂无法预览名称文字`));
      return;
    }
    const metrics: IconCaptionMetrics | null = this.renderer.measureCaption(text, this.cameoAssets);
    if (!metrics) return;
    const lineText = metrics.lines.map((width, index) => `第${index + 1}行 ${width}px`).join(' · ');
    const extra = this.renderer.hasImage ? '' : ' · 导入图片后生效';
    host.appendChild(el('div', { class: 'icon-caption-lines dim' }, `${metrics.lines.length} 行 · 行高 ${metrics.lineHeight}px · ${lineText}${extra}`));
    const overflow = metrics.lines.findIndex((width) => width > 60);
    if (overflow >= 0) {
      host.appendChild(el('div', { class: 'warn-text' }, `第 ${overflow + 1} 行宽度 ${metrics.lines[overflow]}px > 60px，会被裁切：建议换行或缩短文本。`));
    }
  }

  /** 中文名变化时同步名称文字（仅当仍处于自动跟随状态） */
  private syncCaptionFromNames(): void {
    if (!this.caption.followCn) return;
    this.caption.text = this.names.cn || '';
    const node = this.editorHost.querySelector<HTMLTextAreaElement | HTMLInputElement>('.caption-text-input');
    if (node) node.value = this.caption.text;
  }

  /* ---------- 精英化角标（AltCameoPCX） ---------- */

  /** 当前主 PCX 名对应的 AltCameo 文件名（与后端派生规则一致） */
  private effectiveAltPcxName(): string {
    const main = (this.pcxName.trim() || this.target?.suggested?.pcxFileName || '').trim();
    if (!main) return this.target?.suggested?.altPcxFileName || '';
    return deriveAltPcxName(main);
  }

  /** 主 PCX 名变化时同步页面上所有 AltCameo 文件名展示 */
  private updateAltPcxDisplay(): void {
    const value = this.effectiveAltPcxName();
    for (const node of Array.from(this.editorHost.querySelectorAll<HTMLElement>('[data-role="alt-pcx-name"]'))) {
      node.textContent = value || '（服务端按主文件名派生）';
    }
  }

  private buildEliteSection(): HTMLElement {
    const section = el('div', { class: 'icon-form-section icon-elite-section' });
    const altSuggested = this.effectiveAltPcxName();
    const currentAlt = this.target?.current?.altCameo || '';
    const writeDisabled = !this.registerOptions.writePcx;
    const assetsReady = this.cameoStatus === 'ready' && Boolean(this.cameoAssets?.badge);
    const check = checkbox(
      '同时生成精英图标（AltCameoPCX，叠加真实黄色军衔标）',
      this.elite && !writeDisabled,
      (checked) => {
        if (writeDisabled) return;
        this.elite = checked;
        this.registerOptions.altCameo = checked;
        this.plan = null;
        this.renderEditor();
      },
      {
        disabled: writeDisabled,
        title: writeDisabled ? '先勾选「写 PCX 文件」' : '精英图标 = 同一张图 + raiting-sign.png 真实军衔标；会额外写一张 AltCameoPCX',
      }
    );
    const altMedia = this.elite
      ? el(
          'div',
          { class: 'icon-elite-media' },
          el('span', { class: 'badge badge-elite' }, '精英图'),
          el('span', { class: 'mono', dataset: { role: 'alt-pcx-name' } }, altSuggested || '（服务端按主文件名派生）'),
          el('span', { class: 'dim' }, '角标素材：raiting-sign.png（60×48 真实精英 V 标，带透明通道）'),
          assetsReady
            ? null
            : el(
                'span',
                { class: 'warn-text' },
                this.cameoStatus === 'error'
                  ? '角标资源加载失败，暂不可预览'
                  : this.cameoStatus === 'missing'
                    ? '角标素材尚未导入（见下方「字体与角标素材」）'
                    : '角标资源加载中…'
              )
        )
      : null;
    section.appendChild(
      el(
        'div',
        { class: 'icon-form-title' },
        el('h3', {}, '⑤ 精英化角标'),
        el('span', { class: 'dim' }, '仅注册模式；AltCameoPCX 是另一张图，不是游戏自动生成')
      )
    );
    section.appendChild(el('div', { class: 'icon-elite-row' }, check));
    section.appendChild(
      el(
        'div',
        { class: 'icon-elite-hint dim' },
        el(
          'span',
          {},
          writeDisabled
            ? '「写 PCX 文件」关闭时不生成精英图。'
            : currentAlt
              ? `目标当前已有 AltCameoPCX（${currentAlt}），已默认勾选；取消勾选则本次不写精英图。`
              : '目标当前没有 AltCameoPCX，默认不勾选；勾选后同一次保存生成普通图 + 精英图两张。'
        ),
        el('span', {}, '勾选后请求会携带 altImage（带角标 + 文字），并自动打开后端 options.altCameo。')
      )
    );
    if (altMedia) section.appendChild(altMedia);
    return section;
  }

  private buildImageControls(): HTMLElement {
    const controls = el('div', { class: 'icon-controls' });

    const segRow = (label: string, options: { id: string; label: string; title?: string }[], current: string, onPick: (id: string) => void): HTMLElement => {
      const group = el('div', { class: 'icon-seg', role: 'group' });
      const buttons: HTMLButtonElement[] = [];
      for (const option of options) {
        const btn = el(
          'button',
          {
            class: `icon-seg-btn ${option.id === current ? 'active' : ''}`.trim(),
            type: 'button',
            title: option.title,
            on: {
              click: () => {
                for (const item of buttons) item.classList.toggle('active', item === btn);
                onPick(option.id);
              },
            },
          },
          option.label
        );
        buttons.push(btn);
        group.appendChild(btn);
      }
      return el('div', { class: 'icon-control-row' }, el('span', { class: 'icon-control-label' }, label), group);
    };

    controls.appendChild(
      segRow('缩放方式', FIT_OPTIONS, this.imageOptions.fit, (id) => {
        this.imageOptions.fit = id as IconFitMode;
        this.redrawImage();
      })
    );
    controls.appendChild(
      segRow('重采样', RESAMPLE_OPTIONS, this.imageOptions.resample, (id) => {
        this.imageOptions.resample = id as IconResample;
        this.redrawImage();
      })
    );
    controls.appendChild(
      segRow('像素块', BLOCK_OPTIONS, String(this.imageOptions.blockSize), (id) => {
        this.imageOptions.blockSize = Number(id) as IconPixelBlock;
        this.redrawImage();
      })
    );

    /* 背景色 */
    const bgRow = el('div', { class: 'icon-control-row' }, el('span', { class: 'icon-control-label' }, '背景色'));
    const swatches = el('div', { class: 'icon-swatches' });
    for (const preset of BACKGROUND_PRESETS) {
      const swatch = el(
        'button',
        {
          class: `icon-swatch ${this.imageOptions.background === preset.id ? 'active' : ''}`.trim(),
          type: 'button',
          title: preset.label,
          on: {
            click: () => {
              this.imageOptions.background = preset.id as IconBackgroundMode;
              for (const node of Array.from(swatches.children)) node.classList.remove('active');
              swatch.classList.add('active');
              customColor.input.disabled = preset.id !== 'custom';
              customColor.input.style.visibility = preset.id === 'custom' ? 'visible' : 'hidden';
              this.redrawImage();
            },
          },
        },
        el('i', { class: 'icon-swatch-color', style: { background: preset.color } })
      );
      swatches.appendChild(swatch);
    }
    const customInput = textInput({
      value: this.imageOptions.customColor,
      placeholder: '#1a0033',
      className: 'mono icon-color-input',
      onInput: (value) => {
        this.imageOptions.customColor = normalizeHexColor(value, this.imageOptions.customColor);
        this.redrawImage();
      },
    });
    customInput.setAttribute('type', 'color');
    customInput.disabled = this.imageOptions.background !== 'custom';
    customInput.style.visibility = this.imageOptions.background === 'custom' ? 'visible' : 'hidden';
    const customColor = { input: customInput };
    bgRow.appendChild(swatches);
    bgRow.appendChild(customInput);
    controls.appendChild(bgRow);

    /* 滑块 */
    const slider = (label: string, value: number, onInput: (value: number) => void, hint: string): HTMLElement => {
      const valueNode = el('span', { class: 'icon-range-value mono' }, `${value > 0 ? '+' : ''}${value}`);
      const input = el('input', {
        class: 'icon-range',
        type: 'range',
        min: '-100',
        max: '100',
        step: '1',
        value: String(value),
        title: hint,
      }) as HTMLInputElement;
      input.addEventListener('input', () => {
        const next = Number(input.value);
        valueNode.textContent = `${next > 0 ? '+' : ''}${next}`;
        onInput(next);
      });
      return el('div', { class: 'icon-control-row icon-slider-row' }, el('span', { class: 'icon-control-label' }, label), input, valueNode);
    };
    controls.appendChild(
      slider('亮度', this.imageOptions.brightness, (value) => {
        this.imageOptions.brightness = value;
        this.redrawImage();
      }, '调整整体明暗')
    );
    controls.appendChild(
      slider('对比度', this.imageOptions.contrast, (value) => {
        this.imageOptions.contrast = value;
        this.redrawImage();
      }, '调整明暗差异')
    );
    controls.appendChild(
      slider('饱和度', this.imageOptions.saturation, (value) => {
        this.imageOptions.saturation = value;
        this.redrawImage();
      }, '调整颜色鲜艳程度')
    );
    return controls;
  }

  private buildPreviewColumn(): HTMLElement {
    const bigImg = el('img', { class: 'icon-big-img', alt: '像素化预览', width: String(ICON_WIDTH * 4), height: String(ICON_HEIGHT * 4) });
    const bigPlaceholder = el('div', { class: 'icon-preview-placeholder dim' }, '尚未导入图片');
    const sidebarImg = el('img', { class: 'cameo-icon', alt: '侧边栏图标预览', width: String(ICON_WIDTH), height: String(ICON_HEIGHT) });
    const cnText = el('div', { class: 'cameo-cn' }, this.names.cn || '（中文名）');
    const enText = el('div', { class: 'cameo-en' }, this.names.en || 'English Name');
    const metaText = el('div', { class: 'dim icon-image-meta-text' }, this.renderer.hasImage ? '' : '尚未导入图片');
    const paletteText = el('div', { class: 'icon-palette-note dim' }, '');
    if (!this.renderer.hasImage) {
      bigImg.style.visibility = 'hidden';
      sidebarImg.style.visibility = 'hidden';
    }

    /* 精英图标预览（仅注册模式且勾选精英化时显示） */
    let eliteImg: HTMLImageElement | undefined;
    let elitePlaceholder: HTMLElement | undefined;
    const cards: HTMLElement[] = [
      el(
        'div',
        { class: 'icon-preview-card' },
        el('div', { class: 'icon-preview-title' }, el('span', {}, '像素化预览（普通图）'), el('span', { class: 'dim' }, `${ICON_WIDTH}×${ICON_HEIGHT} · 4×`)),
        el('div', { class: 'icon-big-wrap' }, bigImg, bigPlaceholder),
        metaText
      ),
    ];
    if (this.mode === 'register' && this.elite) {
      eliteImg = el('img', { class: 'icon-elite-img', alt: '精英图标预览', width: String(ICON_WIDTH * 2), height: String(ICON_HEIGHT * 2) });
      elitePlaceholder = el(
        'div',
        { class: 'icon-preview-placeholder dim' },
        this.cameoStatus === 'loading'
          ? '角标资源加载中…'
          : this.cameoStatus === 'error'
            ? '角标资源加载失败，暂不可预览'
            : this.cameoStatus === 'missing'
              ? '角标素材尚未导入（见下方「字体与角标素材」）'
              : '尚未生成精英图（需先导入图片）'
      );
      if (!this.eliteRendered) eliteImg.style.visibility = 'hidden';
      cards.push(
        el(
          'div',
          { class: 'icon-preview-card elite-card' },
          el('div', { class: 'icon-preview-title' }, el('span', {}, '精英图标预览（AltCameoPCX）'), el('span', { class: 'dim' }, '文字 + 黄色军衔标')),
          el('div', { class: 'icon-elite-wrap' }, eliteImg, elitePlaceholder),
          el('div', { class: 'dim icon-elite-note' }, '将写入：', el('span', { class: 'mono', dataset: { role: 'alt-pcx-name' } }, this.effectiveAltPcxName() || '（AltCameoPCX，由服务端派生）'))
        )
      );
    }
    cards.push(
      el(
        'div',
        { class: 'icon-preview-card cameo-card' },
        el('div', { class: 'icon-preview-title' }, el('span', {}, '游戏侧边栏预览'), el('span', { class: 'dim' }, '60×48 实际大小 / 普通图')),
        el(
          'div',
          { class: 'cameo-mock' },
          el('div', { class: 'cameo-frame' }, sidebarImg),
          el('div', { class: 'cameo-texts' }, cnText, enText)
        ),
        el('div', { class: 'dim cameo-hint' }, '显示名来自 ra2md.csf（UIName），图标来自 CameoPCX/SidebarPCX；两者互不替代。')
      )
    );
    cards.push(el('div', { class: 'icon-preview-card' }, el('div', { class: 'icon-preview-title' }, el('span', {}, '8bpp 量化'), el('span', { class: 'dim' }, '服务端预览')), paletteText));
    const preview = el('div', { class: 'icon-editor-preview' }, ...cards);
    this.imgRefs = { bigImg, bigPlaceholder, sidebarImg, metaText, paletteText, cnText, enText, eliteImg, elitePlaceholder };
    return preview;
  }

  private async importImage(file: File): Promise<void> {
    this.imageError = '';
    try {
      await this.renderer.loadFile(file);
      this.plan = null;
      this.saveResult = null;
      toast(`已导入图片：${this.renderer.sourceName}（${this.renderer.sourceSize?.width}×${this.renderer.sourceSize?.height}）`, 'ok', 2600);
      this.renderEditor();
    } catch (error) {
      this.imageError = error instanceof Error ? error.message : String(error);
      toastError(error);
      this.renderEditor();
    }
  }

  private clearImage(): void {
    this.renderer.clear();
    this.rendered = null;
    this.eliteRendered = null;
    this.imageError = '';
    this.plan = null;
    this.saveResult = null;
    this.renderEditor();
  }

  private redrawImage(): void {
    this.invalidatePlan();
    if (!this.renderer.hasImage) {
      if (this.imgRefs) {
        this.imgRefs.bigImg.removeAttribute('src');
        this.imgRefs.sidebarImg.removeAttribute('src');
        this.imgRefs.bigImg.style.visibility = 'hidden';
        this.imgRefs.sidebarImg.style.visibility = 'hidden';
        this.imgRefs.bigPlaceholder.hidden = false;
        this.imgRefs.metaText.textContent = '尚未导入图片';
        this.imgRefs.paletteText.textContent = '导入图片后，点「预览计划」可查看服务端 8bpp 量化效果。';
        if (this.imgRefs.eliteImg) {
          this.imgRefs.eliteImg.removeAttribute('src');
          this.imgRefs.eliteImg.style.visibility = 'hidden';
        }
        if (this.imgRefs.elitePlaceholder) this.imgRefs.elitePlaceholder.hidden = false;
      }
      this.rendered = null;
      this.eliteRendered = null;
      this.updateCaptionHint();
      this.updateActionState();
      return;
    }
    const renderSet = this.renderer.render(
      this.imageOptions,
      {
        captionEnabled: this.caption.enabled,
        captionText: this.caption.text,
        eliteBadge: this.mode === 'register' && this.elite,
      },
      this.cameoAssets
    );
    if (!renderSet) return;
    this.rendered = renderSet.normal;
    this.eliteRendered = renderSet.elite;
    if (this.imgRefs) {
      this.imgRefs.bigPlaceholder.hidden = true;
      this.imgRefs.bigImg.style.visibility = 'visible';
      this.imgRefs.sidebarImg.style.visibility = 'visible';
      this.imgRefs.bigImg.src = this.rendered.dataUrl;
      this.imgRefs.sidebarImg.src = this.rendered.dataUrl;
      const size = this.renderer.sourceSize;
      const bgLabel = BACKGROUND_PRESETS.find((item) => item.id === this.imageOptions.background)?.label || '自定义';
      const captionInfo = this.caption.enabled && this.caption.text.trim() ? ` · 文字「${truncate(this.caption.text, 12)}」` : '';
      this.imgRefs.metaText.textContent = `${this.renderer.sourceName}${size ? ` · 原图 ${size.width}×${size.height}` : ''} · 普通图 ${this.rendered.colors} 色 · 背景 ${bgLabel}${captionInfo}`;
      this.imgRefs.paletteText.textContent = `普通图约 ${this.rendered.colors} 色${this.eliteRendered ? `，精英图约 ${this.eliteRendered.colors} 色` : ''}（PCX 8bpp 上限 256 色）。保存前请以「预览计划」返回的量化图为准。`;
      if (this.imgRefs.eliteImg) {
        if (this.eliteRendered) {
          this.imgRefs.eliteImg.src = this.eliteRendered.dataUrl;
          this.imgRefs.eliteImg.style.visibility = 'visible';
          if (this.imgRefs.elitePlaceholder) this.imgRefs.elitePlaceholder.hidden = true;
        } else {
          this.imgRefs.eliteImg.removeAttribute('src');
          this.imgRefs.eliteImg.style.visibility = 'hidden';
          if (this.imgRefs.elitePlaceholder) this.imgRefs.elitePlaceholder.hidden = false;
        }
      }
      this.updateRealtimeNames();
    }
    this.updateCaptionHint();
    this.updateActionState();
  }

  /* ---------- 计划 / 保存 ---------- */

  private buildPlanHost(): HTMLElement {
    return el('div', { class: 'icon-plan-host', dataset: { role: 'plan-host' } });
  }

  /** 预览/保存后把计划区滚动到可见位置（计划在表单下方，内容较长） */
  private scrollToPlan(): void {
    window.setTimeout(() => {
      const host = this.editorHost.querySelector<HTMLElement>('[data-role="plan-host"]');
      const target = host && host.firstElementChild ? host.firstElementChild : host;
      if (target) target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }, 90);
  }

  private expectedSha(): { rulesmo?: string; artmo?: string; csf?: string } {
    return {
      rulesmo: store.fileStat('rulesmo')?.sha256 || undefined,
      artmo: store.fileStat('artmo')?.sha256 || undefined,
      csf: this.catalog?.csf?.sha256 || undefined,
    };
  }

  private buildRequest(): { request: IconPreviewRequest | null; error: string } {
    if (!this.rendered) return { request: null, error: '请先导入图片' };
    const image = this.renderer.toPayload(this.rendered);
    if (this.mode === 'replace') {
      const pcx = this.replacePcx.trim();
      if (!pcx) return { request: null, error: '请填写要替换的 PCX 文件名' };
      if (!isPcxName(pcx)) return { request: null, error: 'PCX 文件名不合法（需以 .pcx 结尾，只含字母数字下划线点短横线）' };
      // 替换模式只写一张 PCX，不生成精英图（无 AltCameo 写入目标）
      return {
        request: { mode: 'replace', replace: { pcx }, image },
        error: '',
      };
    }
    if (!this.target || !this.target.found) return { request: null, error: '请先选择并解析目标单位段' };
    const fileName = (this.pcxName.trim() || this.target.suggested?.pcxFileName || '').trim();
    if (!fileName) return { request: null, error: '请填写 PCX 文件名' };
    if (!isPcxName(fileName)) return { request: null, error: 'PCX 文件名不合法（需以 .pcx 结尾，只允许字母数字下划线点短横线）' };
    const wantElite = this.elite && this.registerOptions.writePcx;
    if (wantElite) {
      const altName = deriveAltPcxName(fileName);
      if (!isPcxName(altName)) return { request: null, error: 'AltCameo 文件名派生失败（主文件名需要以 .pcx 结尾）' };
      if (altName.toLowerCase() === fileName.toLowerCase()) return { request: null, error: 'AltCameo 文件名不能与主图标文件名相同' };
      if (!this.eliteRendered) return { request: null, error: '精英图尚未生成，请重新导入图片或取消精英化' };
    }
    const csfLabel = this.names.csfLabel.trim();
    if (this.registerOptions.writeCsf && !csfLabel) return { request: null, error: '写 CSF 时请填写 CSF 标签' };
    const altImage = wantElite && this.eliteRendered ? this.renderer.toPayload(this.eliteRendered) : undefined;
    const request: IconPreviewRequest = {
      mode: 'register',
      target: { file: 'rulesmo', section: this.target.section },
      image,
      ...(altImage ? { altImage } : {}),
      pcx: { fileName },
      names: {
        cn: this.names.cn.trim(),
        en: this.names.en.trim(),
        csfLabel,
        labelStrategy: this.names.labelStrategy,
      },
      options: {
        ...this.registerOptions,
        altCameo: wantElite,
      },
      expectedSha: this.expectedSha(),
    };
    return { request, error: '' };
  }

  private updateActionState(): void {
    this.invalidatePlan();
    const previewBtn = this.editorHost.querySelector<HTMLButtonElement>('.icon-plan-actions .btn-preview-plan');
    const { request, error } = this.buildRequest();
    if (previewBtn) {
      previewBtn.disabled = !request || this.planBusy || this.saveBusy;
      previewBtn.title = request ? '生成预览计划（不写盘）' : error;
    }
    const hint = this.editorHost.querySelector<HTMLElement>('[data-role="action-hint"]');
    if (hint) {
      hint.textContent = error && this.rendered ? error : '';
      hint.classList.toggle('field-error', Boolean(error && this.rendered));
    }
  }

  private renderPlanActions(): HTMLElement {
    const wrap = el('div', { class: 'icon-plan-actions' });
    const { error } = this.buildRequest();
    const previewBtn = button('预览计划（不写盘）', {
      kind: 'soft',
      icon: 'swap',
      className: 'btn-preview-plan',
      disabled: Boolean(error) || this.planBusy || this.saveBusy,
      onClick: () => void this.previewPlan(),
    });
    previewBtn.title = error || '生成预览计划';
    wrap.appendChild(previewBtn);
    if (this.plan) {
      wrap.appendChild(
        button(this.saveBusy ? '正在写入…' : '确认写入并备份', {
          kind: 'primary',
          icon: 'save',
          disabled: this.saveBusy,
          onClick: () => void this.confirmSave(),
        })
      );
    }
    const hint = el('span', { class: 'dim', dataset: { role: 'action-hint' } });
    wrap.appendChild(hint);
    return wrap;
  }

  private async previewPlan(): Promise<void> {
    if (this.planBusy || this.saveBusy) return;
    const { request, error } = this.buildRequest();
    if (!request) {
      toast(error || '请先完成图标配置', 'warn', 3200);
      return;
    }
    this.planBusy = true;
    this.planError = '';
    this.saveResult = null;
    const host = this.editorHost.querySelector<HTMLElement>('[data-role="plan-host"]');
    if (host) {
      clear(host);
      host.appendChild(loadingBlock('正在生成预览计划（服务端量化 + diff + 备份清单）…'));
    }
    store.setStatus('busy', '图标工坊：正在生成预览计划…');
    try {
      const plan = await api.iconPreview(request, { silent: true });
      this.plan = plan;
      this.planRequest = request;
      store.setStatus('ok', '预览计划已生成，确认后才会写盘');
    } catch (apiError) {
      this.plan = null;
      this.planRequest = null;
      this.planError = apiError instanceof Error ? apiError.message : String(apiError);
      if (apiError instanceof ApiError && apiError.isStale) {
        this.showStaleDialog(apiError);
      } else if (apiError instanceof ApiError && apiError.code === 'CONFLICT') {
        this.showConflictDialog(this.planError);
      } else {
        store.setStatus('error', `预览失败：${this.planError}`);
      }
    } finally {
      this.planBusy = false;
      this.updatePlanArea();
      if (this.plan) this.scrollToPlan();
    }
  }

  private updatePlanArea(): void {
    const host = this.editorHost.querySelector<HTMLElement>('[data-role="plan-host"]');
    if (!host) return;
    clear(host);
    if (this.saveResult) {
      host.appendChild(this.buildSaveResult(this.saveResult));
      return;
    }
    if (this.planBusy) {
      host.appendChild(loadingBlock('正在生成预览计划…'));
      return;
    }
    if (this.planError) {
      host.appendChild(
        el(
          'div',
          { class: 'icon-plan-error' },
          errorBlock(`预览失败：${this.planError}`, () => void this.previewPlan()),
          el('p', { class: 'field-hint' }, '如果是「文件已被外部修改」（STALE_FILE），请先重新加载 ini / CSF 再试。')
        )
      );
    }
    if (this.plan) {
      host.appendChild(this.buildPlan(this.plan));
      return;
    }
    host.appendChild(
      panel(
        '保存计划',
        el(
          'div',
          { class: 'icon-plan-idle' },
          el('p', { class: 'dim' }, '配置完成后点「预览计划」：会显示服务端量化后的 60×48 图标、将写入的 PCX 路径、artmo / rulesmo 字段 diff、CSF 标签变更、将备份的文件与警告；确认后才写入磁盘。'),
          this.renderPlanActions()
        ),
        []
      )
    );
  }

  private buildPlan(plan: IconPlan): HTMLElement {
    const wrap = el('div', { class: 'icon-plan' });
    const quantizedSrc = pngDataUrl(plan.image?.pngBase64 || '');
    const pcx = plan.pcx;
    wrap.appendChild(
      el(
        'div',
        { class: 'icon-plan-head' },
        el('h3', {}, '预览计划（未写盘）'),
        badge(plan.mode === 'replace' ? '替换现有图标' : '注册到单位', 'badge-mode'),
        el('div', { class: 'spacer' }),
        el('span', { class: 'dim' }, '确认写入前不会改动任何文件')
      )
    );

    const grid = el('div', { class: 'icon-plan-grid' });
    /* 量化图：普通图 +（勾选精英化时）精英图 */
    const altQuantizedSrc = pngDataUrl(plan.image?.altPngBase64 || '');
    const figure = (src: string, label: string, cls: string): HTMLElement =>
      el(
        'figure',
        { class: `plan-figure ${cls}`.trim() },
        el('img', { class: 'plan-quantized', src, alt: label, width: String(ICON_WIDTH * 4), height: String(ICON_HEIGHT * 4) }),
        el('figcaption', { class: 'dim' }, label)
      );
    grid.appendChild(
      el(
        'div',
        { class: 'plan-block plan-image-block' },
        el('div', { class: 'plan-block-title' }, '服务端 8bpp 量化预览'),
        quantizedSrc
          ? el(
              'div',
              { class: `plan-image-pair ${altQuantizedSrc ? 'has-alt' : ''}`.trim() },
              figure(quantizedSrc, `普通图（CameoPCX${plan.pcx?.fileName ? `：${plan.pcx.fileName}` : ''}）`, 'normal'),
              altQuantizedSrc ? figure(altQuantizedSrc, `精英图（AltCameoPCX${plan.pcx?.altFileName ? `：${plan.pcx.altFileName}` : ''}）`, 'elite') : null
            )
          : el('p', { class: 'dim' }, '（服务端未返回量化图）'),
        el(
          'div',
          { class: 'plan-meta dim' },
          `${plan.image?.width ?? ICON_WIDTH}×${plan.image?.height ?? ICON_HEIGHT} · 普通图 ${fmtNum(plan.image?.colors ?? 0)} 色 · ${fmtBytes(plan.image?.bytes ?? 0)}（8bpp PCX）`
        )
      )
    );
    /* PCX（普通 + 可选精英 AltCameo） */
    grid.appendChild(
      el(
        'div',
        { class: 'plan-block' },
        el('div', { class: 'plan-block-title' }, 'PCX 文件'),
        el(
          'div',
          { class: 'plan-kv' },
          infoRow('文件名', pcx?.fileName || '—', { mono: true }),
          infoRow('写入路径', pcx?.path || '—', { mono: true }),
          infoRow(
            '文件状态',
            pcx?.overwrite
              ? '游戏根已存在同名文件：将覆盖并先备份'
              : pcx?.exists
                ? '资源库存在同名文件，但游戏根无松散文件：将新建'
                : '不存在：将新建'
          ),
          infoRow('是否覆盖', pcx?.overwrite ? '是（覆盖游戏根文件）' : '否（新建）')
        ),
        pcx?.altFileName
          ? el(
              'div',
              { class: 'plan-alt-pcx' },
              el('div', { class: 'plan-block-title plan-sub-title' }, el('span', { class: 'badge badge-elite' }, '精英图'), 'AltCameoPCX'),
              el(
                'div',
                { class: 'plan-kv' },
                infoRow('文件名', pcx.altFileName, { mono: true }),
                infoRow('写入路径', pcx.altPath || '—', { mono: true }),
                infoRow(
                  '文件状态',
                  pcx.altOverwrite
                    ? '游戏根已存在同名文件：将覆盖并先备份'
                    : pcx.altExists
                      ? '资源库存在同名文件，但游戏根无松散文件：将新建'
                      : '不存在：将新建'
                ),
                infoRow('是否覆盖', pcx.altOverwrite ? '是（覆盖游戏根文件）' : '否（新建）')
              )
            )
          : null
      )
    );
    wrap.appendChild(grid);

    /* diff */
    const changesHost = el('div', { class: 'icon-plan-changes' });
    if (plan.changes?.artmo) changesHost.appendChild(this.buildArtmoDiff(plan.changes.artmo));
    if (plan.changes?.rulesmo) changesHost.appendChild(this.buildRulesmoDiff(plan.changes.rulesmo));
    if (plan.changes?.csf) changesHost.appendChild(this.buildCsfDiff(plan.changes.csf));
    if (changesHost.children.length === 0) {
      changesHost.appendChild(el('p', { class: 'dim' }, '没有 ini / CSF 变更（例如仅替换 PCX 文件）。'));
    }
    wrap.appendChild(changesHost);

    /* 备份 + 警告 */
    const metaRow = el('div', { class: 'icon-plan-meta-row' });
    metaRow.appendChild(
      el(
        'div',
        { class: 'plan-block plan-backups' },
        el('div', { class: 'plan-block-title' }, `将备份的文件（${plan.backups?.length || 0}）`),
        plan.backups && plan.backups.length > 0
          ? el('ul', { class: 'plan-path-list' }, ...plan.backups.map((path) => el('li', { class: 'mono', title: path }, path)))
          : el('p', { class: 'dim' }, '本次没有需要备份的现有文件（全部为新建）。')
      )
    );
    metaRow.appendChild(
      el(
        'div',
        { class: 'plan-block plan-warnings' },
        el('div', { class: 'plan-block-title' }, `警告（${plan.warnings?.length || 0}）`),
        plan.warnings && plan.warnings.length > 0
          ? el('ul', { class: 'warning-list' }, ...plan.warnings.map((warning) => el('li', {}, warning)))
          : el('p', { class: 'dim' }, '没有警告。')
      )
    );
    wrap.appendChild(metaRow);
    wrap.appendChild(
      el(
        'div',
        { class: 'icon-plan-footer' },
        el('span', { class: 'dim' }, '点「确认写入并备份」后：备份 → 写 PCX → 写 CSF（自校验）→ 通过 EditService 写 ini（自动备份 + 变更日志）。'),
        this.renderPlanActions()
      )
    );
    return wrap;
  }

  private buildArtmoDiff(artmo: NonNullable<IconPlan['changes']['artmo']>): HTMLElement {
    return this.buildDiffBlock(`artmo.ini · [${artmo.section}]`, artmo.create ? '新建 ART 段' : '更新字段', artmo.fields);
  }

  private buildRulesmoDiff(rulesmo: NonNullable<IconPlan['changes']['rulesmo']>): HTMLElement {
    return this.buildDiffBlock(`rulesmo.ini · [${rulesmo.section}]`, '更新字段', rulesmo.fields);
  }

  private buildDiffBlock(title: string, sub: string, fields: { key: string; oldValue: string; newValue: string }[]): HTMLElement {
    const table = el('table', { class: 'preview-table icon-diff-table' });
    table.appendChild(el('thead', {}, el('tr', {}, el('th', {}, '字段'), el('th', {}, '旧值'), el('th', {}, '新值'))));
    const tbody = el('tbody');
    for (const field of fields) {
      tbody.appendChild(
        el(
          'tr',
          {},
          el('td', { class: 'mono' }, field.key),
          el('td', { class: 'mono dim diff-old' }, field.oldValue === '' ? '（空/无）' : field.oldValue),
          el('td', { class: 'mono diff-new' }, field.newValue === '' ? '（清空）' : field.newValue)
        )
      );
    }
    table.appendChild(tbody);
    return el(
      'div',
      { class: 'plan-block plan-diff' },
      el('div', { class: 'plan-block-title' }, title, el('span', { class: 'badge' }, sub)),
      fields.length > 0 ? el('div', { class: 'preview-table-wrap' }, table) : el('p', { class: 'dim' }, '没有字段变化。')
    );
  }

  private buildCsfDiff(csf: NonNullable<IconPlan['changes']['csf']>): HTMLElement {
    const actionLabel = csf.action === 'add' ? '新增标签' : csf.action === 'update' ? '更新标签' : '无变化';
    return el(
      'div',
      { class: 'plan-block plan-diff' },
      el(
        'div',
        { class: 'plan-block-title' },
        'ra2md.csf',
        el('span', { class: `badge ${csf.action === 'unchanged' ? '' : csf.action === 'add' ? 'badge-add' : 'badge-modify'}`.trim() }, actionLabel),
        el('span', { class: 'mono dim' }, csf.label)
      ),
      el(
        'div',
        { class: 'icon-csf-diff' },
        el('div', { class: 'info-row' }, el('span', { class: 'info-label' }, '旧文本'), el('span', { class: 'info-value' }, csf.oldText || '（空）')),
        el('div', { class: 'info-row' }, el('span', { class: 'info-label' }, '新文本'), el('span', { class: 'info-value diff-new' }, csf.newText || '（空）')),
        el('div', { class: 'info-row' }, el('span', { class: 'info-label' }, '标签策略'), el('span', { class: 'info-value' }, csf.labelStrategy === 'update' ? '更新现有标签（影响共享该标签的单位）' : '新建独立标签'))
      )
    );
  }

  private buildSaveResult(result: IconSaveResult): HTMLElement {
    const wrap = el('div', { class: 'icon-save-result' });
    wrap.appendChild(
      el(
        'div',
        { class: 'icon-save-head' },
        icon('check-circle', 20),
        el('div', {}, el('h3', {}, '保存成功'), el('p', { class: 'dim' }, '已写入并备份，建议重开游戏确认图标效果。')),
        el('div', { class: 'spacer' }),
        button('查看备份与日志', { kind: 'ghost', icon: 'database', onClick: () => store.go('backup') }),
        button('刷新图标库', { kind: 'soft', icon: 'refresh', onClick: () => void this.loadCatalog(true) })
      )
    );
    const resultImages = this.buildResultImages();
    if (resultImages) wrap.appendChild(resultImages);
    /* v1.10：图标已登记到「自建内容」，提供跳转入口 */
    if (result.createdIcon) {
      const created = result.createdIcon;
      wrap.appendChild(
        el(
          'div',
          { class: 'icon-created-banner', dataset: { role: 'created-banner' } },
          icon('folder', 18),
          el(
            'div',
            { class: 'icon-created-main' },
            el('strong', {}, '已登记到自建内容'),
            el('div', { class: 'icon-created-line mono' }, `${created.targetSection} / ${created.pcx}${created.altPcx ? ` + ${created.altPcx}` : ''}`),
            el(
              'div',
              { class: 'dim' },
              `${KIND_LABEL[created.kind] || created.kind} · ${created.createdArtSection ? '新建 ART 段' : '复用 ART 段'}${created.cn ? ` · ${created.cn}` : ''}${created.csfLabel ? ` · ${created.csfLabel}` : ''}`
            )
          ),
          el('div', { class: 'spacer' }),
          button('去自建内容查看', { kind: 'soft', sm: true, icon: 'folder', onClick: () => store.go('created') })
        )
      );
    }
    const grid = el('div', { class: 'icon-result-grid' });
    grid.appendChild(
      el(
        'div',
        { class: 'plan-block' },
        el('div', { class: 'plan-block-title' }, 'PCX 文件'),
        el(
          'div',
          { class: 'info-list' },
          infoRow('文件名', result.pcx?.fileName || '—', { mono: true }),
          infoRow('路径', result.pcx?.path || '—', { mono: true }),
          infoRow('大小', fmtBytes(result.pcx?.bytes ?? 0)),
          infoRow('sha256', result.pcx?.sha256 ? shortSha(result.pcx.sha256) : '—', { mono: true, title: result.pcx?.sha256 }),
          infoRow('覆盖已有', result.pcx?.overwritten ? '是' : '否（新建）')
        ),
        result.pcx?.alt
          ? el(
              'div',
              { class: 'plan-alt-pcx' },
              el('div', { class: 'plan-block-title plan-sub-title' }, el('span', { class: 'badge badge-elite' }, '精英图'), 'AltCameoPCX'),
              el(
                'div',
                { class: 'info-list' },
                infoRow('文件名', result.pcx.alt.fileName, { mono: true }),
                infoRow('路径', result.pcx.alt.path || '—', { mono: true }),
                infoRow('大小', fmtBytes(result.pcx.alt.bytes)),
                infoRow('sha256', result.pcx.alt.sha256 ? shortSha(result.pcx.alt.sha256) : '—', { mono: true, title: result.pcx.alt.sha256 }),
                infoRow('覆盖已有', result.pcx.alt.overwritten ? '是' : '否（新建）')
              )
            )
          : null
      )
    );
    if (result.csf) {
      grid.appendChild(
        el(
          'div',
          { class: 'plan-block' },
          el('div', { class: 'plan-block-title' }, 'ra2md.csf'),
          el(
            'div',
            { class: 'info-list' },
            infoRow('标签', result.csf.label, { mono: true }),
            infoRow('动作', result.csf.action === 'add' ? '新增' : '更新'),
            infoRow('大小', fmtBytes(result.csf.bytes)),
            infoRow('sha256', shortSha(result.csf.sha256), { mono: true, title: result.csf.sha256 })
          )
        )
      );
    }
    grid.appendChild(
      el(
        'div',
        { class: 'plan-block' },
        el('div', { class: 'plan-block-title' }, `ini 与备份（备份 ${result.backups?.length || 0} 份）`),
        result.files && result.files.length > 0
          ? el(
              'div',
              { class: 'info-list' },
              ...result.files.map((file) => infoRow(file.file === 'rulesmo' ? 'rulesmo.ini' : 'artmo.ini', `${fmtBytes(file.bytes)} · ${fmtNum(file.lines)} 行 · ${fmtNum(file.sections)} 段`))
            )
          : el('p', { class: 'dim' }, '没有 ini 文件变化。'),
        result.backups && result.backups.length > 0
          ? el('ul', { class: 'plan-path-list' }, ...result.backups.map((backup) => el('li', { class: 'mono', title: backup.path }, backup.name || baseName(backup.path))))
          : null
      )
    );
    wrap.appendChild(grid);
    if (result.warnings && result.warnings.length > 0) {
      wrap.appendChild(
        el(
          'div',
          { class: 'plan-block plan-warnings' },
          el('div', { class: 'plan-block-title' }, `警告（${result.warnings.length}）`),
          el('ul', { class: 'warning-list' }, ...result.warnings.map((warning) => el('li', {}, warning)))
        )
      );
    }
    wrap.appendChild(
      el(
        'div',
        { class: 'icon-save-actions' },
        this.saveResultTarget
          ? button('打开目标段', { kind: 'ghost', icon: 'external', onClick: () => store.openSection('rulesmo', this.saveResultTarget) })
          : null,
        button('继续制作下一个图标', {
          kind: 'soft',
          icon: 'plus',
          onClick: () => {
            this.saveResult = null;
            this.saveResultTarget = '';
            this.plan = null;
            this.planError = '';
            this.renderEditor();
          },
        })
      )
    );
    return wrap;
  }

  /** 保存结果面板顶部的两张图（普通 + 精英，来自本次前端渲染） */
  private buildResultImages(): HTMLElement | null {
    const normal = this.rendered;
    const elite = this.eliteRendered;
    if (!normal && !elite) return null;
    const row = el('div', { class: 'icon-result-images' });
    if (normal) {
      row.appendChild(
        el(
          'figure',
          { class: 'result-figure' },
          el('img', { class: 'icon-result-img', src: normal.dataUrl, alt: '普通图标', width: String(ICON_WIDTH * 2), height: String(ICON_HEIGHT * 2) }),
          el('figcaption', { class: 'dim' }, '普通图标（CameoPCX）')
        )
      );
    }
    if (elite) {
      row.appendChild(
        el(
          'figure',
          { class: 'result-figure' },
          el('img', { class: 'icon-result-img', src: elite.dataUrl, alt: '精英图标', width: String(ICON_WIDTH * 2), height: String(ICON_HEIGHT * 2) }),
          el('figcaption', { class: 'dim' }, '精英图标（AltCameoPCX，含军衔标）')
        )
      );
    }
    return row;
  }

  private async confirmSave(): Promise<void> {
    if (this.saveBusy || !this.planRequest) return;
    const request = this.planRequest;
    const plan = this.plan;
    const fileTargets: string[] = [];
    if (request.mode === 'replace') fileTargets.push(`游戏根\\${request.replace?.pcx || ''}`);
    else {
      fileTargets.push(`游戏根\\${request.pcx?.fileName || ''}`);
      if (request.options?.writeCsf) fileTargets.push('ra2md.csf');
      if (request.options?.updateArtmo) fileTargets.push('artmo.ini');
      if (request.options?.updateRulesmo) fileTargets.push('rulesmo.ini');
    }
    const ok = await confirmDialog({
      title: '确认写入图标并备份？',
      message: `将写入 ${fileTargets.length} 个文件；写前自动备份${plan?.backups?.length ? `（${plan.backups.length} 个现有文件）` : ''}。保存过程中请勿关闭服务。`,
      body: el(
        'div',
        {},
        el('p', { class: 'warn-text' }, '这是真实的游戏文件写入操作：PCX / CSF / ini 会被修改（可从工具备份目录恢复）。'),
        el('ul', { class: 'warning-list' }, ...fileTargets.map((item) => el('li', { class: 'mono' }, item)))
      ),
      confirmText: '确认写入',
      danger: true,
    });
    if (!ok) return;
    this.saveResultTarget = request.mode === 'register' ? request.target?.section || '' : request.replace?.pcx || '';
    this.saveBusy = true;
    store.setStatus('busy', '图标工坊：正在备份并写入文件…');
    const host = this.editorHost.querySelector<HTMLElement>('[data-role="plan-host"]');
    if (host) {
      clear(host);
      host.appendChild(loadingBlock('正在备份并写入 PCX / CSF / ini…'));
    }
    try {
      const result = await api.iconSave(request, { silent: true });
      this.saveResult = result;
      this.plan = null;
      this.planRequest = null;
      this.planError = '';
      toast('图标已保存并备份', 'ok', 4200);
      store.setStatus('ok', `图标已写入：${result.pcx?.fileName || ''}${result.csf ? ` · CSF ${result.csf.action === 'add' ? '新增' : '更新'}` : ''}`);
      // 刷新图标库与文件 sha
      catalogCache = null;
      await store.refreshMeta({ silent: true });
      await this.loadCatalog(true);
      if (result.warnings && result.warnings.length > 0) {
        toast(`保存完成，但有 ${result.warnings.length} 条警告（见结果面板）`, 'warn', 5000);
      }
    } catch (apiError) {
      this.planError = apiError instanceof Error ? apiError.message : String(apiError);
      if (apiError instanceof ApiError && apiError.isStale) this.showStaleDialog(apiError);
      else if (apiError instanceof ApiError && apiError.code === 'CONFLICT') this.showConflictDialog(this.planError);
      else store.setStatus('error', `保存失败：${this.planError}`);
      toastError(apiError, '图标保存失败');
    } finally {
      this.saveBusy = false;
      this.updatePlanArea();
      if (this.saveResult) this.scrollToPlan();
    }
  }

  private showStaleDialog(error: ApiError): void {
    openModal({
      title: '文件已被外部修改',
      subtitle: '错误码：STALE_FILE',
      size: 'md',
      closable: false,
      body: el(
        'div',
        { class: 'stale-body' },
        el('p', {}, error.message || '保存前校验发现 ini / CSF 的 sha256 与页面加载时不一致，说明文件已被其它程序改动。为避免覆盖外部修改，本次操作已取消。'),
        el('p', { class: 'warn-text' }, '点「重新加载」会重新读取磁盘上的 ini 文件；CSF / PCX 请点右上角「刷新图标库」后再试。')
      ),
      actions: [
        { label: '稍后处理', kind: 'ghost' },
        {
          label: '重新加载 ini',
          kind: 'primary',
          icon: 'refresh',
          onClick: () => store.requestReload('图标保存冲突，重新加载'),
        },
      ],
    });
  }

  private showConflictDialog(message: string): void {
    openModal({
      title: '保存被拒绝（CONFLICT）',
      size: 'md',
      body: el(
        'div',
        {},
        el('p', {}, message),
        el('p', { class: 'field-hint' }, '常见原因：PNG/PCX 文件被游戏或其它程序占用、CSF 标签冲突、ART 段被多个单位共享。请关闭游戏或调整选项后重试。')
      ),
      actions: [{ label: '知道了', kind: 'primary' }],
    });
  }

  /* ============================ CSF 标签浏览器 ============================ */

  private openCsfBrowser(): void {
    const listHost = el('div', { class: 'csf-browser-list scroll' });
    const search = searchInput('搜索 CSF 标签 / 文本…', '', (value) => {
      window.clearTimeout(this.csfBrowserTimer);
      this.csfBrowserTimer = window.setTimeout(() => void load(value.trim()), 240);
    });
    let selected: IconCsfItem | null = null;
    const selectedHost = el('div', { class: 'csf-browser-selected dim' }, '点击标签可选用（写入「CSF 标签」输入框）');
    const previewHost = el('div', { class: 'csf-browser-preview dim' });
    const load = async (query: string): Promise<void> => {
      clear(listHost);
      listHost.appendChild(loadingBlock('正在读取 CSF…'));
      try {
        const result = await api.iconCsf({ q: query, limit: 200 }, { silent: true });
        clear(listHost);
        const meta = result.meta;
        if (meta) {
          listHost.appendChild(
            el(
              'div',
              { class: 'csf-browser-meta dim' },
              `文件：${meta.path} · ${fmtBytes(meta.bytes)} · 标签 ${fmtNum(meta.labels)} · 字符串 ${fmtNum(meta.strings)}${meta.language ? ` · ${meta.language}` : ''}`
            )
          );
        }
        if (!result.items || result.items.length === 0) {
          listHost.appendChild(emptyState({ icon: 'book', title: '没有匹配的 CSF 标签', desc: '试试标签的一部分，例如 Name: 或 PANTHER。' }));
          return;
        }
        const list = el('div', { class: 'csf-browser-items' });
        for (const item of result.items) {
          list.appendChild(
            el(
              'button',
              {
                class: 'csf-browser-item',
                type: 'button',
                on: {
                  click: () => {
                    selected = item;
                    for (const node of Array.from(list.children)) node.classList.remove('active');
                    const current = Array.from(list.children).find((node) => node.textContent?.includes(item.label));
                    if (current) current.classList.add('active');
                    selectedHost.classList.remove('dim');
                    selectedHost.textContent = `已选择：${item.label}`;
                    previewHost.classList.remove('dim');
                    previewHost.textContent = item.text;
                  },
                },
              },
              el('span', { class: 'mono csf-item-label' }, item.label),
              el('span', { class: 'csf-item-text' }, truncate(item.text, 70))
            )
          );
        }
        listHost.appendChild(list);
      } catch (error) {
        clear(listHost);
        listHost.appendChild(errorBlock(`CSF 读取失败：${error instanceof Error ? error.message : String(error)}`, () => void load(query)));
      }
    };
    void load('');
    openModal({
      title: 'CSF 标签浏览器',
      subtitle: 'ra2md.csf 只决定显示名；图标文件由 CameoPCX / SidebarPCX 决定。',
      size: 'lg',
      body: el('div', { class: 'csf-browser' }, search, selectedHost, previewHost, listHost),
      actions: [
        { label: '取消', kind: 'ghost' },
        {
          label: '使用所选标签',
          kind: 'primary',
          icon: 'check',
          onClick: (handle) => {
            if (!selected) {
              toast('请先点击一个 CSF 标签', 'warn', 2600);
              return false;
            }
            this.names.csfLabel = selected.label;
            this.csfTextHint = selected.text;
            this.plan = null;
            handle.close();
            this.renderEditor();
            return false;
          },
        },
      ],
    });
  }

  private csfBrowserTimer = 0;
}

/* ============================ 工具 ============================ */

function joinPath(dir: string, name: string): string {
  if (!dir) return name;
  const trimmed = dir.replace(/[\\/]+$/, '');
  const separator = trimmed.includes('\\') ? '\\' : '/';
  return `${trimmed}${separator}${name}`;
}

/** 视图入口 */
export function renderIconsView(ctx: ViewContext): void {
  const view = new IconsView(ctx);
  view.mount();
}
