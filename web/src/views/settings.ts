/**
 * 设置视图：游戏根目录 / 备份目录 / 保留份数 / 端口说明 / 数据位置说明。
 * 契约：GET/PUT /api/settings、GET /api/meta
 */
import type { FileId, Settings } from '../types.js';
import { api } from '../api.js';
import { store } from '../store.js';
import {
  button,
  copyButton,
  emptyState,
  errorBlock,
  fieldRow,
  fileBadge,
  infoRow,
  loadingBlock,
  openShortcutsDialog,
  pageHeader,
  panel,
  textInput,
  toast,
} from '../components.js';
import type { ViewContext } from '../view.js';
import { clear, el, fmtBytes, fmtDateTime, fmtNum, shortSha } from '../dom.js';

class SettingsView {
  private host: HTMLElement;
  private dispose: (fn: () => void) => void;
  private formHost!: HTMLElement;
  private dataHost!: HTMLElement;
  private fileHost!: HTMLElement;
  private dirty = false;

  constructor(ctx: ViewContext) {
    this.host = ctx.host;
    this.dispose = ctx.onDispose;
  }

  mount(): void {
    clear(this.host);
    const view = el('div', { class: 'view settings-view' });
    view.appendChild(
      pageHeader('设置', '修改游戏根目录 / 备份目录 / 备份保留份数。保存后服务端会重新加载并校验目录可写。', [
        button('重新加载 ini', { kind: 'ghost', icon: 'refresh', onClick: () => store.requestReload('设置页手动重新加载') }),
        button('键盘快捷键', { kind: 'ghost', icon: 'keyboard', onClick: () => openShortcutsDialog() }),
      ])
    );
    this.formHost = el('div', { class: 'settings-form-host' });
    this.fileHost = el('div', { class: 'settings-files' });
    this.dataHost = el('div', { class: 'settings-data' });
    view.appendChild(this.formHost);
    view.appendChild(this.fileHost);
    view.appendChild(this.dataHost);
    this.host.appendChild(view);
    void this.render();
  }

  private async render(): Promise<void> {
    clear(this.formHost);
    this.formHost.appendChild(loadingBlock('正在读取设置…'));
    try {
      let settings = store.state.settings;
      if (!settings) {
        settings = await api.settings({ silent: true });
        store.state.settings = settings;
      }
      clear(this.formHost);
      this.renderForm(settings);
      this.renderFiles();
      this.renderData();
    } catch (error) {
      clear(this.formHost);
      this.formHost.appendChild(errorBlock(`设置读取失败：${error instanceof Error ? error.message : String(error)}`, () => void this.render()));
    }
  }

  private renderForm(settings: Settings): void {
    const gameRoot = textInput({
      value: settings.gameRoot || '',
      className: 'mono settings-path',
      placeholder: '例如 D:\\Mental Omega',
      onInput: () => (this.dirty = true),
    });
    const backupDir = textInput({
      value: settings.backupDir || '',
      className: 'mono settings-path',
      placeholder: '例如 D:\\Mental Omega\\iniviewer\\工具备份',
      onInput: () => (this.dirty = true),
    });
    const retainInput = textInput({
      value: String(settings.retainCount ?? 50),
      className: 'mono settings-number',
      type: 'number',
      onInput: () => (this.dirty = true),
    });
    const statusHost = el('div', { class: 'settings-status' });

    const saveBtn = button('保存设置', {
      kind: 'primary',
      icon: 'save',
      onClick: async () => {
        const retain = Number(retainInput.value);
        if (!gameRoot.value.trim()) {
          toast('游戏根目录不能为空', 'warn', 2800);
          gameRoot.focus();
          return;
        }
        if (!backupDir.value.trim()) {
          toast('备份目录不能为空', 'warn', 2800);
          backupDir.focus();
          return;
        }
        if (!Number.isFinite(retain) || retain < 1 || retain > 999) {
          toast('保留份数需为 1–999 的整数', 'warn', 3000);
          retainInput.focus();
          return;
        }
        clear(statusHost);
        statusHost.appendChild(loadingBlock('正在保存设置…'));
        try {
          await store.updateSettings({
            gameRoot: gameRoot.value.trim(),
            backupDir: backupDir.value.trim(),
            retainCount: Math.round(retain),
          });
          this.dirty = false;
          clear(statusHost);
          statusHost.appendChild(el('p', { class: 'ok-text' }, '✓ 设置已保存，ini 已按新目录重新加载。'));
          toast('设置已保存', 'ok', 2600);
          await this.render();
        } catch (error) {
          clear(statusHost);
          statusHost.appendChild(el('p', { class: 'danger-text' }, error instanceof Error ? error.message : String(error)));
          store.setStatus('error', '设置保存失败');
        }
      },
    });

    const form = el(
      'div',
      { class: 'settings-form' },
      fieldRow('游戏根目录', gameRoot, '包含 rulesmo.ini 与 artmo.ini 的目录；保存后会重新加载两个 ini。'),
      fieldRow('备份目录', backupDir, '保存修改前自动备份到此目录（文件名沿用 v1：时间戳_说明_文件名.ini）。'),
      el(
        'div',
        { class: 'form-grid-2' },
        fieldRow('备份保留份数', retainInput, '只清理本程序命名的自动备份，范围 1–999。'),
        fieldRow('服务端口', el('div', { class: 'readonly-value mono' }, String(settings.port || 721)), '端口在启动时确定（默认 721，即 0721；被占用自动 +1）；修改需重启服务。')
      ),
      el(
        'div',
        { class: 'settings-actions' },
        saveBtn,
        el('span', { class: 'dim' }, this.dirty ? '有未保存的修改' : '所有修改已保存'),
        el('div', { class: 'spacer' }),
        copyButton(() => settings.gameRoot || '', '复制游戏根目录'),
        copyButton(() => settings.backupDir || '', '复制备份目录')
      ),
      statusHost
    );
    this.formHost.appendChild(panel('目录与备份', form, []));
  }

