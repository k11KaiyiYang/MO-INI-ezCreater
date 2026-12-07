using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

namespace IniEditorUI
{
    /// <summary>
    /// 带表头排序（左键 ▲/▼）与右键菜单（排序 / 复制 / 列筛选）的 ListView（v1.06）。
    /// - 左键点表头：升序 → 降序 → 取消排序；
    /// - 右键点表头：升序 / 降序 / 取消排序 / 复制本列内容；可过滤列额外提供「筛选：」多选子菜单；
    /// - 右键点数据行：由宿主通过 RowMenuProvider 填充菜单项（无则默认「复制整行」）。
    /// 主数据由 SetItems 提供，排序/过滤只影响显示；未调用 SetItems 时退化为普通排序，不崩。
    /// </summary>
    public class ListViewEx : ListView
    {
        /// <summary>数据行右键菜单构建回调：宿主向 items 里追加菜单项（可用 <paramref name="item"/> 取行数据）。</summary>
        public delegate void RowMenuBuilder(ListViewItem item, ToolStripItemCollection items);

        // ===== 原生消息 =====
        private const int WM_NOTIFY = 0x004E;
        private const int NM_RCLICK = -5;

        // ===== 内部模型 =====
        private sealed class ColumnFilter
        {
            public string Title = "";
            public List<string> FixedOptions;
        }

        private sealed class FilterOption
        {
            public string Key = "";
            public string Display = "";

            public override string ToString()
            {
                return Display == null ? "" : Display;
            }
        }

        private sealed class SortEntry
        {
            public ListViewItem Item;
            public int Index;
        }

        // ===== 状态 =====
        private List<ListViewItem> masterItems;
        private List<ListViewItem> fallbackItems;
        private readonly Dictionary<int, ColumnFilter> filterColumns = new Dictionary<int, ColumnFilter>();
        private readonly Dictionary<int, HashSet<string>> filters = new Dictionary<int, HashSet<string>>();
        private int sortColumn = -1;
        private bool sortAscending = true;
        private ContextMenuStrip activeMenu;

        /// <summary>数据行右键菜单构建器（可选）。</summary>
        public RowMenuBuilder RowMenuProvider { get; set; }

        public ListViewEx()
        {
            DoubleBuffered = true;
        }

        // ============================================================
        // 公共 API（SPEC V6/V7）
        // ============================================================
        /// <summary>设置主数据源；排序/过滤只影响显示，主数据不丢。</summary>
        public void SetItems(IEnumerable<ListViewItem> items)
        {
            masterItems = new List<ListViewItem>();
            fallbackItems = null;
            if (items != null)
            {
                foreach (ListViewItem item in items)
                {
                    if (item != null)
                    {
                        masterItems.Add(item);
                    }
                }
            }
            ApplyView();
        }

        /// <summary>标记某列可过滤（表头右键菜单里出现「筛选：」子菜单）。</summary>
        public void AddFilterColumn(int columnIndex, string filterTitle)
        {
            AddFilterColumn(columnIndex, filterTitle, null);
        }

        /// <summary>标记某列可过滤，并使用固定选项列表。</summary>
        public void AddFilterColumn(int columnIndex, string filterTitle, List<string> fixedOptions)
        {
            if (columnIndex < 0)
            {
                return;
            }
            ColumnFilter cf = new ColumnFilter();
            cf.Title = filterTitle == null ? "" : filterTitle;
            cf.FixedOptions = fixedOptions;
            filterColumns[columnIndex] = cf;
        }

        /// <summary>清除全部过滤条件（保留排序）。</summary>
        public void ClearFilters()
        {
            filters.Clear();
            ApplyView();
        }

        /// <summary>按列排序（程序调用）；columnIndex 越界或小于 0 时取消排序。</summary>
        public void SortBy(int columnIndex, bool ascending)
        {
            if (columnIndex < 0 || columnIndex >= Columns.Count)
            {
                sortColumn = -1;
            }
            else
            {
                sortColumn = columnIndex;
                sortAscending = ascending;
            }
            UpdateHeaderMarkers();
            ApplyView();
        }

