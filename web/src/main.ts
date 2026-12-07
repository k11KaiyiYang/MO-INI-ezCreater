/**
 * 应用入口：外壳布局、路由切换、顶栏/状态栏、快捷键、保存流程、重新加载、冲突处理。
 *
 * 视图模块约定见 view.ts：export function render(ctx: ViewContext)。
 */
import type { FileId, PreviewResult, RouteName, SaveChange } from './types.js';
import { ApiError, api } from './api.js';
import { renderEditorView } from './views/editor.js';
import { renderCreatedView } from './views/created.js';
import { renderDictionaryView } from './views/dictionary.js';
import { renderReviewView } from './views/review.js';
import { renderStatsView } from './views/stats.js';
import { renderBackupView } from './views/backup.js';
import { renderSettingsView } from './views/settings.js';
import { renderCloneView } from './views/clone.js';
import { renderIconsView } from './views/icons.js';
import { store } from './store.js';
import type { StatusKind } from './store.js';
import { openModal, confirmDialog, toast, openShortcutsDialog, button, iconButton, fileBadge } from './components.js';
import { clear, el, fmtBytes, fmtDateTime, fmtNum, icon, shortSha } from './dom.js';
import type { ViewContext } from './view.js';

/* ============================ 导航定义 ============================ */

interface NavItem {
  route: RouteName;
  label: string;
  icon: string;
  alt: string;
  hint: string;
}

const NAV_ITEMS: NavItem[] = [
  { route: 'editor', label: '编辑器', icon: 'search', alt: 'Alt+1', hint: '搜索、查看与编辑 rulesmo.ini / artmo.ini 的段' },
  { route: 'icons', label: '图标工坊', icon: 'image', alt: 'Alt+2', hint: '缩略图库浏览、导入图片生成 60×48 图标、写 PCX/CSF/ART 注册' },
  { route: 'created', label: '自建内容', icon: 'folder', alt: 'Alt+3', hint: '本程序创建/克隆的段与图标、挂载关系与批量删除' },
  { route: 'dictionary', label: '字段词典', icon: 'book', alt: 'Alt+4', hint: '字段说明、值类型、缺省值与适用范围维护' },
  { route: 'review', label: '审核队列', icon: 'check-circle', alt: 'Alt+5', hint: '低可信/缺说明字段的人工审核' },
  { route: 'stats', label: '统计', icon: 'chart', alt: 'Alt+6', hint: '知识库与当前 ini 的自动统计' },
  { route: 'backup', label: '备份与导入', icon: 'database', alt: 'Alt+7', hint: '手动备份、导入 INI、回滚为原版、变更日志' },
  { route: 'settings', label: '设置', icon: 'settings', alt: 'Alt+8', hint: '游戏根目录、备份目录、保留份数' },
];

const VIEW_RENDERERS: Record<RouteName, (ctx: ViewContext) => void | Promise<void>> = {
  editor: renderEditorView,
  created: renderCreatedView,
  dictionary: renderDictionaryView,
  review: renderReviewView,
  stats: renderStatsView,
  backup: renderBackupView,
  settings: renderSettingsView,
  clone: renderCloneView,
  icons: renderIconsView,
};

/* ============================ 外壳引用 ============================ */

interface ChromeRefs {
  navButtons: Map<RouteName, HTMLButtonElement>;
  pendingBtn: HTMLButtonElement;
  pendingCount: HTMLElement;
  filePills: Record<FileId, HTMLButtonElement>;
  bannerHost: HTMLElement;
  statusDot: HTMLElement;
  statusText: HTMLElement;
  statusRight: HTMLElement;
  viewHost: HTMLElement;
  themeBtn: HTMLButtonElement;
}

let chrome: ChromeRefs | null = null;
let disposeView: (() => void) | null = null;
let lastRenderedRoute: RouteName | null = null;
let bannerSignature = '';
let pillSignature = '';
let statusRightSignature = '';
let dismissedWarnings = new Set<string>();

/* ============================ 启动 ============================ */

