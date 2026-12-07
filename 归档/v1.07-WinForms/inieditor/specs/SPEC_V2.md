# SPEC v2 —— 功能增补（5 项）

本文件是 SPEC.md 的增补，**优先级高于 SPEC.md 中冲突的旧描述**。仍然严格 C# 5 语法、legacy csc 编译、文件所有权不越界。

## 0. 增补需求一览

1. **快速查阅"本程序创建/注册的段"**：程序创建段时在段内写标记注释；主窗口新增「我创建的段」入口，扫描并列表、双击跳转。
2. **字段列改为只显示缺省值**：字段编辑表第三列由"说明 / 参考值"改为「**缺省值**」（无则显示「（未注明）」）；鼠标悬停 tooltip 才显示长说明与章节。
3. **克隆时可选填中文名/英文名**：写入新段标记注释 + 注册行注释，并让这两个名字可被搜索/出现在"我创建的段"里。
4. **程序位置不确定**：增强路径探测 + 新增「设置」对话框，可手动指定游戏根目录/备份目录。
5. **设置文件**：改为 `%APPDATA%\INI快速编辑器\config.ini`（不再放 game 目录，免与游戏 ini 混淆）；自动迁移并删除旧的 `exe目录\INI编辑器设置.ini`。

## 1. 标记注释格式（唯一契约）

所有由程序创建的段，段头下一行起写入（行首 `;` 注释，不参与键解析）：

```
; [INI快速编辑器] 创建于：2026-11-22 15:40:12
; [INI快速编辑器] 克隆自：PANTHER
; [INI快速编辑器] 中文名：我的圣骑士
; [INI快速编辑器] 英文名：My Paladin
```

- 第 1 行必有；`克隆自` 在克隆时必有；`中文名`/`英文名` 仅当用户填写；深度克隆产生的武器/弹头/抛射体段也写第 1、2 行。
- 注册行注释：单元注册行末尾追加一行注释（同一行）` ; [INI快速编辑器] 中文名：我的圣骑士 英文名：My Paladin`；若未填则 ` ; [INI快速编辑器] 克隆自：PANTHER`。
- 解析规则：行 trim 后以 `;` 开头且包含 `[INI快速编辑器]`；取标记之后的文本，按 `键：值` 解析键（`创建于`/`克隆自`/`中文名`/`英文名`/`来源`）。允许全角/半角冒号、值可含空格、到行尾为止。
- 常量：`IniDocument.EditorMarker = "[INI快速编辑器]"`。

## 2. 核心 API 增补（kb-core 实现；UI 只调用）

```csharp
// Knowledge.cs
public class FieldInfo {
    // ...原有字段...
    public string DefaultValue;   // 新增：缺省值（fields.tsv 第 6 列）；无则 ""
}

// IniDocument.cs
public class CreatedSectionInfo {
    public string FileName;     // rulesmo.ini / artmo.ini
    public string Section;      // 段名
    public string CreatedAt;    // "2026-11-22 15:40:12" 或 ""
    public string Source;       // 克隆自 xxx 或 ""
    public string CnName;       // 中文名 或 ""
    public string EnName;       // 英文名 或 ""
    public int Line;            // 段头 1 基行号
}

public class IniDocument {
    public const string EditorMarker = "[INI快速编辑器]";
    public List<CreatedSectionInfo> FindCreatedSections();   // 扫描本文件所有段；按行号升序

    // 新增重载（保留旧两参方法，行为不变）：
    public int AppendRegistration(string registryTable, string regName, string comment);
    // comment 非空时追加到注册行末尾：" ; " + comment（沿用原行分隔风格与编号）
}

// CloneEngine.cs
public class CloneOptions {
    // ...原有字段...
    public string ChineseName;    // 可选，空=不写
    public string EnglishName;    // 可选，空=不写
}
// CloneEngine 生成 UnitSectionText / ExtraSections[].Text 时必须按 §1 加标记；
// Apply() 追加注册时把 §1 的注册行注释传给 AppendRegistration 的三参重载。
// BuildPreview() 需展示标记行。
```

