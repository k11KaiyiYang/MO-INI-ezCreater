# SPEC v8（程序版本 1.07）

本轮 5 个功能。严格 C# 5 + legacy csc；不改游戏 ini（除"导入"功能由用户在 UI 中主动确认后执行）。

## 0. 需求

1. **工具栏新增「导入 INI…」**：选择任意 ini 文件（默认打开 `工具备份` 目录），导入并把对应文件回滚为该版本。
2. **星标**：左侧搜索结果表格右键菜单增加「星标 / 取消星标」，被星标单位默认置顶显示，重启后保留。
3. **显示类型多选**：搜索框右侧的"类型"下拉改为**勾选式多选**下拉，控制左侧表格显示哪些类型。
4. **多标签字段编辑**：字段编辑页以标签页形式同时打开多个段（标签标题 `[注册名] · 中文名`），可切换/关闭。
5. **界面记忆**：记住主窗口位置/大小/最大化、分栏宽度、列宽、显示类型勾选、当前标签等，下次按原样打开。

## 1. 核心层（kb-core）：新建 `src/AppState.cs`（WinForms 无关、selftest 可测）

```csharp
// 1) 星标
public static class StarStore {
    public static string FilePath;            // 默认 %APPDATA%\INI快速编辑器\星标.tsv；可改（测试用）
    public static int Count { get; }
    public static void Load();                // 文件不存在=空；容错跳过坏行
    public static bool IsStarred(string file, string section);   // file: rulesmo/artmo，name 不区分大小写
    public static bool Toggle(string file, string section);      // 切换并立即 Save()；返回切换后是否星标
    public static void Save();                // UTF-8 无 BOM，每行 "file\tname"，按添加顺序
}

// 2) 界面状态（键值对持久化）
public static class UiStateStore {
    public static string FilePath;            // 默认 %APPDATA%\INI快速编辑器\ui_state.ini
    public static void Load();
    public static string Get(string key, string def);
    public static int GetInt(string key, int def);
    public static void Set(string key, string value);
    public static void Save();                // UTF-8 无 BOM，"key=value" 行（值内的 \r\n 替换为空格）
}

// 3) INI 导入/回滚
public class IniImportInfo {
    public string Path; public long Size; public int Lines; public int Sections;
    public string Sha256; public string DetectedTarget;   // rulesmo / artmo / ""
}
public static class IniImportService {
    public static IniImportInfo Inspect(string file, out string error);   // 读取并解析；失败 error 非空返回 null
    public static string DetectTarget(string file, IniImportInfo info);  // 文件名含 rulesmo/artmo 优先；否则内容特征：
        // rulesmo 特征：含 [InfantryTypes]/[VehicleTypes]/[BuildingTypes]/[AircraftTypes]/[WeaponTypes] 任一
        // artmo 特征：含 [AudioVisual] 或 大量 [xxx] 无注册表；都无 → ""
    public static bool Import(string sourceFile, string targetIniPath, string backupDir, string changelogPath, out string message);
        // 1) 校验 source 可解析；2) 若 source 与 target 同一路径 → 拒绝；
        // 3) 当前 target 存在则复制到 backupDir\yyyyMMdd-HHmmss-fff-导入前_<target文件名>；
        // 4) File.Copy(source, target, true)；
        // 5) 追加变更日志 7 列：时间 \t 目标文件名 \t (整文件) \t 导入 INI \t 原内容 \t 来源=source路径 \t -
        // 6) message 返回摘要（目标、来源、备份位置、行数/段数）
}
```
`SelfTest.cs` 增补：StarStore 空文件/切换/持久化/大小写；UiStateStore 读写信道/特殊字符/GetInt；IniImportService Inspect（真实 ini 副本的行数段数）、DetectTarget（备份文件识别）、Import 成功（目标被替换、导入前备份存在且内容为旧值、日志追加）、拒绝同路径/坏文件。全部用 `build/testdata` 下临时目录。

## 2. UI 通用（UI-B）：新建 `src/ui/FormStateHelper.cs`（加入 build.py UI_FILES）

