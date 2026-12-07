// Knowledge.cs —— 内置知识库（sections.tsv / fields.tsv 嵌入资源）读取与检索（C# 5 语法）
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Text;

namespace IniTools
{
    /// <summary>一个 ini 段的元信息（来自 gen/sections.tsv）。</summary>
    public class SectionInfo
    {
        public string File;    // rulesmo / artmo
        public string Type;    // building/infantry/vehicle/aircraft/weapon/projectile/warhead/superweapon/animation/art/global/other
        public string Name;    // 段名
        public string CnName;  // 中文显示名
        public string EnName;  // 英文名
        public string Label;   // UIName= 的原始 label
        public int Line;       // 段头行号（1 基，仅供参考）

        public string TypeCn
        {
            get { return KnowledgeBase.TypeToCn(Type); }
        }
    }

    /// <summary>字段词典条目（来自 gen/fields.tsv）。</summary>
    public class FieldInfo
    {
        public string Scope;    // unit/weapon/projectile/warhead/sw/particle/art/register
        public string Key;      // 字段名
        public string Desc;     // 说明原文
        public string Ref;      // 参考值片段（展示辅助）
        public string Chapter;  // 所属章节标题
        public string DefaultValue;  // 缺省值（fields.tsv 第 6 列，v2 增补）；旧 5 列数据时为 ""
        public string OnlyTypes;     // v3：限定适用的段类型，逗号分隔小写（fields.tsv 第 7 列）；空=不限
        public string ExcludeTypes;  // v3：排除的段类型，逗号分隔小写（fields.tsv 第 8 列）；空=不排除
        public bool RequiresJumpjet; // v4：仅飞行单位（JumpJet=yes）可用（fields.tsv 第 9 列 == "1"）
        public string Required;      // v7：必填规则（always/aircraft/ammo!=none）；空=非必填（第 10 列）
        public string RequiredNote;  // v7：必填说明（第 11 列）

        /// <summary>
        /// v3：该字段是否适用于指定段类型（SPEC_V3 §2）。
        /// 规则：空/未知类型视为 true（无法判断时不排除）；OnlyTypes 非空时该类型必须在列表中；
        /// ExcludeTypes 包含该类型时 false；否则 true。
        /// </summary>
        public bool IsApplicable(string sectionType)
        {
            string t = sectionType == null ? "" : sectionType.Trim().ToLowerInvariant();
            if (t.Length == 0) return true;
            if (!KnowledgeBase.IsKnownType(t)) return true;
            if (OnlyTypes != null && OnlyTypes.Trim().Length > 0)
            {
                if (!ContainsType(OnlyTypes, t)) return false;
            }
            if (ExcludeTypes != null && ExcludeTypes.Trim().Length > 0)
            {
                if (ContainsType(ExcludeTypes, t)) return false;
            }
            return true;
        }

        /// <summary>逗号分隔的类型列表（不区分大小写、允许空格）是否包含 type。</summary>
        private static bool ContainsType(string list, string type)
        {
            if (string.IsNullOrEmpty(list)) return false;
            string[] parts = list.Split(',');
            for (int i = 0; i < parts.Length; i++)
            {
                string p = parts[i] == null ? "" : parts[i].Trim().ToLowerInvariant();
                if (p.Length > 0 && p == type) return true;
            }
            return false;
        }

        public string ScopeCn
        {
            get { return KnowledgeBase.ScopeToCn(Scope); }
        }
    }

    /// <summary>
    /// v4：字段说明补丁（用户在补丁文件里维护的一行覆盖）。
    /// 空字符串 = 不覆盖内置值；特殊标记 "&lt;空&gt;" = 显式清空该列。
    /// </summary>
    public class FieldPatch
    {
        public string Scope;
        public string Key;
        public string Desc;              // 空=不覆盖；<空>=清空
        public string Default;           // 同上（对应 FieldInfo.DefaultValue）
        public string Chapter;           // 同上
        public string OnlyTypes;         // 同上
        public string ExcludeTypes;      // 同上
        public string RequiresJumpjet;   // "1"/"0"/""=不覆盖；<空>=清空（false）
        public string Required;          // v7：必填规则，同上语义（always/aircraft/ammo!=none）
        public string RequiredNote;      // v7：必填说明，同上语义
    }

    /// <summary>知识库：段索引 + 字段词典，支持中英文/注册名检索。</summary>
    public class KnowledgeBase
    {
        /// <summary>v4：补丁列"显式清空"标记（写在补丁文件里表示把该列清空）。</summary>
        public const string EmptyCell = "<空>";

        /// <summary>v7：fields.tsv / 补丁文件 / 导出 TSV 的统一表头（11 列）。</summary>
        public const string TsvHeader =
            "scope\tkey\tdesc\tref\tchapter\tdefault\tonly_types\texclude_types\trequires_jumpjet\trequired\trequired_note";

        public int SectionCount;
        public int FieldCount;
        public List<SectionInfo> Sections = new List<SectionInfo>();
        public List<FieldInfo> Fields = new List<FieldInfo>();

        /// <summary>v4：补丁文件路径（可为 ""；由 UI 传入，SavePatches 写盘目标）。</summary>
        public string PatchPath = "";

        // ---- v4 补丁机制内部状态 ----
        // 内置字段快照（Load 时的 fields.tsv 原值，供 RemovePatch 恢复 / ImportAllTsv 求差）
        private List<FieldInfo> _builtInFields = new List<FieldInfo>();
        private Dictionary<string, FieldInfo> _builtInIndex =
            new Dictionary<string, FieldInfo>(StringComparer.OrdinalIgnoreCase);
        // 当前生效的补丁：按插入顺序保存 + 按 (scope,key) 快查
        private List<FieldPatch> _patchOrder = new List<FieldPatch>();
        private Dictionary<string, FieldPatch> _patchMap =
            new Dictionary<string, FieldPatch>(StringComparer.OrdinalIgnoreCase);
        // 合并后字段的 (scope,key) 索引
        private Dictionary<string, FieldInfo> _fieldIndex =
            new Dictionary<string, FieldInfo>(StringComparer.OrdinalIgnoreCase);

