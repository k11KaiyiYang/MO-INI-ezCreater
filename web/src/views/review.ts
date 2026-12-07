/**
 * 审核队列视图：pending / low-confidence / missing-desc / missing-default / unknown-type。
 * 支持键盘快捷操作（J/K 或 ↑↓ 选择，A 通过，E 编辑，D 搁置，G 打开词典），进度与统计实时刷新。
 *
 * 契约：GET /api/kb/stats、GET /api/kb/review/queue、POST /api/kb/field/decision
 */
import type { KbField, KbStats, ReviewQueueFilter, ValueTypeKind } from '../types.js';
import { api } from '../api.js';
import { store } from '../store.js';
import {
  CONFIDENCE_LABEL,
  REVIEW_FILTERS,
  REVIEW_LABEL,
  button,
  confidenceBadge,
  emptyState,
  errorBlock,
  fieldRow,
  infoRow,
  kbdCombo,
  loadingBlock,
  pageHeader,
  panel,
  progressBar,
  scopeLabel,
  segTabs,
  selectBox,
  sourceBadge,
  textArea,
  textInput,
  toast,
  valueTypeBadge,
} from '../components.js';
import type { ViewContext } from '../view.js';
import { clear, el, fmtNum, icon } from '../dom.js';

const VALUE_TYPE_OPTIONS = [
  { value: 'unknown', label: '未知（unknown）' },
  { value: 'int', label: '整数（int）' },
  { value: 'float', label: '小数（float）' },
  { value: 'bool', label: '开关（bool）' },
  { value: 'enum', label: '枚举（enum）' },
  { value: 'string', label: '文本（string）' },
  { value: 'color', label: '颜色（color）' },
  { value: 'list', label: '列表（list）' },
  { value: 'sectionRef', label: '段引用（sectionRef）' },
  { value: 'percent', label: '百分比（percent）' },
];

class ReviewView {
  private host: HTMLElement;
  private dispose: (fn: () => void) => void;
  private filter: ReviewQueueFilter = 'pending';
  private items: KbField[] = [];
  private total = 0;
  private selected = 0;
  private stats: KbStats | null = null;
  private statsHost!: HTMLElement;
  private tabsHost!: HTMLElement;
  private listHost!: HTMLElement;
  private progressHost!: HTMLElement;
  private loading = false;
  private summaryHost!: HTMLElement;

  constructor(ctx: ViewContext) {
    this.host = ctx.host;
    this.dispose = ctx.onDispose;
  }

  mount(): void {
    clear(this.host);
    const savedFilter = store.state.ui.reviewFilter as ReviewQueueFilter | undefined;
    if (savedFilter && REVIEW_FILTERS.some((item) => item.id === savedFilter)) this.filter = savedFilter;

    const view = el('div', { class: 'view review-view' });
    view.appendChild(
      pageHeader('审核队列', '逐条确认字段说明与类型：通过 = 置信度提升为 verified；编辑 = 保存修改并记录；搁置 = 暂不处理。', [
        button('字段词典', { kind: 'ghost', icon: 'book', onClick: () => store.go('dictionary') }),
        button('刷新', { kind: 'ghost', icon: 'refresh', onClick: () => void this.loadAll() }),
      ])
    );
    this.statsHost = el('div', { class: 'review-stats' });
    this.progressHost = el('div', { class: 'review-progress' });
    this.tabsHost = el('div', { class: 'review-tabs' });
    this.summaryHost = el('div', { class: 'review-summary' });
    this.listHost = el('div', { class: 'review-list' });
    view.appendChild(this.statsHost);
    view.appendChild(this.progressHost);
    view.appendChild(
      panel(
        '待处理字段',
        el(
          'div',
          {},
          this.tabsHost,
          this.summaryHost,
          this.listHost,
          el(
            'div',
            { class: 'review-help' },
            el('span', {}, '键盘：'),
            kbdCombo('J'),
            el('span', { class: 'dim' }, '下一项'),
            kbdCombo('K'),
            el('span', { class: 'dim' }, '上一项'),
            kbdCombo('A'),
            el('span', { class: 'dim' }, '通过'),
            kbdCombo('E'),
            el('span', { class: 'dim' }, '编辑'),
            kbdCombo('D'),
            el('span', { class: 'dim' }, '搁置'),
            kbdCombo('G'),
            el('span', { class: 'dim' }, '打开词典')
          )
        ),
        [button('处理下一条', { kind: 'soft', sm: true, icon: 'arrow-down', onClick: () => this.moveSelection(1) })],
        'review-panel'
      )
    );
    this.host.appendChild(view);
    this.dispose(store.registerUiProvider(() => ({ reviewFilter: this.filter })));
    document.addEventListener('keydown', this.onKeydown);
    this.dispose(() => document.removeEventListener('keydown', this.onKeydown));
    void this.loadAll();
  }

