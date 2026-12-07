# SPEC v4（程序版本 1.03）

在 SPEC_V3 基础上，本轮三件事：适用类型判定的修正、字段说明的用户维护接口、版本 1.03。
仍严格 C# 5 + legacy csc；不要改游戏 ini；文件所有权不越界。

## 0. 本轮需求

1. **载具/建筑等类型判定修正**：`AIBuildThis`（说明："非建筑无效"）不应出现在载具"可新增字段"里，应进"不可用字段（仅建筑）"；同类句式要系统审计（`非X无效`=only X、`X专用`=only X、`X无效`=exclude X、`非飞行载具和飞行步兵无效`=仅 JumpJet 单位）。
2. **字段说明维护接口（用户协作完善）**：允许用户改写/补充字段说明、缺省值、适用类型，保存在独立补丁文件中，启动时合并覆盖内置知识库；提供 GUI 编辑入口与导入/导出。
3. 版本号 1.03。
4. `rulesmo.ini` 已由 Lead 回滚到初始版本（PHNT_NEW 已清除），数据需按回滚后的 ini 重新生成 sections.tsv。

## 1. 数据层（kb-data）

`gen/fields.tsv` 从 8 列扩为 **9 列**，顺序固定：
`scope  key  desc  ref  chapter  default  only_types  exclude_types  requires_jumpjet`

适用性抽取规则（**按优先级，先 only 后 exclude；对 desc 全文做全局匹配**）：

A. `requires_jumpjet = 1`：
   - desc 含 `非飞行载具和飞行步兵无效`（或类似 `非飞行单位无效`）→ 表示"仅飞行单位（JumpJet=yes）"。

B. only_types（互斥，命中即写）：
   - `非<target>无效`：target 映射
     `建筑`/`建筑单位`→building；`载具`/`载具单位`→vehicle；`步兵`→infantry；`机场战机`/`飞机`→aircraft；
   - `<target>专用`：同上映射；
   - `仅适用于\s*(VehicleTypes|BuildingTypes|InfantryTypes|AircraftTypes)` → 对应 vehicle/building/infantry/aircraft。

C. exclude_types（可多个）：
   - 全局找 `<target>无效` 且前面**不是**"非"：`建筑`/`建筑单位`→building，`载具`→vehicle，`步兵`→infantry，`机场战机`/`飞机`→aircraft；
   - 支持 `建筑和机场战机无效` 这种：分别匹配到 building 与 aircraft；
   - 注意排除误报句（`使用抛射体限制对地对空无效`、`其他激光颜色设定无效`、`对海豹的 C4 这类特殊能力无效`、`貌似无效`、`当成无效代码` 等无类型词的句子）。

D. 忽略：`飞行载具和飞行步兵无效`（无"非"前缀的），不写限制（Speed 等对地面单位仍有效）。

**自检（必须实测并汇报）**：
- 462 行 / 9 列；default 仍 122；`AIBuildThis` → only_types=`building`；
- `UndeploysInto` → only=`building`（"建筑专用"）；`DeploysInto`/`Crusher`/`Spawns`/`Bunkerable` → only=`vehicle`；
- `Reload`/`EmptyReload` → exclude 含 aircraft；`Turret`/`IsGattling` → exclude 含 infantry；
- `JumpjetHeight`/`JumpJetAccel` 等 → requires_jumpjet=1；
- `Speed`/`Weight`/`Size`/`OpportunityFire` 等 → exclude 含 building；
- `OmniCrushResistant` → exclude=`building,aircraft`；
- only+exclude 非空 ≥ 30 行；requires_jumpjet ≥ 6 行；
- 打印全部 45 条"无效/专用/仅"样例的归类结果（key / only / exclude / jumpjet），并在 kb_report 记录未归类条目及原因。
- `sections.tsv` 按回滚后的 rulesmo.ini 重新生成：rulesmo 应回到 **4744 段**、PANTHER 行号 **21135**、总段数 **9282**（artmo 4538）。若与这些数字不符，在 report 里写明实际值。

## 2. 核心层（kb-core）：知识库补丁（override）机制