        private Dictionary<string, List<FieldInfo>> _fieldByKey =
            new Dictionary<string, List<FieldInfo>>(StringComparer.OrdinalIgnoreCase);

        // ================= 类型中文名 =================

        public static string TypeToCn(string type)
        {
            if (string.IsNullOrEmpty(type)) return "其他";
            switch (type.Trim().ToLowerInvariant())
            {
                case "building": return "建筑";
                case "infantry": return "步兵";
                case "vehicle": return "载具";
                case "aircraft": return "飞行器";
                case "weapon": return "武器";
                case "projectile": return "抛射体";
                case "warhead": return "弹头";
                case "superweapon": return "超级武器";
                case "animation": return "动画";
                case "art": return "模型";
                case "global": return "全局";
                case "other": return "其他";
                default: return "其他";
            }
        }

        public static string ScopeToCn(string scope)
        {
            if (string.IsNullOrEmpty(scope)) return "其他";
            switch (scope.Trim().ToLowerInvariant())
            {
                case "unit": return "单位 / 建筑";
                case "weapon": return "武器";
                case "projectile": return "抛射体";
                case "warhead": return "弹头";
                case "sw": return "超级武器";
                case "particle": return "粒子";
                case "art": return "动画 / 模型";
                case "register": return "注册表";
                default: return scope;
            }
        }

        /// <summary>中文类型名 → 类型 id（供 typeFilter 同时接受中文）。</summary>
        public static string CnToType(string cn)
        {
            if (string.IsNullOrEmpty(cn)) return "";
            switch (cn.Trim())
            {
                case "建筑": return "building";
                case "步兵": return "infantry";
                case "载具": return "vehicle";
                case "飞行器": return "aircraft";
                case "武器": return "weapon";
                case "抛射体": return "projectile";
                case "弹头": return "warhead";
                case "超级武器": return "superweapon";
                case "动画": return "animation";
                case "模型": return "art";
                case "全局": return "global";
                case "其他": return "other";
                default: return "";
            }
        }

        // ================= 加载 =================

        /// <summary>从嵌入资源 sections.tsv / fields.tsv 加载（不加载补丁）；资源缺失时抛出明确的错误。</summary>
        public static KnowledgeBase Load()
        {
            return LoadInternal("");
        }

        /// <summary>
        /// v4：加载内置数据并合并补丁文件（文件不存在则忽略，不报错）。
        /// patchPath 会记录到 PatchPath，供后续 SavePatches 写回。
        /// </summary>
        public static KnowledgeBase Load(string patchPath)
        {
            return LoadInternal(patchPath);
        }

        private static KnowledgeBase LoadInternal(string patchPath)
        {
            string secText = ReadEmbeddedText("sections.tsv");
            string fieldText = ReadEmbeddedText("fields.tsv");
            if (secText == null || fieldText == null)
            {
                string missing = (secText == null ? "sections.tsv " : "") + (fieldText == null ? "fields.tsv" : "");
                throw new InvalidOperationException(
                    "知识库资源缺失（" + missing.Trim() + "）：编译时需加 /resource:gen\\sections.tsv,sections.tsv " +
                    "/resource:gen\\fields.tsv,fields.tsv，且 gen 目录下已由 kb-data 生成这两个 TSV。");
            }
            KnowledgeBase kb = new KnowledgeBase();
            kb.ParseSections(secText);
            kb.ParseFields(fieldText);
            kb.SectionCount = kb.Sections.Count;
            kb.FieldCount = kb.Fields.Count;
            kb.PatchPath = patchPath == null ? "" : patchPath.Trim();
            kb.LoadPatchFile();
            return kb;
        }

        private static string ReadEmbeddedText(string suffix)
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            Stream s = null;
            try { s = asm.GetManifestResourceStream(suffix); }
            catch (Exception) { s = null; }
            if (s == null)
            {
                string[] names = asm.GetManifestResourceNames();
                for (int i = 0; i < names.Length; i++)
                {
                    string n = names[i];
                    if (n.EndsWith(suffix, StringComparison.OrdinalIgnoreCase) ||
                        n.EndsWith("." + suffix, StringComparison.OrdinalIgnoreCase))
                    {
                        s = asm.GetManifestResourceStream(n);
                        if (s != null) break;
                    }
                }
            }
            if (s == null) return null;
            using (StreamReader sr = new StreamReader(s, new UTF8Encoding(false), true))
            {
                return sr.ReadToEnd();
            }
        }

        private void ParseSections(string text)
        {
            string[] lines = SplitTsvLines(text);
            for (int i = 0; i < lines.Length; i++)
            {
                if (i == 0) continue;              // 表头
                string line = lines[i];
                if (line == null || line.Length == 0) continue;
                string[] c = line.Split('\t');
                SectionInfo si = new SectionInfo();
                si.File = GetCol(c, 0);
                si.Type = GetCol(c, 1);
                si.Name = GetCol(c, 2);
                si.CnName = GetCol(c, 3);
                si.EnName = GetCol(c, 4);
                si.Label = GetCol(c, 5);
                si.Line = ParseInt(GetCol(c, 6));
                if (si.Name.Length == 0) continue;
                Sections.Add(si);
            }
        }

