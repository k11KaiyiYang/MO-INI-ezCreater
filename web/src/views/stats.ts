/**
 * 统计仪表盘：知识库内置 schema 分布 + 当前 ini 实测统计 + 审核进度 + 榜单。
 * 纯 CSS 柱状条，无图表库。
 *
 * 契约：GET /api/kb/stats
 */
import type { KbStats } from '../types.js';
import { api } from '../api.js';
import { store } from '../store.js';
import {
  CONFIDENCE_LABEL,
  CONFIDENCE_ORDER,
  barRows,
  button,
  emptyState,
  errorBlock,
  loadingBlock,
  pageHeader,
  panel,
  progressBar,
  scopeLabel,
  statCard,
  typeLabel,
  valueTypeLabel,
} from '../components.js';
import type { ViewContext } from '../view.js';
import { clear, el, fmtDateTime, fmtNum, fmtPercent, toPercentValue } from '../dom.js';

class StatsView {
  private host: HTMLElement;
  private bodyHost!: HTMLElement;

  constructor(ctx: ViewContext) {
    this.host = ctx.host;
  }

  mount(): void {
    clear(this.host);
    const view = el('div', { class: 'view stats-view' });
    view.appendChild(
      pageHeader('自动统计', '知识库 schema 分布 + 当前 ini 实时实测 + 审核进度。数据来自 GET /api/kb/stats。', [
        button('刷新统计', { kind: 'primary', icon: 'refresh', onClick: () => void this.load() }),
        button('字段词典', { kind: 'ghost', icon: 'book', onClick: () => store.go('dictionary') }),
        button('审核队列', { kind: 'ghost', icon: 'check-circle', onClick: () => store.go('review') }),
      ])
    );
    this.bodyHost = el('div', { class: 'stats-body' });
    view.appendChild(this.bodyHost);
    this.host.appendChild(view);
    void this.load();
  }

  private async load(): Promise<void> {
    clear(this.bodyHost);
    this.bodyHost.appendChild(loadingBlock('正在读取统计…'));
    try {
      const stats = await api.kbStats({ silent: true });
      clear(this.bodyHost);
      this.render(stats);
    } catch (error) {
      clear(this.bodyHost);
      this.bodyHost.appendChild(errorBlock(`统计加载失败：${error instanceof Error ? error.message : String(error)}`, () => void this.load()));
    }
  }

