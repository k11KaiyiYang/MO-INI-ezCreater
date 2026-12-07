# SPEC v3（程序版本 1.02）

在 SPEC.md / SPEC_V2.md 基础上的第三轮增补，**优先级最高**。仍严格 C# 5 + legacy csc；文件所有权不越界；不要改游戏 ini。

## 0. 本轮需求

1. 程序版本号改为 **1.02**（显示在窗口标题、关于、使用说明）。
2. 删除上次的中间产物（Lead 负责：`一键构建.cmd`、`build/` 目录、`tests/` 等）。
3. **字段表恢复「说明」列**，形成四列：`字段 | 当前值（可编辑） | 说明（只读） | 缺省值（只读）`。
   - 说明 = 字段说明原文，**去掉开头的"建议值/参考值"前缀**（例如原 `2300；最大生命值…` → `最大生命值…`）。
   - 缺省值：① 词典有明确缺省值则显示；② 否则若当前段是克隆段（段内标记 `克隆自：X`），显示**原单位 X 同名行的值**；③ 都没有显示灰色「（未注明）」。
   - 说明列 tooltip：完整说明 + `——章节`；缺省值列 tooltip：取值来源（"词典缺省值" / "取自原型单位 X"）。
4. **「新增字段」改为下拉菜单**，包含四组：
   - **可新增字段**：适用于当前段类型、且当前段尚未包含的字段（点击即新增，值自动填该字段的解析缺省值）；
   - **已有字段**：当前段已存在的字段（点击跳转到该行并选中高亮，若被字段筛选隐藏则先清空筛选）；
   - **不可用字段**：适用于该作用域但被单位类型限制排除的字段（如建筑段里的"非载具无效"字段），菜单项**置灰不可点**，文字后标注原因，如 `Speed（建筑无效）`；
   - **高级：手动写入字段…**：保留现有 NewFieldForm 手动输入 key/value。

## 1. 数据层（kb-data，改 tools/extract_kb.py 并重生成 gen/fields.tsv）

`fields.tsv` 变为 **8 列**（顺序固定）：
`scope  key  desc  ref  chapter  default  only_types  exclude_types`

- **desc 清洗**：原逻辑会抽出 ref（desc 开头形如 `2300；` 的示例值）。现在若 ref 抽取成功，则 `desc` = 去掉 `ref + '；'` 后的剩余文本；`ref` 列保留原值（UI 不再使用）。若没有 ref，desc 原样。同时去掉 desc 末尾多余空白。
- **only_types / exclude_types**：从 desc 文本按下列规则抽取（英文小写，逗号分隔，空表示无限制）：
  - `非载具无效` → only_types=`vehicle`
  - `非机场战机无效` → only_types=`aircraft`
  - 形如 `建筑无效`、`步兵无效`、`载具无效`、`机场战机无效`（且**前面没有紧邻"非"字**）→ 追加到 exclude_types 对应英文：
    `建筑`→building、`步兵`→infantry、`载具`→vehicle、`机场战机`→aircraft
  - 同一段命中多个（如 `建筑和机场战机无效`，即 "X和Y无效"）→ 都追加 exclude_types。
  - 只做上述确定性规则；"飞行载具/飞行步兵无效"等复合说法忽略（不猜）。
- 重新生成后自检：数据行仍是 462；default 非空仍为 122；8 列；至少 30 行有 only/exclude；`Speed` exclude 含 building；`CrushSound`/`Spawns`/`Brawlerable`（有则）only=vehicle；`Reload` exclude 含 aircraft；打印 15 条样例（key / only / exclude / 清洗后 desc 前 40 字）。
- 更新 `gen/kb_report.txt`：desc 前缀剥离数量、only/exclude 统计与样例。

## 2. 核心层（kb-core，Knowledge.cs / IniDocument.cs / SelfTest.cs）

```csharp
// Knowledge.cs —— FieldInfo 增补
public class FieldInfo {
    // ...原有 scope/key/desc/ref/chapter/default...
    public string OnlyTypes;      // 逗号分隔小写类型；空=不限
    public string ExcludeTypes;   // 逗号分隔小写类型；空=不排除
    public bool IsApplicable(string sectionType); // 见下
}

public class KnowledgeBase {
    // 新增：按段类型给出该作用域的全部候选字段（同 key 去重，按 key 字母序）
    public List<FieldInfo> CandidateFields(string sectionType);
}

// IsApplicable 规则：
// sectionType 取 building/infantry/vehicle/aircraft/weapon/projectile/warhead/superweapon/animation/art/global/other
// 1) OnlyTypes 非空 → sectionType 必须在 OnlyTypes 列表中才 true；
// 2) sectionType 在 ExcludeTypes 列表中 → false；
// 3) 否则 true。
// CandidateFields：PreferredScope(sectionType) 得到 scope，取所有该 scope 字段，按 key 去重（首个为准），按 key 排序。
```

`IniDocument.cs` 增加便捷方法（供 UI 做"缺省值回退到原型单位"）：
```csharp
// 返回该段的克隆来源（标记 `克隆自：X` 的值），无则 ""。内部可用 FindCreatedSections 或直接扫标记。
public string GetCloneSource(string sectionName);
```

