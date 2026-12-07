# 开源自备说明（方案 B）

本仓库采用**方案 B**：**原创代码与文档以 MIT 发布**；第三方素材、游戏衍生数据与社区教程内容**不随仓库分发**，由使用者在本机自备。

本文件说明：仓库包含什么、排除什么、如何准备使用环境、许可兼容性、以及上传前的检查清单。

## 1. 仓库包含什么

| 类别 | 内容 | 许可 |
| --- | --- | --- |
| 原创代码 | `src/`（后端）、`web/src/`（前端）、`tools/`（构建/测试脚本）、`tests/`（合成 fixture） | MIT |
| 原创文档 | `README.md`、`使用说明.md`、`开发上下文.md`、`CONTRIBUTING.md`、`SECURITY.md`、`docs/`（架构/API/Schema/验收/本说明）、`data/README.md` | MIT |
| 项目配置 | `package.json`、`.gitignore`、`.gitattributes`、`LICENSE`、`启动.bat`、`构建知识库.bat` | MIT |
| 归档旧版 | `归档/v1.07-WinForms/` 的源码/说明（exe 与 `gen/` 生成数据不入库） | 同本项目（历史产物） |

## 2. 仓库明确排除什么（`.gitignore` 已配置）

### 2.1 第三方字体与角标（无再分发授权）

| 文件 | 上游 | 授权状态 |
| --- | --- | --- |
| `web/public/fonts/zpix-9.bdf` | Zpix（SolidZORO） | 个人/教育免费，商业需授权；禁止修改/转售 |
| `web/public/fonts/zpix-8.bdf` | Bavaria Regular（Michael Schmidt） | **授权条款不明**，再分发前需自行确认 |
| `web/public/raiting-sign.png` | ra2-cameo-gen（AGPL-3.0） | 仓库整体 AGPL-3.0，可能含游戏美术素材 |
| `data/user-assets/**` | 用户本地导入的素材 | 随导入文件各自的授权 |

- 使用方式：首次运行后在「图标工坊 → 字体与角标素材」从本地选择文件导入；导入后存放在本地 `data/user-assets/cameo/`（运行时通过 `GET /api/cameo-assets/:kind` 读取），不会写入游戏目录，也不会提交到仓库。
- 详见 [THIRD-PARTY.md](THIRD-PARTY.md)。

### 2.2 游戏衍生数据

| 路径 | 内容 | 处理 |
| --- | --- | --- |
| `data/raw/` | 知识库构建输入（`fields.tsv`、`sections.tsv`、`kb_report-v1.txt`） | 由游戏 ini/教程整理，不入库 |
| `data/kb/`、`data/kb-build/`、`data/build-report.md` | 知识库构建产物 | 约 4.5 MB，不入库 |
| `iniviewer\原版ini文件备份\` | 官方原版 ini 备份 | 不入库 |
| `iniviewer\工具备份\` | 保存前自动备份与变更日志 | 不入库 |
| `iniviewer\缩略图资源\`、`战役注册表\`、`_work\`、`缩略图与CSF-说明.md` | 游戏素材与工作文件 | 不入库 |

### 2.3 社区教程内容

- `教程内容/`（原始 6 份 txt 与合并总纲）：**非本项目原创、无明确许可证、作者佚名**；不入库，也不授予 MIT。
- 由教程派生的知识库字段说明（`data/raw/fields.tsv` 等）：同样不入库。
- 详见 [THIRD-PARTY.md](THIRD-PARTY.md) 第 4 节。

### 2.4 用户数据与生成物

- `data/userdata.db*`：本地设置/星标/审核记录/变更日志镜像/备份历史，**禁止提交**。
- `web/dist/`：前端构建产物（`node tools\build-web.mjs` 生成），不入库。
- `tests/tmp-*`、`tests/e2e/fixture*`、`*.log`、`Thumbs.db`、`.DS_Store`、`node_modules/`、`.env*`、密钥/token 文件：不入库。

## 3. 使用者如何准备环境

```bat
:: 1) 安装 Node.js 24+，确认 node --version
:: 2) 启动（首次会自动探测游戏根目录，失败则在「设置」里指定）
启动.bat

:: 3) 若需要知识库（字段说明/统计/审核）：自备游戏 ini 与 data\raw\*.tsv 后本地构建
node tools\build-kb.mjs --root "<游戏根目录>" --out data\kb

:: 4) 图标工坊：使用前在「图标工坊 → 字体与角标素材」导入字体与角标
```

- 未导入字体/角标：图标工坊的文字/角标预览不可用，其余功能正常。
- 未构建知识库：程序提示并降级为空知识库，编辑/克隆/备份等核心功能正常。
- 没有 `data/raw/*.tsv` 时无法重建知识库；这些输入表本身也不随仓库分发。

## 4. 许可兼容性

- **本项目原创代码/文档**：MIT（见 [LICENSE](../LICENSE)）。MIT 仅覆盖原创部分，**不覆盖**第三方字体、角标、游戏数据与社区教程。
- **ra2-cameo-gen（AGPL-3.0）**：其字体/角标文件与源码不入库。本项目参考其文字渲染规则并独立实现，未直接复制源码；如将来分发其内容或认定为衍生作品，需遵守 AGPL-3.0。
- **bdfjs（MPL-2.0）**：仅作为 BDF 解析/绘制语义的算法参考，未拷贝源码文件，MPL 不适用于本项目原创代码。
- **Zpix / Bavaria**：授权见上表；商业用途需自行取得授权，Bavaria 授权不明需自行确认。
- **社区教程**：作者佚名、无许可证；不主张版权、不授予 MIT、不分发；原作者可联系署名/更正/删除。
- **游戏素材**：版权归各自权利人，本项目不分发。

## 5. 上传前检查清单（维护者手动执行）

- [ ] `LICENSE` 存在且为 MIT，版权行与仓库信息一致。
- [ ] `package.json` 无 `private`、`license` 为 `MIT`、`version` 未变动（1.10.0）。
- [ ] `git status` 中不含：`.bdf`、`raiting-sign.png`、`*.ini`、`*.csf`、`*.pcx`、`*.mix`、`*.db`、`data/raw/`、`data/kb/`、`教程内容/`、`原版ini文件备份/`、`工具备份/`、`web/dist/`、`缩略图资源/`、`战役注册表/`、`_work/`、日志与临时文件。
- [ ] 全文搜索确认无真实绝对路径、用户名、计算机名、邮箱、token（占位符如 `<游戏根目录>`、`<用户名>` 除外）。
- [ ] `docs/THIRD-PARTY.md` 与 `README.md` 的“开源与分发边界”章节一致。
- [ ] 未配置远程地址（`git remote -v` 为空）、无凭据/密钥文件。
- [ ] `node tools\run-tests.mjs` 通过；`node tools\build-web.mjs` 可重建前端。
- [ ] 仓库体积合理（干净克隆约 2 MB 量级，不含 `归档` 的 exe/gen 数据）。

## 6. 发布与协作

- 仓库初始化、远程地址配置、提交与上传由维护者**手动**执行；本仓库不包含任何远程地址、账号、token 或 SSH 凭据。
- 贡献流程见 [CONTRIBUTING.md](../CONTRIBUTING.md)；安全问题见 [SECURITY.md](../SECURITY.md)。
- 本项目为**非官方同人工具**，与 EA / Westwood / 心灵终结制作组无隶属关系；请遵守游戏与 mod 的社区规则。
