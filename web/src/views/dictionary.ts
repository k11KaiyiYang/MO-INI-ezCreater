/**
 * 字段词典视图：搜索与筛选（作用域 / 值类型 / 可信度 / 审核状态 / 排序）、详情编辑、
 * 保存 / 恢复默认 / 审核通过 / 搁置、历史记录、导出 / 导入 11 列 TSV。
 *
 * 契约：GET /api/kb/fields、GET /api/kb/field、POST /api/kb/field、POST /api/kb/field/revert、
 *       POST /api/kb/field/decision、POST /api/kb/import-tsv、GET /api/kb/export-kb.tsv
 */
import type {
  BuildableType,
  ConfidenceLevel,
  KbField,
  KbFieldDetail,
  Requirement,
  RequirementKind,
  ReviewState,
  ValueTypeKind,
} from '../types.js';
import { api } from '../api.js';
import { store } from '../store.js';
import {
  CONFIDENCE_LABEL,
  CONFIDENCE_ORDER,
  button,
  checkbox,
  confidenceBadge,
  confirmDialog,
  copyButton,
  dataTable,
  emptyState,
  errorBlock,
  fieldRow,
  fileBadge,
  iconButton,
  infoRow,
  loadingBlock,
  openModal,
  pageHeader,
  pagination,
  panel,
  requirementBadge,
  requirementLabel,
  reviewBadge,
  scopeLabel,
  searchInput,
  selectBox,
  sourceBadge,
  textArea,
  textInput,
  toast,
  valueTypeBadge,
  type TableColumn,
} from '../components.js';
import type { ViewContext } from '../view.js';
import { clear, downloadText, el, fmtDateTime, fmtNum } from '../dom.js';

const PAGE_SIZE = 100;
const SCOPE_OPTIONS: { value: string; label: string }[] = [
  { value: '', label: '全部作用域' },
  { value: 'unit', label: '单位/建筑（unit）' },
  { value: 'weapon', label: '武器（weapon）' },
  { value: 'warhead', label: '弹头（warhead）' },
  { value: 'projectile', label: '抛射体（projectile）' },
  { value: 'sw', label: '超级武器（sw）' },
  { value: 'art', label: '美术资源（art）' },
  { value: 'particle', label: '粒子系统（particle）' },
];
const VALUE_TYPE_OPTIONS: { value: string; label: string }[] = [
  { value: '', label: '全部类型' },
  { value: 'int', label: '整数' },
  { value: 'float', label: '小数' },
  { value: 'bool', label: '开关' },
  { value: 'enum', label: '枚举' },
  { value: 'string', label: '文本' },
  { value: 'color', label: '颜色' },
  { value: 'list', label: '列表' },
  { value: 'sectionRef', label: '段引用' },
  { value: 'percent', label: '百分比' },
  { value: 'unknown', label: '未知' },
];
const REVIEW_OPTIONS: { value: string; label: string }[] = [
  { value: '', label: '全部审核状态' },
  { value: 'unreviewed', label: '待审核' },
  { value: 'approved', label: '已通过' },
  { value: 'edited', label: '已编辑' },
  { value: 'deferred', label: '已搁置' },
];
const SORT_OPTIONS: { value: string; label: string }[] = [
  { value: 'occurrences', label: '按出现次数降序' },
  { value: 'key', label: '按字段名' },
  { value: 'confidence', label: '按可信度降序' },
  { value: 'scope', label: '按作用域' },
];
const APPLICABLE_TYPES: { key: BuildableType; label: string }[] = [
  { key: 'building', label: '建筑' },
  { key: 'infantry', label: '步兵' },
  { key: 'vehicle', label: '载具' },
  { key: 'aircraft', label: '飞行器' },
];

interface DictionaryFilters {
  q: string;
  scope: string;
  type: string;
  confidence: ConfidenceLevel[];
  review: string;
  sort: string;
}

