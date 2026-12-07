/**
 * HTTP 路由：严格按 docs/API.md 实现。
 *
 * - 统一响应封装 {ok,data} / {ok:false,error:{code,message}}；
 * - 写操作经 WriteQueue 串行化；
 * - 未匹配的 /api/* → 404 JSON；其余交静态资源处理。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FileId } from '../types.ts';
import type { AppContext } from '../app/context.ts';
import { badRequest, notFound } from '../app/errors.ts';
import type { StaticHandler } from './static.ts';
import {
  matchPath,
  queryFlag,
  queryInt,
  queryList,
  queryValue,
  readJsonBody,
  runHandler,
  sendFail,
  sendOk,
  sendBinary,
  sendText,
  WriteQueue,
  type PathParams,
  type RouteHandler,
} from './http.ts';

export interface RouterDeps {
  ctx: AppContext;
  writeQueue: WriteQueue;
  staticHandler: StaticHandler;
}

interface Route {
  method: 'GET' | 'POST' | 'PUT';
  pattern: string;
  handler: RouteHandler;
}

const CHANGELOG_HEADER = '时间\t文件\t段\t字段\t旧值\t新值\t行号';

/** TSV 单元格清洗：制表符/换行替换为空格（v1 行为） */
function cleanCell(value: unknown): string {
  if (value == null) return '';
  return String(value).replace(/\t/g, ' ').replace(/\r/g, ' ').replace(/\n/g, ' ');
}

function asRecord(body: unknown): Record<string, unknown> {
  if (body == null || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest('请求体必须是 JSON 对象');
  }
  return body as Record<string, unknown>;
}

function requireFileId(raw: string, fieldName = 'file'): FileId {
  if (raw !== 'rulesmo' && raw !== 'artmo') {
    throw badRequest(`${fieldName} 必须是 rulesmo 或 artmo，收到：${raw || '（空）'}`);
  }
  return raw;
}

