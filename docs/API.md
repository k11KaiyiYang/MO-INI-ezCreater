# INI 快速编辑器 v2 —— HTTP API 契约（唯一接口源）

所有接口返回 `application/json; charset=utf-8`，统一封装：

```json
{ "ok": true, "data": <payload> }
{ "ok": false, "error": { "code": "BAD_REQUEST", "message": "...", "details": {} } }
```

- 服务只监听 `127.0.0.1`，默认端口 **721**（即 0721；被占用时自动 +1）。
- 写操作串行化（单进程队列），失败不落盘。
- 类型定义：`src/types.ts`（后端）/ `web/src/types.ts`（前端镜像，只保留界面用到的）。
- 静态资源：`/` → `web/dist/index.html`，`/assets/*`、`/js/*` → `web/dist/` 下文件。

## 0. 启动参数

```
node --disable-warning=ExperimentalWarning src/server/main.ts
  --root <游戏根目录>        # 可选；默认自动探测（见 SettingsService）
  --port <端口>              # 可选；默认 721（0721）
  --data-dir <数据目录>      # 可选；默认 <程序目录>/data（放 userdata.db 与 kb/）
  --no-open                  # 不自动打开浏览器
```

## 1. 健康 / 元信息 / 设置

### GET /api/health
→ `{ ok: true, data: { ok: true, version: "1.10.0", node: "v24.x", uptimeMs } }`

### GET /api/meta
→ `data`：
```ts
{
  appVersion: string; nodeVersion: string; port: number;
  gameRoot: string; backupDir: string; officialBackupDir: string;
  dataDir: string; dbPath: string;
  files: { rulesmo: FileStat; artmo: FileStat };
  kb: { generatedAt: string; fields: number; sections: number; paths: {...} };
  reviewPending: number;
  warnings: string[];
}
```

### GET /api/settings → `Data: Settings`
### PUT /api/settings  body `Partial<Settings>`（gameRoot/backupDir/retainCount 等）
校验目录存在与可写；改动 `gameRoot` 触发重新加载。→ `Data: Settings`

### GET /api/ui-state → `Data: object`（任意 JSON，界面记忆）
### PUT /api/ui-state  body 任意 JSON → `Data: { saved: true }`
### GET /api/stars → `Data: { rulesmo: string[], artmo: string[] }`
### PUT /api/stars  body `{ file: FileId, name: string, starred: boolean }` → `Data: { file, name, starred }`

## 2. 搜索与段

### GET /api/search?q=&types=&limit=200&offset=0&starredOnly=0
- 基于**当前 ini 实时索引**（每次请求前若文件 mtime/sha 变化会自动重建）。
- `q`：注册名/中文名/英文名/段头注释子串，大小写不敏感。
- `types`：逗号分隔的 SectionType；空=全部。
- `starredOnly=1`：仅星标。
- 星标默认置顶（同匹配度下）。
→ `Data: SearchResult`

### GET /api/sections/:file/:name
`file ∈ {rulesmo, artmo}`；`name` 需 URL 编码。
→ `Data: SectionView`

### GET /api/sections/:file/:name/raw
→ `Data: { raw: string }`

### GET /api/created → `Data: { items: SectionMeta[]; icons: CreatedIcon[] }`（带 `; [INI快速编辑器]` 标记的段 + 自建图标）

### GET /api/created/links → `Data: { items: CreatedLink[] }`
「自建内容」挂载关系（仅页面分组，不改 ini；v1.10 起克隆会自动写入武器/弹头/抛射体等挂载关系）。

