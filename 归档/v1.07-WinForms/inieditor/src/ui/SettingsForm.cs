using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

namespace IniEditorUI
{
    /// <summary>
    /// 设置窗口：游戏根目录 / 备份目录 / 备份保留份数。
    /// 保存后写入 %APPDATA%\INI快速编辑器\config.ini，并更新 AppEnv 静态字段。
    /// </summary>
    public class SettingsForm : Form
    {
        private TextBox txtGameRoot;
        private TextBox txtBackupDir;
        private NumericUpDown numKeep;
        private Button btnBrowseRoot;
        private Button btnBrowseBackup;
        private Button btnRestoreBackup;
        private Button btnAutoDetect;
        private Button btnOk;
        private Button btnCancel;
        private Label lblGameRoot;
        private Label lblBackupDir;
        private Label lblKeep;
        private Label lblHint;
        private Label lblConfig;

        public SettingsForm()
        {
            InitializeComponent();
            LoadSettingsToControls();
        }

        /// <summary>以模态对话框显示设置窗口；用户点「确定」并保存成功返回 true。</summary>
        public static bool EditSettings(IWin32Window owner)
        {
            using (SettingsForm f = new SettingsForm())
            {
                DialogResult r;
                if (owner == null)
                {
                    f.StartPosition = FormStartPosition.CenterScreen;
                    r = f.ShowDialog();
                }
                else
                {
                    r = f.ShowDialog(owner);
                }
                return r == DialogResult.OK;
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
            this.Text = "设置";
            this.ClientSize = new Size(560, 300);
            this.FormBorderStyle = FormBorderStyle.FixedDialog;
            this.MaximizeBox = false;
            this.MinimizeBox = false;
            this.ShowInTaskbar = false;
            this.StartPosition = FormStartPosition.CenterParent;

            // 游戏根目录
            lblGameRoot = new Label();
            lblGameRoot.Text = "游戏根目录：";
            lblGameRoot.Location = new Point(16, 18);
            lblGameRoot.Size = new Size(96, 20);
            lblGameRoot.TextAlign = ContentAlignment.MiddleLeft;
            lblGameRoot.TabIndex = 0;
            this.Controls.Add(lblGameRoot);

            txtGameRoot = new TextBox();
            txtGameRoot.Location = new Point(118, 14);
            txtGameRoot.Size = new Size(316, 24);
            txtGameRoot.MaxLength = 320;
            txtGameRoot.TabIndex = 1;
            this.Controls.Add(txtGameRoot);

            btnBrowseRoot = new Button();
            btnBrowseRoot.Text = "浏览…";
            btnBrowseRoot.Location = new Point(442, 12);
            btnBrowseRoot.Size = new Size(100, 26);
            btnBrowseRoot.TabIndex = 2;
            btnBrowseRoot.Click += new EventHandler(OnBrowseGameRootClick);
            this.Controls.Add(btnBrowseRoot);

            // 备份目录
            lblBackupDir = new Label();
            lblBackupDir.Text = "备份目录：";
            lblBackupDir.Location = new Point(16, 56);
            lblBackupDir.Size = new Size(96, 20);
            lblBackupDir.TextAlign = ContentAlignment.MiddleLeft;
            lblBackupDir.TabIndex = 3;
            this.Controls.Add(lblBackupDir);

            txtBackupDir = new TextBox();
            txtBackupDir.Location = new Point(118, 52);
            txtBackupDir.Size = new Size(316, 24);
            txtBackupDir.MaxLength = 320;
            txtBackupDir.TabIndex = 4;
            this.Controls.Add(txtBackupDir);

            btnBrowseBackup = new Button();
            btnBrowseBackup.Text = "浏览…";
            btnBrowseBackup.Location = new Point(442, 50);
            btnBrowseBackup.Size = new Size(100, 26);
            btnBrowseBackup.TabIndex = 5;
            btnBrowseBackup.Click += new EventHandler(OnBrowseBackupClick);
            this.Controls.Add(btnBrowseBackup);

            btnRestoreBackup = new Button();
            btnRestoreBackup.Text = "恢复默认";
            btnRestoreBackup.Location = new Point(442, 84);
            btnRestoreBackup.Size = new Size(100, 26);
            btnRestoreBackup.TabIndex = 6;
            btnRestoreBackup.Click += new EventHandler(OnRestoreBackupClick);
            this.Controls.Add(btnRestoreBackup);

            // 保留份数
            lblKeep = new Label();
            lblKeep.Text = "保留份数：";
            lblKeep.Location = new Point(16, 90);
            lblKeep.Size = new Size(96, 20);
            lblKeep.TextAlign = ContentAlignment.MiddleLeft;
            lblKeep.TabIndex = 7;
            this.Controls.Add(lblKeep);

            numKeep = new NumericUpDown();
            numKeep.Location = new Point(118, 86);
            numKeep.Size = new Size(84, 24);
            numKeep.Minimum = 1;
            numKeep.Maximum = 999;
            numKeep.Value = 50;
            numKeep.TextAlign = HorizontalAlignment.Left;
            numKeep.TabIndex = 8;
            this.Controls.Add(numKeep);

            // 提示
            lblHint = new Label();
            lblHint.AutoSize = false;
            lblHint.Location = new Point(16, 126);
            lblHint.Size = new Size(526, 40);
            lblHint.ForeColor = SystemColors.GrayText;
            lblHint.Text = "游戏根目录 = 包含 rulesmo.ini 的目录（也可直接粘贴 rulesmo.ini 的完整路径）。\r\n备份目录留空时默认使用 <游戏根目录>\\iniviewer\\工具备份；保留份数范围 1-999。";
            lblHint.TabIndex = 9;
            this.Controls.Add(lblHint);

            lblConfig = new Label();
            lblConfig.AutoSize = false;
            lblConfig.AutoEllipsis = true;
            lblConfig.Location = new Point(16, 172);
            lblConfig.Size = new Size(526, 20);
            lblConfig.ForeColor = SystemColors.GrayText;
            lblConfig.Text = "配置文件：" + (AppEnv.SettingsPath == null ? "" : AppEnv.SettingsPath);
            lblConfig.TabIndex = 10;
            this.Controls.Add(lblConfig);

            // 底部按钮
            btnAutoDetect = new Button();
            btnAutoDetect.Text = "自动探测";
            btnAutoDetect.Location = new Point(16, 246);
            btnAutoDetect.Size = new Size(120, 30);
            btnAutoDetect.TabIndex = 11;
            btnAutoDetect.Click += new EventHandler(OnAutoDetectClick);
            this.Controls.Add(btnAutoDetect);

            btnOk = new Button();
            btnOk.Text = "确定";
            btnOk.Location = new Point(322, 246);
            btnOk.Size = new Size(100, 30);
            btnOk.TabIndex = 12;
            btnOk.Click += new EventHandler(OnOkClick);
            this.Controls.Add(btnOk);

            btnCancel = new Button();
            btnCancel.Text = "取消";
            btnCancel.Location = new Point(434, 246);
            btnCancel.Size = new Size(100, 30);
            btnCancel.DialogResult = DialogResult.Cancel;
            btnCancel.TabIndex = 13;
            this.Controls.Add(btnCancel);

            this.AcceptButton = btnOk;
            this.CancelButton = btnCancel;

            this.ResumeLayout(false);
        }

        /// <summary>把当前 AppEnv 值填入控件。</summary>
        private void LoadSettingsToControls()
        {
            txtGameRoot.Text = AppEnv.GameRoot == null ? "" : AppEnv.GameRoot;
            txtBackupDir.Text = AppEnv.BackupDir == null ? "" : AppEnv.BackupDir;

            if (txtGameRoot.Text.Trim().Length == 0)
            {
                string auto = AppEnv.AutoDetectGameRoot();
                if (!string.IsNullOrEmpty(auto))
                {
                    txtGameRoot.Text = auto;
                }
            }
            if (txtBackupDir.Text.Trim().Length == 0)
            {
                string root = NormalizeGameRoot(txtGameRoot.Text);
                if (AppEnv.IsGameRoot(root))
                {
                    txtBackupDir.Text = AppEnv.DefaultBackupDir(root);
                }
            }

            int keep = AppEnv.BackupKeep;
            if (keep < (int)numKeep.Minimum)
            {
                keep = (int)numKeep.Minimum;
            }
            if (keep > (int)numKeep.Maximum)
            {
                keep = (int)numKeep.Maximum;
            }
            numKeep.Value = keep;
        }

        // ============================================================
        // 按钮事件
        // ============================================================
        private void OnBrowseGameRootClick(object sender, EventArgs e)
        {
            try
            {
                using (FolderBrowserDialog dlg = new FolderBrowserDialog())
                {
                    dlg.Description = "请选择游戏根目录（包含 rulesmo.ini 的目录）";
                    dlg.ShowNewFolderButton = false;
                    string cur = NormalizeGameRoot(txtGameRoot.Text);
                    if (cur.Length > 0 && Directory.Exists(cur))
                    {
                        dlg.SelectedPath = cur;
                    }
                    if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrEmpty(dlg.SelectedPath))
                    {
                        txtGameRoot.Text = dlg.SelectedPath;
                    }
                }
            }
            catch (Exception)
            {
                // 对话框不可用时忽略，用户仍可手工输入路径。
            }
        }

