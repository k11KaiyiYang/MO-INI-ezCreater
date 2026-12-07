# INI 快速编辑器 —— 工程规范（唯一仲裁文档）

本文件是《心灵终结 3.3.6 INI 快速编辑器》项目的实现契约。**所有成员必须严格遵守**，接口签名、文件所有权、数据格式不得自行更改；确有冲突时先报告 Lead，不要擅自改别人的文件。

## 0. 目标与关键环境约束

- 产物：**零依赖单文件 Windows GUI 程序** `<游戏根目录>\iniviewer\INI快速编辑器.exe`（WinForms，.NET Framework 4.x，双击即用）。
- 功能：
  1. 通过**中文名 / 部分中文名 / 英文名 / 注册名 / 部分注册名**搜索 `rulesmo.ini`、`artmo.ini` 中的段（单位、建筑、武器、弹头、动画等）。
  2. 编辑段内字段：直接映射到 ini 对应行；字段旁显示**中文说明 + 参考值/默认值**（来自内置知识库）。
  3. 保存时自动**完整备份**（保留最近 50 份）+ 追加**变更日志**（文件/段/字段/旧值/新值/行号）。
  4. **克隆新建单位**：选基础单位 → 新注册名（校验）→ 自动在对应注册表插入 `编号=新名` → 在 rulesmo.ini 末尾写入新单位段；可选**深度克隆**（武器/弹头/抛射体/精英武器一起复制改名注册）；提供**高级选项**（用户直接编辑生成文本，完全手动重写）。
- **编译器是 legacy C# 5**（`%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`，无 Roslyn、无 dotnet SDK）。因此：
  - 允许：`var`、LINQ、lambda、对象初始化器、可选参数、泛型、`string.Format`、`async/await`。
  - **禁止**：`$"..."` 字符串内插、`?.`、`nameof`、`=>` 表达式体、自动属性初始化器、元组、模式匹配、`using static`、局部函数、`out var`、`record`。
  - 源文件 UTF-8（可无 BOM），构建命令必须带 `/codepage:65001`。
- 目标 ini（只读了解，禁止直接改）：`<游戏根目录>\rulesmo.ini`（2.3MB / 119,440 行 / 4697 段 / 无 BOM / **ASCII** / CRLF / **文件末尾无换行**）、`<游戏根目录>\artmo.ini`（899KB / 54,051 行 / 2854 段 / 同上）。artmo 里有 1 个重复段名 `gaorefbb`，编辑器必须能处理重复段名（按出现顺序区分，警告提示）。

## 1. 目录与文件所有权（严禁越界写）

```
iniviewer/inieditor/
├─ specs/SPEC.md               ← Lead（本文件）
├─ gen/sections.tsv            ← kb-data
├─ gen/fields.tsv              ← kb-data
├─ gen/kb_report.txt           ← kb-data
├─ tools/extract_kb.py         ← kb-data
├─ tools/build.ps1             ← Lead
├─ build/                      ← 构建中间产物（selftest.exe 等，Lead/所有人可用但只 Lead 构建）
├─ src/IniDocument.cs          ← kb-core
├─ src/Backup.cs               ← kb-core
├─ src/Knowledge.cs            ← kb-core
├─ src/CloneEngine.cs          ← kb-core
├─ src/SelfTest.cs             ← kb-core
├─ src/SelfTestEntry.cs        ← kb-core
├─ src/Program.cs              ← kb-ui
├─ src/ui/MainForm.cs          ← kb-ui
├─ src/ui/CloneForm.cs         ← kb-ui
└─ 使用说明.md                  ← Lead
iniviewer/INI快速编辑器.exe      ← 构建产物（Lead）
```

## 2. 数据格式（kb-data 产出，kb-core 消费）

均为 **UTF-8 无 BOM、LF、制表符分隔、第一行表头**。字段值内不得出现制表符/换行（清洗掉）。

### 2.1 `gen/sections.tsv`
列：`file	type	name	cn	en	label	line`

