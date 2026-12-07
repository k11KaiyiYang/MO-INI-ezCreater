/**
 * 通用 UI 组件与中文文案（零依赖，纯 DOM）。
 * 视图只使用本文件暴露的组件，保证视觉与交互一致。
 */
import type {
  ApplicabilityState,
  Confidence,
  ConfidenceLevel,
  FileId,
  KbField,
  Requirement,
  RequirementKind,
  ReviewQueueFilter,
  ReviewState,
  SectionMeta,
  SectionType,
  SourceInfo,
  SortState,
  ValueType,
  ValueTypeKind,
} from './types.js';
import { clear, copyText, el, icon, kbdLabel, pad2, fmtDateTime, fmtNum, toPercentValue, type Child } from './dom.js';

/* ============================ 文案与标签 ============================ */

export const TYPE_ORDER: SectionType[] = [
  'building',
  'infantry',
  'vehicle',
  'aircraft',
  'weapon',
  'projectile',
  'warhead',
  'superweapon',
  'animation',
  'art',
  'global',
  'other',
];

export const TYPE_LABEL: Record<string, string> = {
  building: '建筑',
  infantry: '步兵',
  vehicle: '载具',
  aircraft: '飞行器',
  weapon: '武器',
  projectile: '抛射体',
  warhead: '弹头',
  superweapon: '超级武器',
  animation: '动画',
  art: '模型',
  global: '全局',
  other: '其他',
};

export function typeLabel(type: string | null | undefined): string {
  if (!type) return '未知';
  return TYPE_LABEL[type] || type;
}

export const FILE_LABEL: Record<FileId, string> = {
  rulesmo: 'rulesmo.ini',
  artmo: 'artmo.ini',
};

export const FILE_SHORT: Record<FileId, string> = {
  rulesmo: 'rules',
  artmo: 'art',
};

export const CONFIDENCE_LABEL: Record<ConfidenceLevel, string> = {
  verified: '已验证',
  documented: '教程记载',
  observed: '实测推断',
  inferred: '待补充',
  unknown: '未知',
};

export const CONFIDENCE_ORDER: ConfidenceLevel[] = ['verified', 'documented', 'observed', 'inferred', 'unknown'];

export const VALUE_TYPE_LABEL: Record<string, string> = {
  int: '整数',
  float: '小数',
  bool: '开关',
  enum: '枚举',
  string: '文本',
  color: '颜色',
  list: '列表',
  sectionRef: '段引用',
  percent: '百分比',
  unknown: '未知',
};

export function valueTypeLabel(kind: string | null | undefined): string {
  if (!kind) return '未知';
  return VALUE_TYPE_LABEL[kind] || kind;
}

export const SOURCE_LABEL: Record<string, string> = {
  tutorial: '教程',
  'ini-observed': '实测',
  'auto-collected': '自动收集',
  csf: 'CSF',
  manual: '手动补录',
  'legacy-tsv': '旧词典',
  derived: '规则推导',
};

export const REVIEW_LABEL: Record<ReviewState, string> = {
  unreviewed: '待审核',
  approved: '已通过',
  edited: '已编辑',
  deferred: '已搁置',
};

export const REVIEW_FILTERS: { id: ReviewQueueFilter; label: string; hint: string }[] = [
  { id: 'pending', label: '全部待审', hint: '可信度偏低或缺少说明的字段，按出现次数降序' },
  { id: 'low-confidence', label: '低可信', hint: 'confidence < 0.6 的字段' },
  { id: 'missing-desc', label: '缺说明', hint: '说明为空或仍是自动收集占位' },
  { id: 'missing-default', label: '缺缺省值', hint: '没有记录缺省值的字段' },
  { id: 'unknown-type', label: '类型未知', hint: '值类型仍为 unknown，需要人工判定' },
];

export const REQUIRED_LABEL: Record<string, string> = {
  always: '始终必填',
  aircraft: '机场战机必填',
  'ammo!=none': '弹药非 none 时必填',
};

export const BUILDABLE_LABEL: Record<string, string> = {
  building: '建筑',
  infantry: '步兵',
  vehicle: '载具',
  aircraft: '飞行器',
};

export const REQUIREMENT_KIND_LABEL: Record<RequirementKind, string> = {
  none: '非必填',
  required: 'X类必填',
  dependency: '依赖性必填',
  forbidden: 'X类禁填',
};

export const DESC_FROM_LABEL: Record<string, string> = {
  tutorial: '教程',
  user: '用户',
  auto: '自动收集',
  none: '无说明',
};

export const SCOPE_LABEL: Record<string, string> = {
  unit: '单位/建筑',
  art: '美术资源',
  warhead: '弹头',
  sw: '超级武器',
  weapon: '武器',
  projectile: '抛射体',
  particle: '粒子系统',
};

export function scopeLabel(scope: string | null | undefined): string {
  if (!scope) return '全部作用域';
  return SCOPE_LABEL[scope] || scope;
}

export function fileLabel(file: FileId | null | undefined): string {
  return file ? FILE_LABEL[file] : '未知文件';
}

/** 段类型 → 字段词典 scope（用于新增字段候选过滤） */
export function scopeForType(type: SectionType): string[] {
  switch (type) {
    case 'building':
    case 'infantry':
    case 'vehicle':
    case 'aircraft':
      return ['unit'];
    case 'weapon':
      return ['weapon'];
    case 'projectile':
      return ['projectile'];
    case 'warhead':
      return ['warhead'];
    case 'superweapon':
      return ['sw'];
    case 'animation':
    case 'art':
      return ['art'];
    default:
      return [];
  }
}

