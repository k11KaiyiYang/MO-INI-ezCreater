using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Text;
using System.Windows.Forms;
using IniTools;

namespace IniEditorUI
{
    /// <summary>
    /// 字段说明维护窗（v1.04）：搜索、逐条编辑/恢复默认、导出全部 TSV、从 TSV 导入。
    /// v1.04：窗口可缩放（Sizable + MinimumSize），底部固定按钮栏，缩放时按钮始终可见。
    /// 与主窗口共用同一个 KnowledgeBase 实例；关闭后由主窗口按 Changed 刷新表格。
    /// </summary>
    internal sealed class FieldDocManagerForm : Form
    {
        private readonly KnowledgeBase kb;

        private TextBox txtSearch;
        private ListViewEx lvFields;
        private Label lblCount;
        private Label lblPatch;

        /// <summary>本次窗口内是否发生过补丁变更（编辑/恢复默认/导入）。</summary>
        public bool Changed;

        private const int MaxRows = 3000;
        private string activeScopeFilter = "";

        public FieldDocManagerForm(KnowledgeBase kb)
        {
            this.kb = kb;
            InitializeComponent();
            // v1.07：窗口位置/大小记忆
            FormStateHelper.ApplyBounds(this, "FieldDocManagerForm");
            this.FormClosing += new FormClosingEventHandler(OnFormClosingState);
        }

        private void OnFormClosingState(object sender, FormClosingEventArgs e)
        {
            try
            {
                FormStateHelper.SaveBounds(this, "FieldDocManagerForm");
            }
            catch (Exception)
            {
            }
        }

