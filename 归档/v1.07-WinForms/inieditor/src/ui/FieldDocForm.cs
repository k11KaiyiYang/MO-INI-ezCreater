using System;
using System.Collections.Generic;
using System.Drawing;
using System.Windows.Forms;
using IniTools;

namespace IniEditorUI
{
    /// <summary>
    /// 单字段说明编辑窗（v1.04）：读取知识库合并后的有效值，编辑后写入「字段说明补丁」。
    /// v1.04：窗口可缩放（Sizable + MinimumSize + AutoScroll），底部固定按钮栏；
    /// 新增「适用范围」三态矩阵（建筑/步兵/载具/机场战机），与 only_types/exclude_types 双向换算。
    /// v1.05：删除 JumpJet 选项（与「机场战机」重复）；补丁的 requires_jumpjet 固定写空（不覆盖内置数据）。
    /// </summary>
    internal sealed class FieldDocForm : Form
    {
        private readonly KnowledgeBase kb;
        private readonly string scope;
        private readonly string key;

        private Panel freeBody;
        private Panel topPanel;
        private Label lblScopeValue;
        private Label lblKeyValue;
        private Label lblDescTitle;
        private TextBox txtDesc;
        private Label lblDefaultTitle;
        private TextBox txtDefault;
        private Label lblChapterTitle;
        private TextBox txtChapter;
        private Label lblOnlyTitle;
        private TextBox txtOnly;
        private Label lblExcludeTitle;
        private TextBox txtExclude;
        private Label lblTypesHint;
        private Label lblMatrixTitle;
        private CheckBox chkBuilding;
        private CheckBox chkInfantry;
        private CheckBox chkVehicle;
        private CheckBox chkAircraft;
        private Label lblMatrixHint;
        private Label lblSaveHint;
        private Label lblStateHint;
        private Label lblPatchHint;
        private Label lblRequiredHint;

        private string initialDesc = "";
        private string initialDefault = "";
        private string initialChapter = "";
        private string initialOnly = "";
        private string initialExclude = "";

        private bool loading;
        private bool layouting;
        private bool textEditedManually;

        /// <summary>本次窗口内是否发生过补丁变更（保存或恢复默认）。</summary>
        public bool Changed;

        private FieldDocForm(KnowledgeBase kb, string scope, string key)
        {
            this.kb = kb;
            this.scope = scope == null ? "" : scope.Trim();
            this.key = key == null ? "" : key.Trim();
            InitializeComponent();
            LoadValues();
            // v1.07：窗口位置/大小记忆
            FormStateHelper.ApplyBounds(this, "FieldDocForm");
            this.FormClosing += new FormClosingEventHandler(OnFormClosingState);
        }

        private void OnFormClosingState(object sender, FormClosingEventArgs e)
        {
            try
            {
                FormStateHelper.SaveBounds(this, "FieldDocForm");
            }
            catch (Exception)
            {
            }
        }

