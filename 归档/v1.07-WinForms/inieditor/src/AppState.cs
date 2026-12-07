// AppState.cs —— 星标 / 界面状态 / INI 导入服务（v1.07，SPEC_V8 §1）
// 本文件不引用 WinForms，可被 selftest 直接测试（严格 C# 5）。
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;

namespace IniTools
{
    // =====================================================================
    // 1) 星标存储
    // =====================================================================

    /// <summary>
    /// 星标（收藏）列表：存 %APPDATA%\INI快速编辑器\星标.tsv，每行 "file\tname"。
    /// file 接受 "rulesmo"/"rulesmo.ini"，比较时不区分大小写。
    /// </summary>
    public static class StarStore
    {
        /// <summary>数据文件路径；默认 %APPDATA%\INI快速编辑器\星标.tsv，测试时可改。</summary>
        public static string FilePath = DefaultPath();

        private static readonly Encoding Utf8NoBom = new UTF8Encoding(false);
        private class StarEntry
        {
            public string File;
            public string Name;
        }
        private static List<StarEntry> _entries = new List<StarEntry>();
        private static Dictionary<string, bool> _keys = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);

        /// <summary>星标条目数。</summary>
        public static int Count
        {
            get { return _entries.Count; }
        }

        private static string DefaultPath()
        {
            string dir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "INI快速编辑器");
            return Path.Combine(dir, "星标.tsv");
        }

        private static string ResolvePath()
        {
            if (string.IsNullOrEmpty(FilePath)) FilePath = DefaultPath();
            return FilePath;
        }

        /// <summary>把文件参数规范成 rulesmo / artmo（去掉目录与 .ini 后缀、小写）。</summary>
        private static string NormFile(string file)
        {
            if (file == null) return "";
            string s = file.Trim();
            int slash = s.LastIndexOfAny(new char[] { '\\', '/' });
            if (slash >= 0) s = s.Substring(slash + 1);
            if (s.EndsWith(".ini", StringComparison.OrdinalIgnoreCase)) s = s.Substring(0, s.Length - 4);
            return s.Trim().ToLowerInvariant();
        }

        private static string NormName(string section)
        {
            return section == null ? "" : section.Trim().ToLowerInvariant();
        }

        private static string MakeKey(string file, string section)
        {
            return NormFile(file) + "\u0001" + NormName(section);
        }

        /// <summary>加载星标文件：文件不存在视为空；跳过坏行、按出现顺序去重。</summary>
        public static void Load()
        {
            _entries = new List<StarEntry>();
            _keys = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
            string path = ResolvePath();
            if (string.IsNullOrEmpty(path) || !File.Exists(path)) return;
            string text;
            try { text = File.ReadAllText(path, new UTF8Encoding(false)); }
            catch (IOException) { return; }
            catch (UnauthorizedAccessException) { return; }
            if (text.Length > 0 && text[0] == '\uFEFF') text = text.Substring(1);
            string[] lines = text.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
            for (int i = 0; i < lines.Length; i++)
            {
                string line = lines[i];
                if (line == null || line.Trim().Length == 0) continue;
                string[] cells = line.Split('\t');
                if (cells.Length < 2) continue;                       // 坏行：跳过
                string file = cells[0] == null ? "" : cells[0].Trim();
                string name = cells[1] == null ? "" : cells[1].Trim();
                if (file.Length == 0 || name.Length == 0) continue;    // 坏行：跳过
                string key = MakeKey(file, name);
                if (_keys.ContainsKey(key)) continue;                 // 重复：保留首个
                StarEntry e = new StarEntry();
                e.File = file;
                e.Name = name;
                _entries.Add(e);
                _keys[key] = true;
            }
        }

        /// <summary>是否已星标（file: rulesmo/artmo；段名不区分大小写）。</summary>
        public static bool IsStarred(string file, string section)
        {
            if (string.IsNullOrEmpty(section)) return false;
            return _keys.ContainsKey(MakeKey(file, section));
        }

        /// <summary>切换星标并立即写盘；返回切换后是否处于星标状态。</summary>
        public static bool Toggle(string file, string section)
        {
            if (string.IsNullOrEmpty(section)) return false;
            string f = file == null ? "" : file.Trim();
            string n = section.Trim();
            if (f.Length == 0) f = "rulesmo";
            string key = MakeKey(f, n);
            bool starred;
            if (_keys.ContainsKey(key))
            {
                for (int i = 0; i < _entries.Count; i++)
                {
                    if (string.Equals(MakeKey(_entries[i].File, _entries[i].Name), key, StringComparison.OrdinalIgnoreCase))
                    {
                        _entries.RemoveAt(i);
                        break;
                    }
                }
                _keys.Remove(key);
                starred = false;
            }
            else
            {
                StarEntry e = new StarEntry();
                e.File = f;
                e.Name = n;
                _entries.Add(e);
                _keys[key] = true;
                starred = true;
            }
            Save();
            return starred;
        }

        /// <summary>写盘：UTF-8 无 BOM，每行 "file\tname"，按添加顺序。</summary>
        public static void Save()
        {
            string path = ResolvePath();
            string dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < _entries.Count; i++)
            {
                sb.Append(Clean(_entries[i].File));
                sb.Append('\t');
                sb.Append(Clean(_entries[i].Name));
                sb.Append('\n');
            }
            File.WriteAllText(path, sb.ToString(), Utf8NoBom);
        }

        private static string Clean(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            return s.Replace('\t', ' ').Replace('\r', ' ').Replace('\n', ' ');
        }
    }

    // =====================================================================
    // 2) 界面状态（键值对持久化）
    // =====================================================================

    /// <summary>
    /// 界面状态：存 %APPDATA%\INI快速编辑器\ui_state.ini，每行 "key=value"（UTF-8 无 BOM）。
    /// 键不区分大小写；值内换行在保存时替换为空格。
    /// </summary>
    public static class UiStateStore
    {
        /// <summary>数据文件路径；默认 %APPDATA%\INI快速编辑器\ui_state.ini，测试时可改。</summary>
        public static string FilePath = DefaultPath();

        private static readonly Encoding Utf8NoBom = new UTF8Encoding(false);
        private static List<KeyValuePair<string, string>> _items = new List<KeyValuePair<string, string>>();
        private static Dictionary<string, int> _index = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);

        private static string DefaultPath()
        {
            string dir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "INI快速编辑器");
            return Path.Combine(dir, "ui_state.ini");
        }

        private static string ResolvePath()
        {
            if (string.IsNullOrEmpty(FilePath)) FilePath = DefaultPath();
            return FilePath;
        }

        /// <summary>加载：文件不存在视为空；跳过无 '=' 的坏行；同名键后值覆盖前值。</summary>
        public static void Load()
        {
            _items = new List<KeyValuePair<string, string>>();
            _index = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
            string path = ResolvePath();
            if (string.IsNullOrEmpty(path) || !File.Exists(path)) return;
            string text;
            try { text = File.ReadAllText(path, new UTF8Encoding(false)); }
            catch (IOException) { return; }
            catch (UnauthorizedAccessException) { return; }
            if (text.Length > 0 && text[0] == '\uFEFF') text = text.Substring(1);
            string[] lines = text.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
            for (int i = 0; i < lines.Length; i++)
            {
                string line = lines[i];
                if (line == null || line.Trim().Length == 0) continue;
                int eq = line.IndexOf('=');
                if (eq <= 0) continue;                                 // 坏行：跳过
                string key = line.Substring(0, eq).Trim();
                string value = line.Substring(eq + 1).Trim();
                if (key.Length == 0) continue;
                SetRaw(key, value);
            }
        }

        private static void SetRaw(string key, string value)
        {
            int at;
            if (_index.TryGetValue(key, out at))
            {
                _items[at] = new KeyValuePair<string, string>(_items[at].Key, value);
            }
            else
            {
                _index[key] = _items.Count;
                _items.Add(new KeyValuePair<string, string>(key, value));
            }
        }

        /// <summary>读字符串；无此键返回 def。</summary>
        public static string Get(string key, string def)
        {
            if (string.IsNullOrEmpty(key)) return def;
            int at;
            if (_index.TryGetValue(key, out at)) return _items[at].Value;
            return def;
        }

        /// <summary>读整数（InvariantCulture）；缺失或非法返回 def。</summary>
        public static int GetInt(string key, int def)
        {
            string s = Get(key, "");
            if (s == null) return def;
            s = s.Trim();
            if (s.Length == 0) return def;
            int v;
            if (int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out v)) return v;
            return def;
        }

        /// <summary>写键值（值内 \r\n 替换为空格）；不自动保存。</summary>
        public static void Set(string key, string value)
        {
            if (string.IsNullOrEmpty(key)) return;
            string k = key.Trim();
            if (k.Length == 0) return;
            string v = value == null ? "" : value.Replace('\r', ' ').Replace('\n', ' ');
            SetRaw(k, v);
        }

        /// <summary>写盘：UTF-8 无 BOM，"key=value" 行（值内 \r\n 替换为空格）。</summary>
        public static void Save()
        {
            string path = ResolvePath();
            string dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < _items.Count; i++)
            {
                string k = _items[i].Key == null ? "" : _items[i].Key.Replace('\r', ' ').Replace('\n', ' ');
                string v = _items[i].Value == null ? "" : _items[i].Value.Replace('\r', ' ').Replace('\n', ' ');
                sb.Append(k);
                sb.Append('=');
                sb.Append(v);
                sb.Append('\n');
            }
            File.WriteAllText(path, sb.ToString(), Utf8NoBom);
        }
    }

    // =====================================================================
    // 3) INI 导入 / 回滚
    // =====================================================================

    /// <summary>被导入 INI 的摘要信息。</summary>
    public class IniImportInfo
    {
        public string Path;             // 绝对路径
        public long Size;               // 字节数
        public int Lines;               // 行数（不含换行的逻辑行数，与 IniDocument.Lines.Count 一致）
        public int Sections;            // 段数
        public string Sha256;           // SHA256 小写十六进制
        public string DetectedTarget;   // rulesmo / artmo / ""
    }

    /// <summary>INI 导入服务：校验来源、识别目标、备份现有文件、覆盖复制、追加变更日志。</summary>
    public static class IniImportService
    {
        private static readonly Encoding Utf8NoBom = new UTF8Encoding(false);
        private static readonly string[] RulesRegistries = new string[] {
            "InfantryTypes", "VehicleTypes", "BuildingTypes", "AircraftTypes", "WeaponTypes"
        };

        /// <summary>读取并解析文件；失败时 error 非空并返回 null。</summary>
        public static IniImportInfo Inspect(string file, out string error)
        {
            error = "";
            if (string.IsNullOrEmpty(file))
            {
                error = "未指定导入文件";
                return null;
            }
            try
            {
                if (!File.Exists(file))
                {
                    error = "文件不存在：" + file;
                    return null;
                }
                byte[] bytes = File.ReadAllBytes(file);
                if (bytes.Length == 0)
                {
                    error = "文件为空，无法导入：" + file;
                    return null;
                }
                IniDocument doc = IniDocument.Load(file);
                if (doc.Sections.Count == 0)
                {
                    error = "文件中没有任何 [段]，不是有效的 ini：" + file;
                    return null;
                }
                IniImportInfo info = new IniImportInfo();
                info.Path = Path.GetFullPath(file);
                info.Size = bytes.Length;
                info.Lines = doc.Lines.Count;
                info.Sections = doc.Sections.Count;
                info.Sha256 = ComputeSha256(bytes);
                info.DetectedTarget = DetectTargetWithDoc(file, doc);
                return info;
            }
            catch (Exception ex)
            {
                error = "读取/解析失败：" + ex.Message;
                return null;
            }
        }

        /// <summary>
        /// 识别导入文件应对应哪个 ini：文件名含 rulesmo/artmo 优先；
        /// 否则按内容特征：含 5 张单位注册表之一 → rulesmo；含 [AudioVisual] 或大量段却无注册表 → artmo；都不明确 → ""。
        /// </summary>
        public static string DetectTarget(string file, IniImportInfo info)
        {
            string byName = TargetByName(file);
            if (byName.Length > 0) return byName;
            if (info != null && !string.IsNullOrEmpty(info.DetectedTarget))
                return info.DetectedTarget;
            if (info != null && string.IsNullOrEmpty(info.DetectedTarget) &&
                !string.IsNullOrEmpty(info.Path) && File.Exists(info.Path))
            {
                // info 已知为"无法识别"时不再重复全量解析
                return "";
            }
            IniDocument doc = TryLoad(file);
            if (doc == null) return "";
            return DetectTargetWithDoc(file, doc);
        }

        /// <summary>
        /// 导入：校验来源 → 拒绝同路径 → 备份目标（时间-导入前_文件名）→ 覆盖复制 → 追加 7 列变更日志。
        /// 返回是否成功；message 为摘要或失败原因。
        /// </summary>
        public static bool Import(string sourceFile, string targetIniPath,
            string backupDir, string changelogPath, out string message)
        {
            message = "";
            try
            {
                if (string.IsNullOrEmpty(sourceFile))
                {
                    message = "未指定导入文件";
                    return false;
                }
                if (string.IsNullOrEmpty(targetIniPath))
                {
                    message = "未指定目标 ini 文件";
                    return false;
                }
                string err;
                IniImportInfo info = Inspect(sourceFile, out err);
                if (info == null)
                {
                    message = "导入文件无效：" + err;
                    return false;
                }

                string sourceFull = Path.GetFullPath(sourceFile);
                string targetFull = Path.GetFullPath(targetIniPath);
                if (string.Equals(sourceFull, targetFull, StringComparison.OrdinalIgnoreCase))
                {
                    message = "导入文件与目标文件是同一个文件，已取消";
                    return false;
                }

                string targetDir = Path.GetDirectoryName(targetFull);
                if (!string.IsNullOrEmpty(targetDir) && !Directory.Exists(targetDir))
                    Directory.CreateDirectory(targetDir);

                string backupPath = "";
                if (File.Exists(targetFull))
                {
                    if (string.IsNullOrEmpty(backupDir))
                        backupDir = Path.Combine(Path.GetDirectoryName(targetFull), "工具备份");
                    if (!string.IsNullOrEmpty(backupDir) && !Directory.Exists(backupDir))
                        Directory.CreateDirectory(backupDir);
                    backupPath = MakeBackupName(backupDir, targetFull);
                    File.Copy(targetFull, backupPath, false);
                }

                File.Copy(sourceFull, targetFull, true);

                string logPath = changelogPath;
                if (string.IsNullOrEmpty(logPath))
                {
                    if (string.IsNullOrEmpty(backupDir))
                        backupDir = Path.Combine(Path.GetDirectoryName(targetFull), "工具备份");
                    logPath = Path.Combine(backupDir, "变更日志.tsv");
                }
                AppendImportLog(logPath, targetFull, sourceFull);

                StringBuilder msg = new StringBuilder();
                msg.Append("已导入并覆盖：");
                msg.Append(targetFull);
                msg.Append("\r\n来源：");
                msg.Append(sourceFull);
                msg.Append("\r\n文件：");
                msg.Append(info.Size.ToString(CultureInfo.InvariantCulture));
                msg.Append(" 字节，");
                msg.Append(info.Lines.ToString(CultureInfo.InvariantCulture));
                msg.Append(" 行，");
                msg.Append(info.Sections.ToString(CultureInfo.InvariantCulture));
                msg.Append(" 段，SHA256 ");
                msg.Append(info.Sha256.Length > 16 ? info.Sha256.Substring(0, 16) : info.Sha256);
                msg.Append("…");
                msg.Append("\r\n导入前备份：");
                msg.Append(backupPath.Length > 0 ? backupPath : "（目标原不存在，无需备份）");
                message = msg.ToString();
                return true;
            }
            catch (Exception ex)
            {
                message = "导入失败：" + ex.Message;
                return false;
            }
        }

        // ---------------- 内部实现 ----------------

        private static string TargetByName(string file)
        {
            if (string.IsNullOrEmpty(file)) return "";
            string name = Path.GetFileName(file);
            if (string.IsNullOrEmpty(name)) return "";
            name = name.ToLowerInvariant();
            if (name.IndexOf("rulesmo", StringComparison.Ordinal) >= 0) return "rulesmo";
            if (name.IndexOf("artmo", StringComparison.Ordinal) >= 0) return "artmo";
            return "";
        }

        private static IniDocument TryLoad(string file)
        {
            if (string.IsNullOrEmpty(file) || !File.Exists(file)) return null;
            try { return IniDocument.Load(file); }
            catch (Exception) { return null; }
        }

        private static string DetectTargetWithDoc(string file, IniDocument doc)
        {
            string byName = TargetByName(file);
            if (byName.Length > 0) return byName;
            if (doc == null || doc.Sections == null) return "";
            bool hasRegistry = false;
            bool hasAudioVisual = false;
            for (int i = 0; i < doc.Sections.Count; i++)
            {
                IniSection sec = doc.Sections[i];
                if (sec == null || sec.Name == null) continue;
                string n = sec.Name.Trim();
                if (!hasRegistry && IsRulesRegistry(n)) hasRegistry = true;
                if (!hasAudioVisual && n.Equals("AudioVisual", StringComparison.OrdinalIgnoreCase))
                    hasAudioVisual = true;
                if (hasRegistry) return "rulesmo";
            }
            if (hasAudioVisual) return "artmo";
            // "大量 [xxx] 段却无注册表" → 视为 artmo
            if (doc.Sections.Count > 100) return "artmo";
            return "";
        }

        private static bool IsRulesRegistry(string name)
        {
            for (int i = 0; i < RulesRegistries.Length; i++)
                if (string.Equals(name, RulesRegistries[i], StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        private static string MakeBackupName(string backupDir, string targetFull)
        {
            string filename = Path.GetFileName(targetFull);
            string stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss-fff", CultureInfo.InvariantCulture);
            string dest = Path.Combine(backupDir, stamp + "-导入前_" + filename);
            int n = 1;
            while (File.Exists(dest))
            {
                dest = Path.Combine(backupDir, stamp + "-" + n.ToString(CultureInfo.InvariantCulture) +
                    "-导入前_" + filename);
                n++;
            }
            return dest;
        }

        /// <summary>追加导入记录（7 列：时间/目标文件名/(整文件)/导入 INI/原内容/来源=…/-）。</summary>
        private static void AppendImportLog(string logPath, string targetFull, string sourceFull)
        {
            string dir = Path.GetDirectoryName(logPath);
            if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
            bool needHeader = !File.Exists(logPath) || new FileInfo(logPath).Length == 0;
            StringBuilder sb = new StringBuilder();
            if (needHeader)
            {
                sb.Append("时间\t文件\t段\t字段\t旧值\t新值\t行号");
                sb.Append("\r\n");
            }
            string[] cells = new string[] {
                DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture),
                Path.GetFileName(targetFull),
                "(整文件)",
                "导入 INI",
                "原内容",
                "来源=" + sourceFull,
                "-"
            };
            for (int i = 0; i < cells.Length; i++)
            {
                if (i > 0) sb.Append('\t');
                sb.Append(CleanCell(cells[i]));
            }
            sb.Append("\r\n");
            File.AppendAllText(logPath, sb.ToString(), Utf8NoBom);
        }

        private static string CleanCell(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            return s.Replace('\t', ' ').Replace('\r', ' ').Replace('\n', ' ');
        }

        private static string ComputeSha256(byte[] bytes)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(bytes);
                StringBuilder sb = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < hash.Length; i++)
                    sb.Append(hash[i].ToString("x2", CultureInfo.InvariantCulture));
                return sb.ToString();
            }
        }
    }
}
