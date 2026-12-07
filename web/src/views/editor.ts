/**
 * 编辑器视图：搜索 + 类型筛选 + 星标结果列表 + 多标签编辑 + 字段表 + 变更预览 + 原始文本 + 关联链接。
 *
 * 编辑模型：字段修改只写入 store 中每个标签的 pending Map，点「保存全部修改」后由 main.ts
 * 一次 POST /api/save。本视图负责 pending 的展示、删除、撤销与预览。
 */
import type { FieldRow, KbField, RefEdge, SearchItem, SectionType, SectionView } from '../types.js';
import { api } from '../api.js';
import { store } from '../store.js';
import type { EditorTab } from '../store.js';
import {
  applicabilityBadge,
  applicabilityForType,
  button,
  checkbox,
  confidenceBadge,
  confirmDialog,
  contextMenu,
  copyButton,
  emptyState,
  errorBlock,
  fileBadge,
  iconButton,
  loadingBlock,
  openModal,
  placeholder,
  scopeForType,
  searchInput,
  requirementBadge,
  requirementLabel,
  sourceBadge,
  spinner,
  starGlyph,
  textInput,
  toast,
  typeBadge,
  valueTypeBadge,
} from '../components.js';
import type { ViewContext } from '../view.js';
import { clear, copyText, el, fmtNum, icon, truncate } from '../dom.js';

const MIN_SIDEBAR = 240;
const MAX_SIDEBAR = 560;
const DEFAULT_SIDEBAR = 320;

/** 字段表列定义：可在界面拖动列宽；「释义来源」固定为最后一列 */
const FIELD_COLUMN_DEFS: { key: string; label: string; width: number; sortable?: boolean; className?: string }[] = [
  { key: 'key', label: '字段', width: 200, sortable: true, className: 'col-key' },
  { key: 'value', label: '当前值（可编辑）', width: 280, sortable: true, className: 'col-value' },
  { key: 'desc', label: '说明', width: 360, sortable: true, className: 'col-desc' },
  { key: 'defaultValue', label: '缺省值', width: 110, sortable: true, className: 'col-default' },
  { key: 'valueType', label: '类型', width: 100, sortable: true, className: 'col-vt' },
  { key: 'applicability', label: '适用', width: 88, sortable: true, className: 'col-app' },
  { key: 'dependencies', label: '依赖', width: 150, className: 'col-dep' },
  { key: 'confidence', label: '释义来源', width: 170, sortable: true, className: 'col-src' },
];
const MIN_COLUMN_WIDTH = 70;
const MAX_COLUMN_WIDTH = 720;
const MIN_TABLE_HEIGHT = 160;

const TYPE_FILTER_OPTIONS: { type: SectionType; label: string }[] = [
  { type: 'building', label: '建筑' },
  { type: 'infantry', label: '步兵' },
  { type: 'vehicle', label: '载具' },
  { type: 'aircraft', label: '飞行器' },
  { type: 'weapon', label: '武器' },
  { type: 'projectile', label: '抛射体' },
  { type: 'warhead', label: '弹头' },
  { type: 'superweapon', label: '超级武器' },
  { type: 'animation', label: '动画' },
  { type: 'art', label: '模型' },
  { type: 'global', label: '全局' },
  { type: 'other', label: '其他' },
];

function tabTitle(tab: EditorTab): string {
  const cn = tab.cn || tab.view?.meta?.cn || '';
  return cn ? `[${tab.name}] · ${cn}` : `[${tab.name}]`;
}

class EditorView {
  private host: HTMLElement;
  private dispose: (fn: () => void) => void;
  private unsubscribe: (() => void) | null = null;
  private unregisterUi: (() => void) | null = null;
  private shell!: HTMLElement;
  private resultList!: HTMLElement;
  private resultMeta!: HTMLElement;
  private typeBtn!: HTMLButtonElement;
  private typePopover: HTMLElement | null = null;
  private typePopoverWrap!: HTMLElement;
  private searchHost!: HTMLElement;
  private tabsHost!: HTMLElement;
  private contentHost!: HTMLElement;
  private rawCache = new Map<string, string>();
  private rawVersion = new Map<string, number>();
  private sidebarWidth = DEFAULT_SIDEBAR;
  private columnWidths: Record<string, number> = {};
  /** 字段显示区高度（px）；0 表示使用 CSS 自适应高度 */
  private tableHeight = 0;
  private lastSearchSig = '';
  private lastTabsSig = '';
  private lastContentKey = '';
  private lastTableKey = '';
  private lastPanelsKey = '';
  private lastActiveId: string | null = null;
  private onlyDirty = false;
  private filterValue = '';

  constructor(ctx: ViewContext) {
    this.host = ctx.host;
    this.dispose = ctx.onDispose;
  }

