/**
 * 视图约定：每个视图模块导出 render(ctx)。
 * main.ts 负责挂载/销毁；视图自行订阅 store 并在 onDispose 中清理。
 */

export interface ViewContext {
  /** 视图根容器（已清空） */
  host: HTMLElement;
  /** 注册销毁回调（取消订阅、定时器等） */
  onDispose: (fn: () => void) => void;
}

export type ViewRender = (ctx: ViewContext) => void | Promise<void>;