| 列 | 说明 |
| --- | --- |
| file | `rulesmo` 或 `artmo` |
| type | `building` / `infantry` / `vehicle` / `aircraft` / `weapon` / `projectile` / `warhead` / `superweapon` / `animation` / `art` / `global` / `other` |
| name | 段名（`[...]` 内的原文，区分大小写原样） |
| cn | 中文显示名；取 `UIName=` 的值（形如 `NAME:PANTHER`）→ 查 `ra2md.csf` 同 label（大小写不敏感）→ 中文；artmo 段若与 rulesmo 同名段对应，借其 cn。无则空 |
| en | 英文名；取段内 `Name=` 的值（`Name=` 是注释性英文名）。无则空 |
| label | `UIName=` 的原始 label 值（如 `NAME:PANTHER`），无则空 |
| line | 段头所在行号（1 基），仅供调试/展示参考 |

分类规则：
1. 解析 `[InfantryTypes]` / `[VehicleTypes]` / `[BuildingTypes]` / `[AircraftTypes]` / `[WeaponTypes]` / `[Projectiles]` / `[Warheads]` / `[SuperWeaponTypes]` / `[Animations]` / `[VoxelAnims]` / `[Particles]` / `[ParticleSystems]` 这 12 张注册表中的 `编号=注册名`（允许 `\t=\t`、行尾 `;`/`;;` 注释、前导空格），注册名→type 映射：InfantryTypes→infantry、VehicleTypes→vehicle、BuildingTypes→building、AircraftTypes→aircraft、WeaponTypes→weapon、Projectiles→projectile、Warheads→warhead、SuperWeaponTypes→superweapon、Animations/VoxelAnims/Particles/ParticleSystems→animation。
2. rulesmo 中未被以上注册的段：`global`（游戏全局规则段，如 General/AudioVisual/CombatDamage/CrateRules/Powerups/Radiation/ElevationModel/JumpjetControls/SpecialWeapons/GenericPrerequisites 等，即段名在"已知全局段清单"或段内含 `[General]` 特征键的块）→ 其余一律 `other`。
3. artmo 所有段：`art`。
4. 排序：file（rulesmo 前）、type（按上面顺序）、line 升序。

### 2.2 CSF 解析规格（中文名来源）
文件 `<游戏根目录>\ra2md.csf`（Westwood CSF v3）：
- 头 24 字节：`4s` 签名（` FSC`）+ 5×uint32（version=3, numLabels, numStrings, unused, lang）。
- 每个 label 块：4 字节 id ` LBL` + uint32 numStrings + uint32 labelLen（含结尾 `\0`）+ label 字节（ASCII，含 `\0`）。
- 每个字符串块：4 字节 id（` RTS` 或 `WRTS`）+ uint32 len（**UTF-16 字符数**）+ len*2 字节数据；数据每个字节先 `^0xFF`（按位取反）再按 UTF-16LE 解码；`len==0` 表示空串（无数据字节）。
- 实际数据有细节偏差：个别块尾部可能多 1 个 `\0` 字符或长度含结尾空字符；实现时要在读完后**校验下一 4 字节是否为已知块 id**，若不是则尝试跳过 2 字节再校验，保证能解析出 ≥4800 个 label（`numLabels` 应为 4854）。解析失败要有降级（跳过该块并继续扫描下一个 ` LBL`），在 report 里记录成功/跳过数。
- 输出仅供 sections.tsv 使用，不需要单独文件。

### 2.3 `gen/fields.tsv`
列：`scope	key	desc	ref	chapter`

从 `iniviewer/教程内容/心灵终结3.3.6 ini 修改总纲.md` 的 Markdown 表格中抽取（源文件只读）：
- 只抽取表头为 `| 条目 | 取值 / 说明 |` 的表格（其它表如 `| 编号 | 名称 | 护甲类型 |` 跳过）。
- key = 第一列去掉反引号与空白、去掉末尾 `=`；必须匹配 `^[A-Za-z][A-Za-z0-9_.]*$`。
- desc = 第二列原文（保留）；ref：若 desc 形如 `取值；说明` 且分号前片段不含汉字，则 ref=该片段、desc=整段原文（desc 不截断，ref 仅作展示辅助）。
- scope 判定（按最近 H2/H3/H4 标题）：
  - 第三章（单位与建筑属性）→ `unit`
  - 第四章（武器、抛射体与弹头）→ 默认 `weapon`；标题含"抛射体"→`projectile`；含"弹头"→`warhead`
  - 第五章（特殊攻击逻辑与特效）→ 默认 `unit`；含"粒子"→`particle`；含"碎片"→`art`；含"溅射/空爆/分裂"→`projectile`；含"语音/音效"→`unit`
  - 第六章（超级武器）→ `sw`
  - 第二章（注册表与注册机制）→ `register`
  - 第一章/附录/阅读说明 → 跳过