async function start(): Promise<void> {
  const app = document.getElementById('app');
  if (!app) return;
  clear(app);
  app.appendChild(renderBoot());

  // 主题先按系统偏好占位，boot 后再应用界面记忆
  const prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
  document.documentElement.dataset.theme = 'dark';

  store.parseRoute();
  try {
    await store.boot();
  } catch (error) {
    console.error('[main] 启动加载失败', error);
  }
  store.applyThemeFromUi();
  if (!store.state.ui.theme && prefersLight) {
    // 默认深色（v1 用户习惯）；仅当用户从未选择过主题时允许跟随系统浅色
    document.documentElement.dataset.theme = 'dark';
  }

  buildShell(app);
  bindGlobalEvents();
  store.setHandlers({
    saveAll: () => void saveAll(),
    openClone: () => openCloneDialog(),
    reloadAll: (reason: string) => void reloadAll(reason),
    showHelp: () => openShortcutsDialog(),
  });

  // hash 优先于界面记忆中的 route
  if (location.hash) store.parseRoute();
  else store.go(store.state.route || 'editor');

  renderRoute('editor');
  store.setStatus('idle', '就绪');
  updateChrome();
}

function renderBoot(): HTMLElement {
  return el(
    'div',
    { class: 'boot' },
    el('div', { class: 'boot-logo' }, 'INI'),
    el('p', { class: 'boot-title' }, '心灵终结 3.3.6 · INI 快速编辑器 v1.10'),
    el('p', { class: 'boot-sub' }, '正在加载界面与知识库…'),
    el('div', { class: 'boot-spinner' }, el('i', { class: 'spinner' }))
  );
}

/* ============================ 外壳构建 ============================ */

function buildShell(app: HTMLElement): void {
  clear(app);
  const nav = el('nav', { class: 'nav', role: 'tablist', 'aria-label': '页面导航' });
  const navButtons = new Map<RouteName, HTMLButtonElement>();
  for (const item of NAV_ITEMS) {
    const btn = el(
      'button',
      {
        class: 'nav-btn',
        type: 'button',
        title: `${item.hint}（${item.alt}）`,
        role: 'tab',
        on: { click: () => store.go(item.route) },
      },
      icon(item.icon, 15),
      el('span', { class: 'nav-label' }, item.label)
    );
    nav.appendChild(btn);
    navButtons.set(item.route, btn);
  }

  const brand = el(
    'div',
    { class: 'brand' },
    el('div', { class: 'brand-mark', 'aria-hidden': 'true' }, 'INI'),
    el('div', { class: 'brand-text' }, el('div', { class: 'brand-title' }, '心灵终结 3.3.6'), el('div', { class: 'brand-sub' }, 'INI 快速编辑器 v1.10'))
  );

  const pendingCount = el('span', { class: 'pending-count' }, '0');
  const pendingBtn = el(
    'button',
    { class: 'btn btn-primary topbar-save', type: 'button', title: '保存全部修改（Ctrl+S）', on: { click: () => void saveAll() } },
    icon('save', 16),
    el('span', {}, '保存全部修改'),
    pendingCount
  );

  const filePills = {
    rulesmo: makeFilePill('rulesmo'),
    artmo: makeFilePill('artmo'),
  };

  const reloadBtn = iconButton('refresh', '重新加载 ini（从磁盘重新读取）', () => void reloadAll('手动重新加载'), { className: 'topbar-icon' });
  const themeBtn = iconButton('spark', '切换深色 / 浅色主题', () => toggleTheme(), { className: 'topbar-icon' });
  const helpBtn = iconButton('keyboard', '键盘快捷键（F1）', () => openShortcutsDialog(), { className: 'topbar-icon' });

  const topbar = el(
    'header',
    { class: 'topbar' },
    brand,
    nav,
    el('div', { class: 'spacer' }),
    el('div', { class: 'topbar-right' }, filePills.rulesmo, filePills.artmo, el('div', { class: 'topbar-sep' }), pendingBtn, reloadBtn, themeBtn, helpBtn)
  );

  const bannerHost = el('div', { class: 'banners', id: 'banner-host' });
  const statusText = el('span', { class: 'status-text' }, '就绪');
  const statusDot = el('i', { class: 'status-dot' });
  const statusRight = el('div', { class: 'statusbar-right' });
  const viewHost = el('main', { class: 'view-host', id: 'view-host', tabindex: '-1' });
  const statusbar = el('footer', { class: 'statusbar' }, el('div', { class: 'statusbar-left' }, statusDot, statusText), statusRight);

  app.appendChild(el('div', { class: 'app' }, topbar, bannerHost, viewHost, statusbar));

  chrome = { navButtons, pendingBtn, pendingCount, filePills, bannerHost, statusDot, statusText, statusRight, viewHost, themeBtn };
  renderBanners();
  renderStatusRight();
  updateChrome();

  store.subscribe(() => {
    updateChrome();
  });
}