const TYPE_SYNONYMS: Record<string, string[]> = {
  building: ['building', '建筑', '建筑单位'],
  infantry: ['infantry', '步兵'],
  vehicle: ['vehicle', '载具', '车辆'],
  aircraft: ['aircraft', '飞行器', '机场战机', '战机', '飞机'],
  weapon: ['weapon', '武器'],
  projectile: ['projectile', '抛射体', '炮弹'],
  warhead: ['warhead', '弹头'],
  superweapon: ['superweapon', '超级武器', '超武'],
  animation: ['animation', '动画'],
  art: ['art', '模型', '美术'],
  global: ['global', '全局'],
  other: ['other', '其他'],
};

/** 判断字段 applicability 对给定段类型是否适用（用于新增字段候选的置灰与原因）。 */
export function applicabilityForType(
  applicability: { onlyTypes?: string[]; excludeTypes?: string[]; requiresJumpjet?: boolean; note?: string } | null | undefined,
  type: SectionType
): ApplicabilityState {
  const only = applicability?.onlyTypes || [];
  const exclude = applicability?.excludeTypes || [];
  const names = TYPE_SYNONYMS[type] || [type];
  const matches = (list: string[]) => list.some((item) => names.includes(String(item).trim()));
  if (exclude.length > 0 && matches(exclude)) {
    return { state: 'not-applicable', reason: `不适用于${typeLabel(type)}段（已排除）` };
  }
  if (only.length > 0 && !matches(only)) {
    return { state: 'not-applicable', reason: `仅适用于${only.map(typeLabel).join('/')}段` };
  }
  if (applicability?.requiresJumpjet) {
    return { state: 'unknown', reason: '需要 JumpJet=yes（喷气/悬浮单位）' };
  }
  if (applicability?.note) {
    return { state: 'applicable', reason: applicability.note };
  }
  return { state: 'applicable', reason: '' };
}

/* ============================ 基础徽章 / 按钮 ============================ */

export function badge(text: Child, className = '', title?: string): HTMLElement {
  return el('span', { class: `badge ${className}`.trim(), title: title || undefined }, text);
}

export function typeBadge(type: SectionType | string, withDot = true): HTMLElement {
  const node = el('span', { class: `badge badge-type type-${type}` }, withDot ? el('i', { class: 'type-dot' }) : null, typeLabel(type));
  node.title = `段类型：${typeLabel(type)}`;
  return node;
}

export function fileBadge(file: FileId | null | undefined): HTMLElement {
  const id = file || 'rulesmo';
  return el('span', { class: `badge badge-file file-${id}`, title: FILE_LABEL[id] }, id === 'rulesmo' ? 'rules' : 'art');
}

export function confidenceBadge(confidence: Confidence | null | undefined): HTMLElement {
  const level = confidence?.level || 'unknown';
  const score = confidence?.score ?? 0;
  const node = el('span', { class: `badge conf-${level}`, title: `${CONFIDENCE_LABEL[level]} · 可信度 ${score.toFixed(2)}` });
  node.append(el('i', { class: 'conf-dot' }), document.createTextNode(CONFIDENCE_LABEL[level] || level));
  return node;
}

export function valueTypeBadge(valueType: ValueType | null | undefined): HTMLElement {
  const kind = (valueType?.kind || 'unknown') as ValueTypeKind;
  const node = el('span', { class: `badge vt-${kind}` }, valueTypeLabel(kind));
  const hints: string[] = [];
  if (valueType?.targetRegistry) hints.push(`目标：${valueType.targetRegistry}`);
  if (valueType?.itemType) hints.push(`元素：${valueTypeLabel(valueType.itemType)}`);
  if (valueType?.values?.length) hints.push(`候选：${valueType.values.slice(0, 8).join(' / ')}`);
  if (valueType?.min !== undefined || valueType?.max !== undefined) {
    hints.push(`范围：${valueType?.min ?? '−∞'} ~ ${valueType?.max ?? '+∞'}`);
  }
  if (valueType?.evidence) hints.push(`依据：${valueType.evidence}`);
  if (hints.length) node.title = hints.join('\n');
  return node;
}

export function sourceBadge(source: SourceInfo | null | undefined): HTMLElement {
  const kind = source?.kind || 'derived';
  const node = el('span', { class: `badge src-${String(kind).replace(/[^a-z-]/g, '')}` }, SOURCE_LABEL[kind] || kind);
  const hints: string[] = [];
  if (source?.chapter) hints.push(`章节：${source.chapter}`);
  if (source?.file) hints.push(`来源：${source.file}${source.line ? ` :${source.line}` : ''}`);
  if (source?.detail) hints.push(source.detail);
  if (hints.length) node.title = hints.join('\n');
  return node;
}

export function requiredBadge(required: KbField['required'] | boolean, note?: string): HTMLElement | null {
  if (!required) return null;
  const key = required === true ? 'always' : required;
  return el('span', { class: 'badge badge-required', title: note || REQUIRED_LABEL[key] || '必填' }, '必填');
}

/* ============================ 统一要求（v2.1） ============================ */

function requirementClassesText(requirement: Requirement | null | undefined): string {
  const classes = requirement?.classes || [];
  if (classes.length === 0) return '—';
  if (classes.length >= 4) return '可建造单位（建筑/步兵/载具/飞行器）';
  return classes.map((type) => BUILDABLE_LABEL[type] || type).join('/');
}

/** 统一要求的可读文本，如「建筑/步兵禁填」「Ammo 不为 none 时必填」 */
export function requirementLabel(requirement: Requirement | null | undefined): string {
  if (!requirement || requirement.kind === 'none') return '非必填';
  if (requirement.kind === 'required') return `${requirementClassesText(requirement)}必填`;
  if (requirement.kind === 'forbidden') return `${requirementClassesText(requirement)}禁填`;
  if (requirement.kind === 'dependency' && requirement.dependency) {
    const dep = requirement.dependency;
    return `${dep.field} ${dep.condition === 'not-none' ? '不为 none' : '存在'} 时必填`;
  }
  return REQUIREMENT_KIND_LABEL[requirement.kind] || requirement.kind;
}