function defaultFilters(): DictionaryFilters {
  return { q: '', scope: '', type: '', confidence: [], review: '', sort: 'occurrences' };
}

class DictionaryView {
  private host: HTMLElement;
  private dispose: (fn: () => void) => void;
  private filters: DictionaryFilters = defaultFilters();
  private page = 0;
  private total = 0;
  private items: KbField[] = [];
  private selected: { scope: string; key: string } | null = null;
  private listHost!: HTMLElement;
  private detailHost!: HTMLElement;
  private pagerHost!: HTMLElement;
  private countHost!: HTMLElement;
  private searchHost!: HTMLElement;
  private loading = false;

  constructor(ctx: ViewContext) {
    this.host = ctx.host;
    this.dispose = ctx.onDispose;
  }

  mount(): void {
    clear(this.host);
    const saved = (store.state.ui.dictionary || {}) as Partial<DictionaryFilters>;
    this.filters = {
      ...defaultFilters(),
      ...saved,
      confidence: Array.isArray(saved.confidence) ? (saved.confidence as ConfidenceLevel[]) : [],
    };

    const view = el('div', { class: 'view dictionary-view' });
      view.appendChild(
        pageHeader('字段词典', '结构化字段说明：值类型 / 可信度 / 来源 / 适用范围 / 依赖。修改写入 SQLite 覆盖表，不改内置知识库。', [
          button('导出 TSV', { kind: 'ghost', icon: 'download', onClick: () => void this.exportTsv() }),
          button('导出 JSON', { kind: 'ghost', icon: 'download', onClick: () => void this.exportJson() }),
          button('导入 TSV', { kind: 'ghost', icon: 'upload', onClick: () => void this.openImportDialog() }),
          button('刷新', { kind: 'ghost', icon: 'refresh', onClick: () => void this.loadList() }),
        ])
      );

    /* ---------- 筛选栏 ---------- */
    this.searchHost = searchInput('搜索字段名 / 说明 / 示例…', this.filters.q, (value) => {
      this.filters.q = value;
      this.page = 0;
      store.saveUi();
      void this.loadList();
    });
    const scopeSelect = selectBox(SCOPE_OPTIONS, this.filters.scope, (value) => {
      this.filters.scope = value;
      this.page = 0;
      store.saveUi();
      void this.loadList();
    }, { title: '按作用域筛选' });
    const typeSelect = selectBox(VALUE_TYPE_OPTIONS, this.filters.type, (value) => {
      this.filters.type = value;
      this.page = 0;
      store.saveUi();
      void this.loadList();
    }, { title: '按值类型筛选' });
    const reviewSelect = selectBox(REVIEW_OPTIONS, this.filters.review, (value) => {
      this.filters.review = value;
      this.page = 0;
      store.saveUi();
      void this.loadList();
    }, { title: '按审核状态筛选' });
    const sortSelect = selectBox(SORT_OPTIONS, this.filters.sort, (value) => {
      this.filters.sort = value;
      this.renderList();
      store.saveUi();
    }, { title: '当前页排序' });

    const confidenceChips = el('div', { class: 'confidence-chips' });
    for (const level of CONFIDENCE_ORDER) {
      const active = this.filters.confidence.includes(level);
      const chip = el(
        'button',
        {
          class: `chip chip-toggle conf-${level} ${active ? 'active' : ''}`.trim(),
          type: 'button',
          title: `筛选可信度：${CONFIDENCE_LABEL[level]}`,
          on: {
            click: () => {
              if (this.filters.confidence.includes(level)) this.filters.confidence = this.filters.confidence.filter((item) => item !== level);
              else this.filters.confidence = [...this.filters.confidence, level];
              this.page = 0;
              store.saveUi();
              void this.loadList();
            },
          },
        },
        el('i', { class: 'conf-dot' }),
        CONFIDENCE_LABEL[level]
      );
      confidenceChips.appendChild(chip);
    }
    this.countHost = el('span', { class: 'dim dictionary-count' }, '—');
    const toolbar = el(
      'div',
      { class: 'dictionary-toolbar' },
      this.searchHost,
      el('div', { class: 'dictionary-filters' }, scopeSelect, typeSelect, reviewSelect, sortSelect, confidenceChips),
      el('div', { class: 'spacer' }),
      this.countHost
    );
    view.appendChild(toolbar);

    /* ---------- 列表 + 详情 ---------- */
    this.listHost = el('div', { class: 'dictionary-list panel' });
    this.detailHost = el('aside', { class: 'dictionary-detail' });
    this.pagerHost = el('div', { class: 'dictionary-pager' });
    view.appendChild(el('div', { class: 'dictionary-layout' }, el('div', { class: 'dictionary-list-pane' }, this.listHost, this.pagerHost), this.detailHost));
    this.host.appendChild(view);

    this.dispose(
      store.registerUiProvider(() => ({ dictionary: { ...this.filters } }))
    );

    // 从编辑器跳转过来时聚焦某个字段
    const focus = store.state.ui.dictionaryFocus as { scope?: string; key?: string; query?: string } | undefined;
    if (focus && (focus.key || focus.query)) {
      this.filters.q = focus.query || focus.key || '';
      delete store.state.ui.dictionaryFocus;
      if (this.searchHost) {
        const input = this.searchHost.querySelector<HTMLInputElement>('input');
        if (input) input.value = this.filters.q;
      }
    }
    void this.loadList().then(() => {
      if (focus && focus.key) {
        const match = this.items.find((item) => item.key === focus.key && (!focus.scope || item.scope === focus.scope));
        if (match) void this.selectField(match.scope, match.key);
      }
    });
    this.renderDetailPlaceholder();
  }

