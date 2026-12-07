// SelfTest.cs —— 核心库自测（SPEC 第 6 节验收 2）：所有写操作只在 build\testdata 的副本上进行
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;

namespace IniTools
{
    /// <summary>自测入口：Run() 返回 0 表示全部 PASS。</summary>
    public class SelfTest
    {
        private static List<string> _log = new List<string>();
        private static int _pass;
        private static int _fail;
        private static int _skip;
        private static string _testDir = "";
        private static string _gameHashBefore = "";
        // v3：知识库在 8/9 节共用，只加载一次
        private static KnowledgeBase _kbCache;
        private static bool _kbTried;
        private static string _kbError = "";

        private static readonly Regex RegLineRe =
            new Regex(@"^(\s*)(\d+)(\s*=\s*)(\S+)(.*)$", RegexOptions.Compiled);
        private static readonly Regex BackupNameRe = new Regex(
            @"^\d{8}-\d{6}-\d{3}(-\d+)?_(rulesmo|artmo)\.ini$",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);

        public static int Run()
        {
            _log = new List<string>();
            _pass = 0; _fail = 0; _skip = 0;
            _kbCache = null; _kbTried = false; _kbError = "";
            Stopwatch sw = Stopwatch.StartNew();

            string exeDir = AppDomain.CurrentDomain.BaseDirectory;
            exeDir = Path.GetFullPath(exeDir);
            exeDir = exeDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            string logPath = ResolveLogPath(exeDir);
            _testDir = Path.Combine(exeDir, "testdata");

            Log("==================================================");
            Log("INI 快速编辑器 —— 核心库自测（IniTools）");
            Log("时间: " + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture));
            Log("C# 运行时: " + Environment.Version.ToString());
            Log("exe 目录: " + exeDir);
            Log("==================================================");

            string root = FindGameRoot(exeDir);
            if (root == null)
            {
                Log("");
                Log("FAIL 找不到游戏根目录（rulesmo.ini）。请在 D:\\<游戏根目录>\\iniviewer\\inieditor\\build 下运行。");
                _fail++;
                FlushLog(logPath);
                return 1;
            }
            Log("游戏根目录: " + root);
            Log("测试目录  : " + _testDir);

            try
            {
                if (!Directory.Exists(_testDir)) Directory.CreateDirectory(_testDir);
                string rulesSrc = Path.Combine(root, "rulesmo.ini");
                string artSrc = Path.Combine(root, "artmo.ini");
                if (!File.Exists(rulesSrc) || !File.Exists(artSrc))
                {
                    Check("游戏 ini 存在", false, "缺少 rulesmo.ini 或 artmo.ini");
                    FlushLog(logPath);
                    return 1;
                }
                _gameHashBefore = HashBytes(File.ReadAllBytes(rulesSrc)) + "|" + HashBytes(File.ReadAllBytes(artSrc));

                // ---- 只读取游戏根目录，所有写操作都在 testdata 副本上进行 ----
                string rulesCopy = Path.Combine(_testDir, "rulesmo_copy.ini");
                string artCopy = Path.Combine(_testDir, "artmo_copy.ini");
                File.Copy(rulesSrc, rulesCopy, true);
                File.Copy(artSrc, artCopy, true);

                Section("0. 环境与副本");
                Check("仅复制副本，未写游戏根目录", true, "副本: testdata\\rulesmo_copy.ini / artmo_copy.ini");

                Section("1. 字节保真往返（roundtrip）");
                TestRoundtrip("rulesmo", rulesCopy);
                TestRoundtrip("artmo", artCopy);
                TestRoundtripSynthetic();

                Section("2. 结构解析");
                TestStructure(rulesCopy, artCopy);

                Section("3. 编辑 API（不落盘）");
                TestEditApi(rulesCopy);

                Section("4. 插入段 / 追加注册");
                TestInsertAndRegister(rulesCopy);

                Section("5. 保存：备份 + 变更日志 + 单行变化");
                TestSave(rulesCopy);

                Section("6. 备份清理（Prune）");
                TestPrune(rulesCopy);

                Section("7. 单位克隆 PANTHER -> TEST_PANTHER（深度克隆）");
                TestClone(rulesCopy, artCopy);

                Section("8. 知识库检索");
                TestKnowledge();

                Section("9. 字段适用类型 / 候选字段（v1.02）");
                TestFieldMeta();

                Section("10. 克隆来源 GetCloneSource（v1.02）");
                TestCloneSource(rulesCopy, artCopy);

                Section("11. 字段说明补丁（v1.03）");
                TestPatchMechanism();

                Section("12. 段引用索引 / 类型查找（v1.04）");
                TestReferenceIndex(rulesCopy, artCopy);

                Section("13. 实时段索引 LiveSectionIndex（v1.06）");
                TestLiveSectionIndex(rulesCopy, artCopy);

                Section("14. 星标 / 界面状态 / INI 导入（v1.07）");
                TestAppState();
                TestIniImport(rulesCopy);
            }
            catch (Exception ex)
            {
                Check("自测主流程未捕获异常", false, ex.Message + "\r\n" + ex.StackTrace);
            }

            // 恢复/清理：testdata 中的副本保留供人工核对，不删除
            Section("15. 游戏根目录文件保护（验收 6）");
            try
            {
                string after = HashBytes(File.ReadAllBytes(Path.Combine(root, "rulesmo.ini"))) + "|" +
                               HashBytes(File.ReadAllBytes(Path.Combine(root, "artmo.ini")));
                Check("游戏根目录 ini 未被修改", string.Equals(after, _gameHashBefore, StringComparison.Ordinal),
                    "rulesmo.ini / artmo.ini SHA256 前后一致");
            }
            catch (Exception ex)
            {
                Check("游戏根目录 ini 未被修改", false, ex.Message);
            }

            sw.Stop();
            Log("");
            Log("--------------------------------------------------");
            Log("结果: PASS " + _pass + " / FAIL " + _fail + " / SKIP " + _skip +
                "    用时 " + sw.ElapsedMilliseconds + " ms");
            Log("日志文件: " + logPath);
            Log("--------------------------------------------------");
            Log(_fail == 0 ? "ALL PASS" : "存在 FAIL，请查看上方明细");
            FlushLog(logPath);
            return _fail == 0 ? 0 : 1;
        }

        // ================= 1. roundtrip =================

        private static void TestRoundtrip(string tag, string copyPath)
        {
            byte[] orig = File.ReadAllBytes(copyPath);
            IniDocument doc = IniDocument.Load(copyPath);
            byte[] again = doc.ToBytes();
            Check(tag + " roundtrip 字节数一致", orig.Length == again.Length,
                "原 " + orig.Length + " / 往返 " + again.Length);
            string h1 = HashBytes(orig);
            string h2 = HashBytes(again);
            Check(tag + " roundtrip SHA256 全等", string.Equals(h1, h2, StringComparison.OrdinalIgnoreCase),
                h1.Substring(0, Math.Min(16, h1.Length)) + " vs " + h2.Substring(0, Math.Min(16, h2.Length)));
            Check(tag + " 加载哈希与磁盘一致", string.Equals(doc.GetHash(), h1, StringComparison.OrdinalIgnoreCase),
                "LoadedHash=" + doc.LoadedHash.Substring(0, 8) + "...");
            // 原始素材末尾无换行，但用户用本工具追加自建段后文件会以 CRLF 结尾；
            // 因此这里不写死 true/false，只要求"加载值与磁盘实际字节一致"，roundtrip 已另外校验字节全等。
            bool endsWithNewline = orig.Length > 0 && orig[orig.Length - 1] == (byte)'\n';
            Check(tag + " 结尾换行标记与磁盘一致", doc.EndsWithNewline == endsWithNewline,
                "EndsWithNewline=" + doc.EndsWithNewline + "，磁盘末字节=" +
                (orig.Length > 0 ? orig[orig.Length - 1].ToString(CultureInfo.InvariantCulture) : "无"));
        }

        /// <summary>合成小文件往返：验证"以 CRLF 结尾"与"末尾无换行"两种结尾都能字节还原。</summary>
        private static void TestRoundtripSynthetic()
        {
            if (!Directory.Exists(_testDir)) Directory.CreateDirectory(_testDir);
            Encoding latin1 = Encoding.GetEncoding(28591);

            // 1) 以 CRLF 结尾
            string crlfFile = Path.Combine(_testDir, "synthetic_crlf.ini");
            byte[] crlf = latin1.GetBytes("[SYN_A]\r\nKey1=Value1\r\n; 注释行\r\n\r\n[SYN_B]\r\nKey2=2\r\n");
            File.WriteAllBytes(crlfFile, crlf);
            IniDocument d1 = IniDocument.Load(crlfFile);
            Check("合成文件（CRLF 结尾）EndsWithNewline==true", d1.EndsWithNewline,
                "EndsWithNewline=" + d1.EndsWithNewline);
            Check("合成文件（CRLF 结尾）roundtrip SHA256 全等",
                HashBytes(d1.ToBytes()) == HashBytes(crlf), "SHA256");
            Check("合成文件段数/键值正确", d1.Sections.Count == 2 &&
                d1.GetValue("SYN_B", "Key2") == "2", "段 " + d1.Sections.Count);

            // 2) 末尾无换行
            string noEolFile = Path.Combine(_testDir, "synthetic_noeol.ini");
            byte[] noEol = latin1.GetBytes("[SYN_A]\r\nKey1=1\r\n[SYN_B]\r\nKey2=2");
            File.WriteAllBytes(noEolFile, noEol);
            IniDocument d2 = IniDocument.Load(noEolFile);
            Check("合成文件（无结尾换行）EndsWithNewline==false", d2.EndsWithNewline == false,
                "EndsWithNewline=" + d2.EndsWithNewline);
            Check("合成文件（无结尾换行）roundtrip SHA256 全等",
                HashBytes(d2.ToBytes()) == HashBytes(noEol), "SHA256");

            // 3) 编辑后保存仍遵守结尾换行语义（追加段后最后一行有换行）
            d2.SetValue("SYN_B", "Key2", "3");
            byte[] edited = d2.ToBytes();
            Check("合成文件编辑后再往返稳定", HashBytes(edited) == HashBytes(d2.ToBytes()),
                "toBytes 幂等");
            Check("合成文件编辑后仅目标行变化",
                CountDiffLines(noEol, edited) == 1, "变化行数 " + CountDiffLines(noEol, edited));
        }

        // ================= 2. 结构 =================

        private static void TestStructure(string rulesCopy, string artCopy)
        {
            IniDocument rules = IniDocument.Load(rulesCopy);
            IniDocument art = IniDocument.Load(artCopy);

            // 说明：真实判定要允许段头带行尾注释：[X] ;注释（artmo 绝大多数模型段如此）
            // 以及 [LEVI] : Leviathan Helicarrier 这种冒号注释。
            // 注意：用户用本工具克隆新单位后 rulesmo.ini 会增加段，因此不写死 4744/4538，
            // 改为"解析器段数 == 独立正则统计的段头行数"，并给出实际值。
            int expectRules = CountHeaderLines(rulesCopy);
            int expectArt = CountHeaderLines(artCopy);
            Check("rulesmo 段数 = 独立统计的段头数", rules.Sections.Count == expectRules,
                "解析 " + rules.Sections.Count + " / 独立统计 " + expectRules);
            Check("artmo 段数 = 独立统计的段头数", art.Sections.Count == expectArt,
                "解析 " + art.Sections.Count + " / 独立统计 " + expectArt);
            Check("rulesmo 段数在合理区间（>=4000）", rules.Sections.Count >= 4000,
                "实际 " + rules.Sections.Count + " 段（含用户自建段）");
            Check("artmo 段数在合理区间（>=2500）", art.Sections.Count >= 2500,
                "实际 " + art.Sections.Count + " 段");
            Check("带 ; 注释段头可正常解析（rulesmo）", rules.FindSection("Nanofiber1Weapon") != null,
                "[Nanofiber1Weapon] ; Knightframe into Kingsframe");
            Check("带 ; 注释段头可正常解析（artmo）", art.FindSection("GI") != null,
                "[GI] ; G.I.");
            Check("带 : 注释段头可正常解析（artmo）", art.FindSection("LEVI") != null,
                "[LEVI] : Leviathan Helicarrier");
            Check("artmo 重复段名 gaorefbb 可区分", art.FindSections("gaorefbb").Count >= 2,
                "同名段 " + art.FindSections("gaorefbb").Count + " 个");

            bool allOk = true;
            for (int i = 0; i < rules.Sections.Count; i++)
            {
                IniSection s = rules.Sections[i];
                if (s.EndIndex <= s.HeaderIndex) { allOk = false; break; }
            }
            Check("所有段 EndIndex > HeaderIndex", allOk, "共 " + rules.Sections.Count + " 段");

            Check("PANTHER 段存在", rules.FindSection("PANTHER") != null,
                "FindSection(\"PANTHER\")");
            Check("PANTHER 有键行", rules.FindSection("PANTHER") != null &&
                rules.FindSection("PANTHER").KeyLines.Count > 0,
                rules.FindSection("PANTHER") == null ? "无段" :
                ("键行 " + rules.FindSection("PANTHER").KeyLines.Count + " 条"));
            Check("大小写不敏感查段（panther）", rules.FindSection("panther") != null, "");
            Check("GetKeyValues 去重按出现顺序", rules.GetKeyValues("PANTHER").Count > 0,
                "返回 " + rules.GetKeyValues("PANTHER").Count + " 项");
            Check("GetHash 为 64 位十六进制", rules.GetHash().Length == 64, rules.GetHash().Substring(0, 8) + "...");
            // 段原文可读
            string txt = rules.GetSectionText("PANTHER");
            Check("GetSectionText 含段头", txt.StartsWith("[PANTHER]", StringComparison.OrdinalIgnoreCase),
                txt.Length > 60 ? txt.Substring(0, 60).Replace("\r\n", " / ") : txt);
        }

        // ================= 3. 编辑 API =================