/** 统一要求徽章（非必填返回 null，列表里不占位） */
export function requirementBadge(requirement: Requirement | null | undefined): HTMLElement | null {
  if (!requirement || requirement.kind === 'none') return null;
  const kind = requirement.kind;
  const className = kind === 'required' ? 'badge badge-required' : kind === 'forbidden' ? 'badge badge-warn' : 'badge badge-dependency';
  const short = kind === 'required' ? '必填' : kind === 'forbidden' ? '禁填' : '依赖必填';
  const node = el('span', { class: className }, short);
  const hints = [requirementLabel(requirement)];
  if (requirement.note) hints.push(requirement.note);
  if (requirement.evidence) hints.push(`依据：${requirement.evidence}`);
  node.title = hints.join('\n');
  return node;
}

export function reviewBadge(state: ReviewState | null | undefined): HTMLElement {
  const value = state || 'unreviewed';
  return el('span', { class: `badge review-${value}` }, REVIEW_LABEL[value] || value);
}

export function applicabilityBadge(state: ApplicabilityState | null | undefined): HTMLElement {
  const value = state?.state || 'unknown';
  const label = value === 'applicable' ? '适用' : value === 'not-applicable' ? '不适用' : '待判定';
  const node = el('span', { class: `badge app-${value}` }, label);
  if (state?.reason) node.title = state.reason;
  return node;
}

export function starGlyph(starred: boolean, size = 16): SVGSVGElement {
  return icon(starred ? 'star-filled' : 'star', size, `icon ${starred ? 'star-on' : 'star-off'}`);
}

export interface ButtonOptions {
  kind?: 'primary' | 'ghost' | 'danger' | 'soft';
  icon?: string;
  title?: string;
  sm?: boolean;
  disabled?: boolean;
  type?: 'button' | 'submit';
  onClick?: (event: MouseEvent) => void;
  className?: string;
}

export function button(label?: Child, options: ButtonOptions = {}): HTMLButtonElement {
  const classes = ['btn'];
  if (options.kind) classes.push(`btn-${options.kind}`);
  if (options.sm) classes.push('btn-sm');
  if (options.className) classes.push(options.className);
  const node = el(
    'button',
    {
      class: classes.join(' '),
      type: options.type || 'button',
      title: options.title || undefined,
      disabled: options.disabled || undefined,
      on: options.onClick ? { click: options.onClick as EventListener } : undefined,
    },
    options.icon ? icon(options.icon, options.sm ? 14 : 16) : null,
    label === undefined || label === null ? null : label
  );
  return node;
}

export function iconButton(iconName: string, title: string, onClick: (event: MouseEvent) => void, options: { sm?: boolean; className?: string } = {}): HTMLButtonElement {
  return el(
    'button',
    {
      class: `icon-btn ${options.sm ? 'icon-btn-sm' : ''} ${options.className || ''}`.trim(),
      type: 'button',
      title,
      'aria-label': title,
      on: { click: onClick as EventListener },
    },
    icon(iconName, options.sm ? 14 : 16)
  );
}

export function copyButton(text: () => string, title = '复制', label?: string): HTMLElement {
  const node = iconButton('copy', title, async () => {
    const ok = await copyText(text());
    toast(ok ? '已复制到剪贴板' : '复制失败，请手动选择复制', ok ? 'ok' : 'error', 2000);
  }, { sm: !label });
  if (!label) return node;
  const wrap = button(label, { kind: 'ghost', icon: 'copy', sm: true, onClick: () => node.click() });
  return wrap;
}

/* ============================ Toast ============================ */

export type ToastKind = 'info' | 'ok' | 'warn' | 'error';

let toastHost: HTMLElement | null = null;

function ensureToastHost(): HTMLElement {
  if (toastHost && document.body.contains(toastHost)) return toastHost;
  toastHost = el('div', { class: 'toasts', id: 'toast-host', role: 'status', 'aria-live': 'polite' });
  document.body.appendChild(toastHost);
  return toastHost;
}

export function toast(message: string, kind: ToastKind = 'info', timeout = 4200): void {
  const host = ensureToastHost();
  while (host.children.length >= 6) host.removeChild(host.firstChild as Node);
  const iconName = kind === 'ok' ? 'check-circle' : kind === 'error' ? 'x-circle' : kind === 'warn' ? 'warning' : 'info';
  const item = el(
    'div',
    { class: `toast toast-${kind}`, role: kind === 'error' ? 'alert' : 'status' },
    icon(iconName, 16),
    el('div', { class: 'toast-text' }, message),
    iconButton('close', '关闭提示', () => item.remove(), { sm: true, className: 'toast-close' })
  );
  host.appendChild(item);
  window.setTimeout(() => item.classList.add('toast-out'), Math.max(800, timeout - 260));
  window.setTimeout(() => item.remove(), timeout);
}

export function toastError(error: unknown, fallback = '操作失败'): void {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : fallback;
  toast(message, 'error', 6000);
}

/* ============================ 模态框 ============================ */

export interface ModalAction {
  label: string;
  kind?: 'primary' | 'ghost' | 'danger' | 'soft';
  icon?: string;
  disabled?: boolean;
  /** 返回 false 时不关闭；返回 Promise 时自动禁用按钮并显示忙碌态 */
  onClick?: (handle: ModalHandle) => boolean | void | Promise<boolean | void>;
  closeOnClick?: boolean;
}

export interface ModalOptions {
  title: string;
  subtitle?: string;
  body?: Child;
  actions?: ModalAction[];
  size?: 'sm' | 'md' | 'lg' | 'xl';
  closable?: boolean;
  footerNote?: string;
  onClose?: () => void;
  /** 打开后聚焦的元素（默认第一个可聚焦元素） */
  initialFocus?: HTMLElement | null;
  className?: string;
}

export interface ModalHandle {
  overlay: HTMLElement;
  dialog: HTMLElement;
  body: HTMLElement;
  close: () => void;
  setBusy: (busy: boolean) => void;
  setTitle: (title: string) => void;
}