        /// <summary>宿主按值设置某列过滤（values 为空表示清除该列过滤）。</summary>
        public void SetColumnFilter(int columnIndex, List<string> values)
        {
            if (columnIndex < 0 || columnIndex >= Columns.Count)
            {
                return;
            }
            if (values == null || values.Count == 0)
            {
                filters.Remove(columnIndex);
            }
            else
            {
                HashSet<string> set = new HashSet<string>(StringComparer.Ordinal);
                for (int i = 0; i < values.Count; i++)
                {
                    set.Add(values[i] == null ? "" : values[i]);
                }
                if (set.Count > 0)
                {
                    filters[columnIndex] = set;
                }
            }
            ApplyView();
        }

        /// <summary>清除某列过滤。</summary>
        public void ClearColumnFilter(int columnIndex)
        {
            filters.Remove(columnIndex);
            ApplyView();
        }

        /// <summary>当前显示（过滤后）的行数。</summary>
        public int VisibleCount
        {
            get { return Items.Count; }
        }

        /// <summary>重算显示：过滤 → 排序 → 重建 Items，并尽量保持选中项。</summary>
        public void ApplyView()
        {
            ListViewItem[] selected = new ListViewItem[SelectedItems.Count];
            for (int i = 0; i < selected.Length; i++)
            {
                selected[i] = SelectedItems[i];
            }
            ListViewItem focused = FocusedItem;

            List<ListViewItem> source = masterItems;
            bool hasMaster = source != null;
            if (!hasMaster)
            {
                if (fallbackItems == null)
                {
                    fallbackItems = new List<ListViewItem>();
                    for (int i = 0; i < Items.Count; i++)
                    {
                        fallbackItems.Add(Items[i]);
                    }
                }
                source = fallbackItems;
            }

            List<SortEntry> entries = new List<SortEntry>();
            for (int i = 0; i < source.Count; i++)
            {
                ListViewItem item = source[i];
                if (item == null)
                {
                    continue;
                }
                if (hasMaster && !RowPassesFilters(item))
                {
                    continue;
                }
                SortEntry entry = new SortEntry();
                entry.Item = item;
                entry.Index = i;
                entries.Add(entry);
            }

            if (sortColumn >= 0 && sortColumn < Columns.Count && entries.Count > 1)
            {
                entries.Sort(CompareEntries);
            }

            BeginUpdate();
            try
            {
                Items.Clear();
                for (int i = 0; i < entries.Count; i++)
                {
                    Items.Add(entries[i].Item);
                }
            }
            finally
            {
                EndUpdate();
            }

            try
            {
                for (int i = 0; i < selected.Length; i++)
                {
                    ListViewItem item = selected[i];
                    if (item != null && item.ListView == this)
                    {
                        item.Selected = true;
                    }
                }
                if (focused != null && focused.ListView == this && focused.Focused == false)
                {
                    focused.Focused = true;
                }
            }
            catch (Exception)
            {
            }
        }

        // ============================================================
        // 排序
        // ============================================================
        private int CompareEntries(SortEntry a, SortEntry b)
        {
            int cmp = CompareItems(a.Item, b.Item, sortColumn);
            if (cmp != 0)
            {
                return cmp;
            }
            return a.Index.CompareTo(b.Index);
        }

        private int CompareItems(ListViewItem a, ListViewItem b, int column)
        {
            string sa = CellText(a, column);
            string sb = CellText(b, column);
            bool emptyA = string.IsNullOrEmpty(sa);
            bool emptyB = string.IsNullOrEmpty(sb);
            if (emptyA && emptyB)
            {
                return 0;
            }
            if (emptyA)
            {
                return 1;
            }
            if (emptyB)
            {
                return -1;
            }
            double na;
            double nb;
            bool numA = TryNumber(sa, out na);
            bool numB = TryNumber(sb, out nb);
            int cmp;
            if (numA && numB)
            {
                cmp = na.CompareTo(nb);
            }
            else if (numA)
            {
                cmp = -1;
            }
            else if (numB)
            {
                cmp = 1;
            }
            else
            {
                cmp = StringComparer.CurrentCulture.Compare(sa, sb);
            }
            return sortAscending ? cmp : -cmp;
        }

