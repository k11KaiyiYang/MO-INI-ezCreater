// Backup.cs —— 完整备份 + 变更日志 + 按保留份数清理（C# 5 语法）
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;

namespace IniTools
{
    /// <summary>备份目录管理：备份文件、追加变更日志、清理旧备份。</summary>
    public class BackupManager
    {
        public string BackupDir;
        public int KeepCount;
        public string ChangelogPath;

        private const string ChangelogName = "变更日志.tsv";
        private const string ChangelogHeader = "时间\t文件\t段\t字段\t旧值\t新值\t行号";
        private static readonly Encoding Utf8NoBom = new UTF8Encoding(false);
        // 只清理本类生成的备份名：yyyyMMdd-HHmmss-fff[_原文件名]，原文件名必须是 rulesmo.ini/artmo.ini
        private static readonly Regex BackupNameRe = new Regex(
            @"^\d{8}-\d{6}-\d{3}(-\d+)?_(rulesmo|artmo)\.ini$",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);

        public BackupManager(string backupDir, int keepCount)
        {
            if (string.IsNullOrEmpty(backupDir)) throw new ArgumentException("备份目录不能为空", "backupDir");
            BackupDir = backupDir;
            KeepCount = keepCount <= 0 ? 50 : keepCount;
            if (!Directory.Exists(BackupDir)) Directory.CreateDirectory(BackupDir);
            ChangelogPath = Path.Combine(BackupDir, ChangelogName);
        }

        /// <summary>完整复制文件到备份目录，文件名 yyyyMMdd-HHmmss-fff_原文件名（毫秒级防重名）。</summary>
        public string BackupFile(string filePath)
        {
            if (string.IsNullOrEmpty(filePath)) throw new ArgumentNullException("filePath");
            if (!File.Exists(filePath)) throw new FileNotFoundException("要备份的文件不存在：" + filePath, filePath);
            if (!Directory.Exists(BackupDir)) Directory.CreateDirectory(BackupDir);

            string fileName = Path.GetFileName(filePath);
            string stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss-fff", CultureInfo.InvariantCulture);
            string dest = Path.Combine(BackupDir, stamp + "_" + fileName);
            int n = 1;
            while (File.Exists(dest))
            {
                dest = Path.Combine(BackupDir, stamp + "-" + n.ToString(CultureInfo.InvariantCulture) + "_" + fileName);
                n++;
            }
            File.Copy(filePath, dest, false);
            return dest;
        }

        /// <summary>追加变更日志（表头不存在时先写表头）。</summary>
        public void AppendChangelog(List<ChangeRecord> changes)
        {
            if (!Directory.Exists(BackupDir)) Directory.CreateDirectory(BackupDir);
            bool needHeader = !File.Exists(ChangelogPath) || new FileInfo(ChangelogPath).Length == 0;
            StringBuilder sb = new StringBuilder();
            if (needHeader)
            {
                sb.Append(ChangelogHeader);
                sb.Append("\r\n");
            }
            if (changes != null)
            {
                for (int i = 0; i < changes.Count; i++)
                {
                    if (changes[i] == null) continue;
                    sb.Append(changes[i].ToLogLine());
                    sb.Append("\r\n");
                }
            }
            File.AppendAllText(ChangelogPath, sb.ToString(), Utf8NoBom);
        }

        /// <summary>按文件修改时间只保留最近 KeepCount 个本类生成的备份（不动变更日志与非备份文件）。</summary>
        public void Prune()
        {
            if (!Directory.Exists(BackupDir)) return;
            List<string> all = new List<string>();
            all.AddRange(Directory.GetFiles(BackupDir, "*_rulesmo.ini"));
            all.AddRange(Directory.GetFiles(BackupDir, "*_artmo.ini"));

            // 严格校验文件名，绝不删除不是本类生成的备份（例如用户自己的 xxx_rulesmo.ini）
            List<string> files = new List<string>();
            for (int i = 0; i < all.Count; i++)
            {
                string name = Path.GetFileName(all[i]);
                if (BackupNameRe.IsMatch(name)) files.Add(all[i]);
            }
            if (files.Count <= KeepCount) return;

            files.Sort(delegate(string a, string b)
            {
                DateTime ta = File.GetLastWriteTimeUtc(a);
                DateTime tb = File.GetLastWriteTimeUtc(b);
                if (ta == tb) return string.CompareOrdinal(b, a);   // 时间相同时名字大的更新
                return tb.CompareTo(ta);                            // 新的在前
            });

            for (int i = KeepCount; i < files.Count; i++)
            {
                try { File.Delete(files[i]); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
        }
    }
}
