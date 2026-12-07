/**
 * 备份与导入视图：
 * - 备份列表（rulesmo/artmo 切换、手动备份、用备份回滚）
 * - 导入 INI（路径输入 + 浏览器文件选择做客户端 SHA-256/sameAsCurrent 提示 → inspect → execute）
 * - 回滚为原版 ini（强确认）
 * - 变更日志（分页 + 导出 7 列 TSV）
 *
 * 契约：GET/POST /api/backups、POST /api/import/inspect、POST /api/import/execute、
 *       POST /api/restore、GET /api/log、GET /api/log/export.tsv
 */
import type { BackupsResult, ChangeLogItem, FileId, ImportInspect } from '../types.js';
import { api } from '../api.js';
import { store } from '../store.js';
import {
  button,
  confirmDialog,
  copyButton,
  dataTable,
  emptyState,
  errorBlock,
  fieldRow,
  fileBadge,
  infoRow,
  loadingBlock,
  openModal,
  pageHeader,
  pagination,
  panel,
  promptDialog,
  selectBox,
  textInput,
  toast,
  toastError,
  type TableColumn,
} from '../components.js';
import type { ViewContext } from '../view.js';
import { clear, downloadText, el, fmtBytes, fmtDateTime, fmtNum, icon } from '../dom.js';

const LOG_PAGE_SIZE = 200;

class BackupView {
  private host: HTMLElement;
  private dispose: (fn: () => void) => void;
  private backupFile: FileId = 'rulesmo';
  private backups: BackupsResult | null = null;
  private backupHost!: HTMLElement;
  private importHost!: HTMLElement;
  private restoreHost!: HTMLElement;
  private logHost!: HTMLElement;
  private logPagerHost!: HTMLElement;
  private logFile: FileId | '' = '';
  private logPage = 0;
  private importTarget: FileId | '' = '';
  private inspectResult: ImportInspect | null = null;
  private inspectHost!: HTMLElement;
  private pathInput: HTMLInputElement | null = null;
  private targetSelect: HTMLSelectElement | null = null;
  private clientFileHint: HTMLElement | null = null;

  constructor(ctx: ViewContext) {
    this.host = ctx.host;
    this.dispose = ctx.onDispose;
  }

  mount(): void {
    clear(this.host);
    const savedFile = store.state.ui.backupFile;
    if (savedFile === 'artmo' || savedFile === 'rulesmo') this.backupFile = savedFile;
    const view = el('div', { class: 'view backup-view' });
    view.appendChild(
      pageHeader('备份与导入', '备份目录中的历史备份可回滚；导入会先备份当前文件再覆盖并记录变更日志。请先关闭游戏再执行写操作。', [
        button('刷新', { kind: 'ghost', icon: 'refresh', onClick: () => void this.loadAll() }),
      ])
    );
    this.backupHost = el('div', { class: 'backup-section' });
    this.importHost = el('div', { class: 'import-section' });
    this.restoreHost = el('div', { class: 'restore-section' });
    this.logHost = el('div', { class: 'log-section' });
    view.appendChild(this.backupHost);
    view.appendChild(this.importHost);
    view.appendChild(this.restoreHost);
    view.appendChild(this.logHost);
    this.host.appendChild(view);
    this.dispose(store.registerUiProvider(() => ({ backupFile: this.backupFile })));
    void this.loadAll();
  }

  private async loadAll(): Promise<void> {
    await Promise.all([this.loadBackups(), this.loadLogs()]);
    this.renderImportSection();
    this.renderRestoreSection();
  }

  /* ============================ 备份 ============================ */

  private async loadBackups(): Promise<void> {
    clear(this.backupHost);
    this.backupHost.appendChild(loadingBlock('正在读取备份列表…'));
    try {
      const result = await api.backups(this.backupFile, 200, { silent: true });
      this.backups = result;
      this.renderBackups();
    } catch (error) {
      clear(this.backupHost);
      this.backupHost.appendChild(errorBlock(`备份列表读取失败：${error instanceof Error ? error.message : String(error)}`, () => void this.loadBackups()));
    }
  }

