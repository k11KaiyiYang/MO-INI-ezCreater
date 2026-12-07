/**
 * 「自建内容」视图（v1.10）：
 * - 自建段：按大类分组树（建筑 / 载具 / 步兵 / 飞行器 / 其他关联段），支持手工挂载；
 *   克隆时后端会自动记录武器/弹头/抛射体等挂载关系（created_links），本页直接展示。
 * - 自建图标：图标工坊保存后登记到「自建内容」的图标记录，可勾选批量删除（后端先回滚旧图标再删）。
 * - 批量删除：多选段/图标 → 确认弹窗（默认级联删除挂载子段）→ POST /api/created/delete
 *   （带 expectedSha；写盘前自动备份；同时移除注册行/挂载关系）。
 *
 * 契约：GET /api/created、GET/PUT /api/created/links、POST /api/created/delete（docs/API.md）。
 */
import type {
  CreatedDeleteRequest,
  CreatedDeleteResult,
  CreatedIcon,
  CreatedLink,
  SectionMeta,
  SectionType,
} from '../types.js';
import { ApiError, api } from '../api.js';
import { store } from '../store.js';
import {
  badge,
  button,
  checkbox,
  contextMenu,
  emptyState,
  errorBlock,
  fileBadge,
  iconButton,
  loadingBlock,
  openModal,
  pageHeader,
  searchInput,
  starGlyph,
  toast,
  toastError,
  typeBadge,
} from '../components.js';
import type { ViewContext } from '../view.js';
import { clear, copyText, el, fmtDateTime, fmtNum, icon } from '../dom.js';

/** 四个可建造大类（默认展开） */
const MAIN_TYPES: SectionType[] = ['building', 'vehicle', 'infantry', 'aircraft'];
const MAIN_LABEL: Record<string, string> = {
  building: '建筑',
  vehicle: '载具',
  infantry: '步兵',
  aircraft: '飞行器',
};
const OTHER_LABEL = '其他关联段（武器 / 弹头 / 抛射体 / 动画 / 模型等）';

const KIND_LABEL: Record<CreatedIcon['kind'], string> = {
  CameoPCX: '主图标',
  AltCameoPCX: '备用图标',
  SidebarPCX: '侧边栏',
};

const MODE_LABEL: Record<CreatedIcon['mode'], string> = {
  artmo: 'ART 段',
  sidebar: '侧边栏',
};

function keyOf(item: { file: string; name: string }): string {
  return `${item.file}:${item.name.toLowerCase()}`;
}

function sectionKey(file: string, name: string): string {
  return `${file}:${String(name).toLowerCase()}`;
}

class CreatedView {
  private host: HTMLElement;
  private items: SectionMeta[] = [];
  private icons: CreatedIcon[] = [];
  private links: CreatedLink[] = [];
  private query = '';
  private cascade = true;
  private loading = false;
  private busy = false;
  private treeHost: HTMLElement | null = null;
  private iconsHost: HTMLElement | null = null;
  private summaryHost: HTMLElement | null = null;
  private selectionHost: HTMLElement | null = null;
  private deleteButton: HTMLButtonElement | null = null;
  private clearButton: HTMLButtonElement | null = null;
  private searchHost: HTMLElement | null = null;
  private expandedGroups = new Set<string>(['building', 'vehicle', 'infantry', 'aircraft']);
  private expandedItems = new Set<string>();
  private selectedSections = new Set<string>();
  private selectedIcons = new Set<number>();

  constructor(ctx: ViewContext) {
    this.host = ctx.host;
  }

  mount(): void {
    clear(this.host);
    const view = el('div', { class: 'view created-view' });
    view.appendChild(
      pageHeader(
        '自建内容',
        '本程序创建/克隆的自建段与自建图标：自建段按大类分组、可手工挂载；克隆子段会自动记录挂载关系。支持多选批量删除（自动备份并移除注册行）。',
        [
          button('刷新', { kind: 'ghost', icon: 'refresh', onClick: () => void this.load() }),
          button('克隆新建单位', { kind: 'primary', icon: 'copy', onClick: () => store.requestClone() }),
        ]
      )
    );

    const toolbar = el('div', { class: 'toolbar created-toolbar' });
    this.searchHost = searchInput('筛选：注册名 / 中文名 / 英文名 / PCX / 目标段', '', (value) => {
      this.query = value;
      this.renderTree();
      this.renderIcons();
    });
    this.selectionHost = el('div', { class: 'created-selection dim', dataset: { role: 'created-selection' } });
    this.deleteButton = button('删除所选', {
      kind: 'danger',
      icon: 'trash',
      disabled: true,
      onClick: () => this.openDeleteDialog(),
    });
    this.clearButton = button('清空选择', {
      kind: 'ghost',
      sm: true,
      disabled: true,
      onClick: () => this.clearSelection(),
    });
    toolbar.appendChild(this.searchHost);
    toolbar.appendChild(this.selectionHost);
    toolbar.appendChild(el('div', { class: 'spacer' }));
    const selectAllLabel = el('label', { class: 'created-select-all checkbox' });
    const selectAllInput = el('input', { type: 'checkbox', class: 'checkbox-input' }) as HTMLInputElement;
    selectAllInput.addEventListener('change', () => {
      if (selectAllInput.checked) this.selectAll();
      else this.clearSelection();
    });
    selectAllLabel.appendChild(selectAllInput);
    selectAllLabel.appendChild(el('span', { class: 'checkbox-label' }, '全选'));
    toolbar.appendChild(selectAllLabel);
    toolbar.appendChild(this.clearButton);
    toolbar.appendChild(this.deleteButton);
    view.appendChild(toolbar);

    this.summaryHost = el('div', { class: 'created-summary' });
    this.treeHost = el('div', { class: 'created-tree panel' });
    this.iconsHost = el('div', { class: 'created-icons-panel panel' });
    view.appendChild(this.summaryHost);
    view.appendChild(this.treeHost);
    view.appendChild(this.iconsHost);
    this.host.appendChild(view);
    void this.load();
  }

