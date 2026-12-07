using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;
using IniTools;

namespace IniEditorUI
{
    /// <summary>克隆新建单位窗口：基础单位 → 新注册名 → 选项 → 预览 → 创建（不自动落盘）。</summary>
    public class CloneForm : Form
    {
        private const int MaxCandidates = 200;
        private const int MaxDisplayNameLength = 40;
        private const string EditorMarkerText = "[INI快速编辑器]";

        private static readonly Regex NameRegex = new Regex("^[A-Za-z][A-Za-z0-9_]{0,23}$");

        private static readonly string[] RegistryNames = new string[]
        {
            "InfantryTypes", "VehicleTypes", "BuildingTypes", "AircraftTypes",
            "WeaponTypes", "Projectiles", "Warheads", "SuperWeaponTypes",
            "Animations", "VoxelAnims", "Particles", "ParticleSystems"
        };

        private readonly IniDocument rulesDoc;
        private readonly IniDocument artDoc;
        private readonly KnowledgeBase kb;
        private readonly CloneEngine engine;
        private readonly HashSet<string> existingNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        private TextBox txtBase;
        private ListView lvCandidates;
        private Label lblBaseSelected;
        private TextBox txtNewName;
        private Label lblNameCheck;
        private TextBox txtCnName;
        private TextBox txtEnName;
        private Label lblCnName;
        private Label lblEnName;
        private Label lblNameHint;
        private Label lblCategory;
        private CheckBox chkSetImage;
        private CheckBox chkKeepUIName;
        private CheckBox chkDeep;
        private CheckBox chkElite;
        private CheckBox chkAdvanced;
        private TextBox txtPreview;
        private Label lblPreviewHint;
        private Button btnCreate;
        private Button btnCancel;
        private Timer tmrPreview;

        // v1.04：克隆对比（与基础单位同大类的单位字段差异）
        private GroupBox grpCompare;
        private TextBox txtCompare;
        private Button btnCompareFind;
        private Label lblCompareSelected;
        private ListViewEx lvDiff;
        private Button btnRefreshDiff;
        private Button btnAdopt;

        private SectionInfo selectedBase;
        private ClonePlan currentPlan;
        private bool advancedEdited = false;
        private bool suppressEvents = false;
        private bool nameValid = false;
        private bool namesFieldsValid = true;

        // v1.04：对比状态 / 已采纳值 / 中英文名是否被用户改过
        private SectionInfo selectedCompare;
        private readonly List<DiffRow> diffRows = new List<DiffRow>();
        private readonly List<ListViewItem> diffItems = new List<ListViewItem>();
        private readonly Dictionary<string, string> adoptedValues =
            new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        private string activeStatusFilter = "";
        private string lastBaseName = "";
        private bool cnUserEdited = false;
        private bool enUserEdited = false;
        private string cnAutoFilled = "";
        private string enAutoFilled = "";

        /// <summary>创建成功后供主窗口读取。</summary>
        public string CreatedName = "";
        public string CreatedRegistryTable = "";
        public string CreatedType = "";

        /// <summary>创建成功后的补充提示（供主窗口在「克隆完成」提示语中追加）。</summary>
        public string CreatedTip = "";

        /// <summary>一条字段差异：Kind 为 "+"（对比有克隆无）/"-"（克隆有对比无）/"≠"（值不同）。</summary>
        private sealed class DiffRow
        {
            public string Kind = "";
            public string Field = "";
            public string CloneValue = "";
            public string CompareValue = "";
        }

        public CloneForm(IniDocument rules, IniDocument art, KnowledgeBase kb)
        {
            this.rulesDoc = rules;
            this.artDoc = art;
            this.kb = kb;
            this.engine = new CloneEngine(rules, art);
            InitializeComponent();
            // v1.07：窗口位置/大小记忆
            FormStateHelper.ApplyBounds(this, "CloneForm");
            this.FormClosing += new FormClosingEventHandler(OnFormClosingState);
        }

        private void OnFormClosingState(object sender, FormClosingEventArgs e)
        {
            try
            {
                FormStateHelper.SaveBounds(this, "CloneForm");
            }
            catch (Exception)
            {
            }
        }