- chapter = 该行所属最近 H3/H4 的标题文本（如 `4.4 弹头`），无则 H2 标题。
- 去重：`(scope, key)` 重复时保留第一次出现，desc 更长的可替换。
- 期望规模：≥ 450 行不同 key；`Damage`、`Prerequisite`、`Armor`、`Verses`、`Elbumn` 等关键 key 必须存在。

### 2.4 `gen/kb_report.txt`
自由文本，记录：CSF label 数、单位/建筑/武器等各类型段数、中英文名覆盖率（有 cn 的比例）、fields 行数及各 scope 行数、异常与跳过清单。

## 3. 核心 API 契约（C# 5，命名空间 `IniTools`）

kb-core 实现，kb-ui 只调用这些（不得自行修改签名；缺方法先报告）。所有公开成员见下（`public` 已省略）。

```csharp
namespace IniTools {

// ===== IniDocument.cs =====
public class IniLine { public int Index; public string Raw; public string Key; public bool IsKey; }

public class IniSection {
    public string Name;        // 段名（不含括号）
    public int HeaderIndex;    // 0 基行号
    public int EndIndex;       // 下一段段头行号（或总行数），不含
    public List<IniLine> Lines;          // 段头之后到 EndIndex 的行（含空行/注释行）
    public List<IniLine> KeyLines;       // Lines 中 IsKey==true 的（同 key 多次出现按出现顺序）
}

public class ChangeRecord {
    public string FileName;    // "rulesmo.ini"/"artmo.ini"
    public string Section;
    public string Key;
    public string OldValue;
    public string NewValue;
    public int Line;           // 1 基
    public string Kind;        // "修改"/"新增"/"删除"/"新增段"/"注册"
    public string ToLogLine(); // "时间\t文件\t段\t字段\t旧值\t新值\t行号" 制表符分隔（KB 无需实现，Lead 会调）
}

public class IniDocument {
    public string FilePath;                  // 绝对路径
    public string FileName;                  // Path.GetFileName
    public List<string> Lines;               // 不含 CRLF
    public bool EndsWithNewline;             // 原文是否以 CRLF 结尾
    public List<IniSection> Sections;
    public Dictionary<string, List<IniSection>> SectionsByName; // key: 小写段名
    public List<ChangeRecord> PendingChanges; // 未保存变更

    public static IniDocument Load(string path);
    public string GetHash();                 // SHA256 十六进制，用于保存前"文件未变"校验

    public IniSection FindSection(string name);                    // 不区分大小写；重复段名返回第一个
    public List<IniSection> FindSections(string name);             // 全部同名段
    public string GetValue(string section, string key);            // 最后一次出现的值；无则 null
    public List<KeyValuePair<string,string>> GetKeyValues(string section); // 去重后按出现顺序（最后值为准）
    public int GetKeyLine1Based(string section, string key);       // 无则 -1

    public void SetValue(string section, string key, string newValue); // 保留原注释与等号前后空白；不存在则等于 AddOrSetKey
    public void AddOrSetKey(string section, string key, string value);  // 不存在则插入到段内最后一个非空行之后
    public void RemoveKey(string section, string key);
    public void InsertSection(string name, string[] bodyLines, bool atEnd); // bodyLines 不含段头；atEnd=true 追加到 EOF
    public int AppendRegistration(string registryTable, string regName);    // 返回实际插入的编号；自动 max+1 并沿用该表最后一条的写法（含 \t 风格）
    public string GetSectionText(string section);                 // 段原文（含段头，行间 CRLF）
    public void Save(string backupDir);                            // 备份+写盘+写变更日志+清空 PendingChanges
}
// 说明：SetValue/AddOrSetKey/RemoveKey 必须写入 PendingChanges 且行号准确；保存时行号以当时 Lines 为准。
// Save 前必须校验 GetHash() 与 Load 时一致（记录 LoadedHash），不一致 throw InvalidOperationException("文件已被外部修改，请重新加载")。

// ===== Backup.cs =====
public class BackupManager {
    public string BackupDir;       // 目录不存在要创建
    public int KeepCount;          // 默认 50
    public string ChangelogPath;   // BackupDir\变更日志.tsv
    public BackupManager(string backupDir, int keepCount);
    public string BackupFile(string filePath);   // 完整复制到 BackupDir\yyyyMMdd-HHmmss-fff_原文件名，返回备份路径
    public void AppendChangelog(List<ChangeRecord> changes); // 首行不存在则写表头：时间\t文件\t段\t字段\t旧值\t新值\t行号
    public void Prune();           // 按文件 mtime 只保留最近 KeepCount 个备份（不动变更日志）
}

// ===== Knowledge.cs =====
public class SectionInfo {
    public string File;    // rulesmo/artmo
    public string Type;    // building/infantry/vehicle/aircraft/weapon/projectile/warhead/superweapon/animation/art/global/other
    public string Name;
    public string CnName;
    public string EnName;
    public string Label;
    public int Line;
    public string TypeCn { get; }  // 类型中文名：建筑/步兵/载具/飞行器/武器/抛射体/弹头/超级武器/动画/模型/全局/其他
}

public class FieldInfo { public string Scope; public string Key; public string Desc; public string Ref; public string Chapter; public string ScopeCn { get; } }

public class KnowledgeBase {
    public static KnowledgeBase Load();                 // 从嵌入资源 sections.tsv / fields.tsv 读；资源缺失时报错信息明确
    public int SectionCount;
    public int FieldCount;
    public List<SectionInfo> Sections;
    public List<FieldInfo> Fields;
    public List<SectionInfo> Search(string query, string typeFilter, int maxResults);  // typeFilter 为 null/"all" 表示全部
    public List<FieldInfo> LookupFields(string sectionType, string key);  // 该段类型对应 scope 优先，其次其他 scope
    public List<FieldInfo> LookupFieldsLike(string text, int maxResults); // 字段词典搜索：key/desc 包含 text（不区分大小写，限 max）
    public FieldInfo BestField(string sectionType, string key);           // 无则 null
}

// ===== CloneEngine.cs =====
public class CloneOptions {
    public bool SetImage = true;         // 单位无显式 Image= 时，补 Image=<基础注册名>（若 artmo 存在同名段）
    public bool KeepUIName = true;       // 保留原 UIName=；false 时删除该行
    public bool DeepCloneWeapons;        // 复制主/副/盖特武器及（可选）精英武器
    public bool CopyEliteWeapons;        // 深度克隆时同时复制精英武器（Elite 前缀引用）
    public bool AddSuffix;               // 深度克隆时武器改名后缀策略：true=M<序号>，false=保留原名（会指向原版）
    public string NewImageName;          // 非空则强制 Image= 为该值
}

public class ClonePlan {
    public string BaseName;
    public string NewName;
    public string RegistryTable;         // 例如 "VehicleTypes"
    public int RegistryNumber;           // 预计编号（max+1）
    public string UnitSectionText;       // 新单位段全文（含 [NewName] 段头，CRLF 换行）
    public List<CloneExtraSection> ExtraSections;  // 深度克隆产生的武器/弹头/抛射体段
    public List<CloneRegistration> Registrations;  // 需要追加的注册（表名, 注册名）
    public List<string> Warnings;        // 提示（如 artmo 无同名模型、武器未找到等）
    public string BuildPreview();        // 供 UI 预览的完整文本（单位段 + 额外段 + 注册行，带注释）
}
public class CloneExtraSection { public string RegistryTable; public string Name; public string Text; }
public class CloneRegistration { public string Table; public string Name; }

public class CloneEngine {
    public CloneEngine(IniDocument rules, IniDocument art);   // art 可为 null
    public ClonePlan BuildPlan(string baseName, string newName, CloneOptions opt); // 抛异常说明原因（名称非法/重名/基础段不存在等）
    public void Apply(ClonePlan plan);  // 对 rules 文档执行：插入新段（EOF）、插入额外段、追加注册；不落盘（由 UI 调 Save）
}

} // namespace
```

