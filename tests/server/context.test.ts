/**
 * AppContext 组装层测试：游戏根/备份目录隔离、v1 迁移保护、KB 路径优先级、CLI 参数解析。
 *
 * 安全：显式 --root 指向 fixture 副本；备份目录必须在 fixture 内，绝不写真实游戏备份目录。
 *
 * 运行：node --disable-warning=ExperimentalWarning --test tests/server/context.test.ts
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { AppContext, defaultBackupDir, isPathUnder } from '../../src/app/context.ts';
import { createFixture, type Fixture } from './helpers.ts';
import { parseArgs } from '../../src/server/main.ts';

const tempDirs: string[] = [];
const fixtures: Fixture[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeLegacyDir(configText: string): string {
  const dir = makeTempDir('mo-legacy-ctx-');
  writeFileSync(path.join(dir, 'config.ini'), configText, 'utf8');
  return dir;
}

after(() => {
  for (const fixture of fixtures) fixture.cleanup();
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

const PROJECT_ROOT = path.resolve(import.meta.dirname ?? process.cwd(), '..', '..');

function makeFixture(): Fixture {
  const fixture = createFixture();
  fixtures.push(fixture);
  return fixture;
}

describe('isPathUnder', () => {
  it('判断路径是否在目录内（大小写不敏感）', () => {
    assert.equal(isPathUnder('D:\\Game\\iniviewer\\工具备份', 'D:\\Game'), true);
    assert.equal(isPathUnder('d:\\game\\iniviewer\\工具备份', 'D:\\GAME'), true);
    assert.equal(isPathUnder('D:\\Mental Omega\\iniviewer\\工具备份', 'D:\\Game'), false);
    assert.equal(isPathUnder('D:\\Game', 'D:\\Game'), true);
  });
});

describe('CLI 参数', () => {
  it('解析 --root / --port / --data-dir / --backup-dir / --no-open', () => {
    const { options, warnings } = parseArgs(
      [
        '--root',
        'D:\\Game',
        '--port',
        '17801',
        '--data-dir',
        'D:\\data',
        '--backup-dir',
        'D:\\bk',
        '--no-open',
        '--no-build',
      ],
      PROJECT_ROOT
    );
    assert.equal(options.root, 'D:\\Game');
    assert.equal(options.port, 17801);
    assert.equal(options.dataDir, 'D:\\data');
    assert.equal(options.backupDir, 'D:\\bk');
    assert.equal(options.noOpen, true);
    assert.equal(options.noBuild, true);
    assert.deepEqual(warnings, []);
  });

  it('非法端口记录警告', () => {
    const { options, warnings } = parseArgs(['--port', 'abc'], PROJECT_ROOT);
    assert.equal(options.port, null);
    assert.ok(warnings.some((w) => w.includes('--port')));
  });
});

describe('游戏根与备份目录隔离', () => {
  it('显式 --root：旧 v1 配置的游戏根/备份目录不得覆盖本次设定', async () => {
    const fixture = makeFixture();
    const legacyDir = makeLegacyDir(
      [
        'GameRoot=D:\\Mental Omega',
        'BackupDir=D:\\Mental Omega\\iniviewer\\工具备份',
        'BackupKeep=42',
        '',
      ].join('\r\n')
    );
    const ctx = await AppContext.create({
      projectRoot: PROJECT_ROOT,
      dataDir: fixture.dataDir,
      root: fixture.rootDir,
      legacyDir,
      autoDetect: false,
    });
    try {
      assert.equal(ctx.gameRoot, fixture.rootDir);
      assert.equal(ctx.backupDir, fixture.backupDir);
      assert.equal(defaultBackupDir(fixture.rootDir), fixture.backupDir);
      assert.ok(isPathUnder(ctx.backupDir, fixture.rootDir), '备份目录必须在 --root 指定的游戏根目录内');
      // BackupKeep 仍照常迁移
      assert.equal(ctx.getSettings().retainCount, 42);
      // 不写真实游戏目录：settings 中的 gameRoot/backupDir 已被本次显式值覆盖
      const settings = ctx.repos.settings.get();
      assert.equal(settings.gameRoot, fixture.rootDir);
      assert.equal(settings.backupDir, fixture.backupDir);
      assert.equal(ctx.db.legacy.imports.length, 1);
    } finally {
      ctx.close();
    }
  });

  it('--backup-dir 显式指定：优先于设置与默认值', async () => {
    const fixture = makeFixture();
    const customDir = makeTempDir('mo-custom-backup-');
    const ctx = await AppContext.create({
      projectRoot: PROJECT_ROOT,
      dataDir: fixture.dataDir,
      root: fixture.rootDir,
      backupDir: customDir,
      legacyDir: null,
      autoDetect: false,
    });
    try {
      assert.equal(ctx.backupDir, path.resolve(customDir));
      assert.equal(ctx.getSettings().backupDir, path.resolve(customDir));
      assert.equal(ctx.listBackups({ file: '', limit: 10 }).dir, path.resolve(customDir));
    } finally {
      ctx.close();
    }
  });

  it('无游戏根且关闭自动探测：降级启动并给出可读警告', async () => {
    const fixture = makeFixture();
    const ctx = await AppContext.create({
      projectRoot: PROJECT_ROOT,
      dataDir: fixture.dataDir,
      root: null,
      legacyDir: null,
      autoDetect: false,
    });
    try {
      assert.equal(ctx.gameRoot, '');
      assert.equal(ctx.backupDir, '');
      assert.ok(ctx.warnings.some((w) => w.includes('未找到游戏根目录')));
      // 依赖 INI 的接口应给出 notReady 错误而不是崩溃
      assert.throws(() => ctx.search({ q: 'x', types: [], limit: 10, offset: 0, starredOnly: false }), /尚未就绪/);
    } finally {
      ctx.close();
    }
  });
});

describe('知识库路径优先级', () => {
  it('data-dir 下的 kb.json 优先（测试/隔离）', async () => {
    const fixture = makeFixture();
    const ctx = await AppContext.create({
      projectRoot: PROJECT_ROOT,
      dataDir: fixture.dataDir,
      root: fixture.rootDir,
      legacyDir: null,
      autoDetect: false,
    });
    try {
      assert.equal(ctx.kbJsonPath, path.join(fixture.dataDir, 'kb', 'kb.json'));
      assert.equal(ctx.kbMeta?.fields, 2);
      assert.equal(ctx.meta().kb.paths.kbJson, path.join(fixture.dataDir, 'kb', 'kb.json'));
    } finally {
      ctx.close();
    }
  });

  it('data-dir 没有 kb.json 时回退程序根 data/kb/kb.json', async () => {
    const fixture = makeFixture();
    const dataDir = makeTempDir('mo-data-nokb-');
    const ctx = await AppContext.create({
      projectRoot: PROJECT_ROOT,
      dataDir,
      root: fixture.rootDir,
      legacyDir: null,
      autoDetect: false,
    });
    try {
      assert.equal(ctx.kbJsonPath, path.join(PROJECT_ROOT, 'data', 'kb', 'kb.json'));
    } finally {
      ctx.close();
    }
  });
});

describe('数据库与迁移', () => {
  it('data-dir 下创建 userdata.db 并保留数据（重开可读）', async () => {
    const fixture = makeFixture();
    const first = await AppContext.create({
      projectRoot: PROJECT_ROOT,
      dataDir: fixture.dataDir,
      root: fixture.rootDir,
      legacyDir: null,
      autoDetect: false,
    });
    first.repos.stars.set('artmo', 'AMC', true);
    first.close();
    const second = await AppContext.create({
      projectRoot: PROJECT_ROOT,
      dataDir: fixture.dataDir,
      root: fixture.rootDir,
      legacyDir: null,
      autoDetect: false,
    });
    try {
      assert.deepEqual(second.repos.stars.list('artmo'), ['AMC']);
      assert.ok(second.dbPath.endsWith('userdata.db'));
    } finally {
      second.close();
    }
  });
});