  /* ============================ 键盘 ============================ */

  private onKeydown = (event: KeyboardEvent): void => {
    if (store.state.route !== 'review') return;
    // 弹窗打开时不响应单键快捷（避免误触发被遮挡的操作）
    if (document.querySelector('.modal-overlay')) return;
    const target = event.target as HTMLElement | null;
    const typing = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
    if (typing) return;
    const key = event.key.toLowerCase();
    if (key === 'j' || event.key === 'ArrowDown') {
      event.preventDefault();
      this.moveSelection(1);
    } else if (key === 'k' || event.key === 'ArrowUp') {
      event.preventDefault();
      this.moveSelection(-1);
    } else if (key === 'a') {
      event.preventDefault();
      void this.approveSelected();
    } else if (key === 'e') {
      event.preventDefault();
      this.focusEdit();
    } else if (key === 'd') {
      event.preventDefault();
      void this.deferSelected();
    } else if (key === 'g') {
      event.preventDefault();
      this.openInDictionary();
    }
  };

  private moveSelection(delta: number): void {
    if (this.items.length === 0) return;
    this.selected = Math.min(this.items.length - 1, Math.max(0, this.selected + delta));
    this.renderList();
    const node = this.listHost.querySelector<HTMLElement>('.review-card.selected');
    if (node) node.scrollIntoView({ block: 'nearest' });
  }

  private focusEdit(): void {
    const node = this.listHost.querySelector<HTMLTextAreaElement>('.review-card.selected textarea');
    if (node) {
      node.focus();
      return;
    }
    // 未展开时先选中再展开
    this.renderList();
    window.setTimeout(() => {
      const area = this.listHost.querySelector<HTMLTextAreaElement>('.review-card.selected textarea');
      if (area) area.focus();
    }, 30);
  }

  private openInDictionary(): void {
    const field = this.items[this.selected];
    if (!field) return;
    store.state.ui.dictionaryFocus = { scope: field.scope, key: field.key, query: field.key };
    store.go('dictionary');
  }

  /* ============================ 加载 ============================ */

