using System;
using System.Collections.Generic;
using System.Drawing;
using System.Windows.Forms;
using IniTools;

namespace IniEditorUI
{
    /// <summary>
    /// 「我创建的段」对话框：扫描 rulesmo.ini / artmo.ini 中的程序标记注释（[INI快速编辑器]），
    /// 列出所有由本程序创建/注册的段，双击即可让主窗口跳转到该段。
    /// </summary>
    public class CreatedForm : Form
    {
        // ===== 依赖 =====
        private readonly KnowledgeBase kb;
        private readonly IniDocument rulesDoc;
        private readonly IniDocument artDoc;

        // ===== 控件 =====
        private TextBox txtFilter;
        private ListViewEx lvCreated;
        private Label lblCount;

        // ===== 结果（双击后由调用方读取） =====
        public string SelectedFile = "";
        public string SelectedSection = "";
        public string SelectedType = "";

        private List<CreatedRow> allRows = new List<CreatedRow>();
        private string activeTypeFilter = "";

        /// <summary>列表行模型：保留标记注释里的全部信息。</summary>
        private sealed class CreatedRow
        {
            public string File = "";        // rulesmo / artmo
            public string FileLabel = "";   // rulesmo.ini / artmo.ini
            public string Section = "";
            public string CnName = "";
            public string EnName = "";
            public string CreatedAt = "";
            public string Source = "";
            public int Line;
            public string Type = "";        // KB 中的类型 id
            public bool TypeKnown;          // KB 是否查到该段类型（查不到显示「—」）
        }

        public CreatedForm(KnowledgeBase kb, IniDocument rules, IniDocument art)
        {
            this.kb = kb;
            this.rulesDoc = rules;
            this.artDoc = art;
            InitializeComponent();
            // v1.07：窗口位置/大小记忆
            FormStateHelper.ApplyBounds(this, "CreatedForm");
            this.FormClosing += new FormClosingEventHandler(OnFormClosingState);
        }