function makeFilePill(file: FileId): HTMLButtonElement {
  return el(
    'button',
    {
      class: `file-pill file-${file}`,
      type: 'button',
      title: '文件状态（点击查看详情）',
      on: { click: () => openFileInfoDialog(file) },
    },
    el('i', { class: 'file-dot' }),
    el('span', { class: 'file-name' }, file === 'rulesmo' ? 'rulesmo' : 'artmo'),
    el('span', { class: 'file-sha mono' }, '—')
  );
}

/* ============================ 路由渲染 ============================ */

function renderRoute(force?: RouteName): void {
  if (!chrome) return;
  const route = store.state.route;
  if (!force && lastRenderedRoute === route) {
    updateChrome();
    return;
  }
  lastRenderedRoute = route;
  if (disposeView) {
    try {
      disposeView();
    } catch (error) {
      console.error('[main] 视图销毁失败', error);
    }
    disposeView = null;
  }
  clear(chrome.viewHost);
  const disposers: (() => void)[] = [];
  const ctx: ViewContext = {
    host: chrome.viewHost,
    onDispose: (fn) => disposers.push(fn),
  };
  disposeView = () => {
    for (const fn of disposers.reverse()) {
      try {
        fn();
      } catch (error) {
        console.error('[main] 视图清理失败', error);
      }
    }
  };
  try {
    const result = VIEW_RENDERERS[route](ctx);
    if (result && typeof (result as Promise<void>).then === 'function') {
      (result as Promise<void>).catch((error) => {
        console.error('[main] 视图渲染失败', error);
        toast(`页面渲染失败：${error instanceof Error ? error.message : String(error)}`, 'error', 6000);
      });
    }
  } catch (error) {
    console.error('[main] 视图渲染异常', error);
    toast(`页面渲染失败：${error instanceof Error ? error.message : String(error)}`, 'error', 6000);
  }
  updateChrome();
}

/* ============================ 顶栏 / 状态栏更新 ============================ */