  mount(): void {
    const savedWidth = Number(store.state.ui.sidebarWidth);
    this.sidebarWidth = Number.isFinite(savedWidth) ? Math.min(MAX_SIDEBAR, Math.max(MIN_SIDEBAR, savedWidth)) : DEFAULT_SIDEBAR;
    const savedColumns = store.state.ui.fieldColumns;
    if (savedColumns && typeof savedColumns === 'object') {
      for (const column of FIELD_COLUMN_DEFS) {
        const value = Number((savedColumns as Record<string, unknown>)[column.key]);
        if (Number.isFinite(value) && value > 0) this.columnWidths[column.key] = Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, value));
      }
    }
    const savedHeight = Number(store.state.ui.fieldTableHeight);
    this.tableHeight = Number.isFinite(savedHeight) && savedHeight > 0 ? Math.max(MIN_TABLE_HEIGHT, savedHeight) : 0;
    this.build();
    this.unsubscribe = store.subscribe(() => this.sync());
    this.unregisterUi = store.registerUiProvider(() => ({
      sidebarWidth: this.sidebarWidth,
      fieldColumns: { ...this.columnWidths },
      fieldTableHeight: this.tableHeight,
    }));
    this.dispose(() => {
      if (this.unsubscribe) this.unsubscribe();
      if (this.unregisterUi) this.unregisterUi();
      this.closeTypePopover();
    });
    document.addEventListener('mo:focus-search', this.onFocusSearch);
    this.dispose(() => document.removeEventListener('mo:focus-search', this.onFocusSearch));
    this.sync(true);
  }

  private onFocusSearch = (): void => {
    const input = this.searchHost.querySelector<HTMLInputElement>('input');
    if (input) {
      input.focus();
      input.select();
    }
  };

  /* ============================ 布局 ============================ */

  private build(): void {
    clear(this.host);
    this.host.classList.add('editor-view-host');

    /* ---- 侧栏 ---- */
    this.searchHost = searchInput('搜索：中文名 / 英文名 / 注册名 / 段头注释', store.state.search.q, (value) => {
      store.setSearchQuery(value);
    });
    const searchRow = el('div', { class: 'search-row' }, this.searchHost);

    this.typeBtn = el(
      'button',
      {
        class: 'btn btn-ghost btn-sm type-filter-btn',
        type: 'button',
        title: '按段类型过滤搜索结果',
        on: { click: () => this.toggleTypePopover() },
      },
      icon('filter', 14),
      el('span', { class: 'type-filter-label' }, '显示类型：全部'),
      icon('chevron-down', 13)
    );
    this.typePopoverWrap = el('div', { class: 'type-popover-wrap' }, this.typeBtn);

    const starOnly = checkbox('仅星标', store.state.search.starredOnly, (checked) => store.setStarredOnly(checked), {
      className: 'star-only',
      title: '只显示已星标的段',
    });

    this.resultMeta = el('div', { class: 'result-meta' });

    const resultHeader = el(
      'div',
      { class: 'sidebar-head' },
      searchRow,
      el('div', { class: 'sidebar-filter-row' }, this.typePopoverWrap, starOnly, iconButton('refresh', '刷新搜索结果', () => void store.runSearch(), { sm: true }))
    );

    this.resultList = el('div', { class: 'result-list scroll', role: 'listbox', 'aria-label': '搜索结果', tabindex: '0' });
    this.resultList.addEventListener('keydown', (event) => this.onResultKeydown(event as KeyboardEvent));

    const sidebar = el(
      'aside',
      { class: 'sidebar' },
      resultHeader,
      this.resultMeta,
      this.resultList,
      el('div', { class: 'sidebar-foot' }, el('span', {}, '↑↓ 选择 · Enter 打开 · 右键更多'))
    );

    const resizer = el('div', { class: 'sidebar-resizer', title: '拖动调整搜索栏宽度（双击恢复默认）' });
    this.bindResizer(resizer);
    resizer.addEventListener('dblclick', () => {
      this.sidebarWidth = DEFAULT_SIDEBAR;
      this.applySidebarWidth();
      store.saveUi();
    });

    /* ---- 主区 ---- */
    this.tabsHost = el('div', { class: 'tabbar' });
    this.contentHost = el('div', { class: 'tab-content scroll', tabindex: '-1' });
    this.contentHost.addEventListener('scroll', () => {
      const tab = store.activeTab();
      if (tab) store.setTabScroll(tab.id, this.contentHost.scrollTop);
    });

    const mainPane = el('section', { class: 'main-pane' }, this.tabsHost, this.contentHost);
    this.shell = el('div', { class: 'editor-view' }, sidebar, resizer, mainPane);
    this.shell.style.setProperty('--sidebar-width', `${this.sidebarWidth}px`);
    this.host.appendChild(this.shell);
  }

  private bindResizer(resizer: HTMLElement): void {
    let dragging = false;
    resizer.addEventListener('mousedown', (event) => {
      event.preventDefault();
      dragging = true;
      resizer.classList.add('dragging');
      document.body.classList.add('resizing');
    });
    const onMove = (event: MouseEvent) => {
      if (!dragging) return;
      const rect = this.shell.getBoundingClientRect();
      const width = Math.min(MAX_SIDEBAR, Math.max(MIN_SIDEBAR, event.clientX - rect.left));
      this.sidebarWidth = width;
      this.applySidebarWidth();
    };
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      resizer.classList.remove('dragging');
      document.body.classList.remove('resizing');
      store.saveUi();
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    this.dispose(() => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    });
  }

  private applySidebarWidth(): void {
    this.shell.style.setProperty('--sidebar-width', `${this.sidebarWidth}px`);
  }

  /* ============================ 同步 ============================ */

  private sync(force = false): void {
    if (!this.shell) return;
    this.syncSearch(force);
    this.syncTabs();
    this.syncContent(force);
  }

  private syncSearch(force: boolean): void {
    const search = store.state.search;
    const signature = JSON.stringify({
      q: search.q,
      types: Array.from(search.types).sort(),
      starredOnly: search.starredOnly,
      loading: search.loading,
      error: search.error,
      items: search.items.map((item) => `${item.meta.file}:${item.meta.name}:${store.isStarred(item.meta.file, item.meta.name) ? 1 : 0}`),
      activeIndex: search.activeIndex,
      total: search.total,
    });
    if (!force && signature === this.lastSearchSig) return;
    this.lastSearchSig = signature;
    const label = this.typeBtn.querySelector('.type-filter-label');
    const count = search.types.size;
    if (label) {
      label.textContent = count === 0 || count === TYPE_FILTER_OPTIONS.length ? '显示类型：全部' : `显示类型：${count} 种`;
    }
    this.typeBtn.classList.toggle('has-filter', count > 0 && count !== TYPE_FILTER_OPTIONS.length);
    this.renderResultMeta();
    this.renderResults();
  }

  private renderResultMeta(): void {
    const search = store.state.search;
    clear(this.resultMeta);
    if (search.loading) {
      this.resultMeta.appendChild(el('span', { class: 'result-loading' }, spinner(12), '搜索中…'));
      return;
    }
    if (search.error) {
      this.resultMeta.appendChild(el('span', { class: 'result-error', title: search.error }, '搜索失败'));
      return;
    }
    const shown = search.items.length;
    const total = search.total || shown;
    this.resultMeta.appendChild(
      el(
        'span',
        { class: 'result-count' },
        total > shown ? `共 ${fmtNum(total)} 段 · 显示前 ${fmtNum(shown)}` : `共 ${fmtNum(total)} 段`
      )
    );
    if (search.types.size > 0) {
      this.resultMeta.appendChild(el('button', { class: 'mini-link', type: 'button', on: { click: () => store.setSearchTypes(new Set()) } }, '清除类型筛选'));
    }
  }

  private renderResults(): void {
    const search = store.state.search;
    clear(this.resultList);
    if (search.error) {
      this.resultList.appendChild(errorBlock(search.error, () => void store.runSearch()));
      return;
    }
    if (search.loading && search.items.length === 0) {
      this.resultList.appendChild(loadingBlock('正在搜索…'));
      return;
    }
    if (!search.loaded && search.items.length === 0) {
      this.resultList.appendChild(loadingBlock('正在加载段索引…'));
      return;
    }
    if (search.items.length === 0) {
      this.resultList.appendChild(
        emptyState({
          icon: 'search',
          title: '没有匹配的段',
          desc: store.state.search.q ? '试试更短的关键词、中文名的一部分，或清除类型筛选。' : '输入中文名 / 英文名 / 注册名开始检索。',
        })
      );
      return;
    }
    search.items.forEach((item, index) => {
      this.resultList.appendChild(this.buildResultItem(item, index));
    });
    const active = this.resultList.querySelector<HTMLElement>('.result-item.active');
    if (active && search.activeIndex >= 0) active.scrollIntoView({ block: 'nearest' });
  }

  private buildResultItem(item: SearchItem, index: number): HTMLElement {
    const meta = item.meta;
    const starred = store.isStarred(meta.file, meta.name);
    const isActive = store.state.search.activeIndex === index;
    const isOpen = !!store.findTab(meta.file, meta.name);
    const node = el(
      'div',
      {
        class: `result-item ${isActive ? 'active' : ''} ${starred ? 'starred' : ''} ${isOpen ? 'opened' : ''}`.trim(),
        role: 'option',
        'aria-selected': isActive ? 'true' : 'false',
        title: `${meta.name}${meta.cn ? ` · ${meta.cn}` : ''}${meta.created ? '（自建段）' : ''}\n单击在右侧打开，右键更多操作`,
        tabindex: '-1',
        dataset: { index: String(index) },
        on: {
          click: () => {
            store.setSearchActiveIndex(index);
            void store.openTab(meta.file, meta.name, { activate: true });
          },
          contextmenu: (event) => {
            event.preventDefault();
            store.setSearchActiveIndex(index);
            this.openResultContextMenu(item, event as MouseEvent);
          },
        },
      },
      el('div', { class: 'result-type' }, el('i', { class: `type-stripe type-${meta.type}` })),
      el(
        'div',
        { class: 'result-main' },
        el(
          'div',
          { class: 'result-title-row' },
          starred ? starGlyph(true, 12) : null,
          el('span', { class: 'result-name mono' }, meta.name),
          meta.created ? el('span', { class: 'badge badge-created' }, '自建') : null
        ),
        el('div', { class: 'result-sub' }, meta.cn ? el('span', { class: 'result-cn' }, meta.cn) : el('span', { class: 'result-cn dim' }, '无中文名')),
        el(
          'div',
          { class: 'result-meta-line' },
          typeBadge(meta.type, false),
          el('span', { class: 'dim' }, `L${meta.line}`),
          meta.en ? el('span', { class: 'result-en dim', title: meta.en }, truncate(meta.en, 26)) : null,
          item.matched && item.matched !== 'name' ? el('span', { class: 'badge badge-match', title: `匹配位置：${item.matched}` }, '匹配') : null
        )
      ),
      iconButton(starred ? 'star-filled' : 'star', starred ? '取消星标' : '星标此段', (event) => {
        event.stopPropagation();
        void store.toggleStar(meta.file, meta.name);
      }, { sm: true, className: `result-star ${starred ? 'on' : ''}`.trim() })
    );
    return node;
  }

  private openResultContextMenu(item: SearchItem, event: MouseEvent): void {
    const meta = item.meta;
    const menu = [
      {
        label: meta.starred ? '取消星标' : '星标此段',
        icon: 'star',
        onClick: () => void store.toggleStar(meta.file, meta.name),
      },
      { separator: true },
      { label: '打开（新标签）', icon: 'external', onClick: () => void store.openTab(meta.file, meta.name, { activate: true }) },
      { label: '以此为基础克隆', icon: 'copy', onClick: () => store.openCloneFor(meta.file, meta.name) },
      { separator: true },
      {
        label: '复制注册名',
        icon: 'copy',
        onClick: () => void copyText(meta.name).then((ok) => toast(ok ? '已复制注册名' : '复制失败', ok ? 'ok' : 'error', 1800)),
      },
      {
        label: '复制中文名',
        icon: 'copy',
        disabled: !meta.cn,
        onClick: () => void copyText(meta.cn).then((ok) => toast(ok ? '已复制中文名' : '复制失败', ok ? 'ok' : 'error', 1800)),
      },
      {
        label: '复制英文名',
        icon: 'copy',
        disabled: !meta.en,
        onClick: () => void copyText(meta.en).then((ok) => toast(ok ? '已复制英文名' : '复制失败', ok ? 'ok' : 'error', 1800)),
      },
    ];
    contextMenu(menu, { x: event.clientX, y: event.clientY });
  }

  private onResultKeydown(event: KeyboardEvent): void {
    const search = store.state.search;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (search.items.length === 0) return;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      const next = Math.min(search.items.length - 1, Math.max(0, (search.activeIndex < 0 ? -1 : search.activeIndex) + delta));
      store.setSearchActiveIndex(next);
      const node = this.resultList.querySelector<HTMLElement>(`.result-item[data-index="${next}"]`);
      if (node) node.focus();
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      const item = search.items[search.activeIndex];
      if (item) {
        event.preventDefault();
        void store.openTab(item.meta.file, item.meta.name, { activate: true });
      }
    }
  }

  /* ============================ 类型多选 ============================ */

  private toggleTypePopover(): void {
    if (this.typePopover) {
      this.closeTypePopover();
      return;
    }
    const popover = el('div', { class: 'popover type-popover' });
    const list = el('div', { class: 'type-option-list' });
    const selected = new Set(store.state.search.types);
    for (const option of TYPE_FILTER_OPTIONS) {
      const row = el(
        'label',
        { class: 'type-option' },
        (() => {
          const input = el('input', { type: 'checkbox', class: 'checkbox-input' }) as HTMLInputElement;
          input.checked = selected.has(option.type);
          input.addEventListener('change', () => {
            if (input.checked) selected.add(option.type);
            else selected.delete(option.type);
            store.setSearchTypes(new Set(selected));
          });
          return input;
        })(),
        el('i', { class: `type-dot type-${option.type}` }),
        el('span', {}, option.label),
        el('span', { class: 'dim mono' }, option.type)
      );
      list.appendChild(row);
    }
    popover.appendChild(list);
    popover.appendChild(
      el(
        'div',
        { class: 'popover-actions' },
        button('全选', {
          kind: 'ghost',
          sm: true,
          onClick: () => {
            store.setSearchTypes(new Set(TYPE_FILTER_OPTIONS.map((item) => item.type)));
          },
        }),
        button('清空（=全部）', {
          kind: 'ghost',
          sm: true,
          onClick: () => store.setSearchTypes(new Set()),
        })
      )
    );
    this.typePopoverWrap.appendChild(popover);
    this.typePopover = popover;
    const closeOnOutside = (event: MouseEvent) => {
      if (!this.typePopover) return;
      if (this.typePopoverWrap.contains(event.target as Node)) return;
      this.closeTypePopover();
    };
    const closeOnEsc = (event: KeyboardEvent) => {
      if (event.key === 'Escape') this.closeTypePopover();
    };
    window.setTimeout(() => document.addEventListener('mousedown', closeOnOutside, true), 0);
    document.addEventListener('keydown', closeOnEsc, true);
    this.dispose(() => {
      document.removeEventListener('mousedown', closeOnOutside, true);
      document.removeEventListener('keydown', closeOnEsc, true);
    });
  }

  private closeTypePopover(): void {
    if (this.typePopover) {
      this.typePopover.remove();
      this.typePopover = null;
    }
  }

  /* ============================ 标签栏 ============================ */

  private syncTabs(): void {
    const tabs = store.state.tabs;
    const activeId = store.state.activeTabId;
    const signature = JSON.stringify(tabs.map((tab) => `${tab.id}:${tab.cn}:${tab.pending.size}`)) + `|${activeId}`;
    if (signature === this.lastTabsSig) return;
    this.lastTabsSig = signature;
    clear(this.tabsHost);
    if (tabs.length === 0) {
      this.tabsHost.classList.add('tabbar-empty');
    } else {
      this.tabsHost.classList.remove('tabbar-empty');
    }
    const tabsScroll = el('div', { class: 'tabs scroll', role: 'tablist', 'aria-label': '打开的段' });
    for (const tab of tabs) {
      const active = tab.id === activeId;
      const tabNode = el(
        'div',
        {
          class: `tab ${active ? 'active' : ''}`.trim(),
          role: 'tab',
          'aria-selected': active ? 'true' : 'false',
          title: `${tabTitle(tab)}（${tab.file === 'rulesmo' ? 'rulesmo.ini' : 'artmo.ini'}）`,
          on: {
            click: () => store.activateTab(tab.id),
            auxclick: (event) => {
              if ((event as MouseEvent).button === 1) store.closeTab(tab.id);
            },
            contextmenu: (event) => {
              event.preventDefault();
              void this.openTabContextMenu(tab, event as MouseEvent);
            },
          },
        },
        el('span', { class: `tab-file file-${tab.file}` }, tab.file === 'rulesmo' ? 'R' : 'A'),
        el('span', { class: 'tab-title' }, tab.loading ? `${tab.name} …` : tabTitle(tab)),
        tab.pending.size > 0 ? el('span', { class: 'tab-dirty', title: `${tab.pending.size} 项未保存` }, String(tab.pending.size)) : null,
        iconButton('close', '关闭标签（Ctrl+W）', (event) => {
          event.stopPropagation();
          void this.closeTabWithConfirm(tab);
        }, { sm: true, className: 'tab-close' })
      );
      tabsScroll.appendChild(tabNode);
    }
    this.tabsHost.appendChild(tabsScroll);
    const actions = el(
      'div',
      { class: 'tabbar-actions' },
      button('克隆新建', { kind: 'ghost', sm: true, icon: 'copy', title: '以当前段为基础克隆（Ctrl+N）', onClick: () => store.requestClone() }),
      iconButton('close', '关闭当前标签（Ctrl+W）', () => void this.closeActiveTab(), { sm: true, className: 'tabbar-close' })
    );
    this.tabsHost.appendChild(actions);
    const activeNode = tabsScroll.querySelector<HTMLElement>('.tab.active');
    if (activeNode) activeNode.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  private async openTabContextMenu(tab: EditorTab, event: MouseEvent): Promise<void> {
    contextMenu(
      [
        { label: '关闭', icon: 'close', onClick: () => void this.closeTabWithConfirm(tab) },
        { label: '关闭其他', icon: 'close', onClick: () => store.closeOtherTabs(tab.id) },
        { label: '全部关闭', icon: 'close', onClick: () => store.closeAllTabs() },
        { separator: true },
        { label: '重新加载本段', icon: 'refresh', onClick: () => void store.loadTab(tab) },
        { label: '克隆此段', icon: 'copy', onClick: () => store.openCloneFor(tab.file, tab.name) },
        {
          label: '复制注册名',
          icon: 'copy',
          onClick: () => void copyText(tab.name).then((ok) => toast(ok ? '已复制注册名' : '复制失败', ok ? 'ok' : 'error', 1800)),
        },
      ],
      { x: event.clientX, y: event.clientY }
    );
  }

  private async closeTabWithConfirm(tab: EditorTab): Promise<void> {
    if (tab.pending.size > 0) {
      const ok = await confirmDialog({
        title: `关闭 [${tab.name}]？`,
        message: `该标签有 ${tab.pending.size} 项未保存的字段修改，关闭后会丢弃。`,
        confirmText: '关闭并丢弃',
        danger: true,
      });
      if (!ok) return;
    }
    store.closeTab(tab.id);
  }

  private async closeActiveTab(): Promise<void> {
    const tab = store.activeTab();
    if (!tab) {
      toast('当前没有打开的标签', 'info', 2000);
      return;
    }
    await this.closeTabWithConfirm(tab);
  }

  /* ============================ 内容区 ============================ */

  private syncContent(force: boolean): void {
    const tab = store.activeTab();
    if (!tab) {
      const key = 'empty';
      if (!force && this.lastContentKey === key) {
        this.syncTabs();
        return;
      }
      this.lastContentKey = key;
      this.lastActiveId = null;
      this.renderEmptyContent();
      return;
    }
    const contentKey = [
      tab.id,
      tab.loading ? 'loading' : 'ready',
      tab.error,
      String(tab.version || 0),
      tab.view ? `view:${tab.view.startLine}:${tab.view.endLine}:${tab.view.keys.length}:${tab.view.fields.length}` : 'noview',
    ].join('|');
    if (force || contentKey !== this.lastContentKey || this.lastActiveId !== tab.id) {
      this.lastContentKey = contentKey;
      this.lastActiveId = tab.id;
      this.renderContent(tab);
      return;
    }

    // 结构 / 表格 / 面板签名
    const tableKey = [tab.filter, JSON.stringify(tab.sort), this.onlyDirty ? 'dirty' : 'all'].join('|');
    if (tableKey !== this.lastTableKey) {
      this.lastTableKey = tableKey;
      this.renderTable(tab);
    }
    const panelsKey = `${tab.showRaw}|${tab.showRefs}|${tab.showPreview}|${tab.pending.size}|${tab.refs ? `${tab.refs.outgoing.length}/${tab.refs.incoming.length}` : '-'}|${!!tab.view?.raw}`;
    if (panelsKey !== this.lastPanelsKey) {
      this.lastPanelsKey = panelsKey;
      this.renderPanels(tab);
    }
    this.updateIndicators(tab);
  }

  private renderEmptyContent(): void {
    clear(this.contentHost);
    this.tabsHost.classList.add('tabbar-empty');
    const body = el(
      'div',
      { class: 'editor-empty' },
      emptyState({
        icon: 'search',
        title: '还没有打开任何段',
        desc: '在左侧搜索并点击结果打开段；可同时打开最多 12 个标签，重复打开只切换不新增。所有字段修改先进入「待保存」，再点「保存全部修改」一次提交。',
        actions: [
          button('打开「自建内容」', { kind: 'soft', icon: 'folder', onClick: () => store.go('created') }),
          button('浏览统计', { kind: 'ghost', icon: 'chart', onClick: () => store.go('stats') }),
          button('快捷键（F1）', { kind: 'ghost', icon: 'keyboard', onClick: () => store.requestHelp() }),
        ],
      }),
      el(
        'div',
        { class: 'quick-tips' },
        el('div', { class: 'quick-tip' }, icon('search', 16), el('span', {}, '搜索支持中文名、英文名、注册名与段头注释；类型多选可叠加筛选。')),
        el('div', { class: 'quick-tip' }, icon('edit', 16), el('span', {}, '字段值可直接编辑；删除字段会进入变更预览，保存前可撤销。')),
        el('div', { class: 'quick-tip' }, icon('shield', 16), el('span', {}, '保存会自动备份 ini 并追加变更日志；文件被外部修改时拒绝覆盖。'))
      )
    );
    this.contentHost.appendChild(body);
  }

  private renderContent(tab: EditorTab): void {
    clear(this.contentHost);
    // 段被重新加载（保存/重新加载/导入后）时清掉原始文本缓存，避免展示旧内容
    if ((this.rawVersion.get(tab.id) || 0) !== (tab.version || 0)) {
      this.rawVersion.set(tab.id, tab.version || 0);
      this.rawCache.delete(tab.id);
    }
    this.contentHost.scrollTop = tab.scrollTop || 0;
    if (tab.loading && !tab.view) {
      this.contentHost.appendChild(el('div', { class: 'tab-loading' }, loadingBlock(`正在加载 [${tab.name}] …`)));
      return;
    }
    if (tab.error) {
      this.contentHost.appendChild(
        el(
          'div',
          { class: 'tab-error' },
          errorBlock(`加载 [${tab.name}] 失败：${tab.error}`, () => void store.loadTab(tab)),
          button('重新加载', { kind: 'soft', icon: 'refresh', onClick: () => void store.loadTab(tab) })
        )
      );
      return;
    }
    const view = tab.view;
    if (!view) {
      this.contentHost.appendChild(el('div', { class: 'tab-loading' }, loadingBlock('正在加载段…')));
      return;
    }
    const wrap = el('div', { class: 'tab-inner' });
    wrap.appendChild(this.buildSectionHeader(tab, view));
    wrap.appendChild(this.buildToolbar(tab));
    const tableHost = el('div', { class: 'field-table-host', dataset: { role: 'table-host' } });
    const panelsHost = el('div', { class: 'panels-host', dataset: { role: 'panels-host' } });
    // 面板（变更预览 / 关联链接 / 原始文本）放在字段表上方，点击开关后立即可见，无需滚动到表尾
    wrap.appendChild(panelsHost);
    wrap.appendChild(tableHost);
    this.contentHost.appendChild(wrap);

    this.lastTableKey = [tab.filter, JSON.stringify(tab.sort), this.onlyDirty ? 'dirty' : 'all'].join('|');
    this.lastPanelsKey = `${tab.showRaw}|${tab.showRefs}|${tab.showPreview}|${tab.pending.size}|${tab.refs ? `${tab.refs.outgoing.length}/${tab.refs.incoming.length}` : '-'}|${!!view.raw}`;
    this.renderTable(tab);
    this.renderPanels(tab);
  }

  private buildSectionHeader(tab: EditorTab, view: SectionView): HTMLElement {
    const meta = view.meta;
    const header = el('header', { class: 'section-header' });
    const starBtn = el('button', {
      class: `icon-btn header-star ${store.isStarred(tab.file, tab.name) ? 'on' : ''}`.trim(),
      type: 'button',
      title: store.isStarred(tab.file, tab.name) ? '取消星标' : '星标此段',
    }, icon(store.isStarred(tab.file, tab.name) ? 'star-filled' : 'star', 16));
    const refreshStar = (): void => {
      const starredNow = store.isStarred(tab.file, tab.name);
      clear(starBtn);
      starBtn.appendChild(icon(starredNow ? 'star-filled' : 'star', 16));
      starBtn.className = `icon-btn header-star ${starredNow ? 'on' : ''}`.trim();
      starBtn.title = starredNow ? '取消星标' : '星标此段';
    };
    starBtn.addEventListener('click', () => {
      void store.toggleStar(tab.file, tab.name);
      refreshStar();
    });
    const titleRow = el(
      'div',
      { class: 'section-title-row' },
      typeBadge(meta.type),
      el('h2', { class: 'section-name mono', title: '注册名' }, meta.name),
      meta.cn ? el('span', { class: 'section-cn' }, meta.cn) : el('span', { class: 'section-cn dim' }, '（无中文名）'),
      meta.en ? el('span', { class: 'section-en dim', title: meta.en }, meta.en) : null,
      meta.created ? el('span', { class: 'badge badge-created', title: `创建于 ${meta.created.createdAt}${meta.created.cloneFrom ? `\n克隆自 ${meta.created.cloneFrom}` : ''}` }, '自建') : null,
      el('div', { class: 'spacer' }),
      starBtn
    );
    const metaRow = el(
      'div',
      { class: 'section-meta-row' },
      fileBadge(tab.file),
      el('span', { class: 'dim' }, `第 ${fmtNum(view.startLine)}–${fmtNum(view.endLine)} 行`),
      meta.label ? el('span', { class: 'dim mono', title: '段头注释 / label' }, meta.label) : null,
      meta.created ? el('span', { class: 'dim' }, `克隆自 ${meta.created.cloneFrom || '—'} · ${meta.created.createdAt}`) : null,
      view.duplicateKeys.length > 0 ? el('span', { class: 'badge badge-warn', title: `重复键：${view.duplicateKeys.join(', ')}` }, `重复键 ${view.duplicateKeys.length}`) : null,
      view.unknownKeys.length > 0 ? el('span', { class: 'badge badge-unknown', title: `词典中无说明的字段：${view.unknownKeys.slice(0, 30).join(', ')}` }, `未知字段 ${view.unknownKeys.length}`) : null
    );
    titleRow.appendChild(el('div', { class: 'section-title-actions' }, copyButton(() => tab.name, '复制注册名')));
    // 上面的附加按钮移到标题行右侧
    const actionsBox = titleRow.querySelector('.section-title-actions');
    if (actionsBox) titleRow.insertBefore(actionsBox, starBtn);

    header.appendChild(titleRow);
    header.appendChild(metaRow);

    // 必填 / 警告条
    const issues: HTMLElement[] = [];
    if (view.missingRequired.length > 0) {
      const missing = el(
        'button',
        {
          class: 'issue-banner issue-danger',
          type: 'button',
          title: '点击查看缺少的必填字段',
          on: {
            click: () =>
              openModal({
                title: '缺少必填字段',
                subtitle: `[${tab.name}] 按字段词典的硬性要求缺少以下字段`,
                size: 'md',
                body: el(
                  'ul',
                  { class: 'warning-list' },
                  ...view.missingRequired.map((item) => el('li', {}, el('strong', { class: 'mono' }, item.key), item.note ? `：${item.note}` : ''))
                ),
                actions: [
                  {
                    label: '新增缺失字段',
                    kind: 'primary',
                    icon: 'plus',
                    onClick: () => {
                      this.openAddFieldDialog(tab);
                    },
                  },
                  { label: '关闭', kind: 'ghost' },
                ],
              }),
          },
        },
        icon('warning', 15),
        el('span', {}, `缺少必填字段 ${view.missingRequired.length} 项（点击查看详情）`)
      );
      issues.push(missing);
    }
    for (const warning of view.warnings || []) {
      issues.push(el('div', { class: 'issue-banner issue-warn' }, icon('alert', 15), el('span', {}, warning)));
    }
    if (issues.length > 0) {
      header.appendChild(el('div', { class: 'issue-list' }, ...issues));
    }
    return header;
  }

  private buildToolbar(tab: EditorTab): HTMLElement {
    const filterHost = searchInput('筛选字段（键 / 值 / 说明）', this.filterValueOf(tab), (value) => {
      this.filterValue = value;
      store.setTabFilter(tab.id, value);
    }, { className: 'field-filter-input' });

    const onlyDirty = checkbox('仅看修改', this.onlyDirty, (checked) => {
      this.onlyDirty = checked;
      store.setTabFilter(tab.id, this.filterValueOf(tab));
      this.renderTable(tab);
    }, { title: '只显示已修改 / 待删除的字段' });

    const pendingCount = store.tabById(tab.id)?.pending.size || 0;

    const toolbar = el(
      'div',
      { class: 'field-toolbar' },
      el('div', { class: 'field-toolbar-left' }, filterHost, onlyDirty),
      el('div', { class: 'spacer' }),
      el(
        'div',
        { class: 'field-toolbar-right' },
        button('新增字段', { kind: 'soft', sm: true, icon: 'plus', title: '新增加一个字段到当前段', onClick: () => this.openAddFieldDialog(tab) }),
        button(tab.showRaw ? '隐藏原始文本' : '原始文本', {
          kind: 'ghost',
          sm: true,
          icon: 'code',
          className: tab.showRaw ? 'btn-active' : '',
          onClick: () => {
            store.toggleTabPanel(tab.id, 'raw');
            if (!tab.showRaw) this.scrollToPanels();
          },
        }),
        button(`关联链接`, {
          kind: 'ghost',
          sm: true,
          icon: 'link',
          className: tab.showRefs ? 'btn-active' : '',
          onClick: () => {
            store.toggleTabPanel(tab.id, 'refs');
            if (!tab.showRefs) this.scrollToPanels();
          },
        }),
        button(`变更预览${pendingCount > 0 ? ` (${pendingCount})` : ''}`, {
          kind: 'ghost',
          sm: true,
          icon: 'swap',
          className: tab.showPreview ? 'btn-active' : '',
          onClick: () => {
            store.toggleTabPanel(tab.id, 'preview');
            if (!tab.showPreview) this.scrollToPanels();
          },
        }),
        pendingCount > 0
          ? button('撤销本标签修改', { kind: 'ghost', sm: true, icon: 'undo', className: 'revert-all-btn', onClick: () => void this.confirmRevertAll(tab) })
          : button('撤销本标签修改', { kind: 'ghost', sm: true, icon: 'undo', disabled: true, className: 'revert-all-btn', onClick: () => void this.confirmRevertAll(tab) }),
        button('保存全部修改', { kind: 'primary', sm: true, icon: 'save', onClick: () => store.requestSave() })
      )
    );
    return toolbar;
  }

  private filterValueOf(tab: EditorTab): string {
    return tab.filter || '';
  }

  private async confirmRevertAll(tab: EditorTab): Promise<void> {
    const ok = await confirmDialog({
      title: '撤销本标签全部修改？',
      message: `[${tab.name}] 有 ${tab.pending.size} 项未保存的字段修改，撤销后恢复为打开时的内容。`,
      confirmText: '撤销修改',
      danger: true,
    });
    if (ok) {
      store.revertAllPending(tab.id);
      this.renderContent(tab);
      toast('已撤销本标签全部修改', 'info', 2200);
    }
  }

  /* ============================ 字段表 ============================ */

  private currentRows(tab: EditorTab): { row: FieldRow; pending: string | null | undefined; added: boolean }[] {
    const view = tab.view;
    if (!view) return [];
    const rows: FieldRow[] = [];
    const seen = new Set<string>();
    for (const row of view.fields || []) {
      if (seen.has(row.key)) continue;
      seen.add(row.key);
      rows.push(row);
    }
    for (const keyValue of view.keys || []) {
      if (seen.has(keyValue.key)) continue;
      seen.add(keyValue.key);
      rows.push(this.syntheticRow(keyValue.key, keyValue.value, keyValue.line));
    }
    const result = rows.map((row) => ({
      row,
      pending: tab.pending.get(row.key),
      added: false,
    }));
    for (const key of Array.from(tab.pending.keys())) {
      if (seen.has(key)) continue;
      const value = tab.pending.get(key);
      if (value === null) continue;
      result.push({ row: this.syntheticRow(key, value, 0), pending: value, added: !tab.original.has(key) });
    }
    return result;
  }

  private syntheticRow(key: string, value: string, line: number): FieldRow {
    return {
      key,
      value,
      line,
      desc: '',
      defaultValue: '',
      descFrom: 'none',
      valueType: { kind: 'unknown' },
      confidence: { level: 'unknown', score: 0 },
      source: { kind: 'derived' },
      applicability: {},
      applicabilityState: { state: 'unknown', reason: '词典中未收录该字段' },
      required: false,
      requiredNote: '',
      dependencies: [],
    };
  }

  private rowDisplayValue(entry: { row: FieldRow; pending: string | null | undefined }): string {
    if (entry.pending === null) return entry.row.value;
    if (entry.pending !== undefined) return entry.pending;
    return entry.row.value;
  }

  private sortedFilteredRows(tab: EditorTab): { row: FieldRow; pending: string | null | undefined; added: boolean }[] {
    let entries = this.currentRows(tab);
    const filter = (tab.filter || '').toLowerCase().trim();
    if (filter) {
      entries = entries.filter((entry) => {
        const display = this.rowDisplayValue(entry).toLowerCase();
        return (
          entry.row.key.toLowerCase().includes(filter) ||
          display.includes(filter) ||
          (entry.row.desc || '').toLowerCase().includes(filter) ||
          (entry.row.defaultValue || '').toLowerCase().includes(filter)
        );
      });
    }
    if (this.onlyDirty) {
      entries = entries.filter((entry) => entry.added || entry.pending !== undefined);
    }
    const sort = tab.sort;
    if (sort && sort.dir !== 0 && sort.key !== 'line') {
      const pick = (entry: { row: FieldRow; pending: string | null | undefined }): string | number => {
        switch (sort.key) {
          case 'key':
            return entry.row.key;
          case 'value':
            return this.rowDisplayValue(entry);
          case 'defaultValue':
            return entry.row.defaultValue || '';
          case 'desc':
            return entry.row.desc || '';
          case 'valueType':
            return entry.row.valueType?.kind || '';
          case 'confidence':
            return entry.row.confidence?.score ?? -1;
          case 'applicability':
            return entry.row.applicabilityState?.state || '';
          default:
            return entry.row.line;
        }
      };
      entries = entries.slice().sort((a, b) => {
        const left = pick(a);
        const right = pick(b);
        if (typeof left === 'number' && typeof right === 'number') return (left - right) * sort.dir;
        return String(left).localeCompare(String(right), 'zh-CN') * sort.dir;
      });
    } else if (sort && sort.key === 'line' && sort.dir === -1) {
      entries = entries.slice().sort((a, b) => b.row.line - a.row.line);
    }
    // 新增字段永远排在末尾（方便定位），除非显式排序
    if (!sort || sort.dir === 0 || sort.key === 'line') {
      const addedRows = entries.filter((entry) => entry.added);
      const normalRows = entries.filter((entry) => !entry.added);
      entries = normalRows.concat(addedRows);
    }
    return entries;
  }

  private renderTable(tab: EditorTab): void {
    const host = this.contentHost.querySelector<HTMLElement>('[data-role="table-host"]');
    if (!host || !tab.view) return;
    clear(host);
    const allEntries = this.currentRows(tab);
    const entries = this.sortedFilteredRows(tab);
    const pendingCount = tab.pending.size;

    if (allEntries.length === 0) {
      host.appendChild(emptyState({ icon: 'file', title: '该段没有字段', desc: '可以用「新增字段」添加 Owner、Image 等常用字段。', actions: [button('新增字段', { kind: 'soft', icon: 'plus', onClick: () => this.openAddFieldDialog(tab) })] }));
      return;
    }
    if (entries.length === 0) {
      host.appendChild(
        el(
          'div',
          { class: 'table-empty' },
          el('p', { class: 'dim' }, this.onlyDirty ? '本标签还没有任何修改。' : '没有符合筛选条件的字段。'),
          this.onlyDirty ? button('显示全部字段', { kind: 'ghost', sm: true, onClick: () => { this.onlyDirty = false; this.renderContent(tab); } }) : null
        )
      );
      return;
    }

    const table = el('table', { class: 'field-table' });
    const colgroup = el('colgroup');
    const columns = FIELD_COLUMN_DEFS;
    for (const column of columns) {
      const col = el('col', { class: column.className || '' });
      col.style.width = `${this.widthFor(column.key)}px`;
      colgroup.appendChild(col);
    }
    table.appendChild(colgroup);
    const thead = el('thead');
    const headRow = el('tr');
    for (const [index, column] of columns.entries()) {
      const active = tab.sort && tab.sort.key === column.key && tab.sort.dir !== 0;
      const th = el(
        'th',
        {
          class: `${column.className || ''} ${column.sortable ? 'sortable' : ''} ${active ? 'sorted' : ''}`.trim(),
          title: column.sortable ? '点击切换排序：升序 / 降序 / 段内顺序' : '',
          on: column.sortable
            ? {
                click: () => {
                  const nextDir: 1 | -1 | 0 = !tab.sort || tab.sort.key !== column.key ? 1 : tab.sort.dir === 1 ? -1 : 0;
                  store.setTabSort(tab.id, { key: column.key, dir: nextDir });
                },
              }
            : undefined,
        },
        el('span', {}, column.label)
      );
      if (active) th.appendChild(icon(tab.sort!.dir === 1 ? 'chevron-up' : 'chevron-down', 11, 'icon sort-icon'));
      if (index < columns.length - 1) {
        const handle = el('span', {
          class: 'col-resizer',
          title: '拖动调整本列宽度（双击恢复默认）',
        });
        handle.addEventListener('mousedown', (event) => {
          event.preventDefault();
          event.stopPropagation();
          this.beginColumnResize(event, table, column.key);
        });
        handle.addEventListener('click', (event) => event.stopPropagation());
        handle.addEventListener('dblclick', (event) => {
          event.stopPropagation();
          delete this.columnWidths[column.key];
          this.applyColumnWidths(table);
          store.saveUi();
        });
        th.appendChild(handle);
      }
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = el('tbody');
    for (const entry of entries) {
      tbody.appendChild(this.buildFieldRow(tab, entry));
    }
    table.appendChild(tbody);
    const scrollEl = el('div', { class: 'field-table-scroll' }, table);
    if (this.tableHeight > 0) scrollEl.style.height = `${this.tableHeight}px`;
    const heightHandle = el('div', {
      class: 'field-table-resizer',
      title: '拖动调整字段显示区高度（双击恢复自动高度）',
    });
    heightHandle.addEventListener('mousedown', (event) => this.beginTableResize(event, scrollEl));
    heightHandle.addEventListener('dblclick', () => {
      this.tableHeight = 0;
      scrollEl.style.removeProperty('height');
      store.saveUi();
    });
    host.appendChild(
      el(
        'div',
        { class: 'field-table-wrap' },
        el(
          'div',
          { class: 'field-table-meta' },
          el('span', { class: 'dim' }, `显示 ${fmtNum(entries.length)} / ${fmtNum(allEntries.length)} 个字段`),
          pendingCount > 0
            ? el('span', { class: 'badge badge-dirty field-meta-pending' }, `待保存 ${pendingCount} 项`)
            : el('span', { class: 'dim field-meta-clean' }, '无未保存修改'),
          el('div', { class: 'spacer' }),
          el('span', { class: 'dim mono field-table-hint' }, '值改动即时进入待保存；Esc 撤销当前输入；拖动表头分隔线调列宽、拖动底部调高度')
        ),
        scrollEl,
        heightHandle
      )
    );
  }

  /* ============================ 字段表尺寸调整 ============================ */

  private widthFor(key: string): number {
    const saved = this.columnWidths[key];
    const fallback = FIELD_COLUMN_DEFS.find((column) => column.key === key)?.width || 150;
    return Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, Number.isFinite(saved) && saved > 0 ? saved : fallback));
  }

  private applyColumnWidths(table: HTMLElement): void {
    const cols = table.querySelectorAll<HTMLElement>('colgroup col');
    FIELD_COLUMN_DEFS.forEach((column, index) => {
      const col = cols[index];
      if (col) col.style.width = `${this.widthFor(column.key)}px`;
    });
  }

  private beginColumnResize(event: MouseEvent, table: HTMLElement, columnKey: string): void {
    const startX = event.clientX;
    const startWidth = this.widthFor(columnKey);
    const onMove = (moveEvent: MouseEvent): void => {
      const next = Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, startWidth + (moveEvent.clientX - startX)));
      this.columnWidths[columnKey] = Math.round(next);
      this.applyColumnWidths(table);
    };
    const onUp = (): void => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.body.classList.remove('resizing');
      store.saveUi();
    };
    document.body.classList.add('resizing');
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  private beginTableResize(event: MouseEvent, scrollEl: HTMLElement): void {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = scrollEl.getBoundingClientRect().height;
    const maxHeight = Math.max(MIN_TABLE_HEIGHT + 100, Math.round(window.innerHeight * 0.82));
    const onMove = (moveEvent: MouseEvent): void => {
      const next = Math.min(maxHeight, Math.max(MIN_TABLE_HEIGHT, startHeight + (moveEvent.clientY - startY)));
      this.tableHeight = Math.round(next);
      scrollEl.style.height = `${this.tableHeight}px`;
    };
    const onUp = (): void => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.body.classList.remove('resizing-row');
      store.saveUi();
    };
    document.body.classList.add('resizing-row');
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  private buildFieldRow(tab: EditorTab, entry: { row: FieldRow; pending: string | null | undefined; added: boolean }): HTMLElement {
    const { row } = entry;
    const isDeleted = entry.pending === null;
    const isDirty = entry.pending !== undefined && entry.pending !== null;
    const display = this.rowDisplayValue(entry);
    const requiredMissing = false;
    const tr = el('tr', {
      class: [
        entry.added ? 'row-added' : '',
        isDeleted ? 'row-deleted' : '',
        isDirty || entry.added ? 'row-dirty' : '',
        row.required ? 'row-required' : '',
        requiredMissing ? 'row-required-missing' : '',
        row.applicabilityState?.state === 'not-applicable' ? 'row-na' : '',
      ]
        .join(' ')
        .trim(),
      dataset: { key: row.key },
    });

    // 字段列
    const keyCell = el('td', { class: 'col-key' });
    const keyWrap = el('div', { class: 'field-key' });
    keyWrap.appendChild(el('button', { class: 'field-key-name mono', type: 'button', title: '点击查看字段词典详情', on: { click: () => void this.openFieldDetail(tab, row) } }, row.key));
    if (row.required) keyWrap.appendChild(el('span', { class: 'badge badge-required', title: row.requiredNote || '必填字段' }, '必填'));
    if (entry.added) keyWrap.appendChild(el('span', { class: 'badge badge-add' }, '新增'));
    if (isDeleted) keyWrap.appendChild(el('span', { class: 'badge badge-del' }, '待删除'));
    keyCell.appendChild(keyWrap);
    if (row.line > 0) keyCell.appendChild(el('span', { class: 'field-line dim mono' }, `L${row.line}`));
    tr.appendChild(keyCell);

    // 当前值列
    const valueCell = el('td', { class: 'col-value' });
    if (isDeleted) {
      valueCell.appendChild(
        el(
          'div',
          { class: 'value-deleted' },
          el('span', { class: 'value-old mono' }, placeholder(row.value, '（空）')),
          el('span', { class: 'dim' }, '保存时删除'),
          iconButton('undo', '撤销删除', () => {
            store.revertPending(tab.id, row.key);
            this.renderTable(tab);
            this.updateIndicators(tab);
          }, { sm: true })
        )
      );
    } else {
      const input = textInput({
        value: display,
        className: 'value-input mono',
        spellcheck: false,
        onInput: (value) => {
          store.setPending(tab.id, row.key, value);
          tr.classList.toggle('row-dirty', store.tabById(tab.id)?.pending.has(row.key) === true);
          this.updateIndicators(tab);
        },
        onKeydown: (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            store.revertPending(tab.id, row.key);
            this.renderTable(tab);
            this.updateIndicators(tab);
            return;
          }
          if (event.key === 'Enter') {
            event.preventDefault();
            const inputs = Array.from(this.contentHost.querySelectorAll<HTMLInputElement>('.value-input'));
            const index = inputs.indexOf(input);
            const next = inputs[index + 1];
            if (next) next.focus();
            else input.blur();
          }
        },
      });
      input.setAttribute('aria-label', `字段 ${row.key} 的值`);
      valueCell.appendChild(
        el(
          'div',
          { class: 'value-wrap' },
          input,
          el(
            'div',
            { class: 'value-actions' },
            isDirty || entry.added
              ? iconButton('undo', '撤销修改', () => {
                  store.revertPending(tab.id, row.key);
                  this.renderTable(tab);
                  this.updateIndicators(tab);
                }, { sm: true })
              : null,
            iconButton('trash', '删除该字段（保存时生效）', () => {
              store.setPending(tab.id, row.key, null);
              this.renderTable(tab);
              this.updateIndicators(tab);
            }, { sm: true, className: 'danger-hover' })
          )
        )
      );
    }
    tr.appendChild(valueCell);

    // 说明（含来源徽章）
    const descCell = el('td', { class: 'col-desc' });
    const descButton = el(
      'button',
      {
        class: 'desc-cell',
        type: 'button',
        title: row.desc ? `${row.desc}\n\n来源：${row.descFrom === 'tutorial' ? '教程' : row.descFrom === 'user' ? '用户补录' : row.descFrom === 'auto' ? '自动收集（待补充）' : '无'}${row.source?.chapter ? `\n章节：${row.source.chapter}` : ''}` : '词典中还没有该字段的说明，点击可去维护',
        on: { click: () => void this.openFieldDetail(tab, row) },
      },
      el('span', { class: 'desc-text' }, row.desc ? truncate(row.desc, 90) : el('span', { class: 'dim' }, '（暂无说明，点击补充）'))
    );
    descCell.appendChild(descButton);
    const badges = el('div', { class: 'desc-badges' });
    if (row.descFrom === 'auto') badges.appendChild(el('span', { class: 'badge badge-auto' }, '待补充'));
    if (row.descFrom === 'user') badges.appendChild(el('span', { class: 'badge badge-user' }, '用户'));
    descCell.appendChild(badges);
    tr.appendChild(descCell);

    // 缺省值
    tr.appendChild(el('td', { class: 'col-default mono dim' }, row.defaultValue ? truncate(row.defaultValue, 30) : el('span', { class: 'dim' }, '未注明')));

    // 类型
    tr.appendChild(el('td', { class: 'col-vt' }, valueTypeBadge(row.valueType)));

    // 适用
    tr.appendChild(el('td', { class: 'col-app' }, applicabilityBadge(row.applicabilityState)));

    // 依赖
    const depCell = el('td', { class: 'col-dep' });
    if (row.dependencies && row.dependencies.length > 0) {
      for (const dep of row.dependencies.slice(0, 2)) {
        depCell.appendChild(
          el(
            'span',
            {
              class: `dep-chip ${dep.resolved ? 'resolved' : 'unresolved'}`,
              title: `字段 ${dep.fromField} → ${dep.targetRegistry || dep.kind}${dep.resolved ? '（可解析）' : '（未解析）'}${dep.samples?.length ? `\n示例：${dep.samples.slice(0, 5).join(', ')}` : ''}`,
            },
            el('i', { class: 'dep-dot' }),
            dep.targetRegistry || dep.kind
          )
        );
      }
      if (row.dependencies.length > 2) depCell.appendChild(el('span', { class: 'dim mono' }, `+${row.dependencies.length - 2}`));
    } else {
      depCell.appendChild(el('span', { class: 'dim' }, '—'));
    }
    tr.appendChild(depCell);

    // 释义来源（最后一列：可信度 + 来源）
    tr.appendChild(
      el(
        'td',
        { class: 'col-src' },
        el('div', { class: 'src-cell' }, confidenceBadge(row.confidence), row.source ? sourceBadge(row.source) : null)
      )
    );

    return tr;
  }

  /* ============================ 面板 ============================ */

  private renderPanels(tab: EditorTab): void {
    const host = this.contentHost.querySelector<HTMLElement>('[data-role="panels-host"]');
    if (!host) return;
    clear(host);
    if (tab.showPreview) host.appendChild(this.buildPreviewPanel(tab));
    if (tab.showRefs) host.appendChild(this.buildRefsPanel(tab));
    if (tab.showRaw) host.appendChild(this.buildRawPanel(tab));
  }

  /** 打开面板后滚动到可见位置（面板位于字段表上方） */
  private scrollToPanels(): void {
    window.setTimeout(() => {
      const panel = this.contentHost.querySelector<HTMLElement>('[data-role="panels-host"] > .panel');
      if (panel) panel.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }, 80);
  }

  private pendingList(tab: EditorTab): { key: string; value: string | null; original: string | null }[] {
    const list: { key: string; value: string | null; original: string | null }[] = [];
    for (const key of Array.from(tab.pending.keys())) {
      const value = tab.pending.get(key);
      const original = tab.original.get(key);
      list.push({ key, value: value === undefined ? null : value, original: original === undefined ? null : original });
    }
    return list;
  }

  private buildPreviewPanel(tab: EditorTab): HTMLElement {
    const changes = this.pendingList(tab);
    const panel = el(
      'section',
      { class: 'panel preview-panel' },
      el(
        'header',
        { class: 'panel-header' },
        el('h3', { class: 'panel-title' }, `变更预览（${changes.length} 项）`),
        el(
          'div',
          { class: 'panel-actions' },
          button('撤销全部', { kind: 'ghost', sm: true, icon: 'undo', disabled: changes.length === 0, onClick: () => void this.confirmRevertAll(tab) }),
          button('保存全部修改', { kind: 'primary', sm: true, icon: 'save', disabled: changes.length === 0, onClick: () => store.requestSave() }),
          iconButton('close', '折叠变更预览', () => store.toggleTabPanel(tab.id, 'preview'), { sm: true })
        )
      ),
      el(
        'div',
        { class: 'panel-body' },
        changes.length === 0
          ? el('p', { class: 'dim' }, '当前标签没有待保存的修改。修改字段值后，这里会显示将要写入 ini 的具体变更。')
          : this.buildPreviewTable(changes)
      )
    );
    return panel;
  }

  private buildPreviewTable(changes: { key: string; value: string | null; original: string | null }[]): HTMLElement {
    const table = el('table', { class: 'preview-table' });
    table.appendChild(
      el('thead', {}, el('tr', {}, el('th', {}, '操作'), el('th', {}, '字段'), el('th', {}, '原值'), el('th', {}, '新值'), el('th', { class: 'align-right' }, '行号')))
    );
    const tbody = el('tbody');
    for (const change of changes) {
      const action = change.original === null ? 'add' : change.value === null ? 'delete' : 'modify';
      const label = action === 'add' ? '新增' : action === 'delete' ? '删除' : '修改';
      tbody.appendChild(
        el(
          'tr',
          {},
          el('td', {}, el('span', { class: `badge badge-${action}` }, label)),
          el('td', { class: 'mono' }, change.key),
          el('td', { class: 'mono dim cell-old' }, change.original === null ? '（无）' : placeholder(change.original, '（空）')),
          el('td', { class: 'mono cell-new' }, change.value === null ? '（删除）' : placeholder(change.value, '（空）')),
          el('td', { class: 'align-right mono dim' }, change.original === null ? '新增' : '—')
        )
      );
    }
    table.appendChild(tbody);
    return el('div', { class: 'preview-table-wrap' }, table);
  }

  private buildRefsPanel(tab: EditorTab): HTMLElement {
    const outgoing = store.outgoingOf(tab);
    const incoming = store.incomingOf(tab);
    const buildList = (edges: RefEdge[], direction: 'out' | 'in'): HTMLElement => {
      const list = el('div', { class: 'ref-list' });
      if (edges.length === 0) {
        list.appendChild(el('p', { class: 'dim ref-empty' }, direction === 'out' ? '该段没有指向其它段的字段引用。' : '没有其它段引用该段。'));
        return list;
      }
      for (const edge of edges) {
        const node = el(
          'button',
          {
            class: `ref-item ${edge.resolved ? '' : 'unresolved'}`.trim(),
            type: 'button',
            title: edge.resolved ? `打开 [${edge.targetName}]（${edge.targetFile === 'rulesmo' ? 'rulesmo.ini' : 'artmo.ini'}）` : `${edge.value} 未能在当前 ini 中解析到目标段`,
            on: {
              click: () => {
                if (edge.resolved) {
                  store.go('editor');
                  void store.openTab(edge.targetFile, edge.targetName, { activate: true });
                }
              },
            },
          },
          el('span', { class: 'ref-field mono' }, edge.field),
          el('span', { class: 'ref-arrow' }, direction === 'out' ? '→' : '←'),
          el('span', { class: 'ref-value mono' }, edge.value),
          edge.resolved ? typeBadge(edge.targetType, false) : el('span', { class: 'badge badge-warn' }, '未解析')
        );
        list.appendChild(node);
      }
      return list;
    };
    return el(
      'section',
      { class: 'panel refs-panel' },
      el(
        'header',
        { class: 'panel-header' },
        el('h3', { class: 'panel-title' }, '关联链接'),
        el(
          'div',
          { class: 'panel-actions' },
          el('span', { class: 'pill' }, `Outgoing ${outgoing.length}`),
          el('span', { class: 'pill' }, `Incoming ${incoming.length}`),
          iconButton('close', '折叠关联链接', () => store.toggleTabPanel(tab.id, 'refs'), { sm: true })
        )
      ),
      el(
        'div',
        { class: 'panel-body refs-body' },
        el('div', { class: 'refs-column' }, el('h4', { class: 'refs-title' }, 'Outgoing（本段字段 → 目标段）'), buildList(outgoing, 'out')),
        el('div', { class: 'refs-column' }, el('h4', { class: 'refs-title' }, 'Incoming（来源段 → 本段字段）'), buildList(incoming, 'in'))
      )
    );
  }

  private buildRawPanel(tab: EditorTab): HTMLElement {
    const cached = this.rawCache.get(tab.id) ?? tab.view?.raw ?? '';
    const pre = el('pre', { class: 'raw-pre' });
    const body = el('div', { class: 'panel-body raw-body' }, pre);
    if (!cached) {
      body.appendChild(loadingBlock('正在读取原始文本…'));
      void api
        .sectionRaw(tab.file, tab.name, { silent: true })
        .then((result) => {
          const raw = result.raw || '';
          this.rawCache.set(tab.id, raw);
          this.fillRawPre(tab, pre, raw);
          const loading = body.querySelector('.loading-block');
          if (loading) loading.remove();
        })
        .catch((error) => {
          const loading = body.querySelector('.loading-block');
          if (loading) loading.remove();
          body.appendChild(errorBlock(`原始文本读取失败：${error instanceof Error ? error.message : String(error)}`, () => this.renderPanels(tab)));
        });
    } else {
      this.fillRawPre(tab, pre, cached);
    }
    return el(
      'section',
      { class: 'panel raw-panel' },
      el(
        'header',
        { class: 'panel-header' },
        el('h3', { class: 'panel-title' }, `原始文本（第 ${fmtNum(tab.view?.startLine || 0)}–${fmtNum(tab.view?.endLine || 0)} 行）`),
        el(
          'div',
          { class: 'panel-actions' },
          copyButton(() => this.rawCache.get(tab.id) ?? tab.view?.raw ?? '', '复制原始文本'),
          iconButton('close', '折叠原始文本', () => store.toggleTabPanel(tab.id, 'raw'), { sm: true })
        )
      ),
      body
    );
  }

  private fillRawPre(tab: EditorTab, pre: HTMLPreElement, raw: string): void {
    clear(pre);
    const startLine = tab.view?.startLine || 1;
    const lines = raw.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index].replace(/\r$/, '');
      const lineNo = el('span', { class: 'raw-line-no' }, String(startLine + index));
      const lineText = el('span', { class: 'raw-line-text' }, line);
      pre.appendChild(el('div', { class: `raw-line ${line.trim().startsWith(';') ? 'raw-comment' : ''}`.trim() }, lineNo, lineText));
    }
  }

  /* ============================ 指示器更新 ============================ */

  private updateIndicators(tab: EditorTab): void {
    const pending = tab.pending.size;
    const saveButtons = this.contentHost.querySelectorAll<HTMLButtonElement>('.field-toolbar-right .btn-primary');
    for (const node of Array.from(saveButtons)) {
      node.disabled = pending === 0;
      node.title = pending === 0 ? '没有待保存的修改' : `保存全部 ${pending} 项修改`;
    }
    for (const node of Array.from(this.contentHost.querySelectorAll<HTMLButtonElement>('.revert-all-btn'))) {
      node.disabled = pending === 0;
      node.title = pending === 0 ? '当前没有可撤销的修改' : `撤销当前标签 ${pending} 项修改`;
    }
    for (const node of Array.from(this.contentHost.querySelectorAll<HTMLButtonElement>('.field-toolbar-right .btn-ghost'))) {
      if (node.textContent && node.textContent.indexOf('变更预览') === 0) {
        node.textContent = `变更预览${pending > 0 ? ` (${pending})` : ''}`;
      }
    }
    const metaHost = this.contentHost.querySelector<HTMLElement>('.field-table-meta');
    if (metaHost) {
      const staleBadge = metaHost.querySelector('.field-meta-pending, .field-meta-clean');
      if (staleBadge) {
        if (pending > 0) {
          staleBadge.className = 'badge badge-dirty field-meta-pending';
          staleBadge.textContent = `待保存 ${pending} 项`;
        } else {
          staleBadge.className = 'dim field-meta-clean';
          staleBadge.textContent = '无未保存修改';
        }
      }
    }
  }

  /* ============================ 新增字段 ============================ */

  private async openAddFieldDialog(tab: EditorTab): Promise<void> {
    if (!tab.view) return;
    const body = el('div', { class: 'add-field-body' });
    const modal = openModal({
      title: '新增字段',
      subtitle: '从字段词典挑选（可新增 / 已在段内可跳转 / 不可用会置灰并说明原因），也可以手动写入词典外的字段名。',
      size: 'lg',
      body,
      actions: [{ label: '关闭', kind: 'ghost' }],
    });
    body.appendChild(loadingBlock('正在加载字段词典…'));
    const allFields = await store.loadAllKbFields();
    clear(body);
    body.appendChild(this.buildAddFieldContent(tab, allFields, modal));
  }

  private buildAddFieldContent(tab: EditorTab, allFields: KbField[], modal: { close: () => void }): HTMLElement {
    const view = tab.view;
    const scopes = scopeForType(tab.type);
    const existing = new Set<string>([...(view?.keys || []).map((item) => item.key), ...Array.from(tab.pending.keys())]);
    const inScope = allFields.filter((field) => (scopes.length === 0 ? true : scopes.includes(field.scope)));

    const candidates = inScope.map((field) => {
      const state = applicabilityForType(field.applicability, tab.type);
      let status: 'available' | 'existing' | 'disabled' = 'available';
      if (existing.has(field.key)) status = 'existing';
      else if (state.state === 'not-applicable') status = 'disabled';
      return { field, status, reason: state.reason };
    });

    const wrap = el('div', { class: 'add-field-content' });
    const search = textInput({
      placeholder: '搜索字段名 / 说明…',
      onInput: (value) => renderList(value),
    });
    wrap.appendChild(el('div', { class: 'add-field-search' }, icon('search', 15), search));
    const listHost = el('div', { class: 'add-field-list scroll' });
    wrap.appendChild(listHost);

    const renderList = (filter: string): void => {
      clear(listHost);
      const keyword = filter.toLowerCase().trim();
      const matches = candidates.filter((item) => {
        if (!keyword) return true;
        return item.field.key.toLowerCase().includes(keyword) || (item.field.desc || '').toLowerCase().includes(keyword);
      });
      const available = matches.filter((item) => item.status === 'available');
      const existingItems = matches.filter((item) => item.status === 'existing');
      const disabled = matches.filter((item) => item.status === 'disabled');
      const group = (title: string, hint: string, items: typeof matches, kind: 'available' | 'existing' | 'disabled'): void => {
        if (items.length === 0) return;
        listHost.appendChild(el('div', { class: 'add-field-group-head' }, el('strong', {}, title), el('span', { class: 'dim' }, `（${items.length}）${hint}`)));
        const MAX_RENDER = 200;
        const shown = items.slice(0, MAX_RENDER);
        if (items.length > MAX_RENDER) {
          listHost.appendChild(el('p', { class: 'field-hint' }, `共 ${items.length} 条，仅显示前 ${MAX_RENDER} 条；输入关键词可缩小范围。`));
        }
        for (const item of shown) {
          const field = item.field;
          const row = el(
            'button',
            {
              class: `add-field-item ${kind}`,
              type: 'button',
              disabled: kind === 'disabled' || undefined,
              title: kind === 'disabled' ? `不可用：${item.reason}` : kind === 'existing' ? '该字段已在当前段内，点击定位' : '点击添加到当前段',
              on: {
                click: () => {
                  if (kind === 'disabled') return;
                  if (kind === 'existing') {
                    modal.close();
                    const rowNode = this.contentHost.querySelector<HTMLElement>(`tr[data-key="${cssEscape(field.key)}"]`);
                    if (rowNode) {
                      rowNode.scrollIntoView({ block: 'center' });
                      rowNode.classList.add('row-flash');
                      window.setTimeout(() => rowNode.classList.remove('row-flash'), 1200);
                    }
                    return;
                  }
                  store.setPending(tab.id, field.key, field.defaultValue || '');
                  modal.close();
                  this.renderTable(tab);
                  this.updateIndicators(tab);
                  window.setTimeout(() => {
                    const input = this.contentHost.querySelector<HTMLInputElement>(`tr[data-key="${cssEscape(field.key)}"] .value-input`);
                    if (input) {
                      input.focus();
                      input.select();
                    }
                  }, 60);
                  toast(`已添加字段 ${field.key}（待保存）`, 'ok', 2200);
                },
              },
            },
            el('div', { class: 'add-field-key mono' }, field.key),
            el('div', { class: 'add-field-desc dim' }, truncate(field.desc || '（暂无说明）', 100)),
            el('div', { class: 'add-field-badges' }, valueTypeBadge(field.valueType), confidenceBadge(field.confidence), kind === 'disabled' ? el('span', { class: 'badge badge-warn' }, item.reason || '不可用') : null)
          );
          listHost.appendChild(row);
        }
      };
      group('可新增', '点击添加到当前段', available, 'available');
      group('已在段内', '点击定位到对应字段', existingItems, 'existing');
      group('不可用', '不适用于当前段类型', disabled, 'disabled');
      if (matches.length === 0) {
        listHost.appendChild(emptyState({ icon: 'search', title: '没有匹配的字段', desc: '可以修改搜索词，或用下方「手动写入」添加词典外的字段。' }));
      }
    };
    renderList('');

    // 手动写入
    const keyInput = textInput({ placeholder: '字段名，例如 Owner', className: 'mono' });
    const valueInput = textInput({ placeholder: '字段值，例如 PsiCorps,Headquaters', className: 'mono' });
    const manual = el(
      'div',
      { class: 'add-field-manual' },
      el('div', { class: 'add-field-group-head' }, el('strong', {}, '手动写入'), el('span', { class: 'dim' }, '（高级：词典中没有的字段）')),
      el(
        'div',
        { class: 'manual-row' },
        keyInput,
        valueInput,
        button('写入', {
          kind: 'soft',
          icon: 'plus',
          onClick: () => {
            const key = keyInput.value.trim();
            if (!key) {
              toast('请填写字段名', 'warn', 2200);
              keyInput.focus();
              return;
            }
            if (!/^[A-Za-z0-9_.\-]+$/.test(key)) {
              toast('字段名只能包含字母、数字、下划线、点和短横线', 'warn', 3000);
              return;
            }
            store.setPending(tab.id, key, valueInput.value);
            modal.close();
            this.renderTable(tab);
            this.updateIndicators(tab);
            toast(`已添加字段 ${key}（待保存）`, 'ok', 2200);
          },
        })
      )
    );
    wrap.appendChild(manual);
    return wrap;
  }

  /* ============================ 字段详情 ============================ */

  private async openFieldDetail(tab: EditorTab, row: FieldRow): Promise<void> {
    const scopes = scopeForType(tab.type);
    let fields = store.state.kbAllFields;
    if (!fields) {
      const modal = openModal({ title: `字段：${row.key}`, size: 'md', body: loadingBlock('正在加载字段词典…'), actions: [{ label: '关闭', kind: 'ghost' }] });
      fields = await store.loadAllKbFields();
      modal.close();
    }
    const match =
      fields.find((field) => field.key === row.key && (scopes.length === 0 || scopes.includes(field.scope))) ||
      fields.find((field) => field.key === row.key);
    const body = el('div', { class: 'field-detail' });
    const addRow = (label: string, value: HTMLElement | string | null): void => {
      if (value === null || value === '') return;
      body.appendChild(el('div', { class: 'info-row' }, el('span', { class: 'info-label' }, label), value instanceof Node ? el('span', { class: 'info-value' }, value) : el('span', { class: 'info-value' }, value)));
    };
    addRow('字段', el('span', { class: 'mono' }, row.key));
    addRow('当前值', el('span', { class: 'mono' }, placeholder(row.value, '（空）')));
    addRow('说明', row.desc ? el('span', {}, row.desc) : el('span', { class: 'dim' }, '（暂无说明）'));
    addRow('缺省值', row.defaultValue ? el('span', { class: 'mono' }, row.defaultValue) : el('span', { class: 'dim' }, '未注明'));
    addRow('值类型', valueTypeBadge(row.valueType));
    addRow('释义来源', el('span', { class: 'detail-source' }, confidenceBadge(row.confidence), sourceBadge(row.source)));
    addRow('适用范围', applicabilityBadge(row.applicabilityState));
    if (row.requirement && row.requirement.kind !== 'none') {
      addRow('统一要求', el('span', {}, requirementBadge(row.requirement) || el('span', {}, requirementLabel(row.requirement))));
      if (row.requiredNote) addRow('要求说明', row.requiredNote);
    } else if (row.requiredNote) {
      addRow('要求说明', row.requiredNote);
    }
    if (match) {
      addRow('词典作用域', match.scope);
      if (match.example) addRow('示例', el('span', { class: 'mono' }, match.example));
      if (match.chapter) addRow('教程章节', match.chapter);
      if (match.stats) {
        addRow(
          '实测统计',
          el('span', {}, `出现 ${fmtNum(match.stats.occurrences)} 次${match.stats.sampleValues?.length ? `；样本：${match.stats.sampleValues.slice(0, 6).join(' / ')}` : ''}`)
        );
      }
      if (match.review) addRow('审核状态', el('span', {}, match.review.state));
    }
    if (row.dependencies?.length) {
      const deps = el('div', { class: 'dep-detail-list' });
      for (const dep of row.dependencies) {
        deps.appendChild(
          el('div', { class: 'dep-detail' }, el('span', { class: 'mono' }, dep.fromField), ' → ', el('span', { class: 'mono' }, dep.targetRegistry || dep.kind), dep.resolved ? el('span', { class: 'badge ok' }, '可解析') : el('span', { class: 'badge badge-warn' }, '未解析'))
        );
      }
      addRow('依赖', deps);
    }
    if (!match) {
      body.appendChild(el('p', { class: 'warn-text' }, '字段词典中还没有收录该字段，可以到「字段词典」页新增或补充说明。'));
    }
    openModal({
      title: `字段说明：${row.key}`,
      subtitle: '说明来自结构化字段词典；编辑会写入 SQLite 覆盖表（不改内置知识库）。',
      size: 'md',
      body,
      actions: [
        {
          label: '在字段词典中编辑',
          kind: 'primary',
          icon: 'book',
          onClick: () => {
            store.state.ui.dictionaryFocus = { scope: match?.scope || scopes[0] || '', key: row.key, query: row.key };
            store.go('dictionary');
          },
        },
        { label: '关闭', kind: 'ghost' },
      ],
    });
  }
}

function cssEscape(value: string): string {
  if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(value);
  return value.replace(/["\\]/g, '\\$&');
}

/** 视图入口 */
export function renderEditorView(ctx: ViewContext): void {
  const view = new EditorView(ctx);
  view.mount();
}