补充约定：
- `IniDocument.Load` 用 `File.ReadAllBytes` + `Encoding.GetEncoding(28591)`（Latin-1）逐字节保真；保存用同编码写回。**必须保证"加载后不做任何修改再保存"字节完全相同**（selftest 校验 SHA256）。
- 键行判定：行 trim 后非空、不以 `;` 开头、含 `=`。`Key` 取第一个 `=` 之前部分 Trim（保留原始大小写）；重复键以最后一次为准（游戏行为）。
- 编辑时值部分替换规则：保留 `=` 之前的原文（含空白/制表符）与 `;` 注释部分（注意值本身不含 `;` 时才切分注释）；`newValue` 原样填充。
- `AppendRegistration`：目标表最后一条注册行形如 `\s*(\d+)(\s*=\s*)(\S+)(.*)`；新编号 = 该表最大编号+1；分隔风格沿用最后一行（如 `\t=\t` 或 `=`）；插入位置 = 该表最后一个注册行之后（表内其它非注册行保持原序）。若注册名已存在（不区分大小写）抛异常。
- `InsertSection`：段名不得重复（rulesmo），否则抛异常；写入前保证与上一段之间有 1 个空行；`atEnd=true` 时追加到文件末尾（保持 `EndsWithNewline` 语义，最后一行后加 CRLF）。
- 所有写操作必须经 UI 的"保存"按钮统一调用 `Save(backupDir)`；调用顺序：`GetHash` 校验 → `BackupManager.BackupFile` → 写盘 → `AppendChangelog` → `Prune`。

