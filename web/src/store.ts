/**
 * 应用状态与数据动作（无 UI 依赖）。
 *
 * - 状态：meta/settings/界面记忆/搜索结果/多标签/每标签 pending 变更/星标/文件 sha 跟踪/状态条
 * - 事件：subscribe(fn) 订阅任意状态变化；视图按需局部重绘
 * - 持久化：界面记忆防抖 PUT /api/ui-state；关闭页面前用 keepalive 兜底
 * - UI 流程（保存预览、克隆弹窗、重新加载确认）通过 setHandlers 由 main.ts 注入，避免循环依赖
 */
import type {
  BackupInfo,
  FileId,
  FileStat,
  KbField,
  Meta,
  PendingEdit,
  RefEdge,
  RefsResult,
  RouteName,
  SaveChange,
  SearchItem,
  SectionMeta,
  SectionType,
  SectionView,
  Settings,
  SortState,
  StarsResult,
  UiState,
} from './types.js';
import { api, ApiError } from './api.js';
import { debounce, LatestOnly } from './dom.js';

export const MAX_TABS = 12;
export const SEARCH_LIMIT = 500;

/** 单个编辑标签的全部状态 */
export interface EditorTab {
  id: string;
  file: FileId;
  name: string;
  view: SectionView | null;
  refs: RefsResult | null;
  loading: boolean;
  error: string;
  /** key → 新值；null 表示删除该键（仅限原本存在的键） */
  pending: Map<string, string | null>;
  /** 打开时的原始值快照（只含原本存在的键） */
  original: Map<string, string>;
  /** 打开时的段名/中文名（view 未加载时用于标签标题） */
  cn: string;
  en: string;
  type: SectionType;
  filter: string;
  sort: SortState;
  showRaw: boolean;
  showRefs: boolean;
  showPreview: boolean;
  /** 滚动位置（切标签恢复） */
  scrollTop: number;
  /** 每次从磁盘/接口重新加载段时 +1，供视图判断是否需要重建字段表 */
  version: number;
}

export type StatusKind = 'idle' | 'busy' | 'ok' | 'warn' | 'error';

export interface SearchState {
  q: string;
  types: Set<SectionType>;
  starredOnly: boolean;
  items: SearchItem[];
  total: number;
  loading: boolean;
  error: string;
  activeIndex: number;
  loaded: boolean;
}

/** 全局应用状态（只读消费；修改请走 Store 方法） */
export interface AppState {
  booted: boolean;
  bootError: string;
  meta: Meta | null;
  settings: Settings | null;
  ui: UiState;
  route: RouteName;
  cloneTarget: { file: FileId; name: string } | null;
  search: SearchState;
  tabs: EditorTab[];
  activeTabId: string | null;
  stars: { rulesmo: Set<string>; artmo: Set<string> };
  knownSha: Record<FileId, string>;
  externalChange: { file: FileId; sha: string }[];
  saving: boolean;
  status: { kind: StatusKind; text: string };
  staleConflict: boolean;
  kbAllFields: KbField[] | null;
  kbAllFieldsLoading: boolean;
}

export interface UiHandlers {
  saveAll: () => void;
  openClone: () => void;
  reloadAll: (reason: string) => void;
  showHelp: () => void;
}

type Listener = (state: AppState) => void;

function emptySearch(): AppState['search'] {
  return { q: '', types: new Set<SectionType>(), starredOnly: false, items: [], total: 0, loading: false, error: '', activeIndex: -1, loaded: false };
}

function createInitialState(): AppState {
  return {
    booted: false,
    bootError: '',
    meta: null,
    settings: null,
    ui: {},
    route: 'editor',
    cloneTarget: null,
    search: emptySearch(),
    tabs: [],
    activeTabId: null,
    stars: { rulesmo: new Set<string>(), artmo: new Set<string>() },
    knownSha: { rulesmo: '', artmo: '' },
    externalChange: [],
    saving: false,
    status: { kind: 'idle', text: '就绪' },
    staleConflict: false,
    kbAllFields: null,
    kbAllFieldsLoading: false,
  };
}

