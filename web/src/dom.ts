/**
 * DOM 与通用小工具（零依赖）。
 * 所有视图模块共享；不引用任何第三方库。
 */

/* ============================ 元素创建 ============================ */

export type Child = Node | string | number | null | undefined | false;

export interface ElProps {
  class?: string;
  id?: string;
  title?: string;
  text?: string;
  html?: string;
  style?: string | Record<string, string>;
  attrs?: Record<string, string | number | boolean | null | undefined>;
  dataset?: Record<string, string>;
  on?: Record<string, EventListener>;
  ref?: (node: HTMLElement) => void;
  [key: string]: unknown;
}

function applyProps(node: HTMLElement, props: ElProps | null | undefined): void {
  if (!props) return;
  for (const key of Object.keys(props)) {
    const value = props[key];
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class' || key === 'className') {
      node.className = String(value);
    } else if (key === 'text') {
      node.textContent = String(value);
    } else if (key === 'html') {
      node.innerHTML = String(value);
    } else if (key === 'style') {
      if (typeof value === 'string') {
        node.setAttribute('style', value);
      } else {
        for (const prop of Object.keys(value as Record<string, string>)) {
          node.style.setProperty(prop, (value as Record<string, string>)[prop]);
        }
      }
    } else if (key === 'attrs') {
      for (const name of Object.keys(value as Record<string, unknown>)) {
        const attrValue = (value as Record<string, unknown>)[name];
        if (attrValue === null || attrValue === undefined || attrValue === false) continue;
        if (attrValue === true) node.setAttribute(name, '');
        else node.setAttribute(name, String(attrValue));
      }
    } else if (key === 'dataset') {
      for (const name of Object.keys(value as Record<string, string>)) {
        node.dataset[name] = String((value as Record<string, string>)[name]);
      }
    } else if (key === 'on') {
      for (const eventName of Object.keys(value as Record<string, EventListener>)) {
        node.addEventListener(eventName, (value as Record<string, EventListener>)[eventName]);
      }
    } else if (key === 'ref') {
      try {
        (value as (node: HTMLElement) => void)(node);
      } catch {
        /* ignore */
      }
    } else if (key.length > 2 && key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    } else if (typeof value === 'function') {
      node.addEventListener(key.toLowerCase(), value as EventListener);
    } else if (value === true) {
      node.setAttribute(key, '');
    } else {
      node.setAttribute(key, String(value));
    }
  }
}

function appendChildren(node: HTMLElement, children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) {
      appendChildren(node, child as Child[]);
      continue;
    }
    if (child instanceof Node) {
      node.appendChild(child);
    } else {
      node.appendChild(document.createTextNode(String(child)));
    }
  }
}

/** 创建 DOM 元素：el('div', { class: 'x', on: { click: fn } }, '文本', childNode) */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: ElProps | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  applyProps(node, props);
  appendChildren(node, children);
  return node;
}

/** 清空节点的所有子元素。 */
export function clear(node: HTMLElement | null | undefined): void {
  if (!node) return;
  while (node.firstChild) node.removeChild(node.firstChild);
}

export function frag(...children: Child[]): DocumentFragment {
  const fragment = document.createDocumentFragment();
  appendChildren(fragment as unknown as HTMLElement, children);
  return fragment;
}

/** 事件绑定快捷方式，返回解绑函数。 */
export function on<T extends EventTarget>(
  target: T,
  type: string,
  handler: EventListenerOrEventListenerObject,
  options?: boolean | AddEventListenerOptions
): () => void {
  target.addEventListener(type, handler, options);
  return () => target.removeEventListener(type, handler, options);
}

export function $<T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T | null {
  return root.querySelector<T>(selector);
}

export function $$<T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T[] {
  return Array.from(root.querySelectorAll<T>(selector));
}

/* ============================ 图标 ============================ */