        private void OnBrowseBackupClick(object sender, EventArgs e)
        {
            try
            {
                using (FolderBrowserDialog dlg = new FolderBrowserDialog())
                {
                    dlg.Description = "请选择备份目录（不存在时会自动创建）";
                    dlg.ShowNewFolderButton = true;
                    string cur = txtBackupDir.Text == null ? "" : txtBackupDir.Text.Trim();
                    if (cur.Length > 0 && Directory.Exists(cur))
                    {
                        dlg.SelectedPath = cur;
                    }
                    if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrEmpty(dlg.SelectedPath))
                    {
                        txtBackupDir.Text = dlg.SelectedPath;
                    }
                }
            }
            catch (Exception)
            {
            }
        }

        private void OnRestoreBackupClick(object sender, EventArgs e)
        {
            string root = NormalizeGameRoot(txtGameRoot.Text);
            if (!AppEnv.IsGameRoot(root))
            {
                root = AppEnv.GameRoot;
            }
            if (!AppEnv.IsGameRoot(root))
            {
                MessageBox.Show(this, "请先指定有效的游戏根目录（包含 rulesmo.ini 的目录）。",
                    "设置", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            txtBackupDir.Text = AppEnv.DefaultBackupDir(root);
        }

        private void OnAutoDetectClick(object sender, EventArgs e)
        {
            string found = AppEnv.AutoDetectGameRoot();
            if (string.IsNullOrEmpty(found))
            {
                MessageBox.Show(this,
                    "未自动找到游戏目录。\r\n\r\n请确认程序位于游戏根目录附近，或手动「浏览…」选择包含 rulesmo.ini 的目录。",
                    "自动探测", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            txtGameRoot.Text = found;
            if (txtBackupDir.Text == null || txtBackupDir.Text.Trim().Length == 0)
            {
                txtBackupDir.Text = AppEnv.DefaultBackupDir(found);
            }
            MessageBox.Show(this, "已找到游戏根目录：\r\n" + found,
                "自动探测", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        private void OnOkClick(object sender, EventArgs e)
        {
            string root = NormalizeGameRoot(txtGameRoot.Text);
            if (!AppEnv.IsGameRoot(root))
            {
                MessageBox.Show(this,
                    "游戏根目录无效：该目录下没有 rulesmo.ini。\r\n\r\n请选择包含 rulesmo.ini 的游戏根目录，或直接粘贴 rulesmo.ini 的完整路径。",
                    "设置", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                txtGameRoot.Focus();
                txtGameRoot.SelectAll();
                return;
            }

            string backup = txtBackupDir.Text == null ? "" : txtBackupDir.Text.Trim();
            if (backup.Length > 0)
            {
                try
                {
                    Path.GetFullPath(backup);
                }
                catch (Exception)
                {
                    MessageBox.Show(this, "备份目录路径无效：" + backup,
                        "设置", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    txtBackupDir.Focus();
                    txtBackupDir.SelectAll();
                    return;
                }
            }

            int keep = (int)numKeep.Value;
            if (!AppEnv.Reconfigure(root, backup, keep))
            {
                string msg = AppEnv.LastNotice;
                if (string.IsNullOrEmpty(msg))
                {
                    msg = "设置保存失败：" + (AppEnv.SettingsPath == null ? "" : AppEnv.SettingsPath);
                }
                MessageBox.Show(this, msg, "设置", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            this.DialogResult = DialogResult.OK;
            this.Close();
        }

        // ============================================================
        // 路径规范化
        // ============================================================
        /// <summary>
        /// 把用户输入规范化成游戏根目录：接受目录，也接受 rulesmo.ini 的完整路径；
        /// 去首尾空白与成对引号。无法判定时原样返回（交给 IsGameRoot 校验）。
        /// </summary>
        private static string NormalizeGameRoot(string raw)
        {
            string s = raw == null ? "" : raw.Trim();
            if (s.Length >= 2 && s[0] == '"' && s[s.Length - 1] == '"')
            {
                s = s.Substring(1, s.Length - 2).Trim();
            }
            if (s.Length == 0)
            {
                return "";
            }
            try
            {
                string fileName = Path.GetFileName(s);
                string dirName = Path.GetDirectoryName(s);
                if (string.Equals(fileName, "rulesmo.ini", StringComparison.OrdinalIgnoreCase)
                    && !string.IsNullOrEmpty(dirName) && Directory.Exists(dirName))
                {
                    return Path.GetFullPath(dirName);
                }
                if (Directory.Exists(s))
                {
                    return Path.GetFullPath(s);
                }
            }
            catch (Exception)
            {
            }
            return s;
        }
    }
}
