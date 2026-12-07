# SPEC v7（程序版本 1.06）

本轮修复一个回归 bug + 表格交互改版 + 必填字段检查。仍严格 C# 5 + legacy csc；不改游戏 ini。

## 0. 需求

1. **BUG：回滚原版 ini 后，搜索仍能搜到 PHNT_NEW，但点不开。**
   根因：搜索结果来自内嵌知识库 `gen/sections.tsv`（生成于旧 ini），回滚只改了 ini 文件，知识库段索引未同步。
   **根治**：程序启动时按**当前实际 ini** 实时重建段索引（分类/行号/名称），搜索与浏览改用实时索引；知识库只用于字段说明/CSF 名称映射。另加「工具 → 重建段索引（按当前 ini）」菜单项。若实时索引段数与内嵌知识库不同，状态栏提示。
2. **表头交互改版**：去掉与排序箭头混淆的 ▼（小三角）及点击表头弹过滤的旧交互；改为：
   - 表头左键：排序（升 ▲ / 降 ▼ / 再点取消）——保留；
   - **表头右键菜单**：升序排列 / 降序排列 / 取消排序 / 复制本列内容；可分类列（类型、作用域等）在右键菜单中含「筛选…」多选子菜单（勾选即过滤，含全选/清空）；
   - **数据行右键菜单**：各表按需提供（见 §3）。
3. **必填字段检查**：主字段说明中明确"不能缺省/不能为空/条件性必须"的，在载入段时自动检查；缺失时界面警告（可点开查看明细），保存时再次警告确认。数据侧新增 `required` / `required_note` 两列（见 §1）。

## 1. 数据层（kb-data：tools/extract_kb.py / gen/*）

`gen/fields.tsv` 扩为 **11 列**（顺序固定）：
`scope key desc ref chapter default only_types exclude_types requires_jumpjet required required_note`

从 desc 解析 required（仅"明确的硬性要求"，建议性"不建议缺省"不算）：
- 含「不写时单位无法建造」→ `required=always`，note=「不写时单位无法建造」；
- 含「机场战机类单位不可缺省」→ `required=aircraft`，note=「机场战机不可缺省或为 none」；
- 含「Ammo 不为 none 时不可缺省」→ `required=ammo!=none`，note 同文；
- 含「不能为空否则弹窗」→ `required=always`，note=「不能为空，否则弹窗」；
- 其余（「不建议缺省」「默认…」「必须注册/必须两栖」等值要求或建议）→ required 留空，写进 report 的"未计入 required 的 必须/否则/缺省 条目及原因"。
自检：命中字段数与明细打印；旧 462 条内容不受影响；`Ammo` required=aircraft、`Reload` required=ammo!=none、`Owner` required=always（以实际 desc 为准）；自动收集条目 required 为空。
**并重新生成 gen/sections.tsv**（当前 rulesmo.ini 已回滚为原版）：应为 rulesmo 4744 + artmo 4538 = 9282、PANTHER 21135；kb_report 记录。

## 2. 核心层（kb-core）

1) `Knowledge.cs`：`FieldInfo` 增 `public string Required;`（always/aircraft/ammo!=none/""）与 `public string RequiredNote;`；Load 解析第 10/11 列（列数不足时为空，向后兼容）。
2) 新文件 `src/LiveSections.cs`（Lead 加入 build.py）：
```csharp
public static class LiveSectionIndex {
    // 按当前 IniDocument 实际内容重建段索引（分类算法与 tools/extract_kb.py 一致，需阅读该脚本移植）
    public static List<SectionInfo> Build(IniDocument rules, IniDocument art, KnowledgeBase kb);
    // 分类表：rulesmo 用 12 个注册表 → building/infantry/vehicle/aircraft/weapon/projectile/warhead/superweapon/animation(含 Particles/VoxelAnims？与 extract_kb.py 一致)/other/global；artmo 全部 art。
    // Line = 段头 1 基行号；名称：kb 中同 file+name 的 CnName/EnName/Label，无则空。
}
```
3) `SelfTest.cs` 增补：required 解析（真实数据 Ammo/Reload/Owner，若数据未就绪 SKIP）；LiveSectionIndex 在测试副本上 Build 段数 == 文件段数、连续两次结果一致、PHNT_NEW 不存在（当前 ini 已回滚）、PANTHER 行号与 sections.tsv 一致；分类抽查（PANTHER=vehicle、JagdPanther=weapon、art 段=art）。
4) 补丁机制兼容：`FieldPatch` 增 `Required`/`RequiredNote`；`TsvHeader` 扩为 11 列；Load 补丁时兼容旧 9 列文件（用户 `%APPDATA%` 下已有 9 列补丁，必须能读）；SavePatches/ExportAllTsv/ImportAllTsv 输出 11 列；旧 9 列导出/导入仍可解析。

## 3. 界面层

