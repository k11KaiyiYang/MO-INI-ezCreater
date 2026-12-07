using System;
using System.IO;
using System.Text;
using System.Windows.Forms;

namespace IniEditorUI
{
    /// <summary>
    /// 全局环境：游戏根目录探测、设置文件读写、字段说明补丁路径。
    /// 设置文件：%APPDATA%\INI快速编辑器\config.ini（UTF-8 无 BOM，Key=Value 行）。
    /// 设置项：GameRoot / BackupDir / BackupKeep。
    /// 旧的 exe目录\INI编辑器设置.ini 会在启动时自动迁移到新位置并删除。
    /// 字段说明补丁：与 config.ini 同目录的 字段说明补丁.tsv（v1.03 新增，由用户维护）。
    /// </summary>
    public static class AppEnv
    {
        /// <summary>旧设置文件名（仅用于迁移）。</summary>
        public const string SettingsFileName = "INI编辑器设置.ini";
        /// <summary>%APPDATA% 下的配置目录名。</summary>
        public const string ConfigDirName = "INI快速编辑器";
        /// <summary>配置文件名。</summary>
        public const string ConfigFileName = "config.ini";
        /// <summary>字段说明补丁文件名（与 config.ini 同目录）。</summary>
        public const string PatchFileName = "字段说明补丁.tsv";
        /// <summary>备份保留份数默认值。</summary>
        public const int DefaultBackupKeep = 50;
        /// <summary>备份保留份数上限（设置窗口范围 1-999）。</summary>
        public const int MaxBackupKeep = 999;
        /// <summary>程序版本号（显示在标题栏与关于对话框）。</summary>
        public const string AppVersion = "1.07";

        /// <summary>程序所在目录（exe 目录）。</summary>
        public static string ExeDir = "";
        /// <summary>游戏根目录（须包含 rulesmo.ini）。</summary>
        public static string GameRoot = "";
        /// <summary>备份目录。</summary>
        public static string BackupDir = "";
        /// <summary>备份保留份数。</summary>
        public static int BackupKeep = DefaultBackupKeep;
        /// <summary>当前生效的设置文件完整路径。</summary>
        public static string SettingsPath = "";
        /// <summary>字段说明补丁文件完整路径（v1.03）。</summary>
        public static string PatchPath = "";
        /// <summary>旧设置文件的完整路径（仅迁移用）。</summary>
        public static string LegacySettingsPath = "";
        /// <summary>启动过程提示（迁移失败、写盘失败等），空字符串表示无提示。</summary>
        public static string LastNotice = "";

        /// <summary>
        /// 初始化环境：确定配置路径 → 读取配置 → 迁移旧设置 → 按顺序探测游戏根目录 → 写回配置。
        /// interactive=false 时不弹任何模态对话框（用于 --smoke 自动冒烟）。
        /// 返回 true 表示 GameRoot 有效（目录存在且含 rulesmo.ini）。
        /// </summary>
        public static bool Initialize(string[] args, bool interactive)
        {
            ExeDir = GetExeDir();
            LegacySettingsPath = Path.Combine(ExeDir, SettingsFileName);
            SettingsPath = ResolveSettingsPath(args);
            PatchPath = ResolvePatchPath(SettingsPath);
            GameRoot = "";
            BackupDir = "";
            BackupKeep = DefaultBackupKeep;
            LastNotice = "";

            bool hasGameRoot;
            bool hasBackupDir;
            bool hasBackupKeep;
            LoadSettings(out hasGameRoot, out hasBackupDir, out hasBackupKeep);
            MigrateLegacySettings(LegacySettingsPath, hasGameRoot, hasBackupDir, hasBackupKeep);

            string root = ResolveGameRoot(args, interactive);
            if (!string.IsNullOrEmpty(root))
            {
                GameRoot = root;
            }
            else if (!interactive)
            {
                // 非交互模式（--smoke / --selftest）：探测失败时退回当前工作目录，保证程序仍能启动。
                try
                {
                    GameRoot = Directory.GetCurrentDirectory();
                }
                catch (Exception)
                {
                    GameRoot = "";
                }
            }

            if (string.IsNullOrEmpty(BackupDir) && !string.IsNullOrEmpty(GameRoot))
            {
                BackupDir = DefaultBackupDir(GameRoot);
            }
            BackupKeep = ClampBackupKeep(BackupKeep);
            SaveSettings();
            return IsGameRoot(GameRoot);
        }