        // ============================================================
        // 界面构建（纯代码，不使用 Designer）
        // ============================================================
        private void InitializeComponent()
        {
            this.SuspendLayout();

            this.Font = new Font("微软雅黑", 9f);
            this.AutoScaleMode = AutoScaleMode.None;
            this.Text = "字段说明维护" + (AppEnv.AppVersion.Length > 0 ? "（v" + AppEnv.AppVersion + "）" : "");
            this.ClientSize = new Size(980, 620);
            this.MinimumSize = new Size(820, 520);
            this.StartPosition = FormStartPosition.CenterParent;
            this.FormBorderStyle = FormBorderStyle.Sizable;
            this.MinimizeBox = false;
            this.MaximizeBox = true;
            this.ShowInTaskbar = false;

            // ---------- 顶部：搜索 + 补丁路径 ----------
            Panel top = new Panel();
            top.Dock = DockStyle.Top;
            top.Height = 76;

            Label lblSearch = new Label();
            lblSearch.Text = "搜索：";
            lblSearch.AutoSize = true;
            lblSearch.Location = new Point(10, 14);

            txtSearch = new TextBox();
            txtSearch.Location = new Point(58, 10);
            txtSearch.Width = 820;
            txtSearch.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            txtSearch.TextChanged += new EventHandler(OnSearchChanged);

            Button btnSearch = new Button();
            btnSearch.Text = "搜索";
            btnSearch.Size = new Size(78, 27);
            btnSearch.Location = new Point(886, 9);
            btnSearch.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnSearch.Click += new EventHandler(OnSearchChanged);

            lblPatch = new Label();
            lblPatch.AutoSize = true;
            lblPatch.MaximumSize = new Size(950, 0);
            lblPatch.Location = new Point(10, 44);
            lblPatch.ForeColor = Color.DimGray;

            top.Controls.Add(lblSearch);
            top.Controls.Add(txtSearch);
            top.Controls.Add(btnSearch);
            top.Controls.Add(lblPatch);
            top.Resize += new EventHandler(OnTopResize);

            // ---------- 中部：列表 ----------
            lvFields = new ListViewEx();
            lvFields.Dock = DockStyle.Fill;
            lvFields.View = View.Details;
            lvFields.FullRowSelect = true;
            lvFields.GridLines = true;
            lvFields.MultiSelect = false;
            lvFields.HideSelection = false;
            lvFields.ShowItemToolTips = true;
            lvFields.Columns.Add("作用域", 100, HorizontalAlignment.Left);
            lvFields.Columns.Add("字段", 190, HorizontalAlignment.Left);
            lvFields.Columns.Add("缺省值", 140, HorizontalAlignment.Left);
            lvFields.Columns.Add("说明（首段）", 460, HorizontalAlignment.Left);
            lvFields.Columns.Add("是否已改", 70, HorizontalAlignment.Left);
            // v1.05：作用域列支持表头下拉多选过滤；所有列点击表头排序（ListViewEx）
            lvFields.AddFilterColumn(0, "作用域");
            lvFields.DoubleClick += new EventHandler(OnRowDoubleClick);
            lvFields.KeyDown += new KeyEventHandler(OnRowKeyDown);
            // v1.06：数据行右键菜单（ListViewEx 负责弹出，本窗口填菜单项）
            lvFields.RowMenuProvider = delegate(ListViewItem item, ToolStripItemCollection items)
            {
                BuildRowMenu(item, items);
            };

            // ---------- 底部：统计 + 固定按钮栏（Dock=Bottom，缩放时始终可见） ----------
            Panel bottom = new Panel();
            bottom.Dock = DockStyle.Bottom;
            bottom.Height = 94;

            FlowLayoutPanel flowBtns = new FlowLayoutPanel();
            flowBtns.Dock = DockStyle.Bottom;
            flowBtns.Height = 42;
            flowBtns.FlowDirection = FlowDirection.RightToLeft;
            flowBtns.WrapContents = false;
            flowBtns.Padding = new Padding(0, 6, 10, 0);

            Button btnClose = new Button();
            btnClose.Text = "关闭";
            btnClose.Size = new Size(84, 28);
            btnClose.Margin = new Padding(8, 0, 0, 0);
            btnClose.DialogResult = DialogResult.Cancel;

            Button btnFolder = new Button();
            btnFolder.Text = "打开补丁文件夹";
            btnFolder.Size = new Size(130, 28);
            btnFolder.Margin = new Padding(8, 0, 0, 0);
            btnFolder.Click += new EventHandler(OnOpenFolderClick);

            Button btnImport = new Button();
            btnImport.Text = "从 TSV 导入…";
            btnImport.Size = new Size(125, 28);
            btnImport.Margin = new Padding(8, 0, 0, 0);
            btnImport.Click += new EventHandler(OnImportClick);

            Button btnExport = new Button();
            btnExport.Text = "导出全部为 TSV…";
            btnExport.Size = new Size(130, 28);
            btnExport.Margin = new Padding(8, 0, 0, 0);
            btnExport.Click += new EventHandler(OnExportClick);

            Button btnReset = new Button();
            btnReset.Text = "恢复默认";
            btnReset.Size = new Size(100, 28);
            btnReset.Margin = new Padding(8, 0, 0, 0);
            btnReset.Click += new EventHandler(OnResetClick);

            Button btnEdit = new Button();
            btnEdit.Text = "编辑…";
            btnEdit.Size = new Size(90, 28);
            btnEdit.Margin = new Padding(8, 0, 0, 0);
            btnEdit.Click += new EventHandler(OnEditClick);

            flowBtns.Controls.Add(btnClose);
            flowBtns.Controls.Add(btnFolder);
            flowBtns.Controls.Add(btnImport);
            flowBtns.Controls.Add(btnExport);
            flowBtns.Controls.Add(btnReset);
            flowBtns.Controls.Add(btnEdit);

            lblCount = new Label();
            lblCount.Dock = DockStyle.Top;
            lblCount.Height = 24;
            lblCount.Padding = new Padding(10, 0, 0, 0);
            lblCount.TextAlign = ContentAlignment.MiddleLeft;
            lblCount.ForeColor = Color.DimGray;

            Label lblHelp = new Label();
            lblHelp.Text = "双击行可编辑该字段说明；「是否已改」表示已有补丁覆盖；导入/导出使用 9 列 TSV（与内置 fields.tsv 同格式）。窗口可拖动缩放。";
            lblHelp.Dock = DockStyle.Top;
            lblHelp.Height = 24;
            lblHelp.Padding = new Padding(10, 0, 0, 0);
            lblHelp.TextAlign = ContentAlignment.MiddleLeft;
            lblHelp.AutoEllipsis = true;
            lblHelp.ForeColor = Color.DimGray;

            bottom.Controls.Add(flowBtns);
            bottom.Controls.Add(lblHelp);
            bottom.Controls.Add(lblCount);

            this.Controls.Add(lvFields);
            this.Controls.Add(bottom);
            this.Controls.Add(top);
            this.CancelButton = btnClose;

            this.Load += new EventHandler(OnFormLoad);
            this.ResumeLayout(false);
        }

