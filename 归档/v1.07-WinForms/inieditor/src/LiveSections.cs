// LiveSections.cs —— 按当前 ini 实际内容实时重建段索引（v1.06，SPEC_V7 §2）
// 分类算法与 iniviewer/inieditor/tools/extract_kb.py 保持一致；
// 知识库（sections.tsv）只用于提供同 file+name 的 CnName/EnName/Label。
using System;
using System.Collections.Generic;
using System.Text.RegularExpressions;

namespace IniTools
{
    /// <summary>实时段索引：用当前 IniDocument 的实际段头/注册表重新分类，避免内嵌 sections.tsv 过期。</summary>
    public static class LiveSectionIndex
    {
        // 12 张注册表 → type（顺序即优先级：同名先注册者生效），与 extract_kb.py 的 REGISTRIES 一致
        private static readonly string[][] Registries = new string[][] {
            new string[] { "InfantryTypes", "infantry" },
            new string[] { "VehicleTypes", "vehicle" },
            new string[] { "BuildingTypes", "building" },
            new string[] { "AircraftTypes", "aircraft" },
            new string[] { "WeaponTypes", "weapon" },
            new string[] { "Projectiles", "projectile" },
            new string[] { "Warheads", "warhead" },
            new string[] { "SuperWeaponTypes", "superweapon" },
            new string[] { "Animations", "animation" },
            new string[] { "VoxelAnims", "animation" },
            new string[] { "Particles", "animation" },
            new string[] { "ParticleSystems", "animation" }
        };

        // type 输出顺序（与 sections.tsv 一致）
        private static readonly string[] TypeOrder = new string[] {
            "building", "infantry", "vehicle", "aircraft", "weapon", "projectile",
            "warhead", "superweapon", "animation", "art", "global", "other"
        };

        // 已知全局规则段清单（extract_kb.py 的 GLOBAL_SECTIONS，共 62 个）
        private static readonly string[] GlobalSections = new string[] {
            "General", "JumpjetControls", "SpecialWeapons", "GenericPrerequisites",
            "AudioVisual", "CrateRules", "Powerups", "CombatDamage", "Radiation",
            "ElevationModel", "WallModel", "GlobalControls", "MultiplayerDialogSettings",
            "Maximums", "AI", "IQ", "Easy", "Normal", "Difficult", "MouseCursors",
            "Colors", "ColorAdd", "TunnelTypes", "FatalTunnel", "BasicTunnel",
            "ArmorTypes",
            "InfantryTypes", "VehicleTypes", "AircraftTypes", "BuildingTypes",
            "TerrainTypes", "SmudgeTypes", "OverlayTypes",
            "Animations", "VoxelAnims", "Particles", "ParticleSystems",
            "SuperWeaponTypes", "Warheads", "WeaponTypes", "Projectiles",
            "Sides", "GDI", "Nod", "ThirdSide", "FourthSide", "Civilian", "Mutant",
            "Countries", "UnitedStates", "Europeans", "Pacific", "USSR", "Latin",
            "Chinese", "PsiCorps", "ScorpionCell", "Headquaters",
            "Guild1", "Guild2", "Guild3", "Neutral"
        };

        private static readonly Regex RegLineRe =
            new Regex(@"^\s*(\d+)\s*=\s*([^;\s]+)", RegexOptions.Compiled);

        private static readonly HashSet<string> GlobalLower = BuildGlobalLower();

        // 内部分段模型（按 extract_kb.py 的段头判定规则切分）
        private class RawSection
        {
            public string Name;
            public int Line;          // 段头 1 基行号
            public int HeaderIndex;   // 0 基行号
            public List<string> Body = new List<string>();
        }

        /// <summary>
        /// 按当前 IniDocument 实际内容重建段索引：rulesmo 按 12 张注册表分类，artmo 全部 art；
        /// Line = 段头 1 基行号；CnName/EnName/Label 取自 kb 中同 file+name 的段（无则空）。
        /// 返回顺序与 sections.tsv 一致：rulesmo 按 (type 顺序, line)，随后 artmo 按 line。
        /// </summary>
        public static List<SectionInfo> Build(IniDocument rules, IniDocument art, KnowledgeBase kb)
        {
            List<SectionInfo> result = new List<SectionInfo>();
            Dictionary<string, SectionInfo> kbMap = BuildKbMap(kb);

            List<RawSection> rulesRaw = Scan(rules);
            List<RawSection> artRaw = Scan(art);

            Dictionary<string, string> typeMap = BuildTypeMap(rulesRaw);

            List<SectionInfo> rulesRows = new List<SectionInfo>();
            for (int i = 0; i < rulesRaw.Count; i++)
            {
                RawSection raw = rulesRaw[i];
                string low = raw.Name.ToLowerInvariant();
                string typ;
                if (!typeMap.TryGetValue(low, out typ))
                    typ = GlobalLower.Contains(low) ? "global" : "other";
                SectionInfo si = new SectionInfo();
                si.File = "rulesmo";
                si.Type = typ;
                si.Name = raw.Name;
                si.Line = raw.Line;
                FillNames(si, kbMap, "rulesmo", raw.Name);
                rulesRows.Add(si);
            }

            List<SectionInfo> artRows = new List<SectionInfo>();
            for (int i = 0; i < artRaw.Count; i++)
            {
                RawSection raw = artRaw[i];
                SectionInfo si = new SectionInfo();
                si.File = "artmo";
                si.Type = "art";
                si.Name = raw.Name;
                si.Line = raw.Line;
                FillNames(si, kbMap, "artmo", raw.Name);
                artRows.Add(si);
            }

            rulesRows.Sort(delegate(SectionInfo a, SectionInfo b)
            {
                int ca = TypeIndex(a.Type);
                int cb = TypeIndex(b.Type);
                if (ca != cb) return ca.CompareTo(cb);
                return a.Line.CompareTo(b.Line);
            });
            artRows.Sort(delegate(SectionInfo a, SectionInfo b)
            {
                return a.Line.CompareTo(b.Line);
            });

            result.AddRange(rulesRows);
            result.AddRange(artRows);
            return result;
        }