        /// <summary>程序所在目录。</summary>
        public static string GetExeDir()
        {
            try
            {
                string p = Application.ExecutablePath;
                if (!string.IsNullOrEmpty(p))
                {
                    string d = Path.GetDirectoryName(p);
                    if (!string.IsNullOrEmpty(d))
                    {
                        return d;
                    }
                }
            }
            catch (Exception)
            {
            }
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            if (baseDir == null)
            {
                return ".";
            }
            return baseDir.TrimEnd('\\');
        }

        /// <summary>判断目录是否为游戏根目录（存在 rulesmo.ini）。</summary>
        public static bool IsGameRoot(string root)
        {
            if (string.IsNullOrEmpty(root))
            {
                return false;
            }
            try
            {
                return Directory.Exists(root) && File.Exists(Path.Combine(root, "rulesmo.ini"));
            }
            catch (Exception)
            {
                return false;
            }
        }

        /// <summary>游戏根目录下的默认备份目录。</summary>
        public static string DefaultBackupDir(string gameRoot)
        {
            if (string.IsNullOrEmpty(gameRoot))
            {
                return "";
            }
            try
            {
                return Path.Combine(Path.Combine(gameRoot, "iniviewer"), "工具备份");
            }
            catch (Exception)
            {
                return "";
            }
        }

        /// <summary>自动探测：exe 目录本身，以及从 exe 目录向上最多 6 层；找不到返回空字符串。</summary>
        public static string AutoDetectGameRoot()
        {
            return DetectNearExe();
        }

        /// <summary>
        /// 应用新设置并写盘（供设置窗口调用）：校验游戏根目录、空备份目录取默认值、保留份数夹取到 1-999。
        /// 成功返回 true 并更新 GameRoot / BackupDir / BackupKeep 静态字段。
        /// </summary>
        public static bool Reconfigure(string gameRoot, string backupDir, int backupKeep)
        {
            string root = SafeFullPath(gameRoot);
            if (!IsGameRoot(root))
            {
                return false;
            }
            string bd = backupDir == null ? "" : backupDir.Trim();
            if (bd.Length > 0)
            {
                try
                {
                    // 手工输入的相对路径按游戏根目录解析，避免随工作目录漂移。
                    if (!Path.IsPathRooted(bd))
                    {
                        bd = Path.Combine(root, bd);
                    }
                }
                catch (Exception)
                {
                }
                bd = SafeFullPath(bd);
            }
            else
            {
                bd = DefaultBackupDir(root);
            }
            if (bd.Length == 0)
            {
                return false;
            }
            GameRoot = root;
            BackupDir = bd;
            BackupKeep = ClampBackupKeep(backupKeep);
            LastNotice = "";
            return SaveSettings();
        }

        /// <summary>原版 ini 备份目录（&lt;GameRoot&gt;\iniviewer\原版ini文件备份）。</summary>
        public static string OriginalBackupDir
        {
            get
            {
                if (string.IsNullOrEmpty(GameRoot))
                {
                    return "";
                }
                try
                {
                    return Path.Combine(Path.Combine(GameRoot, "iniviewer"), "原版ini文件备份");
                }
                catch (Exception)
                {
                    return "";
                }
            }
        }

