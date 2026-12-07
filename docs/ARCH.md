# INI 快速编辑器 v1.10 —— 架构与协作约定

> 本文件是团队协作的顶层约定。所有协作者开工前先读本文件 + `docs/API.md` + `docs/KB-SCHEMA.md`。

## 1. 背景与目标

v1.07 是 C# 5 + WinForms 单文件程序（`归档\v1.07-WinForms\`，源码只读参考）。v2 要求：

1. 目录整理：编辑器程序/说明/源码归入 `iniviewer\INI快速编辑器\`；通用教程 `iniviewer\教程内容\`、通用备份 `iniviewer\工具备份\`、`iniviewer\原版ini文件备份\` 留在 `iniviewer\` 根。
2. 整体重写：INI 解析 / 字节保真 / 备份 / 克隆 / 引用索引 → 独立服务，去掉 WinForms，改用现代运行时（Node.js 24 + TypeScript）。
3. TSV 运行时数据模型 → 结构化 Schema（值类型 / 可信度 / 来源 / 适用规则 / 依赖关系），自动统计 + 人工审核（详见 KB-SCHEMA.md）。
4. 本地 HTTP 服务 + HTML/CSS/TypeScript 重建页面，不复用 WinForms。
5. SQLite 统一用户数据（配置/界面记忆/星标/字段覆盖/审核日志/变更日志镜像/备份与导入历史），不再散落 APPDATA 文件。

## 2. 运行环境（重要）

- 目标机：中文 Windows；Node.js **v24.16.0**（`node.exe` 在 PATH 中）。
- **零第三方依赖，禁止 npm install / 禁止联网安装**。只用 Node 内置模块：
  - `node:http`、`node:fs`、`node:path`、`node:crypto`、`node:url`、`node:child_process`、`node:test`
  - `node:sqlite`（内置 SQLite，`DatabaseSync`）
  - `node:module` 的 `stripTypeScriptTypes`（前端构建用）
- 后端直接运行 `.ts`（Node 24 默认类型擦除）。约束：
  - 相对导入必须写显式扩展名：`import { Foo } from './foo.ts'`；
  - 只能用**可擦除语法**：`interface` / `type` / 类型注解 / `import type`；**禁止** `enum`、`namespace`、参数属性、装饰器、`const enum`；
  - 运行时用 `node --disable-warning=ExperimentalWarning xxx.ts`（消除实验性警告）。
- 前端 `web/src/*.ts` 由 `tools/build-web.mjs` 用 `stripTypeScriptTypes` 生成 `web/dist/*.js`；前端源码内相对导入写 `.js` 扩展名（浏览器加载的是生成后的 js）。
- 文本文件统一 **UTF-8 无 BOM**；Node 源文件用 LF 即可；写入游戏 ini 的 CRLF 保真由 IniDocument 负责。

## 3. 目录与文件所有权（写作用域）

```
iniviewer\INI快速编辑器\
  package.json                  Lead
  启动.bat / 构建知识库.bat       Lead
  README.md                      Lead
  使用说明.md                    docs 负责人（Lead 交付前审校）
  开发上下文.md                  Lead
  docs\ARCH.md API.md KB-SCHEMA.md 验收清单.md   Lead/QA
  src\types.ts                  Lead（契约，改动先沟通）
  src\ini\**                    backend-ini
  src\services\**               backend-ini
  src\kb\**                     kb-schema
  src\db\**                     server-db
  src\server\**                 server-db
  src\app\**                    server-db（组装层）
  src\selftest.ts               backend-ini（核心自测入口）
  src\icon\**                   Lead（v2.2 PCX/CSF 编解码 + IconService）
  web\index.html web\css\** web\src\**        frontend
  tools\build-kb.mjs            kb-schema
  tools\build-web.mjs           frontend
  tools\run-tests.mjs           Lead
  data\raw\**（构建输入）        kb-schema
  data\kb\**（构建产物）         kb-schema
  data\userdata.db（运行时生成）  server-db
  tests\backend\** tests\kb\** tests\web\** tests\e2e\**  各自 + QA
  归档\v1.07-WinForms\**        只读，禁止修改
```

- 写文件优先用 `write` / `edit` 工具（不要用 PowerShell `Set-Content` 处理源码）。
- 只改自己作用域内的文件；需要改别人作用域时先通过 Lead 协调。
- 用共享任务板（team_task_*）登记/领取任务，完成时说明产物与验证命令。

## 4. 安全红线

- **只用副本测试**：单元/E2E 测试必须使用 `tests\` 下的 fixture（`--root` 指向副本目录），**绝不直接写 `<游戏根目录>\rulesmo.ini` / `artmo.ini`**。
- 程序真实写盘路径：两个 ini + `iniviewer\工具备份\` + 程序 `data\`；v2.2 图标工坊在用户点击保存时额外写游戏根散装 `.pcx` 与 `ra2md.csf`（写前备份、失败回滚）；v1.10「自建内容」删除自建图标/段时会按快照恢复旧图标/CSF/字段并移除注册行（写前备份），不修改 mix 包。
- 备份目录/原版备份目录是用户资产，测试一律指向临时目录。
- 不启动任何会改动游戏文件的进程；不加开机自启/服务；HTTP 只绑 `127.0.0.1`。

## 5. 代码约定

- 后端服务全部**纯函数/无 UI 依赖**，不 import `node:sqlite` 以外的存储细节（数据库仅在 `src/db`）；服务接收回调接口（如 `ChangeSink`）由 `src/app` 组装。
- 错误：服务层抛 `AppError`（`src/app/errors.ts`，server-db 提供）或返回结构化错误；HTTP 层统一转 `apiFail`。
- INI 解析：字节保真为最高优先级（UTF-8 优先、失败退 Latin-1；保留 CRLF/LF/末尾换行/注释/空行；`Save()` 用 Buffer 写回）。v1 `IniDocument.cs` 是行为参考。
- 键值编辑语义：`SetValue` 保留原行缩进与行尾注释；`RemoveKey` 删除整行；新增键追加到段内最后一个非空行后。
- 变更日志：7 列 `时间 / 文件 / 段 / 字段 / 旧值 / 新值 / 行号`，Tab 分隔，UTF-8，CRLF，追加到 `iniviewer\工具备份\变更日志.tsv`；同时写 SQLite。
- 所有面向用户的字符串用中文；代码标识符英文。

## 6. 构建 / 运行 / 测试

```bat
cd iniviewer\INI快速编辑器
node tools\build-kb.mjs            :: 重建结构化知识库 → data\kb\kb.json
node tools\build-web.mjs           :: 前端 TS → web\dist（服务启动时也会自动增量构建）
node src\server\main.ts --no-open  :: 启动本地服务（默认 http://127.0.0.1:721/，即 0721）
node tools\run-tests.mjs           :: 运行全部单元/集成测试
```

- 服务首次启动时若 `web\dist` 缺失/过期会自动构建（生产同样零构建）。
- `启动.bat` = 双击启动 → 起服务 → 自动开浏览器；控制台保留错误日志。
- E2E：`node tests/e2e/run-e2e.mjs`（QA 维护，启动临时端口 + fixture root）。

## 7. 集成接口（跨模块边界）

- `src/kb/knowledge.ts`（kb-schema）导出 `KnowledgeBase` 类：
  - `static async load(kbJsonPath: string, overrides: FieldOverride[]): Promise<KnowledgeBase>`
  - `field(scope,key): KbField | null`、`searchFields(q, filters)`、`byScope(scope)`、`allFields()`
  - `applicabilityFor(sectionType: string): ApplicabilityState`、`requiredMissing(keys: string[]): {key,note}[]`
  - `stats(...)` / `reviewQueue(filter)` / `applyPatch(scope,key,patch)`（纯内存合并；持久化由 server-db 的 SQLite repo 负责）。
- `src/services/*.ts`（backend-ini）导出各服务类，构造函数参数为依赖（文件路径、备份目录、回调），不得 import 数据库/HTTP。
- `src/db/repositories.ts`（server-db）提供 `SettingsRepo / UiStateRepo / StarsRepo / CreatedLinkRepo / CreatedIconRepo / FieldOverrideRepo / ReviewAuditRepo / ChangeLogRepo / BackupHistoryRepo / ImportHistoryRepo`；schema v4 含 `created_links`、`created_icons`。
- `src/app/context.ts`（server-db）创建 `AppContext`：加载 KB、两个 IniDocument、各服务、DB repos、必要索引，提供服务给 HTTP 层。
- `src/server/routes.ts`（server-db）按 `docs/API.md` 实现路由。
- 前端只依赖 API 契约 + `web/src/types.ts`。

## 8. 验收基线（v1.07 功能对齐）

搜索（中/英/注册名，类型筛选，星标置顶）｜字段四列（值/说明/缺省值）｜多标签编辑（≤12）｜变更预览｜保存全部（自动备份+日志）｜克隆（深度武器/精英武器/Image/UIName/对比差异）｜自建内容｜关联链接页｜字段词典维护（11 列补丁、导出导入）｜必填检查｜导入 INI / 回滚为原版｜星标持久化｜界面记忆｜设置游戏根目录/备份目录/保留份数。

v2 额外验收：结构化 Schema + 统计页 + 审核流程；SQLite 单一用户数据库；`工具备份\变更日志.tsv` 继续可被人工/agent 按旧格式追加。

v1.10 额外：克隆自动记录武器/弹头/抛射体挂载关系；「自建内容」多选成段级联删除（含注册行/挂载关系）；自建图标登记/关键词/删除回滚；导航顺序 编辑器→图标工坊→自建内容→…。

## 9. 交接与汇报

- 每人完成一个任务：更新共享任务状态 → `send_message` 给 lead，内容含「产物路径 / 已运行验证命令与结果 / 未完成或风险 / 需要 Lead 决策项」。
- 遇到接口冲突：以 `docs/API.md` + `src/types.ts` 为准；先通知 Lead，不要私自改契约。
- 轮次结束前保持代码可运行：`node tools/run-tests.mjs` 至少自身模块测试通过。