        private void ParseFields(string text)
        {
            string[] lines = SplitTsvLines(text);
            for (int i = 0; i < lines.Length; i++)
            {
                if (i == 0) continue;
                string line = lines[i];
                if (line == null || line.Length == 0) continue;
                string[] c = line.Split('\t');
                FieldInfo fi = new FieldInfo();
                fi.Scope = GetCol(c, 0);
                fi.Key = GetCol(c, 1);
                fi.Desc = GetCol(c, 2);
                fi.Ref = GetCol(c, 3);
                fi.Chapter = GetCol(c, 4);
                // v2：第 6 列缺省值；GetCol 对越界列返回 ""，因此旧 5 列 fields.tsv 天然向后兼容
                fi.DefaultValue = GetCol(c, 5);
                // v3：第 7/8 列 only_types / exclude_types；旧 6 列数据时为空（不限制），同样向后兼容
                fi.OnlyTypes = GetCol(c, 6);
                fi.ExcludeTypes = GetCol(c, 7);
                // v4：第 9 列 requires_jumpjet；旧 6/8 列数据时 GetCol 返回 ""，即 false，不崩
                fi.RequiresJumpjet = IsTrueCell(GetCol(c, 8));
                // v7：第 10/11 列 required / required_note；旧 9 列数据时为空（非必填），向后兼容
                fi.Required = GetCol(c, 9);
                fi.RequiredNote = GetCol(c, 10);
                if (fi.Key.Length == 0) continue;
                _builtInFields.Add(fi);        // 内置快照（供 RemovePatch 恢复 / ImportAllTsv 求差）
                Fields.Add(CloneField(fi));    // 当前生效副本（补丁在此基础上覆盖）
            }
            BuildBuiltInIndex();
            RebuildIndexes();
        }

        private static string[] SplitTsvLines(string text)
        {
            if (text == null) return new string[0];
            if (text.Length > 0 && text[0] == '\uFEFF') text = text.Substring(1);
            return text.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
        }

        private static string GetCol(string[] c, int i)
        {
            if (c == null || i >= c.Length || c[i] == null) return "";
            return c[i].Trim();
        }