const modalStack: ModalHandle[] = [];

function focusableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
  ).filter((node) => node.offsetParent !== null || node === document.activeElement);
}

export function openModal(options: ModalOptions): ModalHandle {
  const size = options.size || 'md';
  const closable = options.closable !== false;
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const titleNode = el('h2', { class: 'modal-title', id: `modal-title-${Date.now()}` }, options.title);
  const closeBtn = iconButton('close', '关闭（Esc）', () => handle.close(), { sm: true, className: 'modal-close' });
  const actionRow = el('div', { class: 'modal-actions' });
  const footer = options.footerNote ? el('div', { class: 'modal-footer-note' }, options.footerNote) : null;
  const bodyNode = el('div', { class: 'modal-body scroll' });
  if (options.body !== undefined && options.body !== null) {
    if (options.body instanceof Node) bodyNode.appendChild(options.body);
    else bodyNode.appendChild(el('p', { class: 'modal-text' }, String(options.body)));
  }
  const dialog = el(
    'div',
    {
      class: `modal modal-${size} ${options.className || ''}`.trim(),
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': titleNode.id,
      tabindex: '-1',
    },
    el(
      'header',
      { class: 'modal-header' },
      el('div', { class: 'modal-heading' }, titleNode, options.subtitle ? el('p', { class: 'modal-subtitle' }, options.subtitle) : null),
      closable ? closeBtn : null
    ),
    bodyNode,
    options.actions && options.actions.length > 0 ? el('footer', { class: 'modal-footer' }, footer, actionRow) : null
  );
  const overlay = el('div', { class: 'modal-overlay' }, dialog);

  let busy = false;
  const actionButtons: { action: ModalAction; node: HTMLButtonElement }[] = [];
  for (const action of options.actions || []) {
    const node = button(action.label, {
      kind: action.kind || 'ghost',
      icon: action.icon,
      disabled: action.disabled,
      onClick: async () => {
        if (busy) return;
        if (!action.onClick) {
          handle.close();
          return;
        }
        busy = true;
        handle.setBusy(true);
        try {
          const result = await action.onClick(handle);
          if (result !== false && action.closeOnClick !== false) handle.close();
        } catch (error) {
          toastError(error);
        } finally {
          busy = false;
          handle.setBusy(false);
        }
      },
    });
    actionRow.appendChild(node);
    actionButtons.push({ action, node });
  }

  const handle: ModalHandle = {
    overlay,
    dialog,
    body: bodyNode,
    close: () => {
      if (!document.body.contains(overlay)) return;
      overlay.remove();
      const index = modalStack.indexOf(handle);
      if (index >= 0) modalStack.splice(index, 1);
      document.removeEventListener('keydown', onKeydown, true);
      if (previousFocus && document.body.contains(previousFocus)) {
        try {
          previousFocus.focus();
        } catch {
          /* ignore */
        }
      }
      if (options.onClose) {
        try {
          options.onClose();
        } catch {
          /* ignore */
        }
      }
    },
    setBusy: (value: boolean) => {
      dialog.classList.toggle('modal-busy', value);
      for (const item of actionButtons) item.node.disabled = value || Boolean(item.action.disabled);
    },
    setTitle: (title: string) => {
      titleNode.textContent = title;
    },
  };

  function onKeydown(event: KeyboardEvent): void {
    if (modalStack[modalStack.length - 1] !== handle) return;
    if (event.key === 'Escape' && closable) {
      event.preventDefault();
      event.stopPropagation();
      handle.close();
      return;
    }
    if (event.key === 'Tab') {
      const focusables = focusableElements(dialog);
      if (focusables.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  if (closable) {
    overlay.addEventListener('mousedown', (event) => {
      if (event.target === overlay) handle.close();
    });
  }
  document.addEventListener('keydown', onKeydown, true);
  modalStack.push(handle);
  document.body.appendChild(overlay);
  document.body.classList.add('modal-open');

  const cleanupBodyClass = () => {
    if (modalStack.length === 0) document.body.classList.remove('modal-open');
  };
  const observer = new MutationObserver(() => {
    if (!document.body.contains(overlay)) {
      observer.disconnect();
      cleanupBodyClass();
    }
  });
  observer.observe(document.body, { childList: true });

  window.setTimeout(() => {
    const target = options.initialFocus || focusableElements(dialog)[0] || dialog;
    try {
      target.focus();
    } catch {
      /* ignore */
    }
  }, 30);

  return handle;
}

export interface ConfirmOptions {
  title: string;
  message?: string;
  body?: Child;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
  size?: 'sm' | 'md' | 'lg';
}

export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const handle = openModal({
      title: options.title,
      size: options.size || 'sm',
      body: options.body || (options.message ? el('p', { class: 'modal-text' }, options.message) : undefined),
      onClose: () => finish(false),
      actions: [
        { label: options.cancelText || '取消', kind: 'ghost', onClick: () => finish(false) },
        {
          label: options.confirmText || '确定',
          kind: options.danger ? 'danger' : 'primary',
          onClick: () => finish(true),
        },
      ],
    });
    void handle;
  });
}

export interface PromptOptions {
  title: string;
  label: string;
  value?: string;
  placeholder?: string;
  multiline?: boolean;
  confirmText?: string;
  validate?: (value: string) => string | null;
}

