# 心灵终结 INI 快速编辑器 v1.10

《心灵终结 3.3.6》的 `rulesmo.ini` / `artmo.ini` 查阅与修改工具（v1.10；本地 Node 服务 + 浏览器界面，零第三方依赖）。

`License: MIT` · `Node.js >= 24` · `Windows 10/11` · 仅监听 `127.0.0.1`

> **非官方同人工具声明**：本项目是玩家自制的第三方工具，与 Electronic Arts、Westwood Studios、《命令与征服》系列以及《心灵终结》（Mental Omega）制作组均无隶属、合作或授权关系。项目**不包含**任何游戏本体文件、地图、`.mix`、原版 `rulesmo.ini` / `artmo.ini`、`ra2md.csf`、PCX 素材，也不包含游戏破解内容。使用前请自备合法游戏与 INI 文件，并遵守其许可与社区规则。

## 功能

| 模块 | 能力 |
| --- | --- |
| 搜索 | 注册名 / 中文名 / 英文名 / 部分匹配，类型筛选，星标置顶；基于当前 ini 实时索引 |
| 编辑 | 多标签（≤12）、字段值编辑、变更预览、必填检查、字段表（值/说明/缺省值/类型/适用/依赖/释义来源），列宽与表格高度可拖动记忆 |
| 保存 | 保存前自动备份到 `iniviewer\工具备份\`、追加 `变更日志.tsv`；外部改动冲突检测 |
| 克隆 | 复制单位/建筑/武器…，深度克隆武器/弹头/抛射体、精英武器、对比差异 |
| 自建内容 | 自建段 + 自建图标集中管理；按建筑/载具/步兵/飞行器分组；克隆自动记录武器/弹头/抛射体挂载关系；多选成段删除（级联子段/注册行/挂载关系，自动备份）与自建图标删除回滚 |
| 关联 | 引用索引：字段 → 目标段（outgoing / incoming）可互相跳转 |
| 知识库 | 结构化 Schema：字段值类型、可信度、来源、依赖关系 + 统一要求（非必填 / X类必填 / 依赖性必填 / X类禁填）；自动统计 + 人工审核队列 |
| 图标工坊 | 浏览 631 个缩略图；导入 PNG/JPG/WebP/GIF → 60×48 像素化重绘；可叠加任意名称文字（游戏同款点阵字体 + 半透明黑条/渐变/阴影）与精英角标，自动生成普通图 + 精英化图（AltCameoPCX）→ 保存写 PCX + ra2md.csf + artmo/rulesmo（自动创建 ART 段、写前备份） |
| 备份 | 手动备份、备份列表、导入 INI、回滚为官方原版 |
| 数据 | SQLite 统一存放用户数据：设置、界面记忆、星标、字段覆盖、审核记录、变更日志镜像、备份历史 |

## 快速开始

1. 确认已安装 **Node.js 24+**（`node --version`）。
2. 双击 `启动.bat`。程序会自动探测游戏根目录（即包含 `rulesmo.ini`、`artmo.ini` 的目录）；若探测失败，在「设置」里手动指定。
3. **首次使用图标工坊前，先导入字体与角标素材**：进入「图标工坊 → 字体与角标素材」，分别选择中文点阵字体、英文点阵字体、精英角标三个文件导入（获取方式与授权提示见下文「开源与分发边界」）。不导入时图标工坊的文字/角标预览不可用，其余功能不受影响。
4. 浏览器打开后，保持命令行窗口不要关闭，然后在浏览器窗口内：搜索需要修改的内容 → 双击结果打开标签 → 修改字段 → 「保存全部修改」写入内存。

命令行方式：

```bat
cd iniviewer\INI快速编辑器
node src\server\main.ts                    :: 默认 127.0.0.1:721（0721），自动开浏览器
node src\server\main.ts --root "<游戏根目录>" --port 721
node src\server\main.ts --no-open          :: 不自动开浏览器
```

> 知识库（字段说明/统计/审核）需要本地构建：仓库不附带由游戏 ini 与社区教程衍生的数据。参见 [data/README.md](data/README.md) 与 `node tools\build-kb.mjs --root "<游戏根目录>"`；未构建时程序会降级为空知识库，编辑功能正常。

## 目录说明

```
INI快速编辑器\
  启动.bat / 构建知识库.bat    启动与知识库重建入口
  LICENSE                      MIT 许可证（仅覆盖本项目原创代码与文档）
  NOTICE.md                    许可证范围说明（第三方素材/游戏数据/教程不在 MIT 范围内）
  README.md / CONTRIBUTING.md / SECURITY.md
  .gitignore / .gitattributes  仓库忽略规则与换行/二进制属性
  使用说明.md                  用户手册
  开发上下文.md                开发者上下文（架构/接口/约定）
  docs\                        架构、API、Schema、图标/CSF 分析、第三方声明、开源清单
  src\                         后端 TypeScript（Node 直接运行，无需编译）
    ini\ services\             独立服务层：解析/字节保真/备份/日志/克隆/引用/导入
    icon\                      PCX/CSF 编解码 + 图标工坊服务（含自建图标登记/回滚）
    kb\                        结构化知识库（Schema/推断/统计/审核）
    db\                        SQLite 数据层
    server\                    HTTP 服务与路由
    app\                       应用组装
  web\                         前端（HTML/CSS/TypeScript，构建脚本零依赖）
    public\                    静态资源目录（字体/角标素材不入库，需本地导入）
  data\                        运行时数据目录（游戏衍生的 raw/kb 与用户 DB 不入库，说明见 data\README.md）
  tests\                       单元/集成/E2E 测试（合成 fixture；真实游戏数据副本不入库）
  归档\v1.07-WinForms\          旧版程序、说明与源码（只读保留；exe 与 gen 数据不入库）