  private renderBackups(): void {
    clear(this.backupHost);
    const result = this.backups;
    const fileToggle = el(
      'div',
      { class: 'seg-tabs' },
      ...(['rulesmo', 'artmo'] as FileId[]).map((file) =>
        el(
          'button',
          {
            class: `seg-tab ${this.backupFile === file ? 'active' : ''}`.trim(),
            type: 'button',
            on: {
              click: () => {
                this.backupFile = file;
                store.saveUi();
                void this.loadBackups();
              },
            },
          },
          el('span', {}, file === 'rulesmo' ? 'rulesmo.ini' : 'artmo.ini')
        )
      )
    );
    const toolbar = el(
      'div',
      { class: 'backup-toolbar' },
      fileToggle,
      el('div', { class: 'spacer' }),
      el('span', { class: 'dim mono backup-dir', title: result?.dir || '' }, result?.dir || '—'),
      button('手动备份', {
        kind: 'primary',
        icon: 'save',
        sm: true,
        onClick: () => void this.promptManualBackup(),
      }),
      copyButton(() => result?.dir || '', '复制备份目录路径')
    );

    const body = el('div', { class: 'backup-body' });
    body.appendChild(toolbar);
    if (!result || !result.items || result.items.length === 0) {
      body.appendChild(
        emptyState({
          icon: 'database',
          title: '还没有备份',
          desc: '保存修改时程序会自动备份，也可以点「手动备份」立即创建一份。',
          actions: [button('手动备份', { kind: 'soft', icon: 'save', onClick: () => void this.promptManualBackup() })],
        })
      );
    } else {
      const columns: TableColumn<{ name: string; path: string; bytes: number; mtime: string; reason: string }>[] = [
        { key: 'name', title: '备份文件', render: (item) => el('span', { class: 'mono backup-name', title: item.path }, item.name) },
        { key: 'reason', title: '说明', width: '140px', render: (item) => el('span', { class: 'badge' }, item.reason || '自动') },
        { key: 'bytes', title: '大小', width: '90px', align: 'right', render: (item) => el('span', { class: 'mono dim' }, fmtBytes(item.bytes)) },
        { key: 'mtime', title: '时间', width: '170px', render: (item) => el('span', { class: 'mono dim' }, fmtDateTime(item.mtime)) },
        {
          key: 'actions',
          title: '操作',
          width: '150px',
          render: (item) =>
            el(
              'div',
              { class: 'row-actions' },
              button('回滚到此备份', {
                kind: 'ghost',
                sm: true,
                icon: 'undo',
                onClick: () => void this.rollbackToBackup(item.path, item.name),
              }),
              copyButton(() => item.path, '复制完整路径')
            ),
        },
      ];
      body.appendChild(
        dataTable({
          columns,
          rows: result.items,
          compact: true,
          empty: el('p', { class: 'dim' }, '没有备份。'),
        })
      );
      body.appendChild(
        el(
          'div',
          { class: 'backup-foot dim' },
          `共 ${fmtNum(result.total)} 份备份 · 保留最近 ${fmtNum(result.retainCount)} 份（可在设置中修改）· 保存修改时会自动清理超出保留数的自动备份`
        )
      );
    }
    this.backupHost.appendChild(panel('历史备份', body, []));
  }

  private async promptManualBackup(): Promise<void> {
    const note = await promptDialog({
      title: `手动备份 ${this.backupFile === 'rulesmo' ? 'rulesmo.ini' : 'artmo.ini'}`,
      label: '备份说明（可留空，会写入文件名）',
      placeholder: '例如：改单位前',
      confirmText: '立即备份',
    });
    if (note === null) return;
    await this.createBackup(note);
  }

