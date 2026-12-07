/**
 * HTTP API 集成测试：node:http 临时端口 + fixture 游戏根副本（绝不触碰真实游戏 ini）。
 *
 * 覆盖：health/meta/settings/ui-state/stars/backups/日志/静态资源/404；
 * 搜索/段详情/我创建的段/引用/预览/保存（备份 + 变更日志.tsv 7 列 + SQLite 镜像）/reload；
 * 以及尚未接线的后端接口（克隆/导入/回滚/知识库）的明确降级错误。
 *
 * 运行：node --disable-warning=ExperimentalWarning --test tests/server/http.test.ts
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  createFixture,
  expectOk,
  httpGet,
  httpPost,
  httpPut,
  startTestServer,
  type Fixture,
  type TestServer,
} from './helpers.ts';

const fixture: Fixture = createFixture();
let server: TestServer;
const base = () => server.base;

before(async () => {
  server = await startTestServer(fixture);
});

after(async () => {
  if (server) await server.close();
  fixture.cleanup();
});

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function readRulesmo(): string {
  return readFileSync(path.join(fixture.rootDir, 'rulesmo.ini'), 'utf8');
}

describe('GET /api/health', () => {
  it('返回 ok/version/node/uptimeMs', async () => {
    const res = await httpGet<{ ok: true; data: { ok: boolean; version: string; node: string; uptimeMs: number } }>(
      base(),
      '/api/health'
    );
    assert.equal(res.status, 200);
    const data = expectOk(res);
    assert.equal(data.ok, true);
    assert.match(data.node, /^v24\./);
    assert.ok(data.uptimeMs >= 0);
    assert.match(data.version, /^\d+\.\d+\.\d+$/);
  });
});

describe('GET /api/meta', () => {
  it('返回游戏根、精确文件统计、KB 路径与数据目录', async () => {
    const res = await httpGet<{ ok: true; data: Record<string, any> }>(base(), '/api/meta');
    const data = expectOk(res);
    assert.equal(data.gameRoot, fixture.rootDir);
    assert.equal(data.backupDir, fixture.backupDir);
    assert.equal(data.officialBackupDir, fixture.officialBackupDir);
    assert.equal(data.dataDir, fixture.dataDir);
    assert.ok(String(data.dbPath).endsWith('userdata.db'));
    assert.equal(data.files.rulesmo.exists, true);
    assert.equal(data.files.rulesmo.sections, 13, 'FileStore 精确段数：rulesmo 13 段');
    assert.equal(data.files.artmo.sections, 3);
    assert.match(data.files.rulesmo.sha256, /^[0-9a-f]{64}$/);
    assert.equal(data.files.rulesmo.sha256, sha256File(path.join(fixture.rootDir, 'rulesmo.ini')));
    assert.ok(data.files.rulesmo.lines > 0);
    // KB 路径：数据目录内的 kb.json 优先
    assert.equal(data.kb.paths.kbJson, path.join(fixture.dataDir, 'kb', 'kb.json'));
    assert.equal(data.kb.generatedAt, '2026-01-01T00:00:00.000Z');
    assert.equal(data.kb.fields, 2);
    assert.equal(data.kb.sections, 3);
    assert.ok(Array.isArray(data.warnings));
    assert.ok(
      !data.warnings.some((w: string) => w.includes('后端 INI 服务未就绪') || w.includes('知识库服务未就绪')),
      `服务已全部接线，不应再有未就绪警告：${JSON.stringify(data.warnings)}`
    );
  });
});

describe('settings', () => {
  it('GET 返回完整设置', async () => {
    const res = await httpGet<{ ok: true; data: Record<string, unknown> }>(base(), '/api/settings');
    const data = expectOk(res);
    assert.equal(data.gameRoot, fixture.rootDir);
    assert.equal(data.backupDir, fixture.backupDir);
    assert.equal(data.retainCount, 50);
    assert.equal(data.port, server.running.port);
    assert.equal(typeof data.autoOpenBrowser, 'boolean');
  });

  it('PUT 更新保留份数并持久化', async () => {
    const res = await httpPut<{ ok: true; data: { retainCount: number } }>(base(), '/api/settings', {
      retainCount: 30,
    });
    assert.equal(res.status, 200);
    assert.equal(expectOk(res).retainCount, 30);
    const again = expectOk(
      await httpGet<{ ok: true; data: { retainCount: number } }>(base(), '/api/settings')
    );
    assert.equal(again.retainCount, 30);
  });

  it('PUT 无效 gameRoot → 400 BAD_REQUEST', async () => {
    const res = await httpPut<{ ok: false; error: { code: string; message: string } }>(base(), '/api/settings', {
      gameRoot: path.join(fixture.baseDir, '不存在的目录'),
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.ok, false);
    if (res.body.ok === false) assert.equal(res.body.error.code, 'BAD_REQUEST');
  });

  it('PUT retainCount 越界 → 400', async () => {
    const res = await httpPut<{ ok: false; error: { code: string } }>(base(), '/api/settings', { retainCount: 0 });
    assert.equal(res.status, 400);
  });
});

describe('ui-state / stars', () => {
  it('ui-state 保存后读回（JSON 对象合并）', async () => {
    const save = await httpPut<{ ok: true; data: { saved: boolean } }>(base(), '/api/ui-state', {
      'Main.Split': 470,
      Main: { Tabs: ['artmo|AMC'] },
    });
    assert.equal(expectOk(save).saved, true);
    const data = expectOk(await httpGet<{ ok: true; data: Record<string, unknown> }>(base(), '/api/ui-state'));
    assert.equal(data['Main.Split'], 470);
    assert.deepEqual(data.Main, { Tabs: ['artmo|AMC'] });
  });

  it('stars 切换与读取', async () => {
    const put = await httpPut<{ ok: true; data: { starred: boolean } }>(base(), '/api/stars', {
      file: 'rulesmo',
      name: 'PANTHER',
      starred: true,
    });
    assert.equal(expectOk(put).starred, true);
    let stars = expectOk(
      await httpGet<{ ok: true; data: { rulesmo: string[]; artmo: string[] } }>(base(), '/api/stars')
    );
    assert.deepEqual(stars.rulesmo, ['PANTHER']);
    const off = await httpPut<{ ok: true; data: { starred: boolean } }>(base(), '/api/stars', {
      file: 'rulesmo',
      name: 'PANTHER',
      starred: false,
    });
    assert.equal(expectOk(off).starred, false);
    stars = expectOk(await httpGet<{ ok: true; data: { rulesmo: string[] } }>(base(), '/api/stars'));
    assert.deepEqual(stars.rulesmo, []);
  });

  it('stars 非法 file → 400', async () => {
    const res = await httpPut<{ ok: false; error: { code: string } }>(base(), '/api/stars', {
      file: 'soundmo',
      name: 'X',
      starred: true,
    });
    assert.equal(res.status, 400);
  });
});

describe('created-links（我创建的段挂载）', () => {
  it('PUT 设置挂载 → GET 读回 → PUT parent:null 解除', async () => {
    let list = expectOk(
      await httpGet<{ ok: true; data: { items: { childName: string; parentName: string }[] } }>(base(), '/api/created/links')
    );
    assert.deepEqual(list.items, []);
    const set = expectOk(
      await httpPut<{ ok: true; data: { link: { childName: string; parentName: string }; removed: boolean } }>(
        base(),
        '/api/created/links',
        { child: { file: 'rulesmo', name: 'PANTHER_NEW' }, parent: { file: 'rulesmo', name: 'PANTHER' } }
      )
    );
    assert.equal(set.link.parentName, 'PANTHER');
    assert.equal(set.removed, false);
    list = expectOk(
      await httpGet<{ ok: true; data: { items: { childName: string; parentName: string }[] } }>(base(), '/api/created/links')
    );
    assert.equal(list.items.length, 1);
    assert.equal(list.items[0].childName, 'PANTHER_NEW');
    const cleared = expectOk(
      await httpPut<{ ok: true; data: { link: null; removed: boolean } }>(base(), '/api/created/links', {
        child: { file: 'rulesmo', name: 'PANTHER_NEW' },
        parent: null,
      })
    );
    assert.equal(cleared.removed, true);
    list = expectOk(
      await httpGet<{ ok: true; data: { items: unknown[] } }>(base(), '/api/created/links')
    );
    assert.deepEqual(list.items, []);
  });

  it('自挂载 → 400', async () => {
    const res = await httpPut<{ ok: false; error: { code: string } }>(base(), '/api/created/links', {
      child: { file: 'rulesmo', name: 'PANTHER_NEW' },
      parent: { file: 'rulesmo', name: 'panther_new' },
    });
    assert.equal(res.status, 400);
  });
});

describe('搜索与段', () => {
  it('GET /api/search 按注册名搜索（大小写不敏感）', async () => {
    const data = expectOk(
      await httpGet<{ ok: true; data: { total: number; items: any[]; limit: number; offset: number } }>(
        base(),
        '/api/search?q=panther&limit=10'
      )
    );
    assert.equal(data.total, 2);
    assert.equal(data.items[0].meta.name, 'PANTHER', '完全匹配应排最前');
    assert.equal(data.items[0].meta.type, 'vehicle');
    assert.equal(data.items[0].matched, 'name');
    assert.ok(data.items.some((i) => i.meta.name === 'PANTHER_NEW'));
    assert.equal(data.limit, 10);
    assert.equal(data.offset, 0);
  });

  it('GET /api/search 按中文名搜索', async () => {
    const data = expectOk(
      await httpGet<{ ok: true; data: { total: number; items: any[] } }>(base(), '/api/search?q=测试新单位')
    );
    assert.equal(data.total, 1);
    assert.equal(data.items[0].meta.name, 'PANTHER_NEW');
    assert.equal(data.items[0].matched, 'cn');
  });

  it('GET /api/search 类型筛选与星标置顶/仅星标', async () => {
    const vehicles = expectOk(
      await httpGet<{ ok: true; data: { total: number; items: any[] } }>(base(), '/api/search?q=p&types=vehicle')
    );
    assert.ok(vehicles.total >= 1);
    assert.ok(vehicles.items.every((i) => i.meta.type === 'vehicle'));
    const weapons = expectOk(
      await httpGet<{ ok: true; data: { total: number; items: any[] } }>(base(), '/api/search?q=panther&types=weapon')
    );
    assert.equal(weapons.total, 0);

    await httpPut(base(), '/api/stars', { file: 'rulesmo', name: 'PANTHER', starred: true });
    const starred = expectOk(
      await httpGet<{ ok: true; data: { total: number; items: any[] } }>(base(), '/api/search?q=p&starredOnly=1')
    );
    assert.equal(starred.total, 1);
    assert.equal(starred.items[0].meta.name, 'PANTHER');
    assert.equal(starred.items[0].meta.starred, true);
    await httpPut(base(), '/api/stars', { file: 'rulesmo', name: 'PANTHER', starred: false });
  });

  it('GET /api/sections/:file/:name 返回段结构、字段行与引用', async () => {
    const data = expectOk(
      await httpGet<{ ok: true; data: Record<string, any> }>(base(), '/api/sections/rulesmo/PANTHER')
    );
    assert.equal(data.meta.name, 'PANTHER');
    assert.equal(data.meta.type, 'vehicle');
    assert.ok(Array.isArray(data.keys));
    const keyNames = data.keys.map((k: any) => k.key);
    for (const expected of ['Name', 'Image', 'Speed', 'Cost', 'Weapon', 'Owner', 'Prerequisite']) {
      assert.ok(keyNames.includes(expected), `段内应有 ${expected}：${keyNames}`);
    }
    assert.equal(data.fields.length, data.keys.length);
    assert.ok(data.raw.includes('[PANTHER]'));
    assert.ok(data.raw.includes('Speed=5'));
    assert.equal(data.startLine, 25);
    assert.ok(data.endLine > data.startLine);
    assert.ok(Array.isArray(data.outgoing));
    const weaponEdge = data.outgoing.find((e: any) => e.field === 'Weapon');
    assert.ok(weaponEdge, 'Weapon= 应有出边');
    assert.equal(weaponEdge.targetName, 'TestGun');
    assert.equal(weaponEdge.resolved, true);
    assert.ok(data.outgoing.some((e: any) => e.field === 'Weapon' && e.targetName === 'TestGun' && e.resolved === true));
    assert.deepEqual(data.duplicateKeys, []);
    // 知识库已接线：说明/缺省值/值类型来自 KB 合并（fixture kb.json 只有 unit/Speed、unit/Cost）
    const speed = data.fields.find((f: any) => f.key === 'Speed');
    assert.equal(speed.desc, '移动速度');
    assert.equal(speed.descFrom, 'tutorial');
    assert.equal(speed.valueType.kind, 'int');
    assert.equal(speed.confidence.level, 'documented');
    const cost = data.fields.find((f: any) => f.key === 'Cost');
    assert.equal(cost.defaultValue, '1000');
    assert.ok(data.unknownKeys.includes('Name'), 'KB 未收录的字段应进入 unknownKeys');
    assert.deepEqual(data.missingRequired, []);
    assert.ok(!data.warnings.some((w: string) => w.includes('知识库服务未就绪')));
  });

  it('GET /api/sections/:file/:name/raw 返回段原文', async () => {
    const data = expectOk(
      await httpGet<{ ok: true; data: { raw: string } }>(base(), '/api/sections/rulesmo/PANTHER/raw')
    );
    assert.ok(data.raw.startsWith('[PANTHER]'));
    assert.ok(data.raw.includes('Speed=5'));
  });

  it('不存在的段 → 404 NOT_FOUND', async () => {
    for (const pathname of ['/api/sections/rulesmo/NOT_EXIST', '/api/sections/rulesmo/NOT_EXIST/raw']) {
      const res = await httpGet<{ ok: false; error: { code: string } }>(base(), pathname);
      assert.equal(res.status, 404);
      if (res.body.ok === false) assert.equal(res.body.error.code, 'NOT_FOUND');
    }
  });

  it('GET /api/created 返回带标记注释的段', async () => {
    const data = expectOk(await httpGet<{ ok: true; data: { items: any[] } }>(base(), '/api/created'));
    assert.equal(data.items.length, 1);
    const created = data.items[0];
    assert.equal(created.name, 'PANTHER_NEW');
    assert.equal(created.cn, '测试新单位');
    assert.equal(created.en, 'Test New Unit');
    assert.ok(created.created);
    assert.equal(created.created.cloneFrom, 'PANTHER');
    assert.equal(created.created.createdAt, '2026-01-02 12:00:00');
  });

  it('GET /api/refs 返回入边（TESTBLD 被 Prerequisite 引用）', async () => {
    const data = expectOk(
      await httpGet<{ ok: true; data: { outgoing: any[]; incoming: any[] } }>(base(), '/api/refs/rulesmo/TESTBLD')
    );
    const prereq = data.incoming.find((e: any) => e.field === 'Prerequisite');
    assert.ok(prereq, `应有 Prerequisite 入边：${JSON.stringify(data.incoming)}`);
    assert.equal(prereq.targetName, 'PANTHER');
    assert.equal(prereq.resolved, true);
  });
});

describe('预览 / 保存', () => {
  it('POST /api/preview 只预览不落盘', async () => {
    const before = readRulesmo();
    const data = expectOk(
      await httpPost<{ ok: true; data: { files: any[]; warnings: string[] } }>(base(), '/api/preview', {
        changes: [{ file: 'rulesmo', section: 'PANTHER', key: 'Speed', value: '9' }],
      })
    );
    assert.equal(data.files.length, 1);
    assert.equal(data.files[0].file, 'rulesmo');
    const section = data.files[0].sections[0];
    assert.equal(section.name, 'PANTHER');
    assert.equal(section.changes[0].action, 'modify');
    assert.equal(section.changes[0].oldValue, '5');
    assert.equal(section.changes[0].newValue, '9');
    assert.equal(readRulesmo(), before, '预览不得写盘');
  });

  it('POST /api/save 修改字段：备份 + 变更日志.tsv 7 列 + SQLite 镜像', async () => {
    const rulesPath = path.join(fixture.rootDir, 'rulesmo.ini');
    const artPath = path.join(fixture.rootDir, 'artmo.ini');
    const expectedSha = {
      rulesmo: sha256File(rulesPath),
      artmo: sha256File(artPath),
    };

    const data = expectOk(
      await httpPost<{ ok: true; data: Record<string, any> }>(base(), '/api/save', {
        changes: [{ file: 'rulesmo', section: 'PANTHER', key: 'Speed', value: '9' }],
        expectedSha,
      })
    );
    assert.equal(data.applied, 1);
    assert.equal(data.changeLogRows, 1);
    assert.equal(data.backups.length, 1, '保存前应自动备份');
    assert.match(data.backups[0].name, /^\d{8}-\d{6}-\d{3}_保存_rulesmo\.ini$/);
    assert.ok(existsSync(data.backups[0].path));
    assert.equal(data.files.length, 2);
    assert.ok(data.warnings.length === 0 || Array.isArray(data.warnings));

    // 1) ini 已写入且保持 CRLF
    const text = readRulesmo();
    assert.ok(text.includes('Speed=9'));
    assert.ok(!text.includes('Speed=5'));
    assert.ok(text.includes('\r\n'));
    // 2) 变更日志.tsv：7 列 / CRLF / v1 文件名写法
    const changelogPath = path.join(fixture.backupDir, '变更日志.tsv');
    assert.ok(existsSync(changelogPath));
    const logText = readFileSync(changelogPath, 'utf8');
    const logLines = logText.split('\r\n').filter((l) => l.length > 0);
    assert.equal(logLines[0], '时间\t文件\t段\t字段\t旧值\t新值\t行号');
    const cells = logLines[1].split('\t');
    assert.equal(cells.length, 7);
    assert.equal(cells[1], 'rulesmo.ini');
    assert.equal(cells[2], 'PANTHER');
    assert.equal(cells[3], 'Speed');
    assert.equal(cells[4], '5');
    assert.equal(cells[5], '9');
    assert.match(cells[6], /^\d+$/);
    // 3) SQLite change_log 镜像
    const repoRows = server.running.ctx.repos.changeLog.list({ file: 'rulesmo', limit: 10 });
    assert.equal(repoRows.length, 1);
    assert.equal(repoRows[0].field, 'Speed');
    assert.equal(repoRows[0].oldValue, '5');
    assert.equal(repoRows[0].newValue, '9');
    // 4) GET /api/log 可见
    const log = expectOk(
      await httpGet<{ ok: true; data: { total: number; items: any[] } }>(base(), '/api/log?file=rulesmo')
    );
    assert.equal(log.total, 1);
    assert.equal(log.items[0].section, 'PANTHER');
  });

  it('保存后 GET /api/meta 的 sha256 已更新且与磁盘一致', async () => {
    const meta = expectOk(await httpGet<{ ok: true; data: Record<string, any> }>(base(), '/api/meta'));
    assert.equal(meta.files.rulesmo.sha256, sha256File(path.join(fixture.rootDir, 'rulesmo.ini')));
  });

  it('expectedSha 过期 → 409 STALE_FILE 且不写盘', async () => {
    const rulesPath = path.join(fixture.rootDir, 'rulesmo.ini');
    const before = sha256File(rulesPath);
    const res = await httpPost<{ ok: false; error: { code: string; details: any } }>(base(), '/api/save', {
      changes: [{ file: 'rulesmo', section: 'PANTHER', key: 'Speed', value: '100' }],
      expectedSha: { rulesmo: 'deadbeef'.repeat(8), artmo: '' },
    });
    assert.equal(res.status, 409);
    assert.equal(res.body.ok, false);
    if (res.body.ok === false) {
      assert.equal(res.body.error.code, 'STALE_FILE');
      assert.equal(res.body.error.details?.currentSha, before);
    }
    assert.equal(sha256File(rulesPath), before, '冲突时不得写盘');
  });

  it('POST /api/save 删除字段（value=null）', async () => {
    const rulesPath = path.join(fixture.rootDir, 'rulesmo.ini');
    const data = expectOk(
      await httpPost<{ ok: true; data: Record<string, any> }>(base(), '/api/save', {
        changes: [{ file: 'rulesmo', section: 'PANTHER', key: 'Cost', value: null }],
        expectedSha: {
          rulesmo: sha256File(rulesPath),
          artmo: sha256File(path.join(fixture.rootDir, 'artmo.ini')),
        },
      })
    );
    assert.equal(data.applied, 1);
    const view = expectOk(
      await httpGet<{ ok: true; data: Record<string, any> }>(base(), '/api/sections/rulesmo/PANTHER')
    );
    assert.ok(!view.keys.map((k: any) => k.key).includes('Cost'), 'Cost 键应被删除');
    const logRows = server.running.ctx.repos.changeLog.list({ file: 'rulesmo', limit: 5 });
    assert.equal(logRows[0].field, 'Cost');
    assert.equal(logRows[0].newValue, '');
  });

  it('POST /api/save 新增字段', async () => {
    const rulesPath = path.join(fixture.rootDir, 'rulesmo.ini');
    const data = expectOk(
      await httpPost<{ ok: true; data: Record<string, any> }>(base(), '/api/save', {
        changes: [{ file: 'rulesmo', section: 'PANTHER', key: 'TestKey', value: 'abc' }],
        expectedSha: {
          rulesmo: sha256File(rulesPath),
          artmo: sha256File(path.join(fixture.rootDir, 'artmo.ini')),
        },
      })
    );
    assert.equal(data.applied, 1);
    const view = expectOk(
      await httpGet<{ ok: true; data: Record<string, any> }>(base(), '/api/sections/rulesmo/PANTHER')
    );
    const entry = view.keys.find((k: any) => k.key === 'TestKey');
    assert.ok(entry, '新增键应出现在段内');
    assert.equal(entry.value, 'abc');
  });

  it('POST /api/save 追加新段（带创建标记）并可被 /api/created 识别', async () => {
    const rulesPath = path.join(fixture.rootDir, 'rulesmo.ini');
    const raw = [
      '[PANTHER_ALT]',
      '; [INI快速编辑器] 创建于：2026-01-03 08:00:00',
      '; [INI快速编辑器] 克隆自：PANTHER',
      '; [INI快速编辑器] 中文名：测试克隆',
      '; [INI快速编辑器] 英文名：Test Clone',
      'Image=PANTHER',
      'Speed=7',
      '',
    ].join('\r\n');
    const data = expectOk(
      await httpPost<{ ok: true; data: Record<string, any> }>(base(), '/api/save', {
        changes: [],
        newSections: [{ file: 'rulesmo', raw }],
        expectedSha: {
          rulesmo: sha256File(rulesPath),
          artmo: sha256File(path.join(fixture.rootDir, 'artmo.ini')),
        },
      })
    );
    assert.equal(data.applied, 1);
    const view = expectOk(
      await httpGet<{ ok: true; data: Record<string, any> }>(base(), '/api/sections/rulesmo/PANTHER_ALT')
    );
    assert.equal(view.meta.created.cloneFrom, 'PANTHER');
    const created = expectOk(await httpGet<{ ok: true; data: { items: any[] } }>(base(), '/api/created'));
    assert.equal(created.items.length, 2);
    assert.ok(created.items.some((i) => i.name === 'PANTHER_ALT'));
  });

  it('保存空变更集返回 warnings 且不写盘', async () => {
    const rulesPath = path.join(fixture.rootDir, 'rulesmo.ini');
    const before = sha256File(rulesPath);
    const data = expectOk(
      await httpPost<{ ok: true; data: Record<string, any> }>(base(), '/api/save', { changes: [], expectedSha: {} })
    );
    assert.equal(data.applied, 0);
    assert.equal(sha256File(rulesPath), before);
    assert.ok(data.warnings.some((w: string) => w.includes('没有需要保存的变更')));
  });
});

describe('外部修改 + reload', () => {
  it('POST /api/reload 重新读盘并更新 sha/sections', async () => {
    const rulesPath = path.join(fixture.rootDir, 'rulesmo.ini');
    const before = expectOk(await httpGet<{ ok: true; data: Record<string, any> }>(base(), '/api/meta')).files.rulesmo
      .sha256;
    // 模拟外部编辑器修改（append 一段）
    writeFileSync(
      rulesPath,
      readFileSync(rulesPath, 'utf8') + '\r\n[EXTERNAL_TEST]\r\nFoo=1\r\n',
      'utf8'
    );
    const data = expectOk(
      await httpPost<{ ok: true; data: { files: Record<string, any>; sha256: Record<string, string> } }>(
        base(),
        '/api/reload'
      )
    );
    assert.notEqual(data.sha256.rulesmo, before);
    assert.equal(data.sha256.rulesmo, sha256File(rulesPath));
    assert.equal(data.files.rulesmo.sections, 15, '13 段 + PANTHER_ALT + EXTERNAL_TEST');
    const view = expectOk(
      await httpGet<{ ok: true; data: Record<string, any> }>(base(), '/api/sections/rulesmo/EXTERNAL_TEST')
    );
    assert.equal(view.keys[0].value, '1');
  });

  it('外部改动后再用旧 sha 保存 → 409 STALE_FILE', async () => {
    const stale = 'f'.repeat(64);
    const res = await httpPost<{ ok: false; error: { code: string } }>(base(), '/api/save', {
      changes: [{ file: 'rulesmo', section: 'PANTHER', key: 'Speed', value: '11' }],
      expectedSha: { rulesmo: stale, artmo: stale },
    });
    assert.equal(res.status, 409);
  });
});

describe('变更日志（SQLite 镜像）', () => {
  it('GET /api/log 倒序分页；export.tsv 为 7 列 CRLF', async () => {
    // 前面保存测试已写入若干规则变更；这里补 artmo 记录以验证 file 过滤
    const repo = server.running.ctx.repos.changeLog;
    repo.appendMany([
      { file: 'artmo', section: 'AMC', field: 'Rate', oldValue: '10', newValue: '12', lineNo: 5, source: 'save' },
      { file: 'artmo', section: 'AMC', field: 'Rate', oldValue: '12', newValue: '14', lineNo: 5, source: 'save' },
    ]);

    const page = expectOk(
      await httpGet<{ ok: true; data: { total: number; items: any[] } }>(base(), '/api/log?file=artmo&limit=1')
    );
    assert.equal(page.total, 2);
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0].newValue, '14', '倒序：最新一条在前');

    const totalAll = expectOk(await httpGet<{ ok: true; data: { total: number } }>(base(), '/api/log?limit=1'));
    assert.ok(totalAll.total >= 5, 'rulesmo 保存记录 + artmo 记录');

    const res = await fetch(base() + 'api/log/export.tsv');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/tab-separated-values/);
    const text = await res.text();
    const lines = text.split('\r\n').filter((l) => l.length > 0);
    assert.equal(lines[0], '时间\t文件\t段\t字段\t旧值\t新值\t行号');
    assert.ok(lines.length >= 5);
    assert.ok(lines.some((l) => l.includes('rulesmo.ini')));
    for (const line of lines.slice(1)) assert.equal(line.split('\t').length, 7, '每行必须 7 列');
    assert.ok(text.endsWith('\r\n'));
  });
});

describe('backups', () => {
  it('列出备份目录（v1 命名解析 + 只列程序备份）', async () => {
    writeFileSync(path.join(fixture.backupDir, '20260101-010203-456_手动备份_rulesmo.ini'), 'backup-1', 'utf8');
    writeFileSync(path.join(fixture.backupDir, '20260102-010203-456_保存前_artmo.ini'), 'backup-2', 'utf8');
    writeFileSync(path.join(fixture.backupDir, '用户自己的备份_rulesmo.ini'), 'user-backup', 'utf8');
    writeFileSync(path.join(fixture.backupDir, '变更日志.tsv'), '', 'utf8');

    const data = expectOk(
      await httpGet<{ ok: true; data: { dir: string; retainCount: number; total: number; items: any[] } }>(
        base(),
        '/api/backups?file=rulesmo&limit=50'
      )
    );
    assert.equal(data.dir, fixture.backupDir);
    assert.equal(data.retainCount, 30);
    assert.ok(data.total >= 2, '保存测试的自动备份 + 手动构造的备份');
    for (const item of data.items) {
      assert.equal(item.file, 'rulesmo');
      assert.ok(item.path.startsWith(fixture.backupDir));
    }
    assert.ok(data.items.some((i) => i.reason === '手动备份'));
  });

  it('POST /api/backups 手动备份：生成 v1 命名文件并记录历史', async () => {
    const res = await httpPost<{ ok: true; data: Record<string, any> }>(base(), '/api/backups', {
      file: 'rulesmo',
      note: '测试手动备份',
    });
    assert.equal(res.status, 200);
    const info = expectOk(res);
    assert.match(info.name, /^\d{8}-\d{6}-\d{3}_测试手动备份_rulesmo\.ini$/);
    assert.ok(existsSync(info.path));
    const history = server.running.ctx.repos.backups.list({ file: 'rulesmo' });
    assert.ok(history.some((h) => h.name === info.name), '应写入 backup_history');
  });

  it('备份保留份数清理（retainCount=30 不误删用户文件）', async () => {
    const files = readdirSync(fixture.backupDir);
    assert.ok(files.includes('用户自己的备份_rulesmo.ini'), '非程序命名的用户文件不得删除');
  });
});

describe('静态资源与 404', () => {
  it('GET / 返回 index.html', async () => {
    const res = await fetch(base());
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await res.text(), /id="app"/);
  });

  it('GET 静态 JS/CSS', async () => {
    const js = await fetch(base() + 'js/app.js');
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type') ?? '', /javascript/);
    const css = await fetch(base() + 'assets/app.css');
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type') ?? '', /text\/css/);
  });

  it('未知 /api/* → 404 JSON 封装', async () => {
    const res = await httpGet<{ ok: false; error: { code: string; message: string } }>(base(), '/api/not-exist');
    assert.equal(res.status, 404);
    if (res.body.ok === false) {
      assert.equal(res.body.error.code, 'NOT_FOUND');
      assert.match(res.body.error.message, /接口不存在/);
    }
  });

  it('非法 JSON → 400 BAD_REQUEST', async () => {
    const res = await fetch(base() + 'api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json',
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { ok: boolean; error: { code: string } };
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'BAD_REQUEST');
  });
});

describe('知识库（字段词典 / 审核 / 导出）', () => {
  it('GET /api/kb/stats 返回内置 + 实时 + 审核统计', async () => {
    const res = await httpGet<{ ok: true; data: Record<string, any> }>(base(), '/api/kb/stats');
    const data = expectOk(res);
    assert.equal(data.fields, 2, 'fixture kb.json 有 2 个字段');
    assert.equal(data.sections, 3);
    assert.ok(data.live, '应包含实时统计');
    assert.ok(data.live.sections >= 16, `实时段数应 >=16，实际 ${data.live.sections}`);
    assert.ok(data.live.byType && typeof data.live.byType === 'object');
    assert.ok(data.review && typeof data.review.pending === 'number');
    assert.ok(Array.isArray(data.topUnknownFields));
  });

  it('GET /api/kb/fields 过滤与分页', async () => {
    const all = expectOk(
      await httpGet<{ ok: true; data: { total: number; items: any[] } }>(base(), '/api/kb/fields?limit=10')
    );
    assert.equal(all.total, 2);
    assert.deepEqual(all.items.map((f) => f.key).sort(), ['Cost', 'Speed']);
    const filtered = expectOk(
      await httpGet<{ ok: true; data: { total: number; items: any[] } }>(
        base(),
        '/api/kb/fields?q=速度&scope=unit&limit=10'
      )
    );
    assert.equal(filtered.total, 1);
    assert.equal(filtered.items[0].key, 'Speed');
  });

  it('GET /api/kb/field 返回字段、历史与出现位置', async () => {
    const data = expectOk(
      await httpGet<{ ok: true; data: Record<string, any> }>(base(), '/api/kb/field?scope=unit&key=Speed')
    );
    assert.equal(data.field.key, 'Speed');
    assert.equal(data.field.desc, '移动速度');
    assert.ok(Array.isArray(data.history));
    assert.ok(Array.isArray(data.appliedIn));
    assert.ok(data.appliedIn.length >= 1, 'Speed 应出现在若干段中');
    assert.ok(data.appliedIn.every((item: any) => item.file === 'rulesmo' && item.line > 0));
  });

  it('POST /api/kb/field 编辑写入 SQLite 覆盖 + 审核审计', async () => {
    const res = await httpPost<{ ok: true; data: Record<string, any> }>(base(), '/api/kb/field', {
      scope: 'unit',
      key: 'Speed',
      patch: { desc: '自定义速度说明', defaultValue: '5' },
      reviewer: 'tester',
      note: '补充说明',
    });
    const data = expectOk(res);
    assert.equal(data.field.desc, '自定义速度说明');
    assert.equal(data.field.defaultValue, '5');
    assert.ok(data.auditId > 0);
    // 持久化到 field_overrides
    const row = server.running.ctx.repos.fieldOverrides.get('unit', 'Speed');
    assert.equal(row?.desc, '自定义速度说明');
    // 审核审计可见
    const detail = expectOk(
      await httpGet<{ ok: true; data: Record<string, any> }>(base(), '/api/kb/field?scope=unit&key=Speed')
    );
    assert.ok(detail.history.length >= 1);
    assert.equal(detail.history[0].reviewer, 'tester');
  });

  it('POST /api/kb/field/decision：edit 与 approve', async () => {
    const edited = expectOk(
      await httpPost<{ ok: true; data: Record<string, any> }>(base(), '/api/kb/field/decision', {
        scope: 'unit',
        key: 'Cost',
        decision: 'edit',
        patch: { desc: '造价（审核修改）' },
        note: '审核编辑',
        reviewer: 'tester',
      })
    );
    assert.equal(edited.field.desc, '造价（审核修改）');
    const approved = expectOk(
      await httpPost<{ ok: true; data: Record<string, any> }>(base(), '/api/kb/field/decision', {
        scope: 'unit',
        key: 'Cost',
        decision: 'approve',
        reviewer: 'tester',
      })
    );
    assert.equal(approved.field.confidence.level, 'verified');
    assert.equal(approved.field.confidence.score, 1);
  });

  it('POST /api/kb/field/revert 删除用户覆盖恢复基线', async () => {
    const reverted = expectOk(
      await httpPost<{ ok: true; data: Record<string, any> }>(base(), '/api/kb/field/revert', {
        scope: 'unit',
        key: 'Speed',
      })
    );
    assert.equal(reverted.field.desc, '移动速度');
    assert.equal(server.running.ctx.repos.fieldOverrides.get('unit', 'Speed'), null);
    const history = server.running.ctx.repos.reviewAudit.listForField('unit', 'Speed');
    assert.ok(history.some((h) => h.action === 'revert'));
  });

  it('GET /api/kb/review/queue 支持 filter/scope/分页', async () => {
    const res = await httpGet<{ ok: true; data: Record<string, any> }>(
      base(),
      '/api/kb/review/queue?filter=pending&limit=10'
    );
    const data = expectOk(res);
    assert.equal(typeof data.total, 'number');
    assert.ok(Array.isArray(data.items));
    const bad = await httpGet<{ ok: false; error: { code: string } }>(base(), '/api/kb/review/queue?filter=nope');
    assert.equal(bad.status, 400);
  });

  it('GET /api/kb/export-kb.tsv 输出 11 列 CRLF；export-extended.json 输出完整 schema', async () => {
    const res = await fetch(base() + 'api/kb/export-kb.tsv');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/tab-separated-values/);
    const text = await res.text();
    const lines = text.split('\r\n').filter((l) => l.length > 0);
    assert.equal(lines[0], 'scope\tkey\tdesc\tref\tchapter\tdefault\tonly_types\texclude_types\trequires_jumpjet\trequired\trequired_note');
    assert.equal(lines.length, 3, '2 个字段 + 表头');
    for (const line of lines) assert.equal(line.split('\t').length, 11);
    assert.ok(text.endsWith('\r\n'));

    const extended = expectOk(
      await httpGet<{ ok: true; data: { meta: any; fields: any[]; dependencyRules: any[] } }>(
        base(),
        '/api/kb/export-extended.json'
      )
    );
    assert.equal(extended.fields.length, 2);
    assert.equal(extended.meta.fields, 2);
    assert.ok(Array.isArray(extended.dependencyRules));
  });

  it('POST /api/kb/import-tsv 应用 11 列 TSV 为覆盖', async () => {
    const tsv = [
      'scope\tkey\tdesc\tref\tchapter\tdefault\tonly_types\texclude_types\trequires_jumpjet\trequired\trequired_note',
      'unit\tSpeed\t导入的说明\t5\t单位基础\t\t\t\t\t\t',
      'unit\tCost\t造价（审核修改）\t1000\t单位基础\t1000\t\t\t\t\t',
      '',
    ].join('\r\n');
    const data = expectOk(
      await httpPost<{ ok: true; data: Record<string, any> }>(base(), '/api/kb/import-tsv', { text: tsv })
    );
    assert.equal(data.applied, 1);
    assert.ok(typeof data.skipped === 'number');
    assert.deepEqual(data.errors, []);
    const field = expectOk(
      await httpGet<{ ok: true; data: Record<string, any> }>(base(), '/api/kb/field?scope=unit&key=Speed')
    );
    assert.equal(field.field.desc, '导入的说明');
    assert.equal(server.running.ctx.repos.fieldOverrides.get('unit', 'Speed')?.desc, '导入的说明');
  });
});

describe('克隆', () => {
  const request = {
    base: { file: 'rulesmo', name: 'PANTHER' },
    newName: 'PANTHER_CLONE',
    cn: '克隆测试',
    en: 'Clone Test',
    options: { keepImage: true, keepUIName: true, deepWeapons: false, eliteWeapons: false },
  };

  it('GET /api/clone/options/:file/:name 返回建议名/注册表/深度清单', async () => {
    const data = expectOk(
      await httpGet<{ ok: true; data: Record<string, any> }>(base(), '/api/clone/options/rulesmo/PANTHER')
    );
    assert.equal(data.base.name, 'PANTHER');
    assert.equal(data.base.type, 'vehicle');
    assert.ok(data.suggested.name && data.suggested.name !== 'PANTHER');
    assert.equal(data.registry.file, 'rulesmo');
    assert.equal(data.registry.name, 'VehicleTypes');
    assert.ok(data.registry.nextId >= 3);
    assert.ok(Array.isArray(data.deep.weapons));
    assert.ok(Array.isArray(data.compareCandidates));
  });

  it('POST /api/clone/preview 不落盘', async () => {
    const rulesPath = path.join(fixture.rootDir, 'rulesmo.ini');
    const before = sha256File(rulesPath);
    const data = expectOk(
      await httpPost<{ ok: true; data: Record<string, any> }>(base(), '/api/clone/preview', request)
    );
    assert.equal(data.newSections.length, 1);
    assert.equal(data.newSections[0].name, 'PANTHER_CLONE');
    assert.ok(data.newSections[0].raw.includes('; [INI快速编辑器] 创建于'));
    assert.equal(data.registration.registry, 'VehicleTypes');
    assert.match(data.registration.text, /PANTHER_CLONE/);
    assert.equal(sha256File(rulesPath), before, '预览不得写盘');
  });

  it('POST /api/clone/execute 创建段 + 注册行 + 备份 + 日志 + 创建标记', async () => {
    const rulesPath = path.join(fixture.rootDir, 'rulesmo.ini');
    const data = expectOk(
      await httpPost<{ ok: true; data: Record<string, any> }>(base(), '/api/clone/execute', request)
    );
    assert.ok(data.created.some((s: any) => s.name === 'PANTHER_CLONE'));
    assert.equal(data.created.find((s: any) => s.name === 'PANTHER_CLONE').created.cloneFrom, 'PANTHER');
    assert.equal(data.registration.registry, 'VehicleTypes');
    assert.ok(data.backups.length >= 1);
    assert.match(data.backups[0].name, /_克隆_rulesmo\.ini$/);
    const text = readRulesmo();
    assert.ok(text.includes('PANTHER_CLONE'));
    assert.match(text, /\[INI快速编辑器\] 创建于/);
    // 注册行插入到 VehicleTypes 末尾且编号递增
    assert.match(text, /\d+=PANTHER_CLONE/);
    // 索引已重建，可搜索到
    const search = expectOk(
      await httpGet<{ ok: true; data: { total: number; items: any[] } }>(base(), '/api/search?q=PANTHER_CLONE')
    );
    assert.ok(search.total >= 1);
    // 变更日志镜像到 SQLite
    const log = expectOk(
      await httpGet<{ ok: true; data: { total: number; items: any[] } }>(base(), '/api/log?file=rulesmo&limit=50')
    );
    assert.ok(log.total > 0);
  });
});

describe('导入 INI / 回滚为原版', () => {
  const importPath = path.join(fixture.baseDir, 'imported-rulesmo.ini');

  it('POST /api/import/inspect 识别文件并给出统计', async () => {
    writeFileSync(
      importPath,
      [
        '; 导入测试用 rulesmo',
        '[VehicleTypes]',
        '0=PANTHER',
        '1=IMPORTED_TANK',
        '',
        '[PANTHER]',
        'Speed=42',
        'Cost=2000',
        '',
        '[IMPORTED_TANK]',
        'Speed=9',
        '',
      ].join('\r\n'),
      'utf8'
    );
    const data = expectOk(
      await httpPost<{ ok: true; data: Record<string, any> }>(base(), '/api/import/inspect', { path: importPath })
    );
    assert.equal(data.exists, true);
    assert.equal(data.detectedFile, 'rulesmo');
    assert.ok(data.bytes > 0);
    assert.ok(data.sections >= 2);
    assert.match(data.sha256, /^[0-9a-f]{64}$/);
    assert.equal(data.sameAsCurrent, false);
  });

  it('POST /api/import/execute 备份当前 → 覆盖 → 日志 → 重载', async () => {
    const rulesPath = path.join(fixture.rootDir, 'rulesmo.ini');
    const data = expectOk(
      await httpPost<{ ok: true; data: Record<string, any> }>(base(), '/api/import/execute', {
        path: importPath,
        target: 'rulesmo',
        expectedSha: {
          rulesmo: sha256File(rulesPath),
          artmo: sha256File(path.join(fixture.rootDir, 'artmo.ini')),
        },
      })
    );
    assert.equal(data.detectedFile, 'rulesmo');
    assert.ok(data.backup);
    assert.match(data.backup.name, /-导入前_rulesmo\.ini$/);
    assert.ok(data.files.some((f: any) => f.file === 'rulesmo'));
    const text = readRulesmo();
    assert.ok(text.includes('IMPORTED_TANK'));
    assert.ok(text.includes('Speed=42'));
    // 索引已重建
    const view = expectOk(
      await httpGet<{ ok: true; data: Record<string, any> }>(base(), '/api/sections/rulesmo/IMPORTED_TANK')
    );
    assert.equal(view.keys.find((k: any) => k.key === 'Speed')?.value, '9');
    // import_history
    const history = server.running.ctx.repos.imports.list();
    assert.ok(history.length >= 1);
    assert.equal(history[0].targetFile, 'rulesmo');
    // 变更日志（导入 INI 记录）
    const log = expectOk(
      await httpGet<{ ok: true; data: { total: number; items: any[] } }>(base(), '/api/log?file=rulesmo&limit=50')
    );
    assert.ok(log.items.some((i: any) => i.field === '导入 INI' && i.section === '(整文件)'));
  });

  it('POST /api/restore 回滚为原版并记录备份/日志', async () => {
    const data = expectOk(
      await httpPost<{ ok: true; data: Record<string, any> }>(base(), '/api/restore', { file: 'rulesmo' })
    );
    assert.ok(data.backups.length >= 1);
    assert.match(data.backups[0].name, /-回滚前_rulesmo\.ini$/);
    const text = readRulesmo();
    assert.ok(text.includes('官方原版 rulesmo'), '应恢复为 fixture 的原版备份内容');
    assert.ok(!text.includes('IMPORTED_TANK'));
    // 索引已重建：原内容只有 VehicleTypes 注册表
    const meta = expectOk(await httpGet<{ ok: true; data: Record<string, any> }>(base(), '/api/meta'));
    assert.equal(meta.files.rulesmo.sections, 1);
    const view = expectOk(
      await httpGet<{ ok: true; data: Record<string, any> }>(base(), '/api/sections/rulesmo/VehicleTypes')
    );
    assert.ok(view.raw.includes('0=PANTHER'));
    // 回滚日志
    const log = expectOk(
      await httpGet<{ ok: true; data: { total: number; items: any[] } }>(base(), '/api/log?file=rulesmo&limit=100')
    );
    assert.ok(log.items.some((i: any) => i.field === '回滚为原版'));
    // 已与原版一致时再次回滚给出 warning 且不重复备份
    const again = expectOk(
      await httpPost<{ ok: true; data: Record<string, any> }>(base(), '/api/restore', { file: 'rulesmo' })
    );
    assert.equal(again.backups.length, 0);
    assert.ok(again.warnings.some((w: string) => w.includes('无需回滚')));
  });

  it('回滚非法目标 → 400', async () => {
    const res = await httpPost<{ ok: false; error: { code: string } }>(base(), '/api/restore', { file: 'both2' });
    assert.equal(res.status, 400);
  });
});

describe('端口探测', () => {
  it('同一端口第二个服务实例自动 +1 启动', async () => {
    const second = createFixture();
    const other = await startTestServer(second, { port: server.running.port });
    try {
      assert.notEqual(other.running.port, server.running.port);
      assert.ok(other.running.port > server.running.port);
      assert.equal(other.running.host, '127.0.0.1');
      assert.equal(other.running.ctx.backupDir, second.backupDir, '显式 --root 时备份目录应在 fixture 内');
    } finally {
      await other.close();
      second.cleanup();
    }
  });
});