export function promptDialog(options: PromptOptions): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const control = options.multiline
      ? el('textarea', { class: 'input textarea', rows: '5', placeholder: options.placeholder || '' })
      : el('input', { class: 'input', type: 'text', placeholder: options.placeholder || '' });
    (control as HTMLInputElement | HTMLTextAreaElement).value = options.value || '';
    const errorNode = el('p', { class: 'field-error', hidden: true });
    const body = el('div', { class: 'field' }, el('label', { class: 'field-label' }, options.label), control, errorNode);
    const submit = () => {
      const value = (control as HTMLInputElement | HTMLTextAreaElement).value;
      if (options.validate) {
        const message = options.validate(value);
        if (message) {
          errorNode.textContent = message;
          errorNode.hidden = false;
          control.focus();
          return false;
        }
      }
      finish(value);
      return true;
    };
    control.addEventListener('keydown', (event) => {
      if (!options.multiline && event.key === 'Enter') {
        event.preventDefault();
        submit();
      }
    });
    openModal({
      title: options.title,
      body,
      onClose: () => finish(null),
      initialFocus: control,
      actions: [
        { label: '取消', kind: 'ghost', onClick: () => finish(null) },
        {
          label: options.confirmText || '确定',
          kind: 'primary',
          onClick: () => {
            submit();
            return settled;
          },
        },
      ],
    });
  });
}

/* ============================ 右键菜单 ============================ */

export interface MenuItem {
  label?: string;
  icon?: string;
  danger?: boolean;
  disabled?: boolean;
  hint?: string;
  /** 分隔线 */
  separator?: boolean;
  onClick?: () => void;
}

let openMenuClose: (() => void) | null = null;

export function contextMenu(items: MenuItem[], position: { x: number; y: number }): () => void {
  if (openMenuClose) openMenuClose();
  const menu = el('div', { class: 'context-menu', role: 'menu' });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    menu.remove();
    document.removeEventListener('mousedown', onDocDown, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', close);
    window.removeEventListener('scroll', close, true);
    if (openMenuClose === close) openMenuClose = null;
  };
  const onDocDown = (event: MouseEvent) => {
    if (!menu.contains(event.target as Node)) close();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') close();
  };
  for (const item of items) {
    if (item.separator) {
      menu.appendChild(el('div', { class: 'menu-sep' }));
      continue;
    }
    if (!item.label) continue;
    const node = el(
      'button',
      {
        class: `menu-item ${item.danger ? 'danger' : ''}`.trim(),
        type: 'button',
        role: 'menuitem',
        disabled: item.disabled || undefined,
        on: {
          click: () => {
            if (item.disabled) return;
            close();
            if (item.onClick) item.onClick();
          },
        },
      },
      item.icon ? icon(item.icon, 15) : null,
      el('span', { class: 'menu-label' }, item.label),
      item.hint ? el('span', { class: 'menu-hint' }, item.hint) : null
    );
    menu.appendChild(node);
  }
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  const x = Math.max(6, Math.min(position.x, window.innerWidth - rect.width - 6));
  const y = Math.max(6, Math.min(position.y, window.innerHeight - rect.height - 6));
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  document.addEventListener('mousedown', onDocDown, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', close);
  window.addEventListener('scroll', close, true);
  openMenuClose = close;
  const firstItem = menu.querySelector<HTMLButtonElement>('.menu-item:not([disabled])');
  if (firstItem) firstItem.focus();
  return close;
}

/* ============================ 状态块 ============================ */

export function spinner(size = 18, label = '加载中…'): HTMLElement {
  return el('span', { class: 'spinner-wrap', title: label }, el('i', { class: 'spinner', style: { width: `${size}px`, height: `${size}px` } }), el('span', { class: 'sr-only' }, label));
}

export function loadingBlock(text = '加载中…'): HTMLElement {
  return el('div', { class: 'loading-block' }, spinner(20), el('span', { class: 'loading-text' }, text));
}

export function emptyState(options: { icon?: string; title: string; desc?: string; actions?: (HTMLElement | null)[] }): HTMLElement {
  return el(
    'div',
    { class: 'empty-state' },
    el('div', { class: 'empty-icon' }, icon(options.icon || 'info', 30)),
    el('h3', { class: 'empty-title' }, options.title),
    options.desc ? el('p', { class: 'empty-desc' }, options.desc) : null,
    options.actions && options.actions.length ? el('div', { class: 'empty-actions' }, ...options.actions.filter(Boolean)) : null
  );
}

export function errorBlock(message: string, retry?: () => void): HTMLElement {
  return el(
    'div',
    { class: 'error-block' },
    el('div', { class: 'error-icon' }, icon('alert', 24)),
    el('div', { class: 'error-main' }, el('p', { class: 'error-title' }, '加载失败'), el('p', { class: 'error-desc' }, message)),
    retry ? button('重试', { icon: 'refresh', kind: 'soft', sm: true, onClick: () => retry() }) : null
  );
}

export interface AsyncRenderOptions {
  loadingText?: string;
  /** 失败时是否显示重试按钮 */
  retry?: () => void;
}

/** 异步面板渲染：清空 host → loading → 内容 / 错误块。 */
export async function renderAsync(host: HTMLElement, loader: () => Promise<Node | null>, options: AsyncRenderOptions = {}): Promise<void> {
  clear(host);
  host.appendChild(loadingBlock(options.loadingText || '加载中…'));
  try {
    const node = await loader();
    clear(host);
    if (node) host.appendChild(node);
  } catch (error) {
    clear(host);
    const message = error instanceof Error ? error.message : String(error);
    host.appendChild(errorBlock(message, options.retry));
  }
}

/* ============================ 表单控件 ============================ */

export interface InputOptions {
  value?: string;
  placeholder?: string;
  type?: string;
  className?: string;
  title?: string;
  onInput?: (value: string, event: Event) => void;
  onKeydown?: (event: KeyboardEvent) => void;
  onEnter?: (value: string) => void;
  spellcheck?: boolean;
  disabled?: boolean;
  autofocus?: boolean;
}

export function textInput(options: InputOptions = {}): HTMLInputElement {
  const node = el('input', {
    class: `input ${options.className || ''}`.trim(),
    type: options.type || 'text',
    placeholder: options.placeholder || '',
    title: options.title,
    spellcheck: options.spellcheck === false ? 'false' : undefined,
    disabled: options.disabled || undefined,
    autofocus: options.autofocus || undefined,
  });
  node.value = options.value || '';
  if (options.onInput) {
    node.addEventListener('input', (event) => options.onInput!(node.value, event));
  }
  node.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && options.onEnter) {
      event.preventDefault();
      options.onEnter(node.value);
    }
    if (options.onKeydown) options.onKeydown(event);
  });
  return node;
}

