# 贡献指南（CONTRIBUTING）

感谢你关注《心灵终结 INI 快速编辑器》。本项目是本地运行的零依赖 Node.js 工具，欢迎提交 Issue 与 Pull Request。

## 一、可以贡献什么

- **Bug 报告**：附复现步骤、Node.js 版本、Windows 版本、相关日志或截图；不要附真实游戏文件。
- **功能建议**：说明使用场景与预期行为，优先讨论后再实现。
- **代码**：后端 `src/`、前端 `web/`、构建脚本 `tools/`、测试 `tests/`、文档 `docs/`。
- **文档**：使用说明、架构文档、第三方声明、排版纠错。
- **字段说明/知识库**：只能以你**有权贡献**的内容提交，并在 PR 中说明来源与授权（见第五节）。

## 二、开发环境与代码风格

- **运行环境**：Windows 10/11 + **Node.js 24+**。项目零第三方运行时依赖，**不要新增 npm 依赖**（不引入框架、CDN、构建工具链）。
- **后端**：TypeScript 由 Node 24 的类型擦除直接运行，无需编译；不要使用需要额外转译的语法/装饰器。
- **前端**：原生 HTML/CSS/TypeScript（DOM API），禁止引入任何第三方库或框架。
- **模块与命名**：沿用现有目录结构与命名（`src/services`、`src/icon`、`web/src/views` 等）；新模块保持单一职责、可注入依赖，服务层不要 `import node:sqlite` / `node:http`。
- **编码**：UTF-8 无 BOM；源码默认 LF；Windows 批处理与 `*.ini` / `*.tsv` 用 CRLF（见 `.gitattributes`）。
- **风格**：跟随现有代码（2 空格缩进、单引号、显式类型、中文注释/错误文案）；改动尽量小而聚焦。

## 三、测试命令

```bat
node tools\build-web.mjs         :: 前端构建
node tools\run-tests.mjs         :: 单元/集成测试
node src\selftest.ts             :: 后端自测
node tests\e2e\acceptance.mjs    :: 端到端验收（fixture 副本）
```

- 测试必须使用 `tests\` 下的合成 fixture 或 `tests\e2e\setup-fixture.mjs` 生成的临时副本，**绝不写入真实游戏目录**。
- 提交 PR 前请确保上述命令通过，并在 PR 描述中贴出关键结果。

## 四、禁止提交的内容

以下内容**不得**出现在提交中（`.gitignore` 已默认排除，请勿强制 `git add -f`）：

- **游戏数据**：`rulesmo.ini` / `artmo.ini` / `ra2md.csf` / PCX / `.mix` / 地图，以及由它们衍生的 `data/raw/`、`data/kb/`、备份。
- **第三方字体与角标**：`web/public/fonts/*.bdf`、`web/public/raiting-sign.png`（均为开发机 legacy 副本）、`data/user-assets/cameo/`（用户导入目录）。
- **社区教程文本**及其派生的字段说明（`教程内容/`、`data/raw/fields.tsv` 等）。
- **用户数据**：`data/userdata.db*` 及任何设置/星标/审核记录。
- **个人信息**：真实绝对路径（如游戏安装目录、用户目录）、计算机名、用户名、邮箱、token、密钥、日志中的敏感路径。
- **生成物与临时文件**：`web/dist/`、`tests/tmp-*`、`tests/e2e/fixture*`、`*.log`、`Thumbs.db`、`.DS_Store`、`.env*`。

文档与示例中的路径请使用占位符，如 `<游戏根目录>`、`<用户名>`。

## 五、Pull Request 说明与授权

- PR 描述请写清：**改了什么、为什么改、如何测试**；涉及文档/素材的，说明**来源与授权**。
- 提交的代码默认按本项目 [MIT License](LICENSE) 授权；请勿提交你无权再许可的代码或内容。
- 社区教程/字段说明只有在能说明合法来源与授权时才可提交；否则请勿包含在 PR 中。
- 涉及第三方资源（字体、角标、游戏数据）的改动，需同步更新 [docs/THIRD-PARTY.md](docs/THIRD-PARTY.md)。
- 请保持提交历史清晰；不要提交与改动无关的格式化/换行全文改写。

## 六、行为与安全

- 讨论保持友善、就事论事；不发布破解、外挂、绕过游戏许可或侵犯版权的内容。
- 安全问题请勿在公开 Issue 中披露细节，按 [SECURITY.md](SECURITY.md) 处理。
- 本项目为非官方同人工具，与 EA / Westwood / 心灵终结制作组无隶属关系；请尊重游戏与 mod 的社区规则。

## 七、许可

提交即表示你同意你的贡献按 [MIT License](LICENSE) 授权（仅覆盖代码与文档；第三方素材边界见 [docs/THIRD-PARTY.md](docs/THIRD-PARTY.md)）。
