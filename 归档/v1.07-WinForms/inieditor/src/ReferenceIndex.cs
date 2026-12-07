// ReferenceIndex.cs —— 段引用索引：段内字段值 → 目标段（v1.04 / SPEC_V5 §2，C# 5 语法）
using System;
using System.Collections.Generic;

namespace IniTools
{
    /// <summary>一条段引用：Source 段的 Field 字段值里出现了目标段名 Target。</summary>
    public class IniReference
    {
        public string SourceFile;   // rulesmo / artmo
        public string Source;       // 源段名
        public string Field;        // 字段名（如 Primary/Weapon1/Warhead）
        public string TargetFile;   // 目标所在文件（rulesmo / artmo）
        public string Target;       // 目标段名（沿用文档里的实际大小写）
    }

    /// <summary>
    /// 段引用索引（v1.04，SPEC_V5 §2）：扫描 rulesmo.ini / artmo.ini 所有段的键值，
    /// 值按逗号/空白拆分后，若某个 token 在两份文档中存在同名段（不区分大小写）则记一条引用。
    /// 排除自身引用、纯数字、超过 60 字符的串；同一 (Source,Field,Target) 去重。
    /// Outgoing/Incoming 分别按目标段名 / 来源段名的字母序返回。
    /// </summary>
    public class ReferenceIndex
    {
        public const string RulesFile = "rulesmo";
        public const string ArtFile = "artmo";
        public const int MaxTokenLength = 60;

        private List<IniReference> _all = new List<IniReference>();
        private Dictionary<string, List<IniReference>> _outgoing =
            new Dictionary<string, List<IniReference>>(StringComparer.OrdinalIgnoreCase);
        private Dictionary<string, List<IniReference>> _incoming =
            new Dictionary<string, List<IniReference>>(StringComparer.OrdinalIgnoreCase);

        /// <summary>全部引用（副本，顺序=扫描顺序：先 rulesmo 后 artmo）。</summary>
        public List<IniReference> All
        {
            get { return new List<IniReference>(_all); }
        }

        /// <summary>引用总数。</summary>
        public int Count
        {
            get { return _all.Count; }
        }

        // ================= 构建 =================

        /// <summary>构建索引；rules / art 任一可为 null（为 null 则跳过该文件）。</summary>
        public static ReferenceIndex Build(IniDocument rules, IniDocument art)
        {
            ReferenceIndex index = new ReferenceIndex();
            HashSet<string> seen = new HashSet<string>(StringComparer.Ordinal);
            index.ScanDocument(rules, RulesFile, art, ArtFile, seen);
            index.ScanDocument(art, ArtFile, rules, RulesFile, seen);
            index.BuildMaps();
            return index;
        }

        private void ScanDocument(IniDocument doc, string fileKey, IniDocument other, string otherKey,
            HashSet<string> seen)
        {
            if (doc == null || doc.Sections == null) return;
            string[] separators = new string[] { ",", " ", "\t" };
            for (int i = 0; i < doc.Sections.Count; i++)
            {
                IniSection sec = doc.Sections[i];
                if (sec == null || sec.Name == null) continue;
                string sourceName = sec.Name.Trim();
                if (sourceName.Length == 0) continue;
                List<IniLine> keys = sec.KeyLines;
                if (keys == null) continue;
                for (int j = 0; j < keys.Count; j++)
                {
                    IniLine line = keys[j];
                    if (line == null || !line.IsKey || line.Key == null) continue;
                    string field = line.Key.Trim();
                    if (field.Length == 0) continue;
                    string value = ValuePart(line.Raw);
                    if (value.Length == 0) continue;
                    string[] tokens = value.Split(separators, StringSplitOptions.RemoveEmptyEntries);
                    for (int t = 0; t < tokens.Length; t++)
                    {
                        string token = CleanToken(tokens[t]);
                        if (token.Length == 0) continue;
                        if (token.Length > MaxTokenLength) continue;
                        if (IsNumericToken(token)) continue;
                        if (string.Equals(token, sourceName, StringComparison.OrdinalIgnoreCase)) continue;

                        string targetName = FindSectionName(doc, token);
                        string targetFile = fileKey;
                        if (targetName == null)
                        {
                            targetName = FindSectionName(other, token);
                            targetFile = otherKey;
                        }
                        if (targetName == null) continue;
                        if (string.Equals(targetName, sourceName, StringComparison.OrdinalIgnoreCase)) continue;

                        string sig = fileKey + "\u0001" + sourceName.ToLowerInvariant() + "\u0001" +
                                     field.ToLowerInvariant() + "\u0001" + targetName.ToLowerInvariant();
                        if (!seen.Add(sig)) continue;

                        IniReference r = new IniReference();
                        r.SourceFile = fileKey;
                        r.Source = sourceName;
                        r.Field = field;
                        r.TargetFile = targetFile;
                        r.Target = targetName;
                        _all.Add(r);
                    }
                }
            }
        }

        private void BuildMaps()
        {
            for (int i = 0; i < _all.Count; i++)
            {
                IniReference r = _all[i];
                AddTo(_outgoing, MapKey(r.SourceFile, r.Source), r);
                AddTo(_incoming, MapKey(r.TargetFile, r.Target), r);
            }
            SortAll(_outgoing, false);
            SortAll(_incoming, true);
        }