        private void OnFormClosingState(object sender, FormClosingEventArgs e)
        {
            try
            {
                FormStateHelper.SaveBounds(this, "CreatedForm");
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

            Font uiFont = new Font("微软雅黑", 9f);
            this.Font = uiFont;
            this.AutoScaleMode = AutoScaleMode.None;
            this.Text = "我创建的段";
            this.ClientSize = new Size(900, 520);
            this.StartPosition = FormStartPosition.CenterParent;
            this.MinimizeBox = false;
            this.MaximizeBox = false;
            this.ShowInTaskbar = false;

            // ---------- 顶部：筛选 + 刷新 ----------
            Panel top = new Panel();
            top.Dock = DockStyle.Top;
            top.Height = 44;

            Label lblFilter = new Label();
            lblFilter.Text = "筛选：";
            lblFilter.AutoSize = true;
            lblFilter.Location = new Point(10, 15);

            txtFilter = new TextBox();
            txtFilter.Location = new Point(58, 11);
            txtFilter.Width = 520;
            txtFilter.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            txtFilter.TextChanged += new EventHandler(OnFilterChanged);

            Button btnRefresh = new Button();
            btnRefresh.Text = "刷新";
            btnRefresh.Size = new Size(80, 27);
            btnRefresh.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnRefresh.Location = new Point(this.ClientSize.Width - 92, 9);
            btnRefresh.Click += new EventHandler(OnRefreshClick);

            top.Controls.Add(lblFilter);
            top.Controls.Add(txtFilter);
            top.Controls.Add(btnRefresh);

            // ---------- 中部：列表 ----------
            lvCreated = new ListViewEx();
            lvCreated.Dock = DockStyle.Fill;
            lvCreated.View = View.Details;
            lvCreated.FullRowSelect = true;
            lvCreated.GridLines = true;
            lvCreated.MultiSelect = false;
            lvCreated.HideSelection = false;
            lvCreated.ShowItemToolTips = true;
            lvCreated.Columns.Add("类型", 76, HorizontalAlignment.Left);
            lvCreated.Columns.Add("段名", 172, HorizontalAlignment.Left);
            lvCreated.Columns.Add("中文名", 130, HorizontalAlignment.Left);
            lvCreated.Columns.Add("英文名", 130, HorizontalAlignment.Left);
            lvCreated.Columns.Add("创建时间", 136, HorizontalAlignment.Left);
            lvCreated.Columns.Add("克隆自", 120, HorizontalAlignment.Left);
            lvCreated.Columns.Add("文件", 88, HorizontalAlignment.Left);
            lvCreated.Columns.Add("行号", 56, HorizontalAlignment.Right);
            // v1.05：类型列支持表头下拉多选过滤；所有列点击表头排序（ListViewEx）
            lvCreated.AddFilterColumn(0, "类型");
            lvCreated.DoubleClick += new EventHandler(OnRowDoubleClick);
            lvCreated.KeyDown += new KeyEventHandler(OnRowKeyDown);
            // v1.06：数据行右键菜单（ListViewEx 负责弹出，本窗口填菜单项）
            lvCreated.RowMenuProvider = delegate(ListViewItem item, ToolStripItemCollection items)
            {
                BuildRowMenu(item, items);
            };

            // ---------- 底部：统计 + 关闭 ----------
            Panel bottom = new Panel();
            bottom.Dock = DockStyle.Bottom;
            bottom.Height = 46;

            lblCount = new Label();
            lblCount.AutoSize = true;
            lblCount.Location = new Point(10, 16);
            lblCount.ForeColor = Color.DimGray;

            Button btnClose = new Button();
            btnClose.Text = "关闭";
            btnClose.Size = new Size(88, 28);
            btnClose.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnClose.Location = new Point(this.ClientSize.Width - 100, 10);
            btnClose.DialogResult = DialogResult.Cancel;

            bottom.Controls.Add(lblCount);
            bottom.Controls.Add(btnClose);

            this.Controls.Add(lvCreated);
            this.Controls.Add(bottom);
            this.Controls.Add(top);

            this.CancelButton = btnClose;
            this.Load += new EventHandler(OnFormLoad);
            this.ResumeLayout(false);
        }

        // ============================================================
        // 扫描（供主窗口搜索合并 / 本对话框共用）
        // ============================================================
        /// <summary>
        /// 扫描两个 ini 中的程序标记段，转成可用于搜索的 SectionInfo。
        /// 中文名/英文名来自标记注释；类型按知识库同名段查，查不到为 "other"；
        /// Source（克隆自）放在 Label 字段，便于主窗口按来源匹配。
        /// </summary>
        public static List<SectionInfo> ScanCreated(KnowledgeBase kb, IniDocument rules, IniDocument art)
        {
            List<CreatedRow> rows = ScanCreatedRows(kb, rules, art);
            List<SectionInfo> result = new List<SectionInfo>();
            for (int i = 0; i < rows.Count; i++)
            {
                CreatedRow r = rows[i];
                SectionInfo si = new SectionInfo();
                si.File = r.File;
                si.Name = r.Section;
                si.CnName = r.CnName;
                si.EnName = r.EnName;
                si.Label = r.Source;
                si.Line = r.Line;
                si.Type = r.TypeKnown ? r.Type : "other";
                result.Add(si);
            }
            return result;
        }

        private static List<CreatedRow> ScanCreatedRows(KnowledgeBase kb, IniDocument rules, IniDocument art)
        {
            List<CreatedRow> rows = new List<CreatedRow>();
            AppendDocRows(rows, kb, rules, false);
            AppendDocRows(rows, kb, art, true);
            return rows;
        }

        private static void AppendDocRows(List<CreatedRow> rows, KnowledgeBase kb, IniDocument doc, bool isArt)
        {
            if (doc == null)
            {
                return;
            }
            List<CreatedSectionInfo> list = null;
            try
            {
                list = doc.FindCreatedSections();
            }
            catch (Exception)
            {
                list = null;
            }
            if (list == null)
            {
                return;
            }
            for (int i = 0; i < list.Count; i++)
            {
                CreatedSectionInfo c = list[i];
                if (c == null || c.Section == null || c.Section.Trim().Length == 0)
                {
                    continue;
                }
                CreatedRow r = new CreatedRow();
                r.Section = c.Section.Trim();
                r.FileLabel = c.FileName == null ? "" : c.FileName.Trim();
                if (r.FileLabel.Length == 0)
                {
                    r.FileLabel = isArt ? "artmo.ini" : "rulesmo.ini";
                }
                r.File = r.FileLabel.ToLowerInvariant().IndexOf("artmo", StringComparison.Ordinal) >= 0
                    ? "artmo" : "rulesmo";
                r.CnName = c.CnName == null ? "" : c.CnName.Trim();
                r.EnName = c.EnName == null ? "" : c.EnName.Trim();
                r.CreatedAt = c.CreatedAt == null ? "" : c.CreatedAt.Trim();
                r.Source = c.Source == null ? "" : c.Source.Trim();
                r.Line = c.Line;
                r.Type = "other";
                r.TypeKnown = false;
                LookupType(kb, doc, r);
                rows.Add(r);
            }
        }

        /// <summary>
        /// 按同名段查类型：优先同文件，其次任意文件；v1.04 起若知识库查不到该段
        /// （自建段不在 sections.tsv 中），再用「克隆自」来源段查类型，保证显示「载具·自建」而非「其他·自建」。
        /// </summary>
        private static void LookupType(KnowledgeBase kb, IniDocument doc, CreatedRow r)
        {
            if (r == null)
            {
                return;
            }
            SectionInfo hit = FindKbSection(kb, r.Section, r.File);
            if (hit != null && !string.IsNullOrEmpty(hit.Type))
            {
                r.Type = hit.Type;
                r.TypeKnown = true;
                return;
            }
            string source = "";
            if (doc != null)
            {
                try
                {
                    source = doc.GetCloneSource(r.Section);
                }
                catch (Exception)
                {
                    source = "";
                }
            }
            if (source == null)
            {
                source = "";
            }
            source = source.Trim();
            if (source.Length > 0 && kb != null)
            {
                SectionInfo src = null;
                try
                {
                    src = kb.FindSectionInfo(source);
                }
                catch (Exception)
                {
                    src = null;
                }
                if (src == null)
                {
                    src = FindKbSection(kb, source, r.File);
                }
                if (src != null && !string.IsNullOrEmpty(src.Type))
                {
                    r.Type = src.Type;
                    r.TypeKnown = true;
                    return;
                }
            }
            r.Type = "other";
            r.TypeKnown = false;
        }

        /// <summary>在知识库中按段名查找（优先指定文件，其次任意文件）。</summary>
        private static SectionInfo FindKbSection(KnowledgeBase kb, string name, string preferFile)
        {
            if (kb == null || kb.Sections == null || string.IsNullOrEmpty(name))
            {
                return null;
            }
            SectionInfo sameFile = null;
            SectionInfo anyFile = null;
            for (int i = 0; i < kb.Sections.Count; i++)
            {
                SectionInfo s = kb.Sections[i];
                if (s == null || s.Name == null)
                {
                    continue;
                }
                if (!string.Equals(s.Name, name, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                if (string.Equals(s.File, preferFile, StringComparison.OrdinalIgnoreCase))
                {
                    sameFile = s;
                    break;
                }
                if (anyFile == null)
                {
                    anyFile = s;
                }
            }
            return sameFile != null ? sameFile : anyFile;
        }

        // ============================================================
        // 生命周期与列表刷新
        // ============================================================
        private void OnFormLoad(object sender, EventArgs e)
        {
            LoadRows();
        }

        private void LoadRows()
        {
            List<CreatedRow> rows = null;
            try
            {
                rows = ScanCreatedRows(kb, rulesDoc, artDoc);
            }
            catch (Exception ex)
            {
                rows = new List<CreatedRow>();
                MessageBox.Show(this, "扫描自建段失败：" + ex.Message, "错误",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            this.allRows = rows == null ? new List<CreatedRow>() : rows;
            RefreshList();
        }

        private void RefreshList()
        {
            string filter = txtFilter.Text == null ? "" : txtFilter.Text.Trim();
            string q = filter.ToLowerInvariant();
            List<ListViewItem> items = new List<ListViewItem>();
            for (int i = 0; i < allRows.Count; i++)
            {
                CreatedRow r = allRows[i];
                if (r == null)
                {
                    continue;
                }
                if (q.Length > 0 && !MatchRow(r, q))
                {
                    continue;
                }
                ListViewItem item = new ListViewItem(TypeText(r));
                item.SubItems.Add(Safe(r.Section));
                item.SubItems.Add(Safe(r.CnName));
                item.SubItems.Add(Safe(r.EnName));
                item.SubItems.Add(Safe(r.CreatedAt));
                item.SubItems.Add(Safe(r.Source));
                item.SubItems.Add(Safe(r.FileLabel));
                item.SubItems.Add(r.Line.ToString());
                item.ToolTipText = BuildRowTip(r);
                item.Tag = r;
                items.Add(item);
            }

            bool placeholder = false;
            if (allRows.Count == 0)
            {
                ListViewItem empty = new ListViewItem("暂无——用「克隆新建单位」创建的单位会出现在这里");
                empty.ForeColor = Color.Gray;
                items.Add(empty);
                placeholder = true;
            }

            // v1.05：主数据交给 ListViewEx，排序/过滤只影响显示
            lvCreated.SetItems(items);
            lvCreated.ApplyView();
            int shown = lvCreated.VisibleCount;
            if (placeholder && shown > 0)
            {
                shown--;
            }

            if (allRows.Count == 0)
            {
                lblCount.Text = "暂无——用「克隆新建单位」创建的单位会出现在这里";
            }
            else if (shown == 0)
            {
                lblCount.Text = string.Format("共 {0} 条自建段，当前筛选后没有匹配记录。", allRows.Count);
            }
            else
            {
                bool filtered = q.Length > 0 || activeTypeFilter.Length > 0;
                lblCount.Text = filtered
                    ? string.Format("共 {0} 条自建段，筛选后 {1} 条（双击行跳转）", allRows.Count, shown)
                    : string.Format("共 {0} 条自建段（双击行跳转）", allRows.Count);
            }
        }

        private static bool MatchRow(CreatedRow r, string q)
        {
            return ContainsText(r.Section, q)
                || ContainsText(r.CnName, q)
                || ContainsText(r.EnName, q)
                || ContainsText(r.Source, q);
        }

        private static bool ContainsText(string text, string q)
        {
            if (text == null || text.Length == 0 || q == null || q.Length == 0)
            {
                return false;
            }
            return text.ToLowerInvariant().IndexOf(q, StringComparison.Ordinal) >= 0;
        }

        private static string TypeText(CreatedRow r)
        {
            return r.TypeKnown ? KnowledgeBase.TypeToCn(r.Type) : "—";
        }

        private static string BuildRowTip(CreatedRow r)
        {
            System.Text.StringBuilder sb = new System.Text.StringBuilder();
            sb.Append("段名：").Append(Safe(r.Section));
            if (r.CnName.Length > 0)
            {
                sb.Append("\n中文名：").Append(r.CnName);
            }
            if (r.EnName.Length > 0)
            {
                sb.Append("\n英文名：").Append(r.EnName);
            }
            if (r.CreatedAt.Length > 0)
            {
                sb.Append("\n创建时间：").Append(r.CreatedAt);
            }
            if (r.Source.Length > 0)
            {
                sb.Append("\n克隆自：").Append(r.Source);
            }
            sb.Append("\n文件：").Append(Safe(r.FileLabel)).Append(" 第 ").Append(r.Line).Append(" 行");
            return sb.ToString();
        }

        // ============================================================
        // 交互
        // ============================================================
        private void OnFilterChanged(object sender, EventArgs e)
        {
            RefreshList();
        }

        private void OnRefreshClick(object sender, EventArgs e)
        {
            LoadRows();
        }

        private void OnRowKeyDown(object sender, KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Enter)
            {
                AcceptSelected();
                e.Handled = true;
                e.SuppressKeyPress = true;
            }
        }

        private void OnRowDoubleClick(object sender, EventArgs e)
        {
            AcceptSelected();
        }

        private void AcceptSelected()
        {
            if (lvCreated.SelectedItems.Count == 0)
            {
                return;
            }
            AcceptRow(lvCreated.SelectedItems[0].Tag as CreatedRow);
        }

        private void AcceptRow(CreatedRow r)
        {
            if (r == null)
            {
                return;
            }
            SelectedFile = r.File;
            SelectedSection = r.Section;
            SelectedType = r.TypeKnown ? r.Type : "other";
            this.DialogResult = DialogResult.OK;
            this.Close();
        }

        // ============================================================
        // v1.06：数据行右键菜单
        // ============================================================
        private void BuildRowMenu(ListViewItem item, ToolStripItemCollection items)
        {
            CreatedRow r = item == null ? null : item.Tag as CreatedRow;
            if (r == null || items == null)
            {
                return;
            }
            string typeText = TypeText(r);
            ToolStripItem miOpen = items.Add("打开该段");
            miOpen.Click += delegate { AcceptRow(r); };

            ToolStripItem miCopyReg = items.Add("复制注册名");
            miCopyReg.Click += delegate { ListViewEx.CopyText(r.Section); };

            ToolStripItem miCopyCn = items.Add("复制中文名");
            miCopyCn.Enabled = r.CnName.Length > 0;
            miCopyCn.Click += delegate { ListViewEx.CopyText(r.CnName); };

            items.Add(new ToolStripSeparator());
            bool active = string.Equals(activeTypeFilter, typeText, StringComparison.Ordinal);
            ToolStripItem miFilter = items.Add(active
                ? string.Format("清除类型筛选（{0}）", typeText)
                : string.Format("按类型筛选（{0}）", typeText));
            miFilter.Click += delegate
            {
                if (active)
                {
                    activeTypeFilter = "";
                    lvCreated.ClearColumnFilter(0);
                }
                else
                {
                    activeTypeFilter = typeText;
                    List<string> values = new List<string>();
                    values.Add(typeText);
                    lvCreated.SetColumnFilter(0, values);
                }
                RefreshList();
            };
        }

        private static string Safe(string s)
        {
            return s == null ? "" : s;
        }
    }
}