        private void OnTopResize(object sender, EventArgs e)
        {
            if (lblPatch != null)
            {
                lblPatch.MaximumSize = new Size(Math.Max(200, this.Width - 60), 0);
            }
        }

        // ============================================================
        // 列表
        // ============================================================
        private void OnFormLoad(object sender, EventArgs e)
        {
            lblPatch.Text = "补丁文件：" + PatchPathText();
            LoadList();
        }

        private void OnSearchChanged(object sender, EventArgs e)
        {
            LoadList();
        }

        private void LoadList()
        {
            string q = txtSearch.Text == null ? "" : txtSearch.Text.Trim().ToLowerInvariant();
            if (kb == null || kb.Fields == null)
            {
                lvFields.SetItems(new List<ListViewItem>());
                lvFields.ApplyView();
                lblCount.Text = "知识库未加载。";
                return;
            }
            int total = 0;
            int overridden = 0;
            int added = 0;
            List<ListViewItem> items = new List<ListViewItem>();

            for (int i = 0; i < kb.Fields.Count; i++)
            {
                FieldInfo fi = kb.Fields[i];
                if (fi == null || string.IsNullOrEmpty(fi.Key))
                {
                    continue;
                }
                total++;
                bool isOverridden = false;
                try
                {
                    isOverridden = kb.IsOverridden(fi.Scope, fi.Key);
                }
                catch (Exception)
                {
                    isOverridden = false;
                }
                if (isOverridden)
                {
                    overridden++;
                }
                if (q.Length > 0 && !Match(fi, q))
                {
                    continue;
                }
                if (added >= MaxRows)
                {
                    continue;
                }
                string desc = fi.Desc == null ? "" : fi.Desc.Trim();
                string descFirst = FirstLine(desc, 90);
                ListViewItem item = new ListViewItem(fi.ScopeCn == null ? "" : fi.ScopeCn);
                item.SubItems.Add(fi.Key);
                item.SubItems.Add(string.IsNullOrEmpty(fi.DefaultValue) ? "（未注明）" : fi.DefaultValue);
                item.SubItems.Add(descFirst);
                item.SubItems.Add(isOverridden ? "已改" : "");
                item.ToolTipText = desc;
                item.Tag = fi;
                if (isOverridden)
                {
                    item.ForeColor = Color.FromArgb(0, 96, 160);
                }
                items.Add(item);
                added++;
            }

            // v1.05：主数据交给 ListViewEx，排序/过滤只影响显示
            lvFields.SetItems(items);
            lvFields.ApplyView();
            int shown = lvFields.VisibleCount;

            lblCount.Text = string.Format("共 {0} 条字段（显示 {1} 条，其中补丁已改 {2} 条）", total, shown, overridden);
        }

        private static bool Match(FieldInfo fi, string q)
        {
            return Contains(fi.Key, q) || Contains(fi.Scope, q) || Contains(fi.Desc, q);
        }