        private static string CellText(ListViewItem item, int column)
        {
            if (item == null)
            {
                return "";
            }
            if (column <= 0)
            {
                return item.Text == null ? "" : item.Text;
            }
            if (column >= item.SubItems.Count)
            {
                return "";
            }
            return item.SubItems[column].Text == null ? "" : item.SubItems[column].Text;
        }

        private static bool TryNumber(string text, out double value)
        {
            value = 0;
            if (text == null)
            {
                return false;
            }
            string s = text.Trim();
            if (s.Length == 0)
            {
                return false;
            }
            long l;
            if (long.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out l))
            {
                value = l;
                return true;
            }
            double d;
            if (double.TryParse(s, NumberStyles.Float | NumberStyles.AllowThousands,
                CultureInfo.InvariantCulture, out d))
            {
                value = d;
                return true;
            }
            return false;
        }

        private void ToggleSort(int column)
        {
            if (column < 0 || column >= Columns.Count)
            {
                return;
            }
            if (sortColumn != column)
            {
                sortColumn = column;
                sortAscending = true;
            }
            else if (sortAscending)
            {
                sortAscending = false;
            }
            else
            {
                sortColumn = -1;
                sortAscending = true;
            }
            UpdateHeaderMarkers();
            ApplyView();
        }

        private void CancelSort()
        {
            sortColumn = -1;
            sortAscending = true;
            UpdateHeaderMarkers();
            ApplyView();
        }

        private void UpdateHeaderMarkers()
        {
            for (int i = 0; i < Columns.Count; i++)
            {
                string baseText = StripMarker(Columns[i].Text);
                if (i == sortColumn)
                {
                    baseText = baseText + (sortAscending ? " ▲" : " ▼");
                }
                if (!string.Equals(Columns[i].Text, baseText, StringComparison.Ordinal))
                {
                    Columns[i].Text = baseText;
                }
            }
        }

        private static string StripMarker(string text)
        {
            if (string.IsNullOrEmpty(text))
            {
                return "";
            }
            if (text.Length >= 2 && text.EndsWith(" ▲", StringComparison.Ordinal))
            {
                return text.Substring(0, text.Length - 2);
            }
            if (text.Length >= 2 && text.EndsWith(" ▼", StringComparison.Ordinal))
            {
                return text.Substring(0, text.Length - 2);
            }
            return text;
        }

        // ============================================================
        // 过滤
        // ============================================================
        private bool RowPassesFilters(ListViewItem item)
        {
            if (filters.Count == 0)
            {
                return true;
            }
            foreach (KeyValuePair<int, HashSet<string>> pair in filters)
            {
                HashSet<string> allowed = pair.Value;
                if (allowed == null || allowed.Count == 0)
                {
                    continue;
                }
                if (!allowed.Contains(CellText(item, pair.Key)))
                {
                    return false;
                }
            }
            return true;
        }

        private List<FilterOption> BuildFilterOptions(int columnIndex, ColumnFilter cf)
        {
            List<FilterOption> options = new List<FilterOption>();
            Dictionary<string, bool> seen = new Dictionary<string, bool>(StringComparer.Ordinal);
            List<string> raw = new List<string>();
            if (cf != null && cf.FixedOptions != null)
            {
                for (int i = 0; i < cf.FixedOptions.Count; i++)
                {
                    raw.Add(cf.FixedOptions[i]);
                }
            }
            else
            {
                List<ListViewItem> source = masterItems;
                if (source == null)
                {
                    source = new List<ListViewItem>();
                    for (int i = 0; i < Items.Count; i++)
                    {
                        source.Add(Items[i]);
                    }
                }
                for (int i = 0; i < source.Count; i++)
                {
                    raw.Add(CellText(source[i], columnIndex).Trim());
                }
            }
            raw.Sort(StringComparer.CurrentCulture);
            for (int i = 0; i < raw.Count; i++)
            {
                string key = raw[i] == null ? "" : raw[i];
                if (seen.ContainsKey(key))
                {
                    continue;
                }
                seen[key] = true;
                FilterOption opt = new FilterOption();
                opt.Key = key;
                opt.Display = key.Length == 0 ? "(空)" : key;
                options.Add(opt);
            }
            return options;
        }

