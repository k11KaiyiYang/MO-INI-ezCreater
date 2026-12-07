/**
 * 数据层单元测试：schema/迁移、settings、ui_state、星标、字段覆盖、审核审计、
 * 变更日志镜像、备份/导入历史、v1 数据迁移（config/ui_state/星标/字段说明补丁 11+9 列）。
 *
 * 运行：node --disable-warning=ExperimentalWarning --test tests/server/db.test.ts
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { openDatabase } from '../../src/db/open.ts';
import { SCHEMA_VERSION } from '../../src/db/schema.ts';
import { normalizeFileId } from '../../src/db/util.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('db/schema + settings', () => {
  it('建库、schema 版本与默认设置', () => {
    const handle = openDatabase({ dbPath: ':memory:', migrateLegacy: false });
    try {
      assert.equal(handle.schemaVersion, SCHEMA_VERSION);
      assert.equal(handle.repos.meta.get('schema_version'), String(SCHEMA_VERSION));
      const settings = handle.repos.settings.get();
      assert.deepEqual(settings, {
        gameRoot: '',
        backupDir: '',
        retainCount: 50,
        port: 721,
        autoOpenBrowser: true,
        lastOpenedTabs: '',
      });
      assert.equal(handle.repos.settings.has('port'), false);
    } finally {
      handle.close();
    }
  });

  it('设置写入/读取与数值收敛', () => {
    const handle = openDatabase({ dbPath: ':memory:', migrateLegacy: false });
    try {
      const saved = handle.repos.settings.set({ gameRoot: 'D:\\Mental Omega', retainCount: 99999, port: 18001 });
      assert.equal(saved.gameRoot, 'D:\\Mental Omega');
      assert.equal(saved.retainCount, 999, '保留份数应夹取到 1-999');
      assert.equal(saved.port, 18001);
      // 只更新传入字段，不丢其它字段
      const again = handle.repos.settings.set({ autoOpenBrowser: false });
      assert.equal(again.gameRoot, 'D:\\Mental Omega');
      assert.equal(again.autoOpenBrowser, false);
      assert.equal(again.retainCount, 999);
    } finally {
      handle.close();
    }
  });

  it('ui_state 合并写入与读取', () => {
    const handle = openDatabase({ dbPath: ':memory:', migrateLegacy: false });
    try {
      handle.repos.uiState.merge({ 'Main.Tab': 'AMC', 'Main.Split': 470 });
      handle.repos.uiState.merge({ 'Main.ActiveTabFile': 'artmo', 'Main.Split': 300 });
      assert.deepEqual(handle.repos.uiState.getObject(), {
        'Main.Tab': 'AMC',
        'Main.Split': 300,
        'Main.ActiveTabFile': 'artmo',
      });
      assert.equal(handle.repos.uiState.get('Main.Split'), 300);
    } finally {
      handle.close();
    }
  });

  it('星标：添加/去重（大小写不敏感）/取消/列表', () => {
    const handle = openDatabase({ dbPath: ':memory:', migrateLegacy: false });
    try {
      assert.equal(handle.repos.stars.set('rulesmo', 'PANTHER', true), true);
      assert.equal(handle.repos.stars.set('rulesmo', 'panther', true), true);
      assert.equal(handle.repos.stars.set('artmo', 'AMC', true), true);
      assert.deepEqual(handle.repos.stars.list('rulesmo'), ['panther']);
      assert.deepEqual(handle.repos.stars.all(), { rulesmo: ['panther'], artmo: ['AMC'] });
      assert.equal(handle.repos.stars.isStarred('rulesmo', 'Panther'), true);
      assert.equal(handle.repos.stars.set('rulesmo', 'PANTHER', false), false);
      assert.deepEqual(handle.repos.stars.list('rulesmo'), []);
      assert.equal(handle.repos.stars.count(), 1);
      assert.equal(normalizeFileId('rulesmo.ini'), 'rulesmo');
      assert.equal(normalizeFileId('D:\\x\\artmo.INI'), 'artmo');
      assert.equal(normalizeFileId('soundmo'), null);
    } finally {
      handle.close();
    }
  });

  it('字段覆盖：读-合并-写、显式清空、删除', () => {
    const handle = openDatabase({ dbPath: ':memory:', migrateLegacy: false });
    try {
      const first = handle.repos.fieldOverrides.upsert({
        scope: 'unit',
        key: 'Prerequisite',
        desc: '自定义说明',
        requiresJumpjet: true,
        reviewState: 'edited',
      });
      assert.equal(first.desc, '自定义说明');
      assert.equal(first.requiresJumpjet, true);
      // 只改一个字段，其他覆盖保留
      const second = handle.repos.fieldOverrides.upsert({ scope: 'unit', key: 'Prerequisite', defaultValue: 'GAPOWR' });
      assert.equal(second.desc, '自定义说明');
      assert.equal(second.defaultValue, 'GAPOWR');
      // 显式清空
      const third = handle.repos.fieldOverrides.upsert({ scope: 'unit', key: 'Prerequisite', desc: '' });
      assert.equal(third.desc, '');
      assert.equal(handle.repos.fieldOverrides.count(), 1);
      const got = handle.repos.fieldOverrides.get('unit', 'Prerequisite');
      assert.equal(got?.desc, '');
      assert.equal(handle.repos.fieldOverrides.remove('unit', 'Prerequisite'), true);
      assert.equal(handle.repos.fieldOverrides.get('unit', 'Prerequisite'), null);
    } finally {
      handle.close();
    }
  });

  it('审核审计：写入并倒序读取', () => {
    const handle = openDatabase({ dbPath: ':memory:', migrateLegacy: false });
    try {
      const id1 = handle.repos.reviewAudit.insert({
        scope: 'unit',
        key: 'Owner',
        action: 'edit',
        before: { desc: '' },
        after: { desc: '所属方' },
        note: '补说明',
        reviewer: 'tester',
      });
      const id2 = handle.repos.reviewAudit.insert({
        scope: 'unit',
        key: 'Owner',
        action: 'approve',
        after: { confidence: 'verified' },
        reviewer: 'tester',
      });
      assert.ok(id2 > id1);
      const history = handle.repos.reviewAudit.listForField('unit', 'Owner');
      assert.equal(history.length, 2);
      assert.equal(history[0].action, 'approve');
      assert.equal(history[1].action, 'edit');
      assert.equal(history[1].reviewer, 'tester');
      assert.match(history[1].before, /desc/);
    } finally {
      handle.close();
    }
  });

  it('变更日志镜像：追加、倒序分页、导出正序', () => {
    const handle = openDatabase({ dbPath: ':memory:', migrateLegacy: false });
    try {
      handle.repos.changeLog.appendMany([
        { file: 'rulesmo', section: 'PANTHER', field: 'Speed', oldValue: '5', newValue: '6', lineNo: 100, source: 'save' },
        { file: 'rulesmo', section: 'PANTHER', field: 'Cost', oldValue: '1000', newValue: '900', lineNo: 101, source: 'save' },
        { file: 'artmo', section: 'AMC', field: 'Rate', oldValue: '10', newValue: '12', lineNo: 5, source: 'save' },
      ]);
      assert.equal(handle.repos.changeLog.total(), 3);
      assert.equal(handle.repos.changeLog.total('rulesmo'), 2);
      const page = handle.repos.changeLog.list({ limit: 2, offset: 0 });
      assert.equal(page.length, 2);
      assert.equal(page[0].field, 'Rate', '应倒序（最新在前）');
      const asc = handle.repos.changeLog.allAsc();
      assert.equal(asc[0].field, 'Speed');
      assert.equal(asc[0].line, 100);
      assert.equal(handle.repos.changeLog.list({ file: 'rulesmo' }).length, 2);
    } finally {
      handle.close();
    }
  });

  it('备份/导入历史', () => {
    const handle = openDatabase({ dbPath: ':memory:', migrateLegacy: false });
    try {
      handle.repos.backups.insert({
        file: 'rulesmo',
        path: 'D:\\backup\\20260101-000000-000_保存前_rulesmo.ini',
        bytes: 2301078,
        reason: '保存前',
        sha256: 'abc',
      });
      const backups = handle.repos.backups.list({ file: 'rulesmo' });
      assert.equal(backups.length, 1);
      assert.equal(backups[0].name, '20260101-000000-000_保存前_rulesmo.ini');
      assert.equal(backups[0].file, 'rulesmo');
      assert.equal(handle.repos.backups.total(), 1);

      handle.repos.imports.insert({
        sourcePath: 'D:\\tmp\\rulesmo.ini',
        targetFile: 'rulesmo',
        backupPath: 'D:\\backup\\x.ini',
        shaBefore: 'a',
        shaAfter: 'b',
        note: '导入',
      });
      const imports = handle.repos.imports.list();
      assert.equal(imports.length, 1);
      assert.equal(imports[0].targetFile, 'rulesmo');
    } finally {
      handle.close();
    }
  });
});

describe('db/legacy v1 数据迁移', () => {
  function prepareLegacyDir(): string {
    const dir = makeTempDir('mo-legacy-');
    writeFileSync(
      path.join(dir, 'config.ini'),
      'GameRoot=D:\\Mental Omega\r\nBackupDir=D:\\Mental Omega\\iniviewer\\工具备份\r\nBackupKeep=50\r\n',
      'utf8'
    );
    writeFileSync(
      path.join(dir, 'ui_state.ini'),
      [
        'Main.TypeFilter=',
        'Main.Bounds=122,16,1196,819',
        'Main.Split=470',
        'Main.Tabs=artmo|AMC',
        '',
      ].join('\r\n'),
      'utf8'
    );
    writeFileSync(path.join(dir, '星标.tsv'), 'rulesmo\tPHNT_NEW\r\nrulesmo.ini\tPANTHER\r\nbadline\r\n', 'utf8');
    // 11 列旧补丁（含表头、含 <空> 清空语义）
    const patch11 = [
      'scope\tkey\tdesc\tref\tchapter\tdefault\tonly_types\texclude_types\trequires_jumpjet\trequired\trequired_note',
      'unit\tPrerequisite\t自定义前提说明\tGAPOWR,ANYPLUG\t建造核心代码\t<空>\t\t\t1\t\t',
      'unit\tOwner\t所属方说明\tPsiCorps\t建造核心代码\t\t\t\t\talways\t不写时无法建造',
      '',
    ].join('\r\n');
    writeFileSync(path.join(dir, '字段说明补丁.tsv'), patch11, 'utf8');
    return dir;
  }

  it('迁移 config/ui_state/星标/字段补丁 并写 legacy_import', () => {
    const legacyDir = prepareLegacyDir();
    const handle = openDatabase({ dbPath: ':memory:', legacyDir });
    try {
      // config.ini → settings
      const settings = handle.repos.settings.get();
      assert.equal(settings.gameRoot, 'D:\\Mental Omega');
      assert.equal(settings.backupDir, 'D:\\Mental Omega\\iniviewer\\工具备份');
      assert.equal(settings.retainCount, 50);

      // ui_state.ini → ui_state（数值文本按 JSON 解析为数字；空串保留为空串）
      const ui = handle.repos.uiState.getObject();
      assert.equal(ui['Main.Split'], 470);
      assert.equal(ui['Main.Tabs'], 'artmo|AMC');
      assert.equal(ui['Main.TypeFilter'], '');

      // 星标.tsv → stars
      assert.deepEqual(handle.repos.stars.all(), { rulesmo: ['PHNT_NEW', 'PANTHER'], artmo: [] });

      // 字段补丁 → field_overrides
      const prereq = handle.repos.fieldOverrides.get('unit', 'Prerequisite');
      assert.ok(prereq);
      assert.equal(prereq?.desc, '自定义前提说明');
      assert.equal(prereq?.example, 'GAPOWR,ANYPLUG');
      assert.equal(prereq?.chapter, '建造核心代码');
      assert.equal(prereq?.defaultValue, '', '<空> 应迁移为显式清空');
      assert.equal(prereq?.requiresJumpjet, true);
      assert.equal(prereq?.reviewState, 'edited');
      const owner = handle.repos.fieldOverrides.get('unit', 'Owner');
      assert.equal(owner?.required, 'always');
      assert.equal(owner?.requiredNote, '不写时无法建造');

      // legacy_import 记录 4 个源文件
      const records = handle.repos.legacyImports.list();
      assert.equal(records.length, 4);
      assert.ok(records.every((r) => r.items >= 0));
      assert.equal(handle.legacy.warnings.length, 0);

      // 原文件保留不删
      for (const name of ['config.ini', 'ui_state.ini', '星标.tsv', '字段说明补丁.tsv']) {
        assert.ok(existsSync(path.join(legacyDir, name)), `${name} 应保留`);
      }
    } finally {
      handle.close();
    }
  });

  it('迁移只做一次：重复打开跳过并保留原值', () => {
    const legacyDir = prepareLegacyDir();
    const dataDir = makeTempDir('mo-data-');
    const dbPath = path.join(dataDir, 'userdata.db');

    const first = openDatabase({ dbPath, legacyDir });
    assert.equal(first.legacy.imports.length, 4);
    first.repos.settings.set({ gameRoot: 'E:\\Changed' });
    first.close();

    const second = openDatabase({ dbPath, legacyDir });
    try {
      assert.equal(second.legacy.imports.length, 0);
      assert.equal(second.legacy.skipped.length, 4);
      assert.equal(second.repos.settings.get().gameRoot, 'E:\\Changed', '不重复迁移覆盖用户新设置');
    } finally {
      second.close();
    }
  });

  it('旧 9 列无表头补丁兼容（required 不误覆盖）', () => {
    const dir = makeTempDir('mo-legacy9-');
    const patch9 = [
      ['unit', 'Speed', '旧9列补丁说明', '', '旧9列章节', '', '', '', ''].join('\t'),
      ['unit', 'Cost', '成本说明', '100', '数值', '', '', 'building', '1'].join('\t'),
      '',
    ].join('\r\n');
    writeFileSync(path.join(dir, '字段说明补丁.tsv'), patch9, 'utf8');
    const handle = openDatabase({ dbPath: ':memory:', legacyDir: dir });
    try {
      const speed = handle.repos.fieldOverrides.get('unit', 'Speed');
      assert.equal(speed?.desc, '旧9列补丁说明');
      assert.equal(speed?.chapter, '旧9列章节');
      assert.equal(speed?.required, null, '旧 9 列无 required 列，不得写成空覆盖');
      const cost = handle.repos.fieldOverrides.get('unit', 'Cost');
      assert.equal(cost?.example, '100');
      assert.equal(cost?.excludeTypes, 'building');
      assert.equal(cost?.requiresJumpjet, true);
    } finally {
      handle.close();
    }
  });

  it('数据目录不存在/源文件缺失时静默', () => {
    const handle = openDatabase({ dbPath: ':memory:', legacyDir: path.join(os.tmpdir(), 'mo-not-exists-xyz') });
    try {
      assert.equal(handle.legacy.imports.length, 0);
      assert.equal(handle.legacy.warnings.length, 0);
    } finally {
      handle.close();
    }
  });

  it('磁盘库可持久化并重开', () => {
    const dataDir = makeTempDir('mo-data2-');
    const dbPath = path.join(dataDir, 'userdata.db');
    const first = openDatabase({ dbPath, migrateLegacy: false });
    first.repos.stars.set('artmo', 'AMC', true);
    first.repos.settings.set({ port: 18000 });
    first.close();
    const second = openDatabase({ dbPath, migrateLegacy: false });
    try {
      assert.deepEqual(second.repos.stars.list('artmo'), ['AMC']);
      assert.equal(second.repos.settings.get().port, 18000);
      assert.ok(readFileSync(dbPath).length > 0);
    } finally {
      second.close();
    }
  });
});

describe('created_links（我创建的段手动挂载）', () => {
  it('设置/更新/查询/删除挂载关系', () => {
    const handle = openDatabase({ dbPath: ':memory:', migrateLegacy: false });
    try {
      const repo = handle.repos.createdLinks;
      assert.deepEqual(repo.list(), []);
      const link = repo.set({ file: 'rulesmo', name: 'PANTHER_NEW' }, { file: 'rulesmo', name: 'PANTHER' });
      assert.equal(link.childName, 'PANTHER_NEW');
      assert.equal(link.parentName, 'PANTHER');
      assert.equal(repo.list().length, 1);
      // 同一 child 再挂载 → 更新父段，不新增行
      repo.set({ file: 'rulesmo', name: 'PANTHER_NEW' }, { file: 'rulesmo', name: 'TANK' });
      assert.equal(repo.list().length, 1);
      assert.equal(repo.list()[0].parentName, 'TANK');
      // 大小写不敏感删除
      assert.equal(repo.remove({ file: 'rulesmo', name: 'panther_new' }), true);
      assert.deepEqual(repo.list(), []);
      assert.equal(repo.remove({ file: 'rulesmo', name: 'PANTHER_NEW' }), false);
    } finally {
      handle.close();
    }
  });

  it('自挂载抛错', () => {
    const handle = openDatabase({ dbPath: ':memory:', migrateLegacy: false });
    try {
      assert.throws(() => handle.repos.createdLinks.set({ file: 'rulesmo', name: 'X' }, { file: 'rulesmo', name: 'x' }));
    } finally {
      handle.close();
    }
  });
});