  /* ============================ 数据 ============================ */

  private async load(): Promise<void> {
    if (!this.treeHost) return;
    this.loading = true;
    clear(this.treeHost);
    this.treeHost.appendChild(loadingBlock('正在读取自建内容…'));
    if (this.iconsHost) {
      clear(this.iconsHost);
      this.iconsHost.appendChild(loadingBlock('正在读取自建图标…'));
    }
    try {
      const [created, links] = await Promise.all([api.created({ silent: true }), api.createdLinks({ silent: true })]);
      this.items = Array.isArray(created.items) ? created.items : [];
      this.icons = Array.isArray(created.icons) ? created.icons : [];
      this.links = Array.isArray(links.items) ? links.items : [];
      this.pruneSelection();
      this.renderSummary();
      this.renderTree();
      this.renderIcons();
      this.updateSelectionUI();
    } catch (error) {
      clear(this.treeHost);
      this.treeHost.appendChild(
        errorBlock(`读取失败：${error instanceof Error ? error.message : String(error)}`, () => void this.load())
      );
      if (this.iconsHost) {
        clear(this.iconsHost);
        this.iconsHost.appendChild(errorBlock('自建图标读取失败', () => void this.load()));
      }
    } finally {
      this.loading = false;
    }
  }

  private pruneSelection(): void {
    const itemKeys = new Set(this.items.map((item) => keyOf(item)));
    for (const key of Array.from(this.selectedSections)) {
      if (!itemKeys.has(key)) this.selectedSections.delete(key);
    }
    const iconIds = new Set(this.icons.map((item) => item.id));
    for (const id of Array.from(this.selectedIcons)) {
      if (!iconIds.has(id)) this.selectedIcons.delete(id);
    }
  }

  /* ============================ 选择 ============================ */

  private selectionCount(): number {
    return this.selectedSections.size + this.selectedIcons.size;
  }

  private filteredSections(): SectionMeta[] {
    const query = this.query.toLowerCase().trim();
    if (!query) return this.items;
    return this.items.filter((item) =>
      [item.name, item.cn, item.en, item.label, item.created?.cloneFrom || '', item.created?.createdAt || '']
        .join(' ')
        .toLowerCase()
        .includes(query)
    );
  }

  private filteredIcons(): CreatedIcon[] {
    const query = this.query.toLowerCase().trim();
    if (!query) return this.icons;
    return this.icons.filter((item) =>
      [item.pcx, item.altPcx, item.targetSection, item.artSection, item.cn, item.en, item.csfLabel, item.kind, item.mode]
        .join(' ')
        .toLowerCase()
        .includes(query)
    );
  }

  private toggleSection(item: SectionMeta, checked: boolean): void {
    const key = keyOf(item);
    if (checked) this.selectedSections.add(key);
    else this.selectedSections.delete(key);
    this.renderTree();
    this.updateSelectionUI();
  }

  private toggleIcon(item: CreatedIcon, checked: boolean): void {
    if (checked) this.selectedIcons.add(item.id);
    else this.selectedIcons.delete(item.id);
    this.renderIcons();
    this.updateSelectionUI();
  }

  private selectAll(): void {
    for (const item of this.filteredSections()) this.selectedSections.add(keyOf(item));
    for (const item of this.filteredIcons()) this.selectedIcons.add(item.id);
    this.renderTree();
    this.renderIcons();
    this.updateSelectionUI();
  }

  private clearSelection(): void {
    this.selectedSections.clear();
    this.selectedIcons.clear();
    this.renderTree();
    this.renderIcons();
    this.updateSelectionUI();
  }

  private updateSelectionUI(): void {
    const count = this.selectionCount();
    if (this.selectionHost) {
      this.selectionHost.textContent =
        count > 0
          ? `已选 ${fmtNum(count)} 项（自建段 ${fmtNum(this.selectedSections.size)} · 图标 ${fmtNum(this.selectedIcons.size)}）`
          : `未选择任何内容（共 ${fmtNum(this.items.length)} 个自建段 · ${fmtNum(this.icons.length)} 个自建图标）`;
      this.selectionHost.classList.toggle('has-selection', count > 0);
    }
    if (this.deleteButton) this.deleteButton.disabled = count === 0 || this.busy;
    if (this.clearButton) this.clearButton.disabled = count === 0;
    const selectAll = this.host.querySelector<HTMLInputElement>('.created-select-all input[type="checkbox"]');
    if (selectAll) {
      const visibleTotal = this.filteredSections().length + this.filteredIcons().length;
      selectAll.checked = visibleTotal > 0 && count >= visibleTotal;
      selectAll.indeterminate = count > 0 && count < visibleTotal;
    }
  }

  /* ============================ 统计 ============================ */