        private static bool Contains(string text, string q)
        {
            if (text == null || text.Length == 0 || q == null || q.Length == 0)
            {
                return false;
            }
            return text.ToLowerInvariant().IndexOf(q, StringComparison.Ordinal) >= 0;
        }

        private static string FirstLine(string text, int maxLen)
        {
            if (string.IsNullOrEmpty(text))
            {
                return "";
            }
            string s = text.Replace('\r', ' ').Replace('\n', ' ').Trim();
            if (s.Length > maxLen)
            {
                s = s.Substring(0, maxLen) + "…";
            }
            return s;
        }

        private FieldInfo SelectedField()
        {
            if (lvFields.SelectedItems.Count == 0)
            {
                return null;
            }
            return lvFields.SelectedItems[0].Tag as FieldInfo;
        }

        // ============================================================
        // 操作
        // ============================================================
        private void OnRowDoubleClick(object sender, EventArgs e)
        {
            EditSelected();
        }

        private void OnRowKeyDown(object sender, KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Enter)
            {
                EditSelected();
                e.Handled = true;
                e.SuppressKeyPress = true;
            }
        }

        private void OnEditClick(object sender, EventArgs e)
        {
            EditSelected();
        }

        private void EditSelected()
        {
            FieldInfo fi = SelectedField();
            if (fi == null)
            {
                MessageBox.Show(this, "请先在列表中选择一个字段。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            EditField(fi);
        }

        private void EditField(FieldInfo fi)
        {
            if (fi == null)
            {
                return;
            }
            if (FieldDocForm.Edit(this, kb, fi.Scope, fi.Key))
            {
                Changed = true;
                LoadList();
            }
        }

        // ============================================================
        // v1.06：数据行右键菜单
        // ============================================================
        private void BuildRowMenu(ListViewItem item, ToolStripItemCollection items)
        {
            FieldInfo fi = item == null ? null : item.Tag as FieldInfo;
            if (fi == null || items == null)
            {
                return;
            }
            string scopeText = fi.ScopeCn == null ? "" : fi.ScopeCn;

            ToolStripItem miEdit = items.Add("编辑此字段说明…");
            miEdit.Click += delegate { EditField(fi); };

            ToolStripItem miCopyKey = items.Add("复制字段名");
            miCopyKey.Click += delegate { ListViewEx.CopyText(fi.Key); };

            ToolStripItem miCopyDesc = items.Add("复制说明");
            miCopyDesc.Enabled = !string.IsNullOrEmpty(fi.Desc);
            miCopyDesc.Click += delegate { ListViewEx.CopyText(fi.Desc); };

            items.Add(new ToolStripSeparator());
            bool active = string.Equals(activeScopeFilter, scopeText, StringComparison.Ordinal);
            ToolStripItem miFilter = items.Add(active
                ? string.Format("清除作用域筛选（{0}）", scopeText)
                : string.Format("按作用域筛选（{0}）", scopeText));
            miFilter.Click += delegate
            {
                if (active)
                {
                    activeScopeFilter = "";
                    lvFields.ClearColumnFilter(0);
                }
                else
                {
                    activeScopeFilter = scopeText;
                    List<string> values = new List<string>();
                    values.Add(scopeText);
                    lvFields.SetColumnFilter(0, values);
                }
                LoadList();
            };
        }

        private void OnResetClick(object sender, EventArgs e)
        {
            FieldInfo fi = SelectedField();
            if (fi == null)
            {
                MessageBox.Show(this, "请先在列表中选择一个字段。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            if (MessageBox.Show(this,
                "恢复默认将删除字段 [" + fi.Key + "] 的补丁覆盖，回到内置说明。确定吗？",
                "确认恢复默认", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
            {
                return;
            }
            try
            {
                kb.RemovePatch(fi.Scope, fi.Key);
                kb.SavePatches();
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "恢复默认失败：" + ex.Message, "错误",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }
            Changed = true;
            LoadList();
            MessageBox.Show(this, "已恢复内置说明（补丁已更新）。", "完成",
                MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        private void OnExportClick(object sender, EventArgs e)
        {
            string text;
            try
            {
                text = kb.ExportAllTsv();
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "导出失败：" + ex.Message, "错误",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }
            using (SaveFileDialog dlg = new SaveFileDialog())
            {
                dlg.Title = "导出全部字段说明为 TSV";
                dlg.Filter = "TSV 文件|*.tsv|文本文件|*.txt|所有文件|*.*";
                dlg.FileName = "字段说明.tsv";
                string dir = PatchDirectory();
                if (dir.Length > 0 && Directory.Exists(dir))
                {
                    dlg.InitialDirectory = dir;
                }
                if (dlg.ShowDialog(this) != DialogResult.OK)
                {
                    return;
                }
                try
                {
                    File.WriteAllText(dlg.FileName, text, new UTF8Encoding(false));
                }
                catch (Exception ex)
                {
                    MessageBox.Show(this, "写入文件失败：" + ex.Message, "错误",
                        MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return;
                }
                MessageBox.Show(this, "已导出到：\n" + dlg.FileName, "导出成功",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
        }

        private void OnImportClick(object sender, EventArgs e)
        {
            using (OpenFileDialog dlg = new OpenFileDialog())
            {
                dlg.Title = "从 TSV 导入字段说明（差异写入补丁）";
                dlg.Filter = "TSV / 文本文件|*.tsv;*.txt|所有文件|*.*";
                string dir = PatchDirectory();
                if (dir.Length > 0 && Directory.Exists(dir))
                {
                    dlg.InitialDirectory = dir;
                }
                if (dlg.ShowDialog(this) != DialogResult.OK)
                {
                    return;
                }
                string text;
                try
                {
                    text = File.ReadAllText(dlg.FileName, Encoding.UTF8);
                }
                catch (Exception ex)
                {
                    MessageBox.Show(this, "读取文件失败：" + ex.Message, "错误",
                        MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return;
                }
                if (MessageBox.Show(this,
                    "将读取该 TSV，并把与内置知识库不同的行写入字段说明补丁。确定导入吗？",
                    "确认导入", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
                {
                    return;
                }
                try
                {
                    kb.ImportAllTsv(text);
                    kb.SavePatches();
                }
                catch (Exception ex)
                {
                    MessageBox.Show(this, "导入失败：" + ex.Message, "错误",
                        MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return;
                }
                Changed = true;
                LoadList();
                MessageBox.Show(this, "已导入并写入补丁文件：\n" + PatchPathText(), "导入成功",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
        }

        private void OnOpenFolderClick(object sender, EventArgs e)
        {
            string dir = PatchDirectory();
            if (dir.Length == 0)
            {
                MessageBox.Show(this, "尚未设置补丁文件路径。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            try
            {
                if (!Directory.Exists(dir))
                {
                    Directory.CreateDirectory(dir);
                }
                System.Diagnostics.Process.Start(dir);
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "无法打开目录：" + ex.Message, "错误",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        // ============================================================
        // 路径
        // ============================================================
        private string PatchPathText()
        {
            if (kb != null && !string.IsNullOrEmpty(kb.PatchPath))
            {
                return kb.PatchPath;
            }
            if (!string.IsNullOrEmpty(AppEnv.PatchPath))
            {
                return AppEnv.PatchPath;
            }
            return "(未设置补丁路径)";
        }

        private string PatchDirectory()
        {
            string path = PatchPathText();
            if (path.Length == 0 || path == "(未设置补丁路径)")
            {
                return "";
            }
            try
            {
                string dir = Path.GetDirectoryName(path);
                return dir == null ? "" : dir;
            }
            catch (Exception)
            {
                return "";
            }
        }
    }
}