`Knowledge.cs`：
```csharp
public class FieldPatch {
    public string Scope; public string Key;
    public string Desc; public string Default; public string Chapter;
    public string OnlyTypes; public string ExcludeTypes;
    public string RequiresJumpjet;   // "1"/"0"/""；""=不覆盖
    // 说明：空字符串 = 不覆盖内置值；特殊标记 "<空>" = 显式清空该列
}

public class FieldInfo {
    // ...原有 scope/key/desc/ref/chapter/default/only_types/exclude_types...
    public bool RequiresJumpjet;      // fields.tsv 第 9 列 == "1"
}

public class KnowledgeBase {
    public string PatchPath;                              // 补丁文件路径（可为 ""）
    public static KnowledgeBase Load();                    // 无补丁（旧行为）
    public static KnowledgeBase Load(string patchPath);    // 加载内置数据 + 合并补丁（文件不存在则忽略）
    public bool IsOverridden(string scope, string key);
    public FieldPatch GetPatch(string scope, string key);  // 无则 null
    public void ApplyPatch(FieldPatch p);                  // 内存生效：覆盖/新增一行 FieldInfo 并重建 Fields/索引
    public void RemovePatch(string scope, string key);     // 移除覆盖并恢复内置值
    public void SavePatches();                             // 写盘到 PatchPath（UTF-8 无 BOM；目录不存在则创建）
    public string ExportAllTsv();                          // 导出当前合并后知识库为 TSV 文本（9 列 + 表头，供 Excel 编辑）
    public void ImportAllTsv(string tsvText);              // 解析整表，差异写入补丁（只保存与内置不同的行）
}
```
- 补丁文件默认路径由 UI 传入（`%APPDATA%\INI快速编辑器\字段说明补丁.tsv`），格式与 fields.tsv 相同（9 列，UTF-8、Tab 分隔、无 BOM、首行表头）。
- 合并规则：补丁按 (scope,key) 精确匹配；空列不覆盖；`<空>` 显式清空；补丁中不存在的 key 视为**新增字段**（加入 Fields，scope 必填）。
- `CandidateFields/BestField/LookupFields/IsApplicable` 必须基于合并后的数据。
- `IniDocument.RequiresJumpjet` 不涉及；JumpJet 判断在 UI 层用 `currentDoc.GetValue(section,"JumpJet")`。
- SelfTest 增补：补丁合并（覆盖 desc/default/only/exclude/requires）、`<空>` 清空、新增字段、RemovePatch 恢复、SavePatches→Load(patch) 往返、ExportAllTsv/ImportAllTsv 往返、RequiresJumpjet 解析；测试用临时补丁路径（build/testdata）。

## 3. 界面层（kb-ui）

### 3.1 不可用字段修正（MainForm）
- 判定规则（`BuildAddFieldMenu` 内）：
  1. `fi.IsApplicable(sectionType)==false` → 不可用（原因：exclude→「X无效」，only 不含→「仅X」）；
  2. `fi.RequiresJumpjet==true` 且当前段 `GetValue(段,"JumpJet")` 不是 `yes`（不区分大小写）且 sectionType != `aircraft` → 不可用（原因「仅飞行单位（JumpJet=yes）」）。
- 可新增/已有/不可用三组数量与置灰逻辑随之更新；「不可用」菜单项文字后带原因。
- 顶部信息项改为显示「当前段类型：载具（JumpJet=yes/no）」。

### 3.2 字段说明维护入口（新文件，可用 `src/ui/FieldDocForm.cs`、`src/ui/FieldDocManagerForm.cs`）
1. **字段编辑页**：工具栏新增按钮「编辑本字段说明…」（未选行时提示）；点击打开 `FieldDocForm` 编辑当前选中行的字段（参数 scope=段类型对应 scope、key）。
2. **字段词典窗口**：每行加「编辑…」按钮/双击行为改为打开 `FieldDocForm`。
3. **菜单「工具 → 字段说明维护…」**：打开 `FieldDocManagerForm`：
   - 搜索框 + 列表（列：作用域/字段/缺省值/说明首 40 字/是否已改）；按钮：编辑、恢复默认、导出全部为 TSV（SaveFileDialog）、从 TSV 导入（OpenFileDialog→ImportAllTsv）、打开补丁文件所在文件夹；
   - 双击行 → `FieldDocForm`。
4. **`FieldDocForm`**（模态，约 760×560）：
   - 只读显示 作用域 / 字段名；
   - 可编辑：说明（多行 TextBox）、缺省值、章节、仅适用类型、排除类型（文本，逗号分隔英文类型名，附提示行解释 building/infantry/vehicle/aircraft）、需 JumpJet（CheckBox 三态：未覆盖/是/否）；
   - 按钮：保存到补丁（ApplyPatch+SavePatches，成功后 DialogResult.OK）、恢复默认（RemovePatch+SavePatches）、取消；
   - 保存前校验：说明不含 Tab/换行转换（多行说明改为 `\\n` 占位或直接禁止换行，二选一，简单起见把换行替换为空格并提示）。
5. **加载路径**：MainForm 中 `KnowledgeBase.Load(AppEnv.PatchPath)`；保存补丁后调用 `RefreshFieldMeta()`（重新 RebuildGrid / 重建字段词典显示 / 刷新菜单缓存）。
6. 文案/帮助/关于更新为 v1.03，并说明补丁文件位置与格式。

### 3.3 Lead 负责
- `AppEnv.AppVersion = "1.03"`；`AppEnv.PatchPath`（= `%APPDATA%\INI快速编辑器\字段说明补丁.tsv`）；窗口标题；AssemblyInfo 1.0.3.0。
- build.py 文件列表加入新 UI 文件。

## 4. 验收（Lead）

1. 数据：fields.tsv 9 列/462 行/default 122/AIBuildThis only=building/only+exclude ≥30/requires_jumpjet ≥6；sections.tsv 回到 9282（rulesmo 4744、PANTHER 21135）。
2. 编译 0 错误；selftest 全 PASS（含补丁机制、JumpJet 字段、类型判定新增用例）。
3. GUI 自动冒烟：载具段「不可用字段」包含 `AIBuildThis（仅建筑）`；JumpJet 字段对普通载具不可用；建筑段 `Speed（建筑无效）` 仍不可用；字段编辑入口存在。
4. 人工/脚本验证补丁：用 ImmuneToVeins 造一条补丁（改说明、default=no）→ 重启加载补丁后字段词典显示新说明；Export/Import 往返；补丁文件在 `%APPDATA%\INI快速编辑器\字段说明补丁.tsv`。
5. 游戏 ini 未被工具测试改动。