        // ============================================================
        // 界面
        // ============================================================
        private void InitializeComponent()
        {
            this.SuspendLayout();

            Font uiFont = new Font("微软雅黑", 9f);
            this.Font = uiFont;
            this.AutoScaleMode = AutoScaleMode.None;
            this.Text = "克隆新建单位";
            this.ClientSize = new Size(900, 880);
            this.MinimumSize = new Size(880, 840);
            this.StartPosition = FormStartPosition.CenterParent;
            this.FormBorderStyle = FormBorderStyle.Sizable;
            this.MaximizeBox = true;
            this.MinimizeBox = false;
            this.ShowInTaskbar = false;

            // ---------- 基础单位 ----------
            GroupBox grpBase = new GroupBox();
            grpBase.Text = "基础单位（输入即过滤，仅列出可克隆类型）";
            grpBase.Location = new Point(12, 12);
            grpBase.Size = new Size(876, 206);
            grpBase.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            Label lblQuery = new Label();
            lblQuery.Text = "输入中文名 / 英文名 / 注册名：";
            lblQuery.AutoSize = true;
            lblQuery.Location = new Point(12, 28);

            txtBase = new TextBox();
            txtBase.Location = new Point(230, 25);
            txtBase.Width = 430;
            txtBase.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            txtBase.TextChanged += new EventHandler(OnBaseTextChanged);

            Button btnFind = new Button();
            btnFind.Text = "查找";
            btnFind.Location = new Point(672, 23);
            btnFind.Size = new Size(70, 27);
            btnFind.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnFind.Click += new EventHandler(OnFindClick);

            lblBaseSelected = new Label();
            lblBaseSelected.Text = "已选基础单位：—";
            lblBaseSelected.AutoSize = true;
            lblBaseSelected.Location = new Point(12, 54);
            lblBaseSelected.ForeColor = Color.DimGray;

            lvCandidates = new ListView();
            lvCandidates.Location = new Point(12, 76);
            lvCandidates.Size = new Size(852, 118);
            lvCandidates.View = View.Details;
            lvCandidates.FullRowSelect = true;
            lvCandidates.GridLines = true;
            lvCandidates.MultiSelect = false;
            lvCandidates.HideSelection = false;
            lvCandidates.Columns.Add("类型", 78, HorizontalAlignment.Left);
            lvCandidates.Columns.Add("中文名", 150, HorizontalAlignment.Left);
            lvCandidates.Columns.Add("注册名", 190, HorizontalAlignment.Left);
            lvCandidates.Columns.Add("英文名", 190, HorizontalAlignment.Left);
            lvCandidates.Columns.Add("行号", 62, HorizontalAlignment.Right);
            lvCandidates.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;
            lvCandidates.SelectedIndexChanged += new EventHandler(OnCandidateSelected);

            grpBase.Controls.Add(lblQuery);
            grpBase.Controls.Add(txtBase);
            grpBase.Controls.Add(btnFind);
            grpBase.Controls.Add(lblBaseSelected);
            grpBase.Controls.Add(lvCandidates);

            // ---------- 新注册名 ----------
            GroupBox grpName = new GroupBox();
            grpName.Text = "新注册名";
            grpName.Location = new Point(12, 226);
            grpName.Size = new Size(876, 132);
            grpName.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            Label lblNewName = new Label();
            lblNewName.Text = "新注册名：";
            lblNewName.AutoSize = true;
            lblNewName.Location = new Point(12, 30);

            txtNewName = new TextBox();
            txtNewName.Location = new Point(100, 27);
            txtNewName.Width = 280;
            txtNewName.TextChanged += new EventHandler(OnNewNameChanged);

            lblNameCheck = new Label();
            lblNameCheck.Text = "";
            lblNameCheck.AutoSize = false;
            lblNameCheck.Location = new Point(392, 30);
            lblNameCheck.Size = new Size(470, 20);
            lblNameCheck.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            lblNameCheck.ForeColor = Color.DimGray;

            // 中英文名（可选）：写入新段标记注释与注册行注释，供「我创建的段」与搜索使用
            lblCnName = new Label();
            lblCnName.Text = "中文名（可选）：";
            lblCnName.AutoSize = true;
            lblCnName.Location = new Point(12, 59);

            txtCnName = new TextBox();
            txtCnName.Location = new Point(116, 56);
            txtCnName.Width = 200;
            txtCnName.TextChanged += new EventHandler(OnNamesChanged);

            lblEnName = new Label();
            lblEnName.Text = "英文名（可选）：";
            lblEnName.AutoSize = true;
            lblEnName.Location = new Point(330, 59);

            txtEnName = new TextBox();
            txtEnName.Location = new Point(434, 56);
            txtEnName.Width = 200;
            txtEnName.TextChanged += new EventHandler(OnNamesChanged);

            lblNameHint = new Label();
            lblNameHint.Text = "留空则游戏内沿用原单位名";
            lblNameHint.AutoSize = true;
            lblNameHint.Location = new Point(644, 59);
            lblNameHint.ForeColor = Color.DimGray;

            lblCategory = new Label();
            lblCategory.Text = "类别：—（请先选择基础单位）";
            lblCategory.AutoSize = true;
            lblCategory.Location = new Point(12, 96);

            grpName.Controls.Add(lblNewName);
            grpName.Controls.Add(txtNewName);
            grpName.Controls.Add(lblNameCheck);
            grpName.Controls.Add(lblCnName);
            grpName.Controls.Add(txtCnName);
            grpName.Controls.Add(lblEnName);
            grpName.Controls.Add(txtEnName);
            grpName.Controls.Add(lblNameHint);
            grpName.Controls.Add(lblCategory);

            // ---------- 选项 ----------
            GroupBox grpOptions = new GroupBox();
            grpOptions.Text = "选项";
            grpOptions.Location = new Point(12, 366);
            grpOptions.Size = new Size(876, 96);
            grpOptions.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            chkSetImage = new CheckBox();
            chkSetImage.Text = "显式指定 Image=";
            chkSetImage.Checked = true;
            chkSetImage.AutoSize = true;
            chkSetImage.Location = new Point(14, 27);
            chkSetImage.CheckedChanged += new EventHandler(OnOptionsChanged);

            chkKeepUIName = new CheckBox();
            chkKeepUIName.Text = "保留 UIName";
            chkKeepUIName.Checked = true;
            chkKeepUIName.AutoSize = true;
            chkKeepUIName.Location = new Point(216, 27);
            chkKeepUIName.CheckedChanged += new EventHandler(OnOptionsChanged);

            chkDeep = new CheckBox();
            chkDeep.Text = "深度克隆武器";
            chkDeep.AutoSize = true;
            chkDeep.Location = new Point(400, 27);
            chkDeep.CheckedChanged += new EventHandler(OnOptionsChanged);

            chkElite = new CheckBox();
            chkElite.Text = "同时复制精英武器";
            chkElite.AutoSize = true;
            chkElite.Location = new Point(570, 27);
            chkElite.Enabled = false;
            chkElite.CheckedChanged += new EventHandler(OnOptionsChanged);

            chkAdvanced = new CheckBox();
            chkAdvanced.Text = "高级：直接编辑生成文本（首行必须是 [新注册名]）";
            chkAdvanced.AutoSize = true;
            chkAdvanced.Location = new Point(14, 57);
            chkAdvanced.CheckedChanged += new EventHandler(OnOptionsChanged);

            grpOptions.Controls.Add(chkSetImage);
            grpOptions.Controls.Add(chkKeepUIName);
            grpOptions.Controls.Add(chkDeep);
            grpOptions.Controls.Add(chkElite);
            grpOptions.Controls.Add(chkAdvanced);

            // ---------- 克隆对比（可选，v1.04） ----------
            grpCompare = new GroupBox();
            grpCompare.Text = "克隆对比（可选：与基础单位同大类的单位，列出字段差异）";
            grpCompare.Location = new Point(12, 470);
            grpCompare.Size = new Size(876, 196);
            grpCompare.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            Label lblCompareQuery = new Label();
            lblCompareQuery.Text = "对比单位（可选）：";
            lblCompareQuery.AutoSize = true;
            lblCompareQuery.Location = new Point(12, 27);

            txtCompare = new TextBox();
            txtCompare.Location = new Point(126, 24);
            txtCompare.Width = 300;
            txtCompare.Anchor = AnchorStyles.Top | AnchorStyles.Left;
            txtCompare.KeyDown += new KeyEventHandler(OnCompareTextKeyDown);

            btnCompareFind = new Button();
            btnCompareFind.Text = "查找";
            btnCompareFind.Location = new Point(434, 22);
            btnCompareFind.Size = new Size(70, 27);
            btnCompareFind.Click += new EventHandler(OnCompareFindClick);

            lblCompareSelected = new Label();
            lblCompareSelected.Text = "已选对比单位：—（可留空）";
            lblCompareSelected.AutoSize = true;
            lblCompareSelected.Location = new Point(12, 56);
            lblCompareSelected.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            lblCompareSelected.ForeColor = Color.DimGray;

            lvDiff = new ListViewEx();
            lvDiff.Location = new Point(12, 78);
            lvDiff.Size = new Size(852, 84);
            lvDiff.View = View.Details;
            lvDiff.FullRowSelect = true;
            lvDiff.GridLines = true;
            lvDiff.MultiSelect = false;
            lvDiff.HideSelection = false;
            lvDiff.ShowItemToolTips = true;
            lvDiff.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom;
            lvDiff.Columns.Add("状态", 56, HorizontalAlignment.Center);
            lvDiff.Columns.Add("字段", 220, HorizontalAlignment.Left);
            lvDiff.Columns.Add("克隆值", 258, HorizontalAlignment.Left);
            lvDiff.Columns.Add("对比值", -2, HorizontalAlignment.Left);
            // v1.05：状态列支持表头下拉多选过滤；所有列点击表头排序（ListViewEx）
            lvDiff.AddFilterColumn(0, "状态");
            lvDiff.DoubleClick += new EventHandler(OnDiffDoubleClick);
            // v1.06：数据行右键菜单（ListViewEx 负责弹出，本窗口填菜单项）
            lvDiff.RowMenuProvider = delegate(ListViewItem item, ToolStripItemCollection items)
            {
                BuildRowMenu(item, items);
            };

            btnRefreshDiff = new Button();
            btnRefreshDiff.Text = "刷新差异";
            btnRefreshDiff.Location = new Point(652, 164);
            btnRefreshDiff.Size = new Size(96, 26);
            btnRefreshDiff.Anchor = AnchorStyles.Bottom | AnchorStyles.Right;
            btnRefreshDiff.Click += new EventHandler(OnRefreshDiffClick);

            btnAdopt = new Button();
            btnAdopt.Text = "采用对比值…";
            btnAdopt.Location = new Point(754, 164);
            btnAdopt.Size = new Size(110, 26);
            btnAdopt.Anchor = AnchorStyles.Bottom | AnchorStyles.Right;
            btnAdopt.Click += new EventHandler(OnAdoptClick);

            grpCompare.Controls.Add(lblCompareQuery);
            grpCompare.Controls.Add(txtCompare);
            grpCompare.Controls.Add(btnCompareFind);
            grpCompare.Controls.Add(lblCompareSelected);
            grpCompare.Controls.Add(lvDiff);
            grpCompare.Controls.Add(btnRefreshDiff);
            grpCompare.Controls.Add(btnAdopt);

            // ---------- 预览 ----------
            GroupBox grpPreview = new GroupBox();
            grpPreview.Text = "预览（创建前可核对；勾选“高级”后可直接编辑）";
            grpPreview.Location = new Point(12, 674);
            grpPreview.Size = new Size(876, 140);
            grpPreview.Anchor = AnchorStyles.Top | AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;

            txtPreview = new TextBox();
            txtPreview.Location = new Point(12, 22);
            txtPreview.Size = new Size(852, 108);
            txtPreview.Anchor = AnchorStyles.Top | AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
            txtPreview.Multiline = true;
            txtPreview.ReadOnly = true;
            txtPreview.ScrollBars = ScrollBars.Both;
            txtPreview.WordWrap = false;
            txtPreview.Font = new Font("Consolas", 9f);
            txtPreview.BackColor = Color.White;
            txtPreview.TextChanged += new EventHandler(OnPreviewChanged);
            grpPreview.Controls.Add(txtPreview);

            lblPreviewHint = new Label();
            lblPreviewHint.Text = "创建前请确认预览内容；创建只写入内存，仍需在主窗口点「保存全部修改」。";
            lblPreviewHint.AutoSize = false;
            lblPreviewHint.Location = new Point(16, 824);
            lblPreviewHint.Size = new Size(660, 20);
            lblPreviewHint.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
            lblPreviewHint.ForeColor = Color.DimGray;

            btnCreate = new Button();
            btnCreate.Text = "创建";
            btnCreate.Location = new Point(694, 846);
            btnCreate.Size = new Size(90, 28);
            btnCreate.Anchor = AnchorStyles.Bottom | AnchorStyles.Right;
            btnCreate.Enabled = false;
            btnCreate.Click += new EventHandler(OnCreateClick);

            btnCancel = new Button();
            btnCancel.Text = "取消";
            btnCancel.Location = new Point(790, 846);
            btnCancel.Size = new Size(90, 28);
            btnCancel.Anchor = AnchorStyles.Bottom | AnchorStyles.Right;
            btnCancel.DialogResult = DialogResult.Cancel;

            tmrPreview = new Timer();
            tmrPreview.Interval = 200;
            tmrPreview.Tick += new EventHandler(OnPreviewTimerTick);

            this.Controls.Add(grpBase);
            this.Controls.Add(grpName);
            this.Controls.Add(grpOptions);
            this.Controls.Add(grpCompare);
            this.Controls.Add(grpPreview);
            this.Controls.Add(lblPreviewHint);
            this.Controls.Add(btnCreate);
            this.Controls.Add(btnCancel);
            this.CancelButton = btnCancel;

            this.Load += new EventHandler(OnCloneFormLoad);
            this.ResumeLayout(false);
            this.PerformLayout();
        }

