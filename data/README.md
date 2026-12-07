# data 目录说明

本目录是程序的**运行时数据目录**。按开源方案 B，下列内容**不随公开仓库分发**，由使用者在本机自行生成/提供：

| 路径 | 内容 | 是否入仓库 | 说明 |
| --- | --- | --- | --- |
| `data/raw/` | 知识库构建输入（`fields.tsv`、`sections.tsv`、`kb_report-v1.txt`） | 否 | 由游戏 ini 与社区教程整理而来，涉及第三方内容；`.gitignore` 已排除 |
| `data/kb/` | 知识库构建产物（`kb.json`、`stats.json`、报告） | 否 | 由本地游戏文件生成，约 4.5 MB；`.gitignore` 已排除 |
| `data/kb-build/` | 知识库构建中间产物 | 否 | 生成物 |
| `data/userdata.db` | 用户数据（设置、界面记忆、星标、字段覆盖、审核记录、变更日志镜像、备份历史） | 否 | 首次启动自动创建；**含个人使用数据，禁止提交** |
| `data/user-assets/` | 图标工坊导入的字体/角标素材 | 否 | 通过「图标工坊 → 字体与角标素材」导入；授权见 `docs/THIRD-PARTY.md` |
| `data/README.md` | 本说明 | 是 | 保留在仓库中 |

## 如何构建知识库

知识库把「字段说明 / 值类型 / 依赖关系 / 统一要求」与当前 ini 关联起来。它需要两部分本地输入：

1. **游戏 ini 文件**：`rulesmo.ini`、`artmo.ini`（在你自己的《心灵终结 3.3.6》游戏根目录）；
2. **构建输入表**：`data/raw/fields.tsv`、`data/raw/sections.tsv`（由教程/游戏数据整理，公开仓库不提供）。

准备好本地输入后运行：

```bat
cd iniviewer\INI快速编辑器
node tools\build-kb.mjs --root "<游戏根目录>" --out data\kb
```

脚本会读取 `data\raw\*.tsv` 并扫描游戏根目录的 ini，生成 `data\kb\kb.json`、`stats.json` 与构建报告。

## 没有知识库时会怎样

程序启动时会检测 `data\kb\kb.json`：不存在时给出可读提示并**降级为空知识库**。搜索、编辑、克隆、备份、图标工坊等核心功能仍可用，仅字段说明/统计/审核相关功能受限。

## 安全提示

- 构建脚本只读取游戏 ini，不写入；`--root` 指向你的游戏目录即可。
- 不要把 `data/userdata.db`、`data/user-assets/`、`data/raw/`、`data/kb/` 提交到公开仓库（`.gitignore` 已默认排除）。