  private async loadAll(): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    clear(this.statsHost);
    this.statsHost.appendChild(loadingBlock('正在统计审核进度…'));
    try {
      const [stats, queue] = await Promise.all([
        api.kbStats({ silent: true }),
        api.reviewQueue({ filter: this.filter, limit: 100 }, { silent: true }),
      ]);
      this.stats = stats;
      this.items = Array.isArray(queue.items) ? queue.items : [];
      this.total = queue.total || this.items.length;
      this.selected = Math.min(this.selected, Math.max(0, this.items.length - 1));
      this.renderStats();
      this.renderTabs();
      this.renderSummary();
      this.renderList();
    } catch (error) {
      clear(this.statsHost);
      this.statsHost.appendChild(errorBlock(`加载审核队列失败：${error instanceof Error ? error.message : String(error)}`, () => void this.loadAll()));
      clear(this.listHost);
    } finally {
      this.loading = false;
    }
  }

  private renderStats(): void {
    if (!this.stats) return;
    clear(this.statsHost);
    const review = this.stats.review;
    const totalReviewed = (review.approved || 0) + (review.edited || 0) + (review.deferred || 0);
    const totalAll = totalReviewed + (review.pending || 0);
    const cards: { label: string; value: string; sub?: string; tone?: string }[] = [
      { label: '待审核', value: fmtNum(review.pending || 0), sub: 'confidence < 0.6 或缺少说明', tone: 'warn' },
      { label: '已通过', value: fmtNum(review.approved || 0), tone: 'ok' },
      { label: '已编辑', value: fmtNum(review.edited || 0) },
      { label: '已搁置', value: fmtNum(review.deferred || 0) },
      { label: '低可信', value: fmtNum(review.lowConfidence || 0), tone: 'warn' },
      { label: '缺说明', value: fmtNum(review.missingDesc || 0), tone: 'warn' },
      { label: '缺缺省值', value: fmtNum(review.missingDefault || 0) },
      { label: '类型未知', value: fmtNum(review.unknownType || 0), tone: 'warn' },
    ];
    for (const card of cards) {
      this.statsHost.appendChild(
        el(
          'div',
          { class: `stat-card ${card.tone ? `tone-${card.tone}` : ''}`.trim() },
          el('div', { class: 'stat-main' }, el('div', { class: 'stat-value' }, card.value), el('div', { class: 'stat-label' }, card.label), card.sub ? el('div', { class: 'stat-sub' }, card.sub) : null)
        )
      );
    }
    clear(this.progressHost);
    this.progressHost.appendChild(
      progressBar(totalAll > 0 ? (totalReviewed / totalAll) * 100 : 0, {
        label: `审核进度：已处理 ${fmtNum(totalReviewed)} / ${fmtNum(totalAll)} 条字段`,
        right: totalAll > 0 ? `${((totalReviewed / totalAll) * 100).toFixed(1)}%` : '0%',
        tone: 'ok',
      })
    );
  }

  private renderTabs(): void {
    clear(this.tabsHost);
    const review = this.stats?.review;
    const counts: Record<ReviewQueueFilter, number | undefined> = {
      pending: review?.pending,
      'low-confidence': review?.lowConfidence,
      'missing-desc': review?.missingDesc,
      'missing-default': review?.missingDefault,
      'unknown-type': review?.unknownType,
    };
    this.tabsHost.appendChild(
      segTabs(
        REVIEW_FILTERS.map((item) => ({ id: item.id, label: item.label, hint: item.hint, count: counts[item.id] })),
        this.filter,
        (id) => {
          this.filter = id as ReviewQueueFilter;
          this.selected = 0;
          store.saveUi();
          void this.loadAll();
        }
      )
    );
  }

  private renderSummary(): void {
    clear(this.summaryHost);
    const hint = REVIEW_FILTERS.find((item) => item.id === this.filter)?.hint || '';
    this.summaryHost.appendChild(
      el(
        'div',
        { class: 'review-summary-row' },
        el('span', { class: 'badge' }, `队列 ${fmtNum(this.total)} 条`),
        this.total > this.items.length ? el('span', { class: 'dim' }, `仅加载前 ${this.items.length} 条，处理后刷新`) : null,
        el('span', { class: 'dim' }, hint)
      )
    );
  }

  /* ============================ 队列渲染 ============================ */

  private renderList(): void {
    clear(this.listHost);
    if (this.items.length === 0) {
      this.listHost.appendChild(
        emptyState({
          icon: 'check-circle',
          title: '这个队列已经清空了',
          desc: '可以切换到其它审核视图，或到「字段词典」按作用域筛选继续维护。',
          actions: [
            button('刷新', { kind: 'soft', icon: 'refresh', onClick: () => void this.loadAll() }),
            button('打开字段词典', { kind: 'ghost', icon: 'book', onClick: () => store.go('dictionary') }),
          ],
        })
      );
      return;
    }
    this.items.forEach((field, index) => {
      this.listHost.appendChild(this.buildCard(field, index));
    });
  }

  private buildCard(field: KbField, index: number): HTMLElement {
    const selected = index === this.selected;
    const card = el('div', {
      class: `review-card ${selected ? 'selected' : ''}`.trim(),
      dataset: { index: String(index) },
      on: {
        click: (event) => {
          const target = event.target as HTMLElement;
          if (target.closest('button, input, textarea, select')) return;
          this.selected = index;
          this.renderList();
        },
      },
    });
    const head = el(
      'div',
      { class: 'review-card-head' },
      el('span', { class: 'review-index mono dim' }, String(index + 1)),
      el('span', { class: 'mono review-key' }, field.key),
      el('span', { class: 'badge' }, scopeLabel(field.scope)),
      confidenceBadge(field.confidence),
      valueTypeBadge(field.valueType),
      el('span', { class: 'badge review-' + (field.review?.state || 'unreviewed') }, REVIEW_LABEL[field.review?.state || 'unreviewed']),
      el('div', { class: 'spacer' }),
      el('span', { class: 'dim mono' }, `出现 ${fmtNum(field.stats?.occurrences ?? 0)} 次`)
    );
    card.appendChild(head);

    const descLine = el(
      'div',
      { class: 'review-card-desc' },
      field.desc ? el('span', {}, field.desc) : el('span', { class: 'warn-text' }, '（缺少说明）'),
      field.defaultValue ? el('span', { class: 'dim mono review-default' }, `缺省值：${field.defaultValue}`) : null,
      sourceBadge(field.source)
    );
    card.appendChild(descLine);

    const actions = el(
      'div',
      { class: 'review-card-actions' },
      button('通过', { kind: 'soft', sm: true, icon: 'check', onClick: () => void this.decide(field, 'approve') }),
      button('编辑', { kind: 'ghost', sm: true, icon: 'edit', onClick: () => this.toggleEdit(index) }),
      button('搁置', { kind: 'ghost', sm: true, icon: 'clock', onClick: () => void this.decide(field, 'defer') }),
      button('词典详情', { kind: 'ghost', sm: true, icon: 'book', onClick: () => this.openInDictionary() }),
      el('div', { class: 'spacer' }),
      el('span', { class: 'dim' }, `可信度 ${CONFIDENCE_LABEL[field.confidence?.level || 'unknown']} ${(field.confidence?.score ?? 0).toFixed(2)}`)
    );
    card.appendChild(actions);

    if (selected) {
      card.appendChild(this.buildEditor(field));
    }
    return card;
  }

  private buildEditor(field: KbField): HTMLElement {
    const desc = textArea({ value: field.desc, rows: 4, placeholder: '补充 / 修正字段说明…', className: 'review-desc' });
    const defaultValue = textInput({ value: field.defaultValue, placeholder: '缺省值（可空）', className: 'mono' });
    const valueType = selectBox(VALUE_TYPE_OPTIONS, field.valueType?.kind || 'unknown', () => undefined, { title: '值类型' });
    const note = textInput({ placeholder: '审核备注（可选，会写入历史记录）' });
    const info = el(
      'div',
      { class: 'review-card-info' },
      infoRow('来源', sourceBadge(field.source), {}),
      field.chapter ? infoRow('教程章节', field.chapter) : null,
      field.example ? infoRow('示例', field.example, { mono: true }) : null,
      field.stats?.sampleValues?.length ? infoRow('实测样本', field.stats.sampleValues.slice(0, 6).join(' / '), { mono: true }) : null
    );
    const editor = el(
      'div',
      { class: 'review-editor' },
      info,
      fieldRow('说明', desc),
      el('div', { class: 'form-grid-2' }, fieldRow('缺省值', defaultValue), fieldRow('值类型', valueType)),
      fieldRow('审核备注', note),
      el(
        'div',
        { class: 'review-editor-actions' },
        button('保存为「已编辑」', {
          kind: 'soft',
          icon: 'edit',
          onClick: () => void this.decide(field, 'edit', { desc: desc.value, defaultValue: defaultValue.value, valueType: { ...field.valueType, kind: valueType.value as ValueTypeKind } }, note.value),
        }),
        button('通过（带修改）', {
          kind: 'primary',
          icon: 'check',
          onClick: () => void this.decide(field, 'approve', { desc: desc.value, defaultValue: defaultValue.value, valueType: { ...field.valueType, kind: valueType.value as ValueTypeKind } }, note.value),
        }),
        button('仅通过', { kind: 'ghost', icon: 'check', onClick: () => void this.decide(field, 'approve', undefined, note.value) }),
        button('搁置', { kind: 'ghost', icon: 'clock', onClick: () => void this.decide(field, 'defer', undefined, note.value) })
      )
    );
    return editor;
  }

  private toggleEdit(index: number): void {
    this.selected = index;
    this.renderList();
    window.setTimeout(() => {
      const area = this.listHost.querySelector<HTMLTextAreaElement>('.review-card.selected textarea');
      if (area) area.focus();
    }, 30);
  }

  /* ============================ 决策 ============================ */

  private async decide(field: KbField, decision: 'approve' | 'edit' | 'defer', patch?: Record<string, unknown>, note?: string): Promise<void> {
    store.setStatus('busy', `正在记录审核（${field.key}）…`);
    try {
      await api.kbFieldDecision({
        scope: field.scope,
        key: field.key,
        decision,
        patch,
        note,
        reviewer: 'web',
      });
      const actionText = decision === 'approve' ? '已通过' : decision === 'edit' ? '已保存修改' : '已搁置';
      toast(`${actionText}：${field.key}`, 'ok', 2200);
      store.setStatus('ok', `${actionText}：${field.key}`);
      this.items = this.items.filter((item) => !(item.scope === field.scope && item.key === field.key));
      this.selected = Math.min(this.selected, Math.max(0, this.items.length - 1));
      this.renderList();
      // 刷新统计与队列总数
      const [stats, queue] = await Promise.all([
        api.kbStats({ silent: true }),
        api.reviewQueue({ filter: this.filter, limit: 100 }, { silent: true }),
      ]);
      this.stats = stats;
      this.total = queue.total || 0;
      this.items = Array.isArray(queue.items) ? queue.items : [];
      this.selected = Math.min(this.selected, Math.max(0, this.items.length - 1));
      this.renderStats();
      this.renderTabs();
      this.renderSummary();
      this.renderList();
    } catch (error) {
      store.setStatus('error', `审核失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async approveSelected(): Promise<void> {
    const field = this.items[this.selected];
    if (!field) return;
    await this.decide(field, 'approve');
  }

  private async deferSelected(): Promise<void> {
    const field = this.items[this.selected];
    if (!field) return;
    await this.decide(field, 'defer');
  }
}

export function renderReviewView(ctx: ViewContext): void {
  const view = new ReviewView(ctx);
  view.mount();
}

// 供 TS 未使用检查占位（构建时擦除）
void icon;