```csharp
public static class FormStateHelper {
    public static void ApplyBounds(Form form, string key);   // 从 UiStateStore 读 key+".Bounds"/key+".Maximized"；
        // 校验矩形与某屏幕工作区相交且宽高≥各窗口 MinimumSize，否则忽略；最大化时设置 WindowState
    public static void SaveBounds(Form form, string key);    // Normal 存 Bounds；Maximized 存 RestoreBounds + Maximized=1
}
```
在 `CloneForm`、`FieldDocManagerForm`、`FieldDocForm`、`CreatedForm`、`ImportIniForm` 构造末尾调用 `ApplyBounds(this, "CloneForm")` 等；FormClosing/FormClosed 时 `SaveBounds`。主窗口由 MainForm 自己实现（见 §3.5）。

## 3. UI-A：`src/ui/MainForm.cs`

### 3.1 工具栏「导入 INI…」
- 工具栏新增按钮「导入 INI…」（图标可省略，位置在克隆按钮后）。
- 点击：`if (ImportIniForm.Run(this, out msg)) { LoadAllData(); PerformSearch(); 状态栏提示 msg; }`；取消则无操作。
- 导入过程中/成功后显示 MessageBox 摘要（行数、段数、备份位置）。

### 3.2 星标
- 启动时 `StarStore.Load()`。
- 搜索结果行右键菜单追加：`★ 星标此单位` / `☆ 取消星标`（内部：`StarStore.Toggle(info.File, info.Name)`）。
- 显示：星标行在「类型」单元格前加 `★ `（如 `★载具`）；工具提示加「已星标」。
- 排序：搜索结果构建时**星标行置顶**（组内保持原顺序），其余行照常；用户点击表头排序时允许排序覆盖（"默认置顶"）。
- 切换后刷新列表并保持当前筛选/排序状态；重启后仍在。

### 3.3 显示类型多选下拉
- 移除/替换搜索框右侧现有单选「类型」ComboBox，改为自绘多选下拉（Button + 下拉菜单内 CheckedListBox，项：建筑/步兵/载具/飞行器/武器/抛射体/弹头/超武/动画/模型/全局/其他，含「全选」「清空」按钮）。
- 按钮文字：`显示类型：全部 ▼` / `显示类型：3 项 ▼`。
- 仅显示勾选类型的段（与搜索文本过滤叠加）；搜索/星标/自建标记照常。
- 勾选状态写入 UiStateStore（键 `Main.TypeFilter`，英文类型 id 逗号分隔；空=全部）。
- 若全部取消，列表为空并状态栏提示「未选择任何显示类型」。

### 3.4 多标签字段编辑
- 「字段编辑」页结构调整：保留顶部 `lblSectionTitle`（改为显示当前标签信息）+ 工具栏（字段筛选/新增/删除/撤销/编辑说明/关闭标签），下方用 `TabControl tabEditors`（Dock=Fill）替换原单 `dgvFields`；每个 TabPage 内放独立的 `DataGridView`（同一套列定义）+ 无额外内边距。
- 每个标签状态：`EditorTab { SectionInfo Info; IniSection Sec; IniDocument Doc; List<RowData> Rows; DataGridView Grid; string FilterText; }`。
- 标签标题：`[注册名] · 中文名`（无中文名则 `[注册名]`），ToolTip=文件/行号。
- 打开规则：`LoadSection(info)` → 已打开则激活对应标签（不重复）；未打开则新建标签（若当前仅有空白占位标签则复用）；最多 **12** 个标签，超出提示。
- 关闭：标签右键菜单（关闭/关闭其他/全部关闭）+ 工具栏「关闭当前标签」按钮；最后一个关闭后显示占位标签（无段）。
- 切换标签：保存/恢复该标签的字段筛选文本与排序状态；刷新原始文本页、关联链接页、变更列表、必填警告、状态栏；表格编辑仍写回全局文档（保存逻辑不变）。
- 删除字段/新增字段/撤销/编辑说明等按钮作用于当前标签。
- 快捷键 Ctrl+W 关闭当前标签。