`SelfTest.cs` 增补用例：
- `FieldInfo.IsApplicable`：构造/取真实字段验证（如 `Speed` 对 building=false、对 vehicle=true；`CrushSound` 对 infantry=false、vehicle=true）。
- `KnowledgeBase.CandidateFields("vehicle")` 数量 >100、无重复 key。
- `GetCloneSource`：对克隆出的 UITEST 段能返回 PANTHER，普通 PANTHER 段返回 ""。
- 数据列兼容：若 fields.tsv 仍是旧 6 列（Only/Exclude 为空）也不崩。

## 3. 界面层（kb-ui，MainForm.cs）

### 3.1 四列表格
- 新建列顺序：`colKey(字段)` / `colValue(当前值,可编辑)` / `colDesc(说明,只读,AutoSize Fill 约 38%)` / `colDefault(缺省值,只读,Fill 约 14%)`。
- 说明列：显示 `FieldInfo.Desc`（已无建议值前缀），`WrapMode=True` 自动换行；单元格 tooltip = `Desc + "\n——" + Chapter`。
- 缺省值列：`ResolveDefault(rd, out source)` 结果；空显示「（未注明）」灰色；tooltip = "词典缺省值" 或 "取自原型单位 X（克隆自）"。
- 删除旧的 colNote 三列逻辑，注意所有引用 `colNote.Index` / `colValue.Index` / 列数的地方同步修改。
- RowData 增加：`public string Desc = "";`（说明）与 `public string DefaultSource = "";`。

### 3.2 缺省值解析（UI 方法）
```
string ResolveDefault(RowData rd, out string source)
1) FieldInfo fi = kb.BestField(sectionType, rd.Key); fi.DefaultValue 非空 → (DefaultValue, "词典缺省值")
2) string baseName = CloneSourceOf(currentSection)；若非空且当前文档有该段：
   string v = currentDoc.GetValue(baseName, rd.Key); 若非 null/空 → (v, "取自原型单位 " + baseName)
3) ("", "")
```
- `CloneSourceOf` 结果缓存到 Dictionary（段名小写→来源），在 `LoadAllData` / 保存成功 / 克隆完成后刷新（用 `doc.FindCreatedSections()`）。
- 新增字段时初始值同样用 ResolveDefault。

### 3.3 新增字段下拉菜单
- 把 `btnAddField` 点击改为弹出 `ContextMenuStrip`（btnAddField.Click → menu.Show(btnAddField, new Point(0, btnAddField.Height))），菜单构建方法 `BuildAddFieldMenu()`：
  - 顶部信息项（禁用）：`当前段类型：载具`；
  - `可新增字段（N）` → 子菜单：每项 key（若缺省值非空，文字后加 ` = 值`）；点击 `AddFieldFromMenu(fi)`：`currentDoc.AddOrSetKey(section, fi.Key, ResolveDefaultFor(fi))`，然后重建表格、定位到新行并高亮；
  - `已有字段（M）` → 子菜单：每项 key；点击 `JumpToField(key)`：若 `txtFieldFilter` 有内容先清空，重建表格，按 key 找 `allRows` 索引（不区分大小写），`dgvFields.CurrentCell = row.Cells[colValue.Index]`、`row.Selected = true`、`FirstDisplayedScrollingRowIndex = row.Index`，状态栏提示"已定位字段 xxx"；
  - `不可用字段（K）` → 子菜单：项 `key（原因）`，`Enabled=false`；原因由 FieldInfo 的 only/exclude 生成，如 `建筑无效`、`仅载具`；
  - 分隔线 + `高级：手动写入字段…` → 原 `OnAddFieldClick` 的 NewFieldForm 流程。
  - 候选集：`kb.CandidateFields(sectionType)`；已有 = 当前段 GetKeyValues 的 key 集合（不区分大小写）；可新增 = 候选 − 已有 − 不可用；不可用 = 候选里 `IsApplicable(type)==false`。
  - 若可新增/已有数量为 0，子菜单放一个禁用项「（无）」。菜单项很多时（>80）在子菜单末尾加「选择窗中搜索…」打开一个小选择对话框（可用现有 NewFieldForm 风格，带过滤框）——可选实现，若实现成本高则只保留子菜单滚动。
- 保留原「删除字段」「撤销本段修改」按钮逻辑不变。
- 说明/缺省值列都不要可编辑；只有当前值列触发 SetValue 逻辑（现有 CellValidating/CellEndEdit 判断已用 colValue，注意列索引变化后仍正确）。

## 4. 版本与提示文字（Lead 负责，UI 配合）
- `AppEnv.AppVersion = "1.02"`；主窗体标题 `心灵终结 INI 快速编辑器 v1.02`。
- 关于/帮助文本提到版本 1.02、四列说明、缺省值回退规则、新增字段下拉菜单。
- 新增 `src/AssemblyInfo.cs`（AssemblyVersion/FileVersion 1.0.2），build.py 加入编译列表。

## 5. 验收（Lead）
1. 数据：fields.tsv 8 列 / 462 行 / default 122 / only+exclude ≥30 行；desc 无 `数字；` 前缀残留（抽查）。
2. 编译 0 错误；selftest 全 PASS（含新增用例）。
3. uitest 扩展（Lead 写或改）：IsApplicable、CandidateFields、GetCloneSource、ResolveDefault 的等价逻辑（可只测核心部分）。
4. `--smoke` 通过；人工：选 PANTHER → 四列显示正常；「新增字段」菜单四组正常；克隆段（标记）缺省值列显示原型单位值。
5. 游戏 ini 未被测试修改。