  private renderSummary(): void {
    if (!this.summaryHost) return;
    clear(this.summaryHost);
    const byType = new Map<string, number>();
    const byFile = new Map<string, number>();
    for (const item of this.items) {
      byType.set(item.type, (byType.get(item.type) || 0) + 1);
      byFile.set(item.file, (byFile.get(item.file) || 0) + 1);
    }
    const card = (label: string, value: string, sub?: string): HTMLElement =>
      el(
        'div',
        { class: 'stat-card' },
        el('div', { class: 'stat-main' }, el('div', { class: 'stat-value' }, value), el('div', { class: 'stat-label' }, label), sub ? el('div', { class: 'stat-sub' }, sub) : null)
      );
    this.summaryHost.appendChild(
      card('自建段总数', fmtNum(this.items.length), `rulesmo ${byFile.get('rulesmo') || 0} · artmo ${byFile.get('artmo') || 0}`)
    );
    const mainCount = this.items.filter((item) => MAIN_TYPES.includes(item.type)).length;
    this.summaryHost.appendChild(
      card('可建造大类', fmtNum(mainCount), MAIN_TYPES.map((type) => `${MAIN_LABEL[type]} ${byType.get(type) || 0}`).join(' · '))
    );
    const mounted = this.links.length;
    this.summaryHost.appendChild(card('已挂载子段', fmtNum(mounted), mounted > 0 ? '克隆时自动记录 / 可手工调整' : '尚未挂载'));
    this.summaryHost.appendChild(
      card('自建图标', fmtNum(this.icons.length), this.icons.length > 0 ? '删除时自动回滚旧图标/CSF/文件' : '在图标工坊保存后自动登记')
    );
  }

  /* ============================ 挂载关系辅助 ============================ */

  private linksByChild(): Map<string, CreatedLink> {
    const map = new Map<string, CreatedLink>();
    for (const link of this.links) {
      map.set(sectionKey(link.childFile, link.childName), link);
    }
    return map;
  }

  private itemByKey(): Map<string, SectionMeta> {
    return new Map(this.items.map((item) => [keyOf(item), item]));
  }

  private childrenMap(): Map<string, SectionMeta[]> {
    const map = new Map<string, SectionMeta[]>();
    const itemMap = this.itemByKey();
    for (const link of this.links) {
      const child = itemMap.get(sectionKey(link.childFile, link.childName));
      const parent = itemMap.get(sectionKey(link.parentFile, link.parentName));
      if (!child || !parent) continue; // 段已不存在时按未挂载处理
      const parentKey = keyOf(parent);
      const list = map.get(parentKey) || [];
      if (!list.some((item) => keyOf(item) === keyOf(child))) list.push(child);
      map.set(parentKey, list);
    }
    return map;
  }

  /** 选中自建段在挂载关系中的全部后代（本地推断，供删除确认提示） */
  private cascadeChildren(childMap: Map<string, SectionMeta[]>): SectionMeta[] {
    const result: SectionMeta[] = [];
    const seen = new Set<string>();
    const queue: SectionMeta[] = [];
    for (const key of Array.from(this.selectedSections)) {
      const item = this.itemByKey().get(key);
      if (item) queue.push(item);
    }
    while (queue.length > 0) {
      const node = queue.pop()!;
      for (const child of childMap.get(keyOf(node)) || []) {
        const key = keyOf(child);
        if (seen.has(key) || this.selectedSections.has(key)) continue;
        seen.add(key);
        result.push(child);
        queue.push(child);
      }
    }
    return result;
  }

  private isDescendantOf(candidate: SectionMeta, ancestor: SectionMeta, childMap: Map<string, SectionMeta[]>): boolean {
    const stack = [...(childMap.get(keyOf(ancestor)) || [])];
    const seen = new Set<string>();
    while (stack.length > 0) {
      const node = stack.pop()!;
      const key = keyOf(node);
      if (seen.has(key)) continue;
      seen.add(key);
      if (key === keyOf(candidate)) return true;
      stack.push(...(childMap.get(key) || []));
    }
    return false;
  }

  private mountCandidates(child: SectionMeta, childMap: Map<string, SectionMeta[]>): SectionMeta[] {
    return this.items
      .filter((item) => !(item.file === child.file && item.name.toLowerCase() === child.name.toLowerCase()))
      .filter((item) => !this.isDescendantOf(item, child, childMap))
      .sort((a, b) => {
        const mainA = MAIN_TYPES.indexOf(a.type);
        const mainB = MAIN_TYPES.indexOf(b.type);
        const scoreA = mainA < 0 ? 99 : mainA;
        const scoreB = mainB < 0 ? 99 : mainB;
        return scoreA - scoreB || a.name.localeCompare(b.name);
      });
  }

  /* ============================ 自建段树 ============================ */

  private renderTree(): void {
    if (!this.treeHost) return;
    try {
      this.renderTreeInner();
    } catch (error) {
      clear(this.treeHost);
      this.treeHost.appendChild(
        errorBlock(`渲染失败：${error instanceof Error ? error.message : String(error)}`, () => this.renderTree())
      );
    }
  }

