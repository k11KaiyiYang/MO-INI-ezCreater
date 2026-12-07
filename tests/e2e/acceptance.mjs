/**
 * v2 端到端验收脚本（Lead / QA）
 *
 * 安全：全程只操作 tests/e2e/fixture-root 副本；结束时校验真实游戏 ini 未被修改。
 *
 * 用法：
 *   node tests/e2e/acceptance.mjs              # 完整验收（重建 fixture + 临时 data）
 *   node tests/e2e/acceptance.mjs --keep       # 保留 fixture 与临时数据，便于排查
 *   node tests/e2e/acceptance.mjs --port 17855
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = path.resolve(HERE, '../..');
const FIXTURE = path.join(HERE, 'fixture-root');
const DATA_DIR = path.join(HERE, 'tmp-data');
const REAL_ROOT = path.resolve(PROJECT, '../..');

const argv = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const keep = argv.includes('--keep');

let pass = 0;
let fail = 0;
const failures = [];
const notes = [];

function record(name, ok, detail) {
  if (ok) {
    pass += 1;
    console.log('  ✔ ' + name);
  } else {
    fail += 1;
    failures.push({ name, detail });
    console.log('  ✖ ' + name + (detail ? ' — ' + String(detail).slice(0, 500) : ''));
  }
}
function check(name, ok, detail) {
  record(name, !!ok, detail);
}
function eq(name, actual, expected) {
  record(name, actual === expected, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}
function group(title) {
  console.log('\n▶ ' + title);
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}
function fileSha(p) {
  return sha256(readFileSync(p));
}

async function findFreePort(start) {
  for (let port = start; port < start + 50; port += 1) {
    const ok = await new Promise((resolve) => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
    });
    if (ok) return port;
  }
  throw new Error('找不到空闲端口');
}

let base = '';
async function api(method, apiPath, body, options = {}) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(base + apiPath, init);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}
async function apiOk(method, apiPath, body) {
  const r = await api(method, apiPath, body);
  if (!r.json || r.json.ok !== true) {
    throw new Error(`${method} ${apiPath} 失败：HTTP ${r.status} ${r.text.slice(0, 300)}`);
  }
  return r.json.data;
}
async function apiFail(method, apiPath, body) {
  const r = await api(method, apiPath, body);
  return { status: r.status, error: r.json && r.json.error ? r.json.error : null, text: r.text };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log('== INI 快速编辑器 v2 端到端验收 ==');
  console.log('项目：' + PROJECT);

  // 0. 记录真实 ini 基线
  const realRules = path.join(REAL_ROOT, 'rulesmo.ini');
  const realArt = path.join(REAL_ROOT, 'artmo.ini');
  const realRulesSha = fileSha(realRules);
  const realArtSha = fileSha(realArt);
  const realCsf = path.join(REAL_ROOT, 'ra2md.csf');
  const realIcon = path.join(REAL_ROOT, 'iniviewer', '缩略图资源', 'palaicon.pcx');
  const realCsfSha = existsSync(realCsf) ? fileSha(realCsf) : '';
  const realIconSha = existsSync(realIcon) ? fileSha(realIcon) : '';
  const realBackupDir = path.join(REAL_ROOT, 'iniviewer', '工具备份');
  const realBackupBefore = existsSync(realBackupDir) ? readdirSync(realBackupDir).sort() : [];

  // 1. 重建 fixture
  group('0. 准备 fixture 副本');
  const prep = spawn(process.execPath, [path.join(HERE, 'setup-fixture.mjs'), '--force'], {
    cwd: PROJECT,
    encoding: 'utf8',
  });
  await new Promise((resolve) => prep.on('close', resolve));
  check('fixture 副本已重建', existsSync(path.join(FIXTURE, 'rulesmo.ini')) && existsSync(path.join(FIXTURE, 'artmo.ini')));

  const port = await findFreePort(Number(argValue('--port', '17851')));
  group('1. 启动本地 HTTP 服务');
  const serverLog = [];
  const server = spawn(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      path.join(PROJECT, 'src/server/main.ts'),
      '--root',
      FIXTURE,
      '--data-dir',
      DATA_DIR,
      '--backup-dir',
      path.join(FIXTURE, 'iniviewer', '工具备份'),
      '--no-open',
      '--no-legacy-import',
      '--port',
      String(port),
    ],
    { cwd: PROJECT, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  server.stdout.on('data', (d) => serverLog.push(String(d)));
  server.stderr.on('data', (d) => serverLog.push(String(d)));

  base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await fetch(base + '/api/health');
      if (r.status === 200) {
        up = true;
        break;
      }
    } catch {
      /* 等待 */
    }
    await sleep(500);
  }
  check('服务在 30 秒内就绪', up, serverLog.join('').slice(-1500));
  if (!up) {
    server.kill();
    finish(realRulesSha, realArtSha, realBackupBefore, realCsfSha, realIconSha);
    return;
  }

  const fixtureRules = path.join(FIXTURE, 'rulesmo.ini');
  const fixtureArt = path.join(FIXTURE, 'artmo.ini');
  const backupDir = path.join(FIXTURE, 'iniviewer', '工具备份');
  const officialDir = path.join(FIXTURE, 'iniviewer', '原版ini文件备份');
  const changelog = path.join(backupDir, '变更日志.tsv');
  const readFixture = () => readFileSync(fixtureRules).toString('utf8');

  try {
    // 2. 基础接口 / 隔离
    group('2. 健康检查 / 元信息 / 数据隔离');
    const health = await apiOk('GET', '/api/health');
    check('health 返回版本', health.ok === true && health.version === '1.10.0');
    const meta = await apiOk('GET', '/api/meta');
    eq('游戏根目录指向 fixture 副本', meta.gameRoot, FIXTURE);
    check('备份目录已隔离在 fixture 内', String(meta.backupDir).toLowerCase().startsWith(FIXTURE.toLowerCase()), meta.backupDir);
    eq('rulesmo 文件 sha 与磁盘一致', meta.files.rulesmo.sha256, fileSha(fixtureRules));
    eq('artmo 文件 sha 与磁盘一致', meta.files.artmo.sha256, fileSha(fixtureArt));
    check('KB 已加载（字段数 > 2000）', meta.kb.fields > 2000 && meta.kb.sections > 9000, JSON.stringify(meta.kb));
    const countSections = (file) => (readFileSync(file, 'utf8').match(/^\[[^\]\r\n]+\]/gm) || []).length;
    eq('实时索引 rulesmo 段数 = 文件实际段数', meta.files.rulesmo.sections, countSections(fixtureRules));
    eq('实时索引 artmo 段数 = 文件实际段数', meta.files.artmo.sections, countSections(fixtureArt));

    group('3. 静态页面与前端产物');
    const indexRes = await api('GET', '/');
    check('GET / 返回 HTML', indexRes.status === 200 && /<html/i.test(indexRes.text) && indexRes.text.includes('INI'));
    const jsRes = await api('GET', '/js/main.js');
    check('GET /js/main.js 返回 JS', jsRes.status === 200 && /javascript/i.test(String(jsRes.headers.get('content-type'))) && jsRes.text.includes('import'));
    const cssRes = await api('GET', '/assets/app.css');
    check('GET /assets/app.css 返回 CSS', cssRes.status === 200 && /css/i.test(String(cssRes.headers.get('content-type'))));

    group('4. 搜索 / 段详情 / 引用');
    const s1 = await apiOk('GET', '/api/search?q=PANTHER');
    check('搜索 PANTHER 有结果', s1.total >= 2 && s1.items.some((it) => it.meta.name === 'PANTHER'));
    const s2 = await apiOk('GET', '/api/search?q=' + encodeURIComponent('圣骑士'));
    check('中文名搜索有结果', s2.total >= 1, JSON.stringify(s2).slice(0, 300));
    const s3 = await apiOk('GET', '/api/search?q=PANTHER&types=weapon');
    check('类型筛选只返回 weapon', s3.total >= 1 && s3.items.every((it) => it.meta.type === 'weapon'));
    const sec = await apiOk('GET', '/api/sections/rulesmo/PANTHER');
    eq('段名 PANTHER', sec.meta.name, 'PANTHER');
    eq('段类型 vehicle', sec.meta.type, 'vehicle');
    eq('字段数与键数一致', sec.fields.length, sec.keys.length);
    check('字段含 UIName 且值正确', sec.keys.some((k) => k.key === 'UIName' && k.value === 'NAME:PANTHER'));
    check('原始文本以 [PANTHER] 开头', sec.raw.trimStart().startsWith('[PANTHER]'), sec.raw.slice(0, 40));
    check('outgoing 引用非空', Array.isArray(sec.outgoing) && sec.outgoing.length > 0, String(sec.outgoing && sec.outgoing.length));
    const created = await apiOk('GET', '/api/created');
    check('我创建的段含 v1 标记段', created.items.length > 0 && created.items.some((it) => it.name === 'PHNT_NEW' && it.created));
    const refs = await apiOk('GET', '/api/refs/rulesmo/PANTHER');
    check('关联链接 outgoing > 0', refs.outgoing.length > 0);

    group('5. 变更预览 / 保存 / 冲突 / 变更日志');
    const originalName = sec.keys.find((k) => k.key === 'Name').value;
    const changes = [{ file: 'rulesmo', section: 'PANTHER', key: 'Name', value: 'Paladin Tank Hunter E2E' }];
    const preview = await apiOk('POST', '/api/preview', { changes });
    check(
      '预览为 modify 且行号有效',
      preview.files.length === 1 &&
        preview.files[0].sections[0].changes[0].action === 'modify' &&
        preview.files[0].sections[0].changes[0].line > 0 &&
        preview.files[0].sections[0].changes[0].oldValue === originalName,
      JSON.stringify(preview).slice(0, 400)
    );
    const stale = await apiFail('POST', '/api/save', {
      changes,
      expectedSha: { rulesmo: '0'.repeat(64), artmo: meta.files.artmo.sha256 },
    });
    eq('旧 sha 保存返回 409', stale.status, 409);
    eq('错误码 STALE_FILE', stale.error && stale.error.code, 'STALE_FILE');

    const save1 = await apiOk('POST', '/api/save', {
      changes,
      expectedSha: { rulesmo: meta.files.rulesmo.sha256, artmo: meta.files.artmo.sha256 },
    });
    check('保存成功且产生备份', save1.backups.length >= 1, JSON.stringify(save1.backups).slice(0, 400));
    check('保存返回 changeLogRows', save1.changeLogRows >= 1);
    check('fixture ini 已写入新值', readFixture().includes('Name=Paladin Tank Hunter E2E'));
    const meta2 = await apiOk('GET', '/api/meta');
    check('保存后 sha 变化', meta2.files.rulesmo.sha256 !== meta.files.rulesmo.sha256);
    const backupNames = readdirSync(backupDir).filter((n) => n.endsWith('.ini'));
    check(
      '备份文件为 v1 命名',
      backupNames.some((n) => /^\d{8}-\d{6}-\d{3}_.+_rulesmo\.ini$/.test(n)),
      backupNames.slice(-3).join(',')
    );
    const logBuf = readFileSync(changelog);
    check('变更日志无 BOM', !(logBuf[0] === 0xef && logBuf[1] === 0xbb && logBuf[2] === 0xbf));
    const logText = logBuf.toString('utf8');
    check('变更日志使用 CRLF', logText.includes('\r\n') && !/[^\r]\n/.test(logText.replace(/\r\n/g, '\r\n')));
    const logLines = logText.split('\r\n').filter(Boolean);
    eq('变更日志表头 7 列', logLines[0].split('\t').length, 7);
    const last = logLines[logLines.length - 1].split('\t');
    eq('日志行 7 列', last.length, 7);
    eq('日志段= PANTHER', last[2], 'PANTHER');
    eq('日志字段= Name', last[3], 'Name');
    eq('日志旧值', last[4], originalName);
    eq('日志新值', last[5], 'Paladin Tank Hunter E2E');
    check('日志行号为正整数', /^\d+$/.test(last[6]), last[6]);
    const sec2 = await apiOk('GET', '/api/sections/rulesmo/PANTHER');
    eq('接口返回新值', sec2.keys.find((k) => k.key === 'Name').value, 'Paladin Tank Hunter E2E');
    const logApi = await apiOk('GET', '/api/log?file=rulesmo&limit=10');
    check(
      'SQLite 变更日志镜像含本次修改',
      logApi.total >= 1 && logApi.items.some((it) => it.section === 'PANTHER' && it.field === 'Name'),
      JSON.stringify(logApi).slice(0, 300)
    );

    // 恢复原值
    const meta3 = await apiOk('GET', '/api/meta');
    await apiOk('POST', '/api/save', {
      changes: [{ file: 'rulesmo', section: 'PANTHER', key: 'Name', value: originalName }],
      expectedSha: { rulesmo: meta3.files.rulesmo.sha256, artmo: meta3.files.artmo.sha256 },
    });
    check('恢复原值成功', (await apiOk('GET', '/api/sections/rulesmo/PANTHER')).keys.find((k) => k.key === 'Name').value === originalName);

    group('6. 字节保真（文件末尾状态 / CRLF / 编码）');
    const rulesBuf = readFileSync(fixtureRules);
    check('rulesmo 全 CRLF（无孤立 LF）', !rulesBuf.toString('latin1').replace(/\r\n/g, '').includes('\n'));
    check('rulesmo 末尾保留换行', rulesBuf[rulesBuf.length - 1] === 0x0a && rulesBuf[rulesBuf.length - 2] === 0x0d);
    const artBuf = readFileSync(fixtureArt);
    check('artmo 原文件末尾无换行（基线）', artBuf[artBuf.length - 1] !== 0x0a);
    const artSec = await apiOk('GET', '/api/sections/artmo/PANTHER');
    const artKey = artSec.keys.find((k) => /^[A-Za-z0-9_.]+$/.test(k.key) && k.value.length > 0);
    const artOrig = artKey.value;
    const artNew = artOrig + 'E';
    const meta4 = await apiOk('GET', '/api/meta');
    const artSave = await apiOk('POST', '/api/save', {
      changes: [{ file: 'artmo', section: 'PANTHER', key: artKey.key, value: artNew }],
      expectedSha: { rulesmo: meta4.files.rulesmo.sha256, artmo: meta4.files.artmo.sha256 },
    });
    const artBuf2 = readFileSync(fixtureArt);
    check('artmo 保存后末尾仍无换行', artBuf2[artBuf2.length - 1] !== 0x0a, String(artBuf2[artBuf2.length - 1]));
    check('artmo 保存后仍全 CRLF', !artBuf2.toString('latin1').replace(/\r\n/g, '').includes('\n'));
    const meta5 = await apiOk('GET', '/api/meta');
    await apiOk('POST', '/api/save', {
      changes: [{ file: 'artmo', section: 'PANTHER', key: artKey.key, value: artOrig }],
      expectedSha: { rulesmo: meta5.files.rulesmo.sha256, artmo: meta5.files.artmo.sha256 },
    });
    check('artmo 恢复原值', (await apiOk('GET', '/api/meta')).files.artmo.bytes === artBuf.length);

    group('7. 克隆');
    const cloneOpts = await apiOk('GET', '/api/clone/options/rulesmo/PANTHER');
    check('克隆选项返回 base 与注册表信息', cloneOpts.base.name === 'PANTHER' && cloneOpts.registry && cloneOpts.registry.nextId > 0);
    const cloneReq = {
      base: { file: 'rulesmo', name: 'PANTHER' },
      newName: 'E2ETEST01',
      cn: 'E2E测试',
      en: 'E2E Test',
      options: { keepImage: true, keepUIName: true, deepWeapons: false, eliteWeapons: false },
    };
    const clonePreview = await apiOk('POST', '/api/clone/preview', cloneReq);
    check('克隆预览 1 个新段', clonePreview.newSections.length === 1, JSON.stringify(clonePreview).slice(0, 400));
    check('克隆预览新段含标记注释', clonePreview.newSections[0].raw.includes('[INI快速编辑器]') && clonePreview.newSections[0].raw.includes('克隆自'));
    check('克隆注册行含新名', String(clonePreview.registration.text).includes('E2ETEST01'));
    const meta6 = await apiOk('GET', '/api/meta');
    const cloneExec = await apiOk('POST', '/api/clone/execute', {
      ...cloneReq,
      expectedSha: { rulesmo: meta6.files.rulesmo.sha256, artmo: meta6.files.artmo.sha256 },
    });
    check('克隆执行成功并返回备份', cloneExec.backups.length >= 1);
    const cloneSec = await apiOk('GET', '/api/sections/rulesmo/E2ETEST01');
    check('克隆新段可查询', cloneSec.meta.name === 'E2ETEST01' && cloneSec.keys.length > 10);
    check('克隆段保留原型字段值', cloneSec.keys.some((k) => k.key === 'UIName' && k.value === 'NAME:PANTHER'));
    const rulesAfterClone = readFixture();
    check('ini 中出现新注册行', new RegExp('\\n\\d+\\s*=\\s*E2ETEST01').test(rulesAfterClone));
    check('注册行带中文标记注释', /E2ETEST01[^\r\n]*\[INI快速编辑器\]/.test(rulesAfterClone));
    check('ini 中出现新段头', rulesAfterClone.includes('[E2ETEST01]'));
    const searchClone = await apiOk('GET', '/api/search?q=E2ETEST01');
    check('搜索可找到克隆段', searchClone.total >= 1);

    group('8. 结构化知识库 / 审核流程 / 导出导入');
    const kbStats = await apiOk('GET', '/api/kb/stats');
    eq('KB 字段总数 2274', kbStats.fields, 2274);
    eq('审核待办 1812（低可信/缺说明口径）', kbStats.review.pending, 1812);
    eq('低可信数 1812', kbStats.review.lowConfidence, 1812);
    const queueBefore = await apiOk('GET', '/api/kb/review/queue?filter=pending&limit=5');
    eq('审核队列 pending 与统计一致', queueBefore.total, kbStats.review.pending);
    check('审核队列按出现次数降序', queueBefore.items.length > 0 && queueBefore.items[0].stats.occurrences >= (queueBefore.items[1] ? queueBefore.items[1].stats.occurrences : 0));
    const kbFields = await apiOk('GET', '/api/kb/fields?q=Prerequisite&limit=10');
    const prereq = kbFields.items.find((f) => f.key === 'Prerequisite');
    check('字段词典返回 Prerequisite', !!prereq);
    check('Prerequisite 值类型为 list', prereq && prereq.valueType.kind === 'list' && prereq.valueType.itemType === 'sectionRef');
    check('Prerequisite 有依赖关系', prereq && Array.isArray(prereq.dependencies) && prereq.dependencies.length >= 1);
    check('Prerequisite 来源为教程章节', prereq && prereq.source.kind === 'tutorial' && !!prereq.source.chapter);
    const pendingField = queueBefore.items[0];
    check(
      '审核队列返回待审字段（unreviewed）',
      !!pendingField && pendingField.review.state === 'unreviewed',
      JSON.stringify(pendingField && { scope: pendingField.scope, key: pendingField.key })
    );
    const fieldDetail = await apiOk('GET', '/api/kb/field?scope=unit&key=Prerequisite');
    check('字段详情含历史数组', Array.isArray(fieldDetail.history));
    const decision = await apiOk('POST', '/api/kb/field/decision', {
      scope: pendingField.scope,
      key: pendingField.key,
      decision: 'edit',
      patch: { desc: 'E2E 审核说明（验收脚本）' },
      note: 'acceptance',
      reviewer: 'e2e',
    });
    eq('审核后说明已更新', decision.field.desc, 'E2E 审核说明（验收脚本）');
    eq('审核后状态 edited', decision.field.review.state, 'edited');
    eq('审核后可信度 verified', decision.field.confidence.level, 'verified');
    const kbStats2 = await apiOk('GET', '/api/kb/stats');
    eq('待办数减少 1', kbStats2.review.pending, 1811);
    eq('已编辑计数 1', kbStats2.review.edited, 1);
    const exportRes = await api('GET', '/api/kb/export-kb.tsv');
    check('导出 KB TSV 成功', exportRes.status === 200);
    const exportBytes = Buffer.from(exportRes.text, 'utf8');
    check('导出 TSV 无 BOM', !(exportBytes[0] === 0xef && exportBytes[1] === 0xbb && exportBytes[2] === 0xbf));
    const exportLines = exportRes.text.split('\r\n').filter(Boolean);
    eq('导出 TSV 11 列', exportLines[0].split('\t').length, 11);
    check('导出 TSV 行数 >= 2275', exportLines.length >= 2275, String(exportLines.length));
    check('导出 TSV 含审核后说明', exportRes.text.includes('E2E 审核说明（验收脚本）'));
    const importTsv = await apiOk('POST', '/api/kb/import-tsv', { text: exportRes.text });
    eq('导出再导入无差异 applied=0', importTsv.applied, 0);
    const revert = await apiOk('POST', '/api/kb/field/revert', {
      scope: pendingField.scope,
      key: pendingField.key,
    });
    eq('恢复默认后说明回到基线', revert.field.desc, pendingField.desc);
    const kbStats3 = await apiOk('GET', '/api/kb/stats');
    eq('恢复后待办回到 1812', kbStats3.review.pending, 1812);

    // ---- v2.1 统一要求（非必填 / X类必填 / 依赖性必填 / X类禁填） ----
    const ownerDetail = await apiOk('GET', '/api/kb/field?scope=unit&key=Owner');
    check(
      'Owner 统一要求=可建造单位必填',
      ownerDetail.field.requirement && ownerDetail.field.requirement.kind === 'required' && ownerDetail.field.requirement.classes.length === 4,
      JSON.stringify(ownerDetail.field.requirement)
    );
    const speedBefore = await apiOk('GET', '/api/kb/field?scope=unit&key=Speed');
    check(
      'Speed 统一要求=建筑禁填（人工审阅）',
      speedBefore.field.requirement && speedBefore.field.requirement.kind === 'forbidden' && speedBefore.field.requirement.classes.join(',') === 'building',
      JSON.stringify(speedBefore.field.requirement)
    );
    const reqPatched = await apiOk('POST', '/api/kb/field', {
      scope: 'unit',
      key: 'Speed',
      patch: { requirement: { kind: 'forbidden', classes: ['building', 'infantry'] } },
      reviewer: 'e2e',
    });
    check(
      '统一要求可编辑并写回',
      reqPatched.field.requirement.kind === 'forbidden' && reqPatched.field.requirement.classes.join(',') === 'building,infantry',
      JSON.stringify(reqPatched.field.requirement)
    );
    const exportedTsv = await api('GET', '/api/kb/export-kb.tsv');
    const speedRow = exportedTsv.text.split('\r\n').find((line) => line.startsWith('unit\tSpeed\t'));
    check(
      '11 列导出按统一要求派生 exclude_types',
      !!speedRow && speedRow.split('\t')[7] === 'building,infantry',
      speedRow ? speedRow.split('\t').slice(6, 11).join(' | ') : '行不存在'
    );
    const reqReverted = await apiOk('POST', '/api/kb/field/revert', { scope: 'unit', key: 'Speed' });
    check(
      '统一要求可恢复默认',
      reqReverted.field.requirement.kind === 'forbidden' && reqReverted.field.requirement.classes.join(',') === 'building',
      JSON.stringify(reqReverted.field.requirement)
    );
    const statsReq = await apiOk('GET', '/api/kb/stats');
    check(
      '统计包含统一要求分布且合计=2274',
      statsReq.byRequirement && statsReq.byRequirement.none + statsReq.byRequirement.required + statsReq.byRequirement.dependency + statsReq.byRequirement.forbidden === 2274,
      JSON.stringify(statsReq.byRequirement)
    );
    const mainSource = readFileSync(path.join(PROJECT, 'src/server/main.ts'), 'utf8');
    check('默认端口常量=721（0721）', /export const DEFAULT_PORT = 721;/.test(mainSource));
    const settingsNow = await apiOk('GET', '/api/settings');
    eq('显式 --port 生效', settingsNow.port, port);

    // ---- 我创建的段：手动挂载关系（SQLite） ----
    let linkList = await apiOk('GET', '/api/created/links');
    check('挂载关系初始为空', Array.isArray(linkList.items) && linkList.items.length === 0);
    const linkSet = await apiOk('PUT', '/api/created/links', {
      child: { file: 'rulesmo', name: 'PHNT_NEW' },
      parent: { file: 'rulesmo', name: 'PANTHER' },
    });
    check('设置挂载成功', linkSet.link && linkSet.link.parentName === 'PANTHER', JSON.stringify(linkSet));
    linkList = await apiOk('GET', '/api/created/links');
    check('挂载关系已持久化到 SQLite', linkList.items.length === 1 && linkList.items[0].childName === 'PHNT_NEW');
    const selfMount = await apiFail('PUT', '/api/created/links', {
      child: { file: 'rulesmo', name: 'PHNT_NEW' },
      parent: { file: 'rulesmo', name: 'phnt_new' },
    });
    eq('自挂载被拒绝（400）', selfMount.status, 400);
    const linkCleared = await apiOk('PUT', '/api/created/links', { child: { file: 'rulesmo', name: 'PHNT_NEW' }, parent: null });
    check('解除挂载', linkCleared.removed === true);
    linkList = await apiOk('GET', '/api/created/links');
    check('解除后关系为空', linkList.items.length === 0);
    const extRes = await api('GET', '/api/kb/export-extended.json');
    const ext = extRes.json && extRes.json.ok ? extRes.json.data : extRes.json;
    check('导出完整 Schema JSON', ext && ext.meta && ext.fields.length === 2274 && ext.dependencyRules.length >= 60);

    group('9. 备份列表 / 手动备份 / 回滚为原版 / 导入 INI');
    const backups = await apiOk('GET', '/api/backups?file=rulesmo&limit=100');
    check('备份列表非空', backups.total >= 1 && backups.items.length >= 1);
    check('备份条目为 v1 命名', /^\d{8}-\d{6}-\d{3}_.*_rulesmo\.ini$/.test(backups.items[0].name), backups.items[0].name);
    const manual = await apiOk('POST', '/api/backups', { file: 'artmo', note: 'E2E手动' });
    check('手动备份文件存在', existsSync(manual.path) && manual.name.includes('E2E手动'), manual.path);

    // 9a. 回滚为原版：此时 rulesmo 含克隆段，与官方原版不同 → 必须先生成 -回滚前_ 备份
    const officialRules = path.join(officialDir, 'rulesmo.ini');
    check('回滚前当前 rulesmo 与官方原版不同', fileSha(fixtureRules) !== fileSha(officialRules));
    const restore = await apiOk('POST', '/api/restore', { file: 'both' });
    check('回滚为原版成功', !!restore);
    eq('回滚后 rulesmo 等于原版', fileSha(fixtureRules), fileSha(officialRules));
    eq('回滚后 artmo 等于原版', fileSha(fixtureArt), fileSha(path.join(officialDir, 'artmo.ini')));
    check('回滚前备份已生成', readdirSync(backupDir).some((n) => n.includes('-回滚前_')), readdirSync(backupDir).slice(-3).join(','));

    // 9b. 再次制造差异后导入官方原版
    const metaR = await apiOk('GET', '/api/meta');
    const secForImport = await apiOk('GET', '/api/sections/rulesmo/PANTHER');
    const nameBeforeImport = secForImport.keys.find((k) => k.key === 'Name').value;
    await apiOk('POST', '/api/save', {
      changes: [{ file: 'rulesmo', section: 'PANTHER', key: 'Name', value: nameBeforeImport + ' IMPORT' }],
      expectedSha: { rulesmo: metaR.files.rulesmo.sha256, artmo: metaR.files.artmo.sha256 },
    });
    const inspect = await apiOk('POST', '/api/import/inspect', { path: officialRules });
    eq('导入检查识别 rulesmo', inspect.detectedFile, 'rulesmo');
    check('导入检查段数合理（官方原版）', inspect.sections > 4000 && inspect.sections < 4735, String(inspect.sections));
    check('导入检查提示与当前不同', inspect.sameAsCurrent === false);
    const selfImport = await apiFail('POST', '/api/import/execute', {
      path: fixtureRules,
      target: 'rulesmo',
      expectedSha: { rulesmo: metaR.files.rulesmo.sha256, artmo: metaR.files.artmo.sha256 },
    });
    check(
      '源=目标被拒绝',
      selfImport.error && (selfImport.error.code === 'BAD_REQUEST' || selfImport.error.code === 'CONFLICT' || selfImport.status >= 400),
      JSON.stringify(selfImport).slice(0, 300)
    );
    const meta7 = await apiOk('GET', '/api/meta');
    const importExec = await apiOk('POST', '/api/import/execute', {
      path: officialRules,
      target: 'rulesmo',
      expectedSha: { rulesmo: meta7.files.rulesmo.sha256, artmo: meta7.files.artmo.sha256 },
    });
    check('导入执行成功', !!importExec);
    eq('导入后文件等于官方原版', fileSha(fixtureRules), fileSha(officialRules));
    check('导入前备份已生成', readdirSync(backupDir).some((n) => n.includes('-导入前_')));
    const metaAfterImport = await apiOk('GET', '/api/meta');
    eq('导入后段数与检查一致', metaAfterImport.files.rulesmo.sections, inspect.sections);

    group('10. 图标工坊（Cameo PCX / CSF / 注册）');
    const iconCatalog = await apiOk('GET', '/api/icons');
    check('图标库加载（文件/引用/CSF）', iconCatalog.files.length >= 1 && iconCatalog.entries.length >= 1 && iconCatalog.csf.exists);
    const fixtureCsfBytes = readFileSync(path.join(FIXTURE, 'ra2md.csf'));
    eq('fixture CSF 标签数（真实副本）', iconCatalog.csf.labels, fixtureCsfBytes.readUInt32LE(8));
    check('图标库中存在可预览的引用', iconCatalog.entries.some((entry) => entry.exists));
    const pngRes = await fetch(base + '/api/icons/image?name=palaicon.pcx&scale=4');
    const pngBuf = Buffer.from(await pngRes.arrayBuffer());
    check(
      'PCX 转 PNG 预览（PNG 魔数/240×192）',
      pngRes.status === 200 && pngBuf[0] === 0x89 && pngBuf.subarray(1, 4).toString('latin1') === 'PNG'
    );
    const iconTargetBefore = await apiOk('GET', '/api/icons/target?section=PANTHER');
    check('目标解析（PANTHER 专属 ART 段）', iconTargetBefore.found && iconTargetBefore.artSection === 'PANTHER' && iconTargetBefore.artOwn === true);
    eq('建议标签策略（更新现有标签）', iconTargetBefore.suggested.labelStrategy, 'update');
    const csfSearch = await apiOk('GET', '/api/icons/csf?q=PHNT&limit=10');
    check('CSF 搜索命中 Name:PHNT', csfSearch.items.some((item) => item.label === 'Name:PHNT' && item.text.includes('幻光')));

    const rgbaIcon = Buffer.alloc(60 * 48 * 4);
    for (let i = 0; i < 60 * 48; i += 1) {
      rgbaIcon[i * 4] = i & 0xff;
      rgbaIcon[i * 4 + 1] = (i * 2) & 0xff;
      rgbaIcon[i * 4 + 2] = (i * 3) & 0xff;
      rgbaIcon[i * 4 + 3] = 255;
    }
    const iconImage = { width: 60, height: 48, rgbaBase64: rgbaIcon.toString('base64') };

    // 10a. 注册图标（PANTHER 自带 ART 段）：更新 CameoPCX + Name + CSF，自动备份
    const metaIcon = await apiOk('GET', '/api/meta');
    const iconRequest = {
      mode: 'register',
      target: { file: 'rulesmo', section: 'PANTHER' },
      image: iconImage,
      pcx: { fileName: 'accepticon.pcx' },
      names: { cn: '验收中文名', en: 'Acceptance Icon Unit' },
      options: { writePcx: true, writeCsf: true, updateArtmo: true, updateRulesmo: true, createArtSection: true },
      expectedSha: {
        rulesmo: metaIcon.files.rulesmo.sha256,
        artmo: metaIcon.files.artmo.sha256,
        csf: iconCatalog.csf.sha256,
      },
    };
    const iconPlan = await apiOk('POST', '/api/icons/preview', iconRequest);
    check('图标计划：ART 段更新', iconPlan.changes.artmo && iconPlan.changes.artmo.section === 'PANTHER' && iconPlan.changes.artmo.create === false);
    eq('图标计划：CSF update', iconPlan.changes.csf.action, 'update');
    check('图标计划：PNG 量化预览', Buffer.from(iconPlan.image.pngBase64, 'base64').subarray(1, 4).toString('latin1') === 'PNG');
    check('图标计划：备份清单非空', Array.isArray(iconPlan.backups) && iconPlan.backups.length >= 1);
    const iconSave = await apiOk('POST', '/api/icons/save', iconRequest);
    check('图标保存：PCX 已写入游戏根', existsSync(path.join(FIXTURE, 'accepticon.pcx')) && iconSave.pcx.overwritten === false);
    eq('图标保存：CSF 标签', iconSave.csf.label, 'Name:PANTHER');
    eq('图标保存：CSF 动作', iconSave.csf.action, 'update');
    check('图标保存：产生备份', iconSave.backups.length >= 2 && iconSave.backups.some((b) => String(b.path).includes('ra2md.csf')));
    const iconTargetAfter = await apiOk('GET', '/api/icons/target?section=PANTHER');
    eq('保存后 CameoPCX 已更新', iconTargetAfter.current.cameo, 'accepticon.pcx');
    eq('保存后英文名已更新', iconTargetAfter.current.name, 'Acceptance Icon Unit');
    eq('保存后 CSF 中文名已更新', iconTargetAfter.current.cn, '验收中文名');
    const csfAfter = await apiOk('GET', '/api/icons/csf?q=' + encodeURIComponent('验收中文名') + '&limit=5');
    check('CSF 中可搜到新中文名', csfAfter.items.some((item) => item.label === 'Name:PANTHER'));

    // 10b. 替换现有图标：只写游戏根同名 PCX，不改 ini/csf
    const rulesBeforeReplace = fileSha(fixtureRules);
    const artBeforeReplace = fileSha(fixtureArt);
    const csfBeforeReplace = fileSha(path.join(FIXTURE, 'ra2md.csf'));
    const replaceSave = await apiOk('POST', '/api/icons/save', {
      mode: 'replace',
      replace: { pcx: 'palaicon.pcx' },
      image: iconImage,
    });
    check('替换模式：root 散装图标已写入', existsSync(path.join(FIXTURE, 'palaicon.pcx')) && replaceSave.pcx.overwritten === false);
    eq('替换模式：rulesmo 未变', fileSha(fixtureRules), rulesBeforeReplace);
    eq('替换模式：artmo 未变', fileSha(fixtureArt), artBeforeReplace);
    eq('替换模式：CSF 未变', fileSha(path.join(FIXTURE, 'ra2md.csf')), csfBeforeReplace);

    // 10d. 双图写入：普通图标 + 精英化图标（AltCameoPCX）
    const metaIcon2 = await apiOk('GET', '/api/meta');
    const altRgba = Buffer.alloc(60 * 48 * 4);
    const dualMainRgba = Buffer.alloc(60 * 48 * 4);
    for (let i = 0; i < 60 * 48; i += 1) {
      dualMainRgba[i * 4] = 20;
      dualMainRgba[i * 4 + 1] = 30;
      dualMainRgba[i * 4 + 2] = 60;
      dualMainRgba[i * 4 + 3] = 255;
      altRgba[i * 4] = 20;
      altRgba[i * 4 + 1] = 30;
      altRgba[i * 4 + 2] = 60;
      altRgba[i * 4 + 3] = 255;
    }
    const paintRect = (buf, x0, y0, x1, y1, rgb) => {
      for (let y = y0; y <= y1; y += 1) {
        for (let x = x0; x <= x1; x += 1) {
          const o = (y * 60 + x) * 4;
          buf[o] = rgb[0];
          buf[o + 1] = rgb[1];
          buf[o + 2] = rgb[2];
        }
      }
    };
    // 两张图都画底部白字条；精英图额外画左上黄角标
    for (const buf of [dualMainRgba, altRgba]) paintRect(buf, 10, 39, 49, 43, [255, 255, 255]);
    paintRect(altRgba, 1, 1, 18, 12, [252, 226, 62]);
    const dualRequest = {
      mode: 'register',
      target: { file: 'rulesmo', section: 'PANTHER' },
      image: { width: 60, height: 48, rgbaBase64: dualMainRgba.toString('base64') },
      altImage: { width: 60, height: 48, rgbaBase64: altRgba.toString('base64') },
      pcx: { fileName: 'acceptmain2.pcx', altFileName: 'acceptelite2.pcx' },
      names: { cn: '验收中文名', en: 'Acceptance Icon Unit' },
      options: { writePcx: true, writeCsf: true, updateArtmo: true, updateRulesmo: true, altCameo: true },
      expectedSha: {
        rulesmo: metaIcon2.files.rulesmo.sha256,
        artmo: metaIcon2.files.artmo.sha256,
        csf: (await apiOk('GET', '/api/icons')).csf.sha256,
      },
    };
    const dualPlan = await apiOk('POST', '/api/icons/preview', dualRequest);
    check('双图计划：AltCameo 文件名', dualPlan.pcx.altFileName === 'acceptelite2.pcx' && dualPlan.pcx.altPath);
    check('双图计划：精英量化预览', Buffer.from(dualPlan.image.altPngBase64 || '', 'base64').subarray(1, 4).toString('latin1') === 'PNG');
    const dualSave = await apiOk('POST', '/api/icons/save', dualRequest);
    check('双图保存：普通图已写入', existsSync(path.join(FIXTURE, 'acceptmain2.pcx')));
    check('双图保存：精英图已写入', existsSync(path.join(FIXTURE, 'acceptelite2.pcx')));
    check('双图保存：结果含 alt 信息', Boolean(dualSave.pcx.alt) && dualSave.pcx.alt.fileName === 'acceptelite2.pcx');
    check('双图保存：两张图字节不同', dualSave.pcx.sha256 !== (dualSave.pcx.alt && dualSave.pcx.alt.sha256));
    const altPngRes = await fetch(base + '/api/icons/image?name=acceptelite2.pcx&scale=2');
    const altPngBuf = Buffer.from(await altPngRes.arrayBuffer());
    check('双图保存：精英图可转 PNG 预览', altPngRes.status === 200 && altPngBuf[0] === 0x89);
    const dualTarget = await apiOk('GET', '/api/icons/target?section=PANTHER');
    eq('双图保存：AltCameoPCX 已指向精英图', dualTarget.current.altCameo, 'acceptelite2.pcx');
    // 解码写入的 PCX，验证文字/角标像素真的进了图
    const { decodePcx } = await import('../../src/icon/pcx.ts');
    const mainPcx = decodePcx(readFileSync(path.join(FIXTURE, 'acceptmain2.pcx')));
    const elitePcx = decodePcx(readFileSync(path.join(FIXTURE, 'acceptelite2.pcx')));
    const countColor = (pcx, x0, y0, x1, y1, rgb) => {
      let count = 0;
      for (let y = y0; y <= y1; y += 1) {
        for (let x = x0; x <= x1; x += 1) {
          const idx = pcx.indexed[y * pcx.width + x];
          if (pcx.palette[idx * 3] === rgb[0] && pcx.palette[idx * 3 + 1] === rgb[1] && pcx.palette[idx * 3 + 2] === rgb[2]) count += 1;
        }
      }
      return count;
    };
    check('双图像素：普通图底部白字已保留', countColor(mainPcx, 8, 38, 52, 45, [255, 255, 255]) >= 40);
    check('双图像素：普通图左上无黄角标', countColor(mainPcx, 0, 0, 20, 14, [252, 226, 62]) === 0);
    check('双图像素：精英图底部白字已保留', countColor(elitePcx, 8, 38, 52, 45, [255, 255, 255]) >= 40);
    check('双图像素：精英图左上黄角标已保留', countColor(elitePcx, 0, 0, 20, 14, [252, 226, 62]) >= 60);

    // 10c. 冲突/过期校验
    const iconStale = await apiFail('POST', '/api/icons/preview', {
      ...iconRequest,
      expectedSha: { rulesmo: '0'.repeat(64) },
    });
    eq('图标预览：外部改动 → 409 STALE_FILE', iconStale.status, 409);
    eq('图标预览：错误码 STALE_FILE', iconStale.error && iconStale.error.code, 'STALE_FILE');

    // 10e. v1.10：自建图标登记 / 关键词 / 删除回滚
    const createdPage = await apiOk('GET', '/api/created');
    const createdIcon = (createdPage.icons || []).find((item) => item.targetSection === 'PANTHER' && item.pcx === 'acceptmain2.pcx');
    check('自建内容含自建图标记录', Boolean(createdIcon) && createdIcon.createdArtSection === false);
    const artTextAfterIcon = readFileSync(path.join(FIXTURE, 'artmo.ini'), 'utf8');
    const rulesTextAfterIcon = readFileSync(path.join(FIXTURE, 'rulesmo.ini'), 'utf8');
    check('ART 段首写入自建图标关键词', artTextAfterIcon.includes('; [INI快速编辑器] 自建图标：acceptmain2.pcx'));
    check('注册行尾写入自建图标关键词', rulesTextAfterIcon.includes('自建图标：acceptmain2.pcx'));
    const metaDeleteIcon = await apiOk('GET', '/api/meta');
    const deleteIcon = await apiOk('POST', '/api/created/delete', {
      iconIds: [createdIcon.id],
      expectedSha: { rulesmo: metaDeleteIcon.files.rulesmo.sha256, artmo: metaDeleteIcon.files.artmo.sha256 },
    });
    eq('删除自建图标：返回 1 个', deleteIcon.removedIcons.length, 1);
    check('删除自建图标：产生备份', deleteIcon.backups.length >= 1);
    const targetAfterIconDelete = await apiOk('GET', '/api/icons/target?section=PANTHER');
    eq('删除自建图标：Cameo 恢复上一版', targetAfterIconDelete.current.cameo, 'accepticon.pcx');
    eq('删除自建图标：Name 恢复上一版', targetAfterIconDelete.current.name, 'Acceptance Icon Unit');
    check('删除自建图标：新建 PCX 已移除', !existsSync(path.join(FIXTURE, 'acceptmain2.pcx')) && !existsSync(path.join(FIXTURE, 'acceptelite2.pcx')));
    check('删除自建图标：关键词已移除', !readFileSync(path.join(FIXTURE, 'artmo.ini'), 'utf8').includes('自建图标：acceptmain2.pcx'));
    check('删除自建图标：自建内容记录已移除', !(await apiOk('GET', '/api/created')).icons.some((item) => item.id === createdIcon.id));

    // 10f. v1.10：克隆自动记录挂载关系 + 成段级联删除
    const metaBeforeDeep = await apiOk('GET', '/api/meta');
    const sectionsBeforeDeep = metaBeforeDeep.files.rulesmo.sections;
    const deepCloneReq = {
      base: { file: 'rulesmo', name: 'PANTHER' },
      newName: 'E2EDEEP',
      cn: '深克隆验收',
      en: 'Deep Clone E2E',
      options: { keepImage: true, keepUIName: true, deepWeapons: true, eliteWeapons: false },
      compareWith: null,
    };
    const deepExec = await apiOk('POST', '/api/clone/execute', deepCloneReq);
    check('深克隆自动返回挂载关系', Array.isArray(deepExec.links) && deepExec.links.length > 0, JSON.stringify(deepExec.links).slice(0, 300));
    const linksAfterDeep = await apiOk('GET', '/api/created/links');
    check('深克隆挂载关系已写入 SQLite', linksAfterDeep.items.some((link) => link.parentName === 'E2EDEEP'));
    const metaBeforeDeleteSections = await apiOk('GET', '/api/meta');
    const deleteSections = await apiOk('POST', '/api/created/delete', {
      sections: [{ file: 'rulesmo', name: 'E2EDEEP' }],
      cascade: true,
      expectedSha: { rulesmo: metaBeforeDeleteSections.files.rulesmo.sha256, artmo: metaBeforeDeleteSections.files.artmo.sha256 },
    });
    check('成段删除：级联删除了武器等子段', deleteSections.removedSections.length > 1);
    check('成段删除：移除了注册行', deleteSections.removedRegistrations.length >= 1);
    check('成段删除：移除了挂载关系', deleteSections.removedLinks.length >= 1);
    check('成段删除：已删除的段不可再查询', (await apiFail('GET', '/api/sections/rulesmo/E2EDEEP')).status === 404);
    const metaAfterDeleteSections = await apiOk('GET', '/api/meta');
    eq('成段删除后 rulesmo 段数恢复', metaAfterDeleteSections.files.rulesmo.sections, sectionsBeforeDeep);

    group('11. 用户数据（SQLite）/ UI 记忆 / 星标 / 错误处理');
    await apiOk('PUT', '/api/ui-state', { theme: 'dark', split: 320, e2e: true });
    const ui = await apiOk('GET', '/api/ui-state');
    check('ui-state 往返', ui.theme === 'dark' && ui.e2e === true);
    await apiOk('PUT', '/api/stars', { file: 'rulesmo', name: 'PANTHER', starred: true });
    const stars = await apiOk('GET', '/api/stars');
    check('星标写入 SQLite', stars.rulesmo.includes('PANTHER'));
    await apiOk('PUT', '/api/stars', { file: 'rulesmo', name: 'PANTHER', starred: false });
    check('取消星标', !(await apiOk('GET', '/api/stars')).rulesmo.includes('PANTHER'));
    const nf = await api('GET', '/api/not-exist');
    eq('未知 API 返回 404', nf.status, 404);
    eq('未知 API 错误封装', nf.json && nf.json.error && nf.json.error.code, 'NOT_FOUND');
    const badJson = await api('POST', '/api/save', '{bad json');
    eq('非法 JSON 返回 400', badJson.status, 400);
    check('SQLite 数据库文件存在', existsSync(path.join(DATA_DIR, 'userdata.db')));

    group('12. 真游戏文件未被触碰');
    eq('真实 rulesmo.ini sha 未变', fileSha(realRules), realRulesSha);
    eq('真实 artmo.ini sha 未变', fileSha(realArt), realArtSha);
    if (realCsfSha) eq('真实 ra2md.csf sha 未变', fileSha(realCsf), realCsfSha);
    if (realIconSha) eq('真实缩略图资源 sha 未变', fileSha(realIcon), realIconSha);
    const realBackupAfter = existsSync(realBackupDir) ? readdirSync(realBackupDir).sort() : [];
    eq('真实 工具备份 目录未变化', realBackupAfter.join('|'), realBackupBefore.join('|'));

    group('13. 服务日志无未处理异常');
    check('服务日志无未捕获异常', !/Uncaught|UnhandledPromiseRejection/.test(serverLog.join('')), serverLog.join('').slice(-800));
  } catch (err) {
    record('验收脚本执行未抛出异常', false, err && err.stack ? err.stack : String(err));
  } finally {
    try {
      server.kill();
    } catch {
      /* ignore */
    }
    await sleep(500);
  }

  finish(realRulesSha, realArtSha, realBackupBefore);
  console.log('\n服务日志片段：\n' + serverLog.join('').split('\n').slice(-12).join('\n'));
  if (keep) notes.push('已保留 fixture 与临时数据（--keep）');
}