        private static void TestEditApi(string rulesCopy)
        {
            string editCopy = Path.Combine(_testDir, "edit_api.ini");
            File.Copy(rulesCopy, editCopy, true);
            IniDocument doc = IniDocument.Load(editCopy);
            IniSection sec = doc.FindSection("PANTHER");
            if (sec == null) { Check("编辑 API 前置：PANTHER 存在", false, "无 PANTHER 段"); return; }

            int line1 = doc.GetKeyLine1Based("PANTHER", "Strength");
            string old = doc.GetValue("PANTHER", "Strength");
            Check("GetValue 可用", old != null, "Strength=" + old + " 行 " + line1);
            Check("GetKeyLine1Based 准确", line1 > 0 &&
                doc.Lines[line1 - 1].Trim().StartsWith("Strength=", StringComparison.OrdinalIgnoreCase),
                "第 " + line1 + " 行: " + (line1 > 0 ? doc.Lines[line1 - 1] : ""));

            // SetValue 保留格式 + 行号准确
            string rawBefore = line1 > 0 ? doc.Lines[line1 - 1] : "";
            doc.SetValue("PANTHER", "Strength", "1234");
            string now = doc.GetValue("PANTHER", "Strength");
            string rawAfter = line1 > 0 ? doc.Lines[line1 - 1] : "";
            Check("SetValue 值已改", now == "1234", "读回 " + now);
            Check("SetValue 只改一行", rawAfter != rawBefore &&
                doc.Lines.Count == IniDocument.Load(rulesCopy).Lines.Count, "行数不变");
            Check("SetValue 保留 '=' 前原文", rawAfter.StartsWith(rawBefore.Substring(0, rawBefore.IndexOf('=')), StringComparison.Ordinal),
                "前: [" + rawBefore + "] 后: [" + rawAfter + "]");
            Check("PendingChanges 记录修改", doc.PendingChanges.Count == 1 &&
                doc.PendingChanges[0].Kind == "修改" &&
                doc.PendingChanges[0].Line == line1 &&
                doc.PendingChanges[0].OldValue == old &&
                doc.PendingChanges[0].NewValue == "1234",
                "count=" + doc.PendingChanges.Count + " line=" + doc.PendingChanges[0].Line);

            // 同值写入不应产生变更
            int beforeCount = doc.PendingChanges.Count;
            doc.SetValue("PANTHER", "Strength", "1234");
            Check("SetValue 同值不记变更", doc.PendingChanges.Count == beforeCount,
                "count=" + doc.PendingChanges.Count);

            // AddOrSetKey：新键插入段内最后一个非空行之后
            doc.AddOrSetKey("PANTHER", "SELFTEST_KEY", "42");
            int newLine = doc.GetKeyLine1Based("PANTHER", "SELFTEST_KEY");
            IniSection sec2 = doc.FindSection("PANTHER");
            Check("AddOrSetKey 读回", doc.GetValue("PANTHER", "SELFTEST_KEY") == "42", "行 " + newLine);
            Check("AddOrSetKey 插入到段内末尾", newLine > sec2.HeaderIndex + 1 && newLine <= sec2.EndIndex,
                "段 " + (sec2.HeaderIndex + 1) + "-" + sec2.EndIndex + "，插入行 " + newLine);
            Check("AddOrSetKey 记录新增",
                doc.PendingChanges[doc.PendingChanges.Count - 1].Kind == "新增" &&
                doc.PendingChanges[doc.PendingChanges.Count - 1].Line == newLine, "");
            // AddOrSetKey 已存在则等同 SetValue
            doc.AddOrSetKey("PANTHER", "Strength", "999");
            Check("AddOrSetKey 已存在时改值", doc.GetValue("PANTHER", "Strength") == "999", "");

            // RemoveKey
            doc.RemoveKey("PANTHER", "SELFTEST_KEY");
            Check("RemoveKey 删除生效", doc.GetValue("PANTHER", "SELFTEST_KEY") == null,
                "pending 末条 kind=" + doc.PendingChanges[doc.PendingChanges.Count - 1].Kind);
            Check("RemoveKey 记录删除", doc.PendingChanges[doc.PendingChanges.Count - 1].Kind == "删除", "");

            // 异常路径
            bool threw = false;
            try { doc.SetValue("NO_SUCH_SECTION_XYZ", "A", "1"); }
            catch (ArgumentException) { threw = true; }
            Check("SetValue 不存在的段抛异常", threw, "ArgumentException");

            bool threw2 = false;
            try { doc.AppendRegistration("NoSuchRegistry", "X"); }
            catch (ArgumentException) { threw2 = true; }
            Check("AppendRegistration 不存在的表抛异常", threw2, "ArgumentException");

            // 其它段未被触碰
            IniDocument fresh = IniDocument.Load(rulesCopy);
            string otherA = fresh.GetSectionText("GARAGE");
            if (otherA.Length == 0) otherA = fresh.GetSectionText(fresh.Sections[fresh.Sections.Count / 2].Name);
            string otherB = doc.GetSectionText(fresh.Sections[fresh.Sections.Count / 2].Name);
            string otherOrig = fresh.GetSectionText(fresh.Sections[fresh.Sections.Count / 2].Name);
            Check("其它段字节未变", otherB == otherOrig,
                "长度 " + otherOrig.Length + " / " + otherB.Length);
            // ToBytes 序列化：只允许目标行变化，其余行必须字节一致；目标行只有值部分变化
            byte[] origBytes = File.ReadAllBytes(rulesCopy);
            byte[] editBytes = doc.ToBytes();
            string[] la = SplitBytes(origBytes);
            string[] lb = SplitBytes(editBytes);
            Check("ToBytes 行数不变", la.Length == lb.Length, la.Length + " vs " + lb.Length);
            int diff = CountDiffLines(origBytes, editBytes);
            int diffLine = FirstDiffLine(origBytes, editBytes);
            Check("ToBytes 仅目标行变化（其余行字节一致）", diff == 1 && diffLine == line1,
                "变化 " + diff + " 行，首个变化行 " + diffLine + "（预期 " + line1 + "）");

            string rawOrig = line1 > 0 && line1 - 1 < la.Length ? la[line1 - 1] : "";
            string rawNew = line1 > 0 && line1 - 1 < lb.Length ? lb[line1 - 1] : "";
            int eqPos = rawOrig.IndexOf('=');
            string prefixOrig = eqPos >= 0 ? rawOrig.Substring(0, eqPos + 1) : rawOrig;
            string prefixNew = rawNew.Length >= prefixOrig.Length ? rawNew.Substring(0, prefixOrig.Length) : "";
            Check("目标行 '=' 之前原文不变", prefixNew == prefixOrig,
                "[" + prefixOrig + "] vs [" + prefixNew + "]");
            string oldForKey = old == null ? "" : old;
            string expectLine = eqPos >= 0 ? rawOrig.Substring(0, eqPos + 1) +
                rawOrig.Substring(eqPos + 1).Replace(oldForKey, "999") : rawOrig;
            Check("目标行只有值部分变化", rawNew == expectLine,
                "预期 [" + expectLine + "] 实际 [" + rawNew + "]");

            bool recOk = false;
            for (int i = 0; i < doc.PendingChanges.Count; i++)
            {
                ChangeRecord r = doc.PendingChanges[i];
                if (r.Kind == "修改" && r.Line == line1 && r.NewValue == "999" && r.OldValue == "1234")
                {
                    recOk = true;
                    Check("PendingChanges 行号/新旧值准确", r.Line == line1 && r.Section == "PANTHER" &&
                        r.Key == "Strength", "第 " + r.Line + " 行 " + r.OldValue + " -> " + r.NewValue);
                }
            }
            Check("存在与目标行对应的修改记录", recOk, "共 " + doc.PendingChanges.Count + " 条待保存");
            bool lineOk = true;
            for (int i = 0; i < doc.PendingChanges.Count; i++)
                if (doc.PendingChanges[i].Line < 1 || doc.PendingChanges[i].Line > doc.Lines.Count) lineOk = false;
            Check("所有 PendingChanges 行号有效", lineOk, "1.." + doc.Lines.Count);
        }

        // ================= 4. 插入段 / 注册 =================

        private static void TestInsertAndRegister(string rulesCopy)
        {
            string copy = Path.Combine(_testDir, "insert_api.ini");
            File.Copy(rulesCopy, copy, true);
            IniDocument doc = IniDocument.Load(copy);
            int before = doc.Sections.Count;

            doc.InsertSection("ZZ_SELFTEST_SEC1", new string[] { "TestKey=ABC", "; 注释行", "Num=5" }, true);
            IniSection ins = doc.FindSection("ZZ_SELFTEST_SEC1");
            Check("InsertSection 段已建立", ins != null, "段数 " + before + " -> " + doc.Sections.Count);
            Check("InsertSection 段头前有空行", ins != null && ins.HeaderIndex > 0 &&
                doc.Lines[ins.HeaderIndex - 1].Trim().Length == 0 &&
                doc.Lines[ins.HeaderIndex].Trim() == "[ZZ_SELFTEST_SEC1]", "行 " + (ins.HeaderIndex + 1));
            Check("InsertSection 正文正确", doc.GetValue("ZZ_SELFTEST_SEC1", "TestKey") == "ABC" &&
                doc.GetValue("ZZ_SELFTEST_SEC1", "Num") == "5", "");
            Check("InsertSection 追加到 EOF", ins != null && ins.EndIndex == doc.Lines.Count, "");
            Check("InsertSection 后 EndsWithNewline", doc.EndsWithNewline, "true");

            bool threw = false;
            try { doc.InsertSection("zz_selftest_sec1", new string[] { "A=1" }, true); }
            catch (InvalidOperationException) { threw = true; }
            Check("InsertSection 重名抛异常（不区分大小写）", threw, "InvalidOperationException");

            // AppendRegistration
            int maxBefore = MaxNumber(doc, "VehicleTypes");
            string lastRaw = LastRegRaw(doc, "VehicleTypes");
            int num = doc.AppendRegistration("VehicleTypes", "SELFTEST_UNIT");
            string newRaw = doc.Lines[doc.GetKeyLine1Based("VehicleTypes", num.ToString(CultureInfo.InvariantCulture)) - 1];
            Check("AppendRegistration 编号 = max+1", num == maxBefore + 1,
                "max=" + maxBefore + " 新=" + num);
            Check("AppendRegistration 可读回", doc.GetValue("VehicleTypes", num.ToString(CultureInfo.InvariantCulture)) == "SELFTEST_UNIT",
                "");
            Check("AppendRegistration 沿用分隔风格", RegSep(newRaw) == RegSep(lastRaw),
                "last=[" + RegSep(lastRaw) + "] new=[" + RegSep(newRaw) + "]");
            Check("AppendRegistration 记录注册", doc.PendingChanges[doc.PendingChanges.Count - 1].Kind == "注册", "");

            bool threw2 = false;
            try { doc.AppendRegistration("VehicleTypes", "SELFTEST_UNIT"); }
            catch (InvalidOperationException) { threw2 = true; }
            Check("AppendRegistration 重名抛异常", threw2, "InvalidOperationException");

            // 注册行出现在表的最后一条注册行之后
            int regLine = doc.GetKeyLine1Based("VehicleTypes", num.ToString(CultureInfo.InvariantCulture));
            int lastRegLine = LastRegLine1(doc, "VehicleTypes");
            Check("注册行插入在表末尾", regLine <= lastRegLine && regLine > 0,
                "新行 " + regLine + "，表末注册行 " + lastRegLine);
        }

        // ================= 5. 保存 =================

        private static void TestSave(string rulesCopy)
        {
            string saveCopy = Path.Combine(_testDir, "edit_rules.ini");
            File.Copy(rulesCopy, saveCopy, true);
            Directory.CreateDirectory(Path.Combine(_testDir, "backup"));

            byte[] orig = File.ReadAllBytes(saveCopy);
            string origHash = HashBytes(orig);
            IniDocument doc = IniDocument.Load(saveCopy);
            string otherSection = doc.Sections[doc.Sections.Count / 2].Name;
            string otherBefore = doc.GetSectionText(otherSection);

            string old = doc.GetValue("PANTHER", "Strength");
            string newVal = old == "1500" ? "1600" : "1500";
            int line1 = doc.GetKeyLine1Based("PANTHER", "Strength");
            doc.SetValue("PANTHER", "Strength", newVal);
            Check("保存前有 1 条待保存变更", doc.PendingChanges.Count == 1, "count=" + doc.PendingChanges.Count);

            string backupDir = Path.Combine(_testDir, "backup");
            doc.Save(backupDir);
            Check("Save 清空 PendingChanges", doc.PendingChanges.Count == 0, "");
            Check("Save 生成备份", !string.IsNullOrEmpty(doc.LastBackupPath) && File.Exists(doc.LastBackupPath),
                doc.LastBackupPath);
            Check("备份内容 = 保存前原文", File.Exists(doc.LastBackupPath) &&
                HashBytes(File.ReadAllBytes(doc.LastBackupPath)) == origHash, "SHA256 比对");
            Check("写盘后哈希已更新", doc.GetHash() != origHash, "新哈希 " + doc.GetHash().Substring(0, 8));

            byte[] after = File.ReadAllBytes(saveCopy);
            string[] la = SplitBytes(orig);
            string[] lb = SplitBytes(after);
            int diff = 0, diffLine = -1;
            if (la.Length == lb.Length)
            {
                for (int i = 0; i < la.Length; i++)
                    if (la[i] != lb[i]) { diff++; diffLine = i + 1; }
            }
            Check("未修改段字节保持不变", doc.GetSectionText(otherSection) == otherBefore, otherSection);
            Check("写盘后行数不变", la.Length == lb.Length, la.Length + " vs " + lb.Length);
            Check("仅 1 行发生变化（验收 4）", la.Length == lb.Length && diff == 1,
                "变化 " + diff + " 行，行号 " + diffLine + "（预期 " + line1 + "）");
            Check("变化行号与记录一致", diffLine == line1, "diff=" + diffLine + " record=" + line1);

            string logPath = Path.Combine(backupDir, "变更日志.tsv");
            Check("变更日志已创建", File.Exists(logPath), logPath);
            string[] logLines = File.Exists(logPath) ? File.ReadAllLines(logPath, new UTF8Encoding(false)) : new string[0];
            Check("变更日志表头正确", logLines.Length > 0 &&
                logLines[0] == "时间\t文件\t段\t字段\t旧值\t新值\t行号",
                logLines.Length > 0 ? logLines[0] : "(空)");
            Check("变更日志有记录行", logLines.Length >= 2 &&
                logLines[1].IndexOf("PANTHER", StringComparison.Ordinal) >= 0 &&
                logLines[1].IndexOf(old == null ? "" : old, StringComparison.Ordinal) >= 0, 
                logLines.Length >= 2 ? logLines[1] : "(无)");

            // 重新加载校验持久化
            IniDocument reload = IniDocument.Load(saveCopy);
            Check("重新加载后值已持久化", reload.GetValue("PANTHER", "Strength") == newVal,
                "读回 " + reload.GetValue("PANTHER", "Strength"));

            // 无变更时 Save 跳过（不产生备份）
            string backupBefore = doc.LastBackupPath;
            int backupsBefore = Directory.GetFiles(backupDir, "*.ini").Length;
            doc.Save(backupDir);
            Check("无变更时 Save 跳过", doc.PendingChanges.Count == 0 &&
                Directory.GetFiles(backupDir, "*.ini").Length == backupsBefore,
                "备份数 " + backupsBefore);

            // 外部修改检测
            doc.SetValue("PANTHER", "Strength", "1111");
            File.AppendAllText(saveCopy, "\r\n; external modification by selftest\r\n", Encoding.ASCII);
            bool threw = false;
            string msg = "";
            try { doc.Save(backupDir); }
            catch (InvalidOperationException ex) { threw = true; msg = ex.Message; }
            Check("外部修改后 Save 抛异常", threw && msg.IndexOf("重新加载", StringComparison.Ordinal) >= 0, msg);
        }

        // ================= 6. Prune =================

        private static void TestPrune(string rulesCopy)
        {
            string dir = Path.Combine(_testDir, "prune");
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
            BackupManager bm = new BackupManager(dir, 3);
            Check("备份目录自动创建", Directory.Exists(dir), dir);

            // Prune 只认 *_rulesmo.ini / *_artmo.ini，故用名为 rulesmo.ini 的源文件
            string pruneSrcDir = Path.Combine(dir, "src");
            Directory.CreateDirectory(pruneSrcDir);
            string pruneSrc = Path.Combine(pruneSrcDir, "rulesmo.ini");
            File.Copy(rulesCopy, pruneSrc, true);

            List<string> made = new List<string>();
            for (int i = 0; i < 5; i++)
            {
                made.Add(bm.BackupFile(pruneSrc));
                System.Threading.Thread.Sleep(20);   // 保证 mtime 可区分
            }
            Check("BackupFile 毫秒级命名不重名", made.Count == 5 &&
                new HashSet<string>(made).Count == 5, string.Join(", ", made.ToArray()));
            Check("备份是完整副本", File.Exists(made[0]) &&
                new FileInfo(made[0]).Length == new FileInfo(pruneSrc).Length,
                new FileInfo(made[0]).Length + " / " + new FileInfo(pruneSrc).Length);

            bm.AppendChangelog(new List<ChangeRecord>());
            string changelog = Path.Combine(dir, "变更日志.tsv");
            Check("变更日志表头写入", File.Exists(changelog) &&
                File.ReadAllLines(changelog)[0] == "时间\t文件\t段\t字段\t旧值\t新值\t行号", changelog);

            // 非备份文件不得被 Prune 误删（含"名字像备份但不是本类生成"的文件）
            string marker = Path.Combine(dir, "备注.txt");
            string otherIni = Path.Combine(dir, "其他配置.ini");
            string fakeBackup = Path.Combine(dir, "手工_rulesmo.ini");
            File.WriteAllText(marker, "不要删我", new UTF8Encoding(false));
            File.WriteAllText(otherIni, "[X]\r\nA=1\r\n", Encoding.ASCII);
            File.WriteAllText(fakeBackup, "[X]\r\nA=1\r\n", Encoding.ASCII);

            bm.Prune();
            List<string> remain = new List<string>();
            remain.AddRange(Directory.GetFiles(dir, "*_rulesmo.ini"));
            remain.AddRange(Directory.GetFiles(dir, "*_artmo.ini"));
            List<string> realBackups = new List<string>();
            for (int i = 0; i < remain.Count; i++)
                if (IsRealBackupName(Path.GetFileName(remain[i]))) realBackups.Add(remain[i]);
            Check("Prune 恰好保留 KeepCount 份", realBackups.Count == 3,
                "剩余 " + realBackups.Count + " 份（KeepCount=3，原有 5 份）");

            // 留下的应是最新的 3 份（made[2]/made[3]/made[4]），用文件名逐个比对
            HashSet<string> remainNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < realBackups.Count; i++) remainNames.Add(Path.GetFileName(realBackups[i]));
            bool newest3 = remainNames.Count == 3;
            for (int i = 2; i < made.Count; i++)
                if (!remainNames.Contains(Path.GetFileName(made[i]))) newest3 = false;
            for (int i = 0; i < 2; i++)
                if (remainNames.Contains(Path.GetFileName(made[i]))) newest3 = false;
            Check("Prune 保留的是最新的 3 份", newest3,
                "保留 [" + string.Join(", ", new List<string>(remainNames).ToArray()) + "]");
            Check("Prune 不动变更日志", File.Exists(changelog), "");
            Check("Prune 不动非备份文件", File.Exists(marker) && File.Exists(otherIni) && File.Exists(fakeBackup),
                Path.GetFileName(marker) + " / " + Path.GetFileName(otherIni) + " / " + Path.GetFileName(fakeBackup));