  private renderTreeInner(): void {
    if (!this.treeHost) return;
    clear(this.treeHost);
    if (this.items.length === 0) {
      this.treeHost.appendChild(
        el(
          'div',
          { class: 'panel-body' },
          emptyState({
            icon: 'folder',
            title: '还没有自建段',
            desc: this.icons.length > 0
              ? '已有自建图标（见下方「自建图标」）。自建段可通过克隆新建单位，或在编辑器中新增段产生。'
              : '用「克隆新建单位」复制一个现有单位，或在编辑器中新增段。新段会带 ; [INI快速编辑器] 标记注释，并自动出现在这里。',
            actions: [button('克隆新建单位', { kind: 'primary', icon: 'copy', onClick: () => store.requestClone() })],
          })
        )
      );
      return;
    }

    const panelHead = el(
      'header',
      { class: 'panel-header' },
      el('h2', { class: 'panel-title' }, '自建段'),
      el('span', { class: 'dim created-panel-hint' }, '克隆子段（武器/弹头/抛射体等）会自动挂载到母段；可手工挂载/解除'),
      el('div', { class: 'panel-actions' }, el('span', { class: 'pill' }, `${fmtNum(this.items.length)} 段`))
    );
    this.treeHost.appendChild(panelHead);

    const childMap = this.childrenMap();
    const links = this.linksByChild();
    const body = el('div', { class: 'panel-body created-tree-body' });

    if (this.query.trim()) {
      const results = this.filteredSections();
      body.appendChild(el('div', { class: 'created-search-head dim' }, `搜索结果：${fmtNum(results.length)} 条`));
      if (results.length === 0) body.appendChild(el('p', { class: 'dim' }, '没有匹配的自建段（可清空搜索查看全部）。'));
      for (const item of results) body.appendChild(this.renderItem(item, 0, childMap, links));
      this.treeHost.appendChild(body);
      this.treeHost.appendChild(
        el('div', { class: 'created-table-foot dim' }, `搜索结果 ${fmtNum(results.length)} / 共 ${fmtNum(this.items.length)} 个自建段`)
      );
      return;
    }

    const mainItems = this.items.filter((item) => MAIN_TYPES.includes(item.type));
    const otherItems = this.items.filter((item) => !MAIN_TYPES.includes(item.type));
    // 已挂载的子段不出现在顶层分组里（段不存在的老链接会自动回落）
    const mountedKeys = new Set(Array.from(links.values()).map((link) => sectionKey(link.childFile, link.childName)));
    const topMain = mainItems.filter((item) => !mountedKeys.has(keyOf(item)));
    const topOther = otherItems.filter((item) => !mountedKeys.has(keyOf(item)));

    for (const type of MAIN_TYPES) {
      const groupItems = topMain.filter((item) => item.type === type);
      if (groupItems.length === 0) continue;
      body.appendChild(this.renderGroup(type, MAIN_LABEL[type], groupItems, childMap, links));
    }
    if (topOther.length > 0) {
      body.appendChild(this.renderGroup('other', OTHER_LABEL, topOther, childMap, links, true));
    }

    this.treeHost.appendChild(body);
    this.treeHost.appendChild(
      el(
        'div',
        { class: 'created-table-foot dim' },
        `共 ${fmtNum(this.items.length)} 个自建段 · 已挂载 ${fmtNum(this.links.length)} 个 · 双击打开，右键更多操作；勾选后可批量删除`
      )
    );
  }

  private allSelected(items: SectionMeta[]): { checked: boolean; indeterminate: boolean } {
    if (items.length === 0) return { checked: false, indeterminate: false };
    const selected = items.filter((item) => this.selectedSections.has(keyOf(item))).length;
    return { checked: selected === items.length, indeterminate: selected > 0 && selected < items.length };
  }

  private renderGroup(
    groupId: string,
    label: string,
    items: SectionMeta[],
    childMap: Map<string, SectionMeta[]>,
    links: Map<string, CreatedLink>,
    defaultCollapsed = false
  ): HTMLElement {
    const expanded = this.expandedGroups.has(groupId);
    const group = el('section', { class: `created-group group-${groupId}` });
    const head = el('div', { class: 'created-group-head-row' });
    const state = this.allSelected(items);
    const selectBox = el('input', { type: 'checkbox', class: 'checkbox-input created-group-check' }) as HTMLInputElement;
    selectBox.checked = state.checked;
    selectBox.indeterminate = state.indeterminate;
    selectBox.title = state.checked ? '取消选择本组' : '选择本组全部';
    selectBox.addEventListener('change', () => {
      for (const item of items) {
        if (selectBox.checked) this.selectedSections.add(keyOf(item));
        else this.selectedSections.delete(keyOf(item));
      }
      this.renderTree();
      this.updateSelectionUI();
    });
    head.appendChild(selectBox);
    const toggle = el('button', {
      class: 'created-group-head',
      type: 'button',
      title: expanded ? '收起分组' : '展开分组',
      on: {
        click: () => {
          if (this.expandedGroups.has(groupId)) this.expandedGroups.delete(groupId);
          else this.expandedGroups.add(groupId);
          this.renderTree();
        },
      },
    });
    toggle.appendChild(icon(expanded ? 'chevron-down' : 'chevron-right', 15));
    if (groupId === 'other') toggle.appendChild(el('span', { class: 'created-group-title' }, label));
    else toggle.appendChild(typeBadge(groupId as SectionType, true));
    toggle.appendChild(el('span', { class: 'badge' }, String(items.length)));
    head.appendChild(toggle);
    if (defaultCollapsed && !expanded) head.appendChild(el('span', { class: 'dim created-group-hint' }, '默认收起'));
    group.appendChild(head);
    if (expanded) {
      const list = el('div', { class: 'created-list' });
      for (const item of items) list.appendChild(this.renderItem(item, 0, childMap, links));
      group.appendChild(list);
    }
    return group;
  }