### POST /api/created/delete
body:
```ts
{
  sections?: { file: FileId; name: string }[]; // 只允许带自建标记的段
  iconIds?: number[];                          // 自建图标 id
  cascade?: boolean;                           // 默认 true：连同挂载关系子段
  expectedSha?: { rulesmo?: string; artmo?: string };
}
```
→ `Data: CreatedDeleteResult`：
```ts
{
  files: FileStat[]; backups: BackupInfo[];
  removedSections: SectionMeta[];
  removedRegistrations: { file: FileId; table: string; name: string; line: number }[];
  removedIcons: CreatedIcon[];
  removedLinks: CreatedLink[];
  warnings: string[];
}
```
删除顺序：先删除关联自建图标（按快照恢复旧 Cameo/AltCameo/SidebarPCX/UIName/Name/CSF/PCX 文件与关键词标记），再成段删除自建段（级联 created_links + 段内引用推导的旧克隆关系），同时移除注册行与挂载记录；备份/7 列日志沿用 EditService。

### PUT /api/created/links
body `{ child: { file, name }, parent: { file, name } | null }`
- 设置/更新挂载（child 唯一）；`parent=null` 表示解除；
- 不能把段挂到它自己下面（400）；→ `Data: { link: CreatedLink | null, removed: boolean }`

### GET /api/refs/:file/:name → `Data: { outgoing: RefEdge[]; incoming: RefEdge[] }`

### POST /api/reload → 重新从磁盘加载两个 ini 并重建索引 → `Data: { files: {...}, sha256: {...} }`

## 3. 预览 / 保存

### POST /api/preview
body:
```ts
{ changes: SaveChange[], newSections?: { file: FileId, raw: string }[] }
```
→ `Data: PreviewResult`（按文件、段聚合 add/modify/delete）。

### POST /api/save
body:
```ts
{ changes: SaveChange[], expectedSha: { rulesmo: string, artmo: string } }
```
- 保存前重新读盘计算 sha256；与 `expectedSha` 不一致 → HTTP 409 `STALE_FILE`（details 带当前 sha）。
- 写盘前：自动备份（`工具备份\时间戳_说明_rulesmo.ini`）→ 写文件（保持 CRLF/末尾换行/编码）→ 追加 `变更日志.tsv`（7 列 UTF-8 CRLF）→ 同步 SQLite change_log → 重建索引。
→ `Data: { files: FileStat[]; backups: BackupInfo[]; changeLogRows: number; warnings: string[] }`

## 4. 克隆

### GET /api/clone/options/:file/:name
→ `Data: { base: SectionMeta; suggested: { name: string; cn: string; en: string }; registry: { file: FileId; name: string; nextId: number }; deep: { weapons: string[]; projectiles: string[]; warheads: string[]; eliteWeapons: string[] }; compareCandidates: SectionMeta[] }`

### POST /api/clone/preview  body `CloneRequest` → `Data: ClonePreview`
### POST /api/clone/execute  body `CloneRequest` → `Data: { files: FileStat[]; backups: BackupInfo[]; created: SectionMeta[]; registration: {...}; links: CreatedLink[]; warnings: string[] }`
- 校验：新注册名非空、≤31 字符、不重名、正则 `^[A-Za-z0-9_.-]+$`。
- 注册行插入到对应注册表末尾（`[InfantryTypes]` 等），编号=现有最大+1。
- 段尾追加标记注释：`; [INI快速编辑器] 创建于 / 克隆自 / 中文名 / 英文名`。

## 5. 知识库 / 字段词典 / 审核