        /// <summary>检查是否可以回滚为原版 ini。返回 true 表示备份目录中有可用的原版文件。</summary>
        public static bool CanRestoreOriginal(out int fileCount, out string detail)
        {
            fileCount = 0;
            detail = "";
            string dir = OriginalBackupDir;
            if (string.IsNullOrEmpty(dir) || !Directory.Exists(dir))
            {
                detail = "未找到原版备份目录：" + (dir.Length == 0 ? "（游戏根目录无效）" : dir);
                return false;
            }
            int diff = 0;
            StringBuilder names = new StringBuilder();
            string[] files = new string[] { "rulesmo.ini", "artmo.ini" };
            for (int i = 0; i < files.Length; i++)
            {
                string bak = Path.Combine(dir, files[i]);
                if (!File.Exists(bak))
                {
                    continue;
                }
                fileCount++;
                if (names.Length > 0)
                {
                    names.Append("、");
                }
                names.Append(files[i]);
                string cur = Path.Combine(GameRoot, files[i]);
                if (!File.Exists(cur) || !SameFileContent(cur, bak))
                {
                    diff++;
                }
            }
            if (fileCount == 0)
            {
                detail = "备份目录中没有 rulesmo.ini / artmo.ini：" + dir;
                return false;
            }
            detail = string.Format("备份目录：{0}\r\n可用原版文件：{1}\r\n其中与当前不同的：{2} 个",
                dir, names.ToString(), diff);
            return true;
        }

        /// <summary>
        /// 回滚为原版 ini：先把当前文件完整备份到 BackupDir（文件名加 -回滚前_ 前缀），再用备份覆盖；
        /// 追加变更日志；返回是否至少恢复了一个文件，message 为结果说明。
        /// </summary>
        public static bool RestoreOriginalInis(out string message)
        {
            StringBuilder sb = new StringBuilder();
            string dir = OriginalBackupDir;
            if (!IsGameRoot(GameRoot))
            {
                message = "游戏根目录无效，无法回滚：" + GameRoot;
                return false;
            }
            if (string.IsNullOrEmpty(dir) || !Directory.Exists(dir))
            {
                message = "未找到原版备份目录：" + (dir.Length == 0 ? "（空）" : dir);
                return false;
            }
            try
            {
                if (!Directory.Exists(BackupDir))
                {
                    Directory.CreateDirectory(BackupDir);
                }
            }
            catch (Exception ex)
            {
                message = "无法创建备份目录：" + BackupDir + "\r\n" + ex.Message;
                return false;
            }
            string stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss-fff");
            int restored = 0;
            int skipped = 0;
            string[] files = new string[] { "rulesmo.ini", "artmo.ini" };
            for (int i = 0; i < files.Length; i++)
            {
                string name = files[i];
                string bak = Path.Combine(dir, name);
                string cur = Path.Combine(GameRoot, name);
                if (!File.Exists(bak))
                {
                    sb.AppendLine("· " + name + "：备份目录中没有该文件，跳过");
                    skipped++;
                    continue;
                }
                if (File.Exists(cur) && SameFileContent(cur, bak))
                {
                    sb.AppendLine("· " + name + "：已与原版一致，无需恢复");
                    skipped++;
                    continue;
                }
                try
                {
                    if (File.Exists(cur))
                    {
                        string safety = Path.Combine(BackupDir, stamp + "-回滚前_" + name);
                        File.Copy(cur, safety, true);
                        sb.AppendLine("· " + name + "：当前文件已备份到 " + safety);
                    }
                    File.Copy(bak, cur, true);
                    AppendRollbackLog(name);
                    restored++;
                    sb.AppendLine("· " + name + "：已恢复为原版");
                }
                catch (Exception ex)
                {
                    sb.AppendLine("· " + name + "：回滚失败 —— " + ex.Message);
                }
            }
            sb.AppendLine();
            sb.AppendLine("恢复 " + restored + " 个文件、跳过 " + skipped + " 个。");
            if (restored > 0)
            {
                sb.AppendLine("提示：知识库（段/行号/新字段）可能需重新生成：");
                sb.AppendLine("      python iniviewer\\inieditor\\tools\\extract_kb.py");
                sb.AppendLine("      然后重新打开本程序。");
            }
            message = sb.ToString();
            return restored > 0;
        }