        private static void AddTo(Dictionary<string, List<IniReference>> map, string key, IniReference r)
        {
            List<IniReference> list;
            if (!map.TryGetValue(key, out list))
            {
                list = new List<IniReference>();
                map[key] = list;
            }
            list.Add(r);
        }

        private static void SortAll(Dictionary<string, List<IniReference>> map, bool incoming)
        {
            foreach (KeyValuePair<string, List<IniReference>> pair in map)
                SortList(pair.Value, incoming);
        }

        private static void SortList(List<IniReference> list, bool incoming)
        {
            if (list == null || list.Count < 2) return;
            list.Sort(delegate(IniReference a, IniReference b)
            {
                int c = incoming
                    ? string.Compare(a.Source, b.Source, StringComparison.OrdinalIgnoreCase)
                    : string.Compare(a.Target, b.Target, StringComparison.OrdinalIgnoreCase);
                if (c != 0) return c;
                c = string.Compare(a.Field, b.Field, StringComparison.OrdinalIgnoreCase);
                if (c != 0) return c;
                c = string.Compare(a.SourceFile, b.SourceFile, StringComparison.OrdinalIgnoreCase);
                if (c != 0) return c;
                return string.Compare(a.Target, b.Target, StringComparison.OrdinalIgnoreCase);
            });
        }

        // ================= 查询 =================

        /// <summary>该段字段指向的段（按目标段名字母序）。file 可为 rulesmo/artmo/rulesmo.ini；空=两文档合并。</summary>
        public List<IniReference> Outgoing(string file, string section)
        {
            return Query(_outgoing, file, section, false);
        }

        /// <summary>指向该段的引用（按来源段名字母序）。file 可为 rulesmo/artmo/rulesmo.ini；空=两文档合并。</summary>
        public List<IniReference> Incoming(string file, string section)
        {
            return Query(_incoming, file, section, true);
        }

        private static List<IniReference> Query(Dictionary<string, List<IniReference>> map,
            string file, string section, bool incoming)
        {
            List<IniReference> result = new List<IniReference>();
            if (map == null || string.IsNullOrEmpty(section)) return result;
            string sec = section.Trim();
            if (sec.Length == 0) return result;
            string f = NormalizeFile(file);
            if (f.Length > 0)
            {
                List<IniReference> list;
                if (map.TryGetValue(MapKey(f, sec), out list)) result.AddRange(list);
                return result;
            }
            List<IniReference> a;
            if (map.TryGetValue(MapKey(RulesFile, sec), out a)) result.AddRange(a);
            List<IniReference> b;
            if (map.TryGetValue(MapKey(ArtFile, sec), out b)) result.AddRange(b);
            if (result.Count > 1) SortList(result, incoming);
            return result;
        }

        // ================= 工具 =================

        private static string MapKey(string file, string section)
        {
            return file + "\u0001" + section.ToLowerInvariant();
        }

        /// <summary>文件标识规整："rulesmo.ini"/"RULESMO"/"rulesmo" → "rulesmo"；"artmo.ini" → "artmo"；空→""。</summary>
        public static string NormalizeFile(string file)
        {
            if (string.IsNullOrEmpty(file)) return "";
            string t = file.Trim().ToLowerInvariant();
            if (t.Length == 0) return "";
            if (t.IndexOf("artmo", StringComparison.Ordinal) >= 0) return ArtFile;
            if (t.IndexOf("rulesmo", StringComparison.Ordinal) >= 0) return RulesFile;
            return t;
        }

        /// <summary>文档中是否存在同名段；存在则返回文档里的实际段名，否则 null。</summary>
        private static string FindSectionName(IniDocument doc, string name)
        {
            if (doc == null || doc.SectionsByName == null || name == null) return null;
            string key = name.Trim().ToLowerInvariant();
            if (key.Length == 0) return null;
            List<IniSection> list;
            if (!doc.SectionsByName.TryGetValue(key, out list)) return null;
            if (list == null || list.Count == 0) return null;
            return list[0].Name;
        }

        /// <summary>取键行 '=' 之后、';' 注释之前的值部分。</summary>
        private static string ValuePart(string raw)
        {
            if (raw == null) return "";
            int eq = raw.IndexOf('=');
            if (eq < 0) return "";
            string v = raw.Substring(eq + 1);
            int ci = v.IndexOf(';');
            if (ci >= 0) v = v.Substring(0, ci);
            return v.Trim();
        }

        /// <summary>去掉 token 两侧空白、引号与括号残字符。</summary>
        private static string CleanToken(string token)
        {
            if (token == null) return "";
            string t = token.Trim();
            t = t.Trim('"', '\'', '(', ')', ' ', '\t');
            return t;
        }

        /// <summary>是否为明显的数值 token（纯数字 / 小数 / 百分数；不含字母）。</summary>
        private static bool IsNumericToken(string token)
        {
            if (string.IsNullOrEmpty(token)) return false;
            bool hasDigit = false;
            for (int i = 0; i < token.Length; i++)
            {
                char c = token[i];
                if (c >= '0' && c <= '9')
                {
                    hasDigit = true;
                    continue;
                }
                if (c == '.' || c == '%' || c == '-' || c == '+') continue;
                return false;
            }
            return hasDigit;
        }
    }
}
