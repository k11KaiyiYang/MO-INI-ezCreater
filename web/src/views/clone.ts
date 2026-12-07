/**
 * 克隆新建单位视图：
 * 选择基础单位 → 填新注册名/中英文名 → 选项（Image/UIName/深度武器/精英武器）→ 对比单位差异 → 预览 → 执行。
 *
 * 契约：GET /api/clone/options/:file/:name、POST /api/clone/preview、POST /api/clone/execute
 */
import type { CloneOptions, ClonePreview, CloneRequest, FileId, SectionMeta } from '../types.js';
import { ApiError, api } from '../api.js';
import { store } from '../store.js';
import {
  button,
  checkbox,
  confidenceBadge,
  emptyState,
  errorBlock,
  fieldRow,
  fileBadge,
  iconButton,
  loadingBlock,
  openModal,
  pageHeader,
  panel,
  searchInput,
  textInput,
  toast,
  typeBadge,
} from '../components.js';
import type { ViewContext } from '../view.js';
import { clear, copyText, el, fmtNum, icon } from '../dom.js';

function validateNewName(name: string): string | null {
  const value = name.trim();
  if (!value) return '新注册名不能为空';
  if (value.length > 31) return '新注册名不能超过 31 个字符';
  if (!/^[A-Za-z0-9_.-]+$/.test(value)) return '新注册名只能包含字母、数字、下划线、点和短横线';
  return null;
}

function buildCloneRequest(base: { file: FileId; name: string }, form: CloneFormState): CloneRequest {
  return {
    base: { file: base.file, name: base.name },
    newName: form.newName.trim(),
    cn: form.cn.trim(),
    en: form.en.trim(),
    options: {
      keepImage: form.keepImage,
      keepUIName: form.keepUIName,
      deepWeapons: form.deepWeapons,
      eliteWeapons: form.eliteWeapons,
    },
    compareWith: form.compareFile && form.compareName ? { file: form.compareFile, name: form.compareName } : null,
  };
}

interface CloneFormState {
  newName: string;
  cn: string;
  en: string;
  keepImage: boolean;
  keepUIName: boolean;
  deepWeapons: boolean;
  eliteWeapons: boolean;
  compareFile: FileId | null;
  compareName: string | null;
}

class CloneView {
  private host: HTMLElement;
  private dispose: (fn: () => void) => void;
  private optionsData: Awaited<ReturnType<typeof api.cloneOptions>> | null = null;
  private preview: ClonePreview | null = null;
  private nameInput: HTMLInputElement | null = null;
  private form: CloneFormState = {
    newName: '',
    cn: '',
    en: '',
    keepImage: true,
    keepUIName: true,
    deepWeapons: false,
    eliteWeapons: false,
    compareFile: null,
    compareName: null,
  };
  private comparing = false;

  constructor(ctx: ViewContext) {
    this.host = ctx.host;
    this.dispose = ctx.onDispose;
  }

  mount(): void {
    const target = store.state.cloneTarget;
    if (!target) {
      this.renderPicker();
      return;
    }
    void this.renderForm(target.file, target.name);
  }

  /* ============================ 选择基础单位 ============================ */

  private renderPicker(): void {
    clear(this.host);
    const resultsHost = el('div', { class: 'clone-picker-results' });
    const search = searchInput('搜索要克隆的基础单位（中文名 / 英文名 / 注册名）', '', (value) => {
      void this.searchBases(value, resultsHost);
    });
    const wrap = el(
      'div',
      { class: 'view clone-view' },
      pageHeader('克隆新建单位', '选择基础单位后，复制其全部字段并生成新的注册名与注册行；可深度克隆武器/弹头/抛射体。', [
        button('返回编辑器', { kind: 'ghost', icon: 'arrow-left', onClick: () => store.go('editor') }),
      ]),
      el(
        'div',
        { class: 'clone-picker' },
        el('div', { class: 'clone-picker-search' }, search),
        el('p', { class: 'field-hint' }, '提示：也可以在编辑器中打开任意段后按 Ctrl+N，或右键搜索结果「以此为基础克隆」。'),
        resultsHost
      )
    );
    this.host.appendChild(wrap);
    clear(resultsHost);
    resultsHost.appendChild(emptyState({ icon: 'copy', title: '输入关键词开始选择', desc: '克隆会新建段与注册行，并写入「创建于 / 克隆自 / 中文名 / 英文名」标记注释；不会自动创建 artmo 模型段。' }));
  }