  private render(stats: KbStats): void {
    const live = stats.live || {
      sections: 0,
      byType: {},
      fieldsSeen: 0,
      knownFieldKeys: 0,
      unknownFieldKeys: 0,
      cnCoverage: 0,
      enCoverage: 0,
      fieldCoverage: 0,
      dependencyEdges: 0,
      unresolvedDependencyEdges: 0,
      duplicateKeys: 0,
    };
    const review = stats.review || {
      pending: 0,
      approved: 0,
      edited: 0,
      deferred: 0,
      lowConfidence: 0,
      missingDesc: 0,
      missingDefault: 0,
      unknownType: 0,
    };

    /* ---- 关键指标 ---- */
    const cards = el(
      'div',
      { class: 'stats-cards' },
      statCard({ label: '当前 ini 段数', value: fmtNum(live.sections), sub: `知识库索引 ${fmtNum(stats.sections)} 段`, icon: 'file', tone: 'accent' }),
      statCard({ label: '字段词条', value: fmtNum(stats.fields), sub: `内置 ${fmtNum(stats.fields)} 条（含用户覆盖）`, icon: 'book' }),
      statCard({ label: '字段实际出现', value: fmtNum(live.fieldsSeen), sub: `已知键 ${fmtNum(live.knownFieldKeys)} / 未知 ${fmtNum(live.unknownFieldKeys)}`, icon: 'list' }),
      statCard({ label: '字段覆盖率', value: fmtPercent(live.fieldCoverage), sub: '已知字段键 / 全部出现键', icon: 'chart', tone: 'ok' }),
      statCard({ label: '依赖边', value: fmtNum(live.dependencyEdges), sub: `未解析 ${fmtNum(live.unresolvedDependencyEdges)}（${live.dependencyEdges > 0 ? ((live.unresolvedDependencyEdges / live.dependencyEdges) * 100).toFixed(1) : '0.0'}%）`, icon: 'link', tone: live.unresolvedDependencyEdges > 0 ? 'warn' : 'ok' }),
      statCard({ label: '待审核字段', value: fmtNum(review.pending), sub: `已通过 ${fmtNum(review.approved)} · 已编辑 ${fmtNum(review.edited)} · 搁置 ${fmtNum(review.deferred)}`, icon: 'check-circle', tone: review.pending > 0 ? 'warn' : 'ok' }),
      statCard({ label: '重复键', value: fmtNum(live.duplicateKeys), sub: '同一段内重复出现的键', icon: 'alert', tone: live.duplicateKeys > 0 ? 'warn' : 'ok' }),
      statCard({ label: '知识库生成时间', value: stats.generatedAt ? fmtDateTime(stats.generatedAt) : '—', sub: `schema v${stats.schemaVersion ?? 2}`, icon: 'clock' })
    );
    this.bodyHost.appendChild(cards);

    /* ---- 覆盖进度 ---- */
    const coverage = el(
      'div',
      { class: 'coverage-grid' },
      progressBar(toPercentValue(live.cnCoverage), { label: '中文名覆盖', right: fmtPercent(live.cnCoverage), tone: 'ok' }),
      progressBar(toPercentValue(live.enCoverage), { label: '英文名覆盖', right: fmtPercent(live.enCoverage), tone: 'ok' }),
      progressBar(toPercentValue(live.fieldCoverage), { label: '字段词典覆盖', right: fmtPercent(live.fieldCoverage), tone: 'accent' }),
      progressBar(live.dependencyEdges > 0 ? ((live.dependencyEdges - live.unresolvedDependencyEdges) / live.dependencyEdges) * 100 : 0, {
        label: '依赖解析率',
        right: `${live.dependencyEdges > 0 ? (((live.dependencyEdges - live.unresolvedDependencyEdges) / live.dependencyEdges) * 100).toFixed(1) : '0.0'}%`,
        tone: 'ok',
      })
    );
    this.bodyHost.appendChild(panel('覆盖率', coverage, []));

    /* ---- 分布 ---- */
    const distributions = el(
      'div',
      { class: 'dist-grid' },
      panel(
        '段类型分布（当前 ini 实测）',
        barRows(
          Object.keys(live.byType || {})
            .map((type) => ({ type, count: live.byType[type] }))
            .sort((a, b) => b.count - a.count)
            .map((item) => ({ label: typeLabel(item.type), value: item.count, max: Math.max(...Object.values(live.byType || {}), 1), onClick: () => store.go('editor') }))
        ),
        []
      ),
      panel(
        '值类型分布（知识库）',
        barRows(
          Object.keys(stats.byValueType || {})
            .map((kind) => ({ kind, count: (stats.byValueType || {})[kind] }))
            .sort((a, b) => b.count - a.count)
            .map((item) => ({ label: valueTypeLabel(item.kind), value: item.count, max: Math.max(...Object.values(stats.byValueType || {}), 1) }))
        ),
        []
      ),
      panel(
        '可信度分布',
        barRows(
          CONFIDENCE_ORDER.filter((level) => (stats.byConfidence || {})[level] !== undefined).map((level) => ({
            label: `${CONFIDENCE_LABEL[level]}（${level}）`,
            value: (stats.byConfidence || {})[level] || 0,
            max: Math.max(...Object.values(stats.byConfidence || {}), 1),
          }))
        ),
        []
      ),
      panel(
        '作用域分布',
        barRows(
          Object.keys(stats.byScope || {})
            .map((scope) => ({ scope, count: (stats.byScope || {})[scope] }))
            .sort((a, b) => b.count - a.count)
            .map((item) => ({ label: scopeLabel(item.scope), value: item.count, max: Math.max(...Object.values(stats.byScope || {}), 1) }))
        ),
        []
      )
    );
    this.bodyHost.appendChild(distributions);

    /* ---- 审核进度 ---- */
    const reviewTotal = review.pending + review.approved + review.edited + review.deferred;
    const reviewBody = el(
      'div',
      { class: 'review-stats-body' },
      progressBar(reviewTotal > 0 ? ((review.approved + review.edited + review.deferred) / reviewTotal) * 100 : 0, {
        label: `已处理 ${fmtNum(review.approved + review.edited + review.deferred)} / ${fmtNum(reviewTotal)}`,
        tone: 'ok',
      }),
      el(
        'div',
        { class: 'review-stat-chips' },
        el('span', { class: 'badge review-unreviewed' }, `待审核 ${fmtNum(review.pending)}`),
        el('span', { class: 'badge review-approved' }, `已通过 ${fmtNum(review.approved)}`),
        el('span', { class: 'badge review-edited' }, `已编辑 ${fmtNum(review.edited)}`),
        el('span', { class: 'badge review-deferred' }, `已搁置 ${fmtNum(review.deferred)}`),
        el('span', { class: 'badge badge-warn' }, `低可信 ${fmtNum(review.lowConfidence)}`),
        el('span', { class: 'badge badge-warn' }, `缺说明 ${fmtNum(review.missingDesc)}`),
        el('span', { class: 'badge' }, `缺缺省值 ${fmtNum(review.missingDefault)}`),
        el('span', { class: 'badge badge-warn' }, `类型未知 ${fmtNum(review.unknownType)}`)
      )
    );
    this.bodyHost.appendChild(panel('审核进度', reviewBody, [button('去审核', { kind: 'soft', sm: true, icon: 'check-circle', onClick: () => store.go('review') })]));

    /* ---- 榜单 ---- */
    const boards = el('div', { class: 'boards-grid' });
    boards.appendChild(this.buildTopUnresolved(stats));
    boards.appendChild(this.buildTopUnknown(stats));
    this.bodyHost.appendChild(boards);

    /* ---- 知识库元信息 ---- */
    const metaBody = el(
      'div',
      { class: 'stats-meta' },
      el('div', { class: 'info-row' }, el('span', { class: 'info-label' }, '生成器'), el('span', { class: 'info-value mono' }, stats.generator || '—')),
      el('div', { class: 'info-row' }, el('span', { class: 'info-label' }, '生成时间'), el('span', { class: 'info-value mono' }, stats.generatedAt ? fmtDateTime(stats.generatedAt) : '—')),
      el('div', { class: 'info-row' }, el('span', { class: 'info-label' }, '教程文档'), el('span', { class: 'info-value mono' }, stats.tutorialDoc || '—')),
      el('div', { class: 'info-row' }, el('span', { class: 'info-label' }, '原版备份目录'), el('span', { class: 'info-value mono' }, stats.officialBackupDir || '—')),
      el('div', { class: 'info-row' }, el('span', { class: 'info-label' }, '当前 ini'), el('span', { class: 'info-value mono' }, `${fmtNum(live.sections)} 段 · ${fmtNum(live.fieldsSeen)} 个字段出现`))
    );
    this.bodyHost.appendChild(panel('知识库信息', metaBody, []));
  }