### GET /api/kb/stats → `Data: KbStats`（内置 schema 统计 + 当前 ini 实测 + 审核统计；含 `byRequirement` 统一要求分布）
### GET /api/kb/fields?q=&scope=&type=&confidence=&review=&limit=100&offset=0
→ `Data: { total: number; items: KbField[] }`
- `confidence`：逗号分隔 ConfidenceLevel；`review`：unreviewed/approved/edited/deferred。
### GET /api/kb/field?scope=&key=
→ `Data: { field: KbField; history: ReviewAuditItem[]; appliedIn: { file: FileId; section: string; line: number }[] }`
### POST /api/kb/field
body:
```ts
{ scope: string, key: string, patch: Partial<Pick<KbField,'desc'|'example'|'defaultValue'|'valueType'|'requirement'|'dependencies'|'confidence'>>, reviewer?: string, note?: string }
```
- `requirement` 为 v2.1 统一要求：`{ kind: 'none'|'required'|'dependency'|'forbidden', classes: ('building'|'infantry'|'vehicle'|'aircraft')[], dependency?: { field, condition: 'not-none'|'exists' }, note?, evidence? }`；
- 旧的 `applicability` / `required` / `requiredNote` 仍接受（兼容），但界面已统一为 requirement。
→ 写入 SQLite `field_overrides` + `review_audit` → `Data: { field: KbField; auditId: number }`
### POST /api/kb/field/revert body `{ scope, key }` → 删除用户覆盖，恢复内置 schema → `Data: { field: KbField }`
### POST /api/kb/field/decision
body `{ scope, key, decision: 'approve'|'edit'|'defer', patch?, note?, reviewer? }`
- approve：confidence→verified(1.0)，review.state=approved；
- edit：应用 patch 并记 edited，confidence 默认也提升为 verified(1.0)（人工编辑视为已核实；patch.confidence 可显式覆盖）；
- defer：review.state=deferred，不提升置信度。
→ `Data: { field: KbField; auditId: number }`
### GET /api/kb/review/queue?filter=pending|low-confidence|missing-desc|missing-default|unknown-type&scope=&limit=100&offset=0
→ `Data: { total: number; items: KbField[] }`（按出现次数降序）
### GET /api/kb/export-kb.tsv → `text/tab-separated-values`（11 列旧格式，UTF-8 无 BOM，可直接用于 v1/备份）
### GET /api/kb/export-extended.json → `Data: KbFile`（当前合并后的完整 schema，含用户覆盖）
### POST /api/kb/import-tsv body `{ text: string, reviewer?: string }`
→ 解析 11 列 TSV（兼容 9 列），写入用户覆盖 → `Data: { applied: number; skipped: number; errors: string[] }`

## 6. 备份 / 导入 / 回滚