### 3.5 界面记忆
- MainForm 关闭时（FormClosing）保存到 UiStateStore：
  `Main.Bounds`（x,y,w,h）、`Main.Maximized`（0/1）、`Main.Split`（splitMain.SplitterDistance）、`Main.GridColumns`（字段编辑表格列宽 csv，如 `190,320,400,160`）、`Main.TypeFilter`、`Main.OuterTab`（外层页签索引）、`Main.ActiveTabFile`,`Main.ActiveTabName`（可选恢复）。
- 启动 LoadAllData 后应用：窗口 bounds（校验屏幕范围内、不小于 MinimumSize）、最大化、分栏距离（夹在 Min/Max 内）、列宽、类型勾选、外层页签；若记录了上次打开的标签，尝试重新打开（找不到则跳过）。
- 所有恢复操作 try/catch 容错，坏数据忽略。

### 3.6 帮助/关于更新 v1.07。

## 4. UI-B：新建 `src/ui/ImportIniForm.cs`（加入 build.py UI_FILES）

模态窗口（约 760×540，可缩放、ApplyBounds/SaveBounds）：
- 顶部：文件路径 TextBox + 「浏览…」（OpenFileDialog，初始目录 = AppEnv.BackupDir，筛选 `*.ini`）。
- 「自动识别」/「作为 rulesmo.ini」/「作为 artmo.ini」三个 RadioButton（默认自动，识别结果实时显示）。
- 信息区：文件大小/行数/段数/SHA256 前 16 位/识别目标；与当前目标文件对比（不同/相同）。
- 警告文字：会覆盖当前 rulesmo/artmo；当前文件先自动备份到 `工具备份\时间-导入前_文件名`；请先关闭游戏。
- 按钮：`导入并回滚`（二次确认 YesNo，默认否）/ `取消`。成功 `DialogResult=OK`，消息由 `IniImportService.Import` 的 message 展示。
- 静态入口：`public static bool Run(IWin32Window owner, out string message)`。
- 失败/无效文件给出明确原因，不执行任何写盘。

## 5. 数据层（kb-data）

- 按**当前** rulesmo.ini/artmo.ini 重跑 `tools/extract_kb.py`，更新 `gen/sections.tsv`（段数、行号、新增段名称）与 report；`gen/fields.tsv` 期望不变（2274 行 11 列；若因新 ini 新增键而增加，如实报告）。
- 自检：fields 行数/列数/required 3 条不变；sections 段数=当前 ini 段头数（rulesmo 4735 + artmo 4536 左右，以实测为准）；PANTHER 行号实测；两次 sha256 一致。

## 6. Lead

- 版本 1.07（AppEnv.AppVersion、AssemblyInfo 1.0.7.0）；build.py 加 `AppState.cs`、`ui/ImportIniForm.cs`、`ui/FormStateHelper.cs`。
- 集成编译、selftest、GUI 自动化验收、说明书更新、清理、部署。

## 7. 验收

1. 核心 selftest 全 PASS（StarStore / UiStateStore / IniImportService）。
2. GUI 自动化：
   - MainForm 工具栏存在「导入 INI…」按钮；
   - 搜索结果行右键菜单含「星标」，Toggle 后行首出现 ★ 且置顶；重启（新建 MainForm 实例）后仍星标；
   - 搜索框右侧存在「显示类型」多选控件；设置仅「载具」后列表类型全部为载具；
   - LoadSection(PANTHER) 再 LoadSection(APOC) → 标签页数量 2，标题含 `[PANTHER]`/`[APOC]`；重复打开 PANTHER 不新增标签；切换标签内容不同；关闭后数量减少；
   - MainForm 关闭再新建时恢复窗口尺寸/分栏（自动化用设置 UiStateStore 值后构造实例验证）；
   - ImportIniForm 可构造且含「导入并回滚」按钮（不真正执行覆盖）；IniImportService 导入流程用临时文件验证。
3. `--smoke` 通过；游戏 ini 不被自动化测试改动。