  private async searchBases(query: string, host: HTMLElement): Promise<void> {
    clear(host);
    host.appendChild(loadingBlock('搜索中…'));
    try {
      const result = await api.search({ q: query, limit: 100 }, { silent: true });
      clear(host);
      if (!result.items || result.items.length === 0) {
        host.appendChild(emptyState({ icon: 'search', title: '没有匹配的段', desc: '换一个关键词再试。' }));
        return;
      }
      const list = el('div', { class: 'clone-base-list' });
      for (const item of result.items) {
        list.appendChild(this.buildBaseOption(item.meta));
      }
      host.appendChild(list);
    } catch (error) {
      clear(host);
      host.appendChild(errorBlock(`搜索失败：${error instanceof Error ? error.message : String(error)}`, () => void this.searchBases(query, host)));
    }
  }

  private buildBaseOption(meta: SectionMeta): HTMLElement {
    return el(
      'button',
      {
        class: 'clone-base-item',
        type: 'button',
        on: { click: () => store.go('clone', meta.file, meta.name) },
      },
      typeBadge(meta.type),
      el('span', { class: 'mono clone-base-name' }, meta.name),
      el('span', { class: 'clone-base-cn' }, meta.cn || '（无中文名）'),
      el('span', { class: 'dim clone-base-file' }, meta.file === 'rulesmo' ? 'rulesmo' : 'artmo'),
      icon('chevron-right', 14)
    );
  }

  /* ============================ 克隆表单 ============================ */

  private async renderForm(file: FileId, name: string): Promise<void> {
    clear(this.host);
    const wrap = el('div', { class: 'view clone-view' });
    wrap.appendChild(
      pageHeader('克隆新建单位', `${file === 'rulesmo' ? 'rulesmo.ini' : 'artmo.ini'} → 以 [${name}] 为基础克隆`, [
        button('返回编辑器', { kind: 'ghost', icon: 'arrow-left', onClick: () => store.go('editor') }),
        button('换个基础单位', { kind: 'ghost', icon: 'search', onClick: () => store.go('clone') }),
      ])
    );
    const loading = el('div', { class: 'clone-loading' }, loadingBlock('正在读取克隆选项…'));
    wrap.appendChild(loading);
    this.host.appendChild(wrap);
    try {
      const data = await api.cloneOptions(file, name);
      this.optionsData = data;
      this.form.newName = data.suggested?.name || `${name}_COPY`;
      this.form.cn = data.suggested?.cn || data.base.cn || '';
      this.form.en = data.suggested?.en || data.base.en || '';
      loading.remove();
      wrap.appendChild(this.buildFormBody(data));
    } catch (error) {
      loading.remove();
      wrap.appendChild(errorBlock(`读取克隆选项失败：${error instanceof Error ? error.message : String(error)}`, () => void this.renderForm(file, name)));
    }
  }

