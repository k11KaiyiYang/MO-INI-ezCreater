// IniDocument.cs —— ini 文件字节级保真解析 / 编辑 / 保存（C# 5 语法，legacy csc）
// 依赖：System.dll、System.Core.dll
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace IniTools
{
    /// <summary>ini 文件中的一行（0 基行号）。</summary>
    public class IniLine
    {
        public int Index;      // 0 基行号
        public string Raw;     // 原始行文本（不含换行符）
        public string Key;     // 键名（第一个 '=' 之前 Trim 后，保留大小写）；非键行为 null
        public bool IsKey;     // 是否为键行
    }

    /// <summary>ini 段。Lines 为段头之后到 EndIndex 之前的所有行（含空行/注释）。</summary>
    public class IniSection
    {
        public string Name;
        public int HeaderIndex;   // 0 基行号
        public int EndIndex;      // 下一段段头行号（或总行数），不含
        public List<IniLine> Lines = new List<IniLine>();
        public List<IniLine> KeyLines = new List<IniLine>();
    }

    /// <summary>一条待保存的变更记录。</summary>
    public class ChangeRecord
    {
        public string FileName;
        public string Section;
        public string Key;
        public string OldValue;
        public string NewValue;
        public int Line;      // 1 基
        public string Kind;   // "修改"/"新增"/"删除"/"新增段"/"注册"

        /// <summary>变更日志一行：时间\t文件\t段\t字段\t旧值\t新值\t行号</summary>
        public string ToLogLine()
        {
            string time = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture);
            return string.Join("\t", new string[] {
                time,
                Clean(FileName),
                Clean(Section),
                Clean(Key),
                Clean(OldValue),
                Clean(NewValue),
                Line.ToString(CultureInfo.InvariantCulture)
            });
        }

        /// <summary>清洗字段中的制表符/换行，避免破坏 TSV。</summary>
        public static string Clean(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            return s.Replace('\t', ' ').Replace('\r', ' ').Replace('\n', ' ');
        }
    }

    /// <summary>程序创建（克隆/自建）的段信息（v2，SPEC_V2 §1/§2：来自段内标记注释行）。</summary>
    public class CreatedSectionInfo
    {
        public string FileName;    // rulesmo.ini / artmo.ini
        public string Section;     // 段名
        public string CreatedAt;   // "2026-11-22 15:40:12" 或 ""
        public string Source;      // 克隆自 xxx 或 ""（标记里也可能写 来源：xxx）
        public string CnName;      // 中文名 或 ""
        public string EnName;      // 英文名 或 ""
        public int Line;           // 段头 1 基行号
    }

    /// <summary>rulesmo.ini / artmo.ini 的内存表示与编辑入口。</summary>
    public class IniDocument
    {
        /// <summary>程序创建的段标记（v2 唯一契约，SPEC_V2 §1）。</summary>
        public const string EditorMarker = "[INI快速编辑器]";

        public string FilePath;                       // 绝对路径
        public string FileName;                       // Path.GetFileName
        public List<string> Lines = new List<string>();   // 不含换行符
        public bool EndsWithNewline = true;           // 原文是否以换行结尾
        public List<IniSection> Sections = new List<IniSection>();
        public Dictionary<string, List<IniSection>> SectionsByName =
            new Dictionary<string, List<IniSection>>();
        public List<ChangeRecord> PendingChanges = new List<ChangeRecord>();

        // ---- 辅助字段（非契约必需，UI 可选用）----
        public string LastBackupPath = "";   // 最近一次 Save 产生的备份路径
        public int BackupKeep = 50;          // Save 时的备份保留份数
        public bool LastSaveSkipped;         // 最近一次 Save 是否因无变更而跳过
        public bool IsUtf8Text = true;       // 加载时整篇是否按 UTF-8 成功解码（v2：中文标记行需要 UTF-8）

        private string _loadedHash = "";
        private static readonly Encoding Latin1 = Encoding.GetEncoding(28591);
        private static readonly UTF8Encoding Utf8NoBom = new UTF8Encoding(false, false);
        private static readonly UTF8Encoding Utf8Strict = new UTF8Encoding(false, true);
        // v2：文档文本编码。rulesmo.ini/artmo.ini 实为 UTF-8（注释含中文），
        // 若整篇按 UTF-8 严格解码失败，才退回 Latin-1 逐字节保真（保证任何文件都能原样往返）。
        private Encoding _encoding = new UTF8Encoding(false, false);
        private static readonly Regex RegLineRe =
            new Regex(@"^(\s*)(\d+)(\s*=\s*)(\S+)(.*)$", RegexOptions.Compiled);

        // ================= 加载 =================

        public static IniDocument Load(string path)
        {
            if (string.IsNullOrEmpty(path)) throw new ArgumentNullException("path");
            if (!File.Exists(path)) throw new FileNotFoundException("找不到 ini 文件：" + path, path);

            byte[] bytes = File.ReadAllBytes(path);
            IniDocument doc = new IniDocument();
            doc.FilePath = Path.GetFullPath(path);
            doc.FileName = Path.GetFileName(doc.FilePath);
            doc._loadedHash = ComputeHash(bytes);

            string text = DecodeDocumentText(bytes, out doc._encoding, out doc.IsUtf8Text);
            bool ends;
            doc.Lines = SplitLines(text, out ends);
            doc.EndsWithNewline = ends;
            doc.Reindex();
            return doc;
        }

        /// <summary>把当前 Lines 序列化回字节（不写盘，供自测/预览使用）。</summary>
        public byte[] ToBytes()
        {
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < Lines.Count; i++)
            {
                if (i > 0) sb.Append("\r\n");
                sb.Append(Lines[i]);
            }
            if (EndsWithNewline && Lines.Count > 0) sb.Append("\r\n");
            string s = sb.ToString();
            return _encoding.GetBytes(s);
        }

        /// <summary>
        /// v2：优先按 UTF-8（严格）解码整篇文本；遇非法 UTF-8 时退回 Latin-1 逐字节保真。
        /// 无论走哪条路，"加载后原样保存"都能得到完全相同的字节（roundtrip 由 selftest 校验）。
        /// </summary>
        private static string DecodeDocumentText(byte[] bytes, out Encoding encoding, out bool isUtf8)
        {
            if (bytes == null) { encoding = Utf8NoBom; isUtf8 = true; return ""; }
            try
            {
                string s = Utf8Strict.GetString(bytes);
                encoding = Utf8NoBom;
                isUtf8 = true;
                return s;
            }
            catch (DecoderFallbackException)
            {
                encoding = Latin1;
                isUtf8 = false;
                return Latin1.GetString(bytes);
            }
        }

        /// <summary>按行切分（识别 CRLF/LF/CR），ends 表示文本是否以换行结尾。</summary>
        private static List<string> SplitLines(string text, out bool ends)
        {
            List<string> list = new List<string>();
            ends = true;
            if (text == null) { ends = false; return list; }
            int n = text.Length;
            if (n == 0) return list;
            int i = 0;
            while (i < n)
            {
                int j = i;
                while (j < n && text[j] != '\r' && text[j] != '\n') j++;
                list.Add(text.Substring(i, j - i));
                if (j >= n) { ends = false; break; }
                if (text[j] == '\r' && j + 1 < n && text[j + 1] == '\n') j += 2;
                else j += 1;
                i = j;
            }
            return list;
        }

        /// <summary>重建段索引（Lines 变更后必须调用；同时被公开以便 UI 需要时手动刷新）。</summary>
        public void Reindex()
        {
            Sections = new List<IniSection>();
            SectionsByName = new Dictionary<string, List<IniSection>>();
            IniSection cur = null;
            for (int i = 0; i < Lines.Count; i++)
            {
                string raw = Lines[i];
                string name;
                if (TryParseHeader(raw, out name))
                {
                    if (cur != null) cur.EndIndex = i;
                    cur = new IniSection();
                    cur.Name = name;
                    cur.HeaderIndex = i;
                    Sections.Add(cur);
                    string key = name.ToLowerInvariant();
                    List<IniSection> lst;
                    if (!SectionsByName.TryGetValue(key, out lst))
                    {
                        lst = new List<IniSection>();
                        SectionsByName[key] = lst;
                    }
                    lst.Add(cur);
                }
                else if (cur != null)
                {
                    IniLine line = new IniLine();
                    line.Index = i;
                    line.Raw = raw;
                    string k;
                    line.IsKey = TryParseKeyLine(raw, out k);
                    line.Key = line.IsKey ? k : null;
                    cur.Lines.Add(line);
                    if (line.IsKey) cur.KeyLines.Add(line);
                }
            }
            if (cur != null) cur.EndIndex = Lines.Count;
        }

        private static bool TryParseHeader(string raw, out string name)
        {
            name = null;
            if (raw == null) return false;
            string t = raw.Trim();
            if (t.Length < 3) return false;
            if (t[0] != '[') return false;
            int close = t.IndexOf(']');
            if (close < 1) return false;
            name = t.Substring(1, close - 1).Trim();
            return name.Length > 0;
        }

        private static bool TryParseKeyLine(string raw, out string key)
        {
            key = null;
            if (raw == null) return false;
            string t = raw.Trim();
            if (t.Length == 0) return false;
            if (t[0] == ';') return false;
            int eq = t.IndexOf('=');
            if (eq <= 0) return false;
            string k = t.Substring(0, eq).Trim();
            if (k.Length == 0) return false;
            key = k;
            return true;
        }

        // ================= 查询 =================

        public IniSection FindSection(string name)
        {
            List<IniSection> list = FindSections(name);
            return list.Count > 0 ? list[0] : null;
        }

        public List<IniSection> FindSections(string name)
        {
            List<IniSection> list;
            if (!string.IsNullOrEmpty(name) && SectionsByName.TryGetValue(name.ToLowerInvariant(), out list))
                return new List<IniSection>(list);
            return new List<IniSection>();
        }

        public string GetValue(string section, string key)
        {
            IniLine line = FindLastKeyLine(section, key);
            if (line == null) return null;
            string value, left, lead, pad, comment;
            SplitValue(line.Raw, out left, out lead, out value, out pad, out comment);
            return value;
        }

        public List<KeyValuePair<string, string>> GetKeyValues(string section)
        {
            List<KeyValuePair<string, string>> result = new List<KeyValuePair<string, string>>();
            IniSection sec = FindSection(section);
            if (sec == null) return result;
            Dictionary<string, int> pos = new Dictionary<string, int>();
            for (int i = 0; i < sec.KeyLines.Count; i++)
            {
                IniLine line = sec.KeyLines[i];
                string value, left, lead, pad, comment;
                SplitValue(line.Raw, out left, out lead, out value, out pad, out comment);
                int at;
                if (pos.TryGetValue(line.Key, out at))
                {
                    result[at] = new KeyValuePair<string, string>(result[at].Key, value);
                }
                else
                {
                    pos[line.Key] = result.Count;
                    result.Add(new KeyValuePair<string, string>(line.Key, value));
                }
            }
            return result;
        }

        public int GetKeyLine1Based(string section, string key)
        {
            IniLine line = FindLastKeyLine(section, key);
            return line == null ? -1 : line.Index + 1;
        }

        private IniLine FindLastKeyLine(string section, string key)
        {
            if (key == null) return null;
            IniSection sec = FindSection(section);
            if (sec == null) return null;
            for (int i = sec.KeyLines.Count - 1; i >= 0; i--)
            {
                IniLine line = sec.KeyLines[i];
                if (string.Equals(line.Key, key.Trim(), StringComparison.OrdinalIgnoreCase)) return line;
            }
            return null;
        }

        /// <summary>解析键行的各部分：left 为 '=' 前原文，lead 为 '=' 后前导空白，value 为去空白去注释的值，pad 为值尾空白，comment 为 ';' 起的注释。</summary>
        private static void SplitValue(string raw, out string left, out string lead,
            out string value, out string pad, out string comment)
        {
            left = ""; lead = ""; value = ""; pad = ""; comment = "";
            if (raw == null) return;
            int eq = raw.IndexOf('=');
            if (eq < 0) { left = raw; return; }
            left = raw.Substring(0, eq);
            string after = raw.Substring(eq + 1);
            int p = 0;
            while (p < after.Length && (after[p] == ' ' || after[p] == '\t')) p++;
            lead = after.Substring(0, p);
            string body = after.Substring(p);
            int ci = body.IndexOf(';');
            string core;
            if (ci >= 0) { core = body.Substring(0, ci); comment = body.Substring(ci); }
            else { core = body; comment = ""; }
            int e = core.Length;
            while (e > 0 && (core[e - 1] == ' ' || core[e - 1] == '\t')) e--;
            value = core.Substring(0, e);
            pad = core.Substring(e);
        }

        public string GetSectionText(string section)
        {
            IniSection sec = FindSection(section);
            if (sec == null) return "";
            StringBuilder sb = new StringBuilder();
            for (int i = sec.HeaderIndex; i < sec.EndIndex; i++)
            {
                if (i > sec.HeaderIndex) sb.Append("\r\n");
                sb.Append(Lines[i]);
            }
            return sb.ToString();
        }

        /// <summary>全文件注册行扫描：某个 value 是否已被注册（不区分大小写）。</summary>
        public bool IsRegisteredName(string name)
        {
            if (string.IsNullOrEmpty(name)) return false;
            for (int i = 0; i < Sections.Count; i++)
            {
                IniSection sec = Sections[i];
                for (int j = 0; j < sec.KeyLines.Count; j++)
                {
                    IniLine line = sec.KeyLines[j];
                    if (!IsDigits(line.Key)) continue;
                    string value, left, lead, pad, comment;
                    SplitValue(line.Raw, out left, out lead, out value, out pad, out comment);
                    if (string.Equals(value, name.Trim(), StringComparison.OrdinalIgnoreCase)) return true;
                }
            }
            return false;
        }

        private static bool IsDigits(string s)
        {
            if (string.IsNullOrEmpty(s)) return false;
            for (int i = 0; i < s.Length; i++)
                if (s[i] < '0' || s[i] > '9') return false;
            return true;
        }

        // ================= v2：程序创建段的标记扫描 =================

        /// <summary>该行是否为程序写入的标记注释行（trim 后以 ';' 开头且含 [INI快速编辑器]，SPEC_V2 §1）。</summary>
        public static bool IsEditorMarkerComment(string raw)
        {
            if (raw == null) return false;
            string t = raw.Trim();
            if (t.Length == 0 || t[0] != ';') return false;
            return t.IndexOf(EditorMarker, StringComparison.Ordinal) >= 0;
        }

        /// <summary>
        /// 扫描本文件所有段内的标记注释行，按段头行号升序返回（SPEC_V2 §1/§2）。
        /// 支持"一个键一行"与"一行多键"（如注册行注释里的 中文名：X 英文名：Y）；
        /// 全角/半角冒号均可；值可含空格、到行尾（或下一个键）为止。
        /// </summary>
        public List<CreatedSectionInfo> FindCreatedSections()
        {
            List<CreatedSectionInfo> result = new List<CreatedSectionInfo>();
            string[] keys = { "创建于", "克隆自", "中文名", "英文名", "来源" };
            for (int i = 0; i < Sections.Count; i++)
            {
                IniSection sec = Sections[i];
                CreatedSectionInfo info = null;
                for (int j = 0; j < sec.Lines.Count; j++)
                {
                    string raw = sec.Lines[j].Raw;
                    if (!IsEditorMarkerComment(raw)) continue;
                    string text = raw.TrimStart();
                    int mi = text.IndexOf(EditorMarker, StringComparison.Ordinal);
                    if (mi < 0) continue;
                    string tail = text.Substring(mi + EditorMarker.Length);
                    string[] vals = new string[keys.Length];
                    for (int k = 0; k < vals.Length; k++) vals[k] = "";
                    ParseMarkerPairs(tail, keys, vals);

                    if (info == null)
                    {
                        info = new CreatedSectionInfo();
                        info.FileName = FileName == null ? "" : FileName;
                        info.Section = sec.Name == null ? "" : sec.Name;
                        info.Line = sec.HeaderIndex + 1;
                        info.CreatedAt = "";
                        info.Source = "";
                        info.CnName = "";
                        info.EnName = "";
                    }
                    if (info.CreatedAt.Length == 0) info.CreatedAt = vals[0];
                    if (info.Source.Length == 0)
                        info.Source = vals[1].Length > 0 ? vals[1] : vals[4];
                    if (info.CnName.Length == 0) info.CnName = vals[2];
                    if (info.EnName.Length == 0) info.EnName = vals[3];
                }
                if (info != null) result.Add(info);
            }
            return result;
        }

        /// <summary>
        /// v3：返回该段的克隆来源（段内标记注释 `克隆自：X` 的值 X），无标记/无来源时返回 ""（SPEC_V3 §2）。
        /// 只扫描该段内的行（不触发全文件 FindCreatedSections）；段名不区分大小写。
        /// 支持一行多键（值到下一个标记键为止），并兼容 `来源：X` 写法。
        /// </summary>
        public string GetCloneSource(string sectionName)
        {
            IniSection sec = FindSection(sectionName);
            if (sec == null) return "";
            // 顺序须与下方取值下标一致：0=创建于 1=克隆自 2=中文名 3=英文名 4=来源
            string[] keys = { "创建于", "克隆自", "中文名", "英文名", "来源" };
            for (int j = 0; j < sec.Lines.Count; j++)
            {
                string raw = sec.Lines[j].Raw;
                if (!IsEditorMarkerComment(raw)) continue;
                string text = raw.TrimStart();
                int mi = text.IndexOf(EditorMarker, StringComparison.Ordinal);
                if (mi < 0) continue;
                string tail = text.Substring(mi + EditorMarker.Length);
                string[] vals = new string[keys.Length];
                for (int k = 0; k < vals.Length; k++) vals[k] = "";
                ParseMarkerPairs(tail, keys, vals);
                if (vals[1].Length > 0) return vals[1];
                if (vals[4].Length > 0) return vals[4];
            }
            return "";
        }

        /// <summary>解析标记之后的"键：值"片段，写入 values（首值优先，不覆盖已有值）。</summary>
        private static void ParseMarkerPairs(string tail, string[] keys, string[] values)
        {
            if (string.IsNullOrEmpty(tail)) return;
            int pos = 0;
            while (pos < tail.Length)
            {
                int bestAt = -1;
                int bestKey = -1;
                for (int k = 0; k < keys.Length; k++)
                {
                    int at = FindKeyColon(tail, keys[k], pos);
                    if (at < 0) continue;
                    if (bestAt < 0 || at < bestAt) { bestAt = at; bestKey = k; }
                }
                if (bestAt < 0 || bestKey < 0) break;
                int colon = SkipSpaces(tail, bestAt + keys[bestKey].Length);
                int vstart = colon + 1;
                int vend = tail.Length;
                for (int k = 0; k < keys.Length; k++)
                {
                    int at = FindKeyColon(tail, keys[k], vstart);
                    if (at >= 0 && at < vend) vend = at;
                }
                string val = tail.Substring(vstart, vend - vstart).Trim();
                if (val.Length > 0 && values[bestKey].Length == 0) values[bestKey] = val;
                pos = vend > bestAt ? vend : tail.Length;
            }
        }

        /// <summary>从 start 起找"键 + 可选空格 + 冒号"的键位置；找不到返回 -1。</summary>
        private static int FindKeyColon(string text, string key, int start)
        {
            int at = text.IndexOf(key, start, StringComparison.Ordinal);
            while (at >= 0)
            {
                int i = SkipSpaces(text, at + key.Length);
                if (i < text.Length && (text[i] == '：' || text[i] == ':')) return at;
                at = text.IndexOf(key, at + key.Length, StringComparison.Ordinal);
            }
            return -1;
        }

        private static int SkipSpaces(string text, int index)
        {
            int i = index;
            while (i < text.Length && (text[i] == ' ' || text[i] == '\t')) i++;
            return i;
        }

        // ================= 编辑 =================

        public void SetValue(string section, string key, string newValue)
        {
            if (key == null) throw new ArgumentNullException("key");
            IniSection sec = FindSection(section);
            if (sec == null) throw new ArgumentException("段不存在：[" + section + "]");
            IniLine target = FindLastKeyLine(section, key);
            if (target == null)
            {
                AddOrSetKey(section, key, newValue);
                return;
            }
            if (newValue == null) newValue = "";
            newValue = newValue.Trim();

            string oldValue, left, lead, pad, comment;
            SplitValue(target.Raw, out left, out lead, out oldValue, out pad, out comment);
            if (string.Equals(oldValue, newValue, StringComparison.Ordinal)) return;  // 无实际变化

            string newRaw = left + "=" + lead + newValue + pad + comment;
            Lines[target.Index] = newRaw;
            target.Raw = newRaw;
            AddChange(section, target.Key, oldValue, newValue, target.Index + 1, "修改");
        }

        public void AddOrSetKey(string section, string key, string value)
        {
            if (key == null) throw new ArgumentNullException("key");
            IniSection sec = FindSection(section);
            if (sec == null) throw new ArgumentException("段不存在：[" + section + "]");
            IniLine exist = FindLastKeyLine(section, key);
            if (exist != null)
            {
                SetValue(section, key, value);
                return;
            }
            string keyText = key.Trim();
            while (keyText.EndsWith("=", StringComparison.Ordinal))
                keyText = keyText.Substring(0, keyText.Length - 1).TrimEnd();
            if (keyText.Length == 0) throw new ArgumentException("键名为空");
            if (value == null) value = "";
            string newRaw = keyText + "=" + value.Trim();

            int insertAt = FindInsertIndex(sec);
            Lines.Insert(insertAt, newRaw);
            Reindex();
            AddChange(section, keyText, "", value.Trim(), insertAt + 1, "新增");
        }

        /// <summary>段内插入位置：最后一个非空行之后；全空则段头之后。</summary>
        private int FindInsertIndex(IniSection sec)
        {
            for (int i = sec.EndIndex - 1; i > sec.HeaderIndex; i--)
            {
                if (Lines[i].Trim().Length > 0) return i + 1;
            }
            return sec.HeaderIndex + 1;
        }

        public void RemoveKey(string section, string key)
        {
            if (key == null) throw new ArgumentNullException("key");
            IniSection sec = FindSection(section);
            if (sec == null) throw new ArgumentException("段不存在：[" + section + "]");
            string k = key.Trim();
            List<int> indexes = new List<int>();
            string lastValue = "";
            int firstLine1 = -1;
            for (int i = 0; i < sec.KeyLines.Count; i++)
            {
                IniLine line = sec.KeyLines[i];
                if (!string.Equals(line.Key, k, StringComparison.OrdinalIgnoreCase)) continue;
                string value, left, lead, pad, comment;
                SplitValue(line.Raw, out left, out lead, out value, out pad, out comment);
                lastValue = value;
                indexes.Add(line.Index);
                if (firstLine1 < 0) firstLine1 = line.Index + 1;
            }
            if (indexes.Count == 0) return;
            indexes.Sort();
            for (int i = indexes.Count - 1; i >= 0; i--) Lines.RemoveAt(indexes[i]);
            Reindex();
            AddChange(section, k, lastValue, "", firstLine1, "删除");
        }

        public void InsertSection(string name, string[] bodyLines, bool atEnd)
        {
            if (string.IsNullOrEmpty(name)) throw new ArgumentException("段名不能为空");
            name = name.Trim();
            if (name.IndexOf('[') >= 0 || name.IndexOf(']') >= 0)
                throw new ArgumentException("段名不能包含方括号：" + name);
            if (FindSections(name).Count > 0)
                throw new InvalidOperationException("段 [" + name + "] 已存在，不能重复插入");

            List<string> block = new List<string>();
            int pos = Lines.Count;
            bool needBlank = pos > 0 && Lines[pos - 1].Trim().Length > 0;
            if (needBlank) block.Add("");
            block.Add("[" + name + "]");
            int headerOffset = block.Count - 1;
            if (bodyLines != null)
            {
                for (int i = 0; i < bodyLines.Length; i++) block.Add(bodyLines[i] == null ? "" : bodyLines[i]);
            }
            Lines.AddRange(block);
            if (atEnd) EndsWithNewline = true;   // 追加到末尾后保证最后一行有换行
            Reindex();
            AddChange(name, "", "", "新建段", pos + headerOffset + 1, "新增段");
        }

        public int AppendRegistration(string registryTable, string regName)
        {
            return AppendRegistration(registryTable, regName, null);
        }

        /// <summary>
        /// 追加注册行（v2 三参重载）：编号/分隔风格/插入位置与两参版本完全一致；
        /// comment 非空时在行尾追加 " ; " + comment（SPEC_V2 §1/§2，用于写 中文名/英文名/克隆自）。
        /// </summary>
        public int AppendRegistration(string registryTable, string regName, string comment)
        {
            if (registryTable == null) throw new ArgumentNullException("registryTable");
            if (regName == null || regName.Trim().Length == 0) throw new ArgumentException("注册名不能为空");
            regName = regName.Trim();
            IniSection sec = FindSection(registryTable);
            if (sec == null) throw new ArgumentException("注册表不存在：[" + registryTable + "]");

            int maxNum = 0;
            int lastLineIdx = -1;
            string indent = "";
            string sep = "=";
            string tailPad = "";

            for (int i = 0; i < sec.KeyLines.Count; i++)
            {
                IniLine line = sec.KeyLines[i];
                Match m = RegLineRe.Match(line.Raw);
                if (!m.Success) continue;
                int num;
                if (!int.TryParse(m.Groups[2].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out num))
                    continue;
                if (num > maxNum) maxNum = num;
                if (line.Index > lastLineIdx)
                {
                    lastLineIdx = line.Index;
                    indent = m.Groups[1].Value;
                    sep = m.Groups[3].Value;
                    string tail = m.Groups[5].Value;
                    tailPad = tail.Trim().Length == 0 ? tail : "";
                }
                string value = m.Groups[4].Value;
                if (string.Equals(value, regName, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("注册名已存在：[" + registryTable + "] 中已有 " + regName);
            }

            int newNum = maxNum + 1;
            string newLine = indent + newNum.ToString(CultureInfo.InvariantCulture) + sep + regName + tailPad;
            string cmt = NormalizeComment(comment);
            if (cmt.Length > 0) newLine = newLine + " ; " + cmt;
            int insertAt = lastLineIdx >= 0 ? lastLineIdx + 1 : sec.HeaderIndex + 1;
            Lines.Insert(insertAt, newLine);
            Reindex();
            AddChange(registryTable, regName,
                "", newNum.ToString(CultureInfo.InvariantCulture) + "=" + regName, insertAt + 1, "注册");
            return newNum;
        }

        /// <summary>注册行注释规整为单行：去掉换行/制表符、首尾空白与可能多写的行首 ';'。</summary>
        private static string NormalizeComment(string comment)
        {
            if (comment == null) return "";
            string s = comment.Replace('\r', ' ').Replace('\n', ' ').Replace('\t', ' ').Trim();
            while (s.Length > 0 && s[0] == ';')
                s = s.Substring(1).Trim();
            return s;
        }

        private void AddChange(string section, string key, string oldValue, string newValue, int line1, string kind)
        {
            ChangeRecord r = new ChangeRecord();
            r.FileName = FileName;
            r.Section = section;
            r.Key = key;
            r.OldValue = oldValue;
            r.NewValue = newValue;
            r.Line = line1;
            r.Kind = kind;
            PendingChanges.Add(r);
        }

        // ================= 保存 =================

        /// <summary>保存：校验未变 → 备份 → 写盘 → 追加变更日志 → 清理旧备份 → 清空待保存变更。</summary>
        public void Save(string backupDir)
        {
            LastSaveSkipped = false;
            if (PendingChanges.Count == 0) { LastSaveSkipped = true; return; }

            string cur = GetHash();
            if (!string.Equals(cur, _loadedHash, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("文件已被外部修改，请重新加载");

            if (string.IsNullOrEmpty(backupDir))
                backupDir = Path.Combine(Path.GetDirectoryName(FilePath), "工具备份");
            BackupManager bm = new BackupManager(backupDir, BackupKeep <= 0 ? 50 : BackupKeep);
            List<ChangeRecord> changes = new List<ChangeRecord>(PendingChanges);

            LastBackupPath = bm.BackupFile(FilePath);
            byte[] bytes = ToBytes();
            File.WriteAllBytes(FilePath, bytes);
            _loadedHash = ComputeHash(bytes);
            bm.AppendChangelog(changes);
            bm.Prune();
            PendingChanges.Clear();
        }

        /// <summary>磁盘文件当前内容的 SHA256（小写十六进制）。用于"文件未变"校验。</summary>
        public string GetHash()
        {
            if (!File.Exists(FilePath)) return "";
            return ComputeHash(File.ReadAllBytes(FilePath));
        }

        /// <summary>记录加载时的哈希。</summary>
        public string LoadedHash
        {
            get { return _loadedHash; }
        }

        private static string ComputeHash(byte[] bytes)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(bytes);
                StringBuilder sb = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < hash.Length; i++) sb.Append(hash[i].ToString("x2", CultureInfo.InvariantCulture));
                return sb.ToString();
            }
        }
    }
}