        private static void AppendRollbackLog(string fileName)
        {
            try
            {
                if (string.IsNullOrEmpty(BackupDir))
                {
                    return;
                }
                string log = Path.Combine(BackupDir, "变更日志.tsv");
                bool needHeader = !File.Exists(log);
                StringBuilder sb = new StringBuilder();
                if (needHeader)
                {
                    sb.AppendLine("时间\t文件\t段\t字段\t旧值\t新值\t行号");
                }
                sb.Append(DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss")).Append('\t');
                sb.Append(fileName).Append('\t');
                sb.Append("(整文件)").Append('\t');
                sb.Append("回滚为原版").Append('\t');
                sb.Append("当前版本").Append('\t');
                sb.Append("原版备份").Append('\t');
                sb.AppendLine("-");
                File.AppendAllText(log, sb.ToString(), new UTF8Encoding(false));
            }
            catch (Exception)
            {
            }
        }

        private static bool SameFileContent(string a, string b)
        {
            try
            {
                FileInfo fa = new FileInfo(a);
                FileInfo fb = new FileInfo(b);
                if (!fa.Exists || !fb.Exists)
                {
                    return false;
                }
                if (fa.Length != fb.Length)
                {
                    return false;
                }
                byte[] ba = File.ReadAllBytes(a);
                byte[] bb = File.ReadAllBytes(b);
                if (ba.Length != bb.Length)
                {
                    return false;
                }
                for (int i = 0; i < ba.Length; i++)
                {
                    if (ba[i] != bb[i])
                    {
                        return false;
                    }
                }
                return true;
            }
            catch (Exception)
            {
                return false;
            }
        }

        /// <summary>写设置文件（UTF-8 无 BOM，Key=Value 行）；失败返回 false 并在 LastNotice 记录原因。</summary>
        public static bool SaveSettings()
        {
            try
            {
                string dir = "";
                try
                {
                    dir = Path.GetDirectoryName(SettingsPath);
                }
                catch (Exception)
                {
                    dir = "";
                }
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir))
                {
                    Directory.CreateDirectory(dir);
                }
                StringBuilder sb = new StringBuilder();
                sb.AppendLine("GameRoot=" + (GameRoot == null ? "" : GameRoot));
                sb.AppendLine("BackupDir=" + (BackupDir == null ? "" : BackupDir));
                sb.AppendLine("BackupKeep=" + BackupKeep.ToString());
                File.WriteAllText(SettingsPath, sb.ToString(), new UTF8Encoding(false));
                return true;
            }
            catch (Exception ex)
            {
                LastNotice = "设置文件写入失败：" + SettingsPath + "；原因：" + ex.Message;
                return false;
            }
        }

        // ============================================================
        // 配置路径 / 根目录探测
        // ============================================================

        private static string ResolveSettingsPath(string[] args)
        {
            string arg = GetArgValue(args, "--config");
            if (!string.IsNullOrEmpty(arg))
            {
                return SafeFullPath(arg);
            }
            string appData = "";
            try
            {
                appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            }
            catch (Exception)
            {
                appData = "";
            }
            if (string.IsNullOrEmpty(appData))
            {
                // 极端情况下（取不到 AppData）退回 exe 目录，保证程序可用。
                return Path.Combine(GetExeDir(), ConfigFileName);
            }
            return Path.Combine(Path.Combine(appData, ConfigDirName), ConfigFileName);
        }

        /// <summary>补丁文件与 config.ini 同目录；--config 自定义时跟随自定义目录（便于测试）。</summary>
        private static string ResolvePatchPath(string settingsPath)
        {
            string dir = "";
            try
            {
                dir = Path.GetDirectoryName(settingsPath);
            }
            catch (Exception)
            {
                dir = "";
            }
            if (string.IsNullOrEmpty(dir))
            {
                dir = GetExeDir();
            }
            return Path.Combine(dir, PatchFileName);
        }