  /* ============================ 列表 ============================ */

  private async loadList(): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    clear(this.listHost);
    this.listHost.appendChild(loadingBlock('正在加载字段词典…'));
    try {
      const result = await api.kbFields(
        {
          q: this.filters.q,
          scope: this.filters.scope,
          type: this.filters.type,
          confidence: this.filters.confidence,
          review: this.filters.review,
          limit: PAGE_SIZE,
          offset: this.page * PAGE_SIZE,
        },
        { silent: true }
      );
      this.items = Array.isArray(result.items) ? result.items : [];
      this.total = result.total || this.items.length;
      this.renderList();
    } catch (error) {
      clear(this.listHost);
      this.listHost.appendChild(errorBlock(`加载失败：${error instanceof Error ? error.message : String(error)}`, () => void this.loadList()));
    } finally {
      this.loading = false;
    }
  }

  private sortedItems(): KbField[] {
    const items = this.items.slice();
    const sort = this.filters.sort;
    items.sort((a, b) => {
      if (sort === 'key') return a.key.localeCompare(b.key, 'en');
      if (sort === 'confidence') return (b.confidence?.score ?? 0) - (a.confidence?.score ?? 0);
      if (sort === 'scope') return a.scope.localeCompare(b.scope, 'en') || a.key.localeCompare(b.key, 'en');
      return (b.stats?.occurrences ?? 0) - (a.stats?.occurrences ?? 0);
    });
    return items;
  }

  private renderList(): void {
    clear(this.listHost);
    if (this.countHost) this.countHost.textContent = `共 ${fmtNum(this.total)} 条字段词条${this.filters.q ? `（搜索：${this.filters.q}）` : ''}`;
    if (this.items.length === 0) {
      this.listHost.appendChild(
        el(
          'div',
          { class: 'panel-body' },
          emptyState({
            icon: 'book',
            title: '没有匹配的字段',
            desc: '调整筛选条件再试；也可以通过「导入 TSV」批量补充字段说明。',
            actions: [button('清空筛选', { kind: 'ghost', onClick: () => this.resetFilters() })],
          })
        )
      );
      this.renderPager();
      return;
    }
    const rows = this.sortedItems();
    const columns: TableColumn<KbField>[] = [
      {
        key: 'key',
        title: '字段',
        width: '170px',
        render: (field) => el('span', { class: 'mono strong' }, field.key, requirementBadge(field.requirement)),
      },
      { key: 'scope', title: '作用域', width: '96px', render: (field) => el('span', { class: 'badge' }, scopeLabel(field.scope)) },
      {
        key: 'desc',
        title: '说明',
        render: (field) =>
          field.desc
            ? el('span', { class: 'dict-desc', title: field.desc }, field.desc.length > 120 ? field.desc.slice(0, 119) + '…' : field.desc)
            : el('span', { class: 'badge badge-auto' }, '待补充'),
      },
      { key: 'defaultValue', title: '缺省值', width: '110px', render: (field) => el('span', { class: 'mono dim' }, field.defaultValue || '—') },
      { key: 'valueType', title: '类型', width: '96px', render: (field) => valueTypeBadge(field.valueType) },
      { key: 'confidence', title: '可信度', width: '104px', render: (field) => confidenceBadge(field.confidence) },
      { key: 'review', title: '审核', width: '84px', render: (field) => reviewBadge(field.review?.state) },
      {
        key: 'occurrences',
        title: '出现',
        width: '74px',
        align: 'right',
        render: (field) => el('span', { class: 'mono dim' }, fmtNum(field.stats?.occurrences ?? 0)),
      },
    ];
    this.listHost.appendChild(
      dataTable({
        columns,
        rows,
        compact: true,
        rowClass: (field) => (this.selected && field.scope === this.selected.scope && field.key === this.selected.key ? 'row-selected' : ''),
        onRowClick: (field) => void this.selectField(field.scope, field.key),
        empty: el('p', { class: 'dim' }, '没有数据。'),
      })
    );
    this.renderPager();
  }

  private renderPager(): void {
    if (!this.pagerHost) return;
    clear(this.pagerHost);
    if (this.total <= PAGE_SIZE && this.page === 0) return;
    this.pagerHost.appendChild(
      pagination({
        page: this.page,
        limit: PAGE_SIZE,
        total: this.total,
        onChange: (page) => {
          this.page = page;
          void this.loadList();
        },
      })
    );
  }

  private resetFilters(): void {
    this.filters = defaultFilters();
    this.page = 0;
    store.saveUi();
    void this.loadList();
  }

  /* ============================ 详情 ============================ */

  private renderDetailPlaceholder(): void {
    clear(this.detailHost);
    this.detailHost.appendChild(
      emptyState({
        icon: 'book',
        title: '选择一个字段',
        desc: '点击左侧任意字段查看详情并编辑说明、缺省值、值类型与统一要求（非必填 / X类必填 / 依赖性必填 / X类禁填）。',
      })
    );
  }

  private async selectField(scope: string, key: string): Promise<void> {
    this.selected = { scope, key };
    this.renderList();
    clear(this.detailHost);
    this.detailHost.appendChild(loadingBlock('正在读取字段详情…'));
    try {
      const detail = await api.kbField(scope, key, { silent: true });
      this.renderDetail(detail);
    } catch (error) {
      clear(this.detailHost);
      this.detailHost.appendChild(errorBlock(`读取失败：${error instanceof Error ? error.message : String(error)}`, () => void this.selectField(scope, key)));
    }
  }

  private renderDetail(detail: KbFieldDetail): void {
    const field = detail.field;
    clear(this.detailHost);
    const card = el('div', { class: 'detail-card panel' });

    /* 头部 */
    card.appendChild(
      el(
        'header',
        { class: 'detail-head' },
        el(
          'div',
          { class: 'detail-head-main' },
          el('div', { class: 'detail-key mono' }, field.key),
          el('div', { class: 'detail-sub' }, el('span', { class: 'badge' }, scopeLabel(field.scope)), requirementBadge(field.requirement), confidenceBadge(field.confidence), valueTypeBadge(field.valueType), reviewBadge(field.review?.state))
        ),
        el('div', { class: 'detail-head-actions' }, iconButton('close', '关闭详情', () => {
          this.selected = null;
          this.renderList();
          this.renderDetailPlaceholder();
        }))
      )
    );

    /* 只读信息 */
    const meta = el(
      'div',
      { class: 'detail-meta' },
      infoRow('来源', sourceBadge(field.source), {}),
      infoRow('出现次数', `${fmtNum(field.stats?.occurrences ?? 0)} 次`, { mono: true }),
      infoRow('样本值', field.stats?.sampleValues?.length ? field.stats.sampleValues.slice(0, 8).join(' / ') : '—', { mono: true }),
      infoRow('出现段类型', field.stats?.sectionTypes?.length ? field.stats.sectionTypes.join(' / ') : '—'),
      field.chapter ? infoRow('教程章节', field.chapter) : null,
      field.example ? infoRow('示例', field.example, { mono: true }) : null
    );
    card.appendChild(meta);

    /* 编辑表单 */
    const descArea = textArea({ value: field.desc, rows: 5, placeholder: '字段说明（中文）' });
    const exampleInput = textInput({ value: field.example, placeholder: '示例值', className: 'mono' });
    const defaultInput = textInput({ value: field.defaultValue, placeholder: '缺省值（可空）', className: 'mono' });
    const valueTypeSelect = selectBox(VALUE_TYPE_OPTIONS.filter((item) => item.value !== ''), field.valueType?.kind || 'unknown', () => undefined, {
      title: '值类型',
    });
    // v2.1 统一要求编辑：非必填 / X类必填 / 依赖性必填 / X类禁填
    const requirement: Requirement = field.requirement ?? { kind: 'none', classes: [] };
    const reqKindSelect = selectBox(
      [
        { value: 'none', label: '非必填' },
        { value: 'required', label: 'X类必填（指定大类必须有此字段）' },
        { value: 'dependency', label: '依赖性必填（依赖项满足条件时必填）' },
        { value: 'forbidden', label: 'X类禁填（指定大类不应填写）' },
      ],
      requirement.kind,
      () => updateRequirementVisibility(),
      { title: '统一要求：合并原「必填规则」与「适用范围」' }
    );
    const classChecks = new Map<string, HTMLInputElement>();
    const classRow = el('div', { class: 'requirement-classes' }, el('span', { class: 'applicability-label' }, '适用大类：'));
    for (const item of APPLICABLE_TYPES) {
      const label = checkbox(
        item.label,
        (requirement.classes || []).includes(item.key),
        () => undefined,
        { className: 'checkbox-inline' }
      );
      classChecks.set(item.key, label.querySelector('input') as HTMLInputElement);
      classRow.appendChild(label);
    }
    const allBuildable = button('可建造单位（建筑+步兵+载具+飞行器）', {
      kind: 'ghost',
      sm: true,
      onClick: () => {
        for (const input of classChecks.values()) input.checked = true;
      },
    });
    const classWrap = el('div', { class: 'requirement-class-box' }, classRow, allBuildable);
    const depFieldInput = textInput({ value: requirement.dependency?.field || 'Ammo', placeholder: '依赖的同段字段名，如 Ammo', className: 'mono' });
    const depCondSelect = selectBox(
      [
        { value: 'not-none', label: '该字段存在且不为 none 时' },
        { value: 'exists', label: '该字段存在时' },
      ],
      requirement.dependency?.condition || 'not-none',
      () => undefined,
      { title: '依赖条件' }
    );
    const depWrap = el(
      'div',
      { class: 'requirement-dep-box' },
      el('div', { class: 'form-grid-2' }, fieldRow('依赖字段', depFieldInput), fieldRow('依赖条件', depCondSelect))
    );
    const reqNoteInput = textInput({ value: requirement.note || '', placeholder: '要求备注（可空，展示在工具提示与导出说明中）' });
    const reqEvidence = el(
      'div',
      { class: 'dim requirement-evidence' },
      requirement.evidence ? `判定依据：${requirement.evidence}` : '（暂无判定依据）'
    );
    const reqBox = el('div', { class: 'requirement-box' }, reqKindSelect, classWrap, depWrap, reqNoteInput, reqEvidence);
    const updateRequirementVisibility = (): void => {
      const kind = reqKindSelect.value;
      classWrap.style.display = kind === 'required' || kind === 'forbidden' ? '' : 'none';
      depWrap.style.display = kind === 'dependency' ? '' : 'none';
      reqNoteInput.style.display = kind === 'none' ? 'none' : '';
    };
    updateRequirementVisibility();
    const readRequirement = (): Requirement | null => {
      const kind = reqKindSelect.value as RequirementKind;
      const next: Requirement = { kind, classes: [] };
      if (kind === 'required' || kind === 'forbidden') {
        next.classes = APPLICABLE_TYPES.filter((item) => classChecks.get(item.key)?.checked).map((item) => item.key);
        if (next.classes.length === 0) {
          toast('请至少勾选一个适用大类（建筑/步兵/载具/飞行器）', 'error', 3000);
          return null;
        }
      }
      if (kind === 'dependency') {
        const depField = depFieldInput.value.trim();
        if (!depField) {
          toast('依赖性必填需要填写依赖字段名（如 Ammo）', 'error', 3000);
          return null;
        }
        next.dependency = {
          field: depField,
          condition: depCondSelect.value === 'exists' ? 'exists' : 'not-none',
        };
      }
      const note = reqNoteInput.value.trim();
      if (note) next.note = note;
      if (requirement.evidence) next.evidence = requirement.evidence;
      return next;
    };
    const dependenciesHost = el('div', { class: 'detail-deps' });
    if (field.dependencies?.length) {
      for (const dep of field.dependencies) {
        dependenciesHost.appendChild(
          el(
            'span',
            { class: `dep-chip ${dep.resolved ? 'resolved' : 'unresolved'}`, title: dep.samples?.length ? `示例：${dep.samples.slice(0, 6).join(', ')}` : '' },
            el('i', { class: 'dep-dot' }),
            `${dep.fromField} → ${dep.targetRegistry || dep.kind}`
          )
        );
      }
    } else {
      dependenciesHost.appendChild(el('span', { class: 'dim' }, '无依赖规则。'));
    }

    const form = el(
      'div',
      { class: 'detail-form' },
      fieldRow('说明', descArea),
      el('div', { class: 'form-grid-2' }, fieldRow('示例值', exampleInput), fieldRow('缺省值', defaultInput)),
      el(
        'div',
        { class: 'form-grid-2' },
        fieldRow('值类型', valueTypeSelect),
        fieldRow('当前要求', el('div', { class: 'dim' }, requirementLabel(field.requirement)))
      ),
      fieldRow('要求细则', reqBox, '四项：非必填 / X类必填 / 依赖性必填 / X类禁填；保存后写入 SQLite，不改内置知识库。'),
      fieldRow('依赖关系', dependenciesHost, '依赖规则来自知识库推断，仅供查阅。'),
      el(
        'div',
        { class: 'detail-actions' },
        button('保存修改', {
          kind: 'primary',
          icon: 'save',
          onClick: async () => {
            const nextRequirement = readRequirement();
            if (!nextRequirement) return;
            const patch: Record<string, unknown> = {
              desc: descArea.value,
              example: exampleInput.value,
              defaultValue: defaultInput.value,
              valueType: { ...field.valueType, kind: valueTypeSelect.value as ValueTypeKind },
              requirement: nextRequirement,
            };
            await this.savePatch(field, patch);
          },
        }),
        button('审核通过', {
          kind: 'soft',
          icon: 'check',
          onClick: () => void this.decide(field, 'approve'),
        }),
        button('搁置', { kind: 'ghost', icon: 'clock', onClick: () => void this.decide(field, 'defer') }),
        button('恢复默认', {
          kind: 'ghost',
          icon: 'undo',
          onClick: async () => {
            const ok = await confirmRevert(field);
            if (ok) await this.revertField(field);
          },
        }),
        el('div', { class: 'spacer' }),
        copyButton(() => field.key, '复制字段名'),
        el('span', { class: 'dim' }, field.review?.reviewer ? `上次审核：${field.review.reviewer} · ${fmtDateTime(field.review.reviewedAt)}` : '尚未人工审核')
      )
    );
    card.appendChild(form);

    /* 应用位置 */
    if (detail.appliedIn?.length) {
      const applied = el('div', { class: 'detail-applied' });
      for (const item of detail.appliedIn.slice(0, 20)) {
        applied.appendChild(
          el(
            'button',
            {
              class: 'applied-item',
              type: 'button',
              title: `在编辑器中打开 [${item.section}]`,
              on: { click: () => store.openSection(item.file, item.section) },
            },
            fileBadge(item.file),
            el('span', { class: 'mono' }, item.section),
            el('span', { class: 'dim mono' }, `L${item.line}`)
          )
        );
      }
      card.appendChild(panel(`应用位置（${detail.appliedIn.length} 个段，显示前 20 个）`, applied, []));
    }

    /* 历史记录 */
    const historyBody = el('div', { class: 'history-list' });
    if (detail.history?.length) {
      for (const audit of detail.history.slice(0, 20)) {
        historyBody.appendChild(
          el(
            'div',
            { class: 'history-item' },
            el('div', { class: 'history-head' }, el('span', { class: 'badge' }, audit.action), el('span', { class: 'dim mono' }, fmtDateTime(audit.ts)), audit.reviewer ? el('span', { class: 'dim' }, audit.reviewer) : null),
            audit.note ? el('p', { class: 'history-note' }, audit.note) : null
          )
        );
      }
    } else {
      historyBody.appendChild(el('p', { class: 'dim' }, '暂无历史记录。'));
    }
    card.appendChild(panel(`历史记录（${detail.history?.length || 0}）`, historyBody, []));

    this.detailHost.appendChild(card);
  }

  private async savePatch(field: KbField, patch: Record<string, unknown>): Promise<void> {
    store.setStatus('busy', `正在保存字段 ${field.key}…`);
    try {
      await api.kbFieldPatch({ scope: field.scope, key: field.key, patch, reviewer: 'web' });
      store.setStatus('ok', `字段 ${field.key} 已保存`);
      toast(`字段 ${field.key} 已保存`, 'ok', 2200);
      await this.loadList();
      await this.selectField(field.scope, field.key);
    } catch (error) {
      store.setStatus('error', `保存失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async decide(field: KbField, decision: 'approve' | 'defer'): Promise<void> {
    store.setStatus('busy', '正在写入审核记录…');
    try {
      await api.kbFieldDecision({ scope: field.scope, key: field.key, decision, reviewer: 'web' });
      toast(decision === 'approve' ? `已审核通过：${field.key}` : `已搁置：${field.key}`, 'ok', 2400);
      store.setStatus('ok', decision === 'approve' ? `已通过 ${field.key}` : `已搁置 ${field.key}`);
      await this.loadList();
      await this.selectField(field.scope, field.key);
    } catch (error) {
      store.setStatus('error', `审核操作失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async revertField(field: KbField): Promise<void> {
    store.setStatus('busy', '正在恢复默认…');
    try {
      await api.kbFieldRevert(field.scope, field.key);
      toast(`已恢复内置默认：${field.key}`, 'ok', 2400);
      store.setStatus('ok', `已恢复默认 ${field.key}`);
      await this.loadList();
      await this.selectField(field.scope, field.key);
    } catch (error) {
      store.setStatus('error', `恢复失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /* ============================ 导出 ============================ */

  private async exportTsv(): Promise<void> {
    store.setStatus('busy', '正在导出字段词典 TSV…');
    try {
      const text = await api.kbExportTsvText();
      downloadText(`字段词典-${stamp()}.tsv`, text, 'text/tab-separated-values;charset=utf-8');
      store.setStatus('ok', '已导出字段词典 TSV（11 列，UTF-8）');
    } catch (error) {
      store.setStatus('error', `导出失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async exportJson(): Promise<void> {
    store.setStatus('busy', '正在导出扩展 JSON…');
    try {
      const response = await fetch('/api/kb/export-extended.json', { cache: 'no-store' });
      const text = await response.text();
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      let body = text;
      try {
        const parsed = JSON.parse(text) as { ok?: boolean; data?: unknown };
        if (parsed && parsed.ok === true) body = JSON.stringify(parsed.data, null, 2);
      } catch {
        /* 直接存原文 */
      }
      downloadText(`字段词典-扩展-${stamp()}.json`, body, 'application/json;charset=utf-8');
      store.setStatus('ok', '已导出扩展 Schema JSON');
    } catch (error) {
      store.setStatus('error', `导出失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /* ============================ 导入 TSV ============================ */

  private openImportDialog(): void {
    const area = textArea({ rows: 12, placeholder: '粘贴 11 列（或旧 9 列）TSV 内容：\nscope\tkey\tdesc\tref\tchapter\tdefault\tonly_types\texclude_types\trequires_jumpjet\trequired\trequired_note', className: 'mono' });
    const resultHost = el('div', { class: 'import-result' });
    openModal({
      title: '导入字段词典 TSV',
      subtitle: '兼容 v1 的 11 列 / 9 列格式；写入 SQLite 覆盖表（不改内置知识库）。空列=不覆盖，<空>=清空。',
      size: 'lg',
      body: el(
        'div',
        {},
        fieldRow('TSV 内容', area),
        el('p', { class: 'field-hint' }, '也可以直接导出 TSV 编辑后再导入。导出文件 UTF-8、Tab 分隔。'),
        resultHost
      ),
      actions: [
        { label: '取消', kind: 'ghost' },
        {
          label: '导入',
          kind: 'primary',
          icon: 'upload',
          onClick: async () => {
            const text = area.value.trim();
            if (!text) {
              toast('请先粘贴 TSV 内容', 'warn', 2400);
              return false;
            }
            clear(resultHost);
            resultHost.appendChild(loadingBlock('正在导入…'));
            try {
              const result = await api.kbImportTsv(text, 'web');
              clear(resultHost);
              resultHost.appendChild(
                el(
                  'div',
                  { class: 'import-summary' },
                  el('p', { class: 'ok-text' }, `导入完成：应用 ${result.applied} 条，跳过 ${result.skipped} 条。`),
                  result.errors?.length ? el('ul', { class: 'warning-list' }, ...result.errors.slice(0, 30).map((item) => el('li', {}, item))) : null
                )
              );
              toast(`已导入 ${result.applied} 条字段覆盖`, 'ok', 3200);
              void this.loadList();
              return false;
            } catch (error) {
              clear(resultHost);
              resultHost.appendChild(el('p', { class: 'danger-text' }, error instanceof Error ? error.message : String(error)));
              return false;
            }
          },
        },
      ],
    });
  }
}

async function confirmRevert(field: KbField): Promise<boolean> {
  return confirmDialog({
    title: `恢复默认：${field.key}`,
    message: '将删除该字段的全部用户覆盖（说明/缺省值/类型/适用范围/必填规则），恢复为内置知识库的值。此操作会记录到审核历史。',
    confirmText: '恢复默认',
    danger: true,
  });
}

function stamp(): string {
  const date = new Date();
  const pad = (value: number): string => (value < 10 ? `0${value}` : String(value));
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function renderDictionaryView(ctx: ViewContext): void {
  const view = new DictionaryView(ctx);
  view.mount();
}