  private renderItem(
    item: SectionMeta,
    depth: number,
    childMap: Map<string, SectionMeta[]>,
    links: Map<string, CreatedLink>
  ): HTMLElement {
    const key = keyOf(item);
    const children = childMap.get(key) || [];
    const expanded = this.expandedItems.has(key);
    const parentLink = links.get(key);
    const selected = this.selectedSections.has(key);
    const row = el('div', { class: `created-item ${parentLink ? 'is-child' : 'is-top'} ${selected ? 'is-selected' : ''}`.trim() });
    const main = el('div', { class: 'created-item-main', style: `padding-left:${depth * 22}px` });

    const check = el('input', { type: 'checkbox', class: 'checkbox-input created-item-check' }) as HTMLInputElement;
    check.checked = selected;
    check.title = selected ? '取消选择' : '选择此段（可批量删除）';
    check.addEventListener('click', (event) => event.stopPropagation());
    check.addEventListener('change', () => this.toggleSection(item, check.checked));
    main.appendChild(check);

    if (children.length > 0) {
      main.appendChild(
        iconButton(expanded ? 'chevron-down' : 'chevron-right', expanded ? '收起子段' : `展开 ${children.length} 个子段`, (event) => {
          event.stopPropagation();
          if (expanded) this.expandedItems.delete(key);
          else this.expandedItems.add(key);
          this.renderTree();
        }, { sm: true, className: 'created-expand' })
      );
    } else {
      main.appendChild(el('span', { class: 'created-expand-spacer' }));
    }

    main.appendChild(typeBadge(item.type));
    main.appendChild(el('span', { class: 'created-name mono strong' }, item.name));
    main.appendChild(item.cn ? el('span', { class: 'created-cn' }, item.cn) : el('span', { class: 'created-cn dim' }, '—'));
    if (item.en) main.appendChild(el('span', { class: 'created-en dim', title: item.en }, item.en));
    main.appendChild(fileBadge(item.file));
    if (item.created?.cloneFrom) main.appendChild(el('span', { class: 'created-meta dim mono', title: '克隆自' }, `克隆自 ${item.created.cloneFrom}`));
    if (parentLink) {
      main.appendChild(
        el('span', { class: 'badge badge-mounted', title: `已挂载到 ${parentLink.parentName}（克隆时自动记录或手工挂载）` }, `挂载于 ${parentLink.parentName}`)
      );
    }
    if (children.length > 0) main.appendChild(el('span', { class: 'badge badge-children' }, `子段 ${children.length}`));
    main.appendChild(el('div', { class: 'spacer' }));

    const actions = el('div', { class: 'row-actions' });
    actions.appendChild(
      button('打开', { kind: 'ghost', sm: true, icon: 'external', onClick: (event) => {
        event.stopPropagation();
        store.openSection(item.file, item.name);
      } })
    );
    actions.appendChild(
      el(
        'button',
        {
          class: `icon-btn icon-btn-sm ${store.isStarred(item.file, item.name) ? 'star-on' : ''}`,
          type: 'button',
          title: store.isStarred(item.file, item.name) ? '取消星标' : '星标',
          on: {
            click: (event) => {
              event.stopPropagation();
              void store.toggleStar(item.file, item.name).then(() => this.renderTree());
            },
          },
        },
        starGlyph(store.isStarred(item.file, item.name), 15)
      )
    );
    actions.appendChild(
      button('挂载…', {
        kind: 'ghost',
        sm: true,
        icon: 'link',
        title: '把此段挂到另一个自建段之下（仅影响本页分组）',
        onClick: (event) => {
          event.stopPropagation();
          this.openMountDialog(item, childMap);
        },
      })
    );
    if (parentLink) {
      actions.appendChild(
        button('解除', {
          kind: 'ghost',
          sm: true,
          icon: 'close',
          title: `解除与 ${parentLink.parentName} 的挂载关系`,
          onClick: (event) => {
            event.stopPropagation();
            void this.unmount(item);
          },
        })
      );
    }
    actions.appendChild(
      iconButton('trash', '删除此自建段…', (event) => {
        event.stopPropagation();
        this.selectedSections = new Set([key]);
        this.selectedIcons.clear();
        this.updateSelectionUI();
        this.openDeleteDialog();
      }, { sm: true, className: 'danger-hover' })
    );
    main.appendChild(actions);
    row.appendChild(main);

    row.addEventListener('dblclick', () => store.openSection(item.file, item.name));
    row.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      contextMenu(
        [
          { label: '在编辑器中打开', icon: 'external', onClick: () => store.openSection(item.file, item.name) },
          { label: '以此为原型再克隆', icon: 'copy', onClick: () => store.openCloneFor(item.file, item.name) },
          { label: '挂载到其他自建段…', icon: 'link', onClick: () => this.openMountDialog(item, childMap) },
          ...(parentLink ? [{ label: '解除挂载', icon: 'close', onClick: () => void this.unmount(item) }] : []),
          { separator: true },
          { label: '选择此段', icon: 'check', onClick: () => this.toggleSection(item, true) },
          { label: '删除此自建段…', icon: 'trash', danger: true, onClick: () => {
            this.selectedSections = new Set([key]);
            this.selectedIcons.clear();
            this.updateSelectionUI();
            this.openDeleteDialog();
          } },
          { label: store.isStarred(item.file, item.name) ? '取消星标' : '星标此段', icon: 'star', onClick: () => void store.toggleStar(item.file, item.name).then(() => this.renderTree()) },
          { label: '复制注册名', icon: 'copy', onClick: () => void copyText(item.name).then((ok) => toast(ok ? '已复制注册名' : '复制失败', ok ? 'ok' : 'error', 1800)) },
        ],
        { x: event.clientX, y: event.clientY }
      );
    });

    if (children.length > 0 && expanded) {
      const childBox = el('div', { class: 'created-children' });
      for (const child of children) childBox.appendChild(this.renderItem(child, depth + 1, childMap, links));
      row.appendChild(childBox);
    }
    return row;
  }

  /* ============================ 自建图标列表 ============================ */

  private renderIcons(): void {
    if (!this.iconsHost) return;
    clear(this.iconsHost);
    const icons = this.filteredIcons();
    const allState = this.allSelectedIcons(icons);
    const selectAll = el('input', { type: 'checkbox', class: 'checkbox-input' }) as HTMLInputElement;
    selectAll.checked = allState.checked;
    selectAll.indeterminate = allState.indeterminate;
    selectAll.title = allState.checked ? '取消选择全部图标' : '选择全部图标';
    selectAll.addEventListener('change', () => {
      for (const item of icons) {
        if (selectAll.checked) this.selectedIcons.add(item.id);
        else this.selectedIcons.delete(item.id);
      }
      this.renderIcons();
      this.updateSelectionUI();
    });
    const header = el(
      'header',
      { class: 'panel-header' },
      el('label', { class: 'created-icons-selectall checkbox' }, selectAll, el('span', { class: 'checkbox-label' }, '全选图标')),
      el('h2', { class: 'panel-title' }, '自建图标'),
      el('span', { class: 'dim created-panel-hint' }, '图标工坊保存后自动登记；删除会先按快照回滚旧图标/CSF/文件，再删除记录'),
      el('div', { class: 'panel-actions' }, el('span', { class: 'pill' }, `${fmtNum(icons.length)} 个`))
    );
    this.iconsHost.appendChild(header);

    if (icons.length === 0) {
      this.iconsHost.appendChild(
        el(
          'div',
          { class: 'panel-body' },
          emptyState({
            icon: 'image',
            title: this.icons.length === 0 ? '还没有自建图标' : '没有匹配的自建图标',
            desc:
              this.icons.length === 0
                ? '在「图标工坊」导入图片并保存到单位后，这里会出现自建图标记录，可一键回滚删除。'
                : '试试清空搜索关键词。',
            actions: [button('去图标工坊', { kind: 'soft', icon: 'image', onClick: () => store.go('icons') })],
          })
        )
      );
      return;
    }

    const wraps = el('div', { class: 'created-icons-body' });
    const table = el('div', { class: 'created-icons-table', role: 'table' });
    table.appendChild(
      el(
        'div',
        { class: 'created-icons-head', role: 'row' },
        el('span', { class: 'ci-col-check' }),
        el('span', { class: 'ci-col-pcx' }, '图标 PCX'),
        el('span', { class: 'ci-col-target' }, '目标段'),
        el('span', { class: 'ci-col-kind' }, '类型'),
        el('span', { class: 'ci-col-names' }, '中 / 英文名'),
        el('span', { class: 'ci-col-art' }, 'ART 段'),
        el('span', { class: 'ci-col-time' }, '创建时间'),
        el('span', { class: 'ci-col-actions' }, '操作')
      )
    );
    for (const item of icons) {
      table.appendChild(this.renderIconRow(item));
    }
    wraps.appendChild(table);
    this.iconsHost.appendChild(wraps);
    this.iconsHost.appendChild(
      el(
        'div',
        { class: 'created-table-foot dim' },
        `共 ${fmtNum(this.icons.length)} 个自建图标${this.query.trim() ? `（筛选后 ${fmtNum(icons.length)}）` : ''} · 删除会先回滚再移除登记记录，写前自动备份`
      )
    );
  }

  private allSelectedIcons(items: CreatedIcon[]): { checked: boolean; indeterminate: boolean } {
    if (items.length === 0) return { checked: false, indeterminate: false };
    const selected = items.filter((item) => this.selectedIcons.has(item.id)).length;
    return { checked: selected === items.length, indeterminate: selected > 0 && selected < items.length };
  }

  private renderIconRow(item: CreatedIcon): HTMLElement {
    const selected = this.selectedIcons.has(item.id);
    const row = el('div', { class: `created-icon-row ${selected ? 'is-selected' : ''}`.trim(), role: 'row' });
    const check = el('input', { type: 'checkbox', class: 'checkbox-input' }) as HTMLInputElement;
    check.checked = selected;
    check.title = selected ? '取消选择' : '选择此图标（可批量删除）';
    check.addEventListener('change', () => this.toggleIcon(item, check.checked));
    row.appendChild(el('span', { class: 'ci-col-check' }, check));
    row.appendChild(el('span', { class: 'ci-col-pcx' }, el('span', { class: 'mono strong' }, item.pcx || '—'), item.altPcx ? el('span', { class: 'dim mono ci-alt' }, `+ ${item.altPcx}`) : null));
    row.appendChild(
      el(
        'span',
        { class: 'ci-col-target' },
        button(item.targetSection, {
          kind: 'ghost',
          sm: true,
          icon: 'external',
          className: 'ci-target-btn mono',
          onClick: () => store.openSection(item.targetFile, item.targetSection),
        }),
        fileBadge(item.targetFile)
      )
    );
    row.appendChild(
      el(
        'span',
        { class: 'ci-col-kind' },
        badge(KIND_LABEL[item.kind] || item.kind, item.kind === 'AltCameoPCX' ? 'badge-elite' : ''),
        el('span', { class: 'dim' }, MODE_LABEL[item.mode] || item.mode)
      )
    );
    row.appendChild(
      el(
        'span',
        { class: 'ci-col-names' },
        el('span', {}, item.cn || '—'),
        el('span', { class: 'dim' }, item.en || ''),
        item.csfLabel ? el('span', { class: 'dim mono ci-csf' }, item.csfLabel) : null
      )
    );
    row.appendChild(
      el(
        'span',
        { class: 'ci-col-art' },
        el('span', { class: 'mono' }, item.artSection || '—'),
        item.createdArtSection ? el('span', { class: 'badge badge-add' }, '新建') : el('span', { class: 'badge' }, '复用')
      )
    );
    row.appendChild(el('span', { class: 'ci-col-time dim mono', title: item.createdAt }, fmtDateTime(item.createdAt)));
    row.appendChild(
      el(
        'span',
        { class: 'ci-col-actions' },
        button('打开目标段', { kind: 'ghost', sm: true, icon: 'external', onClick: () => store.openSection(item.targetFile, item.targetSection) }),
        iconButton('trash', '删除此自建图标…', () => {
          this.selectedSections.clear();
          this.selectedIcons = new Set([item.id]);
          this.updateSelectionUI();
          this.openDeleteDialog();
        }, { sm: true, className: 'danger-hover' })
      )
    );
    row.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      contextMenu(
        [
          { label: '打开目标段', icon: 'external', onClick: () => store.openSection(item.targetFile, item.targetSection) },
          { label: '复制 PCX 文件名', icon: 'copy', onClick: () => void copyText(item.pcx).then((ok) => toast(ok ? '已复制 PCX 文件名' : '复制失败', ok ? 'ok' : 'error', 1800)) },
          { separator: true },
          {
            label: '删除此自建图标…',
            icon: 'trash',
            danger: true,
            onClick: () => {
              this.selectedSections.clear();
              this.selectedIcons = new Set([item.id]);
              this.updateSelectionUI();
              this.openDeleteDialog();
            },
          },
        ],
        { x: event.clientX, y: event.clientY }
      );
    });
    return row;
  }

  /* ============================ 批量删除 ============================ */

  private openDeleteDialog(): void {
    const count = this.selectionCount();
    if (count === 0) {
      toast('请先勾选要删除的自建段或自建图标', 'warn', 2600);
      return;
    }
    const sections = this.items.filter((item) => this.selectedSections.has(keyOf(item)));
    const icons = this.icons.filter((item) => this.selectedIcons.has(item.id));
    const childMap = this.childrenMap();
    const cascadeChildren = this.cascadeChildren(childMap);
    let cascade = this.cascade;

    const body = el('div', { class: 'created-delete-dialog' });
    body.appendChild(
      el(
        'div',
        { class: 'created-delete-counts' },
        el('span', { class: 'badge badge-del' }, `自建段 ${fmtNum(sections.length)}`),
        el('span', { class: 'badge badge-del' }, `自建图标 ${fmtNum(icons.length)}`),
        cascadeChildren.length > 0 ? el('span', { class: 'badge badge-warn' }, `级联子段 ${fmtNum(cascadeChildren.length)}`) : null
      )
    );
    if (sections.length > 0) {
      body.appendChild(
        el(
          'div',
          { class: 'created-delete-list' },
          ...sections.slice(0, 10).map((item) => el('div', { class: 'created-delete-item' }, typeBadge(item.type), el('span', { class: 'mono' }, item.name), el('span', { class: 'dim' }, item.cn || ''))),
          sections.length > 10 ? el('p', { class: 'dim' }, `… 其余 ${fmtNum(sections.length - 10)} 个自建段`) : null
        )
      );
    }
    if (icons.length > 0) {
      body.appendChild(
        el(
          'div',
          { class: 'created-delete-list' },
          ...icons.slice(0, 10).map((item) => el('div', { class: 'created-delete-item' }, icon('image', 14), el('span', { class: 'mono' }, item.pcx), el('span', { class: 'dim' }, `→ ${item.targetSection}`))),
          icons.length > 10 ? el('p', { class: 'dim' }, `… 其余 ${fmtNum(icons.length - 10)} 个自建图标`) : null
        )
      );
    }

    const cascadeBox = checkbox(
      '同时删除挂载子段（级联）',
      cascade,
      (checked) => {
        cascade = checked;
        this.cascade = checked;
        cascadeHint.textContent = buildCascadeHint(checked);
      },
      { title: '按 created_links 挂载关系连带删除选中段的所有子段' }
    );
    const buildCascadeHint = (checked: boolean): string => {
      if (!checked) return '只删除勾选的段/图标；挂载到它们下面的子段会解除挂载并保留（可能变成独立段）。';
      if (cascadeChildren.length === 0) return '本地未发现挂载子段；后端仍会按 created_links 与段内引用做推断。';
      return `本地推断将连带删除 ${fmtNum(cascadeChildren.length)} 个挂载子段：${cascadeChildren
        .slice(0, 6)
        .map((item) => item.name)
        .join('、')}${cascadeChildren.length > 6 ? ' 等' : ''}。`;
    };
    const cascadeHint = el('p', { class: 'field-hint', dataset: { role: 'cascade-hint' } }, buildCascadeHint(cascade));
    body.appendChild(el('div', { class: 'created-cascade-row' }, cascadeBox));
    body.appendChild(cascadeHint);
    body.appendChild(
      el(
        'div',
        { class: 'created-delete-warnings' },
        el('p', { class: 'warn-text' }, '删除是真实写盘操作：会移除段内容、注册行与挂载关系；自建图标会先按快照回滚旧图标/CSF/文件。'),
        el('p', { class: 'dim' }, '保存前自动备份两个 ini（工具备份目录），并记录变更日志；删除后本页会刷新。'),
        this.items.length === 0 && icons.length === 0 ? null : el('p', { class: 'dim' }, '若自建段已被其它段引用，删除其挂载子段前请确认不影响现有单位。')
      )
    );

    const handle = openModal({
      title: `确认删除 ${fmtNum(count)} 项自建内容？`,
      subtitle: '删除前会自动备份；自建图标会先回滚再删除登记记录。',
      size: 'md',
      body,
      actions: [
        { label: '取消', kind: 'ghost' },
        {
          label: '确认删除',
          kind: 'danger',
          icon: 'trash',
          onClick: async (modal) => {
            await this.performDelete(sections, icons, cascade, modal);
            return false;
          },
        },
      ],
    });
    void handle;
  }

  private async performDelete(
    sections: SectionMeta[],
    icons: CreatedIcon[],
    cascade: boolean,
    modal: { close: () => void; setBusy: (busy: boolean) => void }
  ): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    modal.setBusy(true);
    this.updateSelectionUI();
    store.setStatus('busy', '自建内容：正在删除（先回滚图标，再级联删除并备份）…');
    const request: CreatedDeleteRequest = {
      sections: sections.map((item) => ({ file: item.file, name: item.name })),
      iconIds: icons.map((item) => item.id),
      cascade,
      expectedSha: {
        rulesmo: store.fileStat('rulesmo')?.sha256 || undefined,
        artmo: store.fileStat('artmo')?.sha256 || undefined,
      },
    };
    if (request.sections && request.sections.length === 0) delete request.sections;
    if (!request.iconIds || request.iconIds.length === 0) delete request.iconIds;
    try {
      const result = await api.deleteCreated(request, { silent: true });
      modal.close();
      const summary = this.summarizeDelete(result);
      toast(summary, 'ok', 6000);
      if (result.warnings && result.warnings.length > 0) {
        toast(`删除完成，但有 ${result.warnings.length} 条警告（见状态栏/日志）`, 'warn', 5000);
        store.setStatus('warn', `删除完成（${result.warnings.length} 条警告）：${result.warnings[0]}`);
      } else {
        store.setStatus('ok', summary);
      }
      this.selectedSections.clear();
      this.selectedIcons.clear();
      await store.refreshMeta({ silent: true });
      await this.load();
    } catch (error) {
      modal.setBusy(false);
      if (error instanceof ApiError && error.isStale) {
        this.showStaleDialog(error);
      } else if (error instanceof ApiError && error.code === 'CONFLICT') {
        openModal({
          title: '删除被拒绝（CONFLICT）',
          size: 'sm',
          body: el('p', {}, error.message || '存在引用或状态冲突，删除未执行。'),
          actions: [{ label: '知道了', kind: 'primary' }],
        });
      } else {
        toastError(error, '删除自建内容失败');
        store.setStatus('error', `删除失败：${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      this.busy = false;
      this.updateSelectionUI();
    }
  }

  private summarizeDelete(result: CreatedDeleteResult): string {
    const parts: string[] = [];
    if (result.removedSections?.length) parts.push(`自建段 ${fmtNum(result.removedSections.length)} 个`);
    if (result.removedIcons?.length) parts.push(`自建图标 ${fmtNum(result.removedIcons.length)} 个`);
    if (result.removedRegistrations?.length) parts.push(`注册行 ${fmtNum(result.removedRegistrations.length)} 条`);
    if (result.removedLinks?.length) parts.push(`挂载关系 ${fmtNum(result.removedLinks.length)} 条`);
    if (result.backups?.length) parts.push(`备份 ${fmtNum(result.backups.length)} 份`);
    return parts.length > 0 ? `已删除：${parts.join('、')}` : '删除完成（服务端未返回具体数量）';
  }

  private showStaleDialog(error: ApiError): void {
    openModal({
      title: '文件已被外部修改',
      subtitle: '错误码：STALE_FILE',
      size: 'sm',
      closable: false,
      body: el(
        'div',
        { class: 'stale-body' },
        el('p', {}, error.message || '删除前校验发现 ini 文件的 sha256 与页面加载时不一致，本次删除已取消。'),
        el('p', { class: 'warn-text' }, '点「重新加载」会重新读取磁盘上的最新 ini，然后可以重试删除。')
      ),
      actions: [
        { label: '稍后处理', kind: 'ghost' },
        {
          label: '重新加载',
          kind: 'primary',
          icon: 'refresh',
          onClick: () => {
            store.requestReload('自建内容删除冲突，重新加载');
            void this.load();
          },
        },
      ],
    });
  }

  /* ============================ 挂载操作 ============================ */

  private async unmount(item: SectionMeta): Promise<void> {
    try {
      await api.setCreatedLink({ file: item.file, name: item.name }, null);
      await this.load();
      toast(`已解除 ${item.name} 的挂载`, 'ok', 2200);
    } catch (error) {
      toastError(error, '解除挂载失败');
    }
  }

  private openMountDialog(item: SectionMeta, childMap: Map<string, SectionMeta[]>): void {
    const candidates = this.mountCandidates(item, childMap);
    let activeQuery = '';
    const listHost = el('div', { class: 'created-mount-list' });
    const search = searchInput('筛选候选母段…', '', (value) => {
      activeQuery = value;
      renderList();
    });
    const renderList = (): void => {
      clear(listHost);
      const query = activeQuery.toLowerCase().trim();
      const shown = candidates.filter((candidate) =>
        !query ? true : `${candidate.name} ${candidate.cn} ${candidate.en} ${candidate.type}`.toLowerCase().includes(query)
      );
      if (shown.length === 0) {
        listHost.appendChild(el('p', { class: 'dim' }, '没有可选的母段（候选为其他自建段）。'));
        return;
      }
      for (const candidate of shown.slice(0, 200)) {
        listHost.appendChild(
          el(
            'button',
            {
              class: 'created-mount-item',
              type: 'button',
              on: {
                click: async () => {
                  try {
                    await api.setCreatedLink({ file: item.file, name: item.name }, { file: candidate.file, name: candidate.name });
                    modal.close();
                    this.expandedItems.add(keyOf(candidate));
                    await this.load();
                    toast(`已把 ${item.name} 挂到 ${candidate.name} 之下`, 'ok', 2600);
                  } catch (error) {
                    toastError(error, '挂载失败');
                  }
                },
              },
            },
            el('span', { class: 'mono strong' }, candidate.name),
            candidate.cn ? el('span', { class: 'created-cn' }, candidate.cn) : null,
            typeBadge(candidate.type),
            fileBadge(candidate.file)
          )
        );
      }
    };
    renderList();
    const modal = openModal({
      title: `挂载「${item.name}」到…`,
      subtitle: '只影响「自建内容」页面的分组显示，不会修改 ini 文件；挂载后展开母段即可看到此段。',
      size: 'md',
      body: el('div', {}, search, el('p', { class: 'dim created-mount-hint' }, '候选：其他自建段（推荐建筑 / 载具 / 步兵 / 飞行器）。'), listHost),
      actions: [{ label: '取消', kind: 'ghost', onClick: () => modal.close() }],
    });
  }
}

export function renderCreatedView(ctx: ViewContext): void {
  const view = new CreatedView(ctx);
  view.mount();
}
