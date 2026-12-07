/**
 * tests/backend 共享测试工具（backend-ini 作用域）
 *
 * 所有测试只使用「临时目录 + tests/fixtures 副本」，
 * 绝不触碰 <游戏根目录>\rulesmo.ini / artmo.ini 或真实工具备份目录。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FileStore } from '../../src/services/FileStore.ts';
import { BackupService } from '../../src/services/BackupService.ts';
import { ChangeLog } from '../../src/services/ChangeLog.ts';
import { SectionIndex, type SectionNameEntry } from '../../src/services/SectionIndex.ts';

/** 项目根目录（本文件位于 <项目根>/tests/backend） */
export const PROJECT_ROOT = path.resolve(import.meta.dirname, '..', '..');
/** fixture 目录 */
export const FIXTURES_DIR = path.join(PROJECT_ROOT, 'tests', 'fixtures');

/** 读取 fixture 原始字节 */
export function readFixture(name: string): Buffer {
  return fs.readFileSync(path.join(FIXTURES_DIR, name));
}

/** 测试工作区：临时目录 + 两个 ini 副本 + 备份/原版备份目录 */
export interface Workspace {
  dir: string;
  rulesPath: string;
  artPath: string;
  backupDir: string;
  officialDir: string;
  changelogPath: string;
  /** 目录下文件名（含子目录时只看直属文件） */
  listDir(dir?: string): string[];
  writeFile(name: string, data: string | Buffer): string;
  readFile(name: string): Buffer;
  readText(name: string): string;
  cleanup(): void;
}

/** 创建测试工作区：复制 fixtures 到临时目录（rulesmo.ini / artmo.ini） */
export function makeWorkspace(): Workspace {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ini-v2-test-'));
  const rulesPath = path.join(dir, 'rulesmo.ini');
  const artPath = path.join(dir, 'artmo.ini');
  fs.writeFileSync(rulesPath, readFixture('rulesmo.ini'));
  fs.writeFileSync(artPath, readFixture('artmo.ini'));
  const backupDir = path.join(dir, '工具备份');
  const officialDir = path.join(dir, '原版ini文件备份');
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(officialDir, { recursive: true });
  fs.writeFileSync(path.join(officialDir, 'rulesmo.ini'), readFixture('rulesmo.ini'));
  fs.writeFileSync(path.join(officialDir, 'artmo.ini'), readFixture('artmo.ini'));
  const changelogPath = path.join(backupDir, '变更日志.tsv');
  return {
    dir,
    rulesPath,
    artPath,
    backupDir,
    officialDir,
    changelogPath,
    listDir(target?: string): string[] {
      try {
        return fs.readdirSync(target ?? backupDir);
      } catch {
        return [];
      }
    },
    writeFile(name: string, data: string | Buffer): string {
      const target = path.join(dir, name);
      fs.writeFileSync(target, data);
      return target;
    },
    readFile(name: string): Buffer {
      return fs.readFileSync(path.join(dir, name));
    },
    readText(name: string): string {
      return fs.readFileSync(path.join(dir, name), 'utf8');
    },
    cleanup(): void {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // 忽略清理失败
      }
    },
  };
}

/** 递增时钟：避免同毫秒备份名冲突、便于断言时间顺序 */
export function makeClock(startIso = '2026-01-02T03:04:05.678Z'): () => Date {
  let current = new Date(startIso).getTime();
  return () => {
    const d = new Date(current);
    current += 1000;
    return d;
  };
}

/** 测试用名称映射（中文名/英文名/标签） */
export const TEST_NAME_MAP: SectionNameEntry[] = [
  { file: 'rulesmo', name: 'HTNK', cn: '灰熊坦克', en: 'Grizzly Tank', label: 'NAME:HTNK' },
  { file: 'rulesmo', name: 'APOC', cn: '天启坦克', en: 'Apocalypse Tank', label: 'NAME:APOC' },
  { file: 'rulesmo', name: 'E1', cn: '动员兵', en: 'Conscript', label: 'NAME:E1' },
  { file: 'rulesmo', name: 'GAPOWR', cn: '电厂', en: 'Tesla Reactor', label: 'NAME:GAPOWR' },
  { file: 'rulesmo', name: 'Cannon120', cn: '120mm 炮', en: '120mm Cannon', label: '' },
  { file: 'rulesmo', name: 'General', cn: '全局参数', en: 'General', label: '' },
  { file: 'artmo', name: 'HTNK', cn: '', en: 'HTNK Art', label: '' },
];

/** 创建全套服务（FileStore 已 load） */
export interface ServiceStack {
  store: FileStore;
  backup: BackupService;
  changeLog: ChangeLog;
  sectionIndex: SectionIndex;
  clock: () => Date;
}

export function makeStack(
  workspace: Workspace,
  options?: {
    retainCount?: number;
    clock?: () => Date;
    nameMap?: SectionNameEntry[] | null;
    onChange?: (file: 'rulesmo' | 'artmo', reason: 'load' | 'save' | 'import' | 'restore') => void;
  },
): ServiceStack {
  const clock = options?.clock ?? makeClock();
  const store = new FileStore({
    rulesPath: workspace.rulesPath,
    artPath: workspace.artPath,
    officialBackupDir: workspace.officialDir,
    onChange: options?.onChange,
  });
  store.load();
  const backup = new BackupService({
    backupDir: workspace.backupDir,
    retainCount: options?.retainCount ?? 50,
    now: clock,
  });
  const changeLog = new ChangeLog({ path: workspace.changelogPath, now: clock });
  const sectionIndex = new SectionIndex({
    nameMap: options?.nameMap === undefined ? TEST_NAME_MAP : options.nameMap,
  });
  sectionIndex.build(store.rules, store.art);
  return { store, backup, changeLog, sectionIndex, clock };
}
