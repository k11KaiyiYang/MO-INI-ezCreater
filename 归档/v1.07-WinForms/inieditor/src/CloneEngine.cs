// CloneEngine.cs —— 单位克隆 / 深度克隆 / 注册与预览（C# 5 语法）
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace IniTools
{
    /// <summary>克隆选项。</summary>
    public class CloneOptions
    {
        public bool SetImage = true;        // 单位无显式 Image= 时，补 Image=<基础注册名>（若 artmo 存在同名段）
        public bool KeepUIName = true;      // 保留原 UIName=；false 时删除该行
        public bool DeepCloneWeapons;       // 复制主/副/盖特武器
        public bool CopyEliteWeapons;       // 深度克隆时同时复制精英武器（Elite 前缀引用）
        public bool AddSuffix;              // 深度克隆时武器改名后缀策略：true=M<序号>，false=保留原名（指向原版）
        public string NewImageName;         // 非空则强制 Image= 为该值
        public string ChineseName;          // v2：可选中文名（写入段标记与注册行注释；空=不写）
        public string EnglishName;          // v2：可选英文名（同上）
    }

    /// <summary>一条需要追加的注册。</summary>
    public class CloneRegistration
    {
        public string Table;
        public string Name;
    }

    /// <summary>深度克隆产生的额外段。</summary>
    public class CloneExtraSection
    {
        public string RegistryTable;
        public string Name;
        public string Text;    // 含 [段头]，CRLF 换行
    }

    /// <summary>克隆计划（不落盘，UI 预览后再 Apply）。</summary>
    public class ClonePlan
    {
        public string BaseName;
        public string NewName;
        public string ChineseName;                     // v2：来自 CloneOptions，供注册行注释与预览使用
        public string EnglishName;                     // v2：同上
        public string RegistryTable;
        public int RegistryNumber;
        public string UnitSectionText;                 // 新单位段全文（含段头，CRLF）
        public List<CloneExtraSection> ExtraSections = new List<CloneExtraSection>();
        public List<CloneRegistration> Registrations = new List<CloneRegistration>();
        public List<string> Warnings = new List<string>();

        /// <summary>供 UI 预览的完整文本（注册行 + 单位段 + 额外段，带注释）。</summary>
        public string BuildPreview()
        {
            StringBuilder sb = new StringBuilder();
            sb.AppendLine("; ================= 克隆预览 =================");
            sb.AppendLine("; 基础段: [" + BaseName + "]");
            sb.AppendLine("; 新段  : [" + NewName + "]");
            sb.AppendLine("; 注册表: " + RegistryTable + "   预计编号: " + RegistryNumber);
            for (int i = 0; i < Warnings.Count; i++)
                sb.AppendLine("; 警告  : " + Warnings[i]);
            sb.AppendLine();

            // 注册行（逐表推算编号）
            Dictionary<string, int> nextNo = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
            sb.AppendLine("; ---- 需要追加的注册行 ----");
            for (int i = 0; i < Registrations.Count; i++)
            {
                CloneRegistration reg = Registrations[i];
                int no;
                if (!nextNo.TryGetValue(reg.Table, out no))
                {
                    no = RegistryNumber;
                    nextNo[reg.Table] = no;
                }
                sb.AppendLine("[" + reg.Table + "]");
                string regLine = no.ToString(CultureInfo.InvariantCulture) + "=" + reg.Name;
                if (string.Equals(reg.Name, NewName, StringComparison.OrdinalIgnoreCase))
                    regLine = regLine + " ; " + RegistrationComment();   // v2：预览里展示注册行注释
                sb.AppendLine(regLine);
                nextNo[reg.Table] = no + 1;
            }
            sb.AppendLine();

            sb.AppendLine("; ---- 新单位段（追加到 rulesmo.ini 末尾）----");
            sb.AppendLine(UnitSectionText);
            for (int i = 0; i < ExtraSections.Count; i++)
            {
                CloneExtraSection ex = ExtraSections[i];
                sb.AppendLine();
                sb.AppendLine("; ---- 深度克隆段 [" + ex.Name + "]（注册到 " + ex.RegistryTable + "）----");
                sb.AppendLine(ex.Text);
            }
            return sb.ToString();
        }

        /// <summary>
        /// v2：单位注册行注释正文（不含行首 " ; "，含 [INI快速编辑器] 标记）。
        /// 有中/英文名时写名字，都空时写 克隆自：基础段名（SPEC_V2 §1）。
        /// </summary>
        public string RegistrationComment()
        {
            string cn = ChineseName == null ? "" : ChineseName.Trim();
            string en = EnglishName == null ? "" : EnglishName.Trim();
            StringBuilder sb = new StringBuilder();
            if (cn.Length > 0)
            {
                sb.Append("中文名：");
                sb.Append(cn);
            }
            if (en.Length > 0)
            {
                if (sb.Length > 0) sb.Append(' ');
                sb.Append("英文名：");
                sb.Append(en);
            }
            if (sb.Length == 0)
            {
                sb.Append("克隆自：");
                sb.Append(BaseName == null ? "" : BaseName);
            }
            return IniDocument.EditorMarker + " " + sb.ToString();
        }
    }

    /// <summary>单位克隆引擎：BuildPlan 只计算不落盘，Apply 写入文档（由 UI 调 Save）。</summary>
    public class CloneEngine
    {
        private IniDocument _rules;
        private IniDocument _art;
        private static readonly Regex NameRe = new Regex("^[A-Za-z][A-Za-z0-9_]{0,23}$", RegexOptions.Compiled);
        private static readonly Regex DigitsRe = new Regex("^\\d+$", RegexOptions.Compiled);
        private static readonly Regex WeaponKeyRe =
            new Regex("^(Primary|Secondary|ElitePrimary|EliteSecondary|Weapon\\d+|EliteWeapon\\d+)$",
                RegexOptions.Compiled | RegexOptions.IgnoreCase);
        private static readonly Regex EliteWeaponKeyRe =
            new Regex("^(ElitePrimary|EliteSecondary|EliteWeapon\\d+)$",
                RegexOptions.Compiled | RegexOptions.IgnoreCase);

        public CloneEngine(IniDocument rules, IniDocument art)
        {
            if (rules == null) throw new ArgumentNullException("rules");
            _rules = rules;
            _art = art;
        }

        // ================= 规划 =================

        public ClonePlan BuildPlan(string baseName, string newName, CloneOptions opt)
        {
            if (opt == null) opt = new CloneOptions();
            baseName = baseName == null ? "" : baseName.Trim();
            newName = newName == null ? "" : newName.Trim();

            if (!NameRe.IsMatch(newName))
                throw new ArgumentException("新注册名不合法：必须以字母开头，只含字母/数字/下划线，长度 1-24（不要用 _P 后缀，它表示精英武器）。");
            IniSection baseSec = _rules.FindSection(baseName);
            if (baseSec == null) throw new ArgumentException("基础段不存在：[" + baseName + "]");
            if (NameInUse(newName)) throw new ArgumentException("名称已被占用（段名或注册名）：[" + newName + "]");

            string table = FindRegistryTable(_rules, baseSec.Name);
            if (table == null)
                throw new ArgumentException("基础段 [" + baseSec.Name + "] 不在任何注册表中，无法克隆。");

            ClonePlan plan = new ClonePlan();
            plan.BaseName = baseSec.Name;
            plan.NewName = newName;
            plan.ChineseName = SanitizeName(opt.ChineseName);
            plan.EnglishName = SanitizeName(opt.EnglishName);
            plan.RegistryTable = table;
            plan.RegistryNumber = MaxNumber(_rules, table) + 1;
            string stamp = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture);
            if (!_rules.IsUtf8Text)
                plan.Warnings.Add("rulesmo.ini 未按 UTF-8 解码（文件含非 UTF-8 字节），中文标记注释可能无法正确写入");

            HashSet<string> reserved = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            reserved.Add(newName);
            Dictionary<string, string> renameMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            int seq = 0;

            // 1) 单位段正文（UIName 处理 + Image 处理）
            List<string> body = new List<string>();
            bool hasImage = false;
            for (int i = 0; i < baseSec.Lines.Count; i++)
            {
                IniLine line = baseSec.Lines[i];
                if (IniDocument.IsEditorMarkerComment(line.Raw)) continue;   // v2：克隆"自建段"时不复制旧标记
                if (line.IsKey && string.Equals(line.Key, "UIName", StringComparison.OrdinalIgnoreCase)
                    && !opt.KeepUIName)
                    continue;
                if (line.IsKey && string.Equals(line.Key, "Image", StringComparison.OrdinalIgnoreCase))
                    hasImage = true;
                body.Add(line.Raw);
            }

            string imageValue = null;
            if (!string.IsNullOrEmpty(opt.NewImageName)) imageValue = opt.NewImageName.Trim();
            else if (!hasImage && opt.SetImage)
            {
                if (_art != null && _art.FindSection(baseSec.Name) != null)
                    imageValue = baseSec.Name;
                else
                    plan.Warnings.Add("artmo.ini 中找不到同名段 [" + baseSec.Name + "]，未自动补 Image=，请手动指定模型");
            }

            // 2) 深度克隆武器 / 弹头 / 抛射体
            if (opt.DeepCloneWeapons && opt.AddSuffix)
            {
                for (int i = 0; i < baseSec.KeyLines.Count; i++)
                {
                    IniLine line = baseSec.KeyLines[i];
                    if (!WeaponKeyRe.IsMatch(line.Key)) continue;
                    if (!opt.CopyEliteWeapons && EliteWeaponKeyRe.IsMatch(line.Key)) continue;
                    string weaponName = ValueOf(line);
                    if (weaponName.Length == 0 || weaponName.Equals("none", StringComparison.OrdinalIgnoreCase))
                        continue;
                    if (renameMap.ContainsKey(weaponName)) continue;
                    seq++;
                    CloneSectionAndChildren(weaponName, "weapon", seq, plan, reserved, renameMap,
                        plan.Warnings, opt, stamp);
                }
            }
            else if (opt.DeepCloneWeapons && !opt.AddSuffix)
            {
                plan.Warnings.Add("深度克隆未改名（AddSuffix=false）：武器/弹头/抛射体仍指向原版段，未复制新段");
            }

            // 3) 回写正文中的引用（Image / 武器名）
            List<string> outBody = new List<string>();
            for (int i = 0; i < body.Count; i++)
            {
                string raw = body[i];
                string k;
                bool isKey = TryKey(raw, out k);
                if (isKey && string.Equals(k, "Image", StringComparison.OrdinalIgnoreCase) && imageValue != null)
                {
                    outBody.Add(ReplaceValue(raw, imageValue));
                    continue;
                }
                if (isKey && WeaponKeyRe.IsMatch(k))
                {
                    string oldVal = ValueOf(raw);
                    string mapped;
                    if (oldVal.Length > 0 && renameMap.TryGetValue(oldVal, out mapped)
                        && !string.Equals(mapped, oldVal, StringComparison.Ordinal))
                    {
                        outBody.Add(ReplaceValue(raw, mapped));
                        continue;
                    }
                }
                outBody.Add(raw);
            }
            if (imageValue != null && !hasImage) outBody.Add("Image=" + imageValue);

            StringBuilder ub = new StringBuilder();
            ub.Append("[" + newName + "]");
            AppendMarkerLines(ub, stamp, plan.BaseName, plan.ChineseName, plan.EnglishName);   // v2 段标记
            for (int i = 0; i < outBody.Count; i++)
            {
                ub.Append("\r\n");
                ub.Append(outBody[i]);
            }
            plan.UnitSectionText = ub.ToString();

            // 4) 注册列表：单位本身 + 所有额外段
            CloneRegistration unitReg = new CloneRegistration();
            unitReg.Table = table;
            unitReg.Name = newName;
            plan.Registrations.Add(unitReg);
            for (int i = 0; i < plan.ExtraSections.Count; i++)
            {
                CloneRegistration reg = new CloneRegistration();
                reg.Table = plan.ExtraSections[i].RegistryTable;
                reg.Name = plan.ExtraSections[i].Name;
                plan.Registrations.Add(reg);
            }
            return plan;
        }

        /// <summary>克隆一个段及其依赖（武器 → 抛射体/弹头），结果追加到 plan.ExtraSections。</summary>
        private string CloneSectionAndChildren(string origName, string kind, int seq, ClonePlan plan,
            HashSet<string> reserved, Dictionary<string, string> renameMap, List<string> warnings, CloneOptions opt,
            string stamp)
        {
            if (renameMap.ContainsKey(origName)) return renameMap[origName];
            IniSection sec = _rules.FindSection(origName);
            if (sec == null)
            {
                renameMap[origName] = origName;
                warnings.Add("引用的" + KindCn(kind) + "段 [" + origName + "] 未找到，引用保持原值");
                return origName;
            }
            string newName = MakeUniqueName(origName + "M" + seq.ToString(CultureInfo.InvariantCulture),
                reserved);
            reserved.Add(newName);
            renameMap[origName] = newName;

            // 先处理子引用，得到改名映射
            List<int> childOutPos = new List<int>();
            List<string> childOrig = new List<string>();
            List<string> childKind = new List<string>();
            List<string> childKey = new List<string>();
            List<string> outLines = new List<string>();
            for (int i = 0; i < sec.Lines.Count; i++)
            {
                IniLine line = sec.Lines[i];
                if (IniDocument.IsEditorMarkerComment(line.Raw)) continue;   // v2：不复制旧标记
                if (line.IsKey && kind == "weapon")
                {
                    string cKind = null;
                    if (string.Equals(line.Key, "Projectile", StringComparison.OrdinalIgnoreCase)
                        || string.Equals(line.Key, "EliteProjectile", StringComparison.OrdinalIgnoreCase))
                        cKind = "projectile";
                    else if (string.Equals(line.Key, "Warhead", StringComparison.OrdinalIgnoreCase)
                        || string.Equals(line.Key, "EliteWarhead", StringComparison.OrdinalIgnoreCase))
                        cKind = "warhead";
                    if (cKind != null)
                    {
                        string childName = ValueOf(line);
                        if (childName.Length > 0 && !childName.Equals("none", StringComparison.OrdinalIgnoreCase))
                        {
                            childOutPos.Add(outLines.Count);
                            childOrig.Add(childName);
                            childKind.Add(cKind);
                            childKey.Add(line.Key);
                        }
                    }
                }
                outLines.Add(line.Raw);
            }

            for (int i = 0; i < childOrig.Count; i++)
            {
                string cName = childOrig[i];
                if (!renameMap.ContainsKey(cName))
                {
                    CloneSectionAndChildren(cName, childKind[i], seq, plan, reserved, renameMap, warnings, opt, stamp);
                }
                string cNew = renameMap[cName];
                if (!string.Equals(cNew, cName, StringComparison.Ordinal))
                    outLines[childOutPos[i]] = ReplaceValue(outLines[childOutPos[i]], cNew);
            }

            StringBuilder sb = new StringBuilder();
            sb.Append("[" + newName + "]");
            AppendMarkerLines(sb, stamp, origName, "", "");   // v2：深度克隆段写 创建于 + 克隆自
            for (int i = 0; i < outLines.Count; i++)
            {
                sb.Append("\r\n");
                sb.Append(outLines[i]);
            }
            CloneExtraSection ex = new CloneExtraSection();
            ex.Name = newName;
            ex.Text = sb.ToString();
            string reg = FindRegistryTable(_rules, sec.Name);
            if (reg == null) reg = DefaultTableFor(kind);
            ex.RegistryTable = reg;
            plan.ExtraSections.Add(ex);
            return newName;
        }

        private static string KindCn(string kind)
        {
            if (kind == "weapon") return "武器";
            if (kind == "projectile") return "抛射体";
            if (kind == "warhead") return "弹头";
            return kind;
        }

        private static string DefaultTableFor(string kind)
        {
            if (kind == "weapon") return "WeaponTypes";
            if (kind == "projectile") return "Projectiles";
            if (kind == "warhead") return "Warheads";
            return "";
        }

        private string MakeUniqueName(string want, HashSet<string> reserved)
        {
            string name = want;
            if (name.Length > 24) name = name.Substring(0, 24);
            int n = 2;
            while (NameInUse(name) || reserved.Contains(name))
            {
                string suffix = "M" + n.ToString(CultureInfo.InvariantCulture);
                string head = want;
                if (head.Length + suffix.Length > 24) head = head.Substring(0, 24 - suffix.Length);
                name = head + suffix;
                n++;
                if (n > 9999) break;
            }
            return name;
        }

        // ================= 应用 =================

        /// <summary>
        /// 把计划写入文档（不落盘）：新单位段（含 v2 标记注释）+ 额外段追加到 EOF，然后追加注册行。
        /// 单位注册行按 SPEC_V2 §1 带上 " ; [INI快速编辑器] 中文名/英文名（或克隆自）" 注释。
        /// </summary>
        public void Apply(ClonePlan plan)
        {
            if (plan == null) throw new ArgumentNullException("plan");
            if (_rules.FindSections(plan.NewName).Count > 0)
                throw new InvalidOperationException("段 [" + plan.NewName + "] 已存在，计划可能已应用过");

            _rules.InsertSection(plan.NewName, BodyOf(plan.UnitSectionText), true);
            for (int i = 0; i < plan.ExtraSections.Count; i++)
            {
                CloneExtraSection ex = plan.ExtraSections[i];
                if (_rules.FindSections(ex.Name).Count > 0)
                    throw new InvalidOperationException("段 [" + ex.Name + "] 已存在，计划可能已应用过");
                _rules.InsertSection(ex.Name, BodyOf(ex.Text), true);
            }
            for (int i = 0; i < plan.Registrations.Count; i++)
            {
                CloneRegistration reg = plan.Registrations[i];
                bool isUnit = string.Equals(reg.Name, plan.NewName, StringComparison.OrdinalIgnoreCase) &&
                              string.Equals(reg.Table, plan.RegistryTable, StringComparison.OrdinalIgnoreCase);
                if (isUnit)
                    _rules.AppendRegistration(reg.Table, reg.Name, plan.RegistrationComment());   // v2 注册行注释
                else
                    _rules.AppendRegistration(reg.Table, reg.Name);
            }
        }

        /// <summary>从含段头的文本中取出正文行（不含段头）。</summary>
        public static string[] BodyOf(string sectionText)
        {
            if (sectionText == null) return new string[0];
            string[] lines = sectionText.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
            if (lines.Length <= 1) return new string[0];
            int start = (lines[0].TrimStart().StartsWith("[", StringComparison.Ordinal)) ? 1 : 0;
            int end = lines.Length;
            while (end > start && lines[end - 1].Length == 0) end--;
            List<string> body = new List<string>();
            for (int i = start; i < end; i++) body.Add(lines[i]);
            return body.ToArray();
        }

        // ================= 工具 =================

        /// <summary>
        /// v2：把 SPEC_V2 §1 的标记注释行追加到段文本（段头之后）。
        /// source 非空写 克隆自；cn/en 非空写 中文名/英文名（创建于必写）。
        /// </summary>
        private static void AppendMarkerLines(StringBuilder sb, string stamp, string source, string cn, string en)
        {
            sb.Append("\r\n");
            sb.Append("; " + IniDocument.EditorMarker + " 创建于：" + stamp);
            if (!string.IsNullOrEmpty(source))
            {
                sb.Append("\r\n");
                sb.Append("; " + IniDocument.EditorMarker + " 克隆自：" + source);
            }
            if (!string.IsNullOrEmpty(cn))
            {
                sb.Append("\r\n");
                sb.Append("; " + IniDocument.EditorMarker + " 中文名：" + cn);
            }
            if (!string.IsNullOrEmpty(en))
            {
                sb.Append("\r\n");
                sb.Append("; " + IniDocument.EditorMarker + " 英文名：" + en);
            }
        }

        /// <summary>v2：可选名字规整为单行（去换行/制表符与首尾空白）。</summary>
        private static string SanitizeName(string name)
        {
            if (string.IsNullOrEmpty(name)) return "";
            return name.Replace('\r', ' ').Replace('\n', ' ').Replace('\t', ' ').Trim();
        }

        private bool NameInUse(string name)
        {
            if (_rules.FindSections(name).Count > 0) return true;
            if (_art != null && _art.FindSections(name).Count > 0) return true;
            return _rules.IsRegisteredName(name);
        }

        /// <summary>找出某段名登记在哪个注册表（扫描所有"数字=段名"的注册行）。</summary>
        private static string FindRegistryTable(IniDocument doc, string sectionName)
        {
            for (int i = 0; i < doc.Sections.Count; i++)
            {
                IniSection sec = doc.Sections[i];
                for (int j = 0; j < sec.KeyLines.Count; j++)
                {
                    IniLine line = sec.KeyLines[j];
                    if (!DigitsRe.IsMatch(line.Key)) continue;
                    if (string.Equals(ValueOf(line), sectionName, StringComparison.OrdinalIgnoreCase))
                        return sec.Name;
                }
            }
            return null;
        }

        private static int MaxNumber(IniDocument doc, string table)
        {
            IniSection sec = doc.FindSection(table);
            if (sec == null) return 0;
            int max = 0;
            for (int i = 0; i < sec.KeyLines.Count; i++)
            {
                int n;
                if (int.TryParse(sec.KeyLines[i].Key, NumberStyles.Integer, CultureInfo.InvariantCulture, out n))
                    if (n > max) max = n;
            }
            return max;
        }

        private static bool TryKey(string raw, out string key)
        {
            key = null;
            if (raw == null) return false;
            string t = raw.Trim();
            if (t.Length == 0 || t[0] == ';') return false;
            int eq = t.IndexOf('=');
            if (eq <= 0) return false;
            key = t.Substring(0, eq).Trim();
            return key.Length > 0;
        }

        private static string ValueOf(IniLine line)
        {
            return ValueOf(line.Raw);
        }

        private static string ValueOf(string raw)
        {
            if (raw == null) return "";
            int eq = raw.IndexOf('=');
            if (eq < 0) return "";
            string v = raw.Substring(eq + 1).Trim();
            int ci = v.IndexOf(';');
            if (ci >= 0) v = v.Substring(0, ci).Trim();
            return v;
        }

        /// <summary>替换键行的值，保留 '=' 前原文、'=' 后空白、值尾空白与 ';' 注释。</summary>
        public static string ReplaceValue(string raw, string newValue)
        {
            if (raw == null) return raw;
            int eq = raw.IndexOf('=');
            if (eq < 0) return raw;
            string left = raw.Substring(0, eq);
            string after = raw.Substring(eq + 1);
            int p = 0;
            while (p < after.Length && (after[p] == ' ' || after[p] == '\t')) p++;
            string lead = after.Substring(0, p);
            string body = after.Substring(p);
            int ci = body.IndexOf(';');
            string core, comment;
            if (ci >= 0) { core = body.Substring(0, ci); comment = body.Substring(ci); }
            else { core = body; comment = ""; }
            int e = core.Length;
            while (e > 0 && (core[e - 1] == ' ' || core[e - 1] == '\t')) e--;
            string pad = core.Substring(e);
            return left + "=" + lead + newValue + pad + comment;
        }
    }
}