  private async createBackup(note: string): Promise<void> {
    store.setStatus('busy', '正在创建备份…');
    try {
      const backup = await api.createBackup(this.backupFile, note || undefined);
      store.setStatus('ok', `已创建备份：${backup.name}`);
      toast(`已创建备份：${backup.name}`, 'ok', 3200);
      await this.loadBackups();
    } catch (error) {
      store.setStatus('error', `备份失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async rollbackToBackup(path: string, name: string): Promise<void> {
    const ok = await confirmDialog({
      title: '用备份回滚 ini？',
      message: `将用备份「${name}」覆盖当前 ${this.backupFile === 'rulesmo' ? 'rulesmo.ini' : 'artmo.ini'}。覆盖前会再次自动备份当前文件（…_导入前_…），并记录变更日志。`,
      body: el('p', { class: 'warn-text' }, '回滚会丢弃当前文件内容与所有未保存修改，请确认已关闭游戏。'),
      confirmText: '回滚到此备份',
      danger: true,
    });
    if (!ok) return;
    for (const tab of store.state.tabs) tab.pending.clear();
    store.setStatus('busy', '正在用备份覆盖并重新加载…');
    try {
      const result = await api.importExecute(path, this.backupFile, store.expectedSha());
      await store.refreshMeta({ silent: true });
      await Promise.all(store.state.tabs.map((tab) => store.loadTab(tab, true)));
      store.setStatus('ok', `已回滚到备份：${name}`);
      toast(`已回滚到备份：${name}`, 'ok', 4000);
      const warnings = (result as unknown as { warnings?: string[] }).warnings;
      if (warnings && warnings.length) {
        openModal({ title: '回滚完成，但有警告', size: 'md', body: el('ul', { class: 'warning-list' }, ...warnings.map((item) => el('li', {}, item))), actions: [{ label: '知道了', kind: 'primary' }] });
      }
      await this.loadBackups();
    } catch (error) {
      store.setStatus('error', `回滚失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /* ============================ 导入 INI ============================ */

  private renderImportSection(): void {
    clear(this.importHost);
    this.pathInput = textInput({
      placeholder: '服务端可访问的 ini 路径，例如 D:\\Mental Omega\\iniviewer\\工具备份\\20261125-221500-000_备份_rulesmo.ini',
      className: 'mono import-path-input',
      onEnter: () => void this.inspectImport(),
    });
    this.targetSelect = selectBox(
      [
        { value: '', label: '自动识别（推荐）' },
        { value: 'rulesmo', label: 'rulesmo.ini' },
        { value: 'artmo', label: 'artmo.ini' },
      ],
      this.importTarget,
      (value) => {
        this.importTarget = value === 'rulesmo' || value === 'artmo' ? value : '';
      },
      { title: '目标文件' }
    );
    this.inspectHost = el('div', { class: 'import-inspect' });
    this.clientFileHint = el('div', { class: 'client-file-hint' });

    const filePicker = el('input', { type: 'file', accept: '.ini,text/plain', style: { display: 'none' } });
    filePicker.addEventListener('change', () => {
      const file = filePicker.files && filePicker.files[0];
      if (file) void this.handleClientFile(file);
      filePicker.value = '';
    });

    const actions = el(
      'div',
      { class: 'import-actions' },
      button('浏览本地文件…', { kind: 'ghost', icon: 'folder', onClick: () => filePicker.click() }),
      button('检视文件', { kind: 'soft', icon: 'search', onClick: () => void this.inspectImport() }),
      button('导入并覆盖', {
        kind: 'primary',
        icon: 'upload',
        onClick: () => void this.executeImport(),
      }),
      filePicker
    );

    const form = el(
      'div',
      { class: 'import-form' },
      fieldRow('INI 文件路径', this.pathInput, '浏览器无法把「选择文件」得到的完整路径传给本地服务：可以用批量/备份列表里的路径，或手动粘贴绝对路径。'),
      fieldRow('目标文件', this.targetSelect, '留空时按文件名与内容自动识别 rulesmo.ini / artmo.ini。'),
      this.clientFileHint,
      actions,
      this.inspectHost
    );
    this.importHost.appendChild(
      panel('导入 INI（用其它版本覆盖当前文件）', form, [
        button('复制备份目录路径', {
          kind: 'ghost',
          sm: true,
          icon: 'copy',
          onClick: async () => {
            const dir = this.backups?.dir;
            if (!dir) {
              toast('备份目录尚未加载', 'warn', 2200);
              return;
            }
            await copyToClipboard(dir);
          },
        }),
      ])
    );
  }

  /** 浏览器端校验：读取文件大小/SHA256，并与当前文件比较（isSameAsCurrent 提示） */
  private async handleClientFile(file: File): Promise<void> {
    if (!this.clientFileHint) return;
    clear(this.clientFileHint);
    this.clientFileHint.appendChild(el('div', { class: 'client-file-loading' }, el('i', { class: 'spinner' }), '正在读取所选文件并计算 SHA-256…'));
    const lower = file.name.toLowerCase();
    const detected: FileId | null = lower.includes('artmo') ? 'artmo' : lower.includes('rulesmo') ? 'rulesmo' : null;
    const currentSha = detected ? store.fileStat(detected)?.sha256 || '' : '';
    let sha = '';
    try {
      const buffer = await file.arrayBuffer();
      if (window.crypto && window.crypto.subtle) {
        const digest = await window.crypto.subtle.digest('SHA-256', buffer);
        sha = Array.from(new Uint8Array(digest))
          .map((byte) => byte.toString(16).padStart(2, '0'))
          .join('');
      }
    } catch {
      sha = '';
    }
    const same = Boolean(sha && currentSha && sha === currentSha);
    clear(this.clientFileHint);
    const meta = this.clientFileHint;
    meta.appendChild(
      el(
        'div',
        { class: 'client-file-box' },
        el('div', { class: 'client-file-title' }, icon('file', 15), ' 客户端校验（浏览器只读取内容，不上传）'),
        infoRow('文件名', file.name, { mono: true }),
        infoRow('大小', fmtBytes(file.size), { mono: true }),
        infoRow('SHA-256', sha || '（浏览器不支持 crypto.subtle，无法计算）', { mono: true }),
        infoRow('识别结果', detected ? (detected === 'rulesmo' ? 'rulesmo.ini' : 'artmo.ini') : '无法识别（可选择目标文件）'),
        el(
          'p',
          { class: same ? 'ok-text' : 'warn-text' },
          !sha
            ? '无法在浏览器端比较 SHA-256；请以服务端「检视文件」结果为准。'
            : detected
              ? same
                ? '✓ 所选文件内容与当前 ini 完全相同（sameAsCurrent = true），导入不会改变文件。'
                : '所选文件与当前 ini 内容不同，导入会覆盖当前文件。'
              : '无法从文件名识别目标文件；如果内容特征明显，服务端检视时会自动识别。'
        )
      )
    );
    // 路径快捷建议
    const suggestions: { label: string; value: string }[] = [];
    const gameRoot = store.state.meta?.gameRoot || '';
    const backupDir = this.backups?.dir || store.state.meta?.backupDir || '';
    if (gameRoot && lower.includes('rulesmo')) suggestions.push({ label: '游戏根目录\\rulesmo.ini', value: joinPath(gameRoot, 'rulesmo.ini') });
    if (gameRoot && lower.includes('artmo')) suggestions.push({ label: '游戏根目录\\artmo.ini', value: joinPath(gameRoot, 'artmo.ini') });
    if (backupDir) suggestions.push({ label: '备份目录\\' + file.name, value: joinPath(backupDir, file.name) });
    const backupMatch = this.backups?.items?.find((item) => item.name === file.name);
    if (backupMatch) suggestions.push({ label: '备份列表中的同名文件', value: backupMatch.path });
    if (suggestions.length > 0) {
      const row = el('div', { class: 'path-suggestions' }, el('span', { class: 'dim' }, '路径快捷填充：'));
      for (const suggestion of suggestions) {
        row.appendChild(
          button(suggestion.label, {
            kind: 'ghost',
            sm: true,
            icon: 'arrow-right',
            onClick: () => {
              if (this.pathInput) {
                this.pathInput.value = suggestion.value;
                this.pathInput.focus();
              }
            },
          })
        );
      }
      meta.appendChild(row);
    }
  }

  private async inspectImport(): Promise<void> {
    const path = this.pathInput?.value.trim() || '';
    if (!path) {
      toast('请先填写或快捷填充 ini 文件路径', 'warn', 2800);
      this.pathInput?.focus();
      return;
    }
    clear(this.inspectHost);
    this.inspectHost.appendChild(loadingBlock('正在检视文件…'));
    try {
      const result = await api.importInspect(path, { silent: true });
      this.inspectResult = result;
      const target = result.detectedFile || (this.importTarget || null);
      this.renderInspect(result, target);
    } catch (error) {
      clear(this.inspectHost);
      this.inspectHost.appendChild(el('p', { class: 'danger-text' }, error instanceof Error ? error.message : String(error)));
    }
  }

  private renderInspect(result: ImportInspect, target: FileId | null): void {
    clear(this.inspectHost);
    const box = el('div', { class: 'inspect-box' });
    box.appendChild(el('div', { class: 'inspect-title' }, icon('info', 16), ' 检视结果'));
    box.appendChild(
      el(
        'div',
        { class: 'inspect-grid' },
        infoRow('路径', result.path, { mono: true }),
        infoRow('文件', result.fileName, { mono: true }),
        infoRow('大小', fmtBytes(result.bytes), { mono: true }),
        infoRow('行数', fmtNum(result.lines), { mono: true }),
        infoRow('段数', fmtNum(result.sections), { mono: true }),
        infoRow('SHA-256', result.sha256, { mono: true }),
        infoRow('识别为', result.detectedFile ? (result.detectedFile === 'rulesmo' ? 'rulesmo.ini' : 'artmo.ini') : '无法识别', {}),
        infoRow('与当前文件相同', result.sameAsCurrent ? '是（导入不会改变内容）' : '否', {})
      )
    );
    if (result.sameAsCurrent) {
      box.appendChild(el('p', { class: 'warn-text' }, '源文件与当前 ini 内容相同，导入不会带来任何变化。'));
    }
    if (result.warnings?.length) {
      box.appendChild(el('ul', { class: 'warning-list' }, ...result.warnings.map((item) => el('li', {}, item))));
    }
    if (this.targetSelect) this.targetSelect.value = target || '';
    box.appendChild(
      el(
        'div',
        { class: 'inspect-actions' },
        button('导入并覆盖', {
          kind: 'primary',
          icon: 'upload',
          disabled: !target,
          onClick: () => void this.executeImport(),
        }),
        !target ? el('span', { class: 'warn-text' }, '无法识别目标文件：请在上方「目标文件」中手动选择。') : el('span', { class: 'dim' }, `目标：${target === 'rulesmo' ? 'rulesmo.ini' : 'artmo.ini'}`)
      )
    );
    this.inspectHost.appendChild(box);
  }

  private async executeImport(): Promise<void> {
    const path = this.pathInput?.value.trim() || '';
    if (!path) {
      toast('请先填写 ini 文件路径并检视', 'warn', 2600);
      return;
    }
    const target = (this.targetSelect?.value || this.importTarget || this.inspectResult?.detectedFile || '') as FileId | '';
    if (!target) {
      toast('请选择目标文件（rulesmo.ini 或 artmo.ini）', 'warn', 2800);
      return;
    }
    const inspect = this.inspectResult;
    const ok = await confirmDialog({
      title: '确认导入并覆盖 ini？',
      message: inspect
        ? `将用「${inspect.fileName}」覆盖 ${target === 'rulesmo' ? 'rulesmo.ini' : 'artmo.ini'}。覆盖前会自动备份当前文件（…_导入前_…），然后重新加载并记录变更日志。`
        : `将用所选文件覆盖 ${target === 'rulesmo' ? 'rulesmo.ini' : 'artmo.ini'}。覆盖前会自动备份当前文件并重新加载。`,
      body: el('div', {}, el('p', { class: 'warn-text' }, '导入会丢弃当前所有未保存的字段修改，请先关闭游戏。')),
      confirmText: '导入并覆盖',
      danger: true,
    });
    if (!ok) return;
    for (const tab of store.state.tabs) tab.pending.clear();
    store.setStatus('busy', '正在导入（备份当前 → 覆盖 → 重载）…');
    try {
      const result = await api.importExecute(path, target, store.expectedSha());
      await store.refreshMeta({ silent: true });
      await Promise.all(store.state.tabs.map((tab) => store.loadTab(tab, true)));
      store.setStatus('ok', `已导入：${inspect?.fileName || path}`);
      toast(`已导入并重新加载：${inspect?.fileName || path}`, 'ok', 4000);
      this.inspectResult = null;
      clear(this.inspectHost);
      await this.loadBackups();
    } catch (error) {
      store.setStatus('error', `导入失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /* ============================ 回滚为原版 ============================ */

  private renderRestoreSection(): void {
    clear(this.restoreHost);
    const meta = store.state.meta;
    const body = el(
      'div',
      { class: 'restore-body' },
      el(
        'div',
        { class: 'restore-warning' },
        icon('warning', 20),
        el(
          'div',
          {},
          el('strong', {}, '危险操作：回滚为原版 ini'),
          el('p', {}, '会用官方原版备份目录中的文件覆盖当前 ini，当前内容会先自动备份（…_回滚前_…）并记录日志。此操作会丢弃当前全部内容与未保存修改。'),
          el('p', { class: 'mono dim' }, `原版备份目录：${meta?.officialBackupDir || '（未获取）'}`)
        )
      ),
      el(
        'div',
        { class: 'restore-actions' },
        button('回滚 rulesmo.ini', { kind: 'danger', icon: 'undo', onClick: () => void this.restore('rulesmo') }),
        button('回滚 artmo.ini', { kind: 'danger', icon: 'undo', onClick: () => void this.restore('artmo') }),
        button('回滚两个文件', { kind: 'danger', icon: 'undo', onClick: () => void this.restore('both') })
      )
    );
    this.restoreHost.appendChild(panel('回滚为原版 ini', body, []));
  }

  private async restore(file: FileId | 'both'): Promise<void> {
    const label = file === 'both' ? 'rulesmo.ini 与 artmo.ini' : file === 'rulesmo' ? 'rulesmo.ini' : 'artmo.ini';
    const ok = await confirmDialog({
      title: `回滚为原版：${label}`,
      message: `确定要用原版备份覆盖 ${label} 吗？当前文件会自动备份，但未保存的编辑会全部丢弃。`,
      body: el('p', { class: 'warn-text' }, '请确认游戏已关闭，并已确认不再需要当前版本的修改（仍可从备份目录找回）。'),
      confirmText: '确认回滚',
      danger: true,
    });
    if (!ok) return;
    for (const tab of store.state.tabs) tab.pending.clear();
    store.setStatus('busy', '正在回滚为原版…');
    try {
      const result = await api.restore(file);
      await store.refreshMeta({ silent: true });
      await Promise.all(store.state.tabs.map((tab) => store.loadTab(tab, true)));
      store.setStatus('ok', `已回滚为原版：${result.backups?.map((item) => item.name).join('、') || label}`);
      toast(`已回滚为原版：${label}`, 'ok', 4000);
      await this.loadBackups();
    } catch (error) {
      store.setStatus('error', `回滚失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /* ============================ 变更日志 ============================ */

  private async loadLogs(): Promise<void> {
    clear(this.logHost);
    this.logHost.appendChild(loadingBlock('正在读取变更日志…'));
    try {
      const result = await api.log({ file: this.logFile || undefined, limit: LOG_PAGE_SIZE, offset: this.logPage * LOG_PAGE_SIZE }, { silent: true });
      this.renderLogs(result.total, result.items || []);
    } catch (error) {
      clear(this.logHost);
      this.logHost.appendChild(errorBlock(`变更日志读取失败：${error instanceof Error ? error.message : String(error)}`, () => void this.loadLogs()));
    }
  }

  private renderLogs(total: number, rows: ChangeLogItem[]): void {
    clear(this.logHost);
    const fileSelect = selectBox(
      [
        { value: '', label: '全部文件' },
        { value: 'rulesmo', label: 'rulesmo.ini' },
        { value: 'artmo', label: 'artmo.ini' },
      ],
      this.logFile,
      (value) => {
        this.logFile = value === 'rulesmo' || value === 'artmo' ? value : '';
        this.logPage = 0;
        void this.loadLogs();
      }
    );
    const toolbar = el(
      'div',
      { class: 'log-toolbar' },
      fileSelect,
      el('div', { class: 'spacer' }),
      button('导出 TSV', { kind: 'ghost', sm: true, icon: 'download', onClick: () => void this.exportLogs() }),
      button('刷新', { kind: 'ghost', sm: true, icon: 'refresh', onClick: () => void this.loadLogs() })
    );
    const body = el('div', { class: 'log-body' }, toolbar);
    const columns: TableColumn<ChangeLogItem>[] = [
      { key: 'ts', title: '时间', width: '160px', render: (item) => el('span', { class: 'mono dim' }, fmtDateTime(item.ts)) },
      { key: 'file', title: '文件', width: '84px', render: (item) => fileBadge(item.file) },
      { key: 'section', title: '段', width: '150px', render: (item) => el('span', { class: 'mono' }, item.section) },
      { key: 'field', title: '字段', width: '140px', render: (item) => el('span', { class: 'mono' }, item.field) },
      { key: 'oldValue', title: '旧值', render: (item) => el('span', { class: 'mono dim log-old' }, item.oldValue || '—') },
      { key: 'newValue', title: '新值', render: (item) => el('span', { class: 'mono log-new' }, item.newValue || '—') },
      { key: 'line', title: '行号', width: '76px', align: 'right', render: (item) => el('span', { class: 'mono dim' }, item.line ? String(item.line) : '—') },
    ];
    if (rows.length === 0) {
      body.appendChild(emptyState({ icon: 'list', title: '还没有变更记录', desc: '保存字段修改后，这里会出现 7 列变更日志（同时写入 SQLite 与 工具备份\\变更日志.tsv）。' }));
    } else {
      body.appendChild(dataTable({ columns, rows, compact: true, empty: el('p', { class: 'dim' }, '没有记录。') }));
      body.appendChild(
        pagination({
          page: this.logPage,
          limit: LOG_PAGE_SIZE,
          total,
          onChange: (page) => {
            this.logPage = page;
            void this.loadLogs();
          },
        })
      );
    }
    body.appendChild(el('p', { class: 'field-hint' }, `共 ${fmtNum(total)} 条 · 日志同时追加到「工具备份\\变更日志.tsv」（7 列 UTF-8 CRLF），可由人工或 agent 按旧格式继续追加。`));
    this.logHost.appendChild(panel('变更日志', body, []));
  }

  private async exportLogs(): Promise<void> {
    try {
      const text = await api.logExportTsvText();
      downloadText(`变更日志-${stamp()}.tsv`, text, 'text/tab-separated-values;charset=utf-8');
      toast('已导出变更日志 TSV（7 列）', 'ok', 2600);
    } catch (error) {
      toastError(error);
    }
  }
}

function joinPath(dir: string, name: string): string {
  if (!dir) return name;
  const trimmed = dir.replace(/[\\/]+$/, '');
  const separator = trimmed.includes('\\') ? '\\' : '/';
  return `${trimmed}${separator}${name}`;
}

function stamp(): string {
  const date = new Date();
  const pad = (value: number): string => (value < 10 ? `0${value}` : String(value));
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

async function copyToClipboard(text: string): Promise<void> {
  const { copyText } = await import('../dom.js');
  const ok = await copyText(text);
  toast(ok ? '已复制路径到剪贴板' : '复制失败，请手动复制', ok ? 'ok' : 'error', 2200);
}

export function renderBackupView(ctx: ViewContext): void {
  const view = new BackupView(ctx);
  view.mount();
}