        private static string ResolveGameRoot(string[] args, bool interactive)
        {
            // 1) --root <path>
            string rootArg = GetArgValue(args, "--root");
            if (!string.IsNullOrEmpty(rootArg))
            {
                string p = SafeFullPath(rootArg);
                if (IsGameRoot(p))
                {
                    return p;
                }
                if (interactive)
                {
                    AppendNotice("--root 指定的目录无效（其中没有 rulesmo.ini）：" + rootArg);
                }
            }

            // 2) config 中的 GameRoot（须含 rulesmo.ini）
            if (IsGameRoot(GameRoot))
            {
                return GameRoot;
            }

            // 3) exe 目录本身；4) 从 exe 目录向上最多 6 层
            string near = DetectNearExe();
            if (!string.IsNullOrEmpty(near))
            {
                return near;
            }

            // 5) 交互模式：弹出设置窗口让用户选择；取消或仍无效则返回空
            if (interactive)
            {
                if (SettingsForm.EditSettings(null) && IsGameRoot(GameRoot))
                {
                    return GameRoot;
                }
            }
            return "";
        }

        private static string DetectNearExe()
        {
            if (IsGameRoot(ExeDir))
            {
                return ExeDir;
            }
            try
            {
                DirectoryInfo cur = new DirectoryInfo(ExeDir);
                for (int i = 0; i < 6; i++)
                {
                    DirectoryInfo parent = cur.Parent;
                    if (parent == null)
                    {
                        break;
                    }
                    cur = parent;
                    if (File.Exists(Path.Combine(cur.FullName, "rulesmo.ini")))
                    {
                        return cur.FullName;
                    }
                }
            }
            catch (Exception)
            {
            }
            return "";
        }

        private static string SafeFullPath(string path)
        {
            if (string.IsNullOrEmpty(path))
            {
                return "";
            }
            string p = StripQuotes(path);
            if (p.Length == 0)
            {
                return "";
            }
            try
            {
                return Path.GetFullPath(p);
            }
            catch (Exception)
            {
                return p;
            }
        }

        private static string StripQuotes(string s)
        {
            if (s == null)
            {
                return "";
            }
            string v = s.Trim();
            if (v.Length >= 2 && v[0] == '"' && v[v.Length - 1] == '"')
            {
                v = v.Substring(1, v.Length - 2).Trim();
            }
            return v;
        }

        private static int ClampBackupKeep(int value)
        {
            if (value < 1)
            {
                return DefaultBackupKeep;
            }
            if (value > MaxBackupKeep)
            {
                return MaxBackupKeep;
            }
            return value;
        }

        // ============================================================
        // 设置读写与旧设置迁移
        // ============================================================

        private static void LoadSettings(out bool hasGameRoot, out bool hasBackupDir, out bool hasBackupKeep)
        {
            hasGameRoot = false;
            hasBackupDir = false;
            hasBackupKeep = false;
            try
            {
                if (string.IsNullOrEmpty(SettingsPath) || !File.Exists(SettingsPath))
                {
                    return;
                }
                string[] lines = File.ReadAllLines(SettingsPath, Encoding.UTF8);
                string root;
                string backup;
                int keep;
                bool hRoot;
                bool hBackup;
                bool hKeep;
                ReadSettingLines(lines, out root, out hRoot, out backup, out hBackup, out keep, out hKeep);
                hasGameRoot = hRoot;
                hasBackupDir = hBackup;
                hasBackupKeep = hKeep;
                if (hRoot)
                {
                    GameRoot = root;
                }
                if (hBackup)
                {
                    BackupDir = backup;
                }
                if (hKeep)
                {
                    BackupKeep = keep;
                }
            }
            catch (Exception)
            {
            }
        }