  private buildFormBody(data: NonNullable<typeof this.optionsData>): HTMLElement {
    const form = el('div', { class: 'clone-layout' });

    /* 基础单位信息 */
    const baseCard = panel(
      '基础单位',
      el(
        'div',
        { class: 'clone-base-card' },
        el(
          'div',
          { class: 'clone-base-head' },
          typeBadge(data.base.type),
          el('span', { class: 'mono clone-base-name' }, data.base.name),
          el('span', { class: 'clone-base-cn' }, data.base.cn || '（无中文名）'),
          el('div', { class: 'spacer' }),
          button('在编辑器中打开', { kind: 'ghost', sm: true, icon: 'external', onClick: () => store.openSection(data.base.file, data.base.name) })
        ),
        el(
          'div',
          { class: 'clone-base-meta' },
          fileBadge(data.base.file),
          el('span', { class: 'dim' }, `第 ${fmtNum(data.base.line)} 行`),
          data.base.en ? el('span', { class: 'dim' }, data.base.en) : null
        ),
        el(
          'div',
          { class: 'clone-deep-info' },
          el('span', { class: 'dim' }, '可深度克隆：'),
          el('span', { class: 'badge' }, `武器 ${data.deep?.weapons?.length || 0}`),
          el('span', { class: 'badge' }, `抛射体 ${data.deep?.projectiles?.length || 0}`),
          el('span', { class: 'badge' }, `弹头 ${data.deep?.warheads?.length || 0}`),
          el('span', { class: 'badge' }, `精英武器 ${data.deep?.eliteWeapons?.length || 0}`),
          el('span', { class: 'dim' }, `注册表：${data.registry?.name || '—'}（下一个编号 ${data.registry?.nextId ?? '—'}）`)
        )
      )
    );

    /* 表单 */
    const nameInput = textInput({
      value: this.form.newName,
      placeholder: '例如 PANTHER2（字母/数字/下划线/点/短横线，≤31 字符）',
      className: 'mono',
      onInput: (value) => {
        this.form.newName = value;
        nameError.hidden = true;
      },
    });
    const nameError = el('p', { class: 'field-error', hidden: true });
    this.nameInput = nameInput;
    const cnInput = textInput({ value: this.form.cn, placeholder: '中文显示名（可留空）', onInput: (value) => (this.form.cn = value) });
    const enInput = textInput({ value: this.form.en, placeholder: '英文显示名（可留空）', onInput: (value) => (this.form.en = value) });

    const optionsGroup = el(
      'div',
      { class: 'clone-options' },
      checkbox('保留 Image=（模型引用，不写则使用新注册名）', this.form.keepImage, (checked) => {
        this.form.keepImage = checked;
        this.invalidatePreview();
      }),
      checkbox('保留 UIName=（中文名引用，沿用原型）', this.form.keepUIName, (checked) => {
        this.form.keepUIName = checked;
        this.invalidatePreview();
      }),
      checkbox(`深度克隆武器/弹头/抛射体${data.deep?.weapons?.length ? `（${data.deep.weapons.length} 个）` : ''}`, this.form.deepWeapons, (checked) => {
        this.form.deepWeapons = checked;
        this.invalidatePreview();
      }),
      checkbox(`深度克隆精英武器（_P 后缀）${data.deep?.eliteWeapons?.length ? `（${data.deep.eliteWeapons.length} 个）` : ''}`, this.form.eliteWeapons, (checked) => {
        this.form.eliteWeapons = checked;
        this.invalidatePreview();
      })
    );

    const compareSelect = el('select', { class: 'input select' });
    compareSelect.appendChild(el('option', { value: '' }, '（不对比）'));
    for (const candidate of data.compareCandidates || []) {
      compareSelect.appendChild(el('option', { value: `${candidate.file}:${candidate.name}` }, `[${candidate.name}] ${candidate.cn || ''}`));
    }
    compareSelect.addEventListener('change', () => {
      const parts = compareSelect.value.split(':');
      this.form.compareFile = parts[0] === 'artmo' ? 'artmo' : parts[0] === 'rulesmo' ? 'rulesmo' : null;
      this.form.compareName = parts[1] || null;
      void this.updateComparePreview();
    });

    const formPanel = panel(
      '新单位信息',
      el(
        'div',
        { class: 'clone-form' },
        fieldRow('新注册名（必填）', nameInput),
        nameError,
        el('div', { class: 'form-grid-2' }, fieldRow('中文名', cnInput), fieldRow('英文名', enInput)),
        fieldRow('克隆选项', optionsGroup),
        fieldRow('对比单位', compareSelect, '选择另一个单位后，预览会列出「+ 对比有而克隆无 / − 克隆有而对比无 / ≠ 值不同」的差异，供你决定是否补充。'),
        el(
          'div',
          { class: 'clone-actions' },
          button('预览克隆结果', {
            kind: 'soft',
            icon: 'swap',
            onClick: () => void this.runPreview(),
          }),
          button('执行克隆', {
            kind: 'primary',
            icon: 'copy',
            onClick: () => void this.tryExecute(),
          }),
          el('span', { class: 'dim' }, '执行前会再次确认；克隆不会覆盖任何已有段。')
        )
      ),
      []
    );

    form.appendChild(baseCard);
    form.appendChild(formPanel);
    const previewHost = el('div', { class: 'clone-preview-host', dataset: { role: 'clone-preview' } });
    form.appendChild(previewHost);
    return form;
  }