  private renderFiles(): void {
    clear(this.fileHost);
    const body = el('div', { class: 'file-cards' });
    for (const file of ['rulesmo', 'artmo'] as FileId[]) {
      const stat = store.fileStat(file);
      const card = el(
        'div',
        { class: 'file-card' },
        el(
          'div',
          { class: 'file-card-head' },
          fileBadge(file),
          el('span', { class: 'mono file-card-name' }, file === 'rulesmo' ? 'rulesmo.ini' : 'artmo.ini'),
          el('div', { class: 'spacer' }),
          stat?.sha256 ? el('span', { class: 'mono dim', title: 'sha256' }, shortSha(stat.sha256)) : null
        )
      );
      if (stat) {
        card.appendChild(
          el(
            'div',
            { class: 'file-card-meta' },
            infoRow('路径', stat.path, { mono: true }),
            infoRow('大小', `${fmtBytes(stat.bytes)} · ${fmtNum(stat.lines)} 行 · ${fmtNum(stat.sections)} 段`),
            infoRow('修改时间', fmtDateTime(stat.mtime)),
            infoRow('sha256', stat.sha256, { mono: true })
          )
        );
      } else {
        card.appendChild(el('p', { class: 'dim' }, '尚未获取文件信息。'));
      }
      body.appendChild(card);
    }
    this.fileHost.appendChild(
      panel('当前文件状态', body, [
        button('重新加载', { kind: 'soft', sm: true, icon: 'refresh', onClick: () => store.requestReload('设置页重新加载') }),
      ])
    );
  }

  private renderData(): void {
    clear(this.dataHost);
    const meta = store.state.meta;
    if (!meta) {
      this.dataHost.appendChild(emptyState({ icon: 'database', title: '无法读取服务元信息', desc: '请确认本地服务已启动，然后刷新页面。' }));
      return;
    }
    const body = el(
      'div',
      { class: 'data-info' },
      el(
        'div',
        { class: 'data-grid' },
        infoRow('程序版本', `${meta.appVersion} · node ${meta.nodeVersion}`),
        infoRow('服务端口', String(meta.port), { mono: true }),
        infoRow('游戏根目录', meta.gameRoot, { mono: true }),
        infoRow('备份目录', meta.backupDir, { mono: true }),
        infoRow('原版备份目录', meta.officialBackupDir, { mono: true }),
        infoRow('数据目录', meta.dataDir, { mono: true }),
        infoRow('用户数据库', meta.dbPath, { mono: true }),
        infoRow('知识库', `${fmtNum(meta.kb?.fields)} 字段 / ${fmtNum(meta.kb?.sections)} 段 · 生成于 ${fmtDateTime(meta.kb?.generatedAt)}`)
      ),
      el(
        'div',
        { class: 'data-notes' },
        el('h4', {}, '数据位置说明'),
        el(
          'ul',
          {},
          el('li', {}, '所有用户数据统一存放在 SQLite 单一数据库：设置、界面记忆、星标、字段覆盖、审核日志、变更日志镜像、备份与导入历史。'),
          el('li', {}, '首次启动会自动迁移 v1 的 %APPDATA%\\INI快速编辑器\\ 下的 config.ini / ui_state.ini / 星标.tsv / 字段说明补丁.tsv，原文件保留不删。'),
          el('li', {}, '程序只写 rulesmo.ini、artmo.ini、工具备份\\ 与程序 data\\ 目录；不会改动游戏其它文件。'),
          el('li', {}, '备份目录与原版备份目录是你的资产；单元测试一律指向测试副本，不会写真实 ini。'),
          el('li', {}, '知识库 kb.json 是运行时只读基线；人工审核修改只写入数据库覆盖表，程序升级不丢用户数据。')
        )
      )
    );
    this.dataHost.appendChild(panel('数据位置', body, [copyButton(() => meta.dbPath || '', '复制数据库路径')]));
  }
}

export function renderSettingsView(ctx: ViewContext): void {
  const view = new SettingsView(ctx);
  view.mount();
}