function updateChrome(): void {
  if (!chrome) return;
  const state = store.state;

  // 导航高亮：clone 归入编辑器
  const activeRoute: RouteName = state.route === 'clone' ? 'editor' : state.route;
  for (const item of NAV_ITEMS) {
    const btn = chrome.navButtons.get(item.route);
    if (!btn) continue;
    const active = item.route === activeRoute;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  }

  // 待保存计数
  const pending = store.totalPending();
  chrome.pendingCount.textContent = String(pending);
  chrome.pendingCount.classList.toggle('zero', pending === 0);
  chrome.pendingBtn.classList.toggle('has-pending', pending > 0);
  chrome.pendingBtn.disabled = state.saving;
  const titleText = pending > 0 ? `保存全部修改（Ctrl+S）· ${pending} 项待保存` : '保存全部修改（Ctrl+S）';
  chrome.pendingBtn.title = titleText;

  // 主题按钮
  const theme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  chrome.themeBtn.title = theme === 'light' ? '切换到深色主题' : '切换到浅色主题';

  // 标题
  const activeTab = store.activeTab();
  const docTitle = pending > 0 ? `(${pending}) ` : '';
  document.title = `${docTitle}${state.route === 'editor' && activeTab ? `[${activeTab.name}] ` : ''}心灵终结 3.3.6 · INI 快速编辑器 v1.10`;

  // 文件胶囊（sha 变化才更新）
  const meta = state.meta;
  const pillSig = meta
    ? (['rulesmo', 'artmo'] as FileId[])
        .map((file) => {
          const stat = store.fileStat(file);
          const changed = state.externalChange.some((item) => item.file === file);
          return `${file}:${stat?.sha256 || ''}:${stat?.exists}:${changed}`;
        })
        .join('|')
    : 'no-meta';
  if (pillSig !== pillSignature) {
    pillSignature = pillSig;
    for (const file of ['rulesmo', 'artmo'] as FileId[]) {
      const pill = chrome.filePills[file];
      const stat = store.fileStat(file);
      const shaNode = pill.querySelector('.file-sha');
      if (shaNode) shaNode.textContent = stat?.sha256 ? shortSha(stat.sha256) : '—';
      const changed = state.externalChange.some((item) => item.file === file);
      pill.classList.toggle('file-pill-missing', !stat?.exists);
      pill.classList.toggle('file-pill-stale', changed);
      pill.title = stat
        ? [
            stat.path,
            `${fmtBytes(stat.bytes)} · ${fmtNum(stat.lines)} 行 · ${fmtNum(stat.sections)} 段`,
            `sha256: ${stat.sha256}`,
            `修改时间: ${fmtDateTime(stat.mtime)}`,
            changed ? '⚠ 检测到外部修改，点击查看详情' : '点击查看文件详情',
          ].join('\n')
        : '尚未获取文件信息';
    }
  }

  // 状态条
  if (chrome.statusText) {
    const kind: StatusKind = state.status.kind;
    chrome.statusText.textContent = state.status.text || '就绪';
    chrome.statusDot.className = `status-dot status-${kind}`;
    chrome.statusDot.title = kind === 'busy' ? '处理中' : kind === 'ok' ? '成功' : kind === 'warn' ? '注意' : kind === 'error' ? '错误' : '就绪';
  }
  renderStatusRight();

  // 横幅（签名变化才重建）
  renderBanners();
}

function renderStatusRight(): void {
  if (!chrome) return;
  const state = store.state;
  const meta = state.meta;
  const signature = meta
    ? `${meta.kb?.fields}:${meta.kb?.sections}:${meta.kb?.generatedAt}:${meta.reviewPending}:${meta.gameRoot}:${meta.port}:${meta.appVersion}:${meta.nodeVersion}`
    : 'no-meta';
  if (signature === statusRightSignature && chrome.statusRight.children.length > 0) return;
  statusRightSignature = signature;
  const host = chrome.statusRight;
  clear(host);
  const item = (label: string, value: string, title?: string, onClick?: () => void): HTMLElement =>
    el(
      'button',
      {
        class: `status-item ${onClick ? 'clickable' : ''}`.trim(),
        type: 'button',
        title: title || label + '：' + value,
        on: onClick ? { click: onClick } : undefined,
      },
      el('span', { class: 'status-item-label' }, label),
      el('span', { class: 'status-item-value mono' }, value)
    );

  if (!meta) {
    host.appendChild(el('span', { class: 'status-item' }, '本地服务 · 未连接'));
    return;
  }
  host.appendChild(item('知识库', `${fmtNum(meta.kb?.fields)} 字段 / ${fmtNum(meta.kb?.sections)} 段`, `知识库生成于 ${fmtDateTime(meta.kb?.generatedAt)}`, () => store.go('stats')));
  if (meta.reviewPending > 0) {
    host.appendChild(item('待审核', fmtNum(meta.reviewPending), '打开审核队列', () => store.go('review')));
  }
  host.appendChild(item('游戏目录', shortenPath(meta.gameRoot, 34), meta.gameRoot, () => store.go('settings')));
  host.appendChild(item('端口', String(meta.port), `本地服务 http://127.0.0.1:${meta.port}/`));
  host.appendChild(item('版本', `${meta.appVersion} · node ${meta.nodeVersion}`, undefined, () => openShortcutsDialog()));
}

function shortenPath(path: string, max: number): string {
  if (!path) return '—';
  if (path.length <= max) return path;
  return '…' + path.slice(-(max - 1));
}

/* ============================ 横幅 ============================ */