  private invalidatePreview(): void {
    this.preview = null;
    const host = this.host.querySelector<HTMLElement>('[data-role="clone-preview"]');
    if (host) clear(host);
  }

  private currentRequest(): CloneRequest | null {
    const data = this.optionsData;
    if (!data) return null;
    if (this.nameInput) this.form.newName = this.nameInput.value;
    const error = validateNewName(this.form.newName);
    if (error) return null;
    return buildCloneRequest({ file: data.base.file, name: data.base.name }, this.form);
  }

  private async updateComparePreview(): Promise<void> {
    if (!this.form.compareName) {
      this.invalidatePreview();
      return;
    }
    await this.runPreview(true);
  }

  private async runPreview(silent = false): Promise<void> {
    const data = this.optionsData;
    const host = this.host.querySelector<HTMLElement>('[data-role="clone-preview"]');
    if (!data || !host) return;
    const request = this.currentRequest();
    if (!request) {
      const error = validateNewName(this.form.newName);
      if (!silent && error) {
        toast(error, 'warn', 3200);
        if (this.nameInput) this.nameInput.focus();
      }
      return;
    }
    clear(host);
    host.appendChild(loadingBlock('正在生成克隆预览…'));
    try {
      const preview = await api.clonePreview(request);
      this.preview = preview;
      clear(host);
      host.appendChild(this.buildPreviewPanel(preview, request));
    } catch (error) {
      clear(host);
      if (error instanceof ApiError) {
        host.appendChild(errorBlock(error.message, () => void this.runPreview(silent)));
      } else {
        host.appendChild(errorBlock(String(error), () => void this.runPreview(silent)));
      }
    }
  }

