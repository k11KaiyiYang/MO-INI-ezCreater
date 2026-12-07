# SPEC v5（程序版本 1.04）

在 SPEC_V4 基础上的第四轮增补，**优先级最高**。仍严格 C# 5 + legacy csc；不改游戏 ini；文件所有权不越界。

## 0. 需求清单

1. **字段维护窗口/单字段编辑窗口无法缩放、信息被遮挡、找不到保存按钮** → 改为可缩放（Sizable）、有 MinimumSize、控件 Dock/Anchor 自适应、底部固定按钮栏；保存按钮必须始终可见。
2. **字段不完整**：ini 里实际出现的字段大量未收录（审计：实际 2103 个 (scope,key)，知识库只有 462，缺 1813：unit 550 / warhead 343 / art 702 / sw 143 / weapon 62 / projectile 13）。用脚本遍历两个 ini、按 scope 去重收集全部 key，缺失者补成"待补充"条目（说明空、章节标明"自动收集·待补充"），使维护页与新增字段菜单都能看到/维护。
3. **适用性维护接口**：说明文档没写的单位限制也要能维护 → 单字段编辑窗口加"适用范围"复选框矩阵（建筑/步兵/载具/机场战机 三态：适用/不适用/未覆盖）+ JumpJet 三态，自动换算为 only_types/exclude_types/requires_jumpjet；保留原文本高级框。
4. **克隆对比**：克隆窗口允许选择"对比单位"（至少与基础单位同大类：建筑/步兵/载具/飞行器），列出字段差异（红=对比有而克隆无；绿=克隆有而对比无；橙=都有但值不同），支持把对比值填入克隆段。
5. **克隆默认值/分类标签**：克隆窗口的中英文名默认填基础单位的中英文名（可改）；克隆段在搜索结果与"我创建的段"里的类型标签必须是原类型（如"载具·自建"），不能是"其他·自建"。
6. **关联跳转**：选中单位段时列出其挂载武器（Primary/Secondary/WeaponX/EliteWeaponX/DeathWeapon/Spawns/DeploysInto…）为可点击链接；选中武器段时列出挂载它的单位、以及它引用的弹头/抛射体/子机等；类似地弹头/抛射体/动画也能互相跳转。

## 1. 数据层（kb-data，改 tools/extract_kb.py 并重生成 gen/*）

- 保留现有 462 条已收录字段（desc/default/only/exclude/requires 全部保留，desc 清洗逻辑不变）。
- 新增"自动收集"：遍历 rulesmo.ini / artmo.ini 的每个段，按段类型→scope（building/infantry/vehicle/aircraft→unit；weapon→weapon；projectile→projectile；warhead→warhead；superweapon→sw；animation/art→art）收集所有键行（`Key=`，键名匹配 `^[A-Za-z][A-Za-z0-9_.]*$`），按 (scope, key 小写) 去重；同时统计出现次数。
- 对知识库缺失的 (scope,key)：追加一行 `scope, key(保留首次出现大小写), desc="", ref="", chapter="自动收集·待补充（出现N次）", default="", only_types="", exclude_types="", requires_jumpjet=""`。
- 输出 `gen/fields.tsv` 仍为 9 列，行数应 = 462 + 缺失数（预期 ≈ 2275，实测为准）；`gen/sections.tsv` 不变（回滚后 9282）；`gen/kb_report.txt` 记录：各 scope 实际/已有/新增数、出现次数 Top50 缺失字段、总行数。
- 自检：无重复 (scope,key)（大小写不敏感）；已知字段描述未被覆盖（如 Prerequisite/Strength/AIBuildThis desc 与之前一致）；`JumpjetHeight` requires_jumpjet 仍为 1；新增条目 desc 为空且 chapter 以"自动收集"开头；两次运行 sha256 一致。

## 2. 核心层（kb-core，新文件按需）

`src/ReferenceIndex.cs`（新文件，Lead 会把加入 build.py）：
```csharp
public class IniReference {
    public string SourceFile;   // rulesmo/artmo
    public string Source;       // 源段名
    public string Field;        // 字段名（如 Primary/Weapon1/Warhead）
    public string TargetFile;   // 目标所在文件（同文件或另一文件）
    public string Target;       // 目标段名
}
public class ReferenceIndex {
    public static ReferenceIndex Build(IniDocument rules, IniDocument art);
    public List<IniReference> Outgoing(string file, string section);  // 该段字段指向的段
    public List<IniReference> Incoming(string file, string section);  // 哪些段的哪些字段指向它
}
// 规则：扫描段内所有键值；值按逗号/空白拆分后，若某个 token 在任一文档中存在同名段（不区分大小写）则记一条引用；
// 排除自身引用与明显的数值（纯数字）、超过 60 字符的串；同一 (Source,Field,Target) 去重。
```
`Knowledge.cs` 增补：
```csharp
public SectionInfo FindSectionInfo(string name);      // 先 rulesmo 后 artmo；无则 null
public string SectionType(string name);               // 类型字符串；无则 ""
```
`SelfTest.cs` 增补：ReferenceIndex（PANTHER 的 Outgoing 含 JagdPanther；JagdPanther 的 Incoming 含 PANTHER；warhead 与 weapon 互相引用；去重/大小写）；FindSectionInfo/SectionType；自动收集字段能被 CandidateFields/BestField 找到（若数据已就绪，否则 SKIP）。