export function textArea(options: Omit<InputOptions, 'type'> & { rows?: number } = {}): HTMLTextAreaElement {
  const node = el('textarea', {
    class: `input textarea ${options.className || ''}`.trim(),
    rows: String(options.rows || 4),
    placeholder: options.placeholder || '',
    title: options.title,
    spellcheck: options.spellcheck === false ? 'false' : undefined,
    disabled: options.disabled || undefined,
  });
  node.value = options.value || '';
  if (options.onInput) node.addEventListener('input', () => options.onInput!(node.value, new Event('input')));
  if (options.onKeydown) node.addEventListener('keydown', options.onKeydown);
  return node;
}

export function searchInput(placeholder: string, value: string, onInput: (value: string) => void, options: { className?: string; onKeydown?: (event: KeyboardEvent) => void } = {}): HTMLElement {
  const input = textInput({
    value,
    placeholder,
    className: `search-input ${options.className || ''}`.trim(),
    onInput,
    spellcheck: false,
    onKeydown: options.onKeydown,
  });
  const clearButton = iconButton('close', '清空搜索', () => {
    input.value = '';
    onInput('');
    input.focus();
  }, { sm: true, className: 'search-clear' });
  clearButton.hidden = !value;
  input.addEventListener('input', () => {
    clearButton.hidden = !input.value;
  });
  return el('div', { class: 'searchbox' }, icon('search', 15, 'icon search-icon'), input, clearButton);
}

export interface SelectOption {
  value: string;
  label: string;
}

export function selectBox(options: SelectOption[], value: string, onChange: (value: string) => void, extra: { title?: string; className?: string; disabled?: boolean } = {}): HTMLSelectElement {
  const node = el('select', { class: `input select ${extra.className || ''}`.trim(), title: extra.title, disabled: extra.disabled || undefined });
  for (const option of options) {
    const nodeOption = el('option', { value: option.value }, option.label);
    node.appendChild(nodeOption);
  }
  node.value = value;
  node.addEventListener('change', () => onChange(node.value));
  return node;
}

export function checkbox(label: string, checked: boolean, onChange: (checked: boolean) => void, extra: { title?: string; disabled?: boolean; className?: string } = {}): HTMLLabelElement {
  const input = el('input', { type: 'checkbox', class: 'checkbox-input' }) as HTMLInputElement;
  input.checked = checked;
  input.disabled = Boolean(extra.disabled);
  input.title = extra.title || '';
  input.addEventListener('change', () => onChange(input.checked));
  return el('label', { class: `checkbox ${extra.className || ''}`.trim(), title: extra.title }, input, el('span', { class: 'checkbox-label' }, label));
}

export function switchControl(label: string, checked: boolean, onChange: (checked: boolean) => void, title?: string): HTMLElement {
  const input = el('input', { type: 'checkbox', class: 'switch-input' }) as HTMLInputElement;
  input.checked = checked;
  input.title = title || '';
  input.addEventListener('change', () => onChange(input.checked));
  return el('label', { class: 'switch', title }, input, el('span', { class: 'switch-track' }, el('span', { class: 'switch-thumb' })), el('span', { class: 'switch-label' }, label));
}

export function fieldRow(labelText: string, control: Node, hint?: string): HTMLElement {
  return el(
    'div',
    { class: 'field' },
    el('label', { class: 'field-label' }, labelText),
    control,
    hint ? el('p', { class: 'field-hint' }, hint) : null
  );
}

export function kbdCombo(combo: string): HTMLElement {
  return el(
    'span',
    { class: 'kbd-combo' },
    kbdLabel(combo)
      .split('+')
      .map((part, index) =>
        el('span', {}, index > 0 ? el('span', { class: 'kbd-plus' }, '+') : null, el('kbd', { class: 'kbd' }, part))
      )
  );
}

/* ============================ 布局 / 表格 / 统计 ============================ */

export function pageHeader(title: string, desc: string, actions: (HTMLElement | null)[] = []): HTMLElement {
  return el(
    'header',
    { class: 'page-header' },
    el('div', { class: 'page-heading' }, el('h1', { class: 'page-title' }, title), desc ? el('p', { class: 'page-desc' }, desc) : null),
    actions.filter(Boolean).length ? el('div', { class: 'page-actions' }, ...actions.filter(Boolean)) : null
  );
}

export function panel(title: string | null, body: Child, actions: (HTMLElement | null)[] = [], extraClass = ''): HTMLElement {
  return el(
    'section',
    { class: `panel ${extraClass}`.trim() },
    title || actions.length
      ? el('header', { class: 'panel-header' }, title ? el('h2', { class: 'panel-title' }, title) : null, actions.length ? el('div', { class: 'panel-actions' }, ...actions.filter(Boolean)) : null)
      : null,
    el('div', { class: 'panel-body' }, body)
  );
}

export function toolbar(...children: (Child | null | false)[]): HTMLElement {
  return el('div', { class: 'toolbar' }, ...children);
}

export function spacer(): HTMLElement {
  return el('div', { class: 'spacer' });
}

export function divider(): HTMLElement {
  return el('hr', { class: 'divider' });
}

export interface TableColumn<T> {
  key: string;
  title: string;
  width?: string;
  align?: 'left' | 'right' | 'center';
  sortable?: boolean;
  className?: string;
  render: (row: T, index: number) => Child;
}

export interface DataTableOptions<T> {
  columns: TableColumn<T>[];
  rows: T[];
  sort?: SortState;
  onSort?: (key: string) => void;
  onRowClick?: (row: T, index: number, event: MouseEvent) => void;
  onRowContextMenu?: (row: T, index: number, event: MouseEvent) => void;
  rowClass?: (row: T, index: number) => string;
  empty?: Child;
  compact?: boolean;
  className?: string;
}