const ICON_PATHS: Record<string, string> = {
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
  star: '<path d="M12 3.6l2.5 5.1 5.6.8-4 3.9.9 5.6-5-2.7-5 2.7.9-5.6-4-3.9 5.6-.8z"/>',
  'star-filled':
    '<path fill="currentColor" stroke="none" d="M12 3.4l2.6 5.4 5.9.9-4.3 4.2 1 5.9-5.2-2.8-5.2 2.8 1-5.9L3.5 9.7l5.9-.9z"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  save: '<path d="M5 4h11l3 3v13H5z"/><path d="M9 4v5h6V4M8 20v-6h8v6"/>',
  refresh:
    '<path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20 4v4.5h-4.5"/>',
  book: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15.5H6.5A2.5 2.5 0 0 0 4 21z"/><path d="M8 7h8M8 10.5h5"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1.3"/><circle cx="4.5" cy="12" r="1.3"/><circle cx="4.5" cy="18" r="1.3"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  database: '<ellipse cx="12" cy="5.5" rx="8" ry="3"/><path d="M4 5.5v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6M4 11.5v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>',
  settings:
    '<circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  'chevron-right': '<path d="m9 6 6 6-6 6"/>',
  'chevron-up': '<path d="m6 15 6-6 6 6"/>',
  warning: '<path d="M12 3.5 22 20H2z"/><path d="M12 9.5v5M12 17.6v.1"/>',
  check: '<path d="m4.5 12.5 5 5L20 6.5"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13"/><path d="M10 11v5M14 11v5"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M15 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3"/>',
  download: '<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5"/><path d="M4.5 19.5h15"/>',
  upload: '<path d="M12 15V4M7.5 8.5 12 4l4.5 4.5"/><path d="M4.5 19.5h15"/>',
  keyboard:
    '<rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M6 10h.01M9.5 10h.01M13 10h.01M16.5 10h.01M19 10h.01M6 13.5h.01M9.5 13.5h.01M13 13.5h.01M16.5 13.5h.01M8 17h8"/>',
  external: '<path d="M14 4h6v6"/><path d="M20 4 10 14"/><path d="M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5"/>',
  link: '<path d="M10.5 13.5a4 4 0 0 0 5.7 0l2.6-2.6a4 4 0 1 0-5.7-5.7L11.7 6.6"/><path d="M13.5 10.5a4 4 0 0 0-5.7 0l-2.6 2.6a4 4 0 1 0 5.7 5.7l1.4-1.4"/>',
  filter: '<path d="M3.5 5h17l-6.4 7.6V20l-4.2-2.2v-5.2z"/>',
  sort: '<path d="M8 5v14M4.5 15.5 8 19l3.5-3.5M16 19V5M12.5 8.5 16 5l3.5 3.5"/>',
  code: '<path d="m8 7-5 5 5 5M16 7l5 5-5 5"/>',
  panel: '<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M14.5 4.5v15"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 8v.1"/>',
  undo: '<path d="M9 7 4 12l5 5"/><path d="M4 12h9a6 6 0 0 1 0 12h-1.5"/>',
  'arrow-left': '<path d="M19 12H5M10.5 6.5 5 12l5.5 5.5"/>',
  'arrow-right': '<path d="M5 12h14M13.5 6.5 19 12l-5.5 5.5"/>',
  'arrow-up': '<path d="M12 19V5M6.5 10.5 12 5l5.5 5.5"/>',
  edit: '<path d="M4 20h4l11-11a2.6 2.6 0 0 0-3.7-3.7L4.3 16.3z"/><path d="m13.5 6.5 3.7 3.7"/>',
  file: '<path d="M13 3.5H6.5a1.5 1.5 0 0 0-1.5 1.5v14a1.5 1.5 0 0 0 1.5 1.5h11a1.5 1.5 0 0 0 1.5-1.5V9.5z"/><path d="M13 3.5v6h6"/>',
  folder: '<path d="M3.5 6.5A1.5 1.5 0 0 1 5 5h4.5l2 2.5H19a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 19 19.5H5A1.5 1.5 0 0 1 3.5 18z"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  play: '<path d="M7 4.5 19.5 12 7 19.5z"/>',
  'x-circle': '<circle cx="12" cy="12" r="8.5"/><path d="m9 9 6 6M15 9l-6 6"/>',
  'check-circle': '<circle cx="12" cy="12" r="8.5"/><path d="m8 12 2.8 2.8L16.5 9"/>',
  ok: '<circle cx="12" cy="12" r="8.5"/><path d="m8 12 2.8 2.8L16.5 9"/>',
  alert: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V13M12 16.4v.1"/>',
  more: '<circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
  dot: '<circle cx="12" cy="12" r="3.2" fill="currentColor" stroke="none"/>',
  'arrow-down': '<path d="M12 5v14M6.5 13.5 12 19l5.5-5.5"/>',
  swap: '<path d="M7 7h13M16 3.5 20 7l-4 3.5M17 17H4M8 13.5 4 17l4 3.5"/>',
  terminal: '<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="m7.5 10 2.5 2-2.5 2M12.5 15h4"/>',
  shield: '<path d="M12 3.5 5 6.5v5c0 4.4 3 7.6 7 9 4-1.4 7-4.6 7-9v-5z"/><path d="m9 11.8 2.2 2.2 4-4"/>',
  spark: '<path d="M12 3.5v5M12 15.5v5M3.5 12h5M15.5 12h5M6 6l3 3M15 15l3 3M18 6l-3 3M9 15l-3 3"/>',
  cloud: '<path d="M7 18.5h10a3.5 3.5 0 0 0 .3-7A5.5 5.5 0 0 0 6.7 10 4.3 4.3 0 0 0 7 18.5z"/>',
  image: '<rect x="3" y="4.5" width="18" height="15" rx="2"/><circle cx="8.5" cy="9.5" r="1.6"/><path d="m4 17 5-5 4 4 3-3 4 4"/>',
  palette:
    '<path d="M12 3.5a8.5 8.5 0 1 0 0 17c1.2 0 1.8-.8 1.8-1.8 0-.6-.2-1-.5-1.4-.3-.4-.5-.8-.5-1.3 0-1 .8-1.7 1.8-1.7h2.1a4.3 4.3 0 0 0 4.3-4.3c0-3.6-4-6.5-9-6.5z"/><circle cx="7.5" cy="10" r="1.1" fill="currentColor" stroke="none"/><circle cx="11" cy="7" r="1.1" fill="currentColor" stroke="none"/><circle cx="15.5" cy="8.2" r="1.1" fill="currentColor" stroke="none"/>',
  wand: '<path d="m5 19 9.5-9.5M15.5 8.5l1-1"/><path d="M14 3v3M18.5 4.5 17 6M21 9h-3M18.5 13.5 17 12"/><path d="m12.5 6.5 1 1"/>',
  grid: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M9.3 4v16M14.7 4v16M4 9.3h16M4 14.7h16"/>',
};

