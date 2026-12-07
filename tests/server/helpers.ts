/**
 * tests/server 共用工具：临时 fixture 游戏根副本、临时数据目录、临时前端 dist、HTTP 客户端。
 *
 * 安全红线：所有测试只操作 os.tmpdir() 下的副本，绝不触碰 <游戏根目录>\rulesmo.ini / artmo.ini。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, type RunningServer } from '../../src/server/main.ts';

export interface Fixture {
  /** 临时根目录（自身会被清理） */
  baseDir: string;
  /** 模拟游戏根目录（含 rulesmo.ini / artmo.ini / iniviewer\...） */
  rootDir: string;
  /** 模拟程序数据目录（userdata.db、kb/） */
  dataDir: string;
  /** 模拟 v1 用户数据目录（%APPDATA%\INI快速编辑器） */
  legacyDir: string;
  /** 模拟 web/dist */
  distDir: string;
  backupDir: string;
  officialBackupDir: string;
  cleanup(): void;
}

const RULESMO_CRLF = [
  '; 测试用迷你 rulesmo.ini（UTF-8 / CRLF）',
  '; [INI快速编辑器] 创建于：2026-01-01 00:00:00',
  '',
  '[InfantryTypes]',
  '0=TESTINF',
  '1=E1',
  '',
  '[VehicleTypes]',
  '0=PANTHER',
  '1=TANK',
  '2=PANTHER_NEW',
  '',
  '[BuildingTypes]',
  '0=TESTBLD',
  '',
  '[WeaponTypes]',
  '0=TestGun',
  '',
  '[Warheads]',
  '0=TestWH',
  '',
  '[Projectiles]',
  '0=TestProj',
  '',
  '[PANTHER]',
  '; 主武器行注释',
  'Name=PANTHER',
  'Image=PANTHER',
  'UIName=NAME:PANTHER',
  'Speed=5',
  'Cost=1000',
  'Weapon=TestGun',
  'Owner=Americans,Europeans',
  'Prerequisite=TESTBLD',
  '',
  '[TESTBLD]',
  'Name=Test Building',
  'Cost=500',
  'Power=10',
  '',
  '[E1]',
  'Name=Test GI',
  'Speed=4',
  '',
  '[PANTHER_NEW]',
  '; [INI快速编辑器] 创建于：2026-01-02 12:00:00',
  '; [INI快速编辑器] 克隆自：PANTHER',
  '; [INI快速编辑器] 中文名：测试新单位',
  '; [INI快速编辑器] 英文名：Test New Unit',
  'Image=PANTHER',
  'Speed=6',
  'Cost=1200',
  '',
  '[TestGun]',
  'Damage=50',
  'Range=6',
  '',
  '[TestWH]',
  'Verses=100%,100%,100%',
  '',
  '[TestProj]',
  'Speed=40',
  '',
].join('\r\n');

const ARTMO_CRLF = [
  '; 测试用迷你 artmo.ini（UTF-8 / CRLF）',
  '',
  '[General]',
  '',
  '[AMC]',
  'Rate=10',
  'Image=AMC',
  '',
  '[AMC_A]',
  'Rate=20',
  '',
].join('\r\n');