### 3.1 ListViewEx 改版（UI-A，`src/ui/ListViewEx.cs`）
- **删除**表头右侧 ▼ 箭头绘制、相关 P/Invoke 命中测试与旧过滤菜单；保留左键排序与 ▲/▼。
- 新增：
```csharp
public delegate void RowMenuBuilder(ListViewItem item, ToolStripItemCollection items);
public RowMenuBuilder RowMenuProvider { get; set; }   // 右键数据行时调用，由各表填充菜单项
```
  表头右键 → ContextMenuStrip：升序排列 / 降序排列 / 取消排序 / 复制本列内容；若该列已 AddFilterColumn：分隔线 +「筛选：」-> 子菜单（Checkable，多选项 + 全选/清空），勾选即时过滤。
  行右键：若有 RowMenuProvider 则构建菜单显示；无则显示默认（复制整行）。
- 保留 SetItems/AddFilterColumn/AddFilterColumn(fixed)/ApplyView/ClearFilters/SortBy/VisibleCount 原语义；排序后选中行尽量保持。

### 3.2 MainForm（UI-A）
- **实时段索引**：LoadAllData 末尾 `liveSections = LiveSectionIndex.Build(rulesDoc, artDoc, kb)`；PerformSearch / 自建段合并 / 类型过滤全部改用 `liveSections`（不再用 kb.Sections 作搜索列表）；若 `kb.SectionCount != liveSections.Count` 在状态栏加提示「知识库索引与当前 ini 不同步（X/Y 段），已按实时索引显示；建议重跑 tools\extract_kb.py」。菜单「工具」增「重建段索引（按当前 ini）」（重建 + PerformSearch + 状态提示）。
  验收：当前原版 ini 下搜索「PHNT_NEW」无结果；PANTHER 等正常可开；搜索结果数量与实时索引一致。
- **右键菜单应用**：
  - 搜索结果行：打开该段 / 复制注册名 / 复制中文名 / 复制英文名 / 复制整行 / 按此类型筛选（写入类型列筛选）；
  - 变更预览行：复制段名 / 复制字段名 / 复制整行 / 打开该段（能定位时）；
  - 关联链接 Outgoing/Incoming 行：跳转到目标 / 复制目标名 / 复制来源段 / 复制整行；
  - 字段词典行：编辑此字段说明… / 复制字段名 / 复制说明 / 按作用域筛选；
  - 表头右键：沿用 ListViewEx 默认（排序/复制列/筛选）。
- **必填检查**：MainForm 记录 `liveRequiredWarnings`；LoadSection 后与字段编辑/新增/删除后重算：
  - 规则：遍历 `kb.Fields` 中 `Required` 非空且对本段 scope/类型适用（IsApplicable）的字段：
    `always`：段内无该键或值为空 → 缺；
    `aircraft`：段 type==aircraft 且（无该键 或 值为空/none）→ 缺；
    `ammo!=none`：段内 `Ammo` 存在且值非空且非 none，而该字段无/空 → 缺；
    `RequiredNote` 用于说明。
  - 显示：段标题下方新增警告栏 `⚠ 缺少必填字段：N 项（点击查看详情）`（N 行时隐藏；点击 MessageBox 列表：字段名 + 说明）；状态栏同步提示。
  - 保存按钮：保存前若有缺失，弹 Warning YesNo「以下必填字段缺失，是否仍然保存？」列出清单（允许继续保存，但明确警告）。
- **帮助/关于** 更新 v1.06：实时索引/右键菜单/必填检查说明。

### 3.3 其它窗口（UI-B：CreatedForm / FieldDocManagerForm / CloneForm / FieldDocForm）
- 行右键菜单：
  - CreatedForm：打开该段 / 复制注册名 / 复制中文名 / 按类型筛选；
  - FieldDocManagerForm：编辑此字段说明… / 复制字段名 / 复制说明 / 按作用域筛选；
  - CloneForm 差异行：采用对比值… / 复制字段名 / 复制克隆值 / 复制对比值 / 按状态筛选；
  - FieldDocForm：无需行菜单；若该字段 `Required` 非空，在编辑页顶部显示只读提示「必填字段：…（说明）」。
- 表头右键菜单由 ListViewEx 自带；删除对旧 ▼ 过滤按钮的任何依赖。

## 4. Lead

- 版本 1.06（AppEnv.AppVersion、AssemblyInfo 1.0.6.0）。
- build.py 加 `LiveSections.cs`。
- 编译、selftest、GUI 自动化验收（含：原版 ini 搜索无 PHNT_NEW；表头右键菜单存在；行右键菜单项；必填缺失警告；PHNT_NEW 不出现）、说明书更新、清理、部署。

## 5. 验收

1. 数据：fields.tsv 11 列、2275 行、required 命中≥2（Ammo/Reload/Owner）；sections.tsv 9282/PANTHER 21135。
2. selftest 全 PASS（含 LiveSectionIndex、required、补丁 11 列兼容）。
3. GUI 自动化：搜索「PHNT_NEW」结果 0；搜索 PANTHER 有结果；`lvResults` 表头右键菜单项含「筛选」；搜索结果行右键含「打开该段」；载入缺 Owner 的测试段/构造场景 → 警告栏可见且计数>0（若无真实缺字段段，可在临时副本中删除 `Owner=` 行构造测试）；保存路径弹警告（自动化仅验证清单非空）。
4. `--smoke` 通过；游戏 ini 未被测试改动。