export function dataTable<T>(options: DataTableOptions<T>): HTMLElement {
  if (options.rows.length === 0) {
    return el('div', { class: 'table-empty' }, options.empty || el('p', { class: 'dim' }, '没有符合条件的数据。'));
  }
  const table = el('table', { class: `data-table ${options.compact ? 'compact' : ''} ${options.className || ''}`.trim() });
  const thead = el('thead');
  const headRow = el('tr');
  for (const column of options.columns) {
    const active = options.sort && options.sort.key === column.key && options.sort.dir !== 0;
    const th = el('th', {
      class: `${column.align ? `align-${column.align}` : ''} ${column.sortable ? 'sortable' : ''} ${active ? 'sorted' : ''}`.trim(),
      style: column.width ? { width: column.width } : undefined,
      title: column.sortable ? '点击排序' : undefined,
    });
    th.appendChild(el('span', { class: 'th-label' }, column.title));
    if (options.sort && active) {
      th.appendChild(icon(options.sort!.dir === 1 ? 'chevron-up' : 'chevron-down', 12, 'icon sort-icon'));
    }
    if (column.sortable && options.onSort) {
      th.addEventListener('click', () => options.onSort!(column.key));
    }
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);
  const tbody = el('tbody');
  options.rows.forEach((row, index) => {
    const tr = el('tr', {
      class: [
        options.onRowClick ? 'clickable' : '',
        options.rowClass ? options.rowClass(row, index) : '',
      ]
        .join(' ')
        .trim(),
    });
    for (const column of options.columns) {
      const td = el('td', { class: column.align ? `align-${column.align} ${column.className || ''}` : column.className || '' });
      const rendered = column.render(row, index);
      if (rendered instanceof Node) td.appendChild(rendered);
      else if (rendered !== null && rendered !== undefined && rendered !== false) td.appendChild(document.createTextNode(String(rendered)));
      tr.appendChild(td);
    }
    if (options.onRowClick) {
      tr.addEventListener('click', (event) => options.onRowClick!(row, index, event));
    }
    if (options.onRowContextMenu) {
      tr.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        options.onRowContextMenu!(row, index, event);
      });
    }
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  const wrapper = el('div', { class: 'table-scroll' }, table);
  return wrapper;
}

export function statCard(options: { label: string; value: Child; sub?: Child; icon?: string; tone?: string }): HTMLElement {
  return el(
    'div',
    { class: `stat-card ${options.tone ? `tone-${options.tone}` : ''}`.trim() },
    options.icon ? el('div', { class: 'stat-icon' }, icon(options.icon, 18)) : null,
    el('div', { class: 'stat-main' }, el('div', { class: 'stat-value' }, options.value), el('div', { class: 'stat-label' }, options.label), options.sub ? el('div', { class: 'stat-sub' }, options.sub) : null)
  );
}

export interface BarRowOptions {
  label: string;
  value: number;
  max: number;
  suffix?: string;
  tone?: string;
  onClick?: () => void;
  title?: string;
}

export function barRows(items: BarRowOptions[]): HTMLElement {
  const wrap = el('div', { class: 'bars' });
  const max = Math.max(1, ...items.map((item) => Math.abs(item.max) || 0));
  for (const item of items) {
    const pct = Math.max(0.5, Math.min(100, (Math.abs(item.value) / max) * 100));
    const row = el(
      'div',
      {
        class: `bar-row ${item.onClick ? 'clickable' : ''} ${item.tone ? `tone-${item.tone}` : ''}`.trim(),
        title: item.title || `${item.label}：${fmtNum(item.value)}`,
        on: item.onClick ? { click: item.onClick as EventListener } : undefined,
      },
      el('span', { class: 'bar-label' }, item.label),
      el('span', { class: 'bar-track' }, el('span', { class: 'bar-fill', style: { width: `${pct}%` } })),
      el('span', { class: 'bar-num' }, `${fmtNum(item.value)}${item.suffix || ''}`)
    );
    wrap.appendChild(row);
  }
  if (items.length === 0) wrap.appendChild(el('p', { class: 'dim' }, '暂无数据。'));
  return wrap;
}

export function progressBar(value: number, options: { label?: string; right?: string; tone?: string } = {}): HTMLElement {
  const pct = toPercentValue(value);
  return el(
    'div',
    { class: `progress ${options.tone ? `tone-${options.tone}` : ''}`.trim() },
    options.label || options.right ? el('div', { class: 'progress-meta' }, el('span', {}, options.label || ''), el('span', { class: 'mono' }, options.right || `${pct.toFixed(1)}%`)) : null,
    el('div', { class: 'progress-track' }, el('div', { class: 'progress-fill', style: { width: `${pct}%` } }))
  );
}

export interface TabItem {
  id: string;
  label: string;
  hint?: string;
  count?: number;
}

/** 页内筛选标签栏 */
export function segTabs(items: TabItem[], activeId: string, onSelect: (id: string) => void): HTMLElement {
  const bar = el('div', { class: 'seg-tabs', role: 'tablist' });
  for (const item of items) {
    bar.appendChild(
      el(
        'button',
        {
          class: `seg-tab ${item.id === activeId ? 'active' : ''}`.trim(),
          type: 'button',
          role: 'tab',
          'aria-selected': item.id === activeId ? 'true' : 'false',
          title: item.hint,
          on: { click: () => onSelect(item.id) },
        },
        el('span', {}, item.label),
        item.count !== undefined ? el('span', { class: 'seg-count' }, fmtNum(item.count)) : null
      )
    );
  }
  return bar;
}

