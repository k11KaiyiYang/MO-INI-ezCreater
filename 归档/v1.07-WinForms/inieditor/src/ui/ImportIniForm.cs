using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
using IniTools;

namespace IniEditorUI
{
    /// <summary>
    /// 导入 INI 并回滚对话框（v1.07，SPEC_V8 §4）。
    /// 选择任意 ini → 自动/手动识别为 rulesmo/artmo → 显示大小/行数/段数/SHA256/目标/与当前是否相同
    /// → 二次确认后用 IniImportService.Import 覆盖当前目标文件（覆盖前自动备份当前文件 + 追加变更日志）。
    /// </summary>
    internal sealed class ImportIniForm : Form
    {
        private const string StateKey = "ImportIniForm";

        private TextBox txtPath;
        private Button btnBrowse;
        private RadioButton rdoAuto;
        private RadioButton rdoRules;
        private RadioButton rdoArt;
        private Label lblDetect;
        private Label lblSize;
        private Label lblLines;
        private Label lblSections;
        private Label lblSha;
        private Label lblTargetInfo;
        private Label lblCompare;
        private Label lblBackup;
        private Label lblWarn;
        private Label lblStatus;
        private Button btnImport;
        private Button btnCancel;
        private Timer tmrInspect;

        private IniImportInfo info;
        private string resultMessage = "";

        internal string ResultMessage
        {
            get { return resultMessage == null ? "" : resultMessage; }
        }

        /// <summary>模态入口：成功返回 true 并给出摘要 message；取消/失败返回 false。</summary>
        public static bool Run(IWin32Window owner, out string message)
        {
            message = "";
            using (ImportIniForm f = new ImportIniForm())
            {
                if (f.ShowDialog(owner) != DialogResult.OK)
                {
                    return false;
                }
                message = f.ResultMessage;
                return true;
            }
        }

        public ImportIniForm()
        {
            InitializeComponent();
            FormStateHelper.ApplyBounds(this, StateKey);
            this.FormClosing += new FormClosingEventHandler(OnFormClosingState);
        }