function renderBanners(): void {
  if (!chrome) return;
  const state = store.state;
  const warnings = (state.meta?.warnings || []).filter((warning) => !dismissedWarnings.has(warning));
  const signature = JSON.stringify({
    bootError: state.bootError,
    stale: state.staleConflict,
    external: state.externalChange,
    warnings,
  });
  if (signature === bannerSignature) return;
  bannerSignature = signature;
  const host = chrome.bannerHost;
  clear(host);

  if (state.bootError) {
    host.appendChild(
      el(
        'div',
        { class: 'banner banner-danger' },
        icon('x-circle', 18),
        el(
          'div',
          { class: 'banner-main' },
          el('strong', {}, '无法连接本地服务'),
          el('span', { class: 'banner-text' }, state.bootError),
          el('span', { class: 'banner-hint' }, '请先启动服务（双击 启动.bat 或运行 node src/server/main.ts），然后点「重试」。')
        ),
        button('重试', { kind: 'soft', sm: true, icon: 'refresh', onClick: () => location.reload() })
      )
    );
  }

  if (state.staleConflict) {
    host.appendChild(
      el(
        'div',
        { class: 'banner banner-danger' },
        icon('alert', 18),
        el(
          'div',
          { class: 'banner-main' },
          el('strong', {}, '文件已被外部修改'),
          el('span', { class: 'banner-text' }, '保存被取消：ini 文件在你打开页面之后被其它程序改动。重新加载会丢弃当前未保存的修改。')
        ),
        button('重新加载', { kind: 'soft', sm: true, icon: 'refresh', onClick: () => void reloadAll('保存冲突，重新加载') })
      )
    );
  }

  if (state.externalChange.length > 0) {
    const names = state.externalChange.map((item) => (item.file === 'rulesmo' ? 'rulesmo.ini' : 'artmo.ini')).join('、');
    host.appendChild(
      el(
        'div',
        { class: 'banner banner-warn' },
        icon('alert', 18),
        el(
          'div',
          { class: 'banner-main' },
          el('strong', {}, '检测到外部修改'),
          el('span', { class: 'banner-text' }, `${names} 的 sha256 已变化。建议重新加载后再继续编辑，避免覆盖外部改动。`)
        ),
        button('重新加载', { kind: 'soft', sm: true, icon: 'refresh', onClick: () => void reloadAll('检测到外部修改，重新加载') }),
        button('忽略', { kind: 'ghost', sm: true, onClick: () => store.dismissExternalChange() })
      )
    );
  }

  for (const warning of warnings) {
    host.appendChild(
      el(
        'div',
        { class: 'banner banner-info' },
        icon('info', 18),
        el('div', { class: 'banner-main' }, el('strong', {}, '服务提示'), el('span', { class: 'banner-text' }, warning)),
        iconButton('close', '忽略该提示', () => {
          dismissedWarnings.add(warning);
          bannerSignature = '';
          renderBanners();
        }, { sm: true })
      )
    );
  }
}

/* ============================ 文件详情弹窗 ============================ */

function openFileInfoDialog(file: FileId): void {
  const stat = store.fileStat(file);
  const changed = store.state.externalChange.some((item) => item.file === file);
  const rows = stat
    ? [
        ['路径', stat.path],
        ['大小', fmtBytes(stat.bytes)],
        ['行数', fmtNum(stat.lines)],
        ['段数', fmtNum(stat.sections)],
        ['sha256', stat.sha256],
        ['修改时间', fmtDateTime(stat.mtime)],
        ['文件状态', stat.exists ? '存在' : '缺失'],
      ]
    : [['状态', '尚未获取文件信息']];
  const body = el('div', { class: 'info-list' });
  for (const [label, value] of rows) {
    body.appendChild(
      el(
        'div',
        { class: 'info-row' },
        el('span', { class: 'info-label' }, label),
        el('span', { class: `info-value ${label === 'sha256' || label === '路径' ? 'mono' : ''}`, title: String(value) }, String(value))
      )
    );
  }
  if (changed) {
    body.appendChild(el('p', { class: 'warn-text' }, '⚠ 该文件的 sha256 与页面加载时不同（可能被外部修改）。'));
  }
  openModal({
    title: file === 'rulesmo' ? 'rulesmo.ini 文件状态' : 'artmo.ini 文件状态',
    subtitle: '保存时会重新校验 sha256；不一致会拒绝保存，防止覆盖外部改动。',
    body,
    size: 'md',
    actions: [
      { label: '备份与导入', kind: 'ghost', icon: 'database', onClick: () => store.go('backup') },
      { label: '重新加载', kind: 'primary', icon: 'refresh', onClick: () => void reloadAll('手动重新加载') },
      { label: '关闭', kind: 'ghost' },
    ],
  });
}