        /// <summary>迁移旧的 exe目录\INI编辑器设置.ini：新配置缺的键采用旧值 → 写新配置 → 删除旧文件。</summary>
        private static void MigrateLegacySettings(string legacyPath, bool hasGameRoot, bool hasBackupDir, bool hasBackupKeep)
        {
            if (string.IsNullOrEmpty(legacyPath) || !File.Exists(legacyPath))
            {
                return;
            }
            string[] lines;
            try
            {
                lines = File.ReadAllLines(legacyPath, Encoding.UTF8);
            }
            catch (Exception ex)
            {
                AppendNotice("旧设置文件读取失败，未迁移：" + legacyPath + "；原因：" + ex.Message);
                return;
            }
            string root;
            string backup;
            int keep;
            bool hRoot;
            bool hBackup;
            bool hKeep;
            ReadSettingLines(lines, out root, out hRoot, out backup, out hBackup, out keep, out hKeep);
            if (!hasGameRoot && hRoot)
            {
                GameRoot = root;
            }
            if (!hasBackupDir && hBackup)
            {
                BackupDir = backup;
            }
            if (!hasBackupKeep && hKeep)
            {
                BackupKeep = keep;
            }
            if (!SaveSettings())
            {
                AppendNotice("旧设置已读取，但新配置写入失败，暂未删除旧文件：" + legacyPath);
                return;
            }
            try
            {
                File.Delete(legacyPath);
            }
            catch (Exception ex)
            {
                AppendNotice("旧设置已迁移，但旧文件删除失败（可手动删除）：" + legacyPath + "；原因：" + ex.Message);
            }
        }

        private static void ReadSettingLines(string[] lines, out string gameRoot, out bool hasGameRoot,
            out string backupDir, out bool hasBackupDir, out int backupKeep, out bool hasBackupKeep)
        {
            gameRoot = "";
            hasGameRoot = false;
            backupDir = "";
            hasBackupDir = false;
            backupKeep = 0;
            hasBackupKeep = false;
            if (lines == null)
            {
                return;
            }
            for (int i = 0; i < lines.Length; i++)
            {
                string line = lines[i];
                if (line == null)
                {
                    continue;
                }
                line = line.Trim();
                if (line.Length == 0 || line.StartsWith(";") || line.StartsWith("#"))
                {
                    continue;
                }
                int eq = line.IndexOf('=');
                if (eq <= 0)
                {
                    continue;
                }
                string key = line.Substring(0, eq).Trim();
                string val = StripQuotes(line.Substring(eq + 1).Trim());
                if (string.Equals(key, "GameRoot", StringComparison.OrdinalIgnoreCase))
                {
                    if (val.Length > 0)
                    {
                        gameRoot = val;
                        hasGameRoot = true;
                    }
                }
                else if (string.Equals(key, "BackupDir", StringComparison.OrdinalIgnoreCase))
                {
                    if (val.Length > 0)
                    {
                        backupDir = val;
                        hasBackupDir = true;
                    }
                }
                else if (string.Equals(key, "BackupKeep", StringComparison.OrdinalIgnoreCase))
                {
                    int n;
                    if (int.TryParse(val, out n) && n > 0)
                    {
                        backupKeep = n;
                        hasBackupKeep = true;
                    }
                }
            }
        }

        private static void AppendNotice(string msg)
        {
            if (string.IsNullOrEmpty(msg))
            {
                return;
            }
            if (string.IsNullOrEmpty(LastNotice))
            {
                LastNotice = msg;
            }
            else
            {
                LastNotice = LastNotice + "\r\n" + msg;
            }
        }

        // ============================================================
        // 命令行参数
        // ============================================================

        /// <summary>参数中是否含某开关（--smoke / --selftest 等）。</summary>
        public static bool HasFlag(string[] args, string flag)
        {
            if (args == null)
            {
                return false;
            }
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] != null && string.Equals(args[i], flag, StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return false;
        }