### GET /api/backups?file=rulesmo&limit=100
→ `Data: { dir: string; retainCount: number; total: number; items: BackupInfo[] }`（按时间倒序）
### POST /api/backups
body `{ file: FileId, note?: string }` → 手动备份 → `Data: BackupInfo`
### POST /api/import/inspect body `{ path: string }` → `Data: ImportInspect`
### POST /api/import/execute body `{ path: string, target: FileId, expectedSha: { rulesmo: string, artmo: string } }`
- 源与目标相同拒绝；备份当前文件（`…_导入前_`）→ 覆盖 → 记日志/`import_history` → 重载。
→ `Data: { files: FileStat[]; backup: BackupInfo; detectedFile: FileId }`
### POST /api/restore body `{ file: FileId | 'both' }`
- 用 `iniviewer\原版ini文件备份\` 覆盖；先备份当前（`…_回滚前_`）；记日志 → 重载。
→ `Data: { files: FileStat[]; backups: BackupInfo[] }`

## 7. 变更日志

### GET /api/log?file=&limit=200&offset=0
→ `Data: { total: number; items: ChangeLogItem[] }`（来自 SQLite change_log，倒序）
### GET /api/log/export.tsv → `text/tab-separated-values`（7 列：时间/文件/段/字段/旧值/新值/行号，CRLF）

## 8. 静态资源 / 404

- `GET /` → `web/dist/index.html`
- 其他路径：存在则 `text/html/css/js/png/svg` 直接返回；`/api/*` 未匹配 → 404 JSON。
- 任何异常统一 500 JSON，消息含可读中文与 `code`。

## 9. 前端调用约定

- 统一 `apiGet/apiPost` 封装在 `web/src/api.ts`，失败抛 `ApiError` 并在顶部状态条显示。
- 保存后重新拉 `/api/meta` 与当前段；冲突（STALE_FILE）弹窗提示"文件已被外部修改，请重新加载"。
- 字段编辑全部在前端内存中维护 pending changes，`保存全部修改` 时一次提交 `/api/save`。

## 10. 图标工坊（Cameo / PCX / CSF，v2.2；v1.10 起写入自建图标记录）

自建图标类型：
```ts
interface CreatedIcon {
  id: number;
  targetFile: 'rulesmo'; targetSection: string;
  mode: 'artmo' | 'sidebar';
  kind: 'CameoPCX' | 'AltCameoPCX' | 'SidebarPCX';
  artSection: string;
  pcx: string; altPcx: string;
  cn: string; en: string; csfLabel: string;
  createdArtSection: boolean; createdAt: string;
}
```

> 安全：写操作只由用户点击保存触发；服务端写盘前自动备份，CSF 写后重新解析自校验，
> 任一环节失败会尽力回滚已写文件。测试/E2E 使用 fixture 副本，绝不写真实游戏文件。

### GET /api/icons
→ `Data`：
```ts
{
  paths: { gameRoot: string; resourceDir: string; csfPath: string; backupDir: string };
  files: IconFile[];     // 资源目录 + 游戏根散装 .pcx（同名 root 优先，按 name 去重）
  entries: IconEntry[];  // ini 中 CameoPCX / AltCameoPCX / SidebarPCX 引用
  csf: { path: string; exists: boolean; bytes: number; sha256: string; labels: number; strings: number; waveBlocks: number };
  stats: { files: number; entries: number; referenced: number; missing: number };
}
```
```ts
interface IconFile {
  name: string; source: 'root' | 'resource' | 'both'; bytes: number; mtime: string;
  width: number; height: number; referenced: number;
}
interface IconEntry {
  kind: 'CameoPCX' | 'AltCameoPCX' | 'SidebarPCX';
  file: 'rulesmo' | 'artmo'; section: string;
  type: SectionType; unit: string;         // 经注册表/Image= 反查的注册名，无则 ''
  cn: string; en: string;                  // 中文名(CSF)、英文名(Name=)
  uiname: string; csfLabel: string; csfText: string;
  pcx: string; source: 'root' | 'resource' | 'missing'; exists: boolean;
  width: number; height: number; bytes: number;
  sharedBy: string[];                      // 引用该 ART 段（Image=）的单位段名
}
```

### GET /api/icons/image?name=xxx.pcx&scale=1..8
→ `image/png`（60×48 最近邻放大；root 散装优先，其次资源目录；找不到 → 404 JSON）。

### GET /api/icons/csf?q=&limit=200&offset=0
→ `Data: { total, items: { label, text }[], meta: { path, bytes, sha256, labels, strings, waveBlocks, language } }`

### GET /api/icons/target?file=rulesmo&section=PHNT_NEW
→ `Data: IconTarget`：目标段解析结果（必须 `rulesmo` 段；支持单位段与带 `SidebarPCX` 的超武段）：
```ts
{
  found: boolean; file: 'rulesmo'; section: string; type: SectionType;
  iconMode: 'artmo' | 'sidebar';
  artSection: string;        // 实际 ART 段（Image= 或同名段）
  artExists: boolean; artOwn: boolean;   // artOwn=该 ART 段是否专属（被多个单位 Image= 引用时 false）
  sharedBy: string[];
  current: { cameo: string; altCameo: string; sidebarPcx: string; uiname: string; name: string; csfLabel: string; csfText: string; cn: string; en: string };
  suggested: { pcxFileName: string; altPcxFileName: string; csfLabel: string; labelStrategy: 'new' | 'update' };
  warnings: string[];
}
```

### POST /api/icons/preview
body：
```ts
{
  mode: 'replace' | 'register';
  replace?: { pcx: string };              // replace：要覆盖的现有图标文件名（写游戏根散装同名文件，不改 ini/csf）
  target?: { file: 'rulesmo'; section: string }; // register：目标单位/超武段
  image: { width: 60; height: 48; rgbaBase64: string }; // 前端缩放/像素化后的 60×48 RGBA（含已叠加的名称文字）
  altImage?: { width: 60; height: 48; rgbaBase64: string } | null; // 可选：精英化图像（文字+黄色角标）；options.altCameo=true 时写入 AltCameoPCX，缺省则复制主图
  pcx?: { fileName: string; altFileName?: string }; // register：新图标文件名（.pcx）；altFileName 可选（缺省按主名派生）
  names?: { cn?: string; en?: string; csfLabel?: string; labelStrategy?: 'new' | 'update' };
  options?: {
    writePcx?: boolean; writeCsf?: boolean; updateArtmo?: boolean; updateRulesmo?: boolean;
    createArtSection?: boolean; altCameo?: boolean;
  };
  expectedSha?: { rulesmo?: string; artmo?: string; csf?: string };
}
```
→ `Data: IconPlan`：
```ts
{
  mode: 'replace' | 'register';
  image: { width: number; height: number; colors: number; bytes: number; pngBase64: string; altPngBase64?: string }; // 主图/精英图量化预览 PNG（data 不含前缀）
  pcx: { fileName: string; path: string; exists: boolean; overwrite: boolean; altFileName?: string; altPath?: string; altExists?: boolean; altOverwrite?: boolean };
  target?: IconTarget;
  changes: {
    artmo?: { section: string; create: boolean; fields: { key: string; oldValue: string; newValue: string }[] };
    rulesmo?: { section: string; fields: { key: string; oldValue: string; newValue: string }[] };
    csf?: { label: string; action: 'add' | 'update' | 'unchanged'; oldText: string; newText: string; labelStrategy: 'new' | 'update' };
  };
  backups: string[];   // 将备份的文件（绝对路径）
  warnings: string[];
}
```
校验失败：400 `BAD_REQUEST`（参数/图片/目标非法）、409 `CONFLICT`（文件被占用/标签冲突/ART 段共享且未允许）、409 `STALE_FILE`（外部改动）。

### POST /api/icons/save
body 同 preview（服务端重新计算计划，并再次校验 expectedSha 与目标状态）→ `Data: IconSaveResult`：
```ts
{
  files: FileStat[];
  backups: BackupInfo[];
  pcx: { fileName: string; path: string; bytes: number; sha256: string; overwritten: boolean; alt?: { fileName: string; path: string; bytes: number; sha256: string; overwritten: boolean } };
  csf?: { path: string; bytes: number; sha256: string; label: string; action: 'add'|'update' };
  changes: IconPlan['changes'];
  createdIcon?: CreatedIcon; // v1.10：登记到「自建内容」的自建图标（含内部回滚快照）
  warnings: string[];
}
```
保存顺序：备份（CSF/PCX/现有 ROOT 文件）→ 写 PCX → 写 CSF（重新解析自校验）→ 通过 EditService 写 rulesmo/artmo（自动备份+变更日志）→ 成功；任一步失败尽力回滚已写文件并在 `warnings` 说明。v1.10 起会在目标段首与注册行尾写入 `; [INI快速编辑器] 自建图标：<pcx>` 关键词，并登记 `created_icons`（供「自建内容」定位与删除回滚）。

补充说明（v2.2）：
- `options.altCameo=true` 时：若请求带 `altImage`（前端 canvas 已绘制好名称文字 + 黄色精英角标），服务端用它写 AltCameoPCX；否则复制主图（兼容旧行为）。备用图标文件名默认按主文件名派生（`xxxicon.pcx` → `xxxuico.pcx`），也可用 `pcx.altFileName` 指定；save 结果的 warnings 会给出实际写入路径。
- 名称文字与精英角标都是**图片内容**（真实 Cameo PCX 内已烤好文字；精英图是另一张带黄色 V 形军衔标的图），由前端 canvas 绘制后随 `image`/`altImage` 提交，后端不做字体渲染。
- `GET /api/icons/target` 只支持 `rulesmo` 段（单位/超武），`file` 参数仅为契约兼容，服务端忽略。

## 11. 字体 / 角标素材（v2.3）

图标工坊名称文字的字体与精英角标受版权限制，**不再随公开仓库分发**。首次使用时通过本节接口把文件导入服务器数据目录（`<dataDir>/user-assets/cameo/`）；查询时用户导入优先，其次回退到开发者机器上的 legacy 副本 `<projectRoot>/web/public/...`（公开版通常不存在）。

素材类型（规范文件名固定）：

| kind | 规范文件名 | 内容 | 大小上限 | 内容校验 |
| --- | --- | --- | --- | --- |
| `font-en` | `zpix-8.bdf` | 名称文字英文 8px BDF 点阵 | 8 MiB | 严格 UTF-8；含 `STARTFONT`、`FONTBOUNDINGBOX`；`STARTCHAR` 数 ≥ 32 |
| `font-ch` | `zpix-9.bdf` | 名称文字中文 9px BDF 点阵 | 8 MiB | 严格 UTF-8；含 `STARTFONT`、`FONTBOUNDINGBOX`；`STARTCHAR` 数 ≥ 1000 |
| `badge` | `raiting-sign.png` | 精英单位角标 PNG | 1 MiB | 8 字节 PNG 签名 + IHDR；宽高必须 60×48 |

类型：
```ts
type CameoAssetKind = 'font-en' | 'font-ch' | 'badge';
type CameoAssetSource = 'imported' | 'legacy' | 'missing';

interface CameoAssetInfo {
  kind: CameoAssetKind;
  fileName: string;      // 规范文件名
  originalName: string;  // 导入时的原始文件名；legacy 时等于规范文件名
  source: 'imported' | 'legacy';
  bytes: number;
  sha256: string;
  importedAt: string;    // ISO 8601；legacy 取文件修改时间
  width?: number;        // 字体=FONTBOUNDINGBOX 宽；角标=PNG 宽
  height?: number;
}

interface CameoAssetsStatus {
  ready: boolean;                 // 三类素材是否全部可用
  missing: CameoAssetKind[];      // 缺失的种类
  legacy: CameoAssetKind[];       // 仍在用开发机 legacy 副本的种类
  assets: CameoAssetInfo[];       // 已找到的素材
}
```

> 响应中不包含服务器绝对路径。

### GET /api/cameo-assets

返回三类素材的当前状态。前端可据此在素材缺失（`ready=false`）时提示「导入字体/角标」。

→ `Data: CameoAssetsStatus`

### GET /api/cameo-assets/:kind

返回素材原始内容（二进制/文本）。

- `kind` ∈ `font-en` / `font-ch` / `badge`，其它值 → 400 `BAD_REQUEST`；
- `font-*` → `Content-Type: text/plain; charset=utf-8`；`badge` → `image/png`；
- `Cache-Control: no-store`（素材可能随时被导入替换）；
- 该种类既无导入也无 legacy 副本 → 404 `NOT_FOUND`。

### POST /api/cameo-assets/import

body（请求体上限 16 MiB；`dataBase64` 可带 `data:...;base64,` 前缀）：

```ts
{
  kind: CameoAssetKind;
  fileName: string;     // 原始文件名，只用于记录与扩展名校验（服务端只取 basename）
  dataBase64: string;   // 文件内容的 base64
}
```

校验顺序：kind 合法 → 扩展名匹配（font 只收 `.bdf`，badge 只收 `.png`）→ base64 合法 → 大小上限（font 8 MiB / badge 1 MiB）→ 内容格式（BDF / PNG，见上表）。

写入：`<dataDir>/user-assets/cameo/<规范文件名>`（临时文件 + rename 原子写），随后更新同目录 `manifest.json`（`originalName` / `importedAt` / `sha256` / `bytes` / `width` / `height`）。导入成功后该种类立即优先于 legacy 副本。

→ `Data: CameoAssetsStatus`（最新状态）

错误：400 `BAD_REQUEST`（参数/扩展名/base64/超限/内容格式非法）、404 `NOT_FOUND`（GET 缺失）、500 `INTERNAL`（写盘失败）。