  private buildTopUnresolved(stats: KbStats): HTMLElement {
    const rows = stats.topUnresolved || [];
    const body = el('div', { class: 'board-body' });
    if (rows.length === 0) {
      body.appendChild(emptyState({ icon: 'check-circle', title: '没有未解析依赖', desc: '当前 ini 中所有字段依赖都能解析到目标段。' }));
    } else {
      const max = Math.max(...rows.map((row) => row.count), 1);
      for (const row of rows.slice(0, 20)) {
        body.appendChild(
          el(
            'div',
            { class: 'board-row' },
            el('span', { class: 'board-label mono' }, row.field || '—'),
            el('span', { class: 'badge' }, row.targetRegistry || '—'),
            el('span', { class: 'bar-track board-track' }, el('span', { class: 'bar-fill', style: { width: `${(row.count / max) * 100}%` } })),
            el('span', { class: 'board-num mono' }, fmtNum(row.count))
          )
        );
      }
    }
    return panel('未解析依赖 Top（字段 → 目标注册表）', body, []);
  }

  private buildTopUnknown(stats: KbStats): HTMLElement {
    const rows = stats.topUnknownFields || [];
    const body = el('div', { class: 'board-body' });
    if (rows.length === 0) {
      body.appendChild(emptyState({ icon: 'check-circle', title: '没有未知字段', desc: '当前 ini 中出现的字段都能在词典中找到。' }));
    } else {
      const max = Math.max(...rows.map((row) => row.count), 1);
      for (const row of rows.slice(0, 20)) {
        body.appendChild(
          el(
            'div',
            { class: 'board-row' },
            el('span', { class: 'board-label mono' }, row.key),
            el('span', { class: 'badge' }, row.scope),
            el('span', { class: 'bar-track board-track' }, el('span', { class: 'bar-fill', style: { width: `${(row.count / max) * 100}%` } })),
            el('span', { class: 'board-num mono' }, fmtNum(row.count)),
            button('去补充', { kind: 'ghost', sm: true, icon: 'book', onClick: () => { store.state.ui.dictionaryFocus = { scope: row.scope, key: row.key, query: row.key }; store.go('dictionary'); } })
          )
        );
      }
    }
    return panel('未知字段 Top（出现次数）', body, []);
  }
}

export function renderStatsView(ctx: ViewContext): void {
  const view = new StatsView(ctx);
  view.mount();
}