        /// <summary>取 --name value 形式的参数值，没有则返回空字符串。</summary>
        public static string GetArgValue(string[] args, string name)
        {
            if (args == null)
            {
                return "";
            }
            for (int i = 0; i < args.Length - 1; i++)
            {
                if (args[i] != null && string.Equals(args[i], name, StringComparison.OrdinalIgnoreCase))
                {
                    if (args[i + 1] != null)
                    {
                        return args[i + 1];
                    }
                }
            }
            return "";
        }
    }

    /// <summary>程序入口：普通启动 / --selftest / --smoke / --root &lt;dir&gt; / --config &lt;file&gt;。</summary>
    public static class Program
    {
        private static Timer smokeTimer = null;

        [STAThread]
        public static int Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.ThreadException += new System.Threading.ThreadExceptionEventHandler(OnThreadException);
            AppDomain.CurrentDomain.UnhandledException += new UnhandledExceptionEventHandler(OnUnhandledException);

            bool selftest = AppEnv.HasFlag(args, "--selftest");
            bool smoke = AppEnv.HasFlag(args, "--smoke");

            if (selftest)
            {
                try
                {
                    return IniTools.SelfTest.Run();
                }
                catch (Exception ex)
                {
                    ShowError("自检运行失败", ex);
                    return 1;
                }
            }

            bool envOk = false;
            try
            {
                envOk = AppEnv.Initialize(args, !smoke);
            }
            catch (Exception ex)
            {
                ShowError("初始化失败", ex);
                if (!smoke)
                {
                    return 1;
                }
            }

            if (smoke)
            {
                try
                {
                    RunSmokeTest();
                    return 0;
                }
                catch (Exception ex)
                {
                    ShowError("冒烟测试失败", ex);
                    return 1;
                }
            }

            if (!envOk)
            {
                // 交互模式下探测失败且用户没有指定有效目录：提示后以退出码 2 结束。
                try
                {
                    MessageBox.Show(
                        "未找到游戏目录（rulesmo.ini 所在目录）。\r\n\r\n请把程序放到游戏目录附近，或用「设置」选择 rulesmo.ini 所在目录。",
                        "无法启动", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                catch (Exception)
                {
                }
                return 2;
            }

            if (!string.IsNullOrEmpty(AppEnv.LastNotice))
            {
                // 旧设置迁移/写盘过程中的提示（例如旧文件删除失败），启动时告知用户。
                try
                {
                    MessageBox.Show(AppEnv.LastNotice, "设置提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
                catch (Exception)
                {
                }
            }

            try
            {
                MainForm mainForm = new MainForm();
                mainForm.Text = "心灵终结 INI 快速编辑器 v" + AppEnv.AppVersion;
                Application.Run(mainForm);
                return 0;
            }
            catch (Exception ex)
            {
                ShowError("程序运行失败", ex);
                return 1;
            }
        }

        /// <summary>冒烟测试：创建主窗口、显示 800ms、关闭，返回 0。</summary>
        private static void RunSmokeTest()
        {
            MainForm form = new MainForm();
            form.Text = "心灵终结 INI 快速编辑器 v" + AppEnv.AppVersion;
            smokeTimer = new Timer();
            smokeTimer.Interval = 800;
            smokeTimer.Tag = form;
            smokeTimer.Tick += new EventHandler(OnSmokeTimerTick);
            form.Show();
            smokeTimer.Start();
            Application.Run(form);
            smokeTimer.Dispose();
            smokeTimer = null;
        }

        private static void OnSmokeTimerTick(object sender, EventArgs e)
        {
            Timer timer = smokeTimer;
            if (timer != null)
            {
                timer.Stop();
                Form form = timer.Tag as Form;
                if (form == null)
                {
                    form = FindOpenForm();
                }
                if (form != null)
                {
                    form.Close();
                }
            }
        }

        private static Form FindOpenForm()
        {
            for (int i = Application.OpenForms.Count - 1; i >= 0; i--)
            {
                Form f = Application.OpenForms[i];
                if (f != null)
                {
                    return f;
                }
            }
            return null;
        }

        private static void OnThreadException(object sender, System.Threading.ThreadExceptionEventArgs e)
        {
            ShowError("未处理的界面异常", e.Exception);
        }

        private static void OnUnhandledException(object sender, UnhandledExceptionEventArgs e)
        {
            Exception ex = e.ExceptionObject as Exception;
            ShowError("未处理的异常", ex);
        }

        private static void ShowError(string title, Exception ex)
        {
            try
            {
                string msg;
                if (ex == null)
                {
                    msg = "发生未知错误。";
                }
                else
                {
                    msg = ex.Message + "\r\n\r\n" + ex.StackTrace;
                }
                MessageBox.Show(msg, title, MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            catch (Exception)
            {
            }
        }
    }
}