```

## 开源与分发边界

本仓库原创代码以 MIT 发布；第三方素材与游戏/教程衍生数据**不随仓库分发**。

### 1. 代码许可

- 本项目原创源代码与文档采用 **MIT License**（见 [LICENSE](LICENSE)），版权行为 `Copyright (c) 2026 MO IniViewer contributors`；许可范围与例外见 [NOTICE.md](NOTICE.md)。
- MIT 许可证**仅覆盖本项目原创代码与文档**；第三方字体、角标图片、游戏数据、社区教程内容不在授权范围内。
- 本项目为玩家自制的非官方工具，与 EA / Westwood / 心灵终结制作组无隶属关系；游戏本体与游戏素材的版权归各自权利人。

### 2. 第三方字体与角标（不随仓库分发）

图标工坊的名称文字与精英角标依赖以下第三方素材。它们因授权原因**不进入公开仓库**（`.gitignore` 已排除 `web/public/fonts/*.bdf` 与 `web/public/raiting-sign.png`）：

| 素材 | 文件 | 来源 / 授权 |
| --- | --- | --- |
| Zpix（最像素）中文点阵字体 | `zpix-9.bdf` | © SolidZORO，个人/教育项目免费，**商业用途需向作者购买授权**，禁止修改/反编译/转售/拆分 |
| Bavaria Regular 英文点阵字体 | `zpix-8.bdf` | © 2005 Michael Schmidt（style-force.net），由 ra2-cameo-gen 转换为 BDF；**授权条款不明，再分发前请自行确认** |
| 精英角标图片 | `raiting-sign.png` | 来自 `iamapig120/ra2-cameo-gen`（**AGPL-3.0**），可能涉及游戏美术素材版权 |

- 上游仓库：<https://github.com/iamapig120/ra2-cameo-gen>
- 三个文件在上游仓库中的路径：`public/zpix-9.bdf`、`public/zpix-8.bdf`、`public/raiting-sign.png`
- **首次运行导入方式**：启动程序 → 「图标工坊」→「字体与角标素材」→ 对应条目点「选择并导入」。导入后的文件存放于本地 `data/user-assets/cameo/`（运行时通过 `GET /api/cameo-assets/:kind` 读取），不会写入游戏目录，也不会被提交到仓库。
- **授权提示**：请仅在你获得相应授权的前提下下载/使用这些素材；如将本项目用于商业用途，Zpix 字体需另行取得作者授权，Bavaria 字体与角标图片的授权/版权请自行确认。删除本地素材不会影响本工具的编辑、克隆、备份等核心功能。

### 3. 游戏数据与知识库（不随仓库分发）

- 由游戏 ini / CSF 解析得到的 `data/raw/`、`data/kb/`、构建报告，以及 `iniviewer\原版ini文件备份\`（官方原版 ini 备份）均**不随仓库分发**，也不会被自动上传。
- 知识库需要用户自备游戏文件后**本地构建**：`node tools\build-kb.mjs --root "<游戏根目录>"`；构建输入与产物的说明见 [data/README.md](data/README.md)。
- 未构建知识库时，程序会提示并降级为空知识库：搜索、编辑、克隆、备份等核心功能仍可使用，仅字段说明/统计/审核相关功能受限。

### 4. 社区教程内容（第三方贡献声明）

- 本项目的知识库字段说明等内容，部分整理自互联网社区公开发布的 **若干教程文本**（原始 txt 由项目使用者提供，作者佚名/未署名），合并为本地《心灵终结 3.3.6 ini 修改总纲》。
- 这些教程内容**非本项目原创**，本项目不主张其版权，也**不对其授予 MIT 许可**；原始文本及衍生说明不随公开仓库分发。
- 内容仅供学习交流，如原作者希望署名、更正或删除相关内容，请通过仓库 Issue 联系，我们会尽快处理。

### 5. Git 准备与发布

- 仓库初始化、远程地址配置、提交与上传由维护者**手动执行**；本仓库不包含任何远程地址、账号、token 或 SSH 凭据。
- `.gitignore` 与 `.gitattributes` 已按上述边界配置；上传前检查清单见 [docs/OPEN-SOURCE.md](docs/OPEN-SOURCE.md)。

> 第三方资源的完整来源、授权与免责说明见 [docs/THIRD-PARTY.md](docs/THIRD-PARTY.md)。本说明为工程与合规整理，不构成法律意见。

## 数据与安全

- 只写两个 ini（保存操作）+ `iniviewer\工具备份\`（备份与日志）+ 本程序 `data\`；图标工坊在用户点保存时会写游戏根散装 `.pcx`、`ra2md.csf` 与两个 ini（全部写前备份），不改 mix 包。
- 任何写盘前自动备份；`iniviewer\工具备份\变更日志.tsv` 保持 v1 的 7 列格式，人工/脚本仍可追加。
- 游戏目录、备份目录、官方原版备份目录均可配置；原版备份位于 `iniviewer\原版ini文件备份\`。
- HTTP 服务**只监听 `127.0.0.1`**，默认端口 721；不联网、无遥测、不上传任何数据。
- 用户数据（设置、星标、审核记录等）保存在本地 `data/userdata.db`，不会随仓库或发布包分发。

## 开发与测试

```bat
node tools\build-kb.mjs     :: 重建结构化知识库 → data\kb\kb.json（需要本地游戏 ini 与 data\raw 输入）
node tools\build-web.mjs    :: 前端 TS → web\dist（服务启动时自动执行）
node tools\run-tests.mjs    :: 运行全部单元/集成测试
node src\selftest.ts        :: 后端控制台自测
```

测试使用 `tests\` 下的合成 fixture，不需要真实游戏文件；E2E 如需真实结构副本，用 `tests\e2e\setup-fixture.mjs` 在临时目录生成，**不会写入真实游戏文件**。

贡献前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)；安全问题请按 [SECURITY.md](SECURITY.md) 反馈。

详见 `开发上下文.md`、[docs/ARCH.md](docs/ARCH.md)、[docs/API.md](docs/API.md)、[docs/KB-SCHEMA.md](docs/KB-SCHEMA.md)。

## 已知限制

- 仅支持 Windows 10/11 + Node.js 24+；使用 Node 自带的 SQLite 与 TypeScript 类型擦除，无需 npm 安装。
- 知识库功能需要用户自备游戏文件与教程来源并本地构建；仓库不提供现成知识库。
- 不修改 `.mix` 包；不提供 ini 语法校验；不做游戏内实机验证，改动效果需进游戏确认。
- 字体/角标素材需首次手动导入，未导入时图标工坊的对应预览不可用。
- 本项目完全由DeepSeek-v4.1-flash-1017开发，未进行可用性测试，建议用户通过AGENTs解决安装问题。另外，十分推荐使用AGENTs代为编写ini段落。

## 许可证

本项目原创代码与文档以 [MIT License](LICENSE) 发布；许可范围与例外见 [NOTICE.md](NOTICE.md)。第三方字体、角标、游戏数据与社区教程内容不在此许可范围内，亦不随仓库分发，详见 [docs/THIRD-PARTY.md](docs/THIRD-PARTY.md)。