        /// <summary>打开单字段说明编辑窗；返回是否发生了补丁变更。</summary>
        public static bool Edit(IWin32Window owner, KnowledgeBase kb, string scope, string key)
        {
            if (kb == null)
            {
                return false;
            }
            using (FieldDocForm f = new FieldDocForm(kb, scope, key))
            {
                f.ShowDialog(owner);
                return f.Changed;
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
            this.Text = "编辑字段说明（" + (key.Length == 0 ? "?" : key) + "）";
            this.ClientSize = new Size(780, 640);
            this.MinimumSize = new Size(640, 460);
            this.StartPosition = FormStartPosition.CenterParent;
            this.FormBorderStyle = FormBorderStyle.Sizable;
            this.MinimizeBox = false;
            this.MaximizeBox = true;
            this.ShowInTaskbar = false;

            // ---------- 顶部：作用域 / 字段名 / 必填提示 / 补丁路径 ----------
            Panel top = new Panel();
            top.Dock = DockStyle.Top;
            top.Height = 74;
            topPanel = top;

            Label lblScopeTitle = new Label();
            lblScopeTitle.Text = "作用域：";
            lblScopeTitle.AutoSize = true;
            lblScopeTitle.Location = new Point(14, 12);
            lblScopeTitle.ForeColor = Color.DimGray;

            lblScopeValue = new Label();
            lblScopeValue.AutoSize = true;
            lblScopeValue.Location = new Point(78, 12);
            lblScopeValue.Font = new Font("微软雅黑", 9f, FontStyle.Bold);

            Label lblKeyTitle = new Label();
            lblKeyTitle.Text = "字段名：";
            lblKeyTitle.AutoSize = true;
            lblKeyTitle.Location = new Point(390, 12);
            lblKeyTitle.ForeColor = Color.DimGray;

            lblKeyValue = new Label();
            lblKeyValue.AutoSize = true;
            lblKeyValue.Location = new Point(454, 12);
            lblKeyValue.Font = new Font("微软雅黑", 9f, FontStyle.Bold);

            lblPatchHint = new Label();
            lblPatchHint.AutoSize = true;
            lblPatchHint.MaximumSize = new Size(740, 0);
            lblPatchHint.Location = new Point(14, 38);
            lblPatchHint.ForeColor = Color.DimGray;

            // v1.06：必填字段只读提示（数据来自 knowledge 的 required/required_note）
            lblRequiredHint = new Label();
            lblRequiredHint.AutoSize = true;
            lblRequiredHint.MaximumSize = new Size(740, 0);
            lblRequiredHint.Location = new Point(14, 60);
            lblRequiredHint.ForeColor = Color.Firebrick;
            lblRequiredHint.Font = new Font("微软雅黑", 9f, FontStyle.Bold);
            lblRequiredHint.Visible = false;

            top.Controls.Add(lblScopeTitle);
            top.Controls.Add(lblScopeValue);
            top.Controls.Add(lblKeyTitle);
            top.Controls.Add(lblKeyValue);
            top.Controls.Add(lblPatchHint);
            top.Controls.Add(lblRequiredHint);

            // ---------- 中部：可滚动内容区 ----------
            freeBody = new Panel();
            freeBody.Dock = DockStyle.Fill;
            freeBody.AutoScroll = true;
            freeBody.BorderStyle = BorderStyle.None;

            lblDescTitle = new Label();
            lblDescTitle.Text = "说明：";
            lblDescTitle.AutoSize = true;
            lblDescTitle.Location = new Point(14, 46);
            lblDescTitle.ForeColor = Color.DimGray;

            txtDesc = new TextBox();
            txtDesc.Location = new Point(78, 42);
            txtDesc.Size = new Size(664, 170);
            txtDesc.Multiline = true;
            txtDesc.ScrollBars = ScrollBars.Vertical;
            txtDesc.AcceptsReturn = true;

            lblDefaultTitle = new Label();
            lblDefaultTitle.Text = "缺省值：";
            lblDefaultTitle.AutoSize = true;
            lblDefaultTitle.Location = new Point(14, 224);
            lblDefaultTitle.ForeColor = Color.DimGray;

            txtDefault = new TextBox();
            txtDefault.Location = new Point(78, 220);
            txtDefault.Width = 200;

            lblChapterTitle = new Label();
            lblChapterTitle.Text = "章节：";
            lblChapterTitle.AutoSize = true;
            lblChapterTitle.Location = new Point(320, 224);
            lblChapterTitle.ForeColor = Color.DimGray;

            txtChapter = new TextBox();
            txtChapter.Location = new Point(368, 220);
            txtChapter.Width = 374;

            lblOnlyTitle = new Label();
            lblOnlyTitle.Text = "仅适用类型：";
            lblOnlyTitle.AutoSize = true;
            lblOnlyTitle.Location = new Point(14, 258);
            lblOnlyTitle.ForeColor = Color.DimGray;

            txtOnly = new TextBox();
            txtOnly.Location = new Point(100, 254);
            txtOnly.Width = 642;
            txtOnly.TextChanged += new EventHandler(OnTypesTextChanged);

            lblExcludeTitle = new Label();
            lblExcludeTitle.Text = "排除类型：";
            lblExcludeTitle.AutoSize = true;
            lblExcludeTitle.Location = new Point(14, 290);
            lblExcludeTitle.ForeColor = Color.DimGray;

            txtExclude = new TextBox();
            txtExclude.Location = new Point(100, 286);
            txtExclude.Width = 642;
            txtExclude.TextChanged += new EventHandler(OnTypesTextChanged);

            lblTypesHint = new Label();
            lblTypesHint.Text = "高级文本框：英文类型名逗号分隔（building / infantry / vehicle / aircraft）；留空/半选表示不覆盖。手动修改文本后，下方矩阵会恢复为「未覆盖」。";
            lblTypesHint.AutoSize = true;
            lblTypesHint.MaximumSize = new Size(642, 0);
            lblTypesHint.Location = new Point(100, 316);
            lblTypesHint.ForeColor = Color.DimGray;

            lblMatrixTitle = new Label();
            lblMatrixTitle.Text = "适用范围（勾选 = 适用；取消 = 不适用；半选（方块）= 未覆盖）：";
            lblMatrixTitle.AutoSize = true;
            lblMatrixTitle.Location = new Point(14, 350);
            lblMatrixTitle.ForeColor = Color.Black;

            chkBuilding = MakeTypeCheck("建筑", 372);
            chkInfantry = MakeTypeCheck("步兵", 372);
            chkVehicle = MakeTypeCheck("载具", 372);
            chkAircraft = MakeTypeCheck("机场战机", 372);

            lblMatrixHint = new Label();
            lblMatrixHint.Text = "矩阵换算：勾选集非空且取消集非空 → 仅适用=勾选、排除=取消；只有取消集 → 排除；只有勾选集 → 仅适用；全部半选 → 两列都不覆盖。";
            lblMatrixHint.AutoSize = true;
            lblMatrixHint.MaximumSize = new Size(642, 0);
            lblMatrixHint.Location = new Point(100, 430);
            lblMatrixHint.ForeColor = Color.DimGray;

            lblSaveHint = new Label();
            lblSaveHint.Text = "保存后立即写入补丁文件并生效；「恢复默认」会删除本字段的补丁覆盖。";
            lblSaveHint.AutoSize = true;
            lblSaveHint.MaximumSize = new Size(730, 0);
            lblSaveHint.Location = new Point(14, 470);
            lblSaveHint.ForeColor = Color.DimGray;

            lblStateHint = new Label();
            lblStateHint.AutoSize = true;
            lblStateHint.Location = new Point(14, 496);
            lblStateHint.ForeColor = Color.DimGray;

            freeBody.Controls.Add(lblDescTitle);
            freeBody.Controls.Add(txtDesc);
            freeBody.Controls.Add(lblDefaultTitle);
            freeBody.Controls.Add(txtDefault);
            freeBody.Controls.Add(lblChapterTitle);
            freeBody.Controls.Add(txtChapter);
            freeBody.Controls.Add(lblOnlyTitle);
            freeBody.Controls.Add(txtOnly);
            freeBody.Controls.Add(lblExcludeTitle);
            freeBody.Controls.Add(txtExclude);
            freeBody.Controls.Add(lblTypesHint);
            freeBody.Controls.Add(lblMatrixTitle);
            freeBody.Controls.Add(chkBuilding);
            freeBody.Controls.Add(chkInfantry);
            freeBody.Controls.Add(chkVehicle);
            freeBody.Controls.Add(chkAircraft);
            freeBody.Controls.Add(lblMatrixHint);
            freeBody.Controls.Add(lblSaveHint);
            freeBody.Controls.Add(lblStateHint);

            // ---------- 底部：固定按钮栏（始终可见） ----------
            FlowLayoutPanel bottom = new FlowLayoutPanel();
            bottom.Dock = DockStyle.Bottom;
            bottom.Height = 54;
            bottom.FlowDirection = FlowDirection.RightToLeft;
            bottom.WrapContents = false;
            bottom.Padding = new Padding(0, 10, 12, 0);

            Button btnCancel = new Button();
            btnCancel.Text = "取消";
            btnCancel.Size = new Size(90, 30);
            btnCancel.Margin = new Padding(8, 0, 0, 0);
            btnCancel.DialogResult = DialogResult.Cancel;

            Button btnReset = new Button();
            btnReset.Text = "恢复默认";
            btnReset.Size = new Size(110, 30);
            btnReset.Margin = new Padding(8, 0, 0, 0);
            btnReset.Click += new EventHandler(OnResetClick);

            Button btnSave = new Button();
            btnSave.Text = "保存到补丁";
            btnSave.Size = new Size(120, 30);
            btnSave.Margin = new Padding(8, 0, 0, 0);
            btnSave.Click += new EventHandler(OnSaveClick);

            bottom.Controls.Add(btnCancel);
            bottom.Controls.Add(btnReset);
            bottom.Controls.Add(btnSave);

            this.Controls.Add(freeBody);
            this.Controls.Add(bottom);
            this.Controls.Add(top);
            this.CancelButton = btnCancel;

            top.Resize += new EventHandler(OnTopResize);
            freeBody.Resize += new EventHandler(OnBodyResize);
            this.Load += new EventHandler(OnFormLoad);

            this.ResumeLayout(false);
        }

        private CheckBox MakeTypeCheck(string text, int y)
        {
            CheckBox chk = new CheckBox();
            chk.Text = text;
            chk.AutoSize = true;
            chk.ThreeState = true;
            chk.Location = new Point(100, y);
            chk.CheckStateChanged += new EventHandler(OnMatrixChanged);
            return chk;
        }

        // ============================================================
        // 自适应布局
        // ============================================================
        private void OnFormLoad(object sender, EventArgs e)
        {
            LayoutContent();
        }

        private void OnBodyResize(object sender, EventArgs e)
        {
            LayoutContent();
        }

        private void OnTopResize(object sender, EventArgs e)
        {
            if (lblPatchHint != null)
            {
                lblPatchHint.MaximumSize = new Size(Math.Max(200, this.Width - 60), 0);
            }
            if (lblRequiredHint != null && lblRequiredHint.Text.Length > 0)
            {
                lblRequiredHint.MaximumSize = new Size(Math.Max(200, this.Width - 60), 0);
                AdjustRequiredHintHeight();
            }
        }

        /// <summary>v1.06：必填字段只读提示（RequiredNote 优先，其次 Required 类型标记；都空则隐藏）。</summary>
        private void UpdateRequiredHint(FieldInfo fi)
        {
            if (lblRequiredHint == null)
            {
                return;
            }
            string note = fi == null || fi.RequiredNote == null ? "" : fi.RequiredNote.Trim();
            string req = fi == null || fi.Required == null ? "" : fi.Required.Trim();
            if (note.Length == 0 && req.Length == 0)
            {
                lblRequiredHint.Text = "";
                lblRequiredHint.Visible = false;
                if (topPanel != null)
                {
                    topPanel.Height = 74;
                }
                return;
            }
            lblRequiredHint.Text = "必填字段：" + (note.Length > 0 ? note : RequiredRuleText(req));
            lblRequiredHint.MaximumSize = new Size(Math.Max(200, this.Width - 60), 0);
            lblRequiredHint.Visible = true;
            AdjustRequiredHintHeight();
        }

        /// <summary>必填规则 token 的可读文案（RequiredNote 为空时的回退显示）。</summary>
        private static string RequiredRuleText(string rule)
        {
            if (rule == "always")
            {
                return "不能缺省（必填）";
            }
            if (rule == "aircraft")
            {
                return "机场战机类单位不可缺省或为 none";
            }
            if (rule == "ammo!=none")
            {
                return "Ammo 不为 none 时不可缺省";
            }
            return rule;
        }

        private void AdjustRequiredHintHeight()
        {
            // 注意：窗体未显示时 Control.Visible 的读数受父级影响，这里用 Text 判断
            if (lblRequiredHint == null || topPanel == null || lblRequiredHint.Text.Length == 0)
            {
                return;
            }
            // 补丁路径可能折行，按实际高度把必填提示放到它下面
            int top = lblPatchHint == null ? 60 : lblPatchHint.Top + lblPatchHint.PreferredHeight + 4;
            if (top < 60)
            {
                top = 60;
            }
            lblRequiredHint.Top = top;
            topPanel.Height = top + lblRequiredHint.PreferredHeight + 8;
        }

        private void LayoutContent()
        {
            if (layouting || freeBody == null || txtDesc == null)
            {
                return;
            }
            layouting = true;
            try
            {
                int w = freeBody.ClientSize.Width;
                int right = w - 18;
                if (right < 400)
                {
                    right = 400;
                }

                int descH = freeBody.ClientSize.Height - 342;
                if (descH < 90)
                {
                    descH = 90;
                }
                if (descH > 420)
                {
                    descH = 420;
                }
                txtDesc.Width = right - 78;
                txtDesc.Height = descH;
                lblDescTitle.Top = txtDesc.Top + 3;

                int y = txtDesc.Top + descH + 8;
                txtDefault.Top = y;
                lblDefaultTitle.Top = y + 3;
                txtChapter.Top = y;
                lblChapterTitle.Top = y + 3;
                txtChapter.Width = right - 368;
                if (txtChapter.Width < 120)
                {
                    txtChapter.Width = 120;
                }
                y += 34;

                txtOnly.Top = y;
                lblOnlyTitle.Top = y + 3;
                txtOnly.Width = right - 100;
                y += 32;

                txtExclude.Top = y;
                lblExcludeTitle.Top = y + 3;
                txtExclude.Width = right - 100;
                y += 30;

                int wrapW = right - 100;
                if (wrapW < 160)
                {
                    wrapW = 160;
                }
                lblTypesHint.MaximumSize = new Size(wrapW, 0);
                lblTypesHint.Top = y;
                y = lblTypesHint.Bottom + 6;

                lblMatrixTitle.Top = y;
                y += 24;

                int cx = 100;
                PlaceTypeCheck(chkBuilding, ref cx, y);
                PlaceTypeCheck(chkInfantry, ref cx, y);
                PlaceTypeCheck(chkVehicle, ref cx, y);
                PlaceTypeCheck(chkAircraft, ref cx, y);
                y += 26;

                lblMatrixHint.MaximumSize = new Size(wrapW, 0);
                lblMatrixHint.Top = y;
                y = lblMatrixHint.Bottom + 6;

                lblSaveHint.MaximumSize = new Size(right - 28, 0);
                lblSaveHint.Top = y;
                y = lblSaveHint.Bottom + 4;

                lblStateHint.Top = y;
                y = lblStateHint.Bottom + 10;

                freeBody.AutoScrollMinSize = new Size(0, y);
            }
            finally
            {
                layouting = false;
            }
        }

        private static void PlaceTypeCheck(CheckBox chk, ref int x, int y)
        {
            if (chk == null)
            {
                return;
            }
            chk.Location = new Point(x, y);
            x += chk.Width + 16;
        }

        // ============================================================
        // 读取 / 保存
        // ============================================================
        private void LoadValues()
        {
            FieldInfo fi = FindField();
            loading = true;
            try
            {
                lblScopeValue.Text = KnowledgeBase.ScopeToCn(scope) + "（" + Short(scope) + "）";
                lblKeyValue.Text = key;

                txtDesc.Text = fi == null || fi.Desc == null ? "" : fi.Desc;
                txtDefault.Text = fi == null || fi.DefaultValue == null ? "" : fi.DefaultValue;
                txtChapter.Text = fi == null || fi.Chapter == null ? "" : fi.Chapter;
                txtOnly.Text = fi == null || fi.OnlyTypes == null ? "" : fi.OnlyTypes;
                txtExclude.Text = fi == null || fi.ExcludeTypes == null ? "" : fi.ExcludeTypes;

                ApplyMatrixFromTypes(txtOnly.Text, txtExclude.Text);

                bool overridden = false;
                try
                {
                    overridden = kb != null && kb.IsOverridden(scope, key);
                }
                catch (Exception)
                {
                    overridden = false;
                }
                lblStateHint.Text = overridden
                    ? "当前状态：该字段已被补丁覆盖（「恢复默认」可还原内置说明）。"
                    : "当前状态：使用内置知识库说明。";
                lblPatchHint.Text = "补丁文件：" + PatchPathText();
                UpdateRequiredHint(fi);

                initialDesc = CleanCell(txtDesc.Text);
                initialDefault = CleanCell(txtDefault.Text);
                initialChapter = CleanCell(txtChapter.Text);
                initialOnly = CleanCell(txtOnly.Text);
                initialExclude = CleanCell(txtExclude.Text);
            }
            finally
            {
                loading = false;
            }
            textEditedManually = false;
        }

        private FieldInfo FindField()
        {
            if (kb == null || kb.Fields == null)
            {
                return null;
            }
            for (int i = 0; i < kb.Fields.Count; i++)
            {
                FieldInfo fi = kb.Fields[i];
                if (fi == null)
                {
                    continue;
                }
                if (string.Equals(fi.Scope, scope, StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(fi.Key, key, StringComparison.OrdinalIgnoreCase))
                {
                    return fi;
                }
            }
            return null;
        }

        // ============================================================
        // 适用范围矩阵 ⇄ only/exclude 文本
        // ============================================================
        private void OnMatrixChanged(object sender, EventArgs e)
        {
            if (loading)
            {
                return;
            }
            textEditedManually = false;
            string only;
            string exclude;
            ComputeTypesFromMatrix(out only, out exclude);
            loading = true;
            try
            {
                txtOnly.Text = only;
                txtExclude.Text = exclude;
            }
            finally
            {
                loading = false;
            }
        }

        private void OnTypesTextChanged(object sender, EventArgs e)
        {
            if (loading)
            {
                return;
            }
            textEditedManually = true;
            loading = true;
            try
            {
                SetAllTypesIndeterminate();
            }
            finally
            {
                loading = false;
            }
        }

        private void SetAllTypesIndeterminate()
        {
            chkBuilding.CheckState = CheckState.Indeterminate;
            chkInfantry.CheckState = CheckState.Indeterminate;
            chkVehicle.CheckState = CheckState.Indeterminate;
            chkAircraft.CheckState = CheckState.Indeterminate;
        }

        /// <summary>由 only/exclude 文本反解矩阵：命中 only → 勾选；命中 exclude → 取消；其余半选。</summary>
        private void ApplyMatrixFromTypes(string only, string exclude)
        {
            chkBuilding.CheckState = CheckState.Indeterminate;
            chkInfantry.CheckState = CheckState.Indeterminate;
            chkVehicle.CheckState = CheckState.Indeterminate;
            chkAircraft.CheckState = CheckState.Indeterminate;

            string[] onlyParts = SplitTypes(only);
            for (int i = 0; i < onlyParts.Length; i++)
            {
                CheckBox chk = TypeCheckOf(onlyParts[i]);
                if (chk != null)
                {
                    chk.CheckState = CheckState.Checked;
                }
            }
            string[] exParts = SplitTypes(exclude);
            for (int i = 0; i < exParts.Length; i++)
            {
                CheckBox chk = TypeCheckOf(exParts[i]);
                if (chk != null && chk.CheckState != CheckState.Checked)
                {
                    chk.CheckState = CheckState.Unchecked;
                }
            }
        }

        /// <summary>勾选集 → only；取消集 → exclude（规格：两集都空时两列都不覆盖）。</summary>
        private void ComputeTypesFromMatrix(out string only, out string exclude)
        {
            List<string> checkedTypes = new List<string>();
            List<string> uncheckedTypes = new List<string>();
            AddTypeState(chkBuilding, "building", checkedTypes, uncheckedTypes);
            AddTypeState(chkInfantry, "infantry", checkedTypes, uncheckedTypes);
            AddTypeState(chkVehicle, "vehicle", checkedTypes, uncheckedTypes);
            AddTypeState(chkAircraft, "aircraft", checkedTypes, uncheckedTypes);
            only = string.Join(",", checkedTypes.ToArray());
            exclude = string.Join(",", uncheckedTypes.ToArray());
        }

        private static void AddTypeState(CheckBox chk, string type,
            List<string> checkedTypes, List<string> uncheckedTypes)
        {
            if (chk == null)
            {
                return;
            }
            if (chk.CheckState == CheckState.Checked)
            {
                checkedTypes.Add(type);
            }
            else if (chk.CheckState == CheckState.Unchecked)
            {
                uncheckedTypes.Add(type);
            }
        }

        private CheckBox TypeCheckOf(string type)
        {
            string t = type == null ? "" : type.Trim().ToLowerInvariant();
            if (t == "building")
            {
                return chkBuilding;
            }
            if (t == "infantry")
            {
                return chkInfantry;
            }
            if (t == "vehicle")
            {
                return chkVehicle;
            }
            if (t == "aircraft")
            {
                return chkAircraft;
            }
            return null;
        }

        private static string[] SplitTypes(string text)
        {
            if (string.IsNullOrEmpty(text))
            {
                return new string[0];
            }
            return text.Split(',');
        }

        // ============================================================
        // 保存 / 恢复默认
        // ============================================================
        private void OnSaveClick(object sender, EventArgs e)
        {
            if (scope.Length == 0)
            {
                MessageBox.Show(this, "该字段没有作用域信息，无法写入补丁。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            bool hadLineBreak = HasLineBreak(txtDesc.Text)
                || HasLineBreak(txtDefault.Text) || HasLineBreak(txtChapter.Text)
                || HasLineBreak(txtOnly.Text) || HasLineBreak(txtExclude.Text);

            string newDesc = CleanCell(txtDesc.Text);
            string newDefault = CleanCell(txtDefault.Text);
            string newChapter = CleanCell(txtChapter.Text);

            string matrixOnly;
            string matrixExclude;
            ComputeTypesFromMatrix(out matrixOnly, out matrixExclude);
            string newOnly = textEditedManually ? CleanCell(txtOnly.Text) : matrixOnly;
            string newExclude = textEditedManually ? CleanCell(txtExclude.Text) : matrixExclude;

            if (newDesc == initialDesc && newDefault == initialDefault && newChapter == initialChapter
                && newOnly == initialOnly && newExclude == initialExclude)
            {
                MessageBox.Show(this, "没有检测到任何修改，未写入补丁。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            FieldPatch p = new FieldPatch();
            p.Scope = scope;
            p.Key = key;
            p.Desc = ToPatchCell(txtDesc.Text);
            p.Default = ToPatchCell(txtDefault.Text);
            p.Chapter = ToPatchCell(txtChapter.Text);
            if (textEditedManually)
            {
                // 高级文本框模式：空文本表示显式清空该列
                p.OnlyTypes = ToPatchCell(newOnly);
                p.ExcludeTypes = ToPatchCell(newExclude);
            }
            else
            {
                // 矩阵模式：全半选 → 两列都不覆盖（空串）
                p.OnlyTypes = newOnly;
                p.ExcludeTypes = newExclude;
            }
            // v1.05：界面不再提供 JumpJet 选项，requires_jumpjet 固定写空（不覆盖），保留内置/已有数据里的限制
            p.RequiresJumpjet = "";

            try
            {
                kb.ApplyPatch(p);
                kb.SavePatches();
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "保存补丁失败：" + ex.Message, "错误",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }
            Changed = true;
            string msg = "已保存到补丁文件：\n" + PatchPathText();
            if (hadLineBreak)
            {
                msg += "\n\n注意：多行文本中的换行符已替换为空格（补丁为单行 TSV 格式）。";
            }
            MessageBox.Show(this, msg, "保存成功", MessageBoxButtons.OK, MessageBoxIcon.Information);
            this.DialogResult = DialogResult.OK;
            this.Close();
        }

        private void OnResetClick(object sender, EventArgs e)
        {
            if (MessageBox.Show(this,
                "恢复默认将删除字段 [" + key + "] 的补丁覆盖，回到内置说明。确定吗？",
                "确认恢复默认", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
            {
                return;
            }
            try
            {
                kb.RemovePatch(scope, key);
                kb.SavePatches();
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "恢复默认失败：" + ex.Message, "错误",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }
            Changed = true;
            LoadValues();
            MessageBox.Show(this, "已恢复内置说明（补丁已更新）。", "完成",
                MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        // ============================================================
        // 工具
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

        private static string Short(string s)
        {
            return s == null || s.Length == 0 ? "未指定" : s;
        }

        private static bool HasLineBreak(string s)
        {
            if (s == null)
            {
                return false;
            }
            return s.IndexOf('\r') >= 0 || s.IndexOf('\n') >= 0;
        }

        /// <summary>单元格文本清洗：Tab/换行替换为空格并去首尾空白（不写 &lt;空&gt;）。</summary>
        private static string CleanCell(string raw)
        {
            if (raw == null)
            {
                return "";
            }
            return raw.Replace('\t', ' ').Replace('\r', ' ').Replace('\n', ' ').Trim();
        }

        /// <summary>补丁单元格文本：Tab/换行替换为空格；空文本写成 &lt;空&gt; 表示显式清空。</summary>
        private static string ToPatchCell(string raw)
        {
            string s = CleanCell(raw);
            return s.Length == 0 ? "<空>" : s;
        }
    }
}