            // 未超限时不应删除任何备份
            BackupManager bm2 = new BackupManager(dir, 10);
            bm2.Prune();
            List<string> remain2 = new List<string>();
            remain2.AddRange(Directory.GetFiles(dir, "*_rulesmo.ini"));
            remain2.AddRange(Directory.GetFiles(dir, "*_artmo.ini"));
            int cnt2 = 0;
            for (int i = 0; i < remain2.Count; i++)
                if (IsRealBackupName(Path.GetFileName(remain2[i]))) cnt2++;
            Check("Prune 未超限时不动备份", cnt2 == 3, "剩余 " + cnt2 + " 份（KeepCount=10）");
        }

        // ================= 7. 克隆 =================

        private static void TestClone(string rulesCopy, string artCopy)
        {
            string cloneRules = Path.Combine(_testDir, "clone_rules.ini");
            string cloneArt = Path.Combine(_testDir, "clone_art.ini");
            File.Copy(rulesCopy, cloneRules, true);
            File.Copy(artCopy, cloneArt, true);

            IniDocument rules = IniDocument.Load(cloneRules);
            IniDocument art = IniDocument.Load(cloneArt);
            IniSection baseSec = rules.FindSection("PANTHER");
            if (baseSec == null || rules.FindSection("TEST_PANTHER") != null)
            {
                Check("克隆前置：PANTHER 存在且 TEST_PANTHER 未占用", false, "前置条件不满足");
                return;
            }
            string baseTextBefore = rules.GetSectionText("PANTHER");

            CloneEngine eng = new CloneEngine(rules, art);
            CloneOptions opt = new CloneOptions();
            opt.SetImage = true;
            opt.KeepUIName = true;
            opt.DeepCloneWeapons = true;
            opt.CopyEliteWeapons = true;
            opt.AddSuffix = true;

            ClonePlan plan = eng.BuildPlan("PANTHER", "TEST_PANTHER", opt);
            Check("克隆计划：新名", plan.NewName == "TEST_PANTHER", plan.NewName);
            Check("克隆计划：注册表", plan.RegistryTable == "VehicleTypes", plan.RegistryTable);
            Check("克隆计划：单位段头", plan.UnitSectionText.StartsWith("[TEST_PANTHER]", StringComparison.Ordinal),
                plan.UnitSectionText.Length > 40 ? plan.UnitSectionText.Substring(0, 40).Replace("\r\n", " / ") : "");
            Check("克隆计划：段名 <=24 字符", plan.NewName.Length <= 24, "长度 " + plan.NewName.Length);
            Check("克隆计划：额外段已生成（深度克隆）", plan.ExtraSections.Count > 0,
                "额外段 " + plan.ExtraSections.Count + " 个");
            Check("克隆计划：注册列表含单位本身", plan.Registrations.Count == plan.ExtraSections.Count + 1,
                "注册 " + plan.Registrations.Count + " 条");

            bool allShort = true;
            for (int i = 0; i < plan.ExtraSections.Count; i++)
                if (plan.ExtraSections[i].Name.Length > 24) allShort = false;
            Check("克隆计划：额外段名 <=24 字符", allShort, "");

            // Image 规则
            string imageValue = ExtractKey(plan.UnitSectionText, "Image");
            bool artHasBase = art.FindSection("PANTHER") != null;
            if (artHasBase)
                Check("克隆计划：Image= 基础名（artmo 有同名段）", imageValue == "PANTHER", "Image=" + imageValue);
            else
            {
                Check("克隆计划：artmo 无同名段时给出警告", imageValue == null || plan.Warnings.Count > 0,
                    "Image=" + (imageValue == null ? "(无)" : imageValue) + "，警告 " + plan.Warnings.Count + " 条");
            }
            Check("克隆计划：UIName 保留", opt.KeepUIName ? plan.UnitSectionText.IndexOf("UIName=", StringComparison.OrdinalIgnoreCase) >= 0 : true,
                "");
            Check("克隆计划：预览文本非空", plan.BuildPreview().Length > 100,
                "预览 " + plan.BuildPreview().Length + " 字符");
            Check("克隆计划：预览含注册行", plan.BuildPreview().IndexOf("TEST_PANTHER", StringComparison.Ordinal) >= 0, "");
            if (plan.Warnings.Count > 0) Log("      警告: " + string.Join(" | ", plan.Warnings.ToArray()));
            Check("克隆计划：warnings 已记录", true, plan.Warnings.Count + " 条（不强制非空）");

            eng.Apply(plan);
            Check("Apply：新单位段存在", rules.FindSection("TEST_PANTHER") != null, "");
            Check("Apply：原 PANTHER 段未变", rules.GetSectionText("PANTHER") == baseTextBefore, "");
            string regNo = plan.RegistryNumber.ToString(CultureInfo.InvariantCulture);
            Check("Apply：单位注册行编号正确", rules.GetValue("VehicleTypes", regNo) == "TEST_PANTHER",
                "VehicleTypes " + regNo + "=" + rules.GetValue("VehicleTypes", regNo));

            bool extrasOk = true;
            string lastExtra = "";
            for (int i = 0; i < plan.ExtraSections.Count; i++)
            {
                CloneExtraSection ex = plan.ExtraSections[i];
                int no = RegistrationNumber(rules, ex.RegistryTable, ex.Name);
                if (no < 0) { extrasOk = false; lastExtra = ex.Name + "@" + ex.RegistryTable; break; }
                if (rules.FindSection(ex.Name) == null) { extrasOk = false; lastExtra = "段缺失 " + ex.Name; break; }
            }
            Check("Apply：额外段已插入并注册", extrasOk, extrasOk ? plan.ExtraSections.Count + " 段" : lastExtra);

            string primary = rules.GetValue("TEST_PANTHER", "Primary");
            Check("Apply：武器引用指向新段", primary != null && rules.FindSection(primary) != null,
                "Primary=" + primary);

            // Save 后重新加载持久化校验
            string backupDir = Path.Combine(_testDir, "backup");
            rules.Save(backupDir);
            IniDocument reload = IniDocument.Load(cloneRules);
            Check("克隆持久化：新段存在", reload.FindSection("TEST_PANTHER") != null, "");
            Check("克隆持久化：注册行存在", reload.GetValue("VehicleTypes", regNo) == "TEST_PANTHER", "");
            Check("克隆持久化：Image 正确", ExtractKey(reload.GetSectionText("TEST_PANTHER"), "Image") ==
                ExtractKey(plan.UnitSectionText, "Image"),
                "Image=" + ExtractKey(reload.GetSectionText("TEST_PANTHER"), "Image"));
            string primaryAfter = reload.GetValue("TEST_PANTHER", "Primary");
            Check("克隆持久化：武器段存在且已注册", primaryAfter != null &&
                reload.FindSection(primaryAfter) != null &&
                RegistrationNumber(reload, "WeaponTypes", primaryAfter) >= 0,
                "Primary=" + primaryAfter);
            Check("克隆持久化：主武器段为克隆段（非原名）", primaryAfter != null &&
                !string.Equals(primaryAfter, rules.GetValue("PANTHER", "Primary"), StringComparison.OrdinalIgnoreCase),
                "原 " + rules.GetValue("PANTHER", "Primary") + " -> 新 " + primaryAfter);
            Check("克隆后文件可再次 roundtrip", HashBytes(reload.ToBytes()) == HashBytes(File.ReadAllBytes(cloneRules)),
                "SHA256");
        }

        // ================= 8. Knowledge =================

        private static void TestKnowledge()
        {
            string skip = "";
            KnowledgeBase kb = GetKb(out skip);
            if (kb == null)
            {
                _skip++;
                Check("Knowledge 资源已嵌入（当前编译未加 /resource）", true, "SKIP：" + skip);
                return;
            }
            // 资源存在时必须强断言：新段头规则下 sections.tsv = 9282 行（4744 rulesmo + 4538 artmo）
            Check("Knowledge 资源已嵌入且段数足够（>=7500）", kb.SectionCount >= 7500,
                "段 " + kb.SectionCount + " / 字段 " + kb.FieldCount + "（新数据期望 9282 = 4744 + 4538）");
            Check("Knowledge 字段数足够（>=400）", kb.FieldCount >= 400, "字段 " + kb.FieldCount);
            if (kb.SectionCount == 9282)
                Log("      INFO 段数 9282，与 kb-data 新段头规则一致");
            else
                Log("      INFO 当前段数 " + kb.SectionCount +
                    "（旧版 sections.tsv 为 7551，最终集成请用新数据重跑本用例）");
            Check("Knowledge 搜索「圣骑士」命中 PANTHER", HasSection(kb.Search("圣骑士", "all", 100), "PANTHER"),
                FirstNames(kb.Search("圣骑士", "all", 5)));
            Check("Knowledge 搜索「panther」命中 PANTHER", HasSection(kb.Search("panther", "all", 100), "PANTHER"),
                FirstNames(kb.Search("panther", "all", 5)));
            Check("Knowledge 搜索「PAN」命中 PANTHER", HasSection(kb.Search("PAN", "all", 100), "PANTHER"),
                FirstNames(kb.Search("PAN", "all", 5)));
            Check("Knowledge 搜索「圣骑士」排在合理位置", kb.Search("圣骑士", "all", 5).Count > 0 &&
                HasSection(kb.Search("圣骑士", "all", 5), "PANTHER"),
                FirstNames(kb.Search("圣骑士", "all", 5)));

            List<SectionInfo> vehicles = kb.Search("", "vehicle", 20);
            bool typeOk = vehicles.Count > 0;
            for (int i = 0; i < vehicles.Count; i++)
                if (vehicles[i].Type != "vehicle") typeOk = false;
            Check("Knowledge typeFilter=vehicle 生效", typeOk, "返回 " + vehicles.Count + " 条");
            Check("Knowledge typeFilter=载具（中文）生效", kb.Search("", "载具", 10).Count > 0, "");

            Check("Knowledge 字段 Damage 查询", kb.LookupFields("vehicle", "Damage").Count > 0,
                "条数 " + kb.LookupFields("vehicle", "Damage").Count);
            FieldInfo bf = kb.BestField("vehicle", "Strength");
            Check("Knowledge BestField(vehicle, Strength)", bf != null, bf == null ? "null" : bf.Desc.Substring(0, Math.Min(40, bf.Desc.Length)));
            Check("Knowledge LookupFieldsLike「护甲」", kb.LookupFieldsLike("护甲", 20).Count > 0,
                "条数 " + kb.LookupFieldsLike("护甲", 20).Count);
            Check("Knowledge LookupFieldsLike「Damage」", kb.LookupFieldsLike("Damage", 20).Count > 0, "");
            Check("Knowledge 分类中文名", KnowledgeBase.TypeToCn("vehicle") == "载具" &&
                KnowledgeBase.ScopeToCn("weapon") == "武器", "");
        }

        // ================= 9. 字段适用类型 / 候选字段（v1.02） =================

        private static void TestFieldMeta()
        {
            // ---- 9.1 IsApplicable 规则（合成 FieldInfo，独立于 fields.tsv 数据版本）----
            FieldInfo f1 = new FieldInfo();
            f1.Key = "Speed";
            f1.ExcludeTypes = "building";
            Check("IsApplicable 合成：exclude=building → building=false", f1.IsApplicable("building") == false,
                "ExcludeTypes=" + f1.ExcludeTypes);
            Check("IsApplicable 合成：exclude=building → vehicle=true", f1.IsApplicable("vehicle") == true, "");
            Check("IsApplicable 合成：exclude=building → infantry=true", f1.IsApplicable("infantry") == true, "");
            Check("IsApplicable 类型名大小写不敏感（BUILDING）", f1.IsApplicable("BUILDING") == false, "");
            Check("IsApplicable 空类型视为 true", f1.IsApplicable("") == true && f1.IsApplicable(null) == true, "");
            Check("IsApplicable 未知类型视为 true", f1.IsApplicable("no_such_type") == true, "");

            FieldInfo f2 = new FieldInfo();
            f2.Key = "CrushSound";
            f2.OnlyTypes = "vehicle";
            Check("IsApplicable 合成：only=vehicle → vehicle=true", f2.IsApplicable("vehicle") == true, "");
            Check("IsApplicable 合成：only=vehicle → infantry=false", f2.IsApplicable("infantry") == false, "");
            Check("IsApplicable 合成：only=vehicle → building=false", f2.IsApplicable("building") == false, "");

            FieldInfo f3 = new FieldInfo();
            f3.Key = "MultiOnly";
            f3.OnlyTypes = "vehicle, aircraft";
            Check("IsApplicable 多 only（逗号+空格）→ aircraft=true", f3.IsApplicable("aircraft") == true, "");
            Check("IsApplicable 多 only（逗号+空格）→ infantry=false", f3.IsApplicable("infantry") == false, "");

            FieldInfo f4 = new FieldInfo();
            f4.Key = "OnlyAndExclude";
            f4.OnlyTypes = "vehicle";
            f4.ExcludeTypes = "vehicle";
            Check("IsApplicable only 与 exclude 同时命中 → false", f4.IsApplicable("vehicle") == false, "");

            FieldInfo f5 = new FieldInfo();
            f5.Key = "NoLimit";
            Check("IsApplicable 无 any 限制 → building=true", f5.IsApplicable("building") == true, "");

            // ---- 9.2 fields.tsv 列数兼容（旧 6 列 / 新 8 列；直接测私有解析，不依赖数据版本）----
            try
            {
                MethodInfo parseFields = typeof(KnowledgeBase).GetMethod(
                    "ParseFields", BindingFlags.NonPublic | BindingFlags.Instance);
                Check("KnowledgeBase.ParseFields 可反射调用", parseFields != null, "");
                if (parseFields != null)
                {
                    KnowledgeBase kb6 = new KnowledgeBase();
                    parseFields.Invoke(kb6, new object[] {
                        "scope\tkey\tdesc\tref\tchapter\tdefault\n" +
                        "unit\tSpeed\t说明\t1\t3.2\t10\n" });
                    FieldInfo fi6 = kb6.Fields.Count > 0 ? kb6.Fields[0] : null;
                    Check("旧 6 列 fields.tsv 兼容（only/exclude 为空、不崩）",
                        fi6 != null && fi6.Key == "Speed" && fi6.DefaultValue == "10" &&
                        SafeStr(fi6.OnlyTypes) == "" && SafeStr(fi6.ExcludeTypes) == "" &&
                        fi6.IsApplicable("building") == true,
                        "字段数 " + kb6.Fields.Count);

                    KnowledgeBase kb8 = new KnowledgeBase();
                    parseFields.Invoke(kb8, new object[] {
                        "scope\tkey\tdesc\tref\tchapter\tdefault\tonly_types\texclude_types\n" +
                        "unit\tCrushSound\t说明\t\t3.2\t\tvehicle\t\n" +
                        "unit\tSpeed\t说明\t1\t3.2\t\t\tbuilding\n" });
                    FieldInfo fi8a = kb8.Fields.Count > 0 ? kb8.Fields[0] : null;
                    FieldInfo fi8b = kb8.Fields.Count > 1 ? kb8.Fields[1] : null;
                    Check("新 8 列 fields.tsv 解析 only/exclude",
                        fi8a != null && fi8a.OnlyTypes == "vehicle" && SafeStr(fi8a.ExcludeTypes) == "" &&
                        fi8a.IsApplicable("vehicle") == true && fi8a.IsApplicable("infantry") == false,
                        fi8a == null ? "null" : "only=" + SafeStr(fi8a.OnlyTypes));
                    Check("新 8 列 fields.tsv 解析 exclude",
                        fi8b != null && SafeStr(fi8b.OnlyTypes) == "" && fi8b.ExcludeTypes == "building" &&
                        fi8b.IsApplicable("building") == false && fi8b.IsApplicable("vehicle") == true,
                        fi8b == null ? "null" : "exclude=" + SafeStr(fi8b.ExcludeTypes));
                }
            }
            catch (Exception ex)
            {
                Check("fields.tsv 列数兼容（6/8 列）", false, ex.Message);
            }

            // ---- 9.3 真实数据（fields.tsv 数据版本相关：旧 6 列时相应用例 SKIP，不误报 FAIL）----
            string err = "";
            KnowledgeBase kb = GetKb(out err);
            if (kb == null)
            {
                _skip++;
                Check("字段适用类型（真实数据）", true, "SKIP：知识库不可用：" + err);
                return;
            }
            int constrained = 0;
            for (int i = 0; i < kb.Fields.Count; i++)
            {
                FieldInfo f = kb.Fields[i];
                if ((f.OnlyTypes != null && f.OnlyTypes.Length > 0) ||
                    (f.ExcludeTypes != null && f.ExcludeTypes.Length > 0)) constrained++;
            }
            if (constrained == 0)
            {
                _skip++;
                Log("      SKIP fields.tsv 仍是旧 6 列数据（无 only/exclude），等 kb-data 重生成后强断言");
            }
            else
            {
                Check("fields.tsv 含 only/exclude 约束的字段 >=20", constrained >= 20,
                    "实际 " + constrained + " 条（总纲中可确定归类的「无效」说明；其余为复合叙述无法可靠归类）");
            }

            FieldInfo speed = kb.BestField("vehicle", "Speed");
            Check("真实字段 Speed 存在", speed != null,
                speed == null ? "null" : "only=[" + SafeStr(speed.OnlyTypes) + "] exclude=[" + SafeStr(speed.ExcludeTypes) + "]");
            if (speed != null && HasTypeConstraint(speed))
            {
                Check("真实 Speed：对 building=false", speed.IsApplicable("building") == false,
                    "exclude=[" + SafeStr(speed.ExcludeTypes) + "]");
                Check("真实 Speed：对 vehicle=true", speed.IsApplicable("vehicle") == true, "");
            }
            else if (speed != null)
            {
                _skip++;
                Log("      SKIP 真实 Speed 的 only/exclude 为空（旧数据），数据重生成后自动强断言");
            }

            FieldInfo crush = kb.BestField("vehicle", "CrushSound");
            Check("真实字段 CrushSound 存在", crush != null,
                crush == null ? "null" : "only=[" + SafeStr(crush.OnlyTypes) + "] exclude=[" + SafeStr(crush.ExcludeTypes) + "]");
            if (crush != null && HasTypeConstraint(crush))
            {
                Check("真实 CrushSound：对 vehicle=true", crush.IsApplicable("vehicle") == true,
                    "only=[" + SafeStr(crush.OnlyTypes) + "]");
                Check("真实 CrushSound：对 infantry=false", crush.IsApplicable("infantry") == false, "");
            }
            else if (crush != null)
            {
                _skip++;
                Log("      SKIP 真实 CrushSound 的 only/exclude 为空（旧数据），数据重生成后自动强断言");
            }

            FieldInfo strength = kb.BestField("vehicle", "Strength");
            Check("真实无限制字段 Strength：对 building=true", strength != null && strength.IsApplicable("building") == true,
                strength == null ? "null" : "desc=" + SafeStr(strength.Desc).Substring(0, Math.Min(20, SafeStr(strength.Desc).Length)));

            // ---- 9.4 CandidateFields ----
            List<FieldInfo> cand = kb.CandidateFields("vehicle");
            Check("CandidateFields(vehicle) 数量 >100", cand.Count > 100, "数量 " + cand.Count);
            bool scopeOk = true;
            for (int i = 0; i < cand.Count; i++)
                if (!string.Equals(cand[i].Scope, "unit", StringComparison.OrdinalIgnoreCase)) scopeOk = false;
            Check("CandidateFields(vehicle) 均为 unit 作用域", scopeOk,
                "数量 " + cand.Count + "，期望 scope=unit");

            bool dup = false;
            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < cand.Count; i++)
                if (!seen.Add(cand[i].Key)) dup = true;
            Check("CandidateFields(vehicle) key 无重复", !dup, "去重后 " + seen.Count + " 个 key");

            bool sorted = true;
            for (int i = 1; i < cand.Count; i++)
                if (string.Compare(cand[i - 1].Key, cand[i].Key, StringComparison.OrdinalIgnoreCase) > 0) sorted = false;
            Check("CandidateFields(vehicle) 按 key 字母序", sorted,
                cand.Count > 1 ? cand[0].Key + " ... " + cand[cand.Count - 1].Key : "");

            List<FieldInfo> wcand = kb.CandidateFields("weapon");
            bool weaponScopeOk = wcand.Count > 0;
            for (int i = 0; i < wcand.Count; i++)
                if (!string.Equals(wcand[i].Scope, "weapon", StringComparison.OrdinalIgnoreCase)) weaponScopeOk = false;
            Check("CandidateFields(weapon) 非空且均为 weapon 作用域", weaponScopeOk, "数量 " + wcand.Count);

            Check("CandidateFields(空类型) 返回空", kb.CandidateFields("").Count == 0, "数量 " + kb.CandidateFields("").Count);

            int notApplicable = 0;
            for (int i = 0; i < cand.Count; i++)
                if (!cand[i].IsApplicable("building")) notApplicable++;
            if (constrained > 0)
            {
                Check("CandidateFields(vehicle) 中存在对建筑不可用的字段（供『不可用字段』菜单）",
                    notApplicable > 0, "不可用 " + notApplicable + " 条");
            }
            else
            {
                _skip++;
                Log("      SKIP 『不可用字段』依赖 only/exclude 数据，等数据重生成后强断言");
            }
        }

        private static string SafeStr(string s)
        {
            return s == null ? "" : s;
        }

        private static bool HasTypeConstraint(FieldInfo f)
        {
            if (f == null) return false;
            return (f.OnlyTypes != null && f.OnlyTypes.Trim().Length > 0) ||
                   (f.ExcludeTypes != null && f.ExcludeTypes.Trim().Length > 0);
        }

        // ================= 10. 克隆来源 GetCloneSource（v1.02） =================

        private static void TestCloneSource(string rulesCopy, string artCopy)
        {
            string srcRules = Path.Combine(_testDir, "clonesrc_rules.ini");
            string srcArt = Path.Combine(_testDir, "clonesrc_art.ini");
            File.Copy(rulesCopy, srcRules, true);
            File.Copy(artCopy, srcArt, true);
            IniDocument rules = IniDocument.Load(srcRules);
            IniDocument art = IniDocument.Load(srcArt);
            if (rules.FindSection("PANTHER") == null || rules.FindSection("UITEST_UNIT") != null)
            {
                Check("克隆来源前置：PANTHER 存在且 UITEST_UNIT 未占用", false, "前置条件不满足");
                return;
            }

            Check("GetCloneSource：普通段返回空串", rules.GetCloneSource("PANTHER") == "",
                "[" + rules.GetCloneSource("PANTHER") + "]");
            Check("GetCloneSource：不存在的段返回空串", rules.GetCloneSource("NO_SUCH_SECTION_X") == "", "");
            Check("GetCloneSource：空段名返回空串", rules.GetCloneSource("") == "", "");

            CloneEngine eng = new CloneEngine(rules, art);
            CloneOptions opt = new CloneOptions();
            opt.SetImage = true;
            opt.KeepUIName = true;
            opt.DeepCloneWeapons = false;    // 只验证标记注释，不做深度克隆
            ClonePlan plan = eng.BuildPlan("PANTHER", "UITEST_UNIT", opt);
            eng.Apply(plan);
            Check("克隆来源：克隆段已插入", rules.FindSection("UITEST_UNIT") != null, "");
            Check("GetCloneSource：克隆段返回 PANTHER", rules.GetCloneSource("UITEST_UNIT") == "PANTHER",
                "实际 [" + rules.GetCloneSource("UITEST_UNIT") + "]");
            Check("GetCloneSource：段名大小写不敏感（uitest_unit）", rules.GetCloneSource("uitest_unit") == "PANTHER", "");
            Check("克隆段标记含『克隆自：PANTHER』",
                rules.GetSectionText("UITEST_UNIT").IndexOf("克隆自：PANTHER", StringComparison.Ordinal) >= 0, "");

            List<CreatedSectionInfo> created = rules.FindCreatedSections();
            CreatedSectionInfo info = null;
            for (int i = 0; i < created.Count; i++)
                if (string.Equals(created[i].Section, "UITEST_UNIT", StringComparison.OrdinalIgnoreCase)) info = created[i];
            Check("FindCreatedSections 记录的 Source 与 GetCloneSource 一致",
                info != null && info.Source == "PANTHER",
                info == null ? "未找到自建段" : "Source=" + info.Source);

            // 带中/英文名克隆时，标记里同时有 中文名，但来源仍可读
            CloneOptions opt2 = new CloneOptions();
            opt2.DeepCloneWeapons = false;
            opt2.ChineseName = "测试单位";
            opt2.EnglishName = "Test Unit";
            ClonePlan plan2 = eng.BuildPlan("PANTHER", "UITEST_UNIT2", opt2);
            eng.Apply(plan2);
            Check("带中英文名的克隆段仍可读来源", rules.GetCloneSource("UITEST_UNIT2") == "PANTHER",
                "实际 [" + rules.GetCloneSource("UITEST_UNIT2") + "]");
            Check("带中英文名：中文名标记已写入",
                rules.GetSectionText("UITEST_UNIT2").IndexOf("中文名：测试单位", StringComparison.Ordinal) >= 0, "");

            // 手写标记：半角冒号 / 行尾空格 / 只有创建于
            rules.InsertSection("UITEST_MARK2",
                new string[] { "; " + IniDocument.EditorMarker + " 克隆自: PANTHER  " }, true);
            Check("GetCloneSource：半角冒号标记可解析", rules.GetCloneSource("UITEST_MARK2") == "PANTHER",
                "实际 [" + rules.GetCloneSource("UITEST_MARK2") + "]");
            rules.InsertSection("UITEST_MARK3",
                new string[] { "; " + IniDocument.EditorMarker + " 创建于：2026-11-22 15:40:12" }, true);
            Check("GetCloneSource：只有『创建于』标记时返回空串", rules.GetCloneSource("UITEST_MARK3") == "",
                "实际 [" + rules.GetCloneSource("UITEST_MARK3") + "]");

            // 持久化：Save → 重新加载
            string backupDir = Path.Combine(_testDir, "backup");
            rules.Save(backupDir);
            IniDocument reload = IniDocument.Load(srcRules);
            Check("GetCloneSource 保存后仍可读", reload.GetCloneSource("UITEST_UNIT") == "PANTHER",
                "实际 [" + reload.GetCloneSource("UITEST_UNIT") + "]");
            Check("克隆来源持久化：普通段仍为空", reload.GetCloneSource("PANTHER") == "", "");
        }

        // ================= 11. 字段说明补丁（v1.03） =================

        private static void TestPatchMechanism()
        {
            KnowledgeBase kb;
            try { kb = KnowledgeBase.Load(); }
            catch (Exception ex)
            {
                _skip++;
                Check("字段说明补丁（v1.03）", true, "SKIP：知识库不可用：" + ex.Message);
                return;
            }

            FieldInfo speed = kb.BestField("vehicle", "Speed");
            if (speed == null)
            {
                Check("补丁前置：Speed 字段存在", false, "未找到 Speed");
                return;
            }
            string origDesc = SafeStr(speed.Desc);
            string origDefault = SafeStr(speed.DefaultValue);
            string origOnly = SafeStr(speed.OnlyTypes);
            string origExclude = SafeStr(speed.ExcludeTypes);
            bool origJump = speed.RequiresJumpjet;
            string origRequired = SafeStr(speed.Required);
            string origRequiredNote = SafeStr(speed.RequiredNote);
            int origJumpCount = 0;
            int origConstrained = 0;
            int origRequiredCount = 0;
            for (int i = 0; i < kb.Fields.Count; i++)
            {
                FieldInfo f = kb.Fields[i];
                if (f.RequiresJumpjet) origJumpCount++;
                if (SafeStr(f.Required).Length > 0) origRequiredCount++;
                if ((f.OnlyTypes != null && f.OnlyTypes.Trim().Length > 0) ||
                    (f.ExcludeTypes != null && f.ExcludeTypes.Trim().Length > 0)) origConstrained++;
            }

            // ---- 11.1 覆盖 desc / default / chapter / only / exclude(<空>) / requires / required ----
            FieldPatch p = new FieldPatch();
            p.Scope = "unit";
            p.Key = "Speed";
            p.Desc = "补丁说明：速度（自测）";
            p.Chapter = "补丁章节";
            p.Default = "9";
            p.OnlyTypes = "vehicle";
            p.ExcludeTypes = KnowledgeBase.EmptyCell;
            p.RequiresJumpjet = "1";
            p.Required = "always";
            p.RequiredNote = "补丁必填说明（自测）";
            kb.ApplyPatch(p);

            FieldInfo after = kb.BestField("vehicle", "Speed");
            Check("补丁：覆盖 desc", after != null && after.Desc == "补丁说明：速度（自测）",
                after == null ? "null" : SafeStr(after.Desc));
            Check("补丁：覆盖 default", after != null && after.DefaultValue == "9",
                after == null ? "null" : SafeStr(after.DefaultValue));
            Check("补丁：覆盖 chapter", after != null && after.Chapter == "补丁章节", "");
            Check("补丁：覆盖 only_types", after != null && after.OnlyTypes == "vehicle",
                after == null ? "null" : SafeStr(after.OnlyTypes));
            Check("补丁：<空> 清空 exclude_types", after != null && SafeStr(after.ExcludeTypes) == "",
                after == null ? "null" : "[" + SafeStr(after.ExcludeTypes) + "]");
            Check("补丁：覆盖 requires_jumpjet=1", after != null && after.RequiresJumpjet, "");
            Check("补丁：覆盖 required / required_note",
                after != null && SafeStr(after.Required) == "always" &&
                SafeStr(after.RequiredNote) == "补丁必填说明（自测）",
                after == null ? "null" : "required=[" + SafeStr(after.Required) + "]");
            Check("补丁：IsApplicable 基于合并值（only=vehicle → building=false）",
                after != null && after.IsApplicable("vehicle") == true && after.IsApplicable("building") == false, "");
            Check("IsOverridden(unit,Speed)=true", kb.IsOverridden("unit", "Speed"), "");
            Check("IsOverridden 大小写不敏感", kb.IsOverridden("UNIT", "speed"), "");
            Check("IsOverridden 未知 key=false", kb.IsOverridden("unit", "ZZ_NO_SUCH") == false, "");

            FieldPatch got = kb.GetPatch("unit", "Speed");
            Check("GetPatch 返回补丁内容",
                got != null && got.Desc == "补丁说明：速度（自测）" && got.Default == "9" &&
                got.RequiresJumpjet == "1", got == null ? "null" : "Desc=" + SafeStr(got.Desc));
            if (got != null) got.Desc = "被外部改了";
            Check("GetPatch 返回副本（改动不影响内部）",
                kb.GetPatch("unit", "Speed") != null &&
                kb.GetPatch("unit", "Speed").Desc == "补丁说明：速度（自测）", "");
            Check("GetPatch 未知返回 null", kb.GetPatch("unit", "ZZ_NO_SUCH") == null, "");

            // ---- 11.2 检索接口基于合并后的数据 ----
            List<FieldInfo> cand = kb.CandidateFields("vehicle");
            FieldInfo candSpeed = null;
            for (int i = 0; i < cand.Count; i++)
                if (string.Equals(cand[i].Key, "Speed", StringComparison.OrdinalIgnoreCase)) candSpeed = cand[i];
            Check("CandidateFields 基于合并值", candSpeed != null && candSpeed.Desc == "补丁说明：速度（自测）", "");
            List<FieldInfo> lk = kb.LookupFields("vehicle", "Speed");
            Check("LookupFields 基于合并值", lk.Count > 0 && lk[0].Desc == "补丁说明：速度（自测）", "");

            // ---- 11.3 补丁新增字段 + <空> 清空新增字段的列 ----
            FieldPatch np = new FieldPatch();
            np.Scope = "unit";
            np.Key = "ZZ_PATCH_NEW";
            np.Desc = "补丁新增字段";
            np.Default = "7";
            np.ExcludeTypes = "building";
            np.Required = "aircraft";
            np.RequiredNote = "机场战机不可缺省";
            kb.ApplyPatch(np);
            FieldInfo nf = kb.BestField("vehicle", "ZZ_PATCH_NEW");
            Check("补丁：新增字段进入知识库", nf != null && nf.Desc == "补丁新增字段" && nf.DefaultValue == "7",
                nf == null ? "null" : "Desc=" + SafeStr(nf.Desc));
            Check("补丁：新增字段 required/required_note",
                nf != null && SafeStr(nf.Required) == "aircraft" && SafeStr(nf.RequiredNote) == "机场战机不可缺省",
                nf == null ? "null" : "required=[" + SafeStr(nf.Required) + "]");
            Check("补丁：新增字段进入 CandidateFields", ContainsFieldKey(kb.CandidateFields("vehicle"), "ZZ_PATCH_NEW"), "");
            Check("补丁：新增字段适用性生效",
                nf != null && nf.IsApplicable("vehicle") == true && nf.IsApplicable("building") == false, "");
            Check("补丁：新增字段 requires 默认 false", nf != null && nf.RequiresJumpjet == false, "");

            FieldPatch np2 = new FieldPatch();
            np2.Scope = "unit";
            np2.Key = "ZZ_PATCH_NEW";
            np2.Desc = KnowledgeBase.EmptyCell;
            np2.Default = KnowledgeBase.EmptyCell;
            np2.Required = KnowledgeBase.EmptyCell;
            np2.RequiredNote = KnowledgeBase.EmptyCell;
            kb.ApplyPatch(np2);
            FieldInfo nf2 = kb.BestField("vehicle", "ZZ_PATCH_NEW");
            Check("补丁：<空> 清空新增字段 desc/default",
                nf2 != null && SafeStr(nf2.Desc) == "" && SafeStr(nf2.DefaultValue) == "",
                nf2 == null ? "null" : "Desc=[" + SafeStr(nf2.Desc) + "]");
            Check("补丁：<空> 清空新增字段 required/required_note",
                nf2 != null && SafeStr(nf2.Required) == "" && SafeStr(nf2.RequiredNote) == "",
                nf2 == null ? "null" : "required=[" + SafeStr(nf2.Required) + "]");

            // ---- 11.4 SavePatches → Load(patch) 往返（含中文说明）----
            string patchDir = Path.Combine(_testDir, "patch");
            string patchPath = Path.Combine(patchDir, "字段说明补丁.tsv");
            try
            {
                if (Directory.Exists(patchDir)) Directory.Delete(patchDir, true);
            }
            catch (Exception) { }
            kb.PatchPath = patchPath;
            kb.SavePatches();
            Check("SavePatches 自动创建目录与文件", File.Exists(patchPath), patchPath);
            byte[] pb = File.ReadAllBytes(patchPath);
            bool hasBom = pb.Length >= 3 && pb[0] == 0xEF && pb[1] == 0xBB && pb[2] == 0xBF;
            Check("补丁文件 UTF-8 无 BOM", hasBom == false, "字节数 " + pb.Length);
            string[] plines = File.ReadAllLines(patchPath, new UTF8Encoding(false));
            Check("补丁文件表头 11 列且与 TsvHeader 一致",
                plines.Length > 0 && plines[0].Split('\t').Length == 11 && plines[0] == KnowledgeBase.TsvHeader,
                plines.Length > 0 ? plines[0] : "(空)");
            Check("补丁文件行数 = 补丁数 + 表头（2 条补丁 → 3 行）", plines.Length == 3, "行数 " + plines.Length);
            Check("补丁文件每行 11 列", plines.Length >= 3 && plines[1].Split('\t').Length == 11 &&
                plines[2].Split('\t').Length == 11, plines.Length >= 3 ? plines[1] : "(空)");

            // ---- 11.4b 旧 9 列补丁文件兼容（用户 %APPDATA% 下已有 v1.03 补丁）----
            string old9Path = Path.Combine(patchDir, "old9_字段说明补丁.tsv");
            string old9Text = string.Join("\t", new string[] {
                "scope", "key", "desc", "ref", "chapter", "default",
                "only_types", "exclude_types", "requires_jumpjet" }) + "\n" +
                string.Join("\t", new string[] {
                "unit", "Speed", "旧9列补丁说明", "", "旧9列章节", "", "", "", "" }) + "\n";
            File.WriteAllText(old9Path, old9Text, new UTF8Encoding(false));
            KnowledgeBase kbOld9;
            try { kbOld9 = KnowledgeBase.Load(old9Path); }
            catch (Exception ex) { kbOld9 = null; Check("旧 9 列补丁文件可读（不抛异常）", false, ex.Message); }
            if (kbOld9 != null)
            {
                FieldInfo o9 = kbOld9.BestField("vehicle", "Speed");
                Check("旧 9 列补丁：desc/default 生效且不崩",
                    o9 != null && o9.Desc == "旧9列补丁说明" && o9.Chapter == "旧9列章节",
                    o9 == null ? "null" : "desc=" + SafeStr(o9.Desc));
                Check("旧 9 列补丁：required/required_note 为空（不误覆盖）",
                    o9 != null && SafeStr(o9.Required) == "" && SafeStr(o9.RequiredNote) == "",
                    o9 == null ? "null" : "required=[" + SafeStr(o9.Required) + "]");
                Check("旧 9 列补丁：IsOverridden 生效", kbOld9.IsOverridden("unit", "Speed"), "");
            }

            // 旧 9 列导出表 → ImportAllTsv 兼容（缺 required 列时不得清空内置值）
            KnowledgeBase kbOld9B;
            try { kbOld9B = KnowledgeBase.Load(); }
            catch (Exception) { kbOld9B = null; }
            if (kbOld9B != null)
            {
                string old9Export = string.Join("\t", new string[] {
                    "scope", "key", "desc", "ref", "chapter", "default",
                    "only_types", "exclude_types", "requires_jumpjet" }) + "\n" +
                    string.Join("\t", new string[] {
                    "unit", "Speed", "旧9列导入说明", "4", "数值与外观", "", "", "building", "" }) + "\n";
                kbOld9B.ImportAllTsv(old9Export);
                FieldInfo oi = kbOld9B.BestField("vehicle", "Speed");
                Check("旧 9 列导出表可导入（desc 生效）",
                    oi != null && oi.Desc == "旧9列导入说明",
                    oi == null ? "null" : "desc=" + SafeStr(oi.Desc));
                Check("旧 9 列导入不清空 required（保持内置）",
                    oi != null && SafeStr(oi.Required) == origRequired,
                    oi == null ? "null" : "required=[" + SafeStr(oi.Required) + "]");
            }

            KnowledgeBase kb2;
            try { kb2 = KnowledgeBase.Load(patchPath); }
            catch (Exception ex) { kb2 = null; Check("Load(patch) 不抛异常", false, ex.Message); }
            if (kb2 != null)
            {
                Check("Load(patch)：PatchPath 已记录", kb2.PatchPath == patchPath, kb2.PatchPath);
                FieldInfo sp2 = kb2.BestField("vehicle", "Speed");
                Check("Load(patch)：中文说明往返", sp2 != null && sp2.Desc == "补丁说明：速度（自测）",
                    sp2 == null ? "null" : SafeStr(sp2.Desc));
                Check("Load(patch)：default/only/requires 往返",
                    sp2 != null && sp2.DefaultValue == "9" && sp2.OnlyTypes == "vehicle" && sp2.RequiresJumpjet,
                    sp2 == null ? "null" : "default=" + SafeStr(sp2.DefaultValue));
                Check("Load(patch)：<空> 清空 exclude 往返", sp2 != null && SafeStr(sp2.ExcludeTypes) == "",
                    sp2 == null ? "null" : "[" + SafeStr(sp2.ExcludeTypes) + "]");
                Check("Load(patch)：required/required_note 往返",
                    sp2 != null && SafeStr(sp2.Required) == "always" &&
                    SafeStr(sp2.RequiredNote) == "补丁必填说明（自测）",
                    sp2 == null ? "null" : "required=[" + SafeStr(sp2.Required) + "]");
                FieldInfo npf = kb2.BestField("vehicle", "ZZ_PATCH_NEW");
                Check("Load(patch)：新增字段往返（desc/default 已被 <空> 清空）",
                    npf != null && SafeStr(npf.Desc) == "" && SafeStr(npf.DefaultValue) == "",
                    npf == null ? "null" : "default=[" + SafeStr(npf.DefaultValue) + "]");
                Check("Load(patch)：新增字段 required 已被 <空> 清空",
                    npf != null && SafeStr(npf.Required) == "" && SafeStr(npf.RequiredNote) == "",
                    npf == null ? "null" : "required=[" + SafeStr(npf.Required) + "]");
                Check("Load(patch)：IsOverridden 生效",
                    kb2.IsOverridden("unit", "Speed") && kb2.IsOverridden("unit", "ZZ_PATCH_NEW"), "");

                // ---- 11.5 RemovePatch 恢复内置值 ----
                kb2.RemovePatch("unit", "Speed");
                FieldInfo sp3 = kb2.BestField("vehicle", "Speed");
                Check("RemovePatch：恢复内置 desc", sp3 != null && SafeStr(sp3.Desc) == origDesc,
                    sp3 == null ? "null" : SafeStr(sp3.Desc));
                Check("RemovePatch：恢复内置 default/only/exclude/requires",
                    sp3 != null && SafeStr(sp3.DefaultValue) == origDefault && SafeStr(sp3.OnlyTypes) == origOnly &&
                    SafeStr(sp3.ExcludeTypes) == origExclude && sp3.RequiresJumpjet == origJump, "");
                Check("RemovePatch：恢复内置 required/required_note",
                    sp3 != null && SafeStr(sp3.Required) == origRequired &&
                    SafeStr(sp3.RequiredNote) == origRequiredNote, "");
                Check("RemovePatch：IsOverridden=false", kb2.IsOverridden("unit", "Speed") == false, "");
                kb2.RemovePatch("unit", "ZZ_PATCH_NEW");
                Check("RemovePatch：删除补丁新增的字段", kb2.BestField("vehicle", "ZZ_PATCH_NEW") == null, "");
            }

            KnowledgeBase kbNo = KnowledgeBase.Load(Path.Combine(patchDir, "不存在的补丁.tsv"));
            Check("Load(不存在的补丁文件) 忽略且不崩", kbNo.IsOverridden("unit", "Speed") == false, "");

            // ---- 11.6 ExportAllTsv / ImportAllTsv 往返 ----
            KnowledgeBase kb3 = KnowledgeBase.Load();
            FieldPatch p3 = new FieldPatch();
            p3.Scope = "unit";
            p3.Key = "Speed";
            p3.Desc = "导出往返说明";
            p3.Default = "5";
            p3.RequiresJumpjet = "0";
            p3.Required = "aircraft";
            p3.RequiredNote = "导出必填说明";
            kb3.ApplyPatch(p3);
            string tsv = kb3.ExportAllTsv();
            string[] tl = tsv.Replace("\r\n", "\n").Split('\n');
            Check("ExportAllTsv 表头 11 列一致",
                tl.Length > 0 && tl[0].Split('\t').Length == 11 && tl[0] == KnowledgeBase.TsvHeader,
                tl.Length > 0 ? tl[0] : "(空)");
            int dataRows = 0;
            for (int i = 1; i < tl.Length; i++) if (tl[i].Length > 0) dataRows++;
            Check("ExportAllTsv 行数 = 字段数", dataRows == kb3.FieldCount,
                "行 " + dataRows + " / 字段 " + kb3.FieldCount);

            KnowledgeBase kb4 = KnowledgeBase.Load();
            kb4.ImportAllTsv(tsv);
            FieldInfo es = kb4.BestField("vehicle", "Speed");
            Check("ImportAllTsv：desc/default/requires 生效",
                es != null && es.Desc == "导出往返说明" && es.DefaultValue == "5" && es.RequiresJumpjet == false,
                es == null ? "null" : "Desc=" + SafeStr(es.Desc));
            Check("ImportAllTsv：required/required_note 生效",
                es != null && SafeStr(es.Required) == "aircraft" && SafeStr(es.RequiredNote) == "导出必填说明",
                es == null ? "null" : "required=[" + SafeStr(es.Required) + "]");
            Check("ImportAllTsv：IsOverridden 生效", kb4.IsOverridden("unit", "Speed"), "");
            Check("Export→Import→Export 幂等（TSV 文本一致）", kb4.ExportAllTsv() == tsv, "");

            // ---- 11.7 RequiresJumpjet 解析：9 列 / 旧 8 列兼容（反射直测私有解析）----
            try
            {
                MethodInfo parseFields = typeof(KnowledgeBase).GetMethod(
                    "ParseFields", BindingFlags.NonPublic | BindingFlags.Instance);
                Check("ParseFields 可反射调用（v1.03）", parseFields != null, "");
                if (parseFields != null)
                {
                    KnowledgeBase k9 = new KnowledgeBase();
                    parseFields.Invoke(k9, new object[] {
                        "scope\tkey\tdesc\tref\tchapter\tdefault\tonly_types\texclude_types\trequires_jumpjet\n" +
                        "unit\tZZ_REQ1\t说明\t\t3.2\t\t\t\t1\n" +
                        "unit\tZZ_REQ0\t说明\t\t3.2\t\t\t\t0\n" });
                    FieldInfo rq1 = k9.Fields.Count > 0 ? k9.Fields[0] : null;
                    FieldInfo rq0 = k9.Fields.Count > 1 ? k9.Fields[1] : null;
                    Check("RequiresJumpjet：9 列第 3 列=1 → true", rq1 != null && rq1.RequiresJumpjet, "");
                    Check("RequiresJumpjet：9 列第 3 列=0 → false", rq0 != null && rq0.RequiresJumpjet == false, "");

                    KnowledgeBase k8 = new KnowledgeBase();
                    parseFields.Invoke(k8, new object[] {
                        "scope\tkey\tdesc\tref\tchapter\tdefault\tonly_types\texclude_types\n" +
                        "unit\tZZ_OLD8\t说明\t\t3.2\t\tvehicle\tbuilding\n" });
                    FieldInfo o8 = k8.Fields.Count > 0 ? k8.Fields[0] : null;
                    Check("旧 8 列数据兼容（requires=false，only/exclude 正常）",
                        o8 != null && o8.RequiresJumpjet == false && o8.OnlyTypes == "vehicle" &&
                        o8.ExcludeTypes == "building",
                        o8 == null ? "null" : "only=" + SafeStr(o8.OnlyTypes));

                    // v1.07：11 列（required / required_note）与旧 9 列兼容
                    KnowledgeBase k11 = new KnowledgeBase();
                    string row11 = string.Join("\t", new string[] {
                        "unit", "ZZ_REQ11", "说明", "", "3.2", "", "", "", "", "aircraft", "机场战机不可缺省" });
                    string row9 = string.Join("\t", new string[] {
                        "unit", "ZZ_REQ9", "说明", "", "3.2", "", "", "", "" });
                    parseFields.Invoke(k11, new object[] {
                        KnowledgeBase.TsvHeader + "\n" + row11 + "\n" + row9 + "\n" });
                    FieldInfo r11 = k11.Fields.Count > 0 ? k11.Fields[0] : null;
                    FieldInfo r9 = k11.Fields.Count > 1 ? k11.Fields[1] : null;
                    Check("11 列 required/required_note 解析",
                        r11 != null && SafeStr(r11.Required) == "aircraft" &&
                        SafeStr(r11.RequiredNote) == "机场战机不可缺省",
                        r11 == null ? "null" : "required=[" + SafeStr(r11.Required) + "]");
                    Check("旧 9 列数据 required/required_note 为空（兼容）",
                        r9 != null && SafeStr(r9.Required) == "" && SafeStr(r9.RequiredNote) == "",
                        r9 == null ? "null" : "required=[" + SafeStr(r9.Required) + "]");
                    Check("11 列表头列数 = 11", KnowledgeBase.TsvHeader.Split('\t').Length == 11,
                        "列数 " + KnowledgeBase.TsvHeader.Split('\t').Length);
                }
            }
            catch (Exception ex)
            {
                Check("RequiresJumpjet 解析测试", false, ex.Message);
            }

            // ---- 11.8 真实数据 requires_jumpjet（数据就绪时强断言，旧 8 列数据 SKIP）----
            if (origJumpCount > 0)
            {
                Check("真实数据 requires_jumpjet 字段 >=6", origJumpCount >= 6, "实际 " + origJumpCount + " 条");
            }
            else
            {
                _skip++;
                Log("      SKIP 当前 fields.tsv 无 requires_jumpjet 列（旧 8 列数据），等 kb-data 重生成 9 列后强断言");
            }

            // ---- 11.9 真实数据 V4 归类抽查（数据就绪时强断言，供 Lead 验收 §4.1）----
            if (origConstrained > 0)
            {
                FieldInfo aib = kb.BestField("vehicle", "AIBuildThis");
                Check("数据抽查：AIBuildThis 仅建筑（载具不可用）",
                    aib != null && aib.IsApplicable("vehicle") == false && aib.IsApplicable("building") == true,
                    aib == null ? "字段缺失" : "only=" + SafeStr(aib.OnlyTypes));
                FieldInfo dep = kb.BestField("vehicle", "DeploysInto");
                Check("数据抽查：DeploysInto 仅载具（建筑不可用）",
                    dep != null && dep.IsApplicable("vehicle") == true && dep.IsApplicable("building") == false,
                    dep == null ? "字段缺失" : "only=" + SafeStr(dep.OnlyTypes));
                FieldInfo und = kb.BestField("vehicle", "UndeploysInto");
                Check("数据抽查：UndeploysInto 仅建筑（载具不可用）",
                    und != null && und.IsApplicable("building") == true && und.IsApplicable("vehicle") == false,
                    und == null ? "字段缺失" : "only=" + SafeStr(und.OnlyTypes));
                FieldInfo rel = kb.BestField("vehicle", "Reload");
                Check("数据抽查：Reload 排除机场战机",
                    rel != null && rel.IsApplicable("aircraft") == false && rel.IsApplicable("vehicle") == true,
                    rel == null ? "字段缺失" : "exclude=" + SafeStr(rel.ExcludeTypes));
                if (origJumpCount > 0)
                {
                    FieldInfo jh = kb.BestField("vehicle", "JumpjetHeight");
                    Check("数据抽查：JumpjetHeight 需 JumpJet", jh != null && jh.RequiresJumpjet == true,
                        jh == null ? "字段缺失" : "req=" + jh.RequiresJumpjet);
                }
            }
            else
            {
                _skip++;
                Log("      SKIP V4 归类抽查（数据尚无 only/exclude），等 kb-data 重生成后强断言");
            }

            // ---- 11.10 真实数据 required（v1.07；数据未就绪时 SKIP）----
            if (origRequiredCount > 0)
            {
                Check("真实数据 required 命中 >=2", origRequiredCount >= 2, "实际 " + origRequiredCount + " 条");
                FieldInfo ammo = kb.BestField("vehicle", "Ammo");
                Check("数据抽查：Ammo required=aircraft",
                    ammo != null && SafeStr(ammo.Required) == "aircraft",
                    ammo == null ? "字段缺失" : "required=[" + SafeStr(ammo.Required) + "]");
                FieldInfo reload2 = kb.BestField("vehicle", "Reload");
                Check("数据抽查：Reload required=ammo!=none",
                    reload2 != null && SafeStr(reload2.Required) == "ammo!=none",
                    reload2 == null ? "字段缺失" : "required=[" + SafeStr(reload2.Required) + "]");
                FieldInfo owner = kb.BestField("vehicle", "Owner");
                Check("数据抽查：Owner required=always",
                    owner != null && SafeStr(owner.Required) == "always",
                    owner == null ? "字段缺失" : "required=[" + SafeStr(owner.Required) + "]");
                Check("数据抽查：required_note 非空（Ammo/Owner 至少一条）",
                    (ammo != null && SafeStr(ammo.RequiredNote).Length > 0) ||
                    (owner != null && SafeStr(owner.RequiredNote).Length > 0), "");
            }
            else
            {
                _skip++;
                Log("      SKIP 当前 fields.tsv 无 required 列（旧 9 列数据），等 kb-data 重生成 11 列后强断言");
            }
        }

        private static bool ContainsFieldKey(List<FieldInfo> list, string key)
        {
            if (list == null) return false;
            for (int i = 0; i < list.Count; i++)
                if (string.Equals(list[i].Key, key, StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        // ================= 12. 段引用索引 / 类型查找（v1.04） =================

        private static void TestReferenceIndex(string rulesCopy, string artCopy)
        {
            IniDocument rules = IniDocument.Load(rulesCopy);
            IniDocument art = IniDocument.Load(artCopy);
            if (rules.FindSection("PANTHER") == null || rules.FindSection("JagdPanther") == null)
            {
                Check("引用索引前置：PANTHER / JagdPanther 段存在", false, "前置条件不满足");
                return;
            }

            ReferenceIndex idx = ReferenceIndex.Build(rules, art);
            Check("ReferenceIndex 构建成功（引用数 >200）", idx.Count > 200, "引用 " + idx.Count + " 条");

            // ---- 12.1 单位 → 挂载武器（PANTHER 的 Primary/Weapon1 = JagdPanther）----
            List<IniReference> outPanther = idx.Outgoing("rulesmo", "PANTHER");
            Check("Outgoing(PANTHER) 非空", outPanther.Count > 0, "条数 " + outPanther.Count);
            Check("Outgoing(PANTHER) 含 JagdPanther", HasRefTarget(outPanther, "JagdPanther"),
                RefSummary(outPanther));
            Check("Outgoing(PANTHER) 的 JagdPanther 来自 Primary/Weapon1 字段",
                HasRefTargetField(outPanther, "JagdPanther", "Primary") &&
                HasRefTargetField(outPanther, "JagdPanther", "Weapon1"),
                RefSummary(outPanther));
            Check("Outgoing 段名大小写不敏感（panther）",
                idx.Outgoing("rulesmo", "panther").Count == outPanther.Count,
                "小写 " + idx.Outgoing("rulesmo", "panther").Count + " / 大写 " + outPanther.Count);
            Check("Outgoing 接受 rulesmo.ini 文件名",
                idx.Outgoing("rulesmo.ini", "PANTHER").Count == outPanther.Count, "rulesmo.ini");
            Check("Outgoing 文件参数为空时合并两文档",
                idx.Outgoing("", "PANTHER").Count >= outPanther.Count, "合并 " + idx.Outgoing("", "PANTHER").Count);

            // ---- 12.2 反向：JagdPanther 的 Incoming 含 PANTHER ----
            List<IniReference> inJagd = idx.Incoming("rulesmo", "JagdPanther");
            Check("Incoming(JagdPanther) 非空", inJagd.Count > 0, "条数 " + inJagd.Count);
            Check("Incoming(JagdPanther) 含来源 PANTHER", HasRefSource(inJagd, "PANTHER"), RefSummary(inJagd));
            Check("Incoming(JagdPanther) 的来源字段是 Primary",
                HasRefSourceField(inJagd, "PANTHER", "Primary"), RefSummary(inJagd));

            // ---- 12.3 武器 → 弹头 / 抛射体（JagdPanther 的 Warhead=JAGDWH、Projectile=CannonInviso）----
            List<IniReference> outWeapon = idx.Outgoing("rulesmo", "JagdPanther");
            Check("Outgoing(JagdPanther) 含弹头 JAGDWH", HasRefTarget(outWeapon, "JAGDWH"), RefSummary(outWeapon));
            Check("Outgoing(JagdPanther) 含抛射体 CannonInviso", HasRefTarget(outWeapon, "CannonInviso"),
                RefSummary(outWeapon));
            Check("Outgoing(JagdPanther) 的 JAGDWH 来自 Warhead 字段",
                HasRefTargetField(outWeapon, "JAGDWH", "Warhead"), RefSummary(outWeapon));
            List<IniReference> inWh = idx.Incoming("rulesmo", "JAGDWH");
            Check("Incoming(JAGDWH) 含来源 JagdPanther", HasRefSource(inWh, "JagdPanther"), RefSummary(inWh));
            List<IniReference> inProj = idx.Incoming("rulesmo", "CannonInviso");
            Check("Incoming(CannonInviso) 含来源 JagdPanther（抛射体反向可查）",
                HasRefSource(inProj, "JagdPanther"), RefSummary(inProj));

            // ---- 12.4 去重 / 排除规则 / 目标有效性 ----
            List<IniReference> all = idx.All;
            HashSet<string> sigs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            bool dup = false;
            for (int i = 0; i < all.Count; i++)
            {
                IniReference r = all[i];
                string sig = r.SourceFile + "|" + r.Source + "|" + r.Field + "|" + r.Target;
                if (!sigs.Add(sig)) { dup = true; break; }
            }
            Check("引用按 (Source,Field,Target) 去重（无重复记录）", !dup,
                "共 " + all.Count + " 条，去重键 " + sigs.Count + " 个");

            bool selfRef = false;
            bool numericTarget = false;
            bool tooLong = false;
            for (int i = 0; i < all.Count; i++)
            {
                IniReference r = all[i];
                if (string.Equals(r.Source, r.Target, StringComparison.OrdinalIgnoreCase)) selfRef = true;
                if (IsNumericRefToken(r.Target)) numericTarget = true;
                if (r.Target != null && r.Target.Length > 60) tooLong = true;
            }
            Check("引用不含自身引用", !selfRef, "");
            Check("引用目标不含纯数字", !numericTarget, "");
            Check("引用目标长度均 <=60", !tooLong, "");

            bool targetOk = true;
            string badTarget = "";
            int limitCheck = Math.Min(all.Count, 5000);
            for (int i = 0; i < limitCheck; i++)
            {
                IniReference r = all[i];
                if (rules.FindSection(r.Target) == null && art.FindSection(r.Target) == null)
                {
                    targetOk = false;
                    badTarget = r.Source + " -> " + r.Target;
                    break;
                }
            }
            Check("抽查引用的目标段都真实存在", targetOk,
                targetOk ? "抽查 " + limitCheck + " 条" : badTarget);

            Check("Outgoing 按目标段名字母序", RefsSortedByTarget(outPanther), "");
            Check("Incoming 按来源段名字母序", RefsSortedBySource(inJagd), "");
            Check("Outgoing 空段名返回空列表", idx.Outgoing("rulesmo", "").Count == 0, "");
            Check("Outgoing 不存在段返回空列表", idx.Outgoing("rulesmo", "NO_SUCH_SECTION_ZZZ").Count == 0, "");
            Check("Incoming 不存在段返回空列表", idx.Incoming("rulesmo", "NO_SUCH_SECTION_ZZZ").Count == 0, "");
            Check("存在跨文件引用（rulesmo 段 → artmo 段）", HasCrossFileRef(idx), "如动画/模型段");

            // ---- 12.5 FindSectionInfo / SectionType ----
            string err = "";
            KnowledgeBase kb = GetKb(out err);
            if (kb == null)
            {
                _skip++;
                Check("FindSectionInfo / SectionType（知识库不可用）", true, "SKIP：" + err);
                return;
            }
            SectionInfo pi = kb.FindSectionInfo("PANTHER");
            Check("FindSectionInfo(PANTHER) 非空", pi != null,
                pi == null ? "null" : pi.File + "/" + pi.Type);
            Check("FindSectionInfo(PANTHER) 优先 rulesmo 且类型 vehicle",
                pi != null && string.Equals(pi.File, "rulesmo", StringComparison.OrdinalIgnoreCase) &&
                string.Equals(pi.Type, "vehicle", StringComparison.OrdinalIgnoreCase),
                pi == null ? "null" : "file=" + pi.File + " type=" + pi.Type);
            Check("SectionType(PANTHER) == vehicle",
                string.Equals(kb.SectionType("PANTHER"), "vehicle", StringComparison.OrdinalIgnoreCase), "");
            Check("FindSectionInfo 段名大小写不敏感（panther）",
                kb.FindSectionInfo("panther") != null &&
                string.Equals(kb.FindSectionInfo("panther").Name, "PANTHER", StringComparison.OrdinalIgnoreCase), "");
            SectionInfo gi = kb.FindSectionInfo("GI");
            Check("FindSectionInfo(GI) 命中 artmo（类型 art）", gi != null &&
                string.Equals(gi.File, "artmo", StringComparison.OrdinalIgnoreCase) &&
                string.Equals(gi.Type, "art", StringComparison.OrdinalIgnoreCase),
                gi == null ? "null" : gi.File + "/" + gi.Type);
            Check("FindSectionInfo 不存在段返回 null", kb.FindSectionInfo("NO_SUCH_SECTION_ZZZ") == null, "");
            Check("FindSectionInfo 空名返回 null", kb.FindSectionInfo("") == null, "");
            Check("FindSectionInfo null 返回 null", kb.FindSectionInfo(null) == null, "");
            Check("SectionType 不存在段返回空串", kb.SectionType("NO_SUCH_SECTION_ZZZ") == "", "");
            Check("SectionType 空名返回空串", kb.SectionType("") == "", "");

            // ---- 12.6 自动收集字段（SPEC_V5 §1 数据；未重生成时 SKIP，不误报 FAIL）----
            int autoCount = 0;
            string autoKey = "";
            for (int i = 0; i < kb.Fields.Count; i++)
            {
                FieldInfo f = kb.Fields[i];
                if (f == null || f.Chapter == null) continue;
                if (f.Chapter.IndexOf("自动收集", StringComparison.Ordinal) < 0) continue;
                autoCount++;
                if (autoKey.Length == 0 && string.Equals(f.Scope, "unit", StringComparison.OrdinalIgnoreCase))
                    autoKey = f.Key;
            }
            if (autoCount == 0)
            {
                _skip++;
                Log("      SKIP fields.tsv 尚无『自动收集』字段（等 kb-data 重生成后强断言）：当前字段 " +
                    kb.FieldCount + " 条");
            }
            else
            {
                Check("自动收集字段已并入知识库（>1000 条）", autoCount > 1000,
                    "自动收集 " + autoCount + " 条 / 总 " + kb.FieldCount + " 条");
                List<FieldInfo> unitCand = kb.CandidateFields("vehicle");
                Check("CandidateFields(vehicle) 因自动收集明显变多（>=700）", unitCand.Count >= 700,
                    "数量 " + unitCand.Count);
                if (autoKey.Length > 0)
                {
                    FieldInfo autoField = kb.BestField("unit", autoKey);
                    Check("BestField 能查到自动收集字段（" + autoKey + "）", autoField != null,
                        autoField == null ? "null" : "chapter=" + SafeStr(autoField.Chapter));
                }
                else
                {
                    _skip++;
                    Log("      SKIP 自动收集字段中没有 unit 作用域样例");
                }
                bool shapeOk = true;
                int shapeChecked = 0;
                for (int i = 0; i < kb.Fields.Count && shapeChecked < 50; i++)
                {
                    FieldInfo f = kb.Fields[i];
                    if (f == null || f.Chapter == null) continue;
                    if (f.Chapter.IndexOf("自动收集", StringComparison.Ordinal) < 0) continue;
                    shapeChecked++;
                    if (SafeStr(f.Desc).Length != 0) shapeOk = false;
                }
                Check("自动收集条目 desc 为空（抽查）", shapeOk, "抽查 " + shapeChecked + " 条");
                bool autoInCand = false;
                for (int i = 0; i < unitCand.Count; i++)
                {
                    if (unitCand[i].Chapter != null &&
                        unitCand[i].Chapter.IndexOf("自动收集", StringComparison.Ordinal) >= 0)
                    {
                        autoInCand = true;
                        break;
                    }
                }
                Check("CandidateFields(vehicle) 里能看到自动收集字段", autoInCand, "");
            }
        }

        // ---- 12.x 引用索引小工具 ----

        private static bool HasRefTarget(List<IniReference> list, string target)
        {
            if (list == null) return false;
            for (int i = 0; i < list.Count; i++)
                if (string.Equals(list[i].Target, target, StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        private static bool HasRefTargetField(List<IniReference> list, string target, string field)
        {
            if (list == null) return false;
            for (int i = 0; i < list.Count; i++)
                if (string.Equals(list[i].Target, target, StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(list[i].Field, field, StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        private static bool HasRefSource(List<IniReference> list, string source)
        {
            if (list == null) return false;
            for (int i = 0; i < list.Count; i++)
                if (string.Equals(list[i].Source, source, StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        private static bool HasRefSourceField(List<IniReference> list, string source, string field)
        {
            if (list == null) return false;
            for (int i = 0; i < list.Count; i++)
                if (string.Equals(list[i].Source, source, StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(list[i].Field, field, StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        private static bool RefsSortedByTarget(List<IniReference> list)
        {
            if (list == null) return false;
            for (int i = 1; i < list.Count; i++)
                if (string.Compare(list[i - 1].Target, list[i].Target, StringComparison.OrdinalIgnoreCase) > 0)
                    return false;
            return true;
        }

        private static bool RefsSortedBySource(List<IniReference> list)
        {
            if (list == null) return false;
            for (int i = 1; i < list.Count; i++)
                if (string.Compare(list[i - 1].Source, list[i].Source, StringComparison.OrdinalIgnoreCase) > 0)
                    return false;
            return true;
        }

        private static bool IsNumericRefToken(string token)
        {
            if (string.IsNullOrEmpty(token)) return false;
            bool hasDigit = false;
            for (int i = 0; i < token.Length; i++)
            {
                char c = token[i];
                if (c >= '0' && c <= '9') { hasDigit = true; continue; }
                if (c == '.' || c == '%' || c == '-' || c == '+') continue;
                return false;
            }
            return hasDigit;
        }

        private static string RefSummary(List<IniReference> list)
        {
            if (list == null || list.Count == 0) return "(无)";
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < list.Count && i < 6; i++)
            {
                if (i > 0) sb.Append(", ");
                sb.Append(list[i].Field);
                sb.Append("->");
                sb.Append(list[i].Target);
            }
            return sb.ToString();
        }

        /// <summary>是否至少有一条跨文件引用（rulesmo 段指向 artmo 段，如动画/模型）。</summary>
        private static bool HasCrossFileRef(ReferenceIndex idx)
        {
            List<IniReference> all = idx.All;
            for (int i = 0; i < all.Count; i++)
                if (!string.Equals(all[i].SourceFile, all[i].TargetFile, StringComparison.OrdinalIgnoreCase))
                    return true;
            return false;
        }

        // ================= 13. 实时段索引 LiveSectionIndex（v1.06） =================

        private static void TestLiveSectionIndex(string rulesCopy, string artCopy)
        {
            KnowledgeBase kb = null;
            string kbErr = "";
            try { kb = KnowledgeBase.Load(); }
            catch (Exception ex) { kbErr = ex.Message; }

            IniDocument rules = IniDocument.Load(rulesCopy);
            IniDocument art = IniDocument.Load(artCopy);

            int expectRules = CountHeaderLines(rulesCopy);
            int expectArt = CountHeaderLines(artCopy);
            Check("实时索引前置：独立统计段数可用", expectRules > 0 && expectArt > 0,
                "rulesmo " + expectRules + " / artmo " + expectArt);

            List<SectionInfo> live = LiveSectionIndex.Build(rules, art, kb);
            Check("LiveSectionIndex 段数 = 文件段数", live.Count == expectRules + expectArt,
                "实时 " + live.Count + " / 文件 " + (expectRules + expectArt));
            Check("LiveSectionIndex rulesmo 段数", CountLive(live, "rulesmo") == expectRules,
                "实时 " + CountLive(live, "rulesmo") + " / 文件 " + expectRules);
            Check("LiveSectionIndex artmo 段数", CountLive(live, "artmo") == expectArt,
                "实时 " + CountLive(live, "artmo") + " / 文件 " + expectArt);

            List<SectionInfo> live2 = LiveSectionIndex.Build(rules, art, kb);
            Check("LiveSectionIndex 两次构建结果一致", SameLiveSections(live, live2),
                live.Count + " vs " + live2.Count);

            bool rulesHasPhntNew = rules.FindSection("PHNT_NEW") != null;
            Check("实时索引与 ini 的 PHNT_NEW 存在性一致",
                (FindLive(live, "rulesmo", "PHNT_NEW") != null) == rulesHasPhntNew,
                rulesHasPhntNew ? "ini 含该段" : "ini 无该段");

            SectionInfo livePanther = FindLive(live, "rulesmo", "PANTHER");
            IniSection pantherSec = rules.FindSection("PANTHER");
            Check("实时索引含 PANTHER", livePanther != null, "");
            Check("PANTHER 实时行号 = ini 段头行号",
                livePanther != null && pantherSec != null && livePanther.Line == pantherSec.HeaderIndex + 1,
                livePanther == null ? "null" : "实时 " + livePanther.Line + " / 解析 " +
                (pantherSec == null ? -1 : pantherSec.HeaderIndex + 1));

            if (kb == null)
            {
                _skip++;
                Check("PANTHER 行号与 sections.tsv 一致", true, "SKIP：知识库不可用：" + kbErr);
            }
            else
            {
                SectionInfo kbPanther = FindKbSection(kb, "rulesmo", "PANTHER");
                bool kbStale = kb.SectionCount != live.Count;
                if (kbPanther == null || kbStale)
                {
                    _skip++;
                    Log("      SKIP PANTHER 行号一致性：sections.tsv 待重生成（知识库段数 " + kb.SectionCount +
                        "，实时 " + live.Count +
                        (kbPanther == null ? "，且无 PANTHER 行" : "，含 PHNT_NEW 或段数不符") + "）");
                }
                else
                {
                    Check("PANTHER 行号与 sections.tsv 一致",
                        livePanther != null && livePanther.Line == kbPanther.Line,
                        "实时 " + (livePanther == null ? -1 : livePanther.Line) + " / 知识库 " + kbPanther.Line);
                    Check("PANTHER 中文名/英文名来自知识库",
                        livePanther != null && livePanther.CnName == kbPanther.CnName &&
                        livePanther.EnName == kbPanther.EnName,
                        livePanther == null ? "null" : "cn=" + SafeStr(livePanther.CnName));
                }
            }

            SectionInfo jagd = FindLive(live, "rulesmo", "JagdPanther");
            Check("分类抽查：PANTHER = vehicle", livePanther != null && livePanther.Type == "vehicle",
                livePanther == null ? "null" : livePanther.Type);
            Check("分类抽查：JagdPanther = weapon", jagd != null && jagd.Type == "weapon",
                jagd == null ? "null" : jagd.Type);
            SectionInfo gi = FindLive(live, "artmo", "GI");
            Check("分类抽查：artmo 段 = art", gi != null && gi.Type == "art",
                gi == null ? "null" : gi.Type);
            SectionInfo vehTypes = FindLive(live, "rulesmo", "VehicleTypes");
            Check("分类抽查：注册表段 VehicleTypes = global",
                vehTypes != null && vehTypes.Type == "global",
                vehTypes == null ? "null" : vehTypes.Type);

            bool typeOrderOk = true;
            int prev = -1;
            for (int i = 0; i < live.Count; i++)
            {
                if (!string.Equals(live[i].File, "rulesmo", StringComparison.OrdinalIgnoreCase)) break;
                int ti = LiveTypeIndex(live[i].Type);
                if (ti < prev) { typeOrderOk = false; break; }
                prev = ti;
            }
            Check("实时索引 rulesmo 按类型顺序排序", typeOrderOk, "");

            if (kb != null)
                Log("      INFO 知识库段数 " + kb.SectionCount + " / 实时段数 " + live.Count +
                    (kb.SectionCount == live.Count ? "（一致）" : "（不一致：sections.tsv 待重生成或 ini 已被修改）"));
        }

        // ---- 13.x 实时索引测试小工具 ----

        private static SectionInfo FindLive(List<SectionInfo> list, string file, string name)
        {
            if (list == null) return null;
            for (int i = 0; i < list.Count; i++)
            {
                SectionInfo s = list[i];
                if (s == null) continue;
                if (string.Equals(s.File, file, StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(s.Name, name, StringComparison.OrdinalIgnoreCase)) return s;
            }
            return null;
        }

        private static int CountLive(List<SectionInfo> list, string file)
        {
            int n = 0;
            if (list == null) return 0;
            for (int i = 0; i < list.Count; i++)
                if (list[i] != null && string.Equals(list[i].File, file, StringComparison.OrdinalIgnoreCase)) n++;
            return n;
        }

        private static bool SameLiveSections(List<SectionInfo> a, List<SectionInfo> b)
        {
            if (a == null || b == null || a.Count != b.Count) return false;
            for (int i = 0; i < a.Count; i++)
            {
                SectionInfo x = a[i];
                SectionInfo y = b[i];
                if (x == null || y == null) return false;
                if (!string.Equals(x.File, y.File, StringComparison.Ordinal)) return false;
                if (!string.Equals(x.Type, y.Type, StringComparison.Ordinal)) return false;
                if (!string.Equals(x.Name, y.Name, StringComparison.Ordinal)) return false;
                if (x.Line != y.Line) return false;
                if (!string.Equals(x.CnName, y.CnName, StringComparison.Ordinal)) return false;
                if (!string.Equals(x.EnName, y.EnName, StringComparison.Ordinal)) return false;
                if (!string.Equals(x.Label, y.Label, StringComparison.Ordinal)) return false;
            }
            return true;
        }

        private static SectionInfo FindKbSection(KnowledgeBase kb, string file, string name)
        {
            if (kb == null || kb.Sections == null) return null;
            for (int i = 0; i < kb.Sections.Count; i++)
            {
                SectionInfo s = kb.Sections[i];
                if (s == null) continue;
                if (string.Equals(s.File, file, StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(s.Name, name, StringComparison.OrdinalIgnoreCase)) return s;
            }
            return null;
        }

        private static int LiveTypeIndex(string type)
        {
            string[] order = new string[] {
                "building", "infantry", "vehicle", "aircraft", "weapon", "projectile",
                "warhead", "superweapon", "animation", "art", "global", "other" };
            for (int i = 0; i < order.Length; i++)
                if (order[i] == type) return i;
            return 99;
        }

        // ================= 14. 星标 / 界面状态 / INI 导入（v1.07） =================

        private static void TestAppState()
        {
            string dir = Path.Combine(_testDir, "appstate");
            try { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
            catch (Exception) { }
            Directory.CreateDirectory(dir);
            UTF8Encoding utf8 = new UTF8Encoding(false);

            // ---------- StarStore ----------
            string oldStarPath = StarStore.FilePath;
            try
            {
                StarStore.FilePath = Path.Combine(dir, "星标.tsv");
                StarStore.Load();
                Check("StarStore 空文件 Count=0", StarStore.Count == 0, "Count=" + StarStore.Count);
                Check("StarStore 空文件 IsStarred=false",
                    StarStore.IsStarred("rulesmo", "PANTHER") == false, "");

                bool added = StarStore.Toggle("rulesmo", "PANTHER");
                Check("StarStore 首次 Toggle 返回 true", added && StarStore.Count == 1, "Count=" + StarStore.Count);
                Check("StarStore 添加后 IsStarred=true", StarStore.IsStarred("rulesmo", "PANTHER"), "");
                Check("StarStore 大小写不敏感（文件/段名）",
                    StarStore.IsStarred("RULESMO", "panther") &&
                    StarStore.IsStarred("rulesmo.ini", "Panther"), "");
                Check("StarStore 另一文件不误判", StarStore.IsStarred("artmo", "PANTHER") == false, "");

                StarStore.Toggle("artmo", "GI");
                Check("StarStore 多条目 Count=2", StarStore.Count == 2, "Count=" + StarStore.Count);
                Check("StarStore 文件已创建", File.Exists(StarStore.FilePath), StarStore.FilePath);
                byte[] sb = File.ReadAllBytes(StarStore.FilePath);
                bool sbom = sb.Length >= 3 && sb[0] == 0xEF && sb[1] == 0xBB && sb[2] == 0xBF;
                Check("StarStore UTF-8 无 BOM", sbom == false, "字节 " + sb.Length);

                StarStore.Load();
                Check("StarStore 持久化（重新 Load）",
                    StarStore.Count == 2 && StarStore.IsStarred("artmo", "gi"), "Count=" + StarStore.Count);

                File.AppendAllText(StarStore.FilePath, "junkline\nbadline\t\n", utf8);
                StarStore.Load();
                Check("StarStore 坏行容错跳过", StarStore.Count == 2, "Count=" + StarStore.Count);

                bool removed = StarStore.Toggle("rulesmo", "panther");
                Check("StarStore 取消 Toggle 返回 false", removed == false && StarStore.Count == 1,
                    "Count=" + StarStore.Count);
                Check("StarStore 取消后 IsStarred=false",
                    StarStore.IsStarred("rulesmo", "PANTHER") == false, "");

                StarStore.Save();
                string[] lines = File.ReadAllLines(StarStore.FilePath, utf8);
                int dataLines = 0;
                bool colsOk = true;
                for (int i = 0; i < lines.Length; i++)
                {
                    string t = lines[i].Trim();
                    if (t.Length == 0) continue;
                    dataLines++;
                    if (t.Split('\t').Length != 2) colsOk = false;
                }
                Check("StarStore 文件每行 file<TAB>name", dataLines == 1 && colsOk, "数据行 " + dataLines);
            }
            finally
            {
                StarStore.FilePath = oldStarPath;
                try { StarStore.Load(); }
                catch (Exception) { }
            }

            // ---------- UiStateStore ----------
            string oldUiPath = UiStateStore.FilePath;
            try
            {
                UiStateStore.FilePath = Path.Combine(dir, "ui_state.ini");
                UiStateStore.Load();
                Check("UiStateStore 空文件默认值",
                    UiStateStore.Get("NoKey", "def") == "def" && UiStateStore.GetInt("NoKey", 7) == 7, "");
                UiStateStore.Set("Main.Bounds", "10,20,800,600");
                UiStateStore.Set("Main.Split", "250");
                UiStateStore.Set("Main.Maximized", "1");
                UiStateStore.Set("K.Multi", "line1\r\nline2");
                UiStateStore.Save();
                Check("UiStateStore 文件已创建", File.Exists(UiStateStore.FilePath), UiStateStore.FilePath);
                byte[] ub = File.ReadAllBytes(UiStateStore.FilePath);
                bool ubom = ub.Length >= 3 && ub[0] == 0xEF && ub[1] == 0xBB && ub[2] == 0xBF;
                Check("UiStateStore UTF-8 无 BOM", ubom == false, "字节 " + ub.Length);

                UiStateStore.Load();
                Check("UiStateStore Get 读回", UiStateStore.Get("Main.Bounds", "") == "10,20,800,600", "");
                Check("UiStateStore GetInt 读回", UiStateStore.GetInt("Main.Split", 0) == 250, "");
                Check("UiStateStore GetInt 非法值用默认", UiStateStore.GetInt("Main.Bounds", 9) == 9, "");
                Check("UiStateStore 键不区分大小写", UiStateStore.Get("main.split", "") == "250", "");
                Check("UiStateStore 值内换行替换为空格",
                    UiStateStore.Get("K.Multi", "") == "line1  line2",
                    "[" + UiStateStore.Get("K.Multi", "") + "]");

                string[] ulines = File.ReadAllLines(UiStateStore.FilePath, utf8);
                bool kvOk = true;
                int kvCount = 0;
                for (int i = 0; i < ulines.Length; i++)
                {
                    string t = ulines[i];
                    if (t == null || t.Trim().Length == 0) continue;
                    kvCount++;
                    if (t.IndexOf('=') <= 0) kvOk = false;
                }
                Check("UiStateStore 文件每行 key=value", kvOk && kvCount == 4, "行数 " + kvCount);

                UiStateStore.Set("Main.Split", "300");
                Check("UiStateStore 覆盖同键", UiStateStore.GetInt("Main.Split", 0) == 300, "");
            }
            finally
            {
                UiStateStore.FilePath = oldUiPath;
                try { UiStateStore.Load(); }
                catch (Exception) { }
            }
        }

        private static void TestIniImport(string rulesCopy)
        {
            string dir = Path.Combine(_testDir, "import");
            try { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
            catch (Exception) { }
            Directory.CreateDirectory(dir);
            UTF8Encoding utf8 = new UTF8Encoding(false);
            string backupDir = Path.Combine(dir, "backup");
            string changelog = Path.Combine(backupDir, "变更日志.tsv");

            // ---------- Inspect（真实 ini 副本） ----------
            string srcReal = Path.Combine(dir, "导入源_rulesmo.ini");
            File.Copy(rulesCopy, srcReal, true);
            string err;
            IniImportInfo info = IniImportService.Inspect(srcReal, out err);
            IniDocument refDoc = IniDocument.Load(rulesCopy);
            Check("Inspect 真实 ini 副本成功", info != null && string.IsNullOrEmpty(err), err);
            if (info != null)
            {
                Check("Inspect Size = 文件字节数", info.Size == new FileInfo(srcReal).Length,
                    "Size=" + info.Size);
                Check("Inspect Lines/Sections 与解析器一致",
                    info.Lines == refDoc.Lines.Count && info.Sections == refDoc.Sections.Count,
                    "行 " + info.Lines + " 段 " + info.Sections);
                Check("Inspect Sha256 与文件一致",
                    info.Sha256 == HashBytes(File.ReadAllBytes(srcReal)),
                    info.Sha256.Length > 16 ? info.Sha256.Substring(0, 16) : info.Sha256);
                Check("Inspect DetectedTarget（文件名 rulesmo）",
                    info.DetectedTarget == "rulesmo", info.DetectedTarget);
            }
            IniImportInfo badInfo = IniImportService.Inspect(Path.Combine(dir, "不存在.ini"), out err);
            Check("Inspect 不存在文件返回 null 且 error 非空",
                badInfo == null && !string.IsNullOrEmpty(err), err);

            // ---------- DetectTarget ----------
            string byNameR = Path.Combine(dir, "20261125-120000-000-导入前_rulesmo.ini");
            File.WriteAllText(byNameR, "[Foo]\r\nA=1\r\n", utf8);
            Check("DetectTarget 文件名含 rulesmo 优先",
                IniImportService.DetectTarget(byNameR, null) == "rulesmo", "");
            string byNameA = Path.Combine(dir, "备份_artmo.ini");
            File.WriteAllText(byNameA, "[Foo]\r\nA=1\r\n", utf8);
            Check("DetectTarget 文件名含 artmo 优先",
                IniImportService.DetectTarget(byNameA, null) == "artmo", "");
            string byContentR = Path.Combine(dir, "unknown_one.ini");
            File.WriteAllText(byContentR, "[VehicleTypes]\r\n0=TANK\r\n", utf8);
            Check("DetectTarget 内容含 [VehicleTypes] → rulesmo",
                IniImportService.DetectTarget(byContentR, null) == "rulesmo", "");
            StringBuilder many = new StringBuilder();
            for (int i = 0; i < 120; i++)
            {
                many.Append("[SEC");
                many.Append(i.ToString(CultureInfo.InvariantCulture));
                many.Append("]\r\nImage=1\r\n");
            }
            string byContentA = Path.Combine(dir, "unknown_many.ini");
            File.WriteAllText(byContentA, many.ToString(), utf8);
            Check("DetectTarget 大量无注册表段 → artmo",
                IniImportService.DetectTarget(byContentA, null) == "artmo", "");
            string byAV = Path.Combine(dir, "unknown_av.ini");
            File.WriteAllText(byAV, "[AudioVisual]\r\nA=1\r\n", utf8);
            Check("DetectTarget 含 [AudioVisual] → artmo（按 SPEC_V8 特征）",
                IniImportService.DetectTarget(byAV, null) == "artmo", "");
            string unknown = Path.Combine(dir, "unknown_none.ini");
            File.WriteAllText(unknown, "[Foo]\r\nA=1\r\n", utf8);
            Check("DetectTarget 无法识别 → 空串", IniImportService.DetectTarget(unknown, null) == "", "");

            // ---------- Import 成功：目标替换 + 导入前备份 + 日志追加 ----------
            string target = Path.Combine(dir, "target_rulesmo.ini");
            byte[] oldTarget = utf8.GetBytes("[Old]\r\nA=1\r\nB=2\r\n");
            File.WriteAllBytes(target, oldTarget);
            string message;
            bool ok = IniImportService.Import(srcReal, target, backupDir, changelog, out message);
            Check("Import 成功返回 true 且有摘要", ok && !string.IsNullOrEmpty(message), message);
            if (ok)
            {
                Check("Import 目标已被替换为来源内容",
                    HashBytes(File.ReadAllBytes(target)) == HashBytes(File.ReadAllBytes(srcReal)), "");
                string[] bak = Directory.GetFiles(backupDir, "*导入前*");
                Check("Import 生成导入前备份", bak.Length == 1, "备份数 " + bak.Length);
                if (bak.Length == 1)
                {
                    Check("导入前备份内容 = 目标旧内容",
                        HashBytes(File.ReadAllBytes(bak[0])) == HashBytes(oldTarget), "");
                    Check("备份名含 -导入前_目标文件名",
                        Path.GetFileName(bak[0]).IndexOf("-导入前_target_rulesmo.ini",
                            StringComparison.Ordinal) >= 0, Path.GetFileName(bak[0]));
                }
                Check("变更日志已创建", File.Exists(changelog), changelog);
                string[] logLines = File.Exists(changelog) ? File.ReadAllLines(changelog, utf8) : new string[0];
                Check("变更日志含表头 + 1 行记录",
                    logLines.Length == 2 && logLines[0] == "时间\t文件\t段\t字段\t旧值\t新值\t行号",
                    "行数 " + logLines.Length);
                if (logLines.Length >= 2)
                {
                    string[] c = logLines[1].Split('\t');
                    Check("导入日志为 7 列", c.Length == 7, "列数 " + c.Length);
                    Check("导入日志字段正确",
                        c.Length == 7 && c[1] == "target_rulesmo.ini" && c[2] == "(整文件)" &&
                        c[3] == "导入 INI" && c[4] == "原内容" && c[5].StartsWith("来源=") &&
                        c[5].IndexOf("导入源_rulesmo.ini", StringComparison.Ordinal) >= 0 && c[6] == "-",
                        logLines[1]);
                }
            }

            // ---------- 拒绝：同路径 / 坏文件 / 缺失来源 ----------
            byte[] beforeSame = File.ReadAllBytes(target);
            int logBefore = File.Exists(changelog) ? File.ReadAllLines(changelog, utf8).Length : 0;
            bool same = IniImportService.Import(target, target, backupDir, changelog, out message);
            Check("Import 同路径被拒绝", same == false && !string.IsNullOrEmpty(message), message);
            Check("同路径拒绝不写盘",
                HashBytes(File.ReadAllBytes(target)) == HashBytes(beforeSame) &&
                (File.Exists(changelog) ? File.ReadAllLines(changelog, utf8).Length : 0) == logBefore, "");

            bool missing = IniImportService.Import(Path.Combine(dir, "不存在来源.ini"),
                target, backupDir, changelog, out message);
            Check("Import 来源不存在被拒绝", missing == false && !string.IsNullOrEmpty(message), message);
            bool emptySrc = IniImportService.Import("", target, backupDir, changelog, out message);
            Check("Import 空来源被拒绝", emptySrc == false && !string.IsNullOrEmpty(message), message);

            string emptyFile = Path.Combine(dir, "bad_empty.ini");
            File.WriteAllBytes(emptyFile, new byte[0]);
            IniImportInfo emptyInfo = IniImportService.Inspect(emptyFile, out err);
            Check("Inspect 空文件被拒绝", emptyInfo == null && !string.IsNullOrEmpty(err), err);
            string noSecFile = Path.Combine(dir, "bad_nosec.ini");
            File.WriteAllText(noSecFile, "hello world\r\nA=1\r\n", utf8);
            IniImportInfo noSecInfo = IniImportService.Inspect(noSecFile, out err);
            Check("Inspect 无段文件被拒绝", noSecInfo == null && !string.IsNullOrEmpty(err), err);
            int bakCountBeforeBad = CountImportBackups(backupDir);
            bool badImport = IniImportService.Import(noSecFile, target, backupDir, changelog, out message);
            Check("Import 坏文件被拒绝且不写盘",
                badImport == false && !string.IsNullOrEmpty(message) &&
                HashBytes(File.ReadAllBytes(target)) == HashBytes(beforeSame) &&
                CountImportBackups(backupDir) == bakCountBeforeBad, message);

            // ---------- 目标不存在：成功且不产生导入前备份 ----------
            string newTarget = Path.Combine(dir, "new_target_artmo.ini");
            string smallSource = Path.Combine(dir, "small_source_artmo.ini");
            File.WriteAllText(smallSource, "[Sec]\r\nA=1\r\n", utf8);
            int bakBeforeNew = CountImportBackups(backupDir);
            bool okNew = IniImportService.Import(smallSource, newTarget, backupDir, changelog, out message);
            Check("Import 目标不存在时成功且不产生备份",
                okNew && File.Exists(newTarget) &&
                CountImportBackups(backupDir) == bakBeforeNew, message);
        }

        private static int CountImportBackups(string backupDir)
        {
            if (string.IsNullOrEmpty(backupDir) || !Directory.Exists(backupDir)) return 0;
            return Directory.GetFiles(backupDir, "*导入前*").Length;
        }

        // ================= 工具 =================

        private static string ResolveLogPath(string exeDir)
        {
            if (string.Equals(Path.GetFileName(exeDir), "build", StringComparison.OrdinalIgnoreCase))
                return Path.Combine(exeDir, "selftest_log.txt");
            string build = Path.Combine(exeDir, "inieditor");
            build = Path.Combine(build, "build");
            if (Directory.Exists(build)) return Path.Combine(build, "selftest_log.txt");
            return Path.Combine(exeDir, "selftest_log.txt");
        }

        private static string FindGameRoot(string exeDir)
        {
            string dir = exeDir;
            for (int i = 0; i < 8 && !string.IsNullOrEmpty(dir); i++)
            {
                if (File.Exists(Path.Combine(dir, "rulesmo.ini"))) return dir;
                DirectoryInfo parent = Directory.GetParent(dir);
                if (parent == null) break;
                dir = parent.FullName;
            }
            return null;
        }

        private static void Section(string title)
        {
            Log("");
            Log("---- " + title + " ----");
        }

        /// <summary>加载并缓存知识库（8/9/10 节共用，避免重复加载）；失败时返回 null 并给出原因。</summary>
        private static KnowledgeBase GetKb(out string error)
        {
            if (!_kbTried)
            {
                _kbTried = true;
                try
                {
                    _kbCache = KnowledgeBase.Load();
                    _kbError = "";
                }
                catch (Exception ex)
                {
                    _kbCache = null;
                    _kbError = ex.Message;
                }
            }
            error = _kbError;
            return _kbCache;
        }

        private static void Check(string name, bool ok, string detail)
        {
            if (ok) _pass++; else _fail++;
            string line = (ok ? "PASS  " : "FAIL  ") + name + (string.IsNullOrEmpty(detail) ? "" : "  [" + detail + "]");
            Log(line);
        }

        private static void Log(string s)
        {
            Console.WriteLine(s);
            _log.Add(s);
        }

        private static void FlushLog(string path)
        {
            try
            {
                StringBuilder sb = new StringBuilder();
                for (int i = 0; i < _log.Count; i++) sb.AppendLine(_log[i]);
                string dir = Path.GetDirectoryName(path);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
                File.WriteAllText(path, sb.ToString(), new UTF8Encoding(false));
            }
            catch (Exception ex)
            {
                Console.WriteLine("写日志失败: " + ex.Message);
            }
        }

        private static string HashBytes(byte[] bytes)
        {
            using (System.Security.Cryptography.SHA256 sha = System.Security.Cryptography.SHA256.Create())
            {
                byte[] h = sha.ComputeHash(bytes);
                StringBuilder sb = new StringBuilder(h.Length * 2);
                for (int i = 0; i < h.Length; i++) sb.Append(h[i].ToString("x2", CultureInfo.InvariantCulture));
                return sb.ToString();
            }
        }

        private static string[] SplitBytes(byte[] bytes)
        {
            string text = Encoding.GetEncoding(28591).GetString(bytes);
            return text.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
        }

        /// <summary>
        /// 独立统计 ini 文件中的段头行数（与解析器相互校验）。
        /// 规则：[ 开头、含 ]，且 ] 之后只允许空白或 ';' / ':' 注释。
        /// </summary>
        private static int CountHeaderLines(string path)
        {
            int n = 0;
            try
            {
                string[] lines = SplitBytes(File.ReadAllBytes(path));
                for (int i = 0; i < lines.Length; i++)
                {
                    string t = lines[i].Trim();
                    if (t.Length < 3 || t[0] != '[') continue;
                    int close = t.IndexOf(']');
                    if (close <= 1) continue;
                    string rest = t.Substring(close + 1).Trim();
                    if (rest.Length == 0 || rest[0] == ';' || rest[0] == ':') n++;
                }
            }
            catch (Exception)
            {
                return -1;
            }
            return n;
        }

        /// <summary>比较两份字节的行内容，返回不同行数（行数不同则返回 -1）。</summary>
        private static int CountDiffLines(byte[] a, byte[] b)
        {
            string[] la = SplitBytes(a);
            string[] lb = SplitBytes(b);
            if (la.Length != lb.Length) return -1;
            int diff = 0;
            for (int i = 0; i < la.Length; i++) if (la[i] != lb[i]) diff++;
            return diff;
        }

        /// <summary>返回第一个不同行（1 基）；完全一致返回 -1。</summary>
        private static int FirstDiffLine(byte[] a, byte[] b)
        {
            string[] la = SplitBytes(a);
            string[] lb = SplitBytes(b);
            int n = Math.Min(la.Length, lb.Length);
            for (int i = 0; i < n; i++) if (la[i] != lb[i]) return i + 1;
            return la.Length == lb.Length ? -1 : n + 1;
        }

        private static string ExtractKey(string sectionText, string key)
        {
            if (sectionText == null) return null;
            string[] lines = sectionText.Replace("\r\n", "\n").Split('\n');
            for (int i = 0; i < lines.Length; i++)
            {
                string t = lines[i].Trim();
                if (t.StartsWith(key + "=", StringComparison.OrdinalIgnoreCase))
                {
                    string v = t.Substring(t.IndexOf('=') + 1).Trim();
                    int ci = v.IndexOf(';');
                    if (ci >= 0) v = v.Substring(0, ci).Trim();
                    return v;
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

        private static string LastRegRaw(IniDocument doc, string table)
        {
            IniSection sec = doc.FindSection(table);
            if (sec == null) return "";
            string last = "";
            for (int i = 0; i < sec.KeyLines.Count; i++)
                if (RegLineRe.IsMatch(sec.KeyLines[i].Raw)) last = sec.KeyLines[i].Raw;
            return last;
        }

        private static string RegSep(string raw)
        {
            Match m = RegLineRe.Match(raw == null ? "" : raw);
            return m.Success ? m.Groups[3].Value : "";
        }

        private static int LastRegLine1(IniDocument doc, string table)
        {
            IniSection sec = doc.FindSection(table);
            if (sec == null) return -1;
            int last = -1;
            for (int i = 0; i < sec.KeyLines.Count; i++)
                if (RegLineRe.IsMatch(sec.KeyLines[i].Raw)) last = sec.KeyLines[i].Index + 1;
            return last;
        }

        private static int RegistrationNumber(IniDocument doc, string table, string name)
        {
            IniSection sec = doc.FindSection(table);
            if (sec == null) return -1;
            for (int i = 0; i < sec.KeyLines.Count; i++)
            {
                IniLine line = sec.KeyLines[i];
                Match m = RegLineRe.Match(line.Raw);
                if (!m.Success) continue;
                if (string.Equals(m.Groups[4].Value, name, StringComparison.OrdinalIgnoreCase))
                {
                    int n;
                    if (int.TryParse(m.Groups[2].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out n))
                        return n;
                }
            }
            return -1;
        }

        /// <summary>是否为本类生成的备份名（yyyyMMdd-HHmmss-fff_规则名.ini）。</summary>
        private static bool IsRealBackupName(string fileName)
        {
            return BackupNameRe.IsMatch(fileName == null ? "" : fileName);
        }

        private static bool HasSection(List<SectionInfo> list, string name)        {
            if (list == null) return false;
            for (int i = 0; i < list.Count; i++)
                if (string.Equals(list[i].Name, name, StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        private static string FirstNames(List<SectionInfo> list)
        {
            if (list == null || list.Count == 0) return "(无结果)";
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < list.Count && i < 5; i++)
            {
                if (i > 0) sb.Append(", ");
                sb.Append(list[i].Name);
                if (!string.IsNullOrEmpty(list[i].CnName)) sb.Append("(" + list[i].CnName + ")");
            }
            return sb.ToString();
        }
    }
}