/** 分页器：page 从 0 开始 */
export function pagination(options: { page: number; limit: number; total: number; onChange: (page: number) => void }): HTMLElement {
  const pages = Math.max(1, Math.ceil(options.total / Math.max(1, options.limit)));
  const page = Math.min(options.page, pages - 1);
  return el(
    'div',
    { class: 'pagination' },
    el('span', { class: 'pagination-info' }, `共 ${fmtNum(options.total)} 条 · 第 ${page + 1}/${pages} 页`),
    el(
      'div',
      { class: 'pagination-actions' },
      button('上一页', { kind: 'ghost', sm: true, icon: 'arrow-left', disabled: page <= 0, onClick: () => options.onChange(page - 1) }),
      button('下一页', { kind: 'ghost', sm: true, icon: 'arrow-right', disabled: page >= pages - 1, onClick: () => options.onChange(page + 1) })
    )
  );
}

/** 键值信息行（信息列表） */
export function infoRow(label: string, value: Child, options: { mono?: boolean; title?: string } = {}): HTMLElement {
  return el(
    'div',
    { class: 'info-row', title: options.title },
    el('span', { class: 'info-label' }, label),
    el('span', { class: `info-value ${options.mono ? 'mono' : ''}`.trim() }, value)
  );
}

/** 可折叠区块 */
export function collapsible(title: string, body: Child, options: { open?: boolean; count?: number; actions?: (HTMLElement | null)[]; id?: string } = {}): HTMLElement {
  const open = options.open !== false;
  const content = el('div', { class: 'collapse-body' }, body);
  const caret = icon(open ? 'chevron-down' : 'chevron-right', 14, 'icon collapse-caret');
  const head = el(
    'button',
    {
      class: 'collapse-head',
      type: 'button',
      'aria-expanded': open ? 'true' : 'false',
      on: {
        click: () => {
          const next = content.hasAttribute('hidden');
          if (next) content.removeAttribute('hidden');
          else content.setAttribute('hidden', '');
          head.setAttribute('aria-expanded', next ? 'true' : 'false');
          caret.replaceWith(icon(next ? 'chevron-down' : 'chevron-right', 14, 'icon collapse-caret'));
        },
      },
    },
    caret,
    el('span', { class: 'collapse-title' }, title),
    options.count !== undefined ? el('span', { class: 'pill' }, fmtNum(options.count)) : null
  );
  if (!open) content.setAttribute('hidden', '');
  return el('section', { class: 'collapse', id: options.id }, el('header', { class: 'collapse-header' }, head, options.actions ? el('div', { class: 'collapse-actions' }, ...options.actions.filter(Boolean)) : null), content);
}

/* ============================ 帮助 / 快捷键 ============================ */

export const SHORTCUTS: { combo: string; desc: string }[] = [
  { combo: 'Ctrl+K', desc: '聚焦搜索框' },
  { combo: 'Ctrl+S', desc: '保存全部修改（先预览）' },
  { combo: 'Ctrl+N', desc: '克隆新建单位' },
  { combo: 'Ctrl+W', desc: '关闭当前标签' },
  { combo: 'Ctrl+Tab', desc: '切换到下一个标签' },
  { combo: 'Ctrl+Shift+Tab', desc: '切换到上一个标签' },
  { combo: 'Alt+1 ~ Alt+8', desc: '切换页面（编辑器/图标工坊/自建内容/字段词典/审核/统计/备份/设置）' },
  { combo: 'F1 / ?', desc: '打开快捷键帮助' },
  { combo: 'Esc', desc: '关闭弹窗 / 菜单' },
  { combo: '↑ ↓', desc: '搜索结果列表内移动' },
  { combo: 'Enter', desc: '打开选中的搜索结果' },
];

export function openShortcutsDialog(): void {
  const list = el(
    'div',
    { class: 'shortcut-list' },
    ...SHORTCUTS.map((item) => el('div', { class: 'shortcut-row' }, kbdCombo(item.combo), el('span', { class: 'shortcut-desc' }, item.desc)))
  );
  openModal({
    title: '键盘快捷键',
    subtitle: '所有写操作都会先显示预览或确认，保存前自动备份。',
    size: 'md',
    body: el(
      'div',
      {},
      list,
      divider(),
      el(
        'div',
        { class: 'help-note' },
        el('p', {}, '字段编辑只保存在浏览器内存中，点顶栏「保存全部修改」会一次提交到 /api/save，并自动备份两个 ini、追加变更日志。'),
        el('p', {}, '遇到「文件已被外部修改」提示时，说明 ini 在你打开期间被其它程序改动：请点「重新加载」后再改，避免覆盖别人的修改。')
      )
    ),
    actions: [{ label: '知道了', kind: 'primary' }],
  });
}

/* ============================ 其他 ============================ */

export function sectionTitleRow(meta: SectionMeta): HTMLElement {
  return el(
    'div',
    { class: 'section-title-row' },
    typeBadge(meta.type),
    el('h2', { class: 'section-name mono' }, meta.name),
    meta.cn ? el('span', { class: 'section-cn' }, meta.cn) : el('span', { class: 'section-cn dim' }, '（无中文名）'),
    meta.en ? el('span', { class: 'section-en dim' }, meta.en) : null,
    meta.starred ? el('span', { class: 'badge badge-star', title: '已星标' }, starGlyph(true, 12), '星标') : null,
    meta.created ? el('span', { class: 'badge badge-created', title: `创建于 ${meta.created.createdAt}${meta.created.cloneFrom ? `；克隆自 ${meta.created.cloneFrom}` : ''}` }, '自建') : null
  );
}

/** 结果列表项类型颜色类 */
export function typeClass(type: string): string {
  return `type-${type}`;
}

/** 空值占位 */
export function placeholder(value: string | null | undefined, fallback = '—'): string {
  if (value === null || value === undefined || value === '') return fallback;
  return String(value);
}

export function timeCell(iso: string | null | undefined): HTMLElement {
  return el('span', { class: 'mono dim', title: iso ? fmtDateTime(iso) : '' }, iso ? fmtDateTime(iso) : '—');
}

export function nowStamp(): string {
  const date = new Date();
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
}