        // ============================================================
        // 表头左键排序 / 右键菜单
        // ============================================================
        protected override void OnColumnClick(ColumnClickEventArgs e)
        {
            base.OnColumnClick(e);
            ToggleSort(e.Column);
        }

        protected override void WndProc(ref Message m)
        {
            try
            {
                if (m.Msg == WM_NOTIFY && m.LParam != IntPtr.Zero)
                {
                    NMHDR hdr = (NMHDR)Marshal.PtrToStructure(m.LParam, typeof(NMHDR));
                    if (hdr.code == NM_RCLICK)
                    {
                        int column = hdr.idFrom.ToInt32();
                        if (column >= 0 && column < Columns.Count)
                        {
                            ShowHeaderMenu(column);
                            return;
                        }
                    }
                }
            }
            catch (Exception)
            {
            }
            base.WndProc(ref m);
        }

        private void ShowHeaderMenu(int columnIndex)
        {
            if (columnIndex < 0 || columnIndex >= Columns.Count)
            {
                return;
            }
            if (activeMenu != null)
            {
                activeMenu.Dispose();
                activeMenu = null;
            }
            ContextMenuStrip menu = new ContextMenuStrip();
            menu.ShowImageMargin = false;
            menu.Font = this.Font;

            ToolStripMenuItem miAsc = new ToolStripMenuItem("升序排列");
            miAsc.Click += delegate { SortBy(columnIndex, true); };
            ToolStripMenuItem miDesc = new ToolStripMenuItem("降序排列");
            miDesc.Click += delegate { SortBy(columnIndex, false); };
            ToolStripMenuItem miCancel = new ToolStripMenuItem("取消排序");
            miCancel.Click += delegate { CancelSort(); };
            ToolStripMenuItem miCopyColumn = new ToolStripMenuItem("复制本列内容");
            miCopyColumn.Click += delegate { CopyColumn(columnIndex); };
            menu.Items.Add(miAsc);
            menu.Items.Add(miDesc);
            menu.Items.Add(miCancel);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(miCopyColumn);

            ColumnFilter cf;
            if (filterColumns.TryGetValue(columnIndex, out cf))
            {
                menu.Items.Add(new ToolStripSeparator());
                ToolStripMenuItem miFilter = new ToolStripMenuItem("筛选：" + (cf.Title == null ? "" : cf.Title));
                BuildFilterSubMenu(miFilter, columnIndex, cf);
                menu.Items.Add(miFilter);
            }

            activeMenu = menu;
            menu.Show(Control.MousePosition);
        }

        private void BuildFilterSubMenu(ToolStripMenuItem root, int columnIndex, ColumnFilter cf)
        {
            List<FilterOption> options = BuildFilterOptions(columnIndex, cf);
            HashSet<string> current;
            bool hasFilter = filters.TryGetValue(columnIndex, out current) && current != null && current.Count > 0;
            if (current == null)
            {
                current = new HashSet<string>(StringComparer.Ordinal);
            }
            for (int i = 0; i < options.Count; i++)
            {
                FilterOption opt = options[i];
                ToolStripMenuItem item = new ToolStripMenuItem(opt.Display);
                item.Tag = opt.Key;
                item.CheckOnClick = true;
                item.Checked = !hasFilter || current.Contains(opt.Key);
                item.Click += delegate { ApplyFilterFromMenu(columnIndex, root); };
                root.DropDownItems.Add(item);
            }
            root.DropDownItems.Add(new ToolStripSeparator());
            ToolStripMenuItem miAll = new ToolStripMenuItem("全选");
            miAll.Click += delegate
            {
                SetFilterItemsChecked(root, true);
                ApplyFilterFromMenu(columnIndex, root);
            };
            ToolStripMenuItem miNone = new ToolStripMenuItem("清空");
            miNone.Click += delegate
            {
                SetFilterItemsChecked(root, false);
                ApplyFilterFromMenu(columnIndex, root);
            };
            root.DropDownItems.Add(miAll);
            root.DropDownItems.Add(miNone);
        }