## 3. 数据增补（kb-data）

`gen/fields.tsv` 增加**第 6 列 `default`**（列顺序固定为：`scope  key  desc  ref  chapter  default`）。

缺省值抽取规则（从 desc 文本，按优先级取第一个命中）：
1. `默认值\s*[为是：:]?\s*([^\s，。；、,;）)]+)`
2. `缺省值\s*[为是：:]?\s*([^\s，。；、,;）)]+)`
3. `默认\s*[为是：:]?\s*([^\s，。；、,;）)]+)`
4. `不写时\s*(?:默认|缺省)?\s*[为是：:]?\s*([^\s，。；、,;）)]+)`
- 清洗：去掉反引号/引号/括号残留；若命中值是「无 / 没有 / 未知 / 视情况 / 相关 / 而定」等无意义词，则置空。
- 命中为空 → `default` 列留空（UI 显示「（未注明）」）。
- 报告里给出 default 覆写率（有值/总数）与前 20 条样例；`Strength/Prerequisite/TechLevel/Owner/BuildLimit/ROF/Range/Damage/Burst/Projectile/Cooldown` 等常见字段尽量有值。
- 重新生成 fields.tsv 后不改变 sections.tsv。

## 4. UI 增补（按文件分工）

### 4.1 Program.cs + 新文件 `src/ui/SettingsForm.cs`（W-prog）
- **配置路径**改为 `Path.Combine(Environment.GetFolderPath(ApplicationData), "INI快速编辑器", "config.ini")`（UTF-8 无 BOM，`Key=Value` 行）。键：`GameRoot=`、`BackupDir=`、`BackupKeep=50`。
- **迁移**：若 `exe目录\INI编辑器设置.ini` 存在 → 读取其中三个键（若新 config 没有对应值则采用）→ 写新 config → 删除旧文件（失败则忽略并在状态消息里提示）。`AppEnv.SettingsPath` 指向新路径；旧常量保留仅供迁移。
- **根目录探测顺序**：
  1. `--root <path>`；
  2. config 中 GameRoot（校验含 rulesmo.ini）；
  3. exe 目录本身含 rulesmo.ini；
  4. 从 exe 目录**向上最多 6 层**找 rulesmo.ini（覆盖 exe 被放在 `iniviewer/`、`inieditor/`、`build/`、甚至游戏根目录的情况）；
  5. 交互模式：弹出 `SettingsForm`（见下）让用户选；非交互（--smoke/--selftest）则返回空。
- **SettingsForm**（新建，Owner=W-prog）：
  - `public static bool EditSettings(IWin32Window owner)`：显示模态对话框，成功保存返回 true。
  - 控件：游戏根目录（TextBox + 「浏览…」按钮，可选文件夹或 rulesmo.ini）、备份目录（TextBox + 浏览 + 「恢复默认」）、保留份数 NumericUpDown(1-999)、按钮「自动探测」「确定」「取消」。校验 GameRoot 含 rulesmo.ini，否则提示。
  - 保存后写 config 并更新 `AppEnv`；MainForm 负责在保存后重新加载数据（见 4.2）。
- **Program**：启动流程里若 root 无效且交互模式 → 调用 `SettingsForm.EditSettings(null)`；仍无效则提示并以"只读浏览"模式？——**不做只读模式**：直接弹错误并退出（返回 2），提示"请把程序放到游戏目录附近，或用「设置」选择 rulesmo.ini 所在目录"。
- `--smoke` / `--selftest` 行为不变：smoke 用已探测路径；若探测失败允许用 `Directory.GetCurrentDirectory()` 作为 root（不应发生）。
- 新增 `--config <path>`（可选）：指定 config 文件路径，便于测试。