function finish(realRulesSha, realArtSha, realBackupBefore, realCsfSha = '', realIconSha = '') {
  try {
    eq('收尾检查：真实 rulesmo.ini 未变', fileSha(path.join(REAL_ROOT, 'rulesmo.ini')), realRulesSha);
    eq('收尾检查：真实 artmo.ini 未变', fileSha(path.join(REAL_ROOT, 'artmo.ini')), realArtSha);
    if (realCsfSha) eq('收尾检查：真实 ra2md.csf 未变', fileSha(path.join(REAL_ROOT, 'ra2md.csf')), realCsfSha);
    if (realIconSha) {
      eq('收尾检查：真实缩略图资源未变', fileSha(path.join(REAL_ROOT, 'iniviewer', '缩略图资源', 'palaicon.pcx')), realIconSha);
    }
    const realBackupDir = path.join(REAL_ROOT, 'iniviewer', '工具备份');
    const after = existsSync(realBackupDir) ? readdirSync(realBackupDir).sort() : [];
    eq('收尾检查：真实 工具备份 未变', after.join('|'), realBackupBefore.join('|'));
  } catch (err) {
    record('收尾检查执行', false, String(err));
  }
  console.log('\n========================================');
  console.log(`验收结果：PASS ${pass} / FAIL ${fail}`);
  if (notes.length) console.log('备注：' + notes.join('；'));
  if (failures.length) {
    console.log('\n失败项：');
    for (const f of failures) console.log(`  ✖ ${f.name}\n     ${String(f.detail).slice(0, 800)}`);
  }
  console.log('========================================');
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('验收脚本崩溃：', err);
  process.exit(2);
});