class Store {
  state: AppState = createInitialState();
  private listeners = new Set<Listener>();
  private handlers: UiHandlers | null = null;
  private uiProviders = new Set<() => Record<string, unknown>>();
  private searchLatest = new LatestOnly();
  private uiSaveDebounced = debounce(() => this.flushUi(), 800);
  private metaRefreshAt = 0;

  /* ---------------- 订阅 / 基础 ---------------- */

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(this.state);
      } catch (error) {
        console.error('[store] 监听器异常', error);
      }
    }
  }

  setHandlers(handlers: UiHandlers): void {
    this.handlers = handlers;
  }

  /** 视图注册自己的界面记忆片段 */
  registerUiProvider(provider: () => Record<string, unknown>): () => void {
    this.uiProviders.add(provider);
    return () => this.uiProviders.delete(provider);
  }

  setStatus(kind: StatusKind, text: string): void {
    this.state.status = { kind, text };
    this.emit();
  }

  clearStatus(): void {
    this.state.status = { kind: 'idle', text: '就绪' };
    this.emit();
  }

  /* ---------------- 启动加载 ---------------- */

  async boot(): Promise<void> {
    const failures: string[] = [];
    const [metaResult, settingsResult, uiResult, starsResult] = await Promise.allSettled([
      api.meta({ silent: true }),
      api.settings({ silent: true }),
      api.uiState({ silent: true }),
      api.stars({ silent: true }),
    ]);

    if (metaResult.status === 'fulfilled') {
      this.state.meta = metaResult.value;
      this.state.knownSha = {
        rulesmo: metaResult.value.files?.rulesmo?.sha256 || '',
        artmo: metaResult.value.files?.artmo?.sha256 || '',
      };
      if (metaResult.value.warnings?.length) {
        failures.push(...metaResult.value.warnings);
      }
    } else {
      const error = metaResult.reason as ApiError;
      this.state.bootError = error instanceof Error ? error.message : '无法获取服务元信息';
    }

    if (settingsResult.status === 'fulfilled') this.state.settings = settingsResult.value;
    else failures.push('读取设置失败，将使用默认值。');

    if (uiResult.status === 'fulfilled' && uiResult.value && typeof uiResult.value === 'object') {
      this.state.ui = uiResult.value as UiState;
    }

    if (starsResult.status === 'fulfilled') {
      this.applyStars(starsResult.value);
    }

    if (this.state.ui.route) this.state.route = this.state.ui.route;
    this.state.booted = true;
    if (failures.length) this.setStatus('warn', failures[0]);
    this.emit();

    if (this.state.bootError) return;

    // 恢复上次打开的标签（失败不影响使用）
    const savedTabs = Array.isArray(this.state.ui.editorTabs) ? this.state.ui.editorTabs : [];
    const openList = savedTabs.filter((item) => item && (item.file === 'rulesmo' || item.file === 'artmo') && item.name);
    for (const item of openList.slice(0, MAX_TABS)) {
      await this.openTab(item.file, item.name, { activate: false, silent: true });
    }
    const activeId = typeof this.state.ui.activeTabId === 'string' ? this.state.ui.activeTabId : null;
    if (activeId && this.state.tabs.some((tab) => tab.id === activeId)) {
      this.state.activeTabId = activeId;
    } else if (this.state.tabs.length > 0) {
      this.state.activeTabId = this.state.tabs[0].id;
    }

    const searchUi = this.state.ui.search;
    if (searchUi) {
      this.state.search.q = searchUi.q || '';
      if (Array.isArray(searchUi.types)) this.state.search.types = new Set(searchUi.types);
      this.state.search.starredOnly = Boolean(searchUi.starredOnly);
    }
    this.emit();
    void this.runSearch();
  }

  private applyStars(result: StarsResult): void {
    this.state.stars = {
      rulesmo: new Set(Array.isArray(result.rulesmo) ? result.rulesmo : []),
      artmo: new Set(Array.isArray(result.artmo) ? result.artmo : []),
    };
  }

  /* ---------------- 主题 / 路由 ---------------- */

  setTheme(theme: 'dark' | 'light'): void {
    this.state.ui.theme = theme;
    document.documentElement.dataset.theme = theme;
    this.emit();
    this.saveUi();
  }

  applyThemeFromUi(): void {
    const theme = this.state.ui.theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = theme;
  }

  /** 解析 hash：支持 #/clone/:file/:name */
  parseRoute(): void {
    const hash = (location.hash || '').replace(/^#\/?/, '');
    const parts = hash.split('/').filter(Boolean);
    const known: RouteName[] = ['editor', 'created', 'dictionary', 'review', 'stats', 'backup', 'settings', 'clone', 'icons'];
    const candidate = parts[0] as RouteName;
    const route: RouteName = known.includes(candidate) ? candidate : 'editor';
    this.state.route = route;
    if (route === 'clone') {
      const file = parts[1] === 'artmo' ? 'artmo' : parts[1] === 'rulesmo' ? 'rulesmo' : null;
      const name = parts[2] ? decodeURIComponent(parts[2]) : null;
      this.state.cloneTarget = file && name ? { file, name } : null;
    } else {
      this.state.cloneTarget = null;
    }
    this.emit();
  }

  go(route: RouteName, fileName?: FileId, sectionName?: string): void {
    let hash = `#/${route}`;
    if (route === 'clone' && fileName && sectionName) {
      hash += `/${fileName}/${encodeURIComponent(sectionName)}`;
    }
    if (location.hash === hash) {
      this.parseRoute();
    } else {
      location.hash = hash;
    }
  }

  /* ---------------- 文件 / 元信息刷新 ---------------- */

  get knownMeta(): Meta | null {
    return this.state.meta;
  }

  fileStat(file: FileId): FileStat | null {
    const meta = this.state.meta;
    if (!meta || !meta.files) return null;
    const value = (meta.files as Record<string, FileStat | undefined>)[file];
    return value || null;
  }

  expectedSha(): Record<FileId, string> {
    return {
      rulesmo: this.fileStat('rulesmo')?.sha256 || this.state.knownSha.rulesmo || '',
      artmo: this.fileStat('artmo')?.sha256 || this.state.knownSha.artmo || '',
    };
  }

  applyFileStats(files: FileStat[] | null | undefined): void {
    if (!files || !Array.isArray(files)) return;
    const meta = this.state.meta;
    if (!meta) return;
    for (const stat of files) {
      if (!stat || (stat.file !== 'rulesmo' && stat.file !== 'artmo')) continue;
      (meta.files as Record<string, FileStat>)[stat.file] = stat;
      this.state.knownSha[stat.file] = stat.sha256;
    }
  }

  /** 重新拉取 /api/meta；detectExternal=true 时比较 sha 并记录外部修改。 */
  async refreshMeta(options: { silent?: boolean; detectExternal?: boolean } = {}): Promise<void> {
    try {
      const meta = await api.meta({ silent: options.silent !== false });
      this.state.meta = meta;
      const changes: { file: FileId; sha: string }[] = [];
      for (const file of ['rulesmo', 'artmo'] as FileId[]) {
        const nextSha = meta.files?.[file]?.sha256 || '';
        const known = this.state.knownSha[file];
        if (options.detectExternal && known && nextSha && nextSha !== known) {
          changes.push({ file, sha: nextSha });
        }
        if (!options.detectExternal) this.state.knownSha[file] = nextSha;
      }
      if (options.detectExternal) {
        this.state.externalChange = changes;
        if (changes.length > 0) {
          this.setStatus('warn', `检测到 ${changes.map((item) => (item.file === 'rulesmo' ? 'rulesmo.ini' : 'artmo.ini')).join('、')} 被外部修改`);
        }
      }
      this.emit();
    } catch (error) {
      if (options.silent === false) throw error;
    }
  }

  /** 窗口聚焦时检查外部修改（节流 5 秒） */
  async checkExternalChanges(): Promise<void> {
    const now = Date.now();
    if (now - this.metaRefreshAt < 5000) return;
    this.metaRefreshAt = now;
    await this.refreshMeta({ detectExternal: true });
  }

  /** 接受外部修改（把当前 sha 记为已知，不重新加载段） */
  dismissExternalChange(): void {
    for (const change of this.state.externalChange) {
      this.state.knownSha[change.file] = change.sha;
    }
    this.state.externalChange = [];
    this.setStatus('idle', '已忽略外部修改提示（下次保存仍会校验 sha）');
  }

  requestReload(reason: string): void {
    if (this.handlers) this.handlers.reloadAll(reason);
  }

  /* ---------------- 星标 ---------------- */

  isStarred(file: FileId, name: string): boolean {
    return this.state.stars[file]?.has(name) || false;
  }

  async toggleStar(file: FileId, name: string, force?: boolean): Promise<void> {
    const target = force !== undefined ? force : !this.isStarred(file, name);
    const set = this.state.stars[file];
    if (target) set.add(name);
    else set.delete(name);
    this.emit();
    try {
      await api.setStar(file, name, target, { silent: true });
      this.setStatus('ok', target ? `已星标 ${name}` : `已取消星标 ${name}`);
    } catch (error) {
      if (target) set.delete(name);
      else set.add(name);
      this.emit();
      this.setStatus('error', `星标保存失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /* ---------------- 搜索 ---------------- */

  setSearchQuery(query: string): void {
    this.state.search.q = query;
    this.emit();
    this.saveUi();
    void this.runSearch();
  }

  setSearchTypes(types: Set<SectionType>): void {
    this.state.search.types = types;
    this.emit();
    this.saveUi();
    void this.runSearch();
  }

  setStarredOnly(value: boolean): void {
    this.state.search.starredOnly = value;
    this.emit();
    this.saveUi();
    void this.runSearch();
  }

  async runSearch(): Promise<void> {
    const { q, types, starredOnly } = this.state.search;
    const search = this.state.search;
    search.loading = true;
    search.error = '';
    this.emit();
    const result = await this.searchLatest.run((signal) =>
      api.search(
        {
          q,
          types: Array.from(types),
          limit: SEARCH_LIMIT,
          offset: 0,
          starredOnly,
        },
        { silent: true, signal }
      )
    );
    if (result === null) return;
    try {
      search.items = Array.isArray(result.items) ? result.items : [];
      search.total = result.total || 0;
      search.activeIndex = search.items.length > 0 ? 0 : -1;
      search.loading = false;
      search.loaded = true;
    } catch (error) {
      search.loading = false;
      search.error = error instanceof Error ? error.message : String(error);
    }
    this.emit();
  }

  setSearchActiveIndex(index: number): void {
    this.state.search.activeIndex = index;
    this.emit();
  }

  /** 按显示顺序合并排序（星标置顶由服务端处理；这里保持后端顺序） */
  searchItems(): SearchItem[] {
    return this.state.search.items;
  }

  /* ---------------- 标签 ---------------- */

  findTab(file: FileId, name: string): EditorTab | null {
    return this.state.tabs.find((tab) => tab.file === file && tab.name.toLowerCase() === name.toLowerCase()) || null;
  }

  tabById(id: string | null): EditorTab | null {
    if (!id) return null;
    return this.state.tabs.find((tab) => tab.id === id) || null;
  }

  activeTab(): EditorTab | null {
    return this.tabById(this.state.activeTabId);
  }

  static tabId(file: FileId, name: string): string {
    return `${file}:${name}`;
  }

  async openTab(file: FileId, name: string, options: { activate?: boolean; silent?: boolean } = {}): Promise<EditorTab | null> {
    const existing = this.findTab(file, name);
    if (existing) {
      if (options.activate !== false) this.activateTab(existing.id);
      return existing;
    }
    if (this.state.tabs.length >= MAX_TABS) {
      if (!options.silent) this.setStatus('warn', `最多同时打开 ${MAX_TABS} 个标签，请先关闭一些标签。`);
      return null;
    }
    const tab: EditorTab = {
      id: Store.tabId(file, name),
      file,
      name,
      view: null,
      refs: null,
      loading: true,
      error: '',
      pending: new Map<string, string | null>(),
      original: new Map<string, string>(),
      cn: '',
      en: '',
      type: 'other',
      filter: '',
      sort: { key: 'line', dir: 1 },
      showRaw: false,
      showRefs: false,
      showPreview: false,
      scrollTop: 0,
      version: 0,
    };
    this.state.tabs.push(tab);
    if (options.activate !== false) this.state.activeTabId = tab.id;
    this.emit();
    this.saveUi();
    await this.loadTab(tab, options.silent === true);
    return tab;
  }

  async loadTab(tab: EditorTab, silent = false): Promise<void> {
    tab.loading = true;
    tab.error = '';
    this.emit();
    try {
      const view = await api.section(tab.file, tab.name, { silent: true });
      tab.view = view;
      tab.loading = false;
      tab.version = (tab.version || 0) + 1;
      tab.cn = view.meta?.cn || '';
      tab.en = view.meta?.en || '';
      tab.type = view.meta?.type || 'other';
      tab.original = new Map<string, string>();
      for (const keyValue of view.keys || []) {
        if (!tab.original.has(keyValue.key)) tab.original.set(keyValue.key, keyValue.value);
      }
      for (const row of view.fields || []) {
        if (!tab.original.has(row.key)) tab.original.set(row.key, row.value);
      }
      // 段已重新加载：以最新内容为准，丢弃过期的 pending 中与原始值相同的项
      for (const key of Array.from(tab.pending.keys())) {
        const original = tab.original.get(key);
        const value = tab.pending.get(key);
        if (value === null && original === undefined) tab.pending.delete(key);
        else if (value !== null && original !== undefined && value === original) tab.pending.delete(key);
      }
      // 引用（失败不影响主功能）
      try {
        tab.refs = await api.refs(tab.file, tab.name, { silent: true });
      } catch {
        tab.refs = view ? { outgoing: view.outgoing || [], incoming: view.incoming || [] } : null;
      }
      this.emit();
      if (this.state.activeTabId === tab.id) this.saveUi();
    } catch (error) {
      tab.loading = false;
      tab.error = error instanceof ApiError ? error.message : error instanceof Error ? error.message : String(error);
      this.emit();
      if (!silent) this.setStatus('error', `打开 ${tab.name} 失败：${tab.error}`);
    }
  }

  activateTab(id: string | null): void {
    if (!id || !this.tabById(id)) return;
    this.state.activeTabId = id;
    this.emit();
    this.saveUi();
  }

  closeTab(id: string): void {
    const index = this.state.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return;
    this.state.tabs.splice(index, 1);
    if (this.state.activeTabId === id) {
      const next = this.state.tabs[Math.min(index, this.state.tabs.length - 1)];
      this.state.activeTabId = next ? next.id : null;
    }
    this.emit();
    this.saveUi();
  }

  closeOtherTabs(id: string): void {
    this.state.tabs = this.state.tabs.filter((tab) => tab.id === id);
    this.state.activeTabId = this.state.tabs.length ? id : null;
    this.emit();
    this.saveUi();
  }

  closeAllTabs(): void {
    this.state.tabs = [];
    this.state.activeTabId = null;
    this.emit();
    this.saveUi();
  }

  cycleTab(delta: number): void {
    if (this.state.tabs.length === 0) return;
    const index = this.state.tabs.findIndex((tab) => tab.id === this.state.activeTabId);
    const next = (index + delta + this.state.tabs.length) % this.state.tabs.length;
    this.activateTab(this.state.tabs[next].id);
  }

  /** 关闭全部标签前若有未保存修改，返回有修改的标签数（main 用来确认） */
  dirtyTabs(): EditorTab[] {
    return this.state.tabs.filter((tab) => tab.pending.size > 0);
  }

  setTabFilter(id: string, filter: string): void {
    const tab = this.tabById(id);
    if (!tab) return;
    tab.filter = filter;
    this.emit();
  }

  setTabSort(id: string, sort: SortState): void {
    const tab = this.tabById(id);
    if (!tab) return;
    tab.sort = sort;
    this.emit();
    this.saveUi();
  }

  toggleTabPanel(id: string, panel: 'raw' | 'refs' | 'preview'): void {
    const tab = this.tabById(id);
    if (!tab) return;
    if (panel === 'raw') tab.showRaw = !tab.showRaw;
    if (panel === 'refs') tab.showRefs = !tab.showRefs;
    if (panel === 'preview') tab.showPreview = !tab.showPreview;
    this.emit();
    this.saveUi();
  }

  setTabScroll(id: string, scrollTop: number): void {
    const tab = this.tabById(id);
    if (tab) tab.scrollTop = scrollTop;
  }

  /* ---------------- 字段 pending 编辑 ---------------- */

  setPending(tabId: string, key: string, value: string | null): void {
    const tab = this.tabById(tabId);
    if (!tab) return;
    const original = tab.original.get(key);
    if (value === null) {
      if (original === undefined) tab.pending.delete(key);
      else tab.pending.set(key, null);
    } else if (original === undefined) {
      if (value === '') tab.pending.set(key, '');
      else tab.pending.set(key, value);
    } else if (value === original) {
      tab.pending.delete(key);
    } else {
      tab.pending.set(key, value);
    }
    this.emit();
    this.saveUi();
  }

  revertPending(tabId: string, key: string): void {
    const tab = this.tabById(tabId);
    if (!tab) return;
    tab.pending.delete(key);
    this.emit();
  }

  revertAllPending(tabId: string): void {
    const tab = this.tabById(tabId);
    if (!tab) return;
    tab.pending.clear();
    this.emit();
  }

  /** 组合当前标签的可见字段行 + pending（用于渲染/预览） */
  pendingEdits(tab: EditorTab): PendingEdit[] {
    const edits: PendingEdit[] = [];
    for (const key of Array.from(tab.pending.keys())) {
      const value = tab.pending.get(key);
      const original = tab.original.get(key);
      edits.push({ key, value: value === undefined ? null : value, original: original === undefined ? null : original });
    }
    return edits;
  }

  tabChanges(tab: EditorTab): SaveChange[] {
    const changes: SaveChange[] = [];
    for (const key of Array.from(tab.pending.keys())) {
      const value = tab.pending.get(key);
      changes.push({ file: tab.file, section: tab.name, key, value: value === undefined ? null : value });
    }
    return changes;
  }

  allChanges(): SaveChange[] {
    const changes: SaveChange[] = [];
    for (const tab of this.state.tabs) {
      if (tab.pending.size > 0) changes.push(...this.tabChanges(tab));
    }
    return changes;
  }

  totalPending(): number {
    return this.state.tabs.reduce((sum, tab) => sum + tab.pending.size, 0);
  }

  hasPending(): boolean {
    return this.totalPending() > 0;
  }

  /* ---------------- 保存 ---------------- */

  requestSave(): void {
    if (this.handlers) this.handlers.saveAll();
  }

  requestClone(): void {
    if (this.handlers) this.handlers.openClone();
  }

  requestHelp(): void {
    if (this.handlers) this.handlers.showHelp();
  }

  /** 保存成功后：更新 sha、清空 pending、刷新受影响标签与元信息 */
  async applySaveSuccess(files: FileStat[] | null | undefined, backups: BackupInfo[] | null | undefined): Promise<void> {
    this.applyFileStats(files);
    for (const tab of this.state.tabs) {
      tab.pending.clear();
    }
    this.state.saving = false;
    this.state.staleConflict = false;
    this.state.externalChange = [];
    await this.refreshMeta({ silent: true });
    await Promise.all(this.state.tabs.map((tab) => this.loadTab(tab, true)));
    const backupText = backups && backups.length > 0 ? `；已备份 ${backups.map((item) => item.name).join('、')}` : '';
    this.setStatus('ok', `已保存并重建索引${backupText}`);
    this.emit();
  }

  /* ---------------- 知识库字段全集缓存（新增字段下拉用） ---------------- */

  async loadAllKbFields(): Promise<KbField[]> {
    if (this.state.kbAllFields) return this.state.kbAllFields;
    if (this.state.kbAllFieldsLoading) {
      // 等待已有加载完成
      for (let i = 0; i < 100; i += 1) {
        if (!this.state.kbAllFieldsLoading) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return this.state.kbAllFields || [];
    }
    this.state.kbAllFieldsLoading = true;
    this.emit();
    try {
      const fields: KbField[] = [];
      const limit = 500;
      let offset = 0;
      let total = Infinity;
      while (offset < total && offset < 6000) {
        const result = await api.kbFields({ limit, offset }, { silent: true });
        total = result.total || 0;
        const items = Array.isArray(result.items) ? result.items : [];
        fields.push(...items);
        if (items.length < limit) break;
        offset += limit;
      }
      this.state.kbAllFields = fields;
      return fields;
    } catch {
      return [];
    } finally {
      this.state.kbAllFieldsLoading = false;
      this.emit();
    }
  }

  /* ---------------- 设置 ---------------- */

  async updateSettings(patch: Partial<Settings>): Promise<void> {
    const next = await api.updateSettings(patch);
    this.state.settings = next;
    await this.refreshMeta({ silent: true });
    this.setStatus('ok', '设置已保存');
    this.emit();
  }

  /* ---------------- 界面记忆 ---------------- */

  buildUiState(): UiState {
    const state: UiState = {
      ...this.state.ui,
      route: this.state.route,
      theme: document.documentElement.dataset.theme === 'light' ? 'light' : 'dark',
      editorTabs: this.state.tabs.map((tab) => ({ file: tab.file, name: tab.name })),
      activeTabId: this.state.activeTabId,
      search: {
        q: this.state.search.q,
        types: Array.from(this.state.search.types),
        starredOnly: this.state.search.starredOnly,
      },
    };
    for (const provider of Array.from(this.uiProviders)) {
      try {
        Object.assign(state, provider());
      } catch {
        /* ignore */
      }
    }
    return state;
  }

  saveUi(): void {
    this.uiSaveDebounced();
  }

  async flushUi(): Promise<void> {
    try {
      await api.saveUiState(this.buildUiState());
    } catch {
      /* 界面记忆失败不打扰用户 */
    }
  }

  /** beforeunload：keepalive 兜底保存 */
  flushUiOnUnload(): void {
    try {
      const body = JSON.stringify(this.buildUiState());
      fetch('/api/ui-state', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body,
        keepalive: true,
      }).catch(() => undefined);
    } catch {
      /* ignore */
    }
  }

  /* ---------------- 便捷动作 ---------------- */

  openSection(file: FileId, name: string): void {
    this.go('editor');
    void this.openTab(file, name, { activate: true });
  }

  openCloneFor(file: FileId, name: string): void {
    this.go('clone', file, name);
  }

  /** 未打开任何标签时，从搜索结果/收藏中挑一个默认段；没有则返回 null */
  async pickDefaultSection(): Promise<{ file: FileId; name: string } | null> {
    const active = this.activeTab();
    if (active) return { file: active.file, name: active.name };
    const first = this.state.search.items[0];
    if (first) return { file: first.meta.file, name: first.meta.name };
    return null;
  }

  sectionMetaOf(tab: EditorTab): SectionMeta | null {
    return tab.view?.meta || null;
  }

  outgoingOf(tab: EditorTab): RefEdge[] {
    return tab.refs?.outgoing || tab.view?.outgoing || [];
  }

  incomingOf(tab: EditorTab): RefEdge[] {
    return tab.refs?.incoming || tab.view?.incoming || [];
  }
}

export const store = new Store();