## 3. UI-A（CloneForm.cs + CreatedForm.cs）

1) **对比单位**：CloneForm 增加「对比单位（可选）」输入+查找（复用现有候选列表机制，限制与基础单位同大类：building/infantry/vehicle/aircraft；不同类提示）。
   - 计算差异：以基础单位字段 vs 对比单位字段（均来自 rulesmo 当前内存文档）：
     - `对比有、克隆无` → 红（文字前标「+」），值显示对比值；
     - `克隆有、对比无` → 绿（前标「-」）；
     - `都有且值不同` → 橙（标「≠」，显示 `克隆值 → 对比值`）；
   - 用 ListView 显示（列：状态/字段/克隆值/对比值），带颜色：红=Color.Firebrick、绿=Color.SeaGreen、橙=Color.DarkOrange。
   - 提供「采用对比值…」按钮/双击：把选中差异字段的对比值写入克隆段（改生成文本；若字段克隆段没有则新增），刷新预览。
   - 提供「刷新差异」按钮；对比单位或基础单位变化时自动重算。
2) **中文名/英文名默认值**：基础单位选定后，若两输入框为空则自动填入基础单位的 CnName / EnName（用户可改，改过的不再自动覆盖）。
3) **分类标签**：CloneForm 类别标签显示原类型中文名（已有）；CreatedForm.ScanCreated：若 KB 直接查不到该段，则用 `IniDocument.GetCloneSource` 取克隆来源，再 `kb.FindSectionInfo(来源)` 取其 Type/TypeCn，保证搜索结果与"我创建的段"显示「载具·自建」而不是「其他·自建」。

## 4. UI-B（MainForm.cs + FieldDocForm.cs + FieldDocManagerForm.cs）

1) **窗口可缩放**：两个字段维护窗口改 `FormBorderStyle.Sizable`、`MinimumSize`（约 640×460 / 820×520）、`MaximizeBox=true`；控件用 Dock/Anchor 自适应（说明框随窗口拉伸、按钮放底部 `FlowLayoutPanel`/Panel 固定）；必要时 `AutoScroll=true`。**保存按钮**必须可见：底部按钮栏 Dock=Bottom，文字「保存到补丁」「恢复默认」「取消」；单字段窗口再加顶部说明与「补丁路径」标签。人工验证：把窗口缩到 MinimumSize 时所有输入框与按钮仍可见可点。
2) **适用范围维护（FieldDocForm）**：新增复选框矩阵：
   - 四个三态 CheckBox：建筑 / 步兵 / 载具 / 机场战机（`ThreeState=true`：勾选=适用、取消=不适用、半选=未覆盖）；
   - JumpJet 三态 CheckBox：适用于 JumpJet=yes 单位？
   - 与 only_types/exclude_types/requires_jumpjet 的双向换算：
     - 勾选集 A、未勾选集 B、半选忽略；若 A 非空且 B 非空 → only=A、exclude=B；
     - 若仅 B 非空（没有明确勾选）→ exclude=B；
     - 若仅 A 非空 → only=A（同时对其他三个类型隐含排除，可由 only 表达）；
     - 全半选 → 两列都不覆盖；JumpJet 三态 → requires "1"/"0"/空。
   - 保留原「高级」文本框可手工覆盖（与矩阵联动：手动改了文本则矩阵显示为"未覆盖"）。
3) **关联跳转（MainForm）**：新增右侧 Tab「关联链接」：
   - 载入段时用 `ReferenceIndex` 填充：顶部 Outgoing（列：字段 / 目标类型 / 目标名），底部 Incoming（列：来源类型 / 来源段 / 字段）；
   - 双击任一行 → `ReselectSection(目标文件, 目标段, 类型)` 跳转；
   - 段类型/中文名用 kb.FindSectionInfo/SectionType 显示；无关联时提示「无关联段」。
   - 字段编辑页的「字段」列或「当前值」列：若值恰好是已知段名，可显示为蓝色链接样式（可选实现，若成本高只做关联页即可）。
4) 帮助/关于更新 v1.04：可缩放窗口、自动收集字段（"自动收集·待补充"可维护）、适用范围矩阵、关联链接页。

## 5. Lead

- 版本 1.04（AppEnv.AppVersion、AssemblyInfo 1.0.4.0）；build.py 加 `ReferenceIndex.cs`；集成编译、自测、GUI 自动化验收、说明书更新、清理中间产物、部署 exe。

## 6. 验收

1. 数据：fields.tsv 行数 ≈2275（462+新增），无重复 (scope,key)；unit scope ≥700；自动收集条目 chapter 以「自动收集」开头；旧 462 条描述不变。
2. selftest 全 PASS（原有 223 + 新增引用索引/查找/自动收集用例）。
3. GUI 自动化：字段维护两窗口可 Resize（FormBorderStyle=Sizable、MinimumSize 生效）、保存按钮在客户端矩形内可见；CloneForm 对比单位差异列表非空且颜色为红/绿/橙之一；克隆 PHNT 后"我创建的段"类型显示「载具」；MainForm 关联页对 PANTHER 显示武器链接、对 JagdPanther 显示来向单位。
4. `--smoke` 通过；游戏 ini 未被改动。