        // ============================================================
        // 初始化 / 名称集合
        // ============================================================
        private void OnCloneFormLoad(object sender, EventArgs e)
        {
            BuildExistingNames();
            FilterCandidates("");
            UpdateCategoryLabel();
            ValidateNameNow();
            RefreshNamesHint();
            SyncBaseDependentState();
            SchedulePreview();
        }

        private void BuildExistingNames()
        {
            AddDocumentNames(rulesDoc);
            AddDocumentNames(artDoc);
            if (kb != null && kb.Sections != null)
            {
                for (int i = 0; i < kb.Sections.Count; i++)
                {
                    SectionInfo si = kb.Sections[i];
                    if (si != null && !string.IsNullOrEmpty(si.Name))
                    {
                        existingNames.Add(si.Name);
                    }
                }
            }
        }

        private void AddDocumentNames(IniDocument doc)
        {
            if (doc == null)
            {
                return;
            }
            if (doc.Sections != null)
            {
                for (int i = 0; i < doc.Sections.Count; i++)
                {
                    IniSection s = doc.Sections[i];
                    if (s != null && !string.IsNullOrEmpty(s.Name))
                    {
                        existingNames.Add(s.Name);
                    }
                }
            }
            for (int i = 0; i < RegistryNames.Length; i++)
            {
                try
                {
                    List<KeyValuePair<string, string>> kvs = doc.GetKeyValues(RegistryNames[i]);
                    if (kvs == null)
                    {
                        continue;
                    }
                    for (int j = 0; j < kvs.Count; j++)
                    {
                        string v = kvs[j].Value;
                        if (!string.IsNullOrEmpty(v))
                        {
                            existingNames.Add(v.Trim());
                        }
                    }
                }
                catch (Exception)
                {
                }
            }
        }

        // ============================================================
        // 基础单位查找
        // ============================================================
        private void OnBaseTextChanged(object sender, EventArgs e)
        {
            if (suppressEvents)
            {
                return;
            }
            FilterCandidates(txtBase.Text == null ? "" : txtBase.Text.Trim());
        }

        private void OnFindClick(object sender, EventArgs e)
        {
            FilterCandidates(txtBase.Text == null ? "" : txtBase.Text.Trim());
        }