/** 构造路由表 */
export function createRoutes(deps: RouterDeps): Route[] {
  const { ctx, writeQueue } = deps;
  const routes: Route[] = [];

  const json = (method: Route['method'], pattern: string, handler: RouteHandler) => {
    routes.push({ method, pattern, handler });
  };
  /** 写操作包装：串行队列 */
  const write =
    (handler: RouteHandler): RouteHandler =>
    (req, res, url, params) =>
      writeQueue.run(async () => {
        await handler(req, res, url, params);
      });

  // ---------------------------------------------------------
  // 1. 健康 / 元信息 / 设置
  // ---------------------------------------------------------
  json('GET', '/api/health', (req, res) => {
    sendOk(res, ctx.health());
  });

  json('GET', '/api/meta', (req, res) => {
    sendOk(res, ctx.meta());
  });

  json('GET', '/api/settings', (req, res) => {
    sendOk(res, ctx.getSettings());
  });

  json(
    'PUT',
    '/api/settings',
    write(async (req, res) => {
      const body = asRecord(await readJsonBody(req));
      const settings = await ctx.updateSettings(body as never);
      sendOk(res, settings);
    })
  );

  json('GET', '/api/ui-state', (req, res) => {
    sendOk(res, ctx.getUiState());
  });

  json(
    'PUT',
    '/api/ui-state',
    write(async (req, res) => {
      const body = await readJsonBody(req);
      sendOk(res, ctx.saveUiState(body));
    })
  );

  json('GET', '/api/stars', (req, res) => {
    sendOk(res, ctx.getStars());
  });

  json(
    'PUT',
    '/api/stars',
    write(async (req, res) => {
      const body = asRecord(await readJsonBody(req));
      sendOk(res, ctx.setStar(body as never));
    })
  );

  json('GET', '/api/created/links', (req, res) => {
    sendOk(res, { items: ctx.createdLinks() });
  });

  json(
    'PUT',
    '/api/created/links',
    write(async (req, res) => {
      const body = asRecord(await readJsonBody(req));
      sendOk(res, ctx.setCreatedLink(body as never));
    })
  );

  // ---------------------------------------------------------
  // 2. 搜索与段
  // ---------------------------------------------------------
  json('GET', '/api/search', (req, res, url) => {
    const result = ctx.search({
      q: queryValue(url, 'q'),
      types: queryList(url, 'types'),
      limit: queryInt(url, 'limit', 200, 1, 2000),
      offset: queryInt(url, 'offset', 0, 0),
      starredOnly: queryFlag(url, 'starredOnly'),
    });
    sendOk(res, result);
  });

  json('GET', '/api/sections/:file/:name/raw', (req, res, url, params) => {
    const file = requireFileId((params as PathParams).file);
    const raw = ctx.sectionRaw(file, (params as PathParams).name);
    sendOk(res, { raw });
  });

  json('GET', '/api/sections/:file/:name', (req, res, url, params) => {
    const file = requireFileId((params as PathParams).file);
    sendOk(res, ctx.sectionView(file, (params as PathParams).name));
  });

  json('GET', '/api/created', (req, res) => {
    sendOk(res, ctx.createdContent());
  });

  // v1.10：删除自建内容（可同时删除自建段/自建图标，级联挂载子段）
  json(
    'POST',
    '/api/created/delete',
    write(async (req, res) => {
      const body = asRecord(await readJsonBody(req));
      sendOk(res, ctx.deleteCreatedContent(body as never));
    })
  );

  json('GET', '/api/refs/:file/:name', (req, res, url, params) => {
    const file = requireFileId((params as PathParams).file);
    sendOk(res, ctx.refs(file, (params as PathParams).name));
  });

  json(
    'POST',
    '/api/reload',
    write(async (req, res) => {
      const result = await ctx.reload();
      sendOk(res, result);
    })
  );

  // ---------------------------------------------------------
  // 3. 预览 / 保存
  // ---------------------------------------------------------
  json('POST', '/api/preview', async (req, res) => {
    const body = asRecord(await readJsonBody(req));
    sendOk(res, ctx.preview(body));
  });

  json(
    'POST',
    '/api/save',
    write(async (req, res) => {
      const body = asRecord(await readJsonBody(req));
      sendOk(res, await ctx.save(body));
    })
  );

  // ---------------------------------------------------------
  // 4. 克隆
  // ---------------------------------------------------------
  json('GET', '/api/clone/options/:file/:name', (req, res, url, params) => {
    const file = requireFileId((params as PathParams).file);
    sendOk(res, ctx.cloneOptions({ file, name: (params as PathParams).name }));
  });

  json('POST', '/api/clone/preview', async (req, res) => {
    const body = asRecord(await readJsonBody(req));
    sendOk(res, ctx.clonePreview(body));
  });

  json(
    'POST',
    '/api/clone/execute',
    write(async (req, res) => {
      const body = asRecord(await readJsonBody(req));
      sendOk(res, await ctx.cloneExecute(body));
    })
  );

  // ---------------------------------------------------------
  // 5. 知识库 / 字段词典 / 审核
  // ---------------------------------------------------------
  json('GET', '/api/kb/stats', (req, res) => {
    sendOk(res, ctx.kbStats());
  });

  json('GET', '/api/kb/fields', (req, res, url) => {
    const result = ctx.kbFields({
      q: queryValue(url, 'q'),
      scope: queryValue(url, 'scope'),
      type: queryValue(url, 'type'),
      confidence: queryList(url, 'confidence'),
      review: queryValue(url, 'review'),
      limit: queryInt(url, 'limit', 100, 1, 1000),
      offset: queryInt(url, 'offset', 0, 0),
    });
    sendOk(res, result);
  });

  json('GET', '/api/kb/field', (req, res, url) => {
    const scope = queryValue(url, 'scope');
    const key = queryValue(url, 'key');
    if (!scope || !key) throw badRequest('需要 scope 与 key 参数');
    sendOk(res, ctx.kbField({ scope, key }));
  });

  json(
    'POST',
    '/api/kb/field',
    write(async (req, res) => {
      const body = asRecord(await readJsonBody(req));
      sendOk(res, ctx.kbFieldSave(body));
    })
  );

  json(
    'POST',
    '/api/kb/field/revert',
    write(async (req, res) => {
      const body = asRecord(await readJsonBody(req));
      sendOk(res, ctx.kbFieldRevert(body));
    })
  );

  json(
    'POST',
    '/api/kb/field/decision',
    write(async (req, res) => {
      const body = asRecord(await readJsonBody(req));
      sendOk(res, ctx.kbFieldDecision(body));
    })
  );

  json('GET', '/api/kb/review/queue', (req, res, url) => {
    const result = ctx.kbReviewQueue({
      filter: queryValue(url, 'filter') || 'pending',
      scope: queryValue(url, 'scope'),
      limit: queryInt(url, 'limit', 100, 1, 1000),
      offset: queryInt(url, 'offset', 0, 0),
    });
    sendOk(res, result);
  });

  json('GET', '/api/kb/export-kb.tsv', (req, res) => {
    const text = ctx.kbExportTsv();
    sendText(res, text, 'text/tab-separated-values; charset=utf-8');
  });

  json('GET', '/api/kb/export-extended.json', (req, res) => {
    sendOk(res, ctx.kbExportExtended());
  });

  json(
    'POST',
    '/api/kb/import-tsv',
    write(async (req, res) => {
      const body = asRecord(await readJsonBody(req));
      sendOk(res, ctx.kbImportTsv(body));
    })
  );

  // ---------------------------------------------------------
  // 6. 备份 / 导入 / 回滚
  // ---------------------------------------------------------
  json('GET', '/api/backups', (req, res, url) => {
    const rawFile = queryValue(url, 'file');
    const file = rawFile ? requireFileId(rawFile, 'file') : '';
    sendOk(res, ctx.listBackups({ file, limit: queryInt(url, 'limit', 100, 1, 1000) }));
  });

  json(
    'POST',
    '/api/backups',
    write(async (req, res) => {
      const body = asRecord(await readJsonBody(req));
      const file = requireFileId(String(body.file ?? ''));
      sendOk(res, await ctx.createBackup({ file, note: typeof body.note === 'string' ? body.note : '' }));
    })
  );

  json('POST', '/api/import/inspect', async (req, res) => {
    const body = asRecord(await readJsonBody(req));
    if (typeof body.path !== 'string' || !body.path.trim()) throw badRequest('需要 path 参数');
    sendOk(res, ctx.importInspect({ path: body.path.trim() }));
  });

  json(
    'POST',
    '/api/import/execute',
    write(async (req, res) => {
      const body = asRecord(await readJsonBody(req));
      if (typeof body.path !== 'string' || !body.path.trim()) throw badRequest('需要 path 参数');
      const target = requireFileId(String(body.target ?? ''), 'target');
      sendOk(res, await ctx.importExecute({ path: body.path.trim(), target, expectedSha: body.expectedSha ?? null }));
    })
  );

  json(
    'POST',
    '/api/restore',
    write(async (req, res) => {
      const body = asRecord(await readJsonBody(req));
      const rawFile = body.file;
      if (rawFile !== 'rulesmo' && rawFile !== 'artmo' && rawFile !== 'both') {
        throw badRequest("file 必须是 rulesmo / artmo / 'both'");
      }
      sendOk(res, await ctx.restore({ file: rawFile }));
    })
  );

  // ---------------------------------------------------------
  // 7. 变更日志
  // ---------------------------------------------------------
  json('GET', '/api/log', (req, res, url) => {
    const rawFile = queryValue(url, 'file');
    const file = rawFile ? requireFileId(rawFile, 'file') : '';
    const limit = queryInt(url, 'limit', 200, 1, 1000);
    const offset = queryInt(url, 'offset', 0, 0);
    const items = ctx.repos.changeLog.list({ file, limit, offset });
    sendOk(res, { total: ctx.repos.changeLog.total(file), items });
  });

  json('GET', '/api/log/export.tsv', (req, res) => {
    const rows = ctx.repos.changeLog.allAsc();
    const lines = [CHANGELOG_HEADER];
    for (const row of rows) {
      lines.push(
        [
          cleanCell(row.ts),
          cleanCell(row.file ? `${row.file}.ini` : ''),
          cleanCell(row.section),
          cleanCell(row.field),
          cleanCell(row.oldValue),
          cleanCell(row.newValue),
          cleanCell(row.line),
        ].join('\t')
      );
    }
    sendText(res, lines.join('\r\n') + '\r\n', 'text/tab-separated-values; charset=utf-8');
  });

  // ---------------------------------------------------------
  // 10. 图标工坊（Cameo / PCX / CSF，v2.2）
  // ---------------------------------------------------------
  json('GET', '/api/icons', (req, res) => {
    sendOk(res, ctx.iconCatalog());
  });

  json('GET', '/api/icons/image', (req, res, url) => {
    const name = queryValue(url, 'name');
    if (!name) throw badRequest('name 不能为空');
    const scale = queryInt(url, 'scale', 1, 1, 8);
    const png = ctx.iconImagePng(name, scale);
    sendBinary(res, 200, png, 'image/png');
  });

  json('GET', '/api/icons/csf', (req, res, url) => {
    sendOk(
      res,
      ctx.iconCsfSearch(queryValue(url, 'q'), queryInt(url, 'limit', 200, 1, 1000), queryInt(url, 'offset', 0, 0))
    );
  });

  json('GET', '/api/icons/target', (req, res, url) => {
    sendOk(res, ctx.iconTarget(queryValue(url, 'section')));
  });

  json('POST', '/api/icons/preview', async (req, res) => {
    const body = asRecord(await readJsonBody(req));
    sendOk(res, ctx.iconPreview(body));
  });

  json(
    'POST',
    '/api/icons/save',
    write(async (req, res) => {
      const body = asRecord(await readJsonBody(req));
      sendOk(res, ctx.iconSave(body));
    })
  );

  // ---------------------------------------------------------
  // 11. 字体 / 角标素材（本地导入，v2.3）
  // ---------------------------------------------------------
  json('GET', '/api/cameo-assets', (req, res) => {
    sendOk(res, ctx.cameoAssets.status());
  });

  json('POST', '/api/cameo-assets/import', async (req, res) => {
    const body = asRecord(await readJsonBody(req, 16 * 1024 * 1024));
    const { kind, fileName, dataBase64 } = body;
    if (typeof kind !== 'string' || kind.trim() === '') throw badRequest('kind 不能为空');
    if (typeof fileName !== 'string') throw badRequest('fileName 不能为空');
    if (typeof dataBase64 !== 'string') throw badRequest('dataBase64 不能为空');
    sendOk(res, ctx.cameoAssets.import(kind, fileName, dataBase64));
  });

  json('GET', '/api/cameo-assets/:kind', (req, res, url, params) => {
    const asset = ctx.cameoAssets.read(params.kind);
    sendBinary(res, 200, asset.bytes, asset.contentType, 'no-store');
  });

  return routes;
}

