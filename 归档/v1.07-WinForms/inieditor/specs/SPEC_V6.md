# SPEC v6（程序版本 1.05）

在 SPEC_V5 基础上，本轮 3 件事。仍严格 C# 5 + legacy csc；不改游戏 ini；文件所有权不越界。

## 0. 需求

1. **工具菜单新增「回滚为原版 ini」**（带明确提示/警告）。
2. **表格表头增强**（全局）：点击表头排序（升/降，带 ▲/▼ 指示，数值列按数值比较）；可分类的列（类型/作用域等）表头加下拉菜单，多选过滤。
3. **字段说明编辑页**：删除「是否 JumpJet=yes」选项（与"喷气机/机场战机"重复）。

## 1. 回滚为原版 ini（Lead 实现 AppEnv；UI 挂菜单）

原版备份目录：`<GameRoot>\iniviewer\原版ini文件备份\`（内含 `rulesmo.ini` / `artmo.ini`）。

`Program.cs` 的 `AppEnv` 增加：
```csharp
public static string OriginalBackupDir { get; }          // 计算属性：<GameRoot>\iniviewer\原版ini文件备份
public static bool CanRestoreOriginal(out int fileCount, out string detail); // 统计存在且与当前不同的备份数
public static bool RestoreOriginalInis(out string message);
```
`RestoreOriginalInis` 行为：
1. 校验 GameRoot 有效、备份目录存在且至少一个备份文件存在；
2. 对每个存在的备份（rulesmo/artmo）：若当前文件与备份相同则跳过；不同则先把当前文件完整复制到 `AppEnv.BackupDir\yyyyMMdd-HHmmss-fff-回滚前_<文件名>`，再用备份覆盖；
3. 向 `AppEnv.BackupDir\变更日志.tsv` 追加 1 行/文件：`时间\t文件名\t(整文件)\t回滚为原版\t当前→原版\t-\t-`（没有表头则先写表头，复用 BackupManager 的表头格式）；
4. 返回 message（恢复了几个文件、备份位置、跳过原因）。

MainForm（UI-A 负责）：
- 菜单「工具」新增项「**回滚为原版 ini…**」；
- 点击时先 `CanRestoreOriginal`：备份缺失/全部相同 → 信息提示并返回；
- 否则弹**强警告**对话框（MessageBoxIcon.Warning，YesNo，默认 No）：
  「此操作会用 `iniviewer\原版ini文件备份\` 中的原版 rulesmo.ini / artmo.ini **覆盖**当前文件，你在游戏 ini 上的所有修改将被替换。
   当前文件会先自动完整备份到 `工具备份\…-回滚前_…`。请先关闭游戏。确定回滚吗？」
- 确认后调用 `AppEnv.RestoreOriginalInis`，成功后 `LoadAllData()` 重新加载并弹结果消息（含"知识库段数可能需重跑 extract_kb.py 同步"的提示）；
- 失败/部分失败用 MessageBox 展示 message。

## 2. 表头排序 / 下拉多选过滤（UI 通用控件）

新建 `src/ui/ListViewEx.cs`（UI-A 实现，UI-B 复用）：
```csharp
public class ListViewEx : ListView {
    public void SetItems(IEnumerable<ListViewItem> items);  // 主数据源（之后排序/过滤只影响显示）
    public void AddFilterColumn(int columnIndex, string filterTitle); // 标记该列可过滤，弹出选项由行文本去重生成
    public void AddFilterColumn(int columnIndex, string filterTitle, List<string> fixedOptions);
    public void ApplyView();       // 重算：过滤 → 排序 → 重建 Items
    public void ClearFilters();
    public void SortBy(int columnIndex, bool ascending);   // 程序调用
    public int VisibleCount { get; }
}
```
行为：
- 点击表头**文字区域**：排序切换（第一次升序、再点降序、再点取消排序回原顺序）；表头文本追加「 ▲」/「 ▼」；数值列（int/long/double 可解析）按数值比较，其它按 `StringComparer.CurrentCulture`（中文按系统排序）；空值排最后。
- 表头右侧绘制 ▼（约 16px 区域）：点击弹出 `ContextMenuStrip`，内含一个 `CheckedListBox`（高度最多 240，可滚动，选项=该列去重值+「全选」「清空」按钮），勾选即时过滤（多选，未勾选项隐藏）；再次点击 ▼ 保持已选状态；菜单关闭后仍生效。
- 过滤与排序作用于 `SetItems` 提供的主数据；空选项/全选=不过滤。
- 实现注意：OwnerDraw 表头（DrawColumnHeader）自行绘制文字+▼+排序箭头；MouseDown 命中测试区分"文字/箭头"；不要破坏原有 DoubleClick/SelectedIndexChanged 事件（`ApplyView` 后尽量保持选中行）。
- 保留原 `Items` 使用方式兼容：调用方改为 `SetItems`；若未调用 SetItems 则退化为普通 ListView 排序（不崩）。

**应用范围**（按文件分工）：
- UI-A（MainForm.cs）：搜索结果列表（类型列可多选过滤，类型显示文本如「载具」「视觉：载具」按纯类型值过滤——过滤选项从行文本去重即可）；「变更预览」列表（全列可排序）；「关联链接」页 Outgoing/Incoming（目标类型/来源类型可多选过滤，其余可排序）；字段词典窗口列表（作用域列可多选过滤+排序）；字段编辑 DataGridView 的列头点击排序（`SortMode=Automatic`；注意当前值列编辑与排序互不影响，选段时重置排序）。
- UI-B（CreatedForm.cs / FieldDocManagerForm.cs / CloneForm.cs）：CreatedForm 列表（类型列多选过滤+全列排序）；FieldDocManagerForm 列表（作用域多选过滤+全列排序）；CloneForm 差异列表（状态列多选过滤+全列排序）。

## 3. FieldDocForm 删除 JumpJet 选项（UI-B）

- 删除 `chkJumpjet` 控件及其布局/事件/计算代码；「适用范围」只保留 建筑/步兵/载具/机场战机 四个三态复选框。
- 保存补丁时 `FieldPatch.RequiresJumpjet` 固定写 `""`（不覆盖），即保留内置/已有数据里的 JumpJet 限制不受此页影响；界面不再展示该项。
- 帮助文案与 tooltip 同步删掉 JumpJet 选项说明；说明文档里 JumpJet 字段仍会按数据在「不可用字段」中显示「仅飞行单位（JumpJet=yes）」——这来自数据，不在此页编辑。

## 4. Lead

- 版本 1.05（AppEnv.AppVersion、AssemblyInfo 1.0.5.0）。
- 实现 AppEnv 回滚 API（见 §1）。
- build.py 加入 `ui/ListViewEx.cs`。
- 集成编译、selftest、GUI 自动化验收、说明书更新、清理中间产物、部署 exe。

## 5. 验收

1. `CanRestoreOriginal` / `RestoreOriginalInis`：在测试副本根目录上验证 —— 当前文件被覆盖为备份内容、当前版本出现在 `工具备份\…-回滚前_…`、变更日志追加行；备份缺失/相同文件时不误操作。
2. selftest 全 PASS。
3. GUI 自动化：
   - MainForm 搜索列表：点击「类型」表头排序（Items[0] 类型按升/降序变化，表头文本含 ▲/▼）；类型列过滤菜单设置后行数减少；「关联链接」列表可排序；
   - CreatedForm / FieldDocManagerForm / CloneForm 差异列表具备 ListViewEx 并有过滤器；
   - FieldDocForm 不再有 chkJumpjet 控件（反射字段为 null）、四个三态复选框仍存在且保存仍可用；
   - 菜单「回滚为原版 ini…」存在且点击路径可调用（自动化只校验菜单项存在与 AppEnv API 正确，不真正覆盖游戏 ini）。
4. `--smoke` 通过；游戏 ini 未被测试改动。