  private buildPreviewPanel(preview: ClonePreview, request: CloneRequest): HTMLElement {
    const conflicts = preview.conflicts || [];
    const registration = preview.registration;
    const wrap = el('div', { class: 'clone-preview' });

    if (conflicts.length > 0) {
      wrap.appendChild(
        el(
          'div',
          { class: 'issue-banner issue-danger' },
          icon('warning', 16),
          el('div', {}, el('strong', {}, '存在冲突，无法执行：'), el('ul', { class: 'warning-list' }, ...conflicts.map((item) => el('li', {}, item))))
        )
      );
    }

    wrap.appendChild(
      panel(
        '注册行',
        el(
          'div',
          { class: 'registration-preview' },
          fileBadge(registration?.file || request.base.file),
          el('span', { class: 'badge' }, registration?.registry || '注册表'),
          el('span', { class: 'mono' }, registration?.text || '（服务端未返回注册行预览）'),
          registration?.line ? el('span', { class: 'dim' }, `第 ${fmtNum(registration.line)} 行`) : null
        ),
        []
      )
    );

    const sectionsPanel = panel(
      `将写入的段（${preview.newSections?.length || 0}）`,
      el(
        'div',
        { class: 'clone-new-sections' },
        ...(preview.newSections || []).map((section) =>
          el(
            'div',
            { class: 'clone-new-section' },
            el(
              'div',
              { class: 'clone-new-section-head' },
              typeBadge(section.type),
              el('span', { class: 'mono' }, section.name),
              fileBadge(section.file),
              el('div', { class: 'spacer' }),
              button('复制段文本', {
                kind: 'ghost',
                sm: true,
                icon: 'copy',
                onClick: () => void copyText(section.raw).then((ok) => toast(ok ? '已复制段文本' : '复制失败', ok ? 'ok' : 'error', 2000)),
              })
            ),
            el('pre', { class: 'raw-pre clone-raw-pre' }, section.raw)
          )
        )
      ),
      []
    );
    wrap.appendChild(sectionsPanel);

    const compare = preview.compare;
    if (compare && (compare.added?.length || compare.removed?.length || compare.changed?.length)) {
      const compareBody = el('div', { class: 'compare-body' });
      if (compare.added?.length) {
        compareBody.appendChild(
          el(
            'div',
            { class: 'compare-group compare-added' },
            el('h4', {}, `+ 对比有而克隆无（${compare.added.length}）`, el('span', { class: 'dim' }, '建议补充，例如建造前提')),
            el('div', { class: 'compare-chips' }, ...compare.added.map((key) => el('span', { class: 'chip chip-add mono' }, key)))
          )
        );
      }
      if (compare.removed?.length) {
        compareBody.appendChild(
          el(
            'div',
            { class: 'compare-group compare-removed' },
            el('h4', {}, `− 克隆有而对比无（${compare.removed.length}）`),
            el('div', { class: 'compare-chips' }, ...compare.removed.map((key) => el('span', { class: 'chip chip-del mono' }, key)))
          )
        );
      }
      if (compare.changed?.length) {
        const table = el('table', { class: 'preview-table' });
        table.appendChild(el('thead', {}, el('tr', {}, el('th', {}, '字段'), el('th', {}, '克隆值（基础）'), el('th', {}, '对比值'), el('th', {}, ''))));
        const tbody = el('tbody');
        for (const change of compare.changed) {
          tbody.appendChild(
            el(
              'tr',
              {},
              el('td', { class: 'mono' }, change.key),
              el('td', { class: 'mono' }, change.base || '（空）'),
              el('td', { class: 'mono' }, change.compare || '（空）'),
              el(
                'td',
                { class: 'align-right' },
                button('复制对比值', {
                  kind: 'ghost',
                  sm: true,
                  icon: 'copy',
                  onClick: () => void copyText(change.compare).then((ok) => toast(ok ? '已复制对比值' : '复制失败', ok ? 'ok' : 'error', 2000)),
                })
              )
            )
          );
        }
        table.appendChild(tbody);
        compareBody.appendChild(el('h4', {}, `≠ 值不同（${compare.changed.length}）`));
        compareBody.appendChild(el('div', { class: 'preview-table-wrap' }, table));
        compareBody.appendChild(el('p', { class: 'field-hint' }, '提示：对比差异仅作参考。API 契约的克隆请求不包含「采用对比值」字段；如需采用，请在克隆完成后到编辑器中直接修改。'));
      }
      wrap.appendChild(panel('对比单位差异', compareBody, []));
    }

    if (preview.warnings?.length) {
      wrap.appendChild(panel('警告', el('ul', { class: 'warning-list' }, ...preview.warnings.map((item) => el('li', {}, item))), []));
    }

    wrap.appendChild(
      el(
        'div',
        { class: 'clone-confirm-row' },
        button('执行克隆', { kind: 'primary', icon: 'copy', onClick: () => void this.tryExecute() }),
        el('span', { class: 'dim' }, `将新建段 [${request.newName}] 并写入注册行；执行前自动备份。`)
      )
    );
    return wrap;
  }