        private static void SetFilterItemsChecked(ToolStripMenuItem root, bool check)
        {
            if (root == null)
            {
                return;
            }
            for (int i = 0; i < root.DropDownItems.Count; i++)
            {
                ToolStripMenuItem item = root.DropDownItems[i] as ToolStripMenuItem;
                if (item != null && item.Tag != null)
                {
                    item.Checked = check;
                }
            }
        }

        private void ApplyFilterFromMenu(int columnIndex, ToolStripMenuItem root)
        {
            if (root == null)
            {
                return;
            }
            HashSet<string> keys = new HashSet<string>(StringComparer.Ordinal);
            int total = 0;
            int checkedCount = 0;
            for (int i = 0; i < root.DropDownItems.Count; i++)
            {
                ToolStripMenuItem item = root.DropDownItems[i] as ToolStripMenuItem;
                if (item == null || item.Tag == null)
                {
                    continue;
                }
                total++;
                if (item.Checked)
                {
                    checkedCount++;
                    keys.Add((string)item.Tag);
                }
            }
            if (total == 0 || checkedCount == 0 || checkedCount == total)
            {
                filters.Remove(columnIndex);
            }
            else
            {
                filters[columnIndex] = keys;
            }
            ApplyView();
        }

        // ============================================================
        // 数据行右键菜单
        // ============================================================
        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (e.Button != MouseButtons.Right)
            {
                return;
            }
            ListViewHitTestInfo hit = HitTest(e.Location);
            if (hit == null || hit.Item == null)
            {
                return;
            }
            ListViewItem item = hit.Item;
            try
            {
                item.Selected = true;
                item.Focused = true;
            }
            catch (Exception)
            {
            }
            ShowRowMenu(item);
        }

        private void ShowRowMenu(ListViewItem item)
        {
            if (activeMenu != null)
            {
                activeMenu.Dispose();
                activeMenu = null;
            }
            ContextMenuStrip menu = new ContextMenuStrip();
            menu.ShowImageMargin = false;
            menu.Font = this.Font;
            if (RowMenuProvider != null)
            {
                RowMenuProvider(item, menu.Items);
            }
            if (menu.Items.Count == 0)
            {
                ToolStripMenuItem miCopyRow = new ToolStripMenuItem("复制整行");
                miCopyRow.Click += delegate { CopyText(RowText(item)); };
                menu.Items.Add(miCopyRow);
            }
            activeMenu = menu;
            menu.Show(Control.MousePosition);
        }

        /// <summary>整行文本（SubItems 以 Tab 连接）。</summary>
        public static string RowText(ListViewItem item)
        {
            if (item == null)
            {
                return "";
            }
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < item.SubItems.Count; i++)
            {
                if (i > 0)
                {
                    sb.Append('\t');
                }
                sb.Append(item.SubItems[i].Text == null ? "" : item.SubItems[i].Text);
            }
            return sb.ToString();
        }

        /// <summary>复制文本到剪贴板（失败静默）。</summary>
        public static void CopyText(string text)
        {
            try
            {
                Clipboard.SetText(text == null ? "" : text);
            }
            catch (Exception)
            {
            }
        }

        private void CopyColumn(int columnIndex)
        {
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < Items.Count; i++)
            {
                if (i > 0)
                {
                    sb.AppendLine();
                }
                sb.Append(CellText(Items[i], columnIndex));
            }
            CopyText(sb.ToString());
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing && activeMenu != null)
            {
                activeMenu.Dispose();
                activeMenu = null;
            }
            base.Dispose(disposing);
        }

        // ============================================================
        // 原生结构
        // ============================================================
        [StructLayout(LayoutKind.Sequential)]
        private struct NMHDR
        {
            public IntPtr hwndFrom;
            public IntPtr idFrom;
            public int code;
        }
    }
}