        // ================= 内部实现 =================

        private static HashSet<string> BuildGlobalLower()
        {
            HashSet<string> set = new HashSet<string>(StringComparer.Ordinal);
            for (int i = 0; i < GlobalSections.Length; i++) set.Add(GlobalSections[i].ToLowerInvariant());
            return set;
        }

        /// <summary>extract_kb.py 的段头规则：行以 '[' 开头、含 ']'，']' 之后只允许空白或 ';' / ':' 注释。</summary>
        private static bool IsExtractHeader(string raw, out string name)
        {
            name = null;
            if (raw == null) return false;
            string t = raw.Trim();
            if (t.Length < 3 || t[0] != '[') return false;
            int close = t.IndexOf(']');
            if (close < 1) return false;
            string rest = t.Substring(close + 1).Trim();
            if (rest.Length > 0 && rest[0] != ';' && rest[0] != ':') return false;
            string n = t.Substring(1, close - 1).Trim();
            if (n.Length == 0) return false;
            name = n;
            return true;
        }

        private static List<RawSection> Scan(IniDocument doc)
        {
            List<RawSection> list = new List<RawSection>();
            if (doc == null || doc.Lines == null) return list;
            RawSection cur = null;
            for (int i = 0; i < doc.Lines.Count; i++)
            {
                string name;
                if (IsExtractHeader(doc.Lines[i], out name))
                {
                    cur = new RawSection();
                    cur.Name = name;
                    cur.Line = i + 1;
                    cur.HeaderIndex = i;
                    list.Add(cur);
                }
                else if (cur != null)
                {
                    cur.Body.Add(doc.Lines[i]);
                }
            }
            return list;
        }

        private static int TypeIndex(string type)
        {
            for (int i = 0; i < TypeOrder.Length; i++)
                if (TypeOrder[i] == type) return i;
            return 99;
        }

        private static string RegistryType(string sectionName)
        {
            if (sectionName == null) return null;
            string low = sectionName.ToLowerInvariant();
            for (int i = 0; i < Registries.Length; i++)
                if (Registries[i][0].ToLowerInvariant() == low) return Registries[i][1];
            return null;
        }

        /// <summary>12 张注册表：注册名（小写）→ type；先注册者优先（与 extract_kb.py build_type_map 一致）。</summary>
        private static Dictionary<string, string> BuildTypeMap(List<RawSection> rulesRaw)
        {
            Dictionary<string, string> map = new Dictionary<string, string>(StringComparer.Ordinal);
            for (int i = 0; i < rulesRaw.Count; i++)
            {
                RawSection raw = rulesRaw[i];
                string typ = RegistryType(raw.Name);
                if (typ == null) continue;
                for (int j = 0; j < raw.Body.Count; j++)
                {
                    string line = raw.Body[j];
                    if (line == null) continue;
                    string stripped = line.TrimStart();
                    if (stripped.Length == 0 || stripped[0] == ';') continue;
                    Match m = RegLineRe.Match(line);
                    if (!m.Success) continue;
                    string reg = m.Groups[2].Value.ToLowerInvariant();
                    if (reg.Length == 0) continue;
                    if (!map.ContainsKey(reg)) map[reg] = typ;
                }
            }
            return map;
        }

        private static Dictionary<string, SectionInfo> BuildKbMap(KnowledgeBase kb)
        {
            Dictionary<string, SectionInfo> map =
                new Dictionary<string, SectionInfo>(StringComparer.OrdinalIgnoreCase);
            if (kb == null || kb.Sections == null) return map;
            for (int i = 0; i < kb.Sections.Count; i++)
            {
                SectionInfo s = kb.Sections[i];
                if (s == null || string.IsNullOrEmpty(s.Name)) continue;
                string file = s.File == null ? "" : s.File.Trim();
                string key = file + "\u0001" + s.Name.ToLowerInvariant();
                if (!map.ContainsKey(key)) map[key] = s;
            }
            return map;
        }

        /// <summary>名称只用知识库同 file+name 的 CnName/EnName/Label；无则空（SPEC_V7 §2）。</summary>
        private static void FillNames(SectionInfo live, Dictionary<string, SectionInfo> kbMap,
            string file, string name)
        {
            live.CnName = "";
            live.EnName = "";
            live.Label = "";
            SectionInfo src;
            string key = file + "\u0001" + name.ToLowerInvariant();
            if (!kbMap.TryGetValue(key, out src)) return;
            live.CnName = src.CnName == null ? "" : src.CnName;
            live.EnName = src.EnName == null ? "" : src.EnName;
            live.Label = src.Label == null ? "" : src.Label;
        }
    }
}