        private void OnFormClosingState(object sender, FormClosingEventArgs e)
        {
            try
            {
                FormStateHelper.SaveBounds(this, StateKey);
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
            this.Text = "导入 INI 并回滚";
            this.ClientSize = new Size(760, 500);
            this.MinimumSize = new Size(700, 550);
            this.StartPosition = FormStartPosition.CenterParent;
            this.FormBorderStyle = FormBorderStyle.Sizable;
            this.MinimizeBox = false;
            this.MaximizeBox = true;
            this.ShowInTaskbar = false;

            // ---------- 文件 ----------
            GroupBox grpFile = new GroupBox();
            grpFile.Text = "导入文件";
            grpFile.Location = new Point(12, 12);
            grpFile.Size = new Size(736, 104);
            grpFile.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            Label lblPathTitle = new Label();
            lblPathTitle.Text = "文件路径：";
            lblPathTitle.AutoSize = true;
            lblPathTitle.Location = new Point(12, 28);

            txtPath = new TextBox();
            txtPath.Location = new Point(90, 25);
            txtPath.Width = 530;
            txtPath.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            txtPath.TextChanged += new EventHandler(OnPathTextChanged);

            btnBrowse = new Button();
            btnBrowse.Text = "浏览…";
            btnBrowse.Location = new Point(632, 23);
            btnBrowse.Size = new Size(92, 27);
            btnBrowse.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnBrowse.Click += new EventHandler(OnBrowseClick);

            lblDetect = new Label();
            lblDetect.Text = "识别结果：—";
            lblDetect.AutoSize = false;
            lblDetect.Location = new Point(12, 60);
            lblDetect.Size = new Size(712, 20);
            lblDetect.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            lblDetect.ForeColor = Color.DimGray;

            grpFile.Controls.Add(lblPathTitle);
            grpFile.Controls.Add(txtPath);
            grpFile.Controls.Add(btnBrowse);
            grpFile.Controls.Add(lblDetect);

            // ---------- 目标 ----------
            GroupBox grpTarget = new GroupBox();
            grpTarget.Text = "目标文件";
            grpTarget.Location = new Point(12, 124);
            grpTarget.Size = new Size(736, 84);
            grpTarget.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            rdoAuto = new RadioButton();
            rdoAuto.Text = "自动识别（推荐）";
            rdoAuto.AutoSize = true;
            rdoAuto.Checked = true;
            rdoAuto.Location = new Point(14, 24);
            rdoAuto.CheckedChanged += new EventHandler(OnTargetModeChanged);

            rdoRules = new RadioButton();
            rdoRules.Text = "作为 rulesmo.ini";
            rdoRules.AutoSize = true;
            rdoRules.Location = new Point(190, 24);
            rdoRules.CheckedChanged += new EventHandler(OnTargetModeChanged);

            rdoArt = new RadioButton();
            rdoArt.Text = "作为 artmo.ini";
            rdoArt.AutoSize = true;
            rdoArt.Location = new Point(370, 24);
            rdoArt.CheckedChanged += new EventHandler(OnTargetModeChanged);

            lblTargetInfo = new Label();
            lblTargetInfo.Text = "目标文件：—";
            lblTargetInfo.AutoSize = false;
            lblTargetInfo.Location = new Point(14, 52);
            lblTargetInfo.Size = new Size(710, 20);
            lblTargetInfo.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            lblTargetInfo.AutoEllipsis = true;
            lblTargetInfo.ForeColor = Color.DimGray;

            grpTarget.Controls.Add(rdoAuto);
            grpTarget.Controls.Add(rdoRules);
            grpTarget.Controls.Add(rdoArt);
            grpTarget.Controls.Add(lblTargetInfo);

            // ---------- 信息 ----------
            GroupBox grpInfo = new GroupBox();
            grpInfo.Text = "文件信息";
            grpInfo.Location = new Point(12, 216);
            grpInfo.Size = new Size(736, 150);
            grpInfo.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            lblSize = MakeInfoLabel(14, 24);
            lblLines = MakeInfoLabel(14, 50);
            lblSections = MakeInfoLabel(14, 76);
            lblSha = MakeInfoLabel(14, 102);
            lblSha.AutoEllipsis = true;
            lblCompare = MakeInfoLabel(370, 24);
            lblCompare.AutoEllipsis = true;
            lblBackup = MakeInfoLabel(370, 50);
            lblBackup.AutoEllipsis = true;

            lblSize.Text = "文件大小：—";
            lblLines.Text = "行数：—";
            lblSections.Text = "段数：—";
            lblSha.Text = "SHA256（前 16 位）：—";
            lblCompare.Text = "与当前文件：—";
            lblBackup.Text = "备份目录：—";

            grpInfo.Controls.Add(lblSize);
            grpInfo.Controls.Add(lblLines);
            grpInfo.Controls.Add(lblSections);
            grpInfo.Controls.Add(lblSha);
            grpInfo.Controls.Add(lblCompare);
            grpInfo.Controls.Add(lblBackup);

            // ---------- 警告 ----------
            GroupBox grpWarn = new GroupBox();
            grpWarn.Text = "警告";
            grpWarn.Location = new Point(12, 374);
            grpWarn.Size = new Size(736, 86);
            grpWarn.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            lblWarn = new Label();
            lblWarn.Text = "· 「导入并回滚」会用所选文件覆盖当前目标 ini，你在此 ini 上的修改将被替换。\r\n"
                + "· 覆盖前会把当前文件完整备份到「工具备份」目录（文件名：时间-导入前_原文件名）。\r\n"
                + "· 导入会立即写入磁盘，请先关闭游戏（避免游戏内缓存覆盖或写坏文件）。";
            lblWarn.AutoSize = false;
            lblWarn.Location = new Point(14, 20);
            lblWarn.Size = new Size(708, 58);
            lblWarn.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            lblWarn.ForeColor = Color.Firebrick;
            grpWarn.Controls.Add(lblWarn);

            // ---------- 底部 ----------
            lblStatus = new Label();
            lblStatus.Text = "";
            lblStatus.AutoSize = false;
            lblStatus.Location = new Point(14, 466);
            lblStatus.Size = new Size(380, 20);
            lblStatus.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
            lblStatus.AutoEllipsis = true;
            lblStatus.ForeColor = Color.DimGray;

            btnImport = new Button();
            btnImport.Text = "导入并回滚";
            btnImport.Location = new Point(500, 464);
            btnImport.Size = new Size(140, 28);
            btnImport.Anchor = AnchorStyles.Bottom | AnchorStyles.Right;
            btnImport.Enabled = false;
            btnImport.Click += new EventHandler(OnImportClick);

            btnCancel = new Button();
            btnCancel.Text = "取消";
            btnCancel.Location = new Point(650, 464);
            btnCancel.Size = new Size(98, 28);
            btnCancel.Anchor = AnchorStyles.Bottom | AnchorStyles.Right;
            btnCancel.DialogResult = DialogResult.Cancel;

            tmrInspect = new Timer();
            tmrInspect.Interval = 300;
            tmrInspect.Tick += new EventHandler(OnInspectTimerTick);

            this.Controls.Add(grpFile);
            this.Controls.Add(grpTarget);
            this.Controls.Add(grpInfo);
            this.Controls.Add(grpWarn);
            this.Controls.Add(lblStatus);
            this.Controls.Add(btnImport);
            this.Controls.Add(btnCancel);
            this.CancelButton = btnCancel;

            this.Load += new EventHandler(OnFormLoad);
            this.ResumeLayout(false);
            this.PerformLayout();
        }

        private static Label MakeInfoLabel(int x, int y)
        {
            Label lbl = new Label();
            lbl.AutoSize = false;
            lbl.Location = new Point(x, y);
            lbl.Size = new Size(350, 20);
            return lbl;
        }

        // ============================================================
        // 生命周期 / 事件
        // ============================================================
        private void OnFormLoad(object sender, EventArgs e)
        {
            UpdateStatusLine();
            UpdateImportEnabled();
        }

        private void OnPathTextChanged(object sender, EventArgs e)
        {
            tmrInspect.Stop();
            tmrInspect.Start();
        }

        private void OnInspectTimerTick(object sender, EventArgs e)
        {
            tmrInspect.Stop();
            InspectNow();
        }

        private void OnBrowseClick(object sender, EventArgs e)
        {
            using (OpenFileDialog dlg = new OpenFileDialog())
            {
                dlg.Title = "选择要导入并回滚的 ini 文件";
                dlg.Filter = "INI 文件|*.ini|所有文件|*.*";
                dlg.CheckFileExists = true;
                string dir = EffectiveBackupDir();
                if (dir.Length > 0 && Directory.Exists(dir))
                {
                    dlg.InitialDirectory = dir;
                }
                else if (!string.IsNullOrEmpty(AppEnv.GameRoot) && Directory.Exists(AppEnv.GameRoot))
                {
                    dlg.InitialDirectory = AppEnv.GameRoot;
                }
                if (dlg.ShowDialog(this) != DialogResult.OK)
                {
                    return;
                }
                txtPath.Text = dlg.FileName;
                tmrInspect.Stop();
                InspectNow();
            }
        }

        private void OnTargetModeChanged(object sender, EventArgs e)
        {
            RadioButton rdo = sender as RadioButton;
            if (rdo != null && !rdo.Checked)
            {
                return;
            }
            UpdateTargetDisplay();
        }

        // ============================================================
        // 解析与显示
        // ============================================================
        private void InspectNow()
        {
            info = null;
            string path = txtPath.Text == null ? "" : txtPath.Text.Trim();
            if (path.Length == 0)
            {
                ClearInfo();
                SetStatus("请选择要导入的 ini 文件。", false);
                UpdateTargetDisplay();
                return;
            }
            if (!File.Exists(path))
            {
                ClearInfo();
                SetStatus("文件不存在：" + path, false);
                UpdateTargetDisplay();
                return;
            }
            string error = "";
            IniImportInfo result = null;
            try
            {
                result = IniImportService.Inspect(path, out error);
            }
            catch (Exception ex)
            {
                result = null;
                error = ex.Message;
            }
            if (result == null)
            {
                ClearInfo();
                SetStatus("无法解析该文件：" + (string.IsNullOrEmpty(error) ? "未知错误" : error), false);
                UpdateTargetDisplay();
                return;
            }
            info = result;
            FillInfo();
            UpdateTargetDisplay();
        }

        private void ClearInfo()
        {
            info = null;
            lblSize.Text = "文件大小：—";
            lblLines.Text = "行数：—";
            lblSections.Text = "段数：—";
            lblSha.Text = "SHA256（前 16 位）：—";
            lblDetect.Text = "识别结果：—";
        }

        private void FillInfo()
        {
            lblSize.Text = "文件大小：" + info.Size.ToString("N0") + " 字节";
            lblLines.Text = "行数：" + info.Lines.ToString("N0");
            lblSections.Text = "段数：" + info.Sections.ToString("N0");
            string sha = info.Sha256 == null ? "" : info.Sha256.Trim();
            if (sha.Length > 16)
            {
                sha = sha.Substring(0, 16);
            }
            lblSha.Text = "SHA256（前 16 位）：" + (sha.Length == 0 ? "—" : sha);
            lblDetect.Text = "识别结果：" + TargetText(info.DetectedTarget);
        }

        private static string TargetText(string target)
        {
            if (string.Equals(target, "rulesmo", StringComparison.OrdinalIgnoreCase))
            {
                return "rulesmo.ini";
            }
            if (string.Equals(target, "artmo", StringComparison.OrdinalIgnoreCase))
            {
                return "artmo.ini";
            }
            return "无法识别（请在下方手动选择目标）";
        }

        /// <summary>当前选择的目标（rulesmo / artmo / ""）。</summary>
        private string ChosenTarget()
        {
            if (rdoRules != null && rdoRules.Checked)
            {
                return "rulesmo";
            }
            if (rdoArt != null && rdoArt.Checked)
            {
                return "artmo";
            }
            if (info != null && !string.IsNullOrEmpty(info.DetectedTarget))
            {
                return info.DetectedTarget;
            }
            return "";
        }

        private string TargetPathOf(string target)
        {
            if (string.IsNullOrEmpty(target))
            {
                return "";
            }
            if (string.IsNullOrEmpty(AppEnv.GameRoot))
            {
                return "";
            }
            return Path.Combine(AppEnv.GameRoot, target + ".ini");
        }

        private void UpdateTargetDisplay()
        {
            string target = ChosenTarget();
            string targetPath = TargetPathOf(target);
            if (target.Length == 0)
            {
                lblTargetInfo.Text = "目标文件：—（无法识别，请手动选择）";
            }
            else if (targetPath.Length == 0)
            {
                lblTargetInfo.Text = "目标文件：" + target + ".ini（未设置游戏根目录）";
            }
            else
            {
                lblTargetInfo.Text = "目标文件：" + target + ".ini（" + targetPath + "）";
            }

            string source = txtPath.Text == null ? "" : txtPath.Text.Trim();
            if (info == null)
            {
                lblCompare.Text = "与当前文件：—";
            }
            else if (targetPath.Length == 0)
            {
                lblCompare.Text = "与当前文件：—（未设置游戏根目录）";
            }
            else if (!File.Exists(targetPath))
            {
                lblCompare.Text = "与当前文件：当前文件不存在（导入将新建）";
            }
            else
            {
                long curLen = 0;
                try
                {
                    curLen = new FileInfo(targetPath).Length;
                }
                catch (Exception)
                {
                    curLen = 0;
                }
                bool same = false;
                try
                {
                    same = FilesEqual(source, targetPath);
                }
                catch (Exception)
                {
                    same = false;
                }
                lblCompare.Text = same
                    ? string.Format("与当前 {0}.ini：相同（{1:N0} 字节）", target, curLen)
                    : string.Format("与当前 {0}.ini：不同（当前 {1:N0} 字节）", target, curLen);
            }
            lblBackup.Text = "备份目录：" + BackupDirText();

            if (info != null && target.Length > 0 && targetPath.Length > 0 && SamePath(source, targetPath))
            {
                SetStatus("源文件与目标文件是同一个文件，不能导入。", false);
            }
            else
            {
                UpdateStatusLine();
            }
            UpdateImportEnabled();
        }

        private void UpdateStatusLine()
        {
            if (lblStatus == null)
            {
                return;
            }
            string target = ChosenTarget();
            if (info == null)
            {
                lblStatus.ForeColor = Color.DimGray;
                lblStatus.Text = txtPath.Text != null && txtPath.Text.Trim().Length > 0
                    ? "正在读取文件信息…"
                    : "请选择要导入的 ini 文件。";
                return;
            }
            if (target.Length == 0)
            {
                lblStatus.ForeColor = Color.Firebrick;
                lblStatus.Text = "无法确定目标文件：请选择「作为 rulesmo.ini」或「作为 artmo.ini」。";
                return;
            }
            if (string.IsNullOrEmpty(AppEnv.GameRoot))
            {
                lblStatus.ForeColor = Color.Firebrick;
                lblStatus.Text = "未设置游戏根目录，无法确定目标文件（请先在设置中指定 rulesmo.ini 所在目录）。";
                return;
            }
            lblStatus.ForeColor = Color.DimGray;
            lblStatus.Text = string.Format("目标：{0}.ini；来源：{1}", target, info.Path == null ? "" : info.Path);
        }

        private void SetStatus(string text, bool ok)
        {
            if (lblStatus == null)
            {
                return;
            }
            lblStatus.ForeColor = ok ? Color.ForestGreen : Color.Firebrick;
            lblStatus.Text = text == null ? "" : text;
        }

        private void UpdateImportEnabled()
        {
            if (btnImport == null)
            {
                return;
            }
            string target = ChosenTarget();
            string targetPath = TargetPathOf(target);
            string source = txtPath.Text == null ? "" : txtPath.Text.Trim();
            bool enabled = info != null && target.Length > 0 && targetPath.Length > 0
                && source.Length > 0 && !SamePath(source, targetPath)
                && EffectiveBackupDir().Length > 0;
            btnImport.Enabled = enabled;
        }

        // ============================================================
        // 导入
        // ============================================================
        private void OnImportClick(object sender, EventArgs e)
        {
            if (info == null)
            {
                MessageBox.Show(this, "请先选择一个可解析的 ini 文件。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            string source = txtPath.Text == null ? "" : txtPath.Text.Trim();
            string target = ChosenTarget();
            string targetPath = TargetPathOf(target);
            if (target.Length == 0 || targetPath.Length == 0)
            {
                MessageBox.Show(this, "无法确定目标文件；请手动选择「作为 rulesmo.ini」或「作为 artmo.ini」。",
                    "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            if (SamePath(source, targetPath))
            {
                MessageBox.Show(this, "源文件与目标文件是同一个文件，不能导入。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            string backupDir = EffectiveBackupDir();
            if (backupDir.Length == 0)
            {
                MessageBox.Show(this, "未设置备份目录（可在「文件 → 设置…」中指定）。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            string confirmText = string.Format(
                "确认要把当前 {0}.ini 覆盖为所选版本吗？\r\n\r\n来源：{1}\r\n目标：{2}\r\n\r\n"
                + "覆盖前会先把当前文件完整备份到：\r\n{3}\r\n\r\n"
                + "此操作立即写盘，请先关闭游戏。",
                target, source, targetPath, backupDir);
            if (MessageBox.Show(this, confirmText, "确认导入并回滚",
                MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes)
            {
                return;
            }

            string message = "";
            bool ok = false;
            btnImport.Enabled = false;
            try
            {
                if (!Directory.Exists(backupDir))
                {
                    Directory.CreateDirectory(backupDir);
                }
                string changelog = Path.Combine(backupDir, "变更日志.tsv");
                ok = IniImportService.Import(source, targetPath, backupDir, changelog, out message);
            }
            catch (Exception ex)
            {
                ok = false;
                message = "导入失败：" + ex.Message;
            }
            if (!ok)
            {
                SetStatus(message, false);
                UpdateImportEnabled();
                MessageBox.Show(this, message, "导入失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }
            resultMessage = message == null ? "" : message;
            MessageBox.Show(this, resultMessage, "导入完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
            this.DialogResult = DialogResult.OK;
            this.Close();
        }

        // ============================================================
        // 工具
        // ============================================================
        private string EffectiveBackupDir()
        {
            if (!string.IsNullOrEmpty(AppEnv.BackupDir))
            {
                return AppEnv.BackupDir;
            }
            if (!string.IsNullOrEmpty(AppEnv.GameRoot))
            {
                return AppEnv.DefaultBackupDir(AppEnv.GameRoot);
            }
            return "";
        }

        private string BackupDirText()
        {
            string dir = EffectiveBackupDir();
            return dir.Length == 0 ? "（未设置）" : dir;
        }

        private static bool SamePath(string a, string b)
        {
            if (string.IsNullOrEmpty(a) || string.IsNullOrEmpty(b))
            {
                return false;
            }
            try
            {
                return string.Equals(Path.GetFullPath(a), Path.GetFullPath(b), StringComparison.OrdinalIgnoreCase);
            }
            catch (Exception)
            {
                return false;
            }
        }

        /// <summary>逐字节比较两个文件是否完全相同（大小不同直接返回 false）。</summary>
        private static bool FilesEqual(string a, string b)
        {
            if (string.IsNullOrEmpty(a) || string.IsNullOrEmpty(b))
            {
                return false;
            }
            FileInfo fa = new FileInfo(a);
            FileInfo fb = new FileInfo(b);
            if (!fa.Exists || !fb.Exists || fa.Length != fb.Length)
            {
                return false;
            }
            using (FileStream sa = new FileStream(a, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            using (FileStream sb = new FileStream(b, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                byte[] ba = new byte[65536];
                byte[] bb = new byte[65536];
                while (true)
                {
                    int na = ReadFully(sa, ba);
                    int nb = ReadFully(sb, bb);
                    if (na != nb)
                    {
                        return false;
                    }
                    if (na == 0)
                    {
                        return true;
                    }
                    for (int i = 0; i < na; i++)
                    {
                        if (ba[i] != bb[i])
                        {
                            return false;
                        }
                    }
                }
            }
        }

        private static int ReadFully(Stream stream, byte[] buffer)
        {
            int total = 0;
            while (total < buffer.Length)
            {
                int n = stream.Read(buffer, total, buffer.Length - total);
                if (n <= 0)
                {
                    break;
                }
                total += n;
            }
            return total;
        }
    }
}