## 4. UI 规格（kb-ui 实现，C# 5 + WinForms）

### 4.1 程序入口 `src/Program.cs`
- `[STAThread] static int Main(string[] args)`：
  - `--selftest`：调用 `IniTools.SelfTest.Run()`（kb-core 提供，`public static int Run()`），返回其退出码，结果同时写入 `inieditor\build\selftest_log.txt`。
  - `--smoke`：创建 `MainForm`、`Show()`、启动 800ms 计时器后 `Close()`，返回 0（用于自动冒烟测试；异常返回 1）。
  - `--root <path>`：显式指定游戏根目录。
  - 默认：`Application.EnableVisualStyles(); Application.SetCompatibleTextRenderingDefault(false);` 运行 `MainForm`。
- 全局异常：`Application.ThreadException` / `AppDomain.UnhandledException` 弹 `MessageBox` 显示 `ex.Message + "\n\n" + e.StackTrace`，不崩溃退出。
- 游戏根目录探测：exe 所在目录（`iniviewer`）的父目录含 `rulesmo.ini` 则用之；否则从 exe 目录向上最多 3 层查找 `rulesmo.ini`；再不行弹 FolderBrowserDialog。设置存 `exe目录\INI编辑器设置.ini`（`GameRoot=` / `BackupDir=` / `BackupKeep=50`）。

### 4.2 主窗口 `MainForm`（约 1180×780，中文界面，字体"微软雅黑" 9pt）
- **菜单**：文件（重新加载 F5 / 打开 ini 目录 / 退出）、工具（克隆新建单位 Ctrl+N / 打开备份文件夹 / 数据统计）、帮助（使用说明 / 关于）。
- **顶部工具栏**（一行）：
  - 文件切换：`TabControl` 两页 `rulesmo.ini` / `artmo.ini`（只切换当前文档，两个都预加载）。
  - 搜索框（提示文字"搜索：中文名 / 英文名 / 注册名，支持部分匹配"）+ 类型下拉（全部/建筑/步兵/载具/飞行器/武器/抛射体/弹头/超级武器/动画/模型/全局/其他）+ 搜索按钮。
- **左侧**：搜索结果 `ListView`（Details，列：类型/中文名/注册名/英文名/行号），双击或回车 → 右侧载入该段；结果 >2000 时只显示前 2000 并状态栏提示。
- **右侧**：`TabControl` 三页
  1. **字段编辑**：顶部显示段标题 `[PANTHER] · 圣骑士猎杀坦克 · 载具 · rulesmo.ini · 第 21135 行`；字段筛选框；`DataGridView` 三列（`字段`只读、`当前值`可编辑、`说明 / 参考值`只读自动换行，宽约 45%）。按钮：`新增字段`、`删除字段`、`撤销本段修改`。修改单元格即时记入 `PendingChanges`（通过 API）。
  2. **原始文本**：只读多行 TextBox 显示 `GetSectionText`，可全选复制。
  3. **变更预览**：`ListView` 列出所有待保存变更（文件/段/字段/旧值/新值/行号），底部"保存全部修改"按钮。