### 4.2 MainForm.cs + 新文件 `src/ui/CreatedForm.cs`（W-main）
- **字段表第三列**：列头「缺省值」；值 = `fi.DefaultValue`，空则显示「（未注明）」并用灰色字体；单元格 tooltip = `fi.Desc`（+「\n——」+ fi.Chapter）。删除原来的"说明 / 参考值"拼接逻辑（`BuildNote` 可保留做 tooltip 数据源，但不得再拼进单元格正文）。字段词典窗口同样改为列：`字段 / 缺省值 / 作用域`（tooltip 显示 desc）。
- **我创建的段**：菜单「工具 → 我创建的段」+ 工具栏按钮；打开 `CreatedForm`：
  - 扫描 `rulesmo`/`artmo` 两个文档的 `FindCreatedSections()`，列表列：类型（查 KB，查不到显示"—"）/段名/中文名/英文名/创建时间/克隆自/文件/行号；
  - 顶部筛选框（按段名/中文/英文/来源模糊过滤）+「刷新」按钮；
  - 双击行 → 关闭对话框并让 MainForm 跳到该段（复用 `ReselectSection(file, name, type)`；type 可用 KB 或空）；
  - 无记录时显示「暂无——用「克隆新建单位」创建的单位会出现在这里」。
  - **供 CLI/自测**：`CreatedForm` 提供 `public static List<SectionInfo> ScanCreated(KnowledgeBase kb, IniDocument rules, IniDocument art)` 静态方法（返回可搜索的 SectionInfo，CnName/EnName 来自标记），MainForm 用它做搜索合并。
- **搜索合并**：每次搜索时在 KB 结果基础上追加"自建段"（按段名/中文名/英文名/来源匹配），标记其类型显示为原类型 + 「·自建」；数量少时排在最前。加载数据/保存/克隆后刷新该缓存。搜索无关键词时也可显示全部自建段（当查询为空且类型=全部时，把自建段列在最前）。
- **设置菜单**：「文件 → 设置…」调用 `SettingsForm.EditSettings(this)`；返回 true 后：重载 config→备份目录/保留份数应用到文档（`doc.BackupKeep`）、重新 `LoadAllData()`，并在状态栏提示新路径。

### 4.3 CloneForm.cs（W-clone）
- 在「新注册名」下方新增两个可选输入：`中文名（可选）`、`英文名（可选）`（TextBox，占位提示"留空则游戏内沿用原单位名"）；值去除首尾空格，长度 ≤40，含换行拒绝。
- 构建 `CloneOptions` 时填入 `ChineseName/EnglishName`；`BuildPlan` 后预览自动包含标记行（由核心生成，UI 不用手拼）。
- 高级模式（可编辑预览）下用户手工改写后仍保留首行 `[新注册名]` 校验；若用户删掉标记行，允许（但"我创建的段"将查不到该段，创建前给一次提示确认）。
- 创建成功后（Apply→主窗口提示保存），提示语里补充：可在「工具 → 我创建的段」中按中文/英文名快速找到。

## 5. 验收（Lead 执行）

1. 重新生成 `gen/fields.tsv`（6 列）后：`fields.tsv` 行数不变（462+表头），列数全为 6，`default` 覆盖 ≥ 120 行；`Strength/ROF/Range/Damage` 等至少部分有缺省值。
2. 重新编译：`build.py` 含新文件 `ui/SettingsForm.cs`、`ui/CreatedForm.cs`；0 错误。
3. `selftest.exe` 全 PASS；新增用例：FindCreatedSections 能识别标记、克隆带中英文名后标记与注册行注释正确、AppendRegistration 三参重载、FieldInfo.DefaultValue 读取。
4. `--smoke` 通过；`--selftest` 通过。
5. 配置：把 exe 复制到临时目录运行（`--smoke` 或人工），确认生成 `%APPDATA%\INI快速编辑器\config.ini`、不生成 exe 目录的设置文件；旧的 `INI编辑器设置.ini` 迁移后删除。
6. 游戏根目录 ini 的 SHA256 不变。
7. 人工（Lead 用测试副本）：克隆一个带中英文名的单位 →「我创建的段」能看到 → 搜索中文名能命中。