        private void FilterCandidates(string query)
        {
            List<SectionInfo> list = new List<SectionInfo>();
            try
            {
                if (query.Length == 0)
                {
                    if (kb != null && kb.Sections != null)
                    {
                        for (int i = 0; i < kb.Sections.Count && list.Count < MaxCandidates; i++)
                        {
                            SectionInfo si = kb.Sections[i];
                            if (si != null && IsCloneableType(si.Type) && IsRulesFile(si.File))
                            {
                                list.Add(si);
                            }
                        }
                    }
                }
                else
                {
                    List<SectionInfo> found = kb.Search(query, "all", MaxCandidates * 4);
                    if (found != null)
                    {
                        for (int i = 0; i < found.Count && list.Count < MaxCandidates; i++)
                        {
                            SectionInfo si = found[i];
                            if (si != null && IsCloneableType(si.Type) && IsRulesFile(si.File))
                            {
                                list.Add(si);
                            }
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "查找基础单位失败：" + ex.Message, "错误",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            lvCandidates.BeginUpdate();
            try
            {
                lvCandidates.Items.Clear();
                for (int i = 0; i < list.Count; i++)
                {
                    SectionInfo si = list[i];
                    ListViewItem item = new ListViewItem(si.TypeCn == null ? "" : si.TypeCn);
                    item.SubItems.Add(si.CnName == null ? "" : si.CnName);
                    item.SubItems.Add(si.Name == null ? "" : si.Name);
                    item.SubItems.Add(si.EnName == null ? "" : si.EnName);
                    item.SubItems.Add(si.Line.ToString());
                    item.Tag = si;
                    lvCandidates.Items.Add(item);
                }
            }
            finally
            {
                lvCandidates.EndUpdate();
            }

            if (lvCandidates.Items.Count > 0)
            {
                bool stillSelected = false;
                if (selectedBase != null)
                {
                    for (int i = 0; i < lvCandidates.Items.Count; i++)
                    {
                        SectionInfo si = lvCandidates.Items[i].Tag as SectionInfo;
                        if (si != null && string.Equals(si.Name, selectedBase.Name, StringComparison.OrdinalIgnoreCase)
                            && string.Equals(si.File, selectedBase.File, StringComparison.OrdinalIgnoreCase))
                        {
                            stillSelected = true;
                            break;
                        }
                    }
                }
                if (!stillSelected)
                {
                    selectedBase = null;
                    lvCandidates.Items[0].Selected = true;
                    lvCandidates.Items[0].Focused = true;
                    SectionInfo first = lvCandidates.Items[0].Tag as SectionInfo;
                    if (first != null)
                    {
                        selectedBase = first;
                    }
                }
                else
                {
                    for (int i = 0; i < lvCandidates.Items.Count; i++)
                    {
                        SectionInfo si = lvCandidates.Items[i].Tag as SectionInfo;
                        if (si != null && string.Equals(si.Name, selectedBase.Name, StringComparison.OrdinalIgnoreCase))
                        {
                            lvCandidates.Items[i].Selected = true;
                            lvCandidates.Items[i].Focused = true;
                            selectedBase = si;
                            break;
                        }
                    }
                }
            }
            else
            {
                selectedBase = null;
            }
            UpdateBaseSelectedLabel();
            UpdateCategoryLabel();
            UpdateCreateState();
            SyncBaseDependentState();
        }

        private void OnCandidateSelected(object sender, EventArgs e)
        {
            if (suppressEvents)
            {
                return;
            }
            if (lvCandidates.SelectedItems.Count == 0)
            {
                return;
            }
            SectionInfo si = lvCandidates.SelectedItems[0].Tag as SectionInfo;
            if (si == null)
            {
                return;
            }
            selectedBase = si;
            UpdateBaseSelectedLabel();
            UpdateCategoryLabel();
            UpdateCreateState();
            SyncBaseDependentState();
            SchedulePreview();
        }

        private static bool IsRulesFile(string file)
        {
            return string.Equals(file, "rulesmo", StringComparison.OrdinalIgnoreCase);
        }

        private static bool IsCloneableType(string type)
        {
            if (type == null)
            {
                return false;
            }
            return type == "building" || type == "infantry" || type == "vehicle" || type == "aircraft"
                || type == "weapon" || type == "projectile" || type == "warhead" || type == "superweapon";
        }

        private static string RegistryTableOf(string type)
        {
            if (type == null)
            {
                return null;
            }
            if (type == "building")
            {
                return "BuildingTypes";
            }
            if (type == "infantry")
            {
                return "InfantryTypes";
            }
            if (type == "vehicle")
            {
                return "VehicleTypes";
            }
            if (type == "aircraft")
            {
                return "AircraftTypes";
            }
            if (type == "weapon")
            {
                return "WeaponTypes";
            }
            if (type == "projectile")
            {
                return "Projectiles";
            }
            if (type == "warhead")
            {
                return "Warheads";
            }
            if (type == "superweapon")
            {
                return "SuperWeaponTypes";
            }
            return null;
        }

        private static string TypeFromRegistry(string registryTable)
        {
            if (string.Equals(registryTable, "BuildingTypes", StringComparison.OrdinalIgnoreCase))
            {
                return "building";
            }
            if (string.Equals(registryTable, "InfantryTypes", StringComparison.OrdinalIgnoreCase))
            {
                return "infantry";
            }
            if (string.Equals(registryTable, "VehicleTypes", StringComparison.OrdinalIgnoreCase))
            {
                return "vehicle";
            }
            if (string.Equals(registryTable, "AircraftTypes", StringComparison.OrdinalIgnoreCase))
            {
                return "aircraft";
            }
            if (string.Equals(registryTable, "WeaponTypes", StringComparison.OrdinalIgnoreCase))
            {
                return "weapon";
            }
            if (string.Equals(registryTable, "Projectiles", StringComparison.OrdinalIgnoreCase))
            {
                return "projectile";
            }
            if (string.Equals(registryTable, "Warheads", StringComparison.OrdinalIgnoreCase))
            {
                return "warhead";
            }
            if (string.Equals(registryTable, "SuperWeaponTypes", StringComparison.OrdinalIgnoreCase))
            {
                return "superweapon";
            }
            return "";
        }

        private void UpdateBaseSelectedLabel()
        {
            if (selectedBase == null)
            {
                lblBaseSelected.Text = "已选基础单位：—";
                return;
            }
            lblBaseSelected.Text = string.Format("已选基础单位：{0} · {1} · 第 {2} 行",
                string.IsNullOrEmpty(selectedBase.CnName) ? "（无中文名）" : selectedBase.CnName,
                selectedBase.Name, selectedBase.Line);
        }

        private void UpdateCategoryLabel()
        {
            if (selectedBase == null)
            {
                lblCategory.Text = "类别：—（请先选择基础单位）";
                lblCategory.ForeColor = SystemColors.ControlText;
                return;
            }
            string reg = RegistryTableOf(selectedBase.Type);
            if (string.IsNullOrEmpty(reg))
            {
                lblCategory.Text = string.Format("类别：{0}（不可克隆：该类型没有可写入的注册表）", selectedBase.TypeCn);
                lblCategory.ForeColor = Color.Firebrick;
                return;
            }
            lblCategory.Text = string.Format("类别：{0}（注册表：{1}）", selectedBase.TypeCn, reg);
            lblCategory.ForeColor = SystemColors.ControlText;
        }

        // ============================================================
        // 名称校验
        // ============================================================
        private void OnNewNameChanged(object sender, EventArgs e)
        {
            if (suppressEvents)
            {
                return;
            }
            ValidateNameNow();
            SchedulePreview();
        }

        private void ValidateNameNow()
        {
            string name = txtNewName.Text == null ? "" : txtNewName.Text.Trim();
            string message;
            bool ok;
            bool warning;
            ValidateName(name, out ok, out warning, out message);
            nameValid = ok;
            if (string.IsNullOrEmpty(name))
            {
                lblNameCheck.ForeColor = Color.DimGray;
            }
            else if (!ok)
            {
                lblNameCheck.ForeColor = Color.Firebrick;
            }
            else if (warning)
            {
                lblNameCheck.ForeColor = Color.DarkOrange;
            }
            else
            {
                lblNameCheck.ForeColor = Color.ForestGreen;
            }
            lblNameCheck.Text = (ok ? "✔ " : "✖ ") + message;
            UpdateCreateState();
        }

        private void ValidateName(string name, out bool ok, out bool warning, out string message)
        {
            ok = false;
            warning = false;
            if (string.IsNullOrEmpty(name))
            {
                message = "请输入新注册名。";
                return;
            }
            if (!NameRegex.IsMatch(name))
            {
                message = "格式错误：须以字母开头，只能包含字母/数字/下划线，长度 1–24。";
                return;
            }
            if (existingNames.Contains(name))
            {
                message = "名称已存在（与现有段名或注册名重复，不区分大小写）。";
                return;
            }
            ok = true;
            if (name.EndsWith("_P", StringComparison.OrdinalIgnoreCase))
            {
                warning = true;
                message = "可用，但注意：_P 后缀表示精英武器，建议换一个后缀。";
                return;
            }
            message = "名称可用。";
        }

        // ============================================================
        // 中英文名（可选，v2：写入段标记注释与注册行注释）
        // ============================================================
        private string GetChineseName()
        {
            if (txtCnName == null || txtCnName.Text == null)
            {
                return "";
            }
            return txtCnName.Text.Trim();
        }

        private string GetEnglishName()
        {
            if (txtEnName == null || txtEnName.Text == null)
            {
                return "";
            }
            return txtEnName.Text.Trim();
        }

        private static bool HasLineBreak(string text)
        {
            if (string.IsNullOrEmpty(text))
            {
                return false;
            }
            return text.IndexOf('\r') >= 0 || text.IndexOf('\n') >= 0;
        }

        /// <summary>校验中英文名：不得含换行/回车；去首尾空格后长度 ≤ MaxDisplayNameLength。</summary>
        private bool ValidateNamesFields(out string message)
        {
            message = "";
            string rawCn = txtCnName == null || txtCnName.Text == null ? "" : txtCnName.Text;
            string rawEn = txtEnName == null || txtEnName.Text == null ? "" : txtEnName.Text;
            if (HasLineBreak(rawCn))
            {
                message = "中文名不能包含换行或回车。";
                return false;
            }
            if (HasLineBreak(rawEn))
            {
                message = "英文名不能包含换行或回车。";
                return false;
            }
            string cn = rawCn.Trim();
            string en = rawEn.Trim();
            if (cn.Length > MaxDisplayNameLength)
            {
                message = string.Format("中文名过长（最多 {0} 字）。", MaxDisplayNameLength);
                return false;
            }
            if (en.Length > MaxDisplayNameLength)
            {
                message = string.Format("英文名过长（最多 {0} 字）。", MaxDisplayNameLength);
                return false;
            }
            return true;
        }

        /// <summary>刷新中英文名提示（正常为灰色说明，非法时变红并禁用「创建」）。</summary>
        private void RefreshNamesHint()
        {
            string message;
            bool ok = ValidateNamesFields(out message);
            namesFieldsValid = ok;
            if (lblNameHint != null)
            {
                if (ok)
                {
                    lblNameHint.Text = "留空则游戏内沿用原单位名";
                    lblNameHint.ForeColor = Color.DimGray;
                }
                else
                {
                    lblNameHint.Text = message;
                    lblNameHint.ForeColor = Color.Firebrick;
                }
            }
            UpdateCreateState();
        }

        private void OnNamesChanged(object sender, EventArgs e)
        {
            if (suppressEvents)
            {
                return;
            }
            // v1.04：记录用户是否手动改过，改过之后不再用基础单位的中英文名自动覆盖
            if (sender == txtCnName)
            {
                cnUserEdited = true;
            }
            else if (sender == txtEnName)
            {
                enUserEdited = true;
            }
            RefreshNamesHint();
            SchedulePreview();
        }

        private void UpdateCreateState()
        {
            if (btnCreate == null)
            {
                return;
            }
            bool baseOk = selectedBase != null && !string.IsNullOrEmpty(RegistryTableOf(selectedBase.Type));
            btnCreate.Enabled = baseOk && nameValid && namesFieldsValid;
        }

        // ============================================================
        // 对比单位与字段差异（v1.04）
        // ============================================================
        private static bool IsComparableType(string type)
        {
            if (type == null)
            {
                return false;
            }
            return type == "building" || type == "infantry" || type == "vehicle" || type == "aircraft";
        }

        /// <summary>基础单位变化后同步：清空对比/已采纳值、自动填名字、重算差异。</summary>
        private void SyncBaseDependentState()
        {
            if (selectedBase == null)
            {
                if (lastBaseName.Length > 0)
                {
                    lastBaseName = "";
                    adoptedValues.Clear();
                    selectedCompare = null;
                }
                UpdateCompareState();
                UpdateCompareSelectedLabel();
                RebuildDiff();
                return;
            }
            bool baseChanged = !string.Equals(lastBaseName, selectedBase.Name, StringComparison.OrdinalIgnoreCase);
            if (baseChanged)
            {
                lastBaseName = selectedBase.Name;
                adoptedValues.Clear();
                if (selectedCompare != null
                    && !string.Equals(selectedCompare.Type, selectedBase.Type, StringComparison.Ordinal))
                {
                    selectedCompare = null;
                }
                AutoFillNamesFromBase();
            }
            UpdateCompareState();
            UpdateCompareSelectedLabel();
            RebuildDiff();
        }

        /// <summary>基础单位选定后，中英文名为空则填基础单位的中英文名（用户改过的不覆盖）。</summary>
        private void AutoFillNamesFromBase()
        {
            if (selectedBase == null || txtCnName == null || txtEnName == null)
            {
                return;
            }
            bool changed = false;
            bool prevSuppress = suppressEvents;
            suppressEvents = true;
            try
            {
                // 只有「空」或「仍是上次自动填入的值」时才跟随基础单位更新；用户改过的不动
                string curCn = txtCnName.Text.Trim();
                if (!cnUserEdited && (curCn.Length == 0 || curCn == cnAutoFilled))
                {
                    string cn = selectedBase.CnName == null ? "" : selectedBase.CnName.Trim();
                    if (cn.Length > 0)
                    {
                        if (!string.Equals(cn, curCn, StringComparison.Ordinal))
                        {
                            txtCnName.Text = cn;
                            changed = true;
                        }
                        cnAutoFilled = cn;
                    }
                    else if (curCn.Length > 0)
                    {
                        txtCnName.Text = "";
                        cnAutoFilled = "";
                        changed = true;
                    }
                }
                string curEn = txtEnName.Text.Trim();
                if (!enUserEdited && (curEn.Length == 0 || curEn == enAutoFilled))
                {
                    string en = selectedBase.EnName == null ? "" : selectedBase.EnName.Trim();
                    if (en.Length > 0)
                    {
                        if (!string.Equals(en, curEn, StringComparison.Ordinal))
                        {
                            txtEnName.Text = en;
                            changed = true;
                        }
                        enAutoFilled = en;
                    }
                    else if (curEn.Length > 0)
                    {
                        txtEnName.Text = "";
                        enAutoFilled = "";
                        changed = true;
                    }
                }
            }
            finally
            {
                suppressEvents = prevSuppress;
            }
            if (changed)
            {
                RefreshNamesHint();
            }
        }

        private void UpdateCompareState()
        {
            bool canCompare = selectedBase != null && IsComparableType(selectedBase.Type);
            if (txtCompare != null)
            {
                txtCompare.Enabled = canCompare;
            }
            if (btnCompareFind != null)
            {
                btnCompareFind.Enabled = canCompare;
            }
            if (btnRefreshDiff != null)
            {
                btnRefreshDiff.Enabled = canCompare;
            }
            if (btnAdopt != null)
            {
                btnAdopt.Enabled = canCompare;
            }
            if (!canCompare)
            {
                selectedCompare = null;
                if (txtCompare != null && txtCompare.Text.Length > 0)
                {
                    suppressEvents = true;
                    try
                    {
                        txtCompare.Text = "";
                    }
                    finally
                    {
                        suppressEvents = false;
                    }
                }
            }
        }

        private void UpdateCompareSelectedLabel()
        {
            if (lblCompareSelected == null)
            {
                return;
            }
            if (selectedCompare == null)
            {
                if (selectedBase != null && !IsComparableType(selectedBase.Type))
                {
                    lblCompareSelected.Text = "该类型不支持对比（仅建筑/步兵/载具/飞行器）";
                }
                else
                {
                    lblCompareSelected.Text = "已选对比单位：—（可留空）";
                }
                return;
            }
            lblCompareSelected.Text = string.Format("已选对比单位：{0} · {1} · 差异 {2} 项",
                string.IsNullOrEmpty(selectedCompare.CnName) ? "（无中文名）" : selectedCompare.CnName,
                selectedCompare.Name, diffRows.Count);
        }

        private void OnCompareTextKeyDown(object sender, KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Enter)
            {
                ResolveCompareUnit();
                e.SuppressKeyPress = true;
            }
        }

        private void OnCompareFindClick(object sender, EventArgs e)
        {
            ResolveCompareUnit();
        }

        /// <summary>按输入内容找对比单位：候选限定 rulesmo 且与基础单位同大类；不同类给提示并清空。</summary>
        private void ResolveCompareUnit()
        {
            if (selectedBase == null)
            {
                MessageBox.Show(this, "请先在「基础单位」列表中选择一个单位。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            if (!IsComparableType(selectedBase.Type))
            {
                MessageBox.Show(this, "当前基础单位是「" + selectedBase.TypeCn + "」，只有建筑/步兵/载具/飞行器支持克隆对比。",
                    "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            string q = txtCompare.Text == null ? "" : txtCompare.Text.Trim();
            if (q.Length == 0)
            {
                SetCompare(null);
                return;
            }
            if (kb == null)
            {
                MessageBox.Show(this, "知识库未加载，无法查找对比单位。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            List<SectionInfo> found = null;
            try
            {
                found = kb.Search(q, "all", 400);
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "查找对比单位失败：" + ex.Message, "错误",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }
            SectionInfo exact = null;
            SectionInfo sameType = null;
            SectionInfo otherType = null;
            if (found != null)
            {
                for (int i = 0; i < found.Count; i++)
                {
                    SectionInfo si = found[i];
                    if (si == null || string.IsNullOrEmpty(si.Name))
                    {
                        continue;
                    }
                    if (!IsRulesFile(si.File))
                    {
                        continue;
                    }
                    if (string.Equals(si.Type, selectedBase.Type, StringComparison.Ordinal))
                    {
                        if (exact == null && string.Equals(si.Name, q, StringComparison.OrdinalIgnoreCase))
                        {
                            exact = si;
                        }
                        if (sameType == null)
                        {
                            sameType = si;
                        }
                    }
                    else if (otherType == null)
                    {
                        otherType = si;
                    }
                }
            }
            SectionInfo pick = exact != null ? exact : sameType;
            if (pick == null)
            {
                if (otherType != null)
                {
                    MessageBox.Show(this,
                        string.Format("「{0}」与基础单位不是同一大类（基础单位：{1}）。对比单位必须是同类：建筑/步兵/载具/飞行器。",
                            q, selectedBase.TypeCn),
                        "对比单位无效", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
                else
                {
                    MessageBox.Show(this, "没有找到注册名或名字匹配「" + q + "」且与基础单位同类的单位。",
                        "对比单位无效", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
                SetCompare(null);
                return;
            }
            SetCompare(pick);
        }

        private void SetCompare(SectionInfo si)
        {
            selectedCompare = si;
            RebuildDiff();
        }

        private void OnRefreshDiffClick(object sender, EventArgs e)
        {
            RebuildDiff();
        }

        private void OnDiffDoubleClick(object sender, EventArgs e)
        {
            AdoptSelectedDiff();
        }

        private void OnAdoptClick(object sender, EventArgs e)
        {
            AdoptSelectedDiff();
        }

        /// <summary>拿当前选中的差异行，把对比值写进克隆段（已有字段替换，缺字段新增）。</summary>
        private void AdoptSelectedDiff()
        {
            if (lvDiff == null || lvDiff.SelectedItems.Count == 0)
            {
                MessageBox.Show(this, "请先在差异列表中选择一行。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            AdoptDiffRow(lvDiff.SelectedItems[0].Tag as DiffRow);
        }

        /// <summary>采用指定差异行的对比值（右键菜单与双击共用）。</summary>
        private void AdoptDiffRow(DiffRow row)
        {
            if (row == null)
            {
                return;
            }
            if (row.Kind == "-")
            {
                MessageBox.Show(this, "该行只有克隆值、没有对比值，无法采用。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            adoptedValues[row.Field] = row.CompareValue == null ? "" : row.CompareValue;
            RebuildDiff();
            if (chkAdvanced.Checked && advancedEdited)
            {
                Dictionary<string, string> one = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                one[row.Field] = adoptedValues[row.Field];
                string name = txtNewName.Text == null ? "" : txtNewName.Text.Trim();
                string text = txtPreview.Text == null ? "" : txtPreview.Text;
                string updated = ApplyAdoptedValues(text, name, one);
                if (string.Equals(updated, text, StringComparison.Ordinal))
                {
                    MessageBox.Show(this, "高级编辑文本中没有 [" + name + "] 段，无法自动写入；请手动修改预览文本。",
                        "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }
                SetPreviewText(updated);
            }
            else
            {
                BuildPreviewNow();
            }
        }

        // ============================================================
        // v1.06：差异行右键菜单
        // ============================================================
        private static string StatusText(string kind)
        {
            if (kind == "+")
            {
                return "+ 对比有克隆无";
            }
            if (kind == "-")
            {
                return "- 克隆有对比无";
            }
            if (kind == "≠")
            {
                return "≠ 值不同";
            }
            return kind == null ? "" : kind;
        }

        private void BuildRowMenu(ListViewItem item, ToolStripItemCollection items)
        {
            DiffRow row = item == null ? null : item.Tag as DiffRow;
            if (row == null || items == null)
            {
                return;
            }
            string statusText = StatusText(row.Kind);

            ToolStripItem miAdopt = items.Add("采用对比值…");
            miAdopt.Enabled = row.Kind != "-";
            miAdopt.Click += delegate { AdoptDiffRow(row); };

            ToolStripItem miCopyField = items.Add("复制字段名");
            miCopyField.Click += delegate { ListViewEx.CopyText(row.Field); };

            ToolStripItem miCopyClone = items.Add("复制克隆值");
            miCopyClone.Enabled = row.CloneValue.Length > 0;
            miCopyClone.Click += delegate { ListViewEx.CopyText(row.CloneValue); };

            ToolStripItem miCopyCompare = items.Add("复制对比值");
            miCopyCompare.Enabled = row.CompareValue.Length > 0;
            miCopyCompare.Click += delegate { ListViewEx.CopyText(row.CompareValue); };

            items.Add(new ToolStripSeparator());
            bool active = string.Equals(activeStatusFilter, row.Kind, StringComparison.Ordinal);
            ToolStripItem miFilter = items.Add(active
                ? string.Format("清除状态筛选（{0}）", statusText)
                : string.Format("按状态筛选（{0}）", statusText));
            miFilter.Click += delegate
            {
                if (active)
                {
                    activeStatusFilter = "";
                    lvDiff.ClearColumnFilter(0);
                }
                else
                {
                    activeStatusFilter = row.Kind;
                    List<string> values = new List<string>();
                    values.Add(row.Kind);
                    lvDiff.SetColumnFilter(0, values);
                }
            };
        }

        private void RebuildDiff()
        {
            if (lvDiff == null)
            {
                return;
            }
            diffItems.Clear();
            diffRows.Clear();
            if (selectedBase == null)
            {
                AddDiffInfo("请先选择基础单位。");
            }
            else if (!IsComparableType(selectedBase.Type))
            {
                AddDiffInfo("该类型不支持对比（仅建筑/步兵/载具/飞行器）。");
            }
            else if (selectedCompare == null)
            {
                AddDiffInfo("输入对比单位并点「查找」后，这里列出字段差异：红=对比有克隆无，绿=克隆有对比无，橙=值不同。");
            }
            else
            {
                BuildDiffRows();
                if (diffRows.Count == 0)
                {
                    AddDiffInfo("没有差异：克隆段与对比单位的字段一致。");
                }
            }
            // v1.05：主数据交给 ListViewEx，排序/过滤只影响显示（行颜色与 Tag 随 ListViewItem 保留）
            lvDiff.SetItems(diffItems);
            lvDiff.ApplyView();
            UpdateCompareSelectedLabel();
        }

        private void BuildDiffRows()
        {
            List<KeyValuePair<string, string>> cloneFields = ApplyAdoptedToFields(GetSectionFields(selectedBase.Name));
            List<KeyValuePair<string, string>> cmpFields = GetSectionFields(selectedCompare.Name);
            for (int i = 0; i < cmpFields.Count; i++)
            {
                string key = cmpFields[i].Key;
                string cmpValue = cmpFields[i].Value;
                int idx = IndexOfField(cloneFields, key);
                if (idx < 0)
                {
                    AddDiffRow("+", key, "", cmpValue, Color.Firebrick);
                }
                else if (!ValueEquals(cloneFields[idx].Value, cmpValue))
                {
                    AddDiffRow("≠", key, cloneFields[idx].Value, cmpValue, Color.DarkOrange);
                }
            }
            for (int i = 0; i < cloneFields.Count; i++)
            {
                string key = cloneFields[i].Key;
                if (IndexOfField(cmpFields, key) >= 0)
                {
                    continue;
                }
                AddDiffRow("-", key, cloneFields[i].Value, "", Color.SeaGreen);
            }
        }

        private void AddDiffRow(string kind, string field, string cloneValue, string compareValue, Color color)
        {
            DiffRow row = new DiffRow();
            row.Kind = kind;
            row.Field = field;
            row.CloneValue = cloneValue == null ? "" : cloneValue;
            row.CompareValue = compareValue == null ? "" : compareValue;
            ListViewItem item = new ListViewItem(kind);
            item.SubItems.Add(field);
            item.SubItems.Add(row.CloneValue);
            item.SubItems.Add(row.CompareValue);
            item.ForeColor = color;
            item.Tag = row;
            diffItems.Add(item);
            diffRows.Add(row);
        }

        private void AddDiffInfo(string text)
        {
            ListViewItem item = new ListViewItem("");
            item.SubItems.Add(text);
            item.SubItems.Add("");
            item.SubItems.Add("");
            item.ForeColor = Color.Gray;
            item.Tag = null;
            diffItems.Add(item);
        }

        private static int IndexOfField(List<KeyValuePair<string, string>> list, string key)
        {
            if (list == null || string.IsNullOrEmpty(key))
            {
                return -1;
            }
            for (int i = 0; i < list.Count; i++)
            {
                if (string.Equals(list[i].Key, key, StringComparison.OrdinalIgnoreCase))
                {
                    return i;
                }
            }
            return -1;
        }

        private static bool ValueEquals(string a, string b)
        {
            string x = a == null ? "" : a.Trim();
            string y = b == null ? "" : b.Trim();
            return string.Equals(x, y, StringComparison.OrdinalIgnoreCase);
        }

        private List<KeyValuePair<string, string>> GetSectionFields(string section)
        {
            List<KeyValuePair<string, string>> list = new List<KeyValuePair<string, string>>();
            if (rulesDoc == null || string.IsNullOrEmpty(section))
            {
                return list;
            }
            List<KeyValuePair<string, string>> kvs = null;
            try
            {
                kvs = rulesDoc.GetKeyValues(section);
            }
            catch (Exception)
            {
                kvs = null;
            }
            if (kvs == null)
            {
                return list;
            }
            for (int i = 0; i < kvs.Count; i++)
            {
                string key = kvs[i].Key == null ? "" : kvs[i].Key.Trim();
                if (key.Length == 0 || IndexOfField(list, key) >= 0)
                {
                    continue;
                }
                string val = kvs[i].Value == null ? "" : kvs[i].Value.Trim();
                list.Add(new KeyValuePair<string, string>(key, val));
            }
            return list;
        }

        /// <summary>把已采纳的对比值叠加到字段表上（用于差异重算与「克隆值」列显示）。</summary>
        private List<KeyValuePair<string, string>> ApplyAdoptedToFields(List<KeyValuePair<string, string>> fields)
        {
            List<KeyValuePair<string, string>> list = fields;
            if (list == null)
            {
                list = new List<KeyValuePair<string, string>>();
            }
            foreach (KeyValuePair<string, string> kv in adoptedValues)
            {
                int idx = IndexOfField(list, kv.Key);
                if (idx >= 0)
                {
                    list[idx] = new KeyValuePair<string, string>(list[idx].Key, kv.Value);
                }
                else
                {
                    list.Add(new KeyValuePair<string, string>(kv.Key, kv.Value));
                }
            }
            return list;
        }

        /// <summary>把若干字段值写入指定段的文本：已有字段替换值，缺字段追加到段内末尾；保留缩进与换行风格。</summary>
        private static string ApplyAdoptedValues(string text, string sectionName, Dictionary<string, string> values)
        {
            if (string.IsNullOrEmpty(text) || values == null || values.Count == 0 || string.IsNullOrEmpty(sectionName))
            {
                return text;
            }
            string nl = text.IndexOf("\r\n", StringComparison.Ordinal) >= 0 ? "\r\n" : "\n";
            string[] lines = text.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
            string target = "[" + sectionName.Trim() + "]";
            int header = -1;
            for (int i = 0; i < lines.Length; i++)
            {
                if (string.Equals(lines[i].Trim(), target, StringComparison.OrdinalIgnoreCase))
                {
                    header = i;
                    break;
                }
            }
            if (header < 0)
            {
                return text;
            }
            int end = lines.Length;
            for (int i = header + 1; i < lines.Length; i++)
            {
                string t = lines[i].Trim();
                if (t.Length >= 2 && t[0] == '[' && t[t.Length - 1] == ']')
                {
                    end = i;
                    break;
                }
            }
            List<string> list = new List<string>(lines);
            int addAt = end;
            while (addAt > header + 1 && list[addAt - 1].Trim().Length == 0)
            {
                addAt--;
            }
            foreach (KeyValuePair<string, string> kv in values)
            {
                string key = kv.Key;
                string val = kv.Value == null ? "" : kv.Value;
                int found = -1;
                for (int i = header + 1; i < end; i++)
                {
                    string s = list[i].TrimStart();
                    if (s.Length <= key.Length)
                    {
                        continue;
                    }
                    if (string.Compare(s, 0, key, 0, key.Length, StringComparison.OrdinalIgnoreCase) != 0)
                    {
                        continue;
                    }
                    if (s[key.Length] != '=')
                    {
                        continue;
                    }
                    found = i;
                    break;
                }
                if (found >= 0)
                {
                    string t = list[found];
                    int indent = 0;
                    while (indent < t.Length && (t[indent] == ' ' || t[indent] == '\t'))
                    {
                        indent++;
                    }
                    list[found] = t.Substring(0, indent) + key + "=" + val;
                }
                else
                {
                    list.Insert(addAt, key + "=" + val);
                    addAt++;
                    end++;
                }
            }
            return string.Join(nl, list.ToArray());
        }

        // ============================================================
        // 选项 / 预览
        // ============================================================
        private void OnOptionsChanged(object sender, EventArgs e)
        {
            if (suppressEvents)
            {
                return;
            }
            if (chkElite == null || chkDeep == null || chkAdvanced == null || txtPreview == null)
            {
                return;
            }
            chkElite.Enabled = chkDeep.Checked;
            txtPreview.ReadOnly = !chkAdvanced.Checked;
            if (!chkAdvanced.Checked)
            {
                advancedEdited = false;
                lblPreviewHint.Text = "创建前请确认预览内容；创建只写入内存，仍需在主窗口点「保存全部修改」。";
                SchedulePreview();
            }
            else
            {
                lblPreviewHint.Text = "高级编辑模式：可直接修改上方文本；首行必须是 [新注册名]，不要删除以 ; [INI快速编辑器] 开头的标记行（删除后「我创建的段」将查不到该段），创建时以当前文本为准。";
                UpdateCreateState();
            }
            // v1.04：选项变化后重算字段差异（克隆段字段会随选项变化）
            RebuildDiff();
        }

        private CloneOptions BuildOptions()
        {
            CloneOptions opt = new CloneOptions();
            opt.SetImage = chkSetImage.Checked;
            opt.KeepUIName = chkKeepUIName.Checked;
            opt.DeepCloneWeapons = chkDeep.Checked;
            opt.CopyEliteWeapons = chkDeep.Checked && chkElite.Checked;
            opt.AddSuffix = chkDeep.Checked;
            opt.NewImageName = "";
            // v2：可选的中英文名（核心 BuildPlan 会写入段标记注释，Apply 会写入注册行注释）
            opt.ChineseName = GetChineseName();
            opt.EnglishName = GetEnglishName();
            return opt;
        }

        private void SchedulePreview()
        {
            if (suppressEvents)
            {
                return;
            }
            tmrPreview.Stop();
            tmrPreview.Start();
        }

        private void OnPreviewTimerTick(object sender, EventArgs e)
        {
            tmrPreview.Stop();
            BuildPreviewNow();
        }

        private void BuildPreviewNow()
        {
            if (suppressEvents)
            {
                return;
            }
            if (selectedBase == null)
            {
                currentPlan = null;
                SetPreviewText("请先在「基础单位」列表中选择一个可克隆的段。");
                UpdateCreateState();
                return;
            }
            if (chkAdvanced.Checked && advancedEdited)
            {
                UpdateCreateState();
                return;
            }
            string name = txtNewName.Text == null ? "" : txtNewName.Text.Trim();
            bool ok;
            bool warning;
            string message;
            ValidateName(name, out ok, out warning, out message);
            if (!ok)
            {
                currentPlan = null;
                SetPreviewText("新注册名无效：" + message);
                UpdateCreateState();
                return;
            }
            try
            {
                CloneOptions opt = BuildOptions();
                currentPlan = engine.BuildPlan(selectedBase.Name, name, opt);
                if (currentPlan != null)
                {
                    // v1.04：把「采用对比值」得到的字段写进生成的新单位段
                    currentPlan.UnitSectionText = ApplyAdoptedValues(currentPlan.UnitSectionText, currentPlan.NewName, adoptedValues);
                }
                string text = currentPlan == null ? "" : currentPlan.BuildPreview();
                SetPreviewText(text);
            }
            catch (Exception ex)
            {
                currentPlan = null;
                SetPreviewText("无法生成预览：" + ex.Message);
            }
            UpdateCreateState();
        }

        private void SetPreviewText(string text)
        {
            suppressEvents = true;
            try
            {
                txtPreview.Text = text == null ? "" : text;
            }
            finally
            {
                suppressEvents = false;
            }
        }

        private void OnPreviewChanged(object sender, EventArgs e)
        {
            if (suppressEvents)
            {
                return;
            }
            if (chkAdvanced.Checked)
            {
                advancedEdited = true;
                lblPreviewHint.Text = "高级编辑模式：首行必须是 [新注册名]，且不要删除以 ; [INI快速编辑器] 开头的标记行；创建时以当前文本为准。";
            }
        }

        // ============================================================
        // 创建
        // ============================================================
        private void OnCreateClick(object sender, EventArgs e)
        {
            if (selectedBase == null)
            {
                MessageBox.Show(this, "请先选择基础单位。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            if (string.IsNullOrEmpty(RegistryTableOf(selectedBase.Type)))
            {
                MessageBox.Show(this, "该类型没有可写入的注册表，不能克隆。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            string name = txtNewName.Text == null ? "" : txtNewName.Text.Trim();
            bool ok;
            bool warning;
            string message;
            ValidateName(name, out ok, out warning, out message);
            if (!ok)
            {
                MessageBox.Show(this, message, "新注册名无效", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                txtNewName.Focus();
                return;
            }

            string namesMessage;
            if (!ValidateNamesFields(out namesMessage))
            {
                MessageBox.Show(this, namesMessage, "中英文名无效", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                RefreshNamesHint();
                return;
            }

            ClonePlan plan = null;
            try
            {
                if (chkAdvanced.Checked && advancedEdited)
                {
                    plan = BuildPlanFromAdvancedText(name);
                }
                else
                {
                    plan = engine.BuildPlan(selectedBase.Name, name, BuildOptions());
                    if (plan != null)
                    {
                        // v1.04：应用「采用对比值」
                        plan.UnitSectionText = ApplyAdoptedValues(plan.UnitSectionText, plan.NewName, adoptedValues);
                    }
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "无法创建：" + ex.Message, "创建失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }
            if (plan == null)
            {
                return;
            }

            // v2：高级模式下用户可能删掉了核心生成的标记行——允许创建，但先确认一次
            if (chkAdvanced.Checked && advancedEdited && !ContainsEditorMarker(plan.UnitSectionText))
            {
                if (MessageBox.Show(this,
                    "自定义文本中不含程序标记，创建后将无法在「我创建的段」中按名称查到，继续？",
                    "缺少程序标记", MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes)
                {
                    return;
                }
            }

            if (plan.Warnings != null && plan.Warnings.Count > 0)
            {
                StringBuilder sb = new StringBuilder();
                for (int i = 0; i < plan.Warnings.Count; i++)
                {
                    sb.AppendLine("· " + plan.Warnings[i]);
                }
                if (MessageBox.Show(this, "生成时有以下提示：\n\n" + sb.ToString() + "\n仍要创建吗？",
                    "确认创建", MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes)
                {
                    return;
                }
            }

            try
            {
                engine.Apply(plan);
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "应用克隆失败：" + ex.Message, "创建失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            CreatedName = plan.NewName;
            CreatedRegistryTable = plan.RegistryTable;
            CreatedType = TypeFromRegistry(plan.RegistryTable);
            CreatedTip = "提示：可在「工具 → 我创建的段」中按中文名 / 英文名快速找到该单位。";
            this.DialogResult = DialogResult.OK;
            this.Close();
        }

        /// <summary>高级模式：解析用户编辑过的预览文本，重建 ClonePlan（注册与注册表沿用 BuildPlan 结果）。</summary>
        private ClonePlan BuildPlanFromAdvancedText(string name)
        {
            string text = txtPreview.Text == null ? "" : txtPreview.Text;
            List<string> blocks = SplitSectionBlocks(text);
            if (blocks.Count == 0)
            {
                MessageBox.Show(this, "预览文本为空或没有段头（第一行必须是 [" + name + "]）。",
                    "格式错误", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return null;
            }
            string firstHeader = GetHeaderName(blocks[0]);
            if (firstHeader == null || !string.Equals(firstHeader, name, StringComparison.OrdinalIgnoreCase))
            {
                MessageBox.Show(this, "高级模式下预览文本第一行必须是 [" + name + "]。",
                    "格式错误", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return null;
            }

            ClonePlan plan = engine.BuildPlan(selectedBase.Name, name, BuildOptions());
            if (plan == null)
            {
                return null;
            }
            plan.UnitSectionText = blocks[0];

            List<CloneExtraSection> extras = new List<CloneExtraSection>();
            Dictionary<string, string> renamed = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 1; i < blocks.Count; i++)
            {
                string extraName = GetHeaderName(blocks[i]);
                if (string.IsNullOrEmpty(extraName))
                {
                    continue;
                }
                CloneExtraSection match = FindExtraByName(plan.ExtraSections, extraName);
                CloneExtraSection ex = new CloneExtraSection();
                ex.Name = extraName;
                ex.Text = blocks[i];
                if (match != null)
                {
                    ex.RegistryTable = match.RegistryTable;
                }
                else
                {
                    CloneExtraSection byIndex = GetExtraAt(plan.ExtraSections, i - 1);
                    if (byIndex != null)
                    {
                        ex.RegistryTable = byIndex.RegistryTable;
                        renamed[byIndex.Name] = extraName;
                    }
                    else
                    {
                        ex.RegistryTable = GuessRegistryTable(blocks[i]);
                    }
                    if (string.IsNullOrEmpty(ex.RegistryTable))
                    {
                        plan.Warnings.Add(string.Format("额外段 [{0}] 无法确定注册表，可能不会自动注册。", extraName));
                    }
                }
                extras.Add(ex);
            }
            plan.ExtraSections = extras;

            List<CloneRegistration> regs = new List<CloneRegistration>();
            if (plan.Registrations != null)
            {
                for (int i = 0; i < plan.Registrations.Count; i++)
                {
                    CloneRegistration r = plan.Registrations[i];
                    if (r == null)
                    {
                        continue;
                    }
                    string finalName = r.Name;
                    if (!string.IsNullOrEmpty(finalName) && renamed.ContainsKey(finalName))
                    {
                        finalName = renamed[finalName];
                    }
                    bool isUnit = string.Equals(finalName, plan.NewName, StringComparison.OrdinalIgnoreCase);
                    bool isExtra = ExtraNameExists(extras, finalName);
                    if (isUnit || isExtra)
                    {
                        CloneRegistration nr = new CloneRegistration();
                        nr.Table = r.Table;
                        nr.Name = finalName;
                        regs.Add(nr);
                    }
                }
            }
            plan.Registrations = regs;
            return plan;
        }

        private static List<string> SplitSectionBlocks(string text)
        {
            List<string> blocks = new List<string>();
            string normalized = text == null ? "" : text.Replace("\r\n", "\n").Replace('\r', '\n');
            string[] lines = normalized.Split('\n');
            List<string> cur = null;
            for (int i = 0; i < lines.Length; i++)
            {
                string t = lines[i].Trim();
                bool isHeader = t.Length >= 2 && t[0] == '[' && t[t.Length - 1] == ']';
                if (isHeader)
                {
                    if (cur != null)
                    {
                        blocks.Add(JoinLines(cur));
                    }
                    cur = new List<string>();
                    cur.Add(lines[i]);
                }
                else if (cur != null)
                {
                    cur.Add(lines[i]);
                }
            }
            if (cur != null)
            {
                blocks.Add(JoinLines(cur));
            }
            return blocks;
        }

        private static string JoinLines(List<string> lines)
        {
            string joined = string.Join("\r\n", lines.ToArray());
            return joined.TrimEnd();
        }

        private static string GetHeaderName(string block)
        {
            if (block == null)
            {
                return null;
            }
            string[] lines = block.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
            for (int i = 0; i < lines.Length; i++)
            {
                string t = lines[i].Trim();
                if (t.Length == 0)
                {
                    continue;
                }
                if (t.Length >= 2 && t[0] == '[' && t[t.Length - 1] == ']')
                {
                    return t.Substring(1, t.Length - 2);
                }
                return null;
            }
            return null;
        }

        private static CloneExtraSection FindExtraByName(List<CloneExtraSection> list, string name)
        {
            if (list == null || string.IsNullOrEmpty(name))
            {
                return null;
            }
            for (int i = 0; i < list.Count; i++)
            {
                if (list[i] != null && string.Equals(list[i].Name, name, StringComparison.OrdinalIgnoreCase))
                {
                    return list[i];
                }
            }
            return null;
        }

        private static CloneExtraSection GetExtraAt(List<CloneExtraSection> list, int index)
        {
            if (list == null || index < 0 || index >= list.Count)
            {
                return null;
            }
            return list[index];
        }

        private static bool ExtraNameExists(List<CloneExtraSection> list, string name)
        {
            return FindExtraByName(list, name) != null;
        }

        private static string GuessRegistryTable(string block)
        {
            string text = block == null ? "" : block;
            if (ContainsToken(text, "Verses=") || ContainsToken(text, "CellSpread=") || ContainsToken(text, "Wall="))
            {
                return "Warheads";
            }
            if (ContainsToken(text, "ROT=") || ContainsToken(text, "Arcing=") || ContainsToken(text, "AA="))
            {
                return "Projectiles";
            }
            if (ContainsToken(text, "ROF=") || ContainsToken(text, "Range=") || ContainsToken(text, "Warhead="))
            {
                return "WeaponTypes";
            }
            return "";
        }

        private static bool ContainsEditorMarker(string text)
        {
            if (string.IsNullOrEmpty(text))
            {
                return false;
            }
            return text.IndexOf(EditorMarkerText, StringComparison.Ordinal) >= 0;
        }

        private static bool ContainsToken(string text, string token)
        {
            return text.IndexOf(token, StringComparison.OrdinalIgnoreCase) >= 0;
        }
    }
}