export function icon(name: string, size = 16, className = 'icon'): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.innerHTML = ICON_PATHS[name] || ICON_PATHS.dot;
  return svg;
}

/* ============================ 格式化 ============================ */

export function fmtBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

export function fmtNum(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  return value.toLocaleString('zh-CN');
}

export function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** 兼容 "YYYY-MM-DD HH:mm:ss"（无 T）与 ISO 字符串两种时间格式 */
function parseDateValue(value: string): Date {
  const text = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(value) ? value.replace(' ', 'T') : value;
  return new Date(text);
}

/** ISO 时间 → 本地 YYYY-MM-DD HH:mm:ss */
export function fmtDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = parseDateValue(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  );
}

/** ISO 时间 → 本地 YYYY-MM-DD HH:mm */
export function fmtDateShort(value: string | null | undefined): string {
  if (!value) return '—';
  const date = parseDateValue(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function fmtRelative(value: string | null | undefined): string {
  if (!value) return '—';
  const date = parseDateValue(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  const diff = Date.now() - date.getTime();
  const abs = Math.abs(diff);
  if (abs < 45_000) return diff >= 0 ? '刚刚' : '马上';
  if (abs < 3_600_000) return `${Math.round(abs / 60_000)} 分钟${diff >= 0 ? '前' : '后'}`;
  if (abs < 86_400_000) return `${Math.round(abs / 3_600_000)} 小时${diff >= 0 ? '前' : '后'}`;
  if (abs < 30 * 86_400_000) return `${Math.round(abs / 86_400_000)} 天${diff >= 0 ? '前' : '后'}`;
  return fmtDateShort(value);
}

/** 百分比：兼容后端返回 0~1 或 0~100 两种口径 */
export function fmtPercent(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  const pct = Math.abs(value) <= 1 ? value * 100 : value;
  return `${pct.toFixed(digits)}%`;
}

/** 0~1 或 0~100 → 0~100 的数值（用于进度条宽度） */
export function toPercentValue(value: number | null | undefined): number {
  if (value === null || value === undefined || Number.isNaN(value)) return 0;
  const pct = Math.abs(value) <= 1 ? value * 100 : value;
  return Math.max(0, Math.min(100, pct));
}

export function shortSha(sha: string | null | undefined): string {
  if (!sha) return '—';
  return sha.slice(0, 8);
}

export function truncate(text: string, max = 80): string {
  if (!text) return '';
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

/* ============================ 异步 / 交互 ============================ */

export function debounce<A extends unknown[]>(fn: (...args: A) => void, wait = 250): (...args: A) => void {
  let timer = 0;
  return (...args: A) => {
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = 0;
      fn(...args);
    }, wait);
  };
}

export function throttle<A extends unknown[]>(fn: (...args: A) => void, wait = 250): (...args: A) => void {
  let last = 0;
  let timer = 0;
  return (...args: A) => {
    const now = Date.now();
    const remain = wait - (now - last);
    if (remain <= 0) {
      last = now;
      fn(...args);
    } else if (!timer) {
      timer = window.setTimeout(() => {
        timer = 0;
        last = Date.now();
        fn(...args);
      }, remain);
    }
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext !== false) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 退回到 execCommand */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', 'readonly');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function downloadText(filename: string, text: string, mime = 'text/plain;charset=utf-8'): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** 通过隐藏 iframe 触发服务端文件下载（用于 TSV 导出路由）。 */
export function downloadFromUrl(url: string): void {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
}

export function isMac(): boolean {
  return /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
}

/** 快捷键展示：Ctrl+Shift+S → Ctrl+Shift+S（Mac 显示 ⌘） */
export function kbdLabel(combo: string): string {
  if (!isMac()) return combo;
  return combo
    .replace(/Ctrl/g, '⌘')
    .replace(/Alt/g, '⌥')
    .replace(/Shift/g, '⇧');
}

/* ============================ 数组 / 字符串 ============================ */

export function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

export function sortBy<T>(items: T[], pick: (item: T) => number | string, dir: 1 | -1 = 1): T[] {
  return items.slice().sort((a, b) => {
    const left = pick(a);
    const right = pick(b);
    if (typeof left === 'number' && typeof right === 'number') return (left - right) * dir;
    return String(left).localeCompare(String(right), 'zh-CN') * dir;
  });
}

export function groupCount<T>(items: T[], pick: (item: T) => string | null | undefined): Record<string, number> {
  const result: Record<string, number> = {};
  for (const item of items) {
    const key = pick(item) || '（空）';
    result[key] = (result[key] || 0) + 1;
  }
  return result;
}

export function sortedEntries(map: Record<string, number> | null | undefined, dir: 1 | -1 = -1): [string, number][] {
  if (!map) return [];
  return Object.keys(map)
    .map((key) => [key, map[key]] as [string, number])
    .sort((a, b) => (a[1] - b[1]) * dir);
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 输入防抖执行 & 防止竞态：只采用最后一次调用的结果。 */
export class LatestOnly {
  private seq = 0;
  private task: Promise<void> | null = null;
  private abort: AbortController | null = null;

  run<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
    this.seq += 1;
    const seq = this.seq;
    if (this.abort) this.abort.abort();
    const controller = new AbortController();
    this.abort = controller;
    const promise = (async () => {
      try {
        const result = await task(controller.signal);
        return seq === this.seq ? result : null;
      } catch (error) {
        if (controller.signal.aborted) return null;
        throw error;
      }
    })();
    this.task = promise.then(() => undefined).catch(() => undefined);
    return promise;
  }

  get busy(): boolean {
    return this.task !== null;
  }
}