/** 创建一套完整 fixture（游戏根副本 + 数据目录 + v1 数据目录 + 前端 dist） */
export function createFixture(): Fixture {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), 'mo-inieditor-test-'));
  const rootDir = path.join(baseDir, 'game-root');
  const dataDir = path.join(baseDir, 'data');
  const legacyDir = path.join(baseDir, 'appdata', 'INI快速编辑器');
  const distDir = path.join(baseDir, 'web-dist');
  const backupDir = path.join(rootDir, 'iniviewer', '工具备份');
  const officialBackupDir = path.join(rootDir, 'iniviewer', '原版ini文件备份');
  for (const dir of [rootDir, dataDir, legacyDir, distDir, backupDir, officialBackupDir]) {
    mkdirSync(dir, { recursive: true });
  }
  // 数据目录内的 kb.json 优先于程序根 data/kb/kb.json（测试 KB 路径优先级，避免受真实知识库影响）
  mkdirSync(path.join(dataDir, 'kb'), { recursive: true });
  const kbField = (key: string, desc: string, example: string, defaultValue: string) => ({
    scope: 'unit',
    key,
    desc,
    example,
    chapter: '单位基础',
    defaultValue,
    valueType: { kind: 'int' },
    confidence: { level: 'documented', score: 0.9 },
    source: { kind: 'tutorial', chapter: '单位基础' },
    applicability: {},
    required: '',
    requiredNote: '',
    dependencies: [],
    review: { state: 'unreviewed' },
    stats: { occurrences: 1, sampleValues: [example] },
  });
  writeFileSync(
    path.join(dataDir, 'kb', 'kb.json'),
    JSON.stringify({
      meta: {
        schemaVersion: 2,
        generatedAt: '2026-01-01T00:00:00.000Z',
        generator: 'tests/fixture',
        fields: 2,
        sections: 3,
        byScope: { unit: 2 },
        byValueType: { int: 2 },
        byConfidence: { documented: 2 },
        tutorialDoc: '',
        officialBackupDir: '',
      },
      sections: [
        { file: 'rulesmo', type: 'vehicle', name: 'PANTHER', cn: '圣骑士猎杀坦克', en: 'Paladin Tank Hunter', label: 'NAME:PANTHER', line: 25 },
        { file: 'rulesmo', type: 'building', name: 'TESTBLD', cn: '', en: '', label: '', line: 34 },
        { file: 'artmo', type: 'animation', name: 'AMC', cn: '', en: '', label: '', line: 3 },
      ],
      fields: [kbField('Speed', '移动速度', '5', ''), kbField('Cost', '建造造价', '1000', '1000')],
      dependencyRules: [],
    }),
    'utf8'
  );
  writeFileSync(path.join(rootDir, 'rulesmo.ini'), RULESMO_CRLF, 'utf8');
  writeFileSync(path.join(rootDir, 'artmo.ini'), ARTMO_CRLF, 'utf8');
  // 原版备份（回滚用）
  writeFileSync(path.join(officialBackupDir, 'rulesmo.ini'), '; 官方原版 rulesmo\n[VehicleTypes]\n0=PANTHER\n', 'utf8');
  writeFileSync(path.join(officialBackupDir, 'artmo.ini'), '; 官方原版 artmo\n[AMC]\nRate=10\n', 'utf8');
  // 前端 dist 占位
  writeFileSync(
    path.join(distDir, 'index.html'),
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>INI 快速编辑器</title><body><div id="app"></div></body></html>',
    'utf8'
  );
  mkdirSync(path.join(distDir, 'js'), { recursive: true });
  mkdirSync(path.join(distDir, 'assets'), { recursive: true });
  writeFileSync(path.join(distDir, 'js', 'app.js'), 'console.log("app");\n', 'utf8');
  writeFileSync(path.join(distDir, 'assets', 'app.css'), 'body{color:#eee;background:#111}\n', 'utf8');
  return {
    baseDir,
    rootDir,
    dataDir,
    legacyDir,
    distDir,
    backupDir,
    officialBackupDir,
    cleanup() {
      try {
        rmSync(baseDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

export interface TestServer {
  running: RunningServer;
  base: string;
  close(): Promise<void>;
}

/** 启动测试服务（临时端口 17801+，fixture root，隔离数据目录，跳过自动构建） */
export async function startTestServer(
  fixture: Fixture,
  options: { port?: number; projectRoot?: string } = {}
): Promise<TestServer> {
  const projectRoot = options.projectRoot ?? path.resolve(import.meta.dirname ?? process.cwd(), '..', '..');
  const running = await startServer({
    projectRoot,
    root: fixture.rootDir,
    dataDir: fixture.dataDir,
    backupDir: fixture.backupDir,
    legacyDir: fixture.legacyDir,
    noBuild: true,
    webDistDir: fixture.distDir,
    quiet: true,
    port: options.port ?? 17801,
  });
  return {
    running,
    base: running.url,
    async close() {
      await running.close();
    },
  };
}

export interface HttpResult<T = unknown> {
  status: number;
  body: T;
  headers: Headers;
}

async function request<T>(method: string, url: string, body?: unknown): Promise<HttpResult<T>> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const text = await res.text();
  let parsed: unknown = text;
  if ((res.headers.get('content-type') ?? '').includes('application/json')) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { status: res.status, body: parsed as T, headers: res.headers };
}

export function httpGet<T = unknown>(base: string, pathname: string): Promise<HttpResult<T>> {
  return request<T>('GET', base + pathname.replace(/^\//, ''));
}

export function httpPut<T = unknown>(base: string, pathname: string, body: unknown): Promise<HttpResult<T>> {
  return request<T>('PUT', base + pathname.replace(/^\//, ''), body);
}

export function httpPost<T = unknown>(base: string, pathname: string, body?: unknown): Promise<HttpResult<T>> {
  return request<T>('POST', base + pathname.replace(/^\//, ''), body ?? {});
}

/** 断言 ok:true 并返回 data */
export function expectOk<T = unknown>(result: HttpResult<{ ok: true; data: T } | { ok: false; error: unknown }>): T {
  if (!result.body || result.body.ok !== true) {
    throw new Error(`期望 ok:true，实际 HTTP ${result.status}：${JSON.stringify(result.body)}`);
  }
  return (result.body as { ok: true; data: T }).data;
}