/* ============================ 保存流程 ============================ */

async function saveAll(): Promise<void> {
  if (store.state.saving) return;
  const changes = store.allChanges();
  if (changes.length === 0) {
    toast('没有待保存的修改。字段编辑会先进入待保存区，再点「保存全部修改」一次提交。', 'info', 3600);
    return;
  }
  store.setStatus('busy', '正在生成变更预览…');
  let preview: PreviewResult;
  try {
    preview = await api.preview(changes);
  } catch (error) {
    store.setStatus('error', `预览失败：${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  store.clearStatus();

  const body = renderPreviewBody(preview, changes);
  openModal({
    title: '保存全部修改',
    subtitle: `共 ${changes.length} 项字段变更，保存前自动备份两个 ini 并追加变更日志。`,
    size: 'lg',
    body,
    actions: [
      { label: '取消', kind: 'ghost' },
      {
        label: '保存并备份',
        kind: 'primary',
        icon: 'save',
        onClick: async (modal) => {
          await performSave(changes, modal);
          return false;
        },
      },
    ],
  });
}

function renderPreviewBody(preview: PreviewResult, changes: SaveChange[]): HTMLElement {
  const wrap = el('div', { class: 'preview-body' });
  const files = preview?.files || [];
  if (files.length === 0) {
    wrap.appendChild(el('p', { class: 'dim' }, '预览结果为空（可能有变更已被服务端合并）。'));
    return wrap;
  }
  for (const file of files) {
    const total = (file.sections || []).reduce((sum, section) => sum + (section.changes?.length || 0), 0);
    wrap.appendChild(
      el(
        'div',
        { class: 'preview-file-head' },
        fileBadge(file.file),
        el('span', { class: 'preview-file-name mono' }, file.file === 'rulesmo' ? 'rulesmo.ini' : 'artmo.ini'),
        el('span', { class: 'pill' }, `${total} 项`)
      )
    );
    for (const section of file.sections || []) {
      const sectionBox = el('div', { class: 'preview-section' });
      sectionBox.appendChild(
        el(
          'div',
          { class: 'preview-section-head' },
          el('span', { class: 'mono preview-section-name' }, `[${section.name}]`),
          section.added ? el('span', { class: 'badge badge-add' }, '新增段') : null,
          section.removed ? el('span', { class: 'badge badge-del' }, '删除段') : null,
          el('span', { class: 'pill' }, `${section.changes?.length || 0} 项`)
        )
      );
      const table = el('table', { class: 'preview-table' });
      table.appendChild(
        el(
          'thead',
          {},
          el('tr', {}, el('th', {}, '操作'), el('th', {}, '字段'), el('th', {}, '原值'), el('th', {}, '新值'), el('th', { class: 'align-right' }, '行号'))
        )
      );
      const tbody = el('tbody');
      for (const change of section.changes || []) {
        const actionLabel = change.action === 'add' ? '新增' : change.action === 'modify' ? '修改' : '删除';
        tbody.appendChild(
          el(
            'tr',
            {},
            el('td', {}, el('span', { class: `badge badge-${change.action}` }, actionLabel)),
            el('td', { class: 'mono' }, change.key),
            el('td', { class: 'mono dim cell-old' }, change.oldValue === null || change.oldValue === undefined ? '（无）' : change.oldValue),
            el('td', { class: 'mono cell-new' }, change.newValue === null || change.newValue === undefined ? '（删除）' : change.newValue),
            el('td', { class: 'align-right mono dim' }, change.line > 0 ? String(change.line) : '—')
          )
        );
      }
      table.appendChild(tbody);
      sectionBox.appendChild(table);
      wrap.appendChild(sectionBox);
    }
  }
  if (preview.warnings?.length) {
    wrap.appendChild(
      el(
        'div',
        { class: 'preview-warnings' },
        el('strong', {}, `警告（${preview.warnings.length}）`),
        el('ul', {}, ...preview.warnings.map((warning) => el('li', {}, warning)))
      )
    );
  }
  wrap.appendChild(el('p', { class: 'field-hint' }, `本次提交共 ${changes.length} 项变更；保存后会自动备份到「工具备份」目录并追加变更日志。`));
  return wrap;
}

async function performSave(changes: SaveChange[], modal: ReturnType<typeof openModal>): Promise<void> {
  store.state.saving = true;
  modal.setBusy(true);
  store.setStatus('busy', '正在保存（自动备份 + 写入 + 变更日志）…');
  try {
    const result = await api.save(changes, store.expectedSha());
    modal.close();
    await store.applySaveSuccess(result.files, result.backups);
    toast(`已保存 ${changes.length} 项修改${result.backups?.length ? `，备份 ${result.backups.length} 份` : ''}`, 'ok', 5000);
    if (result.warnings?.length) {
      openWarningsDialog('保存完成，但有警告', result.warnings);
    }
  } catch (error) {
    store.state.saving = false;
    modal.setBusy(false);
    if (error instanceof ApiError && error.isStale) {
      modal.close();
      showStaleConflict();
      return;
    }
    store.setStatus('error', `保存失败：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    store.state.saving = false;
  }
}

function openWarningsDialog(title: string, warnings: string[]): void {
  openModal({
    title,
    size: 'md',
    body: el('ul', { class: 'warning-list' }, ...warnings.map((warning) => el('li', {}, warning))),
    actions: [{ label: '知道了', kind: 'primary' }],
  });
}

function showStaleConflict(): void {
  store.state.staleConflict = true;
  updateChrome();
  const body = el(
    'div',
    { class: 'stale-body' },
    el(
      'p',
      {},
      '保存前校验发现 ini 文件的 sha256 与页面加载时不一致，说明文件已被其它程序（游戏、脚本、其它编辑器）改动。为避免覆盖外部修改，本次保存已取消。'
    ),
    el('p', { class: 'warn-text' }, '点「重新加载」会重新读取磁盘上的最新 ini，并丢弃当前所有未保存的字段修改。'),
    el('p', { class: 'dim' }, '提示：如果刚才是你自己用「导入 INI / 回滚」功能改了文件，重新加载即可继续编辑。')
  );
  openModal({
    title: '文件已被外部修改',
    subtitle: '错误码：STALE_FILE',
    size: 'md',
    closable: false,
    body,
    actions: [
      { label: '稍后处理', kind: 'ghost', onClick: () => { store.state.staleConflict = false; updateChrome(); } },
      {
        label: '重新加载',
        kind: 'primary',
        icon: 'refresh',
        onClick: () => {
          store.state.staleConflict = false;
          updateChrome();
          void reloadAll('保存冲突，重新加载最新文件');
        },
      },
    ],
  });
}

/* ============================ 重新加载 ============================ */

async function reloadAll(reason: string): Promise<void> {
  const dirty = store.dirtyTabs();
  if (dirty.length > 0) {
    const ok = await confirmDialog({
      title: '重新加载会丢弃未保存的修改',
      message: `当前有 ${dirty.length} 个标签存在未保存的字段修改（共 ${store.totalPending()} 项）。重新加载会从磁盘读取最新内容并丢弃这些修改，是否继续？`,
      confirmText: '重新加载',
      danger: true,
    });
    if (!ok) return;
  }
  store.setStatus('busy', '正在从磁盘重新加载 ini…');
  try {
    await api.reload();
    for (const tab of store.state.tabs) tab.pending.clear();
    store.state.staleConflict = false;
    store.state.externalChange = [];
    await store.refreshMeta({ silent: true });
    await Promise.all(store.state.tabs.map((tab) => store.loadTab(tab, true)));
    store.setStatus('ok', `已重新加载：${reason}`);
    toast('已重新加载最新 ini 文件', 'ok');
  } catch (error) {
    store.setStatus('error', `重新加载失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

function openCloneDialog(): void {
  const active = store.activeTab();
  if (active) {
    store.go('clone', active.file, active.name);
    return;
  }
  const item = store.state.search.items[store.state.search.activeIndex] || store.state.search.items[0];
  if (item) {
    store.go('clone', item.meta.file, item.meta.name);
    return;
  }
  store.go('clone');
  toast('请先在克隆页选择基础单位。', 'info');
}

/* ============================ 标签关闭 ============================ */

async function closeActiveTab(): Promise<void> {
  const tab = store.activeTab();
  if (!tab) {
    toast('当前没有打开的标签。', 'info', 2200);
    return;
  }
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

/* ============================ 主题 ============================ */

function toggleTheme(): void {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  store.setTheme(next);
  toast(next === 'light' ? '已切换为浅色主题' : '已切换为深色主题', 'info', 1600);
}

/* ============================ 全局事件 ============================ */

function bindGlobalEvents(): void {
  window.addEventListener('hashchange', () => {
    store.parseRoute();
    renderRoute();
  });

  window.addEventListener('keydown', onGlobalKeydown, true);

  window.addEventListener('focus', () => {
    void store.checkExternalChanges();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void store.checkExternalChanges();
    else store.flushUi();
  });

  window.addEventListener('beforeunload', (event) => {
    store.flushUiOnUnload();
    if (store.hasPending()) {
      event.preventDefault();
      event.returnValue = '有未保存的字段修改，确定离开吗？';
      return event.returnValue;
    }
    return undefined;
  });

  // 首次外部修改检查（延迟，避免与启动请求争抢）
  window.setTimeout(() => void store.checkExternalChanges(), 4000);
}

function onGlobalKeydown(event: KeyboardEvent): void {
  const target = event.target as HTMLElement | null;
  const typing =
    !!target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable);
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();

  if (mod && key === 's') {
    event.preventDefault();
    void saveAll();
    return;
  }
  if (mod && key === 'n') {
    event.preventDefault();
    openCloneDialog();
    return;
  }
  if (mod && key === 'w') {
    if (store.state.route === 'editor' || store.state.route === 'clone') {
      event.preventDefault();
      void closeActiveTab();
    }
    return;
  }
  if (mod && event.key === 'Tab') {
    event.preventDefault();
    if (store.state.route !== 'editor') store.go('editor');
    window.setTimeout(() => store.cycleTab(event.shiftKey ? -1 : 1), 30);
    return;
  }
  if (mod && key === 'k') {
    event.preventDefault();
    focusSearch();
    return;
  }
  if (event.altKey && /^[1-8]$/.test(event.key)) {
    event.preventDefault();
    const item = NAV_ITEMS[Number(event.key) - 1];
    if (item) store.go(item.route);
    return;
  }
  if (event.key === 'F1' || (event.key === '?' && !typing)) {
    event.preventDefault();
    openShortcutsDialog();
    return;
  }
  if (event.key === '/' && !typing) {
    event.preventDefault();
    focusSearch();
  }
}

function focusSearch(): void {
  if (store.state.route !== 'editor') {
    store.go('editor');
    window.setTimeout(() => document.dispatchEvent(new CustomEvent('mo:focus-search')), 120);
    return;
  }
  document.dispatchEvent(new CustomEvent('mo:focus-search'));
}

/* ============================ 对外工具（供视图复用） ============================ */

/** 视图可以直接调用：请求保存全部（等价 Ctrl+S） */
export function requestSaveAll(): void {
  void saveAll();
}

/** 视图可以调用：请求重新加载 */
export function requestReload(reason: string): void {
  void reloadAll(reason);
}

/* ============================ 引导 ============================ */

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => void start(), { once: true });
} else {
  void start();
}

// 防止未捕获的 Promise 错误造成静默失败
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason;
  if (reason instanceof ApiError && reason.code === 'NETWORK_ERROR') return;
  console.error('[main] 未处理的 Promise 异常', reason);
});

export {};