- **底部状态栏**：当前文件与段、总行数/段数、未保存变更数、备份目录。
- **保存流程**：若 `PendingChanges.Count==0` 提示"没有修改"；否则 MessageBox 确认（列出前 20 条变更）→ 对两个有改动的文档依次 `Save(backupDir)`；成功弹"已保存，备份：<路径>"并刷新。
- **字段词典**：工具栏加"字段词典"按钮，打开独立窗口或右侧第 4 页：搜索框 + ListView（字段/作用域/说明/参考值），双击复制字段名到剪贴板。
- 输入防呆：值里含 `\r` `\n` 时拒绝并提示（ini 单行字段不允许换行）。
- 性能：所有搜索输入做 300ms 防抖；加载 2 个 ini 用 `Cursor.WaitCursor` 包裹。

### 4.3 克隆窗口 `CloneForm`（约 900×640）
- 上部：`基础单位` 文本框 + `查找` 按钮（打开复用搜索列表的小窗口或下拉候选：输入即过滤 `KnowledgeBase.Search(q,"all")` 结果取前 200，仅显示 rulesmo 中类型属于建筑/步兵/载具/飞行器/武器/弹头/抛射体的段）。
- `新注册名` TextBox：实时校验并显示 ✔/✖ 原因（正则 `^[A-Za-z][A-Za-z0-9_]{0,23}$`；不得与 rulesmo/artmo 任何段名或注册名重复，不区分大小写；提示"不要用 `_P` 后缀，它表示精英武器"）。
- `类别` 只读（自动取基础段所在注册表；无注册表的段禁止克隆并提示）。
- 选项区：`显式指定 Image=`（默认勾选）、`保留 UIName`（默认勾选）、`深度克隆武器`、`同时复制精英武器`、`高级：直接编辑生成文本`（勾选后预览框可编辑）。
- 预览区：只读显示 `ClonePlan.BuildPreview()`；勾选高级后变为可编辑 TextBox（用户可完全手改生成文本，第一行必须是 `[新注册名]`）。
- 底部：`创建`（BuildPlan→若有 Warnings 先确认→Apply→切回主窗口的"变更预览"并要求用户点保存）、`取消`。
- 克隆完成后不得自动保存，必须走主窗口统一保存（备份+日志）。

## 5. 备份与变更日志
- 备份目录默认 `<游戏根>\iniviewer\工具备份\`；文件 `yyyyMMdd-HHmmss-fff_rulesmo.ini`；每次保存先备份再写。
- 变更日志 `<备份目录>\变更日志.tsv`：表头 `时间\t文件\t段\t字段\t旧值\t新值\t行号`；追加写，UTF-8。
- 保留策略：只保留最近 50 个 `*_rulesmo.ini / *_artmo.ini` 备份（按文件名时间戳或 mtime），超出删除最旧；变更日志不清理。

## 6. 验收（Lead 最终执行）
1. `tools/build.ps1` 构建 GUI + selftest 均 0 错误；产物 exe 存在。
2. `selftest.exe` 或 `INI快速编辑器.exe --selftest` 返回 0，且 `build\selftest_log.txt` 全 PASS。
3. `INI快速编辑器.exe --smoke` 返回 0（窗口能创建）。
4. 人工核对：搜索"圣骑士/pan/panther"均能出 PANTHER；编辑一个字段保存后：备份存在、变更日志有记录、ini 仅该行变化、未修改段字节不变。
5. 克隆 PANTHER→TEST_PANTHER（在**副本**上）能生成段、注册行编号不冲突、Image 正确。
6. 不得修改 `<游戏根目录>\rulesmo.ini` / `artmo.ini` 本身（所有测试在 `inieditor\build\testdata\` 副本上进行）。

## 7. C# 5 语法自检清单（提交前）
- [ ] 无 `$"` / `?.` / `=>` 字段或方法 / `nameof` / `???` 元组 / `out var`。
- [ ] 使用 `string.Format("{0}", x)`；集合初始化用 `new List<T> { ... }`（合法）。
- [ ] `using System.Linq;`（需要引用 System.Core）。
- [ ] 所有事件处理签名正确（如 `void OnClick(object sender, EventArgs e)`）。