  private async tryExecute(): Promise<void> {
    const request = this.currentRequest();
    const data = this.optionsData;
    if (!data) return;
    if (!request) {
      toast(validateNewName(this.form.newName) || '请先填写新注册名', 'warn', 3200);
      return;
    }
    const options = request.options;
    const optionText = [
      options.keepImage ? '保留 Image=' : '不写 Image=',
      options.keepUIName ? '保留 UIName=' : '不写 UIName=',
      options.deepWeapons ? '深度克隆武器' : '不深度克隆武器',
      options.eliteWeapons ? '深度克隆精英武器' : '不深度克隆精英武器',
      request.compareWith ? `对比 ${request.compareWith.name}` : '不对比',
    ].join(' · ');
    openModal({
      title: '确认执行克隆',
      subtitle: '会写入 ini 并自动备份，请确认以下信息',
      size: 'md',
      body: el(
        'div',
        { class: 'confirm-body' },
        el('p', {}, `基础单位：`, el('strong', { class: 'mono' }, `[${data.base.name}]`), data.base.cn ? ` ${data.base.cn}` : ''),
        el('p', {}, `新注册名：`, el('strong', { class: 'mono' }, request.newName)),
        el('p', {}, `中文名：${request.cn || '（空）'}　英文名：${request.en || '（空）'}`),
        el('p', { class: 'dim' }, `选项：${optionText}`),
        el('p', { class: 'dim' }, `注册表：${data.registry?.name || '—'}，编号 ${data.registry?.nextId ?? '—'}`),
        !this.preview ? el('p', { class: 'warn-text' }, '尚未生成预览；建议先点「预览克隆结果」检查将写入的内容。') : null
      ),
      actions: [
        { label: '取消', kind: 'ghost' },
        {
          label: '确认克隆',
          kind: 'primary',
          icon: 'copy',
          onClick: async () => {
            await this.execute(request);
          },
        },
      ],
    });
  }

  private async execute(request: CloneRequest): Promise<void> {
    store.setStatus('busy', '正在执行克隆（备份 + 写入 + 注册）…');
    try {
      const result = await api.cloneExecute(request);
      store.setStatus('ok', `克隆完成：[${request.newName}]，备份 ${result.backups?.length || 0} 份`);
      await store.refreshMeta({ silent: true });
      const created = result.created || [];
      const links = result.links || [];
      openModal({
        title: '克隆完成',
        size: 'md',
        body: el(
          'div',
          {},
          el('p', {}, `已创建 ${created.length} 个段，注册行：`),
          el('pre', { class: 'raw-pre' }, result.registration?.text || '（无）'),
          links.length > 0
            ? el(
                'div',
                { class: 'clone-links-result', dataset: { role: 'clone-links-result' } },
                el('p', { class: 'ok-text' }, `已自动记录 ${links.length} 条挂载关系（可在「自建内容」查看/调整）：`),
                el(
                  'ul',
                  { class: 'clone-links-list' },
                  ...links.slice(0, 8).map((link) =>
                    el(
                      'li',
                      { class: 'mono' },
                      `[${link.childName}] → [${link.parentName}]`
                    )
                  ),
                  links.length > 8 ? el('li', { class: 'dim' }, `… 其余 ${links.length - 8} 条`) : null
                )
              )
            : el('p', { class: 'dim' }, '没有需要自动挂载的子段（单段克隆）。'),
          result.warnings?.length ? el('ul', { class: 'warning-list' }, ...result.warnings.map((item) => el('li', {}, item))) : null,
          created.length ? el('p', { class: 'dim' }, `新建段：${created.map((item) => `[${item.name}]`).join('、')}`) : null
        ),
        actions: [
          {
            label: '在编辑器中打开新段',
            kind: 'primary',
            icon: 'external',
            onClick: () => {
              const first = created[0];
              if (first) {
                store.openSection(first.file, first.name);
              } else {
                store.go('editor');
              }
            },
          },
          { label: '去自建内容查看', kind: 'soft', icon: 'folder', onClick: () => store.go('created') },
          { label: '继续克隆', kind: 'ghost', onClick: () => void this.renderForm(request.base.file, request.base.name) },
          { label: '关闭', kind: 'ghost' },
        ],
      });
      toast(
        links.length > 0 ? `克隆完成：[${request.newName}]，已自动记录 ${links.length} 条挂载关系` : `克隆完成：[${request.newName}]`,
        'ok',
        4200
      );
    } catch (error) {
      store.setStatus('error', `克隆失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

export function renderCloneView(ctx: ViewContext): void {
  const view = new CloneView(ctx);
  view.mount();
}