/** 404 JSON（/api/* 未匹配） */
function sendApiNotFound(res: ServerResponse, pathname: string): void {
  sendFail(res, notFound(`接口不存在：${pathname}`));
}

/** 创建请求处理器（API 优先，静态资源兜底） */
export function createRequestHandler(deps: RouterDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const routes = createRoutes(deps);
  const { staticHandler } = deps;

  return async (req, res) => {
    // 统一加上基础安全头（本地服务，仍避免嗅探）
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');

    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      sendFail(res, badRequest('请求 URL 非法'));
      return;
    }
    let pathname = url.pathname;
    if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.replace(/\/+$/, '');

    if (pathname === '/api' || pathname.startsWith('/api/')) {
      const method = req.method ?? 'GET';
      for (const route of routes) {
        if (route.method !== method) continue;
        const params = matchPath(route.pattern, pathname);
        if (params == null) continue;
        await runHandler(req, res, url, params, route.handler);
        return;
      }
      sendApiNotFound(res, pathname);
      return;
    }

    if (staticHandler.handle(req, res, url)) return;
    // 静态资源未命中：给前端友好的 404 页面
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendText(
        res,
        '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>404</title>' +
          '<body style="font-family:sans-serif;padding:2rem;background:#1b1f27;color:#e6e6e6">' +
          `<h1>404 未找到</h1><p>${pathname.replace(/[<>&]/g, '')}</p></body></html>`,
        'text/html; charset=utf-8',
        404
      );
      return;
    }
    sendFail(res, notFound(`资源不存在：${pathname}`));
  };
}

/** 供测试/调试：导出路由清单（method + pattern） */
export function routeList(): { method: string; pattern: string }[] {
  // createRoutes 只闭包 ctx/writeQueue，构建清单时用空实现占位即可
  const stub = createRoutes({
    ctx: {} as AppContext,
    writeQueue: new WriteQueue(),
    staticHandler: { handle: () => false },
  } as RouterDeps);
  return stub.map((r) => ({ method: r.method, pattern: r.pattern }));
}