        private static int ParseInt(string s)
        {
            int v;
            if (int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out v)) return v;
            return 0;
        }

        // ================= v4：字段说明补丁（override）机制 =================

        /// <summary>该 (scope,key) 是否被补丁覆盖/新增。</summary>
        public bool IsOverridden(string scope, string key)
        {
            if (string.IsNullOrEmpty(key)) return false;
            return _patchMap.ContainsKey(PatchKey(ResolveScope(scope, key), key));
        }

        /// <summary>取该 (scope,key) 的补丁（副本）；无则 null。</summary>
        public FieldPatch GetPatch(string scope, string key)
        {
            if (string.IsNullOrEmpty(key)) return null;
            FieldPatch p;
            if (_patchMap.TryGetValue(PatchKey(ResolveScope(scope, key), key), out p)) return ClonePatch(p);
            return null;
        }

        /// <summary>
        /// v4：应用一条补丁（内存生效，不写盘）：覆盖内置字段或新增一个字段，然后重建索引。
        /// 空的列=不覆盖；"&lt;空&gt;"=显式清空该列。新字段必须给 scope/key。
        /// </summary>
        public void ApplyPatch(FieldPatch p)
        {
            if (p == null) return;
            string scope = p.Scope == null ? "" : p.Scope.Trim();
            string key = p.Key == null ? "" : p.Key.Trim();
            if (key.Length == 0) throw new ArgumentException("补丁缺少字段名（Key）");
            if (scope.Length == 0) scope = ResolveScope("", key);
            if (scope.Length == 0) throw new ArgumentException("补丁缺少作用域（Scope）：新增字段必须指定 scope");

            FieldPatch normalized = NormalizePatch(p, scope, key);
            string pk = PatchKey(scope, key);
            FieldPatch exist;
            if (_patchMap.TryGetValue(pk, out exist))
            {
                int at = _patchOrder.IndexOf(exist);
                if (at >= 0) _patchOrder[at] = normalized;
                else _patchOrder.Add(normalized);
            }
            else
            {
                _patchOrder.Add(normalized);
            }
            _patchMap[pk] = normalized;

            FieldInfo builtIn = FindBuiltInField(scope, key);
            FieldInfo merged;
            if (builtIn != null)
            {
                merged = MergeField(builtIn, normalized);
            }
            else
            {
                FieldInfo baseInfo = new FieldInfo();
                baseInfo.Scope = scope;
                baseInfo.Key = key;
                baseInfo.Desc = "";
                baseInfo.Ref = "";
                baseInfo.Chapter = "";
                baseInfo.DefaultValue = "";
                baseInfo.OnlyTypes = "";
                baseInfo.ExcludeTypes = "";
                baseInfo.RequiresJumpjet = false;
                merged = MergeField(baseInfo, normalized);
                merged.Scope = scope;
                merged.Key = key;
            }

            FieldInfo live = FindLiveField(scope, key);
            if (live != null) CopyField(live, merged);
            else Fields.Add(merged);
            RebuildIndexes();
        }

        /// <summary>v4：移除该 (scope,key) 的补丁并恢复内置值；若是补丁新增的字段则从 Fields 中删除。</summary>
        public void RemovePatch(string scope, string key)
        {
            if (string.IsNullOrEmpty(key)) return;
            string pk = PatchKey(ResolveScope(scope, key), key);
            FieldPatch old;
            if (!_patchMap.TryGetValue(pk, out old)) return;
            _patchMap.Remove(pk);
            _patchOrder.Remove(old);

            FieldInfo live = FindLiveField(scope, key);
            FieldInfo builtIn = FindBuiltInField(scope, key);
            if (builtIn != null)
            {
                if (live == null) Fields.Add(CloneField(builtIn));
                else CopyField(live, builtIn);
            }
            else if (live != null)
            {
                Fields.Remove(live);
            }
            RebuildIndexes();
        }

        /// <summary>v7：把当前全部补丁写盘（UTF-8 无 BOM、11 列、LF、含表头；目录不存在则创建）。</summary>
        public void SavePatches()
        {
            if (string.IsNullOrEmpty(PatchPath))
                throw new InvalidOperationException("未指定补丁文件路径（PatchPath 为空）");
            string dir = Path.GetDirectoryName(PatchPath);
            if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
            StringBuilder sb = new StringBuilder();
            sb.Append(TsvHeader);
            sb.Append('\n');
            for (int i = 0; i < _patchOrder.Count; i++)
            {
                FieldPatch p = _patchOrder[i];
                sb.Append(JoinTsvRow(new string[] {
                    p.Scope, p.Key, p.Desc, "", p.Chapter, p.Default,
                    p.OnlyTypes, p.ExcludeTypes, p.RequiresJumpjet == null ? "" : p.RequiresJumpjet,
                    p.Required == null ? "" : p.Required,
                    p.RequiredNote == null ? "" : p.RequiredNote }));
                sb.Append('\n');
            }
            File.WriteAllText(PatchPath, sb.ToString(), new UTF8Encoding(false));
        }

        /// <summary>v7：导出当前合并后的知识库为 11 列 TSV 文本（含表头，供 Excel 编辑后回灌）。</summary>
        public string ExportAllTsv()
        {
            StringBuilder sb = new StringBuilder();
            sb.Append(TsvHeader);
            sb.Append('\n');
            for (int i = 0; i < Fields.Count; i++)
            {
                FieldInfo f = Fields[i];
                sb.Append(JoinTsvRow(new string[] {
                    f.Scope, f.Key, f.Desc, f.Ref, f.Chapter, f.DefaultValue,
                    f.OnlyTypes, f.ExcludeTypes, f.RequiresJumpjet ? "1" : "",
                    f.Required == null ? "" : f.Required,
                    f.RequiredNote == null ? "" : f.RequiredNote }));
                sb.Append('\n');
            }
            return sb.ToString();
        }

        /// <summary>
        /// v7：导入整表 TSV：解析后与内置数据求差，只把与内置不同的行写为补丁（替换现有补丁集）。
        /// 表头可选，列按 scope/key/desc/ref/chapter/default/only_types/exclude_types/requires_jumpjet/
        /// required/required_note 解析；旧 9 列文件的 rows 同样能读（缺的列按空处理）。
        /// </summary>
        public void ImportAllTsv(string tsvText)
        {
            Dictionary<string, int> colMap;
            List<string[]> rows = ParseTsvRows(tsvText, out colMap);
            List<FieldPatch> newPatches = new List<FieldPatch>();
            for (int i = 0; i < rows.Count; i++)
            {
                string[] cells = rows[i];
                string scope = ColCell(cells, colMap, "scope");
                string key = ColCell(cells, colMap, "key");
                if (scope.Length == 0 || key.Length == 0) continue;
                FieldInfo builtIn = FindBuiltInField(scope, key);
                FieldPatch p = BuildPatchFromRow(scope, key, cells, colMap, builtIn);
                if (p != null) newPatches.Add(p);
            }
            ResetAllPatches();
            for (int i = 0; i < newPatches.Count; i++) ApplyPatch(newPatches[i]);
        }

        // ---------- 补丁机制内部实现 ----------

        private static string PatchKey(string scope, string key)
        {
            string s = scope == null ? "" : scope.Trim().ToLowerInvariant();
            string k = key == null ? "" : key.Trim().ToLowerInvariant();
            return s + "\u0001" + k;
        }

        private static FieldInfo CloneField(FieldInfo src)
        {
            FieldInfo f = new FieldInfo();
            CopyField(f, src);
            return f;
        }

        private static void CopyField(FieldInfo dst, FieldInfo src)
        {
            dst.Scope = src.Scope;
            dst.Key = src.Key;
            dst.Desc = src.Desc;
            dst.Ref = src.Ref;
            dst.Chapter = src.Chapter;
            dst.DefaultValue = src.DefaultValue;
            dst.OnlyTypes = src.OnlyTypes;
            dst.ExcludeTypes = src.ExcludeTypes;
            dst.RequiresJumpjet = src.RequiresJumpjet;
            dst.Required = src.Required;
            dst.RequiredNote = src.RequiredNote;
        }

        private static FieldPatch ClonePatch(FieldPatch p)
        {
            FieldPatch q = new FieldPatch();
            q.Scope = p.Scope;
            q.Key = p.Key;
            q.Desc = p.Desc;
            q.Default = p.Default;
            q.Chapter = p.Chapter;
            q.OnlyTypes = p.OnlyTypes;
            q.ExcludeTypes = p.ExcludeTypes;
            q.RequiresJumpjet = p.RequiresJumpjet;
            q.Required = p.Required;
            q.RequiredNote = p.RequiredNote;
            return q;
        }

        private static FieldPatch NormalizePatch(FieldPatch p, string scope, string key)
        {
            FieldPatch q = new FieldPatch();
            q.Scope = scope;
            q.Key = key;
            q.Desc = Nz(p.Desc);
            q.Default = Nz(p.Default);
            q.Chapter = Nz(p.Chapter);
            q.OnlyTypes = Nz(p.OnlyTypes);
            q.ExcludeTypes = Nz(p.ExcludeTypes);
            q.RequiresJumpjet = NormalizeRequires(p.RequiresJumpjet);
            q.Required = Nz(p.Required);
            q.RequiredNote = Nz(p.RequiredNote);
            return q;
        }

        private static string Nz(string s)
        {
            return s == null ? "" : s;
        }

        /// <summary>把补丁里的 requires 值规整为 ""/"1"/"0"/"&lt;空&gt;"。</summary>
        private static string NormalizeRequires(string s)
        {
            if (s == null) return "";
            string t = s.Trim();
            if (t.Length == 0) return "";
            if (t == EmptyCell) return EmptyCell;
            if (IsTrueCell(t)) return "1";
            if (IsFalseCell(t)) return "0";
            return "";
        }

        private void BuildBuiltInIndex()
        {
            _builtInIndex = new Dictionary<string, FieldInfo>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < _builtInFields.Count; i++)
            {
                FieldInfo f = _builtInFields[i];
                string pk = PatchKey(f.Scope, f.Key);
                if (!_builtInIndex.ContainsKey(pk)) _builtInIndex[pk] = f;
            }
        }

        private void RebuildIndexes()
        {
            _fieldIndex = new Dictionary<string, FieldInfo>(StringComparer.OrdinalIgnoreCase);
            _fieldByKey = new Dictionary<string, List<FieldInfo>>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < Fields.Count; i++)
            {
                FieldInfo f = Fields[i];
                if (f == null || f.Key == null) continue;
                string pk = PatchKey(f.Scope, f.Key);
                if (!_fieldIndex.ContainsKey(pk)) _fieldIndex[pk] = f;
                List<FieldInfo> list;
                if (!_fieldByKey.TryGetValue(f.Key, out list))
                {
                    list = new List<FieldInfo>();
                    _fieldByKey[f.Key] = list;
                }
                list.Add(f);
            }
            FieldCount = Fields.Count;
        }

        private FieldInfo FindLiveField(string scope, string key)
        {
            FieldInfo f;
            if (_fieldIndex.TryGetValue(PatchKey(scope, key), out f)) return f;
            return null;
        }

        private FieldInfo FindBuiltInField(string scope, string key)
        {
            if (string.IsNullOrEmpty(key)) return null;
            FieldInfo f;
            if (_builtInIndex.TryGetValue(PatchKey(scope, key), out f)) return f;
            return null;
        }

        /// <summary>按 key 在内置字段中找第一条（scope 未知时的回退，如 global/other 段）。</summary>
        private FieldInfo FindBuiltInByKey(string key)
        {
            if (string.IsNullOrEmpty(key)) return null;
            for (int i = 0; i < _builtInFields.Count; i++)
            {
                FieldInfo f = _builtInFields[i];
                if (string.Equals(f.Key, key.Trim(), StringComparison.OrdinalIgnoreCase)) return f;
            }
            return null;
        }

        /// <summary>scope 为空时尝试用内置字段推断（UI 对 global/other 段可能传空 scope）。</summary>
        private string ResolveScope(string scope, string key)
        {
            string s = scope == null ? "" : scope.Trim();
            if (s.Length > 0) return s;
            FieldInfo b = FindBuiltInByKey(key);
            return b == null ? "" : b.Scope;
        }

        /// <summary>补丁列与内置值合并：空=不覆盖；&lt;空&gt;=清空；否则取补丁值。</summary>
        private static string MergeCell(string builtIn, string patch)
        {
            string b = builtIn == null ? "" : builtIn;
            if (patch == null || patch.Length == 0) return b;
            if (patch == EmptyCell) return "";
            return patch;
        }

        private static FieldInfo MergeField(FieldInfo builtIn, FieldPatch p)
        {
            FieldInfo f = CloneField(builtIn);
            if (p != null)
            {
                f.Desc = MergeCell(builtIn.Desc, p.Desc);
                f.DefaultValue = MergeCell(builtIn.DefaultValue, p.Default);
                f.Chapter = MergeCell(builtIn.Chapter, p.Chapter);
                f.OnlyTypes = MergeCell(builtIn.OnlyTypes, p.OnlyTypes);
                f.ExcludeTypes = MergeCell(builtIn.ExcludeTypes, p.ExcludeTypes);
                f.Required = MergeCell(builtIn.Required, p.Required);
                f.RequiredNote = MergeCell(builtIn.RequiredNote, p.RequiredNote);
                if (p.RequiresJumpjet != null && p.RequiresJumpjet.Length > 0)
                {
                    if (p.RequiresJumpjet == EmptyCell) f.RequiresJumpjet = false;
                    else f.RequiresJumpjet = IsTrueCell(p.RequiresJumpjet);
                }
            }
            return f;
        }

        private void ResetAllPatches()
        {
            _patchOrder.Clear();
            _patchMap.Clear();
            Fields = new List<FieldInfo>();
            for (int i = 0; i < _builtInFields.Count; i++) Fields.Add(CloneField(_builtInFields[i]));
            RebuildIndexes();
        }

        private static bool IsFalseCell(string s)
        {
            if (string.IsNullOrEmpty(s)) return false;
            string t = s.Trim();
            return t == "0" || t.Equals("false", StringComparison.OrdinalIgnoreCase) ||
                   t.Equals("no", StringComparison.OrdinalIgnoreCase) || t == "否";
        }

        private static bool IsTrueCell(string s)
        {
            if (string.IsNullOrEmpty(s)) return false;
            string t = s.Trim();
            return t == "1" || t.Equals("true", StringComparison.OrdinalIgnoreCase) ||
                   t.Equals("yes", StringComparison.OrdinalIgnoreCase) || t == "是";
        }

        private void LoadPatchFile()
        {
            if (string.IsNullOrEmpty(PatchPath) || !File.Exists(PatchPath)) return;
            string text;
            try { text = File.ReadAllText(PatchPath, new UTF8Encoding(false)); }
            catch (IOException) { return; }
            catch (UnauthorizedAccessException) { return; }
            Dictionary<string, int> colMap;
            List<string[]> rows = ParseTsvRows(text, out colMap);
            for (int i = 0; i < rows.Count; i++)
            {
                string[] cells = rows[i];
                string scope = ColCell(cells, colMap, "scope");
                string key = ColCell(cells, colMap, "key");
                if (scope.Length == 0 || key.Length == 0) continue;
                FieldPatch p = new FieldPatch();
                p.Scope = scope;
                p.Key = key;
                p.Desc = ColCell(cells, colMap, "desc");
                p.Default = ColCell(cells, colMap, "default");
                p.Chapter = ColCell(cells, colMap, "chapter");
                p.OnlyTypes = ColCell(cells, colMap, "only_types");
                p.ExcludeTypes = ColCell(cells, colMap, "exclude_types");
                p.RequiresJumpjet = ColCell(cells, colMap, "requires_jumpjet");
                p.Required = ColCell(cells, colMap, "required");
                p.RequiredNote = ColCell(cells, colMap, "required_note");
                ApplyPatch(p);
            }
        }

        private static FieldPatch BuildPatchFromRow(string scope, string key, string[] cells,
            Dictionary<string, int> colMap, FieldInfo builtIn)
        {
            // 只有源表确实含该列才参与求差，避免用旧格式表（如 9 列/8 列导出）把新列清空。
            bool hasDesc = HasColumn(colMap, "desc");
            bool hasDefault = HasColumn(colMap, "default");
            bool hasChapter = HasColumn(colMap, "chapter");
            bool hasOnly = HasColumn(colMap, "only_types");
            bool hasExclude = HasColumn(colMap, "exclude_types");
            bool hasReq = HasColumn(colMap, "requires_jumpjet");
            bool hasRequired = HasColumn(colMap, "required");
            bool hasRequiredNote = HasColumn(colMap, "required_note");

            string desc = ColCell(cells, colMap, "desc");
            string def = ColCell(cells, colMap, "default");
            string chapter = ColCell(cells, colMap, "chapter");
            string only = ColCell(cells, colMap, "only_types");
            string excl = ColCell(cells, colMap, "exclude_types");
            string reqCell = ColCell(cells, colMap, "requires_jumpjet");
            string reqd = ColCell(cells, colMap, "required");
            string reqdNote = ColCell(cells, colMap, "required_note");

            FieldPatch p = new FieldPatch();
            p.Scope = scope;
            p.Key = key;
            if (builtIn == null)
            {
                p.Desc = hasDesc ? desc : "";
                p.Default = hasDefault ? def : "";
                p.Chapter = hasChapter ? chapter : "";
                p.OnlyTypes = hasOnly ? only : "";
                p.ExcludeTypes = hasExclude ? excl : "";
                p.RequiresJumpjet = hasReq && IsTrueCell(reqCell) ? "1" : "";
                p.Required = hasRequired ? reqd : "";
                p.RequiredNote = hasRequiredNote ? reqdNote : "";
                if (IsPatchEmpty(p)) return null;
                return p;
            }
            p.Desc = hasDesc ? DiffCell(builtIn.Desc, desc) : "";
            p.Default = hasDefault ? DiffCell(builtIn.DefaultValue, def) : "";
            p.Chapter = hasChapter ? DiffCell(builtIn.Chapter, chapter) : "";
            p.OnlyTypes = hasOnly ? DiffCell(builtIn.OnlyTypes, only) : "";
            p.ExcludeTypes = hasExclude ? DiffCell(builtIn.ExcludeTypes, excl) : "";
            p.Required = hasRequired ? DiffCell(builtIn.Required, reqd) : "";
            p.RequiredNote = hasRequiredNote ? DiffCell(builtIn.RequiredNote, reqdNote) : "";
            if (hasReq)
            {
                bool req = IsTrueCell(reqCell);
                p.RequiresJumpjet = req == builtIn.RequiresJumpjet ? "" : (req ? "1" : "0");
            }
            else
            {
                p.RequiresJumpjet = "";
            }
            if (IsPatchEmpty(p)) return null;
            return p;
        }

        private static bool HasColumn(Dictionary<string, int> colMap, string name)
        {
            if (colMap == null || name == null) return false;
            return colMap.ContainsKey(name);
        }

        /// <summary>导入值与内置值求差：相同→""（不用覆盖）；内置有值而导入为空→&lt;空&gt;（显式清空）。</summary>
        private static string DiffCell(string builtIn, string imported)
        {
            string b = builtIn == null ? "" : builtIn;
            string v = imported == null ? "" : imported;
            if (v == b) return "";
            if (v.Length == 0) return EmptyCell;
            return v;
        }

        private static bool IsPatchEmpty(FieldPatch p)
        {
            return Nz(p.Desc).Length == 0 && Nz(p.Default).Length == 0 && Nz(p.Chapter).Length == 0 &&
                   Nz(p.OnlyTypes).Length == 0 && Nz(p.ExcludeTypes).Length == 0 &&
                   Nz(p.RequiresJumpjet).Length == 0 &&
                   Nz(p.Required).Length == 0 && Nz(p.RequiredNote).Length == 0;
        }

        /// <summary>解析 TSV 文本为行数组；有表头时按列名映射，无表头时按 fields.tsv 固定顺序。</summary>
        private static List<string[]> ParseTsvRows(string text, out Dictionary<string, int> colMap)
        {
            colMap = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
            List<string[]> rows = new List<string[]>();
            if (string.IsNullOrEmpty(text)) return rows;
            if (text.Length > 0 && text[0] == '\uFEFF') text = text.Substring(1);
            string[] lines = text.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
            int start = 0;
            bool hasHeader = false;
            if (lines.Length > 0)
            {
                string[] first = lines[0].Split('\t');
                for (int i = 0; i < first.Length; i++)
                {
                    string h = first[i] == null ? "" : first[i].Trim().ToLowerInvariant();
                    if (h == "scope" || h == "key" || h == "desc" || h == "ref" || h == "chapter" ||
                        h == "default" || h == "only_types" || h == "exclude_types" ||
                        h == "requires_jumpjet" || h == "required" || h == "required_note")
                    {
                        hasHeader = true;
                        break;
                    }
                }
                if (hasHeader)
                {
                    for (int i = 0; i < first.Length; i++)
                    {
                        string h = first[i] == null ? "" : first[i].Trim().ToLowerInvariant();
                        if (h.Length > 0 && !colMap.ContainsKey(h)) colMap[h] = i;
                    }
                    start = 1;
                }
                else
                {
                    colMap["scope"] = 0;
                    colMap["key"] = 1;
                    colMap["desc"] = 2;
                    colMap["ref"] = 3;
                    colMap["chapter"] = 4;
                    colMap["default"] = 5;
                    colMap["only_types"] = 6;
                    colMap["exclude_types"] = 7;
                    colMap["requires_jumpjet"] = 8;
                    colMap["required"] = 9;
                    colMap["required_note"] = 10;
                }
            }
            for (int i = start; i < lines.Length; i++)
            {
                string line = lines[i];
                if (line == null || line.Trim().Length == 0) continue;
                rows.Add(line.Split('\t'));
            }
            if (!hasHeader)
            {
                // 无表头时按实际列数裁剪列映射：旧 9 列文件不会被误判为"含 required 列而清空它"。
                int maxCells = 0;
                for (int i = 0; i < rows.Count; i++)
                    if (rows[i].Length > maxCells) maxCells = rows[i].Length;
                List<string> drop = new List<string>();
                foreach (KeyValuePair<string, int> kv in colMap)
                    if (kv.Value >= maxCells) drop.Add(kv.Key);
                for (int i = 0; i < drop.Count; i++) colMap.Remove(drop[i]);
            }
            return rows;
        }

        private static string ColCell(string[] cells, Dictionary<string, int> colMap, string name)
        {
            int idx;
            if (colMap == null || !colMap.TryGetValue(name, out idx)) return "";
            if (cells == null || idx < 0 || idx >= cells.Length) return "";
            return cells[idx] == null ? "" : cells[idx].Trim();
        }

        private static string JoinTsvRow(string[] cells)
        {
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < cells.Length; i++)
            {
                if (i > 0) sb.Append('\t');
                sb.Append(TsvCell(cells[i]));
            }
            return sb.ToString();
        }

        private static string TsvCell(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            return s.Replace('\t', ' ').Replace('\r', ' ').Replace('\n', ' ');
        }

        // ================= v1.04：段名 → SectionInfo / 类型 =================

        /// <summary>
        /// v1.04（SPEC_V5 §2）：按段名查 SectionInfo，不区分大小写；先 rulesmo 后 artmo。
        /// 同名段在 rulesmo 与 artmo 都存在时优先返回 rulesmo 的；都查不到返回 null。
        /// </summary>
        public SectionInfo FindSectionInfo(string name)
        {
            if (string.IsNullOrEmpty(name) || Sections == null) return null;
            string n = name.Trim();
            if (n.Length == 0) return null;
            SectionInfo fallback = null;
            for (int i = 0; i < Sections.Count; i++)
            {
                SectionInfo s = Sections[i];
                if (s == null || s.Name == null) continue;
                if (!string.Equals(s.Name, n, StringComparison.OrdinalIgnoreCase)) continue;
                if (IsRulesmoFile(s.File)) return s;
                if (fallback == null) fallback = s;
            }
            return fallback;
        }

        /// <summary>v1.04（SPEC_V5 §2）：段名 → 类型字符串（如 vehicle / art）；查不到返回 ""。</summary>
        public string SectionType(string name)
        {
            SectionInfo s = FindSectionInfo(name);
            if (s == null || s.Type == null) return "";
            return s.Type;
        }

        /// <summary>sections.tsv 的 File 列是否为 rulesmo（"rulesmo" / "rulesmo.ini" 均识别）。</summary>
        private static bool IsRulesmoFile(string file)
        {
            if (string.IsNullOrEmpty(file)) return false;
            return file.Trim().ToLowerInvariant().IndexOf("rulesmo", StringComparison.Ordinal) >= 0;
        }

        // ================= 检索 =================

        /// <summary>搜索段：中文名/英文名/注册名/部分匹配，按评分排序；typeFilter 为 null/""/"all" 表示全部。</summary>
        public List<SectionInfo> Search(string query, string typeFilter, int maxResults)
        {
            List<SectionInfo> result = new List<SectionInfo>();
            if (Sections == null || Sections.Count == 0) return result;
            string q = query == null ? "" : query.Trim().ToLowerInvariant();
            if (maxResults <= 0) maxResults = 100;

            bool allTypes = string.IsNullOrEmpty(typeFilter) ||
                            typeFilter.Trim().Equals("all", StringComparison.OrdinalIgnoreCase);
            string tf = allTypes ? "" : typeFilter.Trim().ToLowerInvariant();
            string tfCn = allTypes ? "" : CnToType(typeFilter);

            List<KeyValuePair<int, SectionInfo>> hits = new List<KeyValuePair<int, SectionInfo>>();
            for (int i = 0; i < Sections.Count; i++)
            {
                SectionInfo sec = Sections[i];
                if (!allTypes && !TypeMatch(sec.Type, tf, tfCn)) continue;
                if (q.Length == 0)
                {
                    hits.Add(new KeyValuePair<int, SectionInfo>(0, sec));
                    continue;
                }
                int score = ScoreSection(sec, q);
                if (score > 0) hits.Add(new KeyValuePair<int, SectionInfo>(score, sec));
            }

            hits.Sort(delegate(KeyValuePair<int, SectionInfo> a, KeyValuePair<int, SectionInfo> b)
            {
                if (a.Key != b.Key) return b.Key.CompareTo(a.Key);          // 分数高的在前
                int la = a.Value.Name == null ? 0 : a.Value.Name.Length;     // 短名优先
                int lb = b.Value.Name == null ? 0 : b.Value.Name.Length;
                if (la != lb) return la.CompareTo(lb);
                return string.Compare(a.Value.Name, b.Value.Name, StringComparison.OrdinalIgnoreCase);
            });

            int take = Math.Min(maxResults, hits.Count);
            for (int i = 0; i < take; i++) result.Add(hits[i].Value);
            return result;
        }

        private static bool TypeMatch(string type, string tf, string tfCn)
        {
            if (type == null) type = "";
            if (string.Equals(type, tf, StringComparison.OrdinalIgnoreCase)) return true;
            if (tfCn.Length > 0 && string.Equals(type, tfCn, StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        private static int ScoreSection(SectionInfo sec, string q)
        {
            int best = 0;
            best = Math.Max(best, MatchScore(sec.Name, q));
            best = Math.Max(best, MatchScore(sec.CnName, q));
            best = Math.Max(best, MatchScore(sec.EnName, q));
            if (!string.IsNullOrEmpty(sec.Label))
            {
                best = Math.Max(best, MatchScore(sec.Label, q));
                if (sec.Label.StartsWith("NAME:", StringComparison.OrdinalIgnoreCase))
                    best = Math.Max(best, MatchScore(sec.Label.Substring(5), q));
            }
            return best;
        }

        /// <summary>精确 1000 / 前缀 700 / 包含 400；越短略微加分（便于短名靠前）。</summary>
        private static int MatchScore(string field, string q)
        {
            if (string.IsNullOrEmpty(field)) return 0;
            string f = field.ToLowerInvariant();
            int baseScore;
            if (f == q) baseScore = 1000;
            else if (f.StartsWith(q, StringComparison.Ordinal)) baseScore = 700;
            else if (f.IndexOf(q, StringComparison.Ordinal) >= 0) baseScore = 400;
            else return 0;
            int bonus = Math.Max(0, 60 - f.Length);
            return baseScore + bonus;
        }

        // ================= 字段词典 =================

        /// <summary>查字段：该段类型对应 scope 优先，其次其他 scope。</summary>
        public List<FieldInfo> LookupFields(string sectionType, string key)
        {
            List<FieldInfo> result = new List<FieldInfo>();
            if (string.IsNullOrEmpty(key)) return result;
            string pref = PreferredScope(sectionType);
            List<FieldInfo> all;
            if (!_fieldByKey.TryGetValue(key.Trim(), out all)) return result;
            List<FieldInfo> rest = new List<FieldInfo>();
            for (int i = 0; i < all.Count; i++)
            {
                FieldInfo f = all[i];
                if (pref.Length > 0 && string.Equals(f.Scope, pref, StringComparison.OrdinalIgnoreCase))
                    result.Add(f);
                else
                    rest.Add(f);
            }
            result.AddRange(rest);
            return result;
        }

        /// <summary>段类型 → 字段 scope 映射（fields.tsv 的 scope 取值）。</summary>
        public static string PreferredScope(string sectionType)
        {
            if (string.IsNullOrEmpty(sectionType)) return "";
            switch (sectionType.Trim().ToLowerInvariant())
            {
                case "building":
                case "infantry":
                case "vehicle":
                case "aircraft":
                case "unit": return "unit";
                case "weapon": return "weapon";
                case "projectile": return "projectile";
                case "warhead": return "warhead";
                case "superweapon":
                case "sw": return "sw";
                case "animation":
                case "art": return "art";
                case "particle": return "particle";
                case "register": return "register";
                default: return "";
            }
        }

        /// <summary>v3：是否为合法段类型（SPEC_V3 §2 的 12 种）。未知类型在 IsApplicable 中按"无法判断"处理。</summary>
        public static bool IsKnownType(string type)
        {
            if (string.IsNullOrEmpty(type)) return false;
            switch (type.Trim().ToLowerInvariant())
            {
                case "building":
                case "infantry":
                case "vehicle":
                case "aircraft":
                case "weapon":
                case "projectile":
                case "warhead":
                case "superweapon":
                case "animation":
                case "art":
                case "global":
                case "other": return true;
                default: return false;
            }
        }

        /// <summary>
        /// v3：该段类型对应 scope 的全部候选字段（SPEC_V3 §2）。
        /// 取 PreferredScope 对应 scope 的字段，按 key 不区分大小写去重（首个为准），按 key 字母序排序。
        /// </summary>
        public List<FieldInfo> CandidateFields(string sectionType)
        {
            List<FieldInfo> result = new List<FieldInfo>();
            if (Fields == null) return result;
            string scope = PreferredScope(sectionType);
            if (scope.Length == 0) return result;
            Dictionary<string, bool> seen = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < Fields.Count; i++)
            {
                FieldInfo f = Fields[i];
                if (f == null || f.Key == null) continue;
                if (!string.Equals(f.Scope, scope, StringComparison.OrdinalIgnoreCase)) continue;
                if (seen.ContainsKey(f.Key)) continue;
                seen[f.Key] = true;
                result.Add(f);
            }
            result.Sort(delegate(FieldInfo a, FieldInfo b)
            {
                int c = string.Compare(a.Key, b.Key, StringComparison.OrdinalIgnoreCase);
                if (c != 0) return c;
                return string.CompareOrdinal(a.Key, b.Key);
            });
            return result;
        }

        /// <summary>字段词典搜索：key 或 desc 包含 text（不区分大小写）。</summary>
        public List<FieldInfo> LookupFieldsLike(string text, int maxResults)
        {
            List<FieldInfo> result = new List<FieldInfo>();
            if (Fields == null) return result;
            if (maxResults <= 0) maxResults = 100;
            string q = text == null ? "" : text.Trim().ToLowerInvariant();
            Dictionary<string, bool> seen = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < Fields.Count; i++)
            {
                FieldInfo f = Fields[i];
                bool hit;
                if (q.Length == 0)
                {
                    hit = true;
                }
                else
                {
                    hit = (f.Key != null && f.Key.ToLowerInvariant().IndexOf(q, StringComparison.Ordinal) >= 0)
                       || (f.Desc != null && f.Desc.ToLowerInvariant().IndexOf(q, StringComparison.Ordinal) >= 0);
                }
                if (!hit) continue;
                string sig = (f.Scope == null ? "" : f.Scope) + "\u0001" + f.Key;
                if (seen.ContainsKey(sig)) continue;
                seen[sig] = true;
                result.Add(f);
                if (result.Count >= maxResults) break;
            }
            return result;
        }

        /// <summary>取最匹配的一条字段说明；无则 null。</summary>
        public FieldInfo BestField(string sectionType, string key)
        {
            List<FieldInfo> list = LookupFields(sectionType, key);
            return list.Count > 0 ? list[0] : null;
        }
    }
}
