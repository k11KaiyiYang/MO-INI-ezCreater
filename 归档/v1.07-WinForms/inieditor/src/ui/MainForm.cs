using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;
using IniTools;

namespace IniEditorUI
{
    /// <summary>主窗口：搜索、字段编辑、原始文本、变更预览、保存。</summary>
    public class MainForm : Form
    {
        // ===== 常量 =====
        private const int MaxSearchResults = 2000;
        private const int EM_SETCUEBANNER = 0x1501;
        private const int MaxEditorTabs = 12;

        // 字段表格列索引（每个标签各自持有 DataGridView，列顺序固定）
        private const int ColKey = 0;
        private const int ColValue = 1;
        private const int ColDesc = 2;
        private const int ColDefault = 3;

        /// <summary>「显示类型」多选可选项（不含"全部"）。</summary>
        private static readonly string[] TypeLabels = new string[]
        {
            "建筑", "步兵", "载具", "飞行器", "武器", "抛射体", "弹头",
            "超级武器", "动画", "模型", "全局", "其他"
        };

        private static readonly string[] TypeCodes = new string[]
        {
            "building", "infantry", "vehicle", "aircraft", "weapon",
            "projectile", "warhead", "superweapon", "animation", "art", "global", "other"
        };

        // ===== 环境与数据 =====
        private KnowledgeBase kb;
        private IniDocument rulesDoc;
        private IniDocument artDoc;
        private IniDocument currentDoc;
        private IniSection currentSection;
        private SectionInfo currentInfo;
        private readonly List<string> loadMessages = new List<string>();
        private List<RowData> allRows = new List<RowData>();
        private readonly List<RowData> emptyRows = new List<RowData>();
        private List<EditorTab> editorTabs = new List<EditorTab>();
        private EditorTab activeTab;
        private TabPage placeholderPage;
        private DataGridView placeholderGrid;
        private bool suppressEditorTab;
        private bool suppressFieldFilter;
        private bool suppressTypeEvents;
        private bool uiStateApplied;
        private int[] restoredColumnWidths;
        private List<string> selectedTypes = new List<string>();
        private ContextMenuStrip typeMenu;
        private CheckedListBox typeList;
        private List<SectionInfo> createdCache = new List<SectionInfo>();
        private Dictionary<string, bool> createdKeySet = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
        private List<SectionInfo> liveSections = new List<SectionInfo>();
        private List<FieldInfo> requiredWarnings = new List<FieldInfo>();
        private Dictionary<string, string> cloneSourceCache =
            new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        private ContextMenuStrip addFieldMenu;
        private ReferenceIndex references;
        private bool referencesDirty = true;
        private bool referencesBuilt;
        private bool suppressFileTab = false;
        private bool loadingSection = false;

        // ===== 控件 =====
        private MenuStrip menuStrip;
        private Panel topPanel;
        private TabControl tabFiles;
        private TextBox txtSearch;
        private Button btnTypeFilter;
        private Button btnSearch;
        private Button btnDict;
        private Button btnClone;
        private Button btnImport;
        private Button btnCreated;
        private SplitContainer splitMain;
        private Label lblResultCount;
        private ListViewEx lvResults;
        private TabControl tabRight;
        private TabPage pageFields;
        private TabPage pageRaw;
        private TabPage pageChanges;
        private TabPage pageLinks;
        private SplitContainer spLinks;
        private ListViewEx lvOutgoing;
        private ListViewEx lvIncoming;
        private Label lblLinksEmpty;
        private Label lblSectionTitle;
        private Label lblRequiredWarning;
        private TextBox txtFieldFilter;
        private DataGridView dgvFields;
        private TabControl tabEditors;
        private Button btnAddField;
        private Button btnDeleteField;
        private Button btnUndoSection;
        private Button btnEditFieldDoc;
        private Button btnCloseTab;
        private TextBox txtRaw;
        private ListViewEx lvChanges;
        private Button btnSaveAll;
        private StatusStrip statusStrip;
        private ToolStripStatusLabel lblStSection;
        private ToolStripStatusLabel lblStCounts;
        private ToolStripStatusLabel lblStChanges;
        private ToolStripStatusLabel lblStMessage;
        private ToolStripStatusLabel lblStBackup;
        private Timer tmrSearch;

        private static readonly string HelpText =
            "使用说明（v" + AppEnv.AppVersion + "）：\n\n" +
            "1. 左侧搜索框输入 中文名 / 英文名 / 注册名（支持部分匹配）；搜索框右侧「显示类型」是多选下拉（勾选即时过滤，含全选/清空；全部取消时列表为空并提示）。\n" +
            "2. 双击（或回车）搜索结果载入右侧「字段编辑」页：表格共四列——「字段」「当前值」（唯一可编辑列）、「说明」（只读，自动换行，鼠标悬停可看完整说明与所属章节）、「缺省值」（只读，鼠标悬停可看取值来源）。\n" +
            "3. 缺省值取值顺序：① 内置字段词典/补丁的明确缺省值；② 若当前段是克隆段（段内有「克隆自：X」标记），取原型单位 X 的同名字段值；③ 都没有显示灰色「（未注明）」。\n" +
            "4. 「新增字段」下拉菜单：可新增字段（点击即按解析出的缺省值填入）、已有字段（点击定位并高亮）、不可用字段（灰色并标注原因，如「建筑无效」「仅载具」「仅飞行单位（JumpJet=yes）」）、以及「高级：手动写入字段…」。菜单顶部显示当前段类型与 JumpJet=yes/no。\n" +
            "5. 字段说明可由用户协作完善：字段编辑页工具栏「编辑本字段说明…」、字段词典窗口双击行（或「编辑…」按钮）、或工具菜单「字段说明维护…」；可修改说明/缺省值/章节/仅适用类型/排除类型，改动写入补丁文件并在启动时合并覆盖内置知识库。\n" +
            "6. 字段说明补丁文件：" + PatchPathHint() + "（TSV，与内置 fields.tsv 同格式；可在「字段说明维护…」中导出/导入）。\n" +
            "7. 修改即时记录在内存中，切到「变更预览」页核对；点「保存全部修改」写入磁盘（保存前自动完整备份 + 变更日志）。\n" +
            "8. 克隆新建单位：工具栏「克隆新建单位」或工具菜单（Ctrl+N）。\n" +
            "9. 「我创建的段」：工具栏按钮或工具菜单，双击可直接跳转。\n" +
            "10. 「关联链接」页（v1.04）：列出本段字段指向的段（Outgoing）与指向本段的段（Incoming），双击任一行即可跳转；字段说明为「自动收集·待补充」的条目可在「字段说明维护…」里补充说明。\n" +
            "11. 字段维护窗口（v1.04）：单字段编辑窗口与「字段说明维护」窗口均可拖动缩放、可最大化，底部按钮栏（保存到补丁 / 恢复默认 / 取消）始终可见；单字段窗口提供「适用范围」三态矩阵（建筑 / 步兵 / 载具 / 机场战机），勾选 = 适用、取消 = 不适用、半选 = 未覆盖，并可与高级文本 only/exclude 手工互相覆盖。\n" +
            "12. 表格交互（v1.06）：左键点表头 = 升序 ▲ / 降序 ▼ / 再点取消；右键点表头 = 升序 / 降序 / 取消排序 / 复制本列内容，可分类列还有「筛选：」多选子菜单（勾选即时过滤，含全选/清空）。右键点数据行 = 各表按需菜单（打开该段 / 复制各列 / 按类型筛选 / 跳转关联段 / 编辑字段说明等）。字段编辑表格也可点击列头排序，切换段时自动重置。\n" +
            "13. 实时段索引（v1.06）：程序启动时按当前 rulesmo.ini / artmo.ini 实际内容重建段索引，搜索与浏览都使用它（不再使用内嵌知识库快照），因此回滚原版 ini 后不会搜到已不存在的段；若内嵌知识库段数不同步，状态栏会提示。工具 →「重建段索引（按当前 ini）」可手动重建。\n" +
            "14. 必填字段检查（v1.06）：载入段后自动按字段词典的「必填」规则检查，缺失时段标题下方出现「⚠ 缺少必填字段：N 项（点击查看详情）」，编辑/新增/删除后自动重算；保存前若有缺失会再次警告并列出清单（可选择仍然保存）。\n" +
            "15. 多标签字段编辑（v1.07）：双击搜索结果会在「字段编辑」页新建标签（最多 12 个），同一段不会重复打开；标签右键可关闭/关闭其他/全部关闭，工具栏「关闭当前标签」或 Ctrl+W 关闭；切换标签会恢复该标签的字段筛选与排序，并刷新原文/关联/变更/必填信息。\n" +
            "16. 星标（v1.07）：搜索结果行右键可「★ 星标此单位 / ☆ 取消星标」，星标行在类型前显示 ★、默认置顶，重启后保留（保存在用户配置目录的星标.tsv）。\n" +
            "17. 导入 INI…（v1.07）：工具栏「导入 INI…」可选择任意 ini（默认打开 工具备份 目录），确认后把对应 rulesmo/artmo 回滚为该版本（当前文件先自动备份到 工具备份\\…-导入前_…，请先关闭游戏）。\n" +
            "18. 界面记忆（v1.07）：关闭程序时记住窗口位置/大小/最大化、分栏宽度、字段表格列宽、显示类型勾选与上次打开的标签，下次启动自动恢复（坏数据自动忽略）。\n" +
            "19. 工具 → 回滚为原版 ini…（v1.05）：用 iniviewer\\原版ini文件备份\\ 中的原版 rulesmo.ini / artmo.ini 覆盖当前文件（当前文件会先自动备份到 工具备份\\…-回滚前_…，请先关闭游戏）。\n" +
            "20. 文件 → 设置…：可修改游戏根目录、备份目录与备份保留份数。\n" +
            "21. 快捷键：F5 重新加载两个 ini；Ctrl+N 克隆新建单位；Ctrl+W 关闭当前字段编辑标签。\n\n" +
            "注意：直接修改游戏 ini 有风险，保存前请核对变更列表；所有备份位于状态栏显示的备份目录。";

        private static readonly string AboutText =
            "心灵终结 INI 快速编辑器\n版本 " + AppEnv.AppVersion + "\n\n" +
            "用于《心灵终结 3.3.6》rulesmo.ini / artmo.ini 的中文检索、字段编辑与单位克隆。\n" +
            "搜索：中文名 / 英文名 / 注册名，支持部分匹配；\n" +
            "字段编辑：四列（字段 / 当前值 / 说明 / 缺省值），说明与缺省值只读并带悬浮提示；\n" +
            "缺省值回退：词典缺省值 → 克隆来源（原型单位）同名值 → 「（未注明）」；\n" +
            "新增字段：下拉菜单按可新增 / 已有 / 不可用分组，并按当前段 JumpJet 状态排除飞行专用字段；\n" +
            "字段说明补丁：说明、缺省值、章节、适用类型、需 JumpJet 均可由用户在补丁文件中覆盖内置知识库；\n" +
            "  入口：工具 → 字段说明维护…；补丁文件：" + PatchPathHint() + "\n" +
            "v1.04 新增：字段维护窗口可缩放（保存按钮固定可见）；「适用范围」三态矩阵维护 only/exclude；\n" +
            "  自动收集的字段（章节为「自动收集·待补充」）同样可在维护窗口中补充说明；主窗口新增「关联链接」页可双击跳转。\n" +
            "v1.05 新增：列表表头点击排序（▲/▼）与多选过滤（▼ 菜单）；字段编辑表格列头排序；\n" +
            "  工具 →「回滚为原版 ini…」可把当前 rulesmo/artmo 恢复为原版备份（先自动备份当前文件）。\n" +
            "v1.06 新增：按当前 ini 实时重建段索引（搜索/浏览用实时索引，修复回滚后搜到旧段的问题）；\n" +
            "  表头右键菜单（排序/复制列/筛选）与各表数据行右键菜单；必填字段缺失警告栏与保存前提醒。\n" +
            "v1.07 新增：工具栏「导入 INI…」（导入并回滚为指定版本）；搜索结果星标（★ 置顶、重启保留）；\n" +
            "  「显示类型」勾选式多选下拉；字段编辑多标签页（标题 [注册名] · 中文名，最多 12 个，Ctrl+W 关闭）；\n" +
            "  界面记忆（窗口位置/大小/最大化、分栏、列宽、显示类型、上次标签）。\n" +
            "保存自动备份（保留份数可在「文件 → 设置…」中修改）并追加变更日志；克隆支持深度复制武器与精英武器。\n\n" +
            "运行环境：.NET Framework 4.x / WinForms";

        /// <summary>补丁文件位置提示（帮助/关于文案用）。</summary>
        private static string PatchPathHint()
        {
            if (!string.IsNullOrEmpty(AppEnv.PatchPath))
            {
                return AppEnv.PatchPath;
            }
            return "用户配置目录下的 字段说明补丁.tsv";
        }

        public MainForm()
        {
            InitializeComponent();
        }

        // ============================================================
        // 界面构建（纯代码，不使用 Designer）
        // ============================================================
        private void InitializeComponent()
        {
            this.SuspendLayout();
            suppressEditorTab = true;   // 构造期不触发标签切换刷新（部分控件尚未创建）

            Font uiFont = new Font("微软雅黑", 9f);
            this.Font = uiFont;
            this.AutoScaleMode = AutoScaleMode.None;
            this.Text = "心灵终结 INI 快速编辑器 v" + AppEnv.AppVersion;
            this.ClientSize = new Size(1180, 780);
            this.StartPosition = FormStartPosition.CenterScreen;
            this.MinimumSize = new Size(940, 620);

            // ---------- 菜单 ----------
            menuStrip = new MenuStrip();
            menuStrip.Font = uiFont;

            ToolStripMenuItem miFile = new ToolStripMenuItem("文件(&F)");
            ToolStripMenuItem miReload = new ToolStripMenuItem("重新加载(&R)");
            miReload.ShortcutKeys = Keys.F5;
            miReload.Click += new EventHandler(OnReloadClick);
            ToolStripMenuItem miOpenIniDir = new ToolStripMenuItem("打开 ini 目录(&O)");
            miOpenIniDir.Click += new EventHandler(OnOpenIniDirClick);
            ToolStripMenuItem miSettings = new ToolStripMenuItem("设置(&S)…");
            miSettings.Click += new EventHandler(OnSettingsClick);
            ToolStripMenuItem miExit = new ToolStripMenuItem("退出(&X)");
            miExit.Click += new EventHandler(OnExitClick);
            miFile.DropDownItems.AddRange(new ToolStripItem[]
            {
                miReload, new ToolStripSeparator(), miSettings, new ToolStripSeparator(),
                miOpenIniDir, new ToolStripSeparator(), miExit
            });

            ToolStripMenuItem miTools = new ToolStripMenuItem("工具(&T)");
            ToolStripMenuItem miClone = new ToolStripMenuItem("克隆新建单位(&C)");
            miClone.ShortcutKeys = Keys.Control | Keys.N;
            miClone.Click += new EventHandler(OnCloneClick);
            ToolStripMenuItem miCreated = new ToolStripMenuItem("我创建的段(&M)…");
            miCreated.Click += new EventHandler(OnCreatedSectionsClick);
            ToolStripMenuItem miFieldDoc = new ToolStripMenuItem("字段说明维护(&D)…");
            miFieldDoc.Click += new EventHandler(OnFieldDocManagerClick);
            ToolStripMenuItem miOpenBackup = new ToolStripMenuItem("打开备份文件夹(&B)");
            miOpenBackup.Click += new EventHandler(OnOpenBackupDirClick);
            ToolStripMenuItem miRollback = new ToolStripMenuItem("回滚为原版 ini…");
            miRollback.Click += new EventHandler(OnRestoreOriginalClick);
            ToolStripMenuItem miRebuildIndex = new ToolStripMenuItem("重建段索引（按当前 ini）");
            miRebuildIndex.Click += new EventHandler(OnRebuildLiveIndexClick);
            ToolStripMenuItem miStatistics = new ToolStripMenuItem("数据统计(&S)");
            miStatistics.Click += new EventHandler(OnStatisticsClick);
            miTools.DropDownItems.AddRange(new ToolStripItem[]
            {
                miClone, new ToolStripSeparator(), miCreated, new ToolStripSeparator(),
                miFieldDoc, new ToolStripSeparator(), miOpenBackup, new ToolStripSeparator(),
                miRebuildIndex, new ToolStripSeparator(), miRollback, new ToolStripSeparator(), miStatistics
            });

            ToolStripMenuItem miHelp = new ToolStripMenuItem("帮助(&H)");
            ToolStripMenuItem miUsage = new ToolStripMenuItem("使用说明(&U)");
            miUsage.Click += new EventHandler(OnUsageClick);
            ToolStripMenuItem miAbout = new ToolStripMenuItem("关于(&A)");
            miAbout.Click += new EventHandler(OnAboutClick);
            miHelp.DropDownItems.AddRange(new ToolStripItem[] { miUsage, new ToolStripSeparator(), miAbout });

            menuStrip.Items.AddRange(new ToolStripItem[] { miFile, miTools, miHelp });
            this.MainMenuStrip = menuStrip;

            // ---------- 顶部工具栏 ----------
            topPanel = new Panel();
            topPanel.Dock = DockStyle.Top;
            topPanel.Height = 62;

            tabFiles = new TabControl();
            tabFiles.Dock = DockStyle.Left;
            tabFiles.Width = 240;
            TabPage tpRules = new TabPage("rulesmo.ini");
            TabPage tpArt = new TabPage("artmo.ini");
            tabFiles.TabPages.Add(tpRules);
            tabFiles.TabPages.Add(tpArt);
            tabFiles.SelectedIndexChanged += new EventHandler(OnFileTabChanged);

            FlowLayoutPanel flowTop = new FlowLayoutPanel();
            flowTop.Dock = DockStyle.Fill;
            flowTop.WrapContents = false;
            flowTop.AutoScroll = false;
            flowTop.Padding = new Padding(6, 16, 6, 4);

            Label lblSearch = new Label();
            lblSearch.Text = "搜索：";
            lblSearch.AutoSize = true;
            lblSearch.Margin = new Padding(2, 6, 2, 0);

            txtSearch = new TextBox();
            txtSearch.Width = 310;
            txtSearch.Margin = new Padding(2, 3, 8, 0);
            txtSearch.TextChanged += new EventHandler(OnSearchTextChanged);
            txtSearch.KeyDown += new KeyEventHandler(OnSearchKeyDown);

            btnTypeFilter = new Button();
            btnTypeFilter.Text = "显示类型：全部 ▼";
            btnTypeFilter.Width = 150;
            btnTypeFilter.Height = 26;
            btnTypeFilter.Margin = new Padding(2, 3, 8, 0);
            btnTypeFilter.Click += new EventHandler(OnTypeFilterButtonClick);
            InitTypeFilterMenu();
            ResetTypeSelectionToAll();

            btnSearch = new Button();
            btnSearch.Text = "搜索";
            btnSearch.Width = 70;
            btnSearch.Height = 26;
            btnSearch.Margin = new Padding(2, 3, 8, 0);
            btnSearch.Click += new EventHandler(OnSearchClick);

            btnDict = new Button();
            btnDict.Text = "字段词典";
            btnDict.Width = 90;
            btnDict.Height = 26;
            btnDict.Margin = new Padding(2, 3, 8, 0);
            btnDict.Click += new EventHandler(OnDictClick);

            btnClone = new Button();
            btnClone.Text = "克隆新建单位";
            btnClone.Width = 110;
            btnClone.Height = 26;
            btnClone.Margin = new Padding(2, 3, 8, 0);
            btnClone.Click += new EventHandler(OnCloneClick);

            btnImport = new Button();
            btnImport.Text = "导入 INI…";
            btnImport.Width = 100;
            btnImport.Height = 26;
            btnImport.Margin = new Padding(2, 3, 8, 0);
            btnImport.Click += new EventHandler(OnImportIniClick);

            btnCreated = new Button();
            btnCreated.Text = "我创建的段";
            btnCreated.Width = 100;
            btnCreated.Height = 26;
            btnCreated.Margin = new Padding(2, 3, 8, 0);
            btnCreated.Click += new EventHandler(OnCreatedSectionsClick);

            flowTop.Controls.Add(lblSearch);
            flowTop.Controls.Add(txtSearch);
            flowTop.Controls.Add(btnTypeFilter);
            flowTop.Controls.Add(btnSearch);
            flowTop.Controls.Add(btnDict);
            flowTop.Controls.Add(btnClone);
            flowTop.Controls.Add(btnImport);
            flowTop.Controls.Add(btnCreated);

            topPanel.Controls.Add(flowTop);
            topPanel.Controls.Add(tabFiles);

            // ---------- 左侧搜索结果 + 右侧编辑区 ----------
            splitMain = new SplitContainer();
            splitMain.Dock = DockStyle.Fill;
            splitMain.Orientation = Orientation.Vertical;
            splitMain.SplitterWidth = 6;
            splitMain.FixedPanel = FixedPanel.Panel1;

            Panel pnlLeft = new Panel();
            pnlLeft.Dock = DockStyle.Fill;

            lblResultCount = new Label();
            lblResultCount.Dock = DockStyle.Top;
            lblResultCount.Height = 24;
            lblResultCount.Text = "搜索结果";
            lblResultCount.TextAlign = ContentAlignment.MiddleLeft;
            lblResultCount.Padding = new Padding(6, 0, 0, 0);
            lblResultCount.BackColor = Color.FromArgb(245, 245, 245);

            lvResults = new ListViewEx();
            lvResults.Dock = DockStyle.Fill;
            lvResults.View = View.Details;
            lvResults.FullRowSelect = true;
            lvResults.GridLines = true;
            lvResults.MultiSelect = false;
            lvResults.HideSelection = false;
            lvResults.Columns.Add("类型", 78, HorizontalAlignment.Left);
            lvResults.Columns.Add("中文名", 140, HorizontalAlignment.Left);
            lvResults.Columns.Add("注册名", 180, HorizontalAlignment.Left);
            lvResults.Columns.Add("英文名", 150, HorizontalAlignment.Left);
            lvResults.Columns.Add("行号", 62, HorizontalAlignment.Right);
            lvResults.AddFilterColumn(0, "类型");
            lvResults.RowMenuProvider = new ListViewEx.RowMenuBuilder(OnSearchResultRowMenu);
            lvResults.DoubleClick += new EventHandler(OnResultDoubleClick);
            lvResults.KeyDown += new KeyEventHandler(OnResultKeyDown);

            pnlLeft.Controls.Add(lvResults);
            pnlLeft.Controls.Add(lblResultCount);
            splitMain.Panel1.Controls.Add(pnlLeft);

            // ---------- 右侧 TabControl ----------
            tabRight = new TabControl();
            tabRight.Dock = DockStyle.Fill;

            // 页1：字段编辑
            pageFields = new TabPage("字段编辑");
            pageFields.Padding = new Padding(3);

            lblSectionTitle = new Label();
            lblSectionTitle.Dock = DockStyle.Top;
            lblSectionTitle.Height = 34;
            lblSectionTitle.Text = "（未选择段：请在左侧搜索并双击载入）";
            lblSectionTitle.TextAlign = ContentAlignment.MiddleLeft;
            lblSectionTitle.Font = new Font("微软雅黑", 9.5f, FontStyle.Bold);
            lblSectionTitle.Padding = new Padding(6, 0, 0, 0);
            lblSectionTitle.BackColor = Color.FromArgb(240, 246, 252);

            // 必填字段警告栏（v1.06）：默认隐藏，载入段后按缺失数量显示
            lblRequiredWarning = new Label();
            lblRequiredWarning.Dock = DockStyle.Top;
            lblRequiredWarning.Height = 26;
            lblRequiredWarning.TextAlign = ContentAlignment.MiddleLeft;
            lblRequiredWarning.Padding = new Padding(8, 0, 0, 0);
            lblRequiredWarning.Font = new Font("微软雅黑", 9f, FontStyle.Bold);
            lblRequiredWarning.ForeColor = Color.Firebrick;
            lblRequiredWarning.BackColor = Color.FromArgb(255, 247, 230);
            lblRequiredWarning.Cursor = Cursors.Hand;
            lblRequiredWarning.Visible = false;
            lblRequiredWarning.Click += new EventHandler(OnRequiredWarningClick);

            FlowLayoutPanel flowFields = new FlowLayoutPanel();
            flowFields.Dock = DockStyle.Top;
            flowFields.Height = 34;
            flowFields.WrapContents = false;
            flowFields.Padding = new Padding(4, 4, 4, 2);

            Label lblFilter = new Label();
            lblFilter.Text = "字段筛选：";
            lblFilter.AutoSize = true;
            lblFilter.Margin = new Padding(2, 6, 2, 0);

            txtFieldFilter = new TextBox();
            txtFieldFilter.Width = 180;
            txtFieldFilter.Margin = new Padding(2, 3, 10, 0);
            txtFieldFilter.TextChanged += new EventHandler(OnFieldFilterChanged);

            btnAddField = new Button();
            btnAddField.Text = "新增字段";
            btnAddField.Width = 84;
            btnAddField.Height = 26;
            btnAddField.Margin = new Padding(2, 3, 6, 0);
            btnAddField.Click += new EventHandler(OnAddFieldClick);

            btnDeleteField = new Button();
            btnDeleteField.Text = "删除字段";
            btnDeleteField.Width = 84;
            btnDeleteField.Height = 26;
            btnDeleteField.Margin = new Padding(2, 3, 6, 0);
            btnDeleteField.Click += new EventHandler(OnDeleteFieldClick);

            btnUndoSection = new Button();
            btnUndoSection.Text = "撤销本段修改";
            btnUndoSection.Width = 108;
            btnUndoSection.Height = 26;
            btnUndoSection.Margin = new Padding(2, 3, 6, 0);
            btnUndoSection.Click += new EventHandler(OnUndoSectionClick);

            btnEditFieldDoc = new Button();
            btnEditFieldDoc.Text = "编辑本字段说明…";
            btnEditFieldDoc.Width = 128;
            btnEditFieldDoc.Height = 26;
            btnEditFieldDoc.Margin = new Padding(2, 3, 6, 0);
            btnEditFieldDoc.Click += new EventHandler(OnEditFieldDocClick);

            flowFields.Controls.Add(lblFilter);
            flowFields.Controls.Add(txtFieldFilter);
            flowFields.Controls.Add(btnAddField);
            flowFields.Controls.Add(btnDeleteField);
            flowFields.Controls.Add(btnUndoSection);
            flowFields.Controls.Add(btnEditFieldDoc);

            btnCloseTab = new Button();
            btnCloseTab.Text = "关闭当前标签";
            btnCloseTab.Width = 108;
            btnCloseTab.Height = 26;
            btnCloseTab.Margin = new Padding(2, 3, 6, 0);
            btnCloseTab.Click += new EventHandler(OnCloseTabClick);
            flowFields.Controls.Add(btnCloseTab);

            // v1.07：多标签字段编辑（每个标签独立 DataGridView）
            tabEditors = new TabControl();
            tabEditors.Dock = DockStyle.Fill;
            tabEditors.SelectedIndexChanged += new EventHandler(OnEditorsTabChanged);
            ContextMenuStrip tabMenu = new ContextMenuStrip();
            ToolStripMenuItem miCloseTab = new ToolStripMenuItem("关闭");
            miCloseTab.Click += new EventHandler(OnCloseTabMenuClick);
            ToolStripMenuItem miCloseOthers = new ToolStripMenuItem("关闭其他");
            miCloseOthers.Click += new EventHandler(OnCloseOthersMenuClick);
            ToolStripMenuItem miCloseAll = new ToolStripMenuItem("全部关闭");
            miCloseAll.Click += new EventHandler(OnCloseAllMenuClick);
            tabMenu.Items.AddRange(new ToolStripItem[]
            {
                miCloseTab, new ToolStripSeparator(), miCloseOthers, miCloseAll
            });
            tabEditors.ContextMenuStrip = tabMenu;

            placeholderGrid = CreateFieldGrid();
            activeTab = null;
            dgvFields = placeholderGrid;
            allRows = emptyRows;
            CreatePlaceholderPage();

            pageFields.Controls.Add(tabEditors);
            pageFields.Controls.Add(flowFields);
            pageFields.Controls.Add(lblRequiredWarning);
            pageFields.Controls.Add(lblSectionTitle);

            // 页2：原始文本
            pageRaw = new TabPage("原始文本");
            pageRaw.Padding = new Padding(3);

            txtRaw = new TextBox();
            txtRaw.Dock = DockStyle.Fill;
            txtRaw.Multiline = true;
            txtRaw.ReadOnly = true;
            txtRaw.ScrollBars = ScrollBars.Both;
            txtRaw.WordWrap = false;
            txtRaw.Font = new Font("Consolas", 9f);
            txtRaw.BackColor = Color.White;
            pageRaw.Controls.Add(txtRaw);

            // 页3：变更预览
            pageChanges = new TabPage("变更预览");
            pageChanges.Padding = new Padding(3);

            lvChanges = new ListViewEx();
            lvChanges.Dock = DockStyle.Fill;
            lvChanges.View = View.Details;
            lvChanges.FullRowSelect = true;
            lvChanges.GridLines = true;
            lvChanges.MultiSelect = false;
            lvChanges.HideSelection = false;
            lvChanges.Columns.Add("文件", 90, HorizontalAlignment.Left);
            lvChanges.Columns.Add("段", 170, HorizontalAlignment.Left);
            lvChanges.Columns.Add("字段", 150, HorizontalAlignment.Left);
            lvChanges.Columns.Add("旧值", 150, HorizontalAlignment.Left);
            lvChanges.Columns.Add("新值", 150, HorizontalAlignment.Left);
            lvChanges.Columns.Add("行号", 62, HorizontalAlignment.Right);
            lvChanges.RowMenuProvider = new ListViewEx.RowMenuBuilder(OnChangeRowMenu);

            Panel pnlChangesBottom = new Panel();
            pnlChangesBottom.Dock = DockStyle.Bottom;
            pnlChangesBottom.Height = 44;

            btnSaveAll = new Button();
            btnSaveAll.Text = "保存全部修改";
            btnSaveAll.Width = 150;
            btnSaveAll.Height = 30;
            btnSaveAll.Location = new Point(8, 7);
            btnSaveAll.Click += new EventHandler(OnSaveAllClick);

            Label lblSaveHint = new Label();
            lblSaveHint.Text = "注：修改暂存在内存中；保存前自动完整备份并写入变更日志。";
            lblSaveHint.AutoSize = true;
            lblSaveHint.ForeColor = Color.DimGray;
            lblSaveHint.Location = new Point(170, 14);

            pnlChangesBottom.Controls.Add(btnSaveAll);
            pnlChangesBottom.Controls.Add(lblSaveHint);

            pageChanges.Controls.Add(lvChanges);
            pageChanges.Controls.Add(pnlChangesBottom);

            // 页4：关联链接（v1.04）
            pageLinks = new TabPage("关联链接");
            pageLinks.Padding = new Padding(3);

            lblLinksEmpty = new Label();
            lblLinksEmpty.Dock = DockStyle.Top;
            lblLinksEmpty.Height = 26;
            lblLinksEmpty.TextAlign = ContentAlignment.MiddleLeft;
            lblLinksEmpty.Padding = new Padding(8, 0, 0, 0);
            lblLinksEmpty.ForeColor = Color.DimGray;
            lblLinksEmpty.Visible = false;

            spLinks = new SplitContainer();
            spLinks.Dock = DockStyle.Fill;
            spLinks.Orientation = Orientation.Horizontal;
            spLinks.SplitterWidth = 6;

            Panel pnlLinksOut = new Panel();
            pnlLinksOut.Dock = DockStyle.Fill;

            Label lblLinksOutTitle = new Label();
            lblLinksOutTitle.Dock = DockStyle.Top;
            lblLinksOutTitle.Height = 24;
            lblLinksOutTitle.Text = "本段字段指向的段（Outgoing：字段 / 目标类型 / 目标名）";
            lblLinksOutTitle.TextAlign = ContentAlignment.MiddleLeft;
            lblLinksOutTitle.Padding = new Padding(6, 0, 0, 0);
            lblLinksOutTitle.BackColor = Color.FromArgb(245, 245, 245);

            lvOutgoing = new ListViewEx();
            lvOutgoing.Dock = DockStyle.Fill;
            lvOutgoing.View = View.Details;
            lvOutgoing.FullRowSelect = true;
            lvOutgoing.GridLines = true;
            lvOutgoing.MultiSelect = false;
            lvOutgoing.HideSelection = false;
            lvOutgoing.ShowItemToolTips = true;
            lvOutgoing.Columns.Add("字段", 150, HorizontalAlignment.Left);
            lvOutgoing.Columns.Add("目标类型", 100, HorizontalAlignment.Left);
            lvOutgoing.Columns.Add("目标名", 260, HorizontalAlignment.Left);
            lvOutgoing.AddFilterColumn(1, "目标类型");
            lvOutgoing.RowMenuProvider = new ListViewEx.RowMenuBuilder(OnOutgoingRowMenu);
            lvOutgoing.DoubleClick += new EventHandler(OnLinksDoubleClick);

            pnlLinksOut.Controls.Add(lvOutgoing);
            pnlLinksOut.Controls.Add(lblLinksOutTitle);

            Panel pnlLinksIn = new Panel();
            pnlLinksIn.Dock = DockStyle.Fill;

            Label lblLinksInTitle = new Label();
            lblLinksInTitle.Dock = DockStyle.Top;
            lblLinksInTitle.Height = 24;
            lblLinksInTitle.Text = "指向本段的段（Incoming：来源类型 / 来源段 / 字段）";
            lblLinksInTitle.TextAlign = ContentAlignment.MiddleLeft;
            lblLinksInTitle.Padding = new Padding(6, 0, 0, 0);
            lblLinksInTitle.BackColor = Color.FromArgb(245, 245, 245);

            lvIncoming = new ListViewEx();
            lvIncoming.Dock = DockStyle.Fill;
            lvIncoming.View = View.Details;
            lvIncoming.FullRowSelect = true;
            lvIncoming.GridLines = true;
            lvIncoming.MultiSelect = false;
            lvIncoming.HideSelection = false;
            lvIncoming.ShowItemToolTips = true;
            lvIncoming.Columns.Add("来源类型", 100, HorizontalAlignment.Left);
            lvIncoming.Columns.Add("来源段", 260, HorizontalAlignment.Left);
            lvIncoming.Columns.Add("字段", 150, HorizontalAlignment.Left);
            lvIncoming.AddFilterColumn(0, "来源类型");
            lvIncoming.RowMenuProvider = new ListViewEx.RowMenuBuilder(OnIncomingRowMenu);
            lvIncoming.DoubleClick += new EventHandler(OnLinksDoubleClick);

            pnlLinksIn.Controls.Add(lvIncoming);
            pnlLinksIn.Controls.Add(lblLinksInTitle);

            spLinks.Panel1.Controls.Add(pnlLinksOut);
            spLinks.Panel2.Controls.Add(pnlLinksIn);

            pageLinks.Controls.Add(spLinks);
            pageLinks.Controls.Add(lblLinksEmpty);

            tabRight.TabPages.Add(pageFields);
            tabRight.TabPages.Add(pageRaw);
            tabRight.TabPages.Add(pageChanges);
            tabRight.TabPages.Add(pageLinks);
            tabRight.SelectedIndexChanged += new EventHandler(OnRightTabChanged);
            splitMain.Panel2.Controls.Add(tabRight);

            // ---------- 状态栏 ----------
            statusStrip = new StatusStrip();
            lblStSection = new ToolStripStatusLabel("当前：未选择段");
            lblStCounts = new ToolStripStatusLabel("行数：0 / 段数：0");
            lblStChanges = new ToolStripStatusLabel("未保存变更：0");
            lblStMessage = new ToolStripStatusLabel("");
            lblStMessage.Spring = true;
            lblStMessage.TextAlign = ContentAlignment.MiddleLeft;
            lblStMessage.ForeColor = Color.DimGray;
            lblStBackup = new ToolStripStatusLabel("备份：");
            statusStrip.Items.AddRange(new ToolStripItem[]
            {
                lblStSection, new ToolStripStatusLabel("|"), lblStCounts,
                new ToolStripStatusLabel("|"), lblStChanges,
                lblStMessage, lblStBackup
            });

            // ---------- 计时器（搜索防抖） ----------
            tmrSearch = new Timer();
            tmrSearch.Interval = 300;
            tmrSearch.Tick += new EventHandler(OnSearchTimerTick);

            // ---------- 组装窗体 ----------
            this.Controls.Add(splitMain);
            this.Controls.Add(statusStrip);
            this.Controls.Add(topPanel);
            this.Controls.Add(menuStrip);

            this.Load += new EventHandler(OnFormLoad);
            this.FormClosing += new FormClosingEventHandler(OnFormClosing);

            suppressEditorTab = false;
            this.ResumeLayout(false);
            this.PerformLayout();
        }

        // ============================================================
        // 数据行模型
        // ============================================================
        private sealed class RowData
        {
            public string Key = "";
            public string Value = "";
            public string Desc = "";          // 说明（表格第三列，只读）
            public string Note = "";          // 说明列悬浮提示：Desc + 换行 + 「——章节」
            public string Default = "";       // 缺省值：空表示词典与原型单位都没有
            public string DefaultSource = ""; // 缺省值来源（tooltip）：词典缺省值 / 取自原型单位 X（克隆自）
        }

        /// <summary>v1.07 字段编辑标签：每个标签独立保存段/表格/行数据/筛选文本。</summary>
        private sealed class EditorTab
        {
            public SectionInfo Info;
            public IniSection Sec;
            public IniDocument Doc;
            public List<RowData> Rows = new List<RowData>();
            public DataGridView Grid;
            public TabPage Page;
            public string FilterText = "";
            public string FileKey = "rulesmo";
            public string Title = "";
        }

        // ============================================================
        // 生命周期
        // ============================================================
        private void OnFormLoad(object sender, EventArgs e)
        {
            try
            {
                StarStore.Load();
            }
            catch (Exception)
            {
            }
            try
            {
                UiStateStore.Load();
            }
            catch (Exception)
            {
            }
            SetupSplitter();
            SetupLinksSplitter();
            SendCueBanner();
            LoadAllData();
            ApplyUiState();
            PerformSearch();
        }

        /// <summary>关联链接页的上下分割条：窗口尺寸确定后再设置，避免构造期越界。</summary>
        private void SetupLinksSplitter()
        {
            try
            {
                if (spLinks == null)
                {
                    return;
                }
                int h = spLinks.Height;
                if (h < 120)
                {
                    return;
                }
                int d = h / 2;
                if (d < 60)
                {
                    d = 60;
                }
                if (d > h - 60)
                {
                    d = h - 60;
                }
                spLinks.SplitterDistance = d;
            }
            catch (Exception)
            {
            }
        }

        /// <summary>窗口尺寸确定后再设置分割条位置（避免构造期 SplitterDistance 越界异常）。</summary>
        private void SetupSplitter()
        {
            try
            {
                int w = splitMain.Width;
                if (w < 120)
                {
                    return;
                }
                splitMain.Panel1MinSize = 25;
                splitMain.Panel2MinSize = 25;
                int d = 470;
                int room = w - 60;
                if (d > room)
                {
                    d = room;
                }
                if (d < 60)
                {
                    d = 60;
                }
                splitMain.SplitterDistance = d;
                splitMain.Panel1MinSize = 240;
                if (w - 240 >= 420)
                {
                    splitMain.Panel2MinSize = 420;
                }
            }
            catch (Exception)
            {
            }
        }

        private void SendCueBanner()
        {
            try
            {
                NativeMethods.SendMessage(txtSearch.Handle, EM_SETCUEBANNER, new IntPtr(1),
                    "搜索：中文名 / 英文名 / 注册名，支持部分匹配");
            }
            catch (Exception)
            {
            }
        }

        private static class NativeMethods
        {
            [DllImport("user32.dll", CharSet = CharSet.Unicode)]
            public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, string lParam);
        }

        private void LoadAllData()
        {
            this.UseWaitCursor = true;
            try
            {
                loadMessages.Clear();
                try
                {
                    kb = KnowledgeBase.Load(AppEnv.PatchPath);
                }
                catch (Exception ex)
                {
                    kb = null;
                    loadMessages.Add("知识库加载失败：" + ex.Message);
                }

                rulesDoc = LoadDocument(Path.Combine(AppEnv.GameRoot, "rulesmo.ini"), "rulesmo.ini");
                artDoc = LoadDocument(Path.Combine(AppEnv.GameRoot, "artmo.ini"), "artmo.ini");

                // 备份保留份数来自全局设置（「文件 → 设置…」可改）
                if (rulesDoc != null)
                {
                    rulesDoc.BackupKeep = AppEnv.BackupKeep;
                }
                if (artDoc != null)
                {
                    artDoc.BackupKeep = AppEnv.BackupKeep;
                }

                if (rulesDoc == null && artDoc == null)
                {
                    loadMessages.Add("未加载到 ini，请检查游戏根目录：" + AppEnv.GameRoot);
                }

                // 关联链接索引（v1.04）：加载完成后构建并缓存
                RebuildReferenceIndex();
                // 实时段索引（v1.06）：按当前 ini 实际内容重建，搜索/浏览用它而不是内嵌知识库快照
                RebuildLiveSections();

                currentDoc = rulesDoc;
                suppressFileTab = true;
                if (rulesDoc != null)
                {
                    tabFiles.SelectedIndex = 0;
                }
                else if (artDoc != null)
                {
                    tabFiles.SelectedIndex = 1;
                    currentDoc = artDoc;
                }
                suppressFileTab = false;

                ResetEditorTabs();
                RefreshChanges();
                RefreshCreatedCache();
                RefreshCloneSourceCache();
                RefreshLinksPanel();
                RefreshRequiredWarnings();
                UpdateStatus();

                if (loadMessages.Count > 0)
                {
                    SetMessage(loadMessages[0]);
                }
            }
            finally
            {
                this.UseWaitCursor = false;
            }
        }

        private IniDocument LoadDocument(string path, string fileNameForMessage)
        {
            if (string.IsNullOrEmpty(path) || !File.Exists(path))
            {
                loadMessages.Add(fileNameForMessage + " 不存在：" + path);
                return null;
            }
            try
            {
                return IniDocument.Load(path);
            }
            catch (Exception ex)
            {
                loadMessages.Add(fileNameForMessage + " 加载失败：" + ex.Message);
                return null;
            }
        }

        // ============================================================
        // 字段编辑标签（v1.07）
        // ============================================================
        /// <summary>创建一个字段编辑用的 DataGridView（4 列，独立事件）。</summary>
        private DataGridView CreateFieldGrid()
        {
            DataGridView grid = new DataGridView();
            grid.Dock = DockStyle.Fill;
            grid.AllowUserToAddRows = false;
            grid.AllowUserToDeleteRows = false;
            grid.AllowUserToOrderColumns = false;
            grid.RowHeadersVisible = false;
            grid.MultiSelect = false;
            grid.SelectionMode = DataGridViewSelectionMode.FullRowSelect;
            grid.AutoSizeRowsMode = DataGridViewAutoSizeRowsMode.AllCells;
            grid.EditMode = DataGridViewEditMode.EditOnKeystrokeOrF2;
            grid.BackgroundColor = Color.White;
            grid.BorderStyle = BorderStyle.None;
            grid.CellValidating += new DataGridViewCellValidatingEventHandler(OnFieldCellValidating);
            grid.CellEndEdit += new DataGridViewCellEventHandler(OnFieldCellEndEdit);
            grid.DataError += new DataGridViewDataErrorEventHandler(OnGridDataError);

            DataGridViewTextBoxColumn ck = new DataGridViewTextBoxColumn();
            ck.HeaderText = "字段";
            ck.ReadOnly = true;
            ck.Width = 190;
            ck.SortMode = DataGridViewColumnSortMode.Automatic;

            DataGridViewTextBoxColumn cv = new DataGridViewTextBoxColumn();
            cv.HeaderText = "当前值";
            cv.ReadOnly = false;
            cv.AutoSizeMode = DataGridViewAutoSizeColumnMode.Fill;
            cv.FillWeight = 46f;
            cv.SortMode = DataGridViewColumnSortMode.Automatic;
            cv.DefaultCellStyle.WrapMode = DataGridViewTriState.False;

            DataGridViewTextBoxColumn cd = new DataGridViewTextBoxColumn();
            cd.HeaderText = "说明";
            cd.ReadOnly = true;
            cd.AutoSizeMode = DataGridViewAutoSizeColumnMode.Fill;
            cd.FillWeight = 38f;
            cd.SortMode = DataGridViewColumnSortMode.Automatic;
            cd.DefaultCellStyle.WrapMode = DataGridViewTriState.True;
            cd.DefaultCellStyle.ForeColor = Color.DimGray;

            DataGridViewTextBoxColumn cdf = new DataGridViewTextBoxColumn();
            cdf.HeaderText = "缺省值";
            cdf.ReadOnly = true;
            cdf.AutoSizeMode = DataGridViewAutoSizeColumnMode.Fill;
            cdf.FillWeight = 16f;
            cdf.SortMode = DataGridViewColumnSortMode.Automatic;
            cdf.DefaultCellStyle.WrapMode = DataGridViewTriState.False;
            cdf.DefaultCellStyle.ForeColor = Color.Black;

            grid.Columns.Add(ck);
            grid.Columns.Add(cv);
            grid.Columns.Add(cd);
            grid.Columns.Add(cdf);
            ApplySavedColumnWidths(grid);
            return grid;
        }

        private void ApplySavedColumnWidths(DataGridView grid)
        {
            if (grid == null || grid.Columns.Count < 4 ||
                restoredColumnWidths == null || restoredColumnWidths.Length < 4)
            {
                return;
            }
            try
            {
                int w0 = restoredColumnWidths[0];
                if (w0 >= 80 && w0 <= 900)
                {
                    grid.Columns[ColKey].Width = w0;
                }
                int sum = restoredColumnWidths[1] + restoredColumnWidths[2] + restoredColumnWidths[3];
                if (sum > 0)
                {
                    grid.Columns[ColValue].FillWeight = Math.Max(5f, restoredColumnWidths[1] * 100f / sum);
                    grid.Columns[ColDesc].FillWeight = Math.Max(5f, restoredColumnWidths[2] * 100f / sum);
                    grid.Columns[ColDefault].FillWeight = Math.Max(5f, restoredColumnWidths[3] * 100f / sum);
                }
            }
            catch (Exception)
            {
            }
        }

        private void ApplyRestoredColumnWidths()
        {
            try
            {
                if (placeholderGrid != null)
                {
                    ApplySavedColumnWidths(placeholderGrid);
                }
                for (int i = 0; i < editorTabs.Count; i++)
                {
                    if (editorTabs[i] != null)
                    {
                        ApplySavedColumnWidths(editorTabs[i].Grid);
                    }
                }
            }
            catch (Exception)
            {
            }
        }

        private void CreatePlaceholderPage()
        {
            if (placeholderPage != null)
            {
                return;
            }
            placeholderPage = new TabPage("（未打开段）");
            placeholderPage.Padding = new Padding(0);
            Label lbl = new Label();
            lbl.Dock = DockStyle.Fill;
            lbl.TextAlign = ContentAlignment.MiddleCenter;
            lbl.ForeColor = Color.DimGray;
            lbl.Text = "（未打开段：请在左侧搜索并双击载入，或从「我创建的段」/「关联链接」打开）";
            placeholderPage.Controls.Add(lbl);
            tabEditors.TabPages.Add(placeholderPage);
        }

        private void RemovePlaceholderPage()
        {
            if (placeholderPage == null)
            {
                return;
            }
            try
            {
                tabEditors.TabPages.Remove(placeholderPage);
            }
            catch (Exception)
            {
            }
            placeholderPage.Dispose();
            placeholderPage = null;
        }

        /// <summary>关闭全部标签并回到占位状态（LoadAllData 时调用）。</summary>
        private void ResetEditorTabs()
        {
            suppressEditorTab = true;
            try
            {
                for (int i = 0; i < editorTabs.Count; i++)
                {
                    EditorTab t = editorTabs[i];
                    if (t != null && t.Page != null)
                    {
                        tabEditors.TabPages.Remove(t.Page);
                        t.Page.Dispose();
                    }
                }
                editorTabs.Clear();
                RemovePlaceholderPage();
            }
            finally
            {
                suppressEditorTab = false;
            }
            activeTab = null;
            currentSection = null;
            currentInfo = null;
            currentDoc = rulesDoc;
            allRows = emptyRows;
            dgvFields = placeholderGrid;
            lblSectionTitle.Text = "（未选择段：请在左侧搜索并双击载入）";
            suppressFieldFilter = true;
            try
            {
                txtFieldFilter.Text = "";
            }
            finally
            {
                suppressFieldFilter = false;
            }
            RebuildGrid();
            txtRaw.Text = "";
            CreatePlaceholderPage();
            RefreshLinksPanel();
            UpdateRequiredWarningUi();
        }

        private EditorTab EditorTabFromPage(TabPage page)
        {
            if (page == null)
            {
                return null;
            }
            for (int i = 0; i < editorTabs.Count; i++)
            {
                if (editorTabs[i] != null && editorTabs[i].Page == page)
                {
                    return editorTabs[i];
                }
            }
            return null;
        }

        private EditorTab FindOpenTab(string fileKey, string sectionName, int line)
        {
            if (string.IsNullOrEmpty(sectionName))
            {
                return null;
            }
            for (int i = 0; i < editorTabs.Count; i++)
            {
                EditorTab t = editorTabs[i];
                if (t == null || t.Sec == null || !string.Equals(t.FileKey, fileKey, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                if (!string.Equals(t.Sec.Name, sectionName, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                if (line <= 0 || t.Sec.HeaderIndex + 1 == line)
                {
                    return t;
                }
            }
            for (int i = 0; i < editorTabs.Count; i++)
            {
                EditorTab t = editorTabs[i];
                if (t != null && t.Sec != null &&
                    string.Equals(t.FileKey, fileKey, StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(t.Sec.Name, sectionName, StringComparison.OrdinalIgnoreCase))
                {
                    return t;
                }
            }
            return null;
        }

        private EditorTab CreateEditorTab(SectionInfo info, IniDocument doc, IniSection sec, string fileKey)
        {
            bool oldSuppress = suppressEditorTab;
            suppressEditorTab = true;
            EditorTab tab = new EditorTab();
            try
            {
                RemovePlaceholderPage();
                tab.Info = info;
                tab.Doc = doc;
                tab.Sec = sec;
                tab.FileKey = fileKey;
                string cn = info.CnName == null ? "" : info.CnName.Trim();
                tab.Title = "[" + sec.Name + "]" + (cn.Length > 0 ? " · " + cn : "");

                TabPage page = new TabPage();
                page.Text = tab.Title;
                page.Padding = new Padding(0);
                page.ToolTipText = doc.FileName + " 第 " + (sec.HeaderIndex + 1) + " 行";
                DataGridView grid = CreateFieldGrid();
                page.Controls.Add(grid);
                tabEditors.TabPages.Add(page);
                tab.Page = page;
                tab.Grid = grid;
                editorTabs.Add(tab);
            }
            finally
            {
                suppressEditorTab = oldSuppress;
            }

            // 在建行数据期间临时把「当前视图」切到该标签（BuildRows/缺省值回退依赖这些字段）
            currentDoc = tab.Doc;
            currentSection = tab.Sec;
            currentInfo = tab.Info;
            allRows = tab.Rows;
            dgvFields = tab.Grid;
            tab.Rows.Clear();
            tab.Rows.AddRange(BuildRows(sec.Name, info.Type));
            return tab;
        }

        private void ActivateEditorTab(EditorTab tab)
        {
            if (tab == null)
            {
                return;
            }
            if (activeTab != null && activeTab != tab)
            {
                activeTab.FilterText = txtFieldFilter.Text == null ? "" : txtFieldFilter.Text;
            }
            activeTab = tab;
            suppressEditorTab = true;
            try
            {
                tabEditors.SelectedTab = tab.Page;
            }
            finally
            {
                suppressEditorTab = false;
            }
            ApplyActiveTabView();
        }

        /// <summary>把「当前视图」字段切换到活动标签（或占位）并刷新各面板。</summary>
        private void ApplyActiveTabView()
        {
            EditorTab tab = activeTab;
            if (tab == null || tab.Sec == null || tab.Doc == null)
            {
                currentDoc = rulesDoc;
                currentSection = null;
                currentInfo = null;
                allRows = emptyRows;
                dgvFields = placeholderGrid;
                lblSectionTitle.Text = "（未选择段：请在左侧搜索并双击载入）";
                suppressFieldFilter = true;
                try
                {
                    txtFieldFilter.Text = "";
                }
                finally
                {
                    suppressFieldFilter = false;
                }
                RebuildGrid();
                txtRaw.Text = "";
                RefreshLinksPanel();
                RefreshChanges();
                UpdateRequiredWarningUi();
                UpdateStatus();
                return;
            }
            currentDoc = tab.Doc;
            currentSection = tab.Sec;
            currentInfo = tab.Info;
            allRows = tab.Rows;
            dgvFields = tab.Grid;
            lblSectionTitle.Text = string.Format("{0} · {1} · {2} · 第 {3} 行",
                tab.Title, Safe(tab.Info == null ? "" : tab.Info.TypeCn), tab.Doc.FileName,
                tab.Sec.HeaderIndex + 1);
            suppressFieldFilter = true;
            try
            {
                txtFieldFilter.Text = tab.FilterText == null ? "" : tab.FilterText;
            }
            finally
            {
                suppressFieldFilter = false;
            }
            RebuildGrid();
            txtRaw.Text = tab.Doc.GetSectionText(tab.Sec.Name);
            txtRaw.SelectionLength = 0;
            txtRaw.SelectionStart = 0;
            RefreshLinksPanel();
            RefreshChanges();
            RefreshRequiredWarnings();
            UpdateStatus();
        }

        private void OnEditorsTabChanged(object sender, EventArgs e)
        {
            if (suppressEditorTab)
            {
                return;
            }
            if (activeTab != null)
            {
                activeTab.FilterText = txtFieldFilter.Text == null ? "" : txtFieldFilter.Text;
            }
            activeTab = EditorTabFromPage(tabEditors.SelectedTab);
            ApplyActiveTabView();
        }

        private void CloseEditorTab(EditorTab tab)
        {
            if (tab == null)
            {
                return;
            }
            if (activeTab != null)
            {
                activeTab.FilterText = txtFieldFilter.Text == null ? "" : txtFieldFilter.Text;
            }
            int idx = editorTabs.IndexOf(tab);
            if (idx < 0)
            {
                return;
            }
            bool wasActive = tab == activeTab;
            editorTabs.Remove(tab);
            suppressEditorTab = true;
            try
            {
                if (tab.Page != null)
                {
                    tabEditors.TabPages.Remove(tab.Page);
                    tab.Page.Dispose();
                }
            }
            finally
            {
                suppressEditorTab = false;
            }
            if (editorTabs.Count == 0)
            {
                activeTab = null;
                CreatePlaceholderPage();
                ApplyActiveTabView();
                return;
            }
            if (wasActive)
            {
                int next = idx;
                if (next >= editorTabs.Count)
                {
                    next = editorTabs.Count - 1;
                }
                if (next < 0)
                {
                    next = 0;
                }
                ActivateEditorTab(editorTabs[next]);
            }
            else
            {
                UpdateStatus();
            }
        }

        private void CloseCurrentTab()
        {
            CloseEditorTab(activeTab);
        }

        private void OnCloseTabClick(object sender, EventArgs e)
        {
            CloseCurrentTab();
        }

        private void OnCloseTabMenuClick(object sender, EventArgs e)
        {
            CloseCurrentTab();
        }

        private void OnCloseOthersMenuClick(object sender, EventArgs e)
        {
            EditorTab keep = activeTab;
            if (keep == null)
            {
                return;
            }
            List<EditorTab> others = new List<EditorTab>();
            for (int i = 0; i < editorTabs.Count; i++)
            {
                if (editorTabs[i] != null && editorTabs[i] != keep)
                {
                    others.Add(editorTabs[i]);
                }
            }
            for (int i = 0; i < others.Count; i++)
            {
                CloseEditorTab(others[i]);
            }
        }

        private void OnCloseAllMenuClick(object sender, EventArgs e)
        {
            List<EditorTab> all = new List<EditorTab>(editorTabs);
            for (int i = 0; i < all.Count; i++)
            {
                CloseEditorTab(all[i]);
            }
        }

        protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
        {
            if (keyData == (Keys.Control | Keys.W))
            {
                CloseCurrentTab();
                return true;
            }
            return base.ProcessCmdKey(ref msg, keyData);
        }

        // ============================================================
        // 「显示类型」多选下拉（v1.07）
        // ============================================================
        private void InitTypeFilterMenu()
        {
            typeMenu = new ContextMenuStrip();
            typeMenu.ShowImageMargin = false;
            typeMenu.Font = this.Font;

            Panel host = new Panel();
            host.Width = 200;

            typeList = new CheckedListBox();
            typeList.Dock = DockStyle.Fill;
            typeList.CheckOnClick = true;
            typeList.IntegralHeight = false;
            typeList.Font = this.Font;
            for (int i = 0; i < TypeLabels.Length; i++)
            {
                typeList.Items.Add(TypeLabels[i], true);
            }

            FlowLayoutPanel btns = new FlowLayoutPanel();
            btns.Dock = DockStyle.Bottom;
            btns.Height = 34;
            btns.FlowDirection = FlowDirection.LeftToRight;
            btns.WrapContents = false;
            btns.Padding = new Padding(4, 4, 4, 0);

            Button btnAllTypes = new Button();
            btnAllTypes.Text = "全选";
            btnAllTypes.Size = new Size(64, 26);
            btnAllTypes.Margin = new Padding(0, 0, 6, 0);
            btnAllTypes.Click += delegate
            {
                SetAllTypeChecks(true);
                RecomputeTypeSelection(true);
            };

            Button btnNoTypes = new Button();
            btnNoTypes.Text = "清空";
            btnNoTypes.Size = new Size(64, 26);
            btnNoTypes.Click += delegate
            {
                SetAllTypeChecks(false);
                RecomputeTypeSelection(true);
            };

            btns.Controls.Add(btnAllTypes);
            btns.Controls.Add(btnNoTypes);

            host.Controls.Add(typeList);
            host.Controls.Add(btns);
            int listHeight = TypeLabels.Length * 20 + 42;
            if (listHeight > 300)
            {
                listHeight = 300;
            }
            if (listHeight < 120)
            {
                listHeight = 120;
            }
            host.Height = listHeight;

            ToolStripControlHost hostItem = new ToolStripControlHost(host);
            hostItem.Margin = new Padding(0);
            hostItem.Padding = new Padding(0);
            typeMenu.Items.Add(hostItem);

            typeList.ItemCheck += new ItemCheckEventHandler(OnTypeListItemCheck);
        }

        private void OnTypeFilterButtonClick(object sender, EventArgs e)
        {
            if (typeMenu == null)
            {
                return;
            }
            typeMenu.Show(btnTypeFilter, new Point(0, btnTypeFilter.Height));
        }

        private void OnTypeListItemCheck(object sender, ItemCheckEventArgs e)
        {
            if (suppressTypeEvents)
            {
                return;
            }
            // 勾选状态在事件之后才更新：延迟到消息循环再重算
            try
            {
                this.BeginInvoke((MethodInvoker)delegate
                {
                    if (typeList != null && !typeList.IsDisposed)
                    {
                        RecomputeTypeSelection(true);
                    }
                });
            }
            catch (Exception)
            {
            }
        }

        private void SetAllTypeChecks(bool check)
        {
            if (typeList == null)
            {
                return;
            }
            suppressTypeEvents = true;
            try
            {
                for (int i = 0; i < typeList.Items.Count; i++)
                {
                    typeList.SetItemChecked(i, check);
                }
            }
            finally
            {
                suppressTypeEvents = false;
            }
        }

        private void ResetTypeSelectionToAll()
        {
            selectedTypes = new List<string>();
            for (int i = 0; i < TypeCodes.Length; i++)
            {
                selectedTypes.Add(TypeCodes[i]);
            }
            UpdateTypeButtonText();
        }

        private void RecomputeTypeSelection(bool runSearch)
        {
            selectedTypes = new List<string>();
            if (typeList != null)
            {
                for (int i = 0; i < typeList.Items.Count && i < TypeCodes.Length; i++)
                {
                    if (typeList.GetItemChecked(i))
                    {
                        selectedTypes.Add(TypeCodes[i]);
                    }
                }
            }
            UpdateTypeButtonText();
            try
            {
                UiStateStore.Set("Main.TypeFilter", GetTypeFilterCsv());
            }
            catch (Exception)
            {
            }
            if (runSearch)
            {
                PerformSearch();
            }
        }

        private void UpdateTypeButtonText()
        {
            if (btnTypeFilter == null)
            {
                return;
            }
            if (selectedTypes == null || selectedTypes.Count == 0)
            {
                btnTypeFilter.Text = "显示类型：0 项 ▼";
            }
            else if (selectedTypes.Count >= TypeCodes.Length)
            {
                btnTypeFilter.Text = "显示类型：全部 ▼";
            }
            else
            {
                btnTypeFilter.Text = string.Format("显示类型：{0} 项 ▼", selectedTypes.Count);
            }
        }

        /// <summary>空串=全部；"none"=一个都不选；否则英文 id 逗号分隔。</summary>
        private string GetTypeFilterCsv()
        {
            if (selectedTypes == null || selectedTypes.Count >= TypeCodes.Length)
            {
                return "";
            }
            if (selectedTypes.Count == 0)
            {
                return "none";
            }
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < selectedTypes.Count; i++)
            {
                if (sb.Length > 0)
                {
                    sb.Append(',');
                }
                sb.Append(selectedTypes[i]);
            }
            return sb.ToString();
        }

        private void ApplyTypeFilterFromCsv(string csv)
        {
            suppressTypeEvents = true;
            try
            {
                if (string.IsNullOrEmpty(csv) || csv.Trim().Equals("all", StringComparison.OrdinalIgnoreCase))
                {
                    if (typeList != null)
                    {
                        for (int i = 0; i < typeList.Items.Count; i++)
                        {
                            typeList.SetItemChecked(i, true);
                        }
                    }
                }
                else if (csv.Trim().Equals("none", StringComparison.OrdinalIgnoreCase))
                {
                    if (typeList != null)
                    {
                        for (int i = 0; i < typeList.Items.Count; i++)
                        {
                            typeList.SetItemChecked(i, false);
                        }
                    }
                }
                else
                {
                    Dictionary<string, bool> codes = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
                    string[] parts = csv.Split(',');
                    for (int i = 0; i < parts.Length; i++)
                    {
                        string p = parts[i] == null ? "" : parts[i].Trim();
                        if (p.Length > 0)
                        {
                            codes[p] = true;
                        }
                    }
                    if (typeList != null)
                    {
                        for (int i = 0; i < typeList.Items.Count && i < TypeCodes.Length; i++)
                        {
                            typeList.SetItemChecked(i, codes.ContainsKey(TypeCodes[i]));
                        }
                    }
                }
            }
            finally
            {
                suppressTypeEvents = false;
            }
            RecomputeTypeSelection(false);
        }

        // ============================================================
        // 星标（v1.07）
        // ============================================================
        private static bool IsStarredSection(SectionInfo si)
        {
            if (si == null || string.IsNullOrEmpty(si.Name))
            {
                return false;
            }
            try
            {
                return StarStore.IsStarred(NormalizeFileKey(si.File), si.Name);
            }
            catch (Exception)
            {
                return false;
            }
        }

        // ============================================================
        // 导入 INI（v1.07）
        // ============================================================
        private void OnImportIniClick(object sender, EventArgs e)
        {
            string message;
            bool ok = false;
            try
            {
                ok = ImportIniForm.Run(this, out message);
            }
            catch (Exception ex)
            {
                message = "导入失败：" + ex.Message;
                ok = false;
            }
            if (ok)
            {
                LoadAllData();
                PerformSearch();
                SetMessage("已导入 ini：" + Safe(message));
            }
            else if (!string.IsNullOrEmpty(message))
            {
                // 失败/取消原因由导入窗口自身提示，这里只同步状态栏
                SetMessage(message);
            }
        }

        // ============================================================
        // 界面记忆（v1.07）
        // ============================================================
        private void SaveUiState()
        {
            try
            {
                Rectangle b = this.WindowState == FormWindowState.Maximized ? this.RestoreBounds : this.Bounds;
                UiStateStore.Set("Main.Bounds", string.Format("{0},{1},{2},{3}", b.X, b.Y, b.Width, b.Height));
                UiStateStore.Set("Main.Maximized", this.WindowState == FormWindowState.Maximized ? "1" : "0");
                try
                {
                    UiStateStore.Set("Main.Split", splitMain.SplitterDistance.ToString());
                }
                catch (Exception)
                {
                }
                UiStateStore.Set("Main.GridColumns", GetGridColumnsCsv());
                UiStateStore.Set("Main.TypeFilter", GetTypeFilterCsv());
                UiStateStore.Set("Main.OuterTab", tabRight.SelectedIndex.ToString());
                if (activeTab != null && activeTab.Info != null)
                {
                    UiStateStore.Set("Main.ActiveTabFile", activeTab.FileKey);
                    UiStateStore.Set("Main.ActiveTabName", Safe(activeTab.Info.Name));
                }
                else
                {
                    UiStateStore.Set("Main.ActiveTabFile", "");
                    UiStateStore.Set("Main.ActiveTabName", "");
                }
                StringBuilder tabs = new StringBuilder();
                for (int i = 0; i < editorTabs.Count; i++)
                {
                    EditorTab t = editorTabs[i];
                    if (t == null || t.Info == null)
                    {
                        continue;
                    }
                    if (tabs.Length > 0)
                    {
                        tabs.Append(';');
                    }
                    tabs.Append(t.FileKey).Append('|').Append(Safe(t.Info.Name));
                }
                UiStateStore.Set("Main.Tabs", tabs.ToString());
                UiStateStore.Save();
            }
            catch (Exception)
            {
            }
        }

        private string GetGridColumnsCsv()
        {
            try
            {
                DataGridView g = dgvFields;
                if (activeTab == null && editorTabs.Count > 0)
                {
                    // 没有活动标签时用第一个标签的表格，避免记录占位表格的无效宽度
                    g = editorTabs[0].Grid;
                }
                if (g == null || g.Columns.Count < 4 || g.Columns[ColKey].Width <= 0 ||
                    !g.IsHandleCreated || g.Width < 300)
                {
                    string saved = UiStateStore.Get("Main.GridColumns", "");
                    if (!string.IsNullOrEmpty(saved))
                    {
                        return saved;
                    }
                    return "190,320,400,160";
                }
                return string.Format("{0},{1},{2},{3}",
                    g.Columns[ColKey].Width, g.Columns[ColValue].Width,
                    g.Columns[ColDesc].Width, g.Columns[ColDefault].Width);
            }
            catch (Exception)
            {
                return "";
            }
        }

        private static int[] ParseIntList(string text, int count)
        {
            if (count <= 0)
            {
                return null;
            }
            int[] arr = new int[count];
            if (string.IsNullOrEmpty(text))
            {
                return null;
            }
            string[] parts = text.Split(',');
            if (parts.Length < count)
            {
                return null;
            }
            for (int i = 0; i < count; i++)
            {
                int v;
                if (!int.TryParse(parts[i].Trim(), out v))
                {
                    return null;
                }
                arr[i] = v;
            }
            return arr;
        }

        private void ApplyUiState()
        {
            if (uiStateApplied)
            {
                return;
            }
            uiStateApplied = true;
            try
            {
                // 窗口位置/大小（校验屏幕范围与最小尺寸）
                string bounds = UiStateStore.Get("Main.Bounds", "");
                string[] bp = bounds.Split(',');
                if (bp != null && bp.Length == 4)
                {
                    int x;
                    int y;
                    int w;
                    int h;
                    if (int.TryParse(bp[0].Trim(), out x) && int.TryParse(bp[1].Trim(), out y) &&
                        int.TryParse(bp[2].Trim(), out w) && int.TryParse(bp[3].Trim(), out h))
                    {
                        if (w >= MinimumSize.Width && h >= MinimumSize.Height)
                        {
                            Rectangle r = new Rectangle(x, y, w, h);
                            bool visible = false;
                            Screen[] screens = Screen.AllScreens;
                            for (int i = 0; i < screens.Length; i++)
                            {
                                if (screens[i].WorkingArea.IntersectsWith(r))
                                {
                                    visible = true;
                                    break;
                                }
                            }
                            if (visible)
                            {
                                this.StartPosition = FormStartPosition.Manual;
                                this.Bounds = r;
                            }
                        }
                    }
                }
                if (UiStateStore.GetInt("Main.Maximized", 0) == 1)
                {
                    this.WindowState = FormWindowState.Maximized;
                }

                // 分栏
                int split = UiStateStore.GetInt("Main.Split", -1);
                if (split > 0)
                {
                    try
                    {
                        int max = splitMain.Width - splitMain.Panel2MinSize - splitMain.SplitterWidth;
                        int min = splitMain.Panel1MinSize;
                        if (max < min + 20)
                        {
                            min = 60;
                            max = Math.Max(min + 20, splitMain.Width - 60);
                        }
                        if (split >= min && split <= max)
                        {
                            splitMain.SplitterDistance = split;
                        }
                    }
                    catch (Exception)
                    {
                    }
                }

                // 列宽 / 显示类型 / 外层页签 / 上次标签
                restoredColumnWidths = ParseIntList(UiStateStore.Get("Main.GridColumns", ""), 4);
                ApplyRestoredColumnWidths();
                ApplyTypeFilterFromCsv(UiStateStore.Get("Main.TypeFilter", ""));
                int outer = UiStateStore.GetInt("Main.OuterTab", 0);
                if (outer < 0 || outer >= tabRight.TabPages.Count)
                {
                    outer = 0;
                }
                tabRight.SelectedIndex = outer;
                RestoreSavedTabs();
            }
            catch (Exception)
            {
            }
        }

        private void RestoreSavedTabs()
        {
            try
            {
                string tabs = UiStateStore.Get("Main.Tabs", "");
                string activeFile = UiStateStore.Get("Main.ActiveTabFile", "");
                string activeName = UiStateStore.Get("Main.ActiveTabName", "");
                if (string.IsNullOrEmpty(tabs) && !string.IsNullOrEmpty(activeName))
                {
                    tabs = activeFile + "|" + activeName;
                }
                if (string.IsNullOrEmpty(tabs))
                {
                    return;
                }
                string[] parts = tabs.Split(';');
                for (int i = 0; i < parts.Length && i < MaxEditorTabs; i++)
                {
                    string p = parts[i] == null ? "" : parts[i].Trim();
                    if (p.Length == 0)
                    {
                        continue;
                    }
                    int bar = p.IndexOf('|');
                    string file = bar >= 0 ? p.Substring(0, bar) : "rulesmo";
                    string name = bar >= 0 ? p.Substring(bar + 1) : p;
                    OpenSectionByFileAndName(NormalizeFileKey(file), name);
                }
                if (activeTab != null && !string.IsNullOrEmpty(activeFile) && !string.IsNullOrEmpty(activeName))
                {
                    string f = NormalizeFileKey(activeFile);
                    EditorTab last = FindOpenTab(f, activeName, 0);
                    if (last != null)
                    {
                        ActivateEditorTab(last);
                    }
                }
            }
            catch (Exception)
            {
            }
        }

        private void OpenSectionByFileAndName(string fileKey, string name)
        {
            if (string.IsNullOrEmpty(name))
            {
                return;
            }
            try
            {
                IniDocument doc = string.Equals(fileKey, "artmo", StringComparison.OrdinalIgnoreCase) ? artDoc : rulesDoc;
                if (doc == null)
                {
                    return;
                }
                IniSection sec = doc.FindSection(name);
                if (sec == null)
                {
                    return;
                }
                SectionInfo si = null;
                for (int i = 0; i < liveSections.Count; i++)
                {
                    SectionInfo s = liveSections[i];
                    if (s == null)
                    {
                        continue;
                    }
                    if (string.Equals(s.Name, sec.Name, StringComparison.OrdinalIgnoreCase) &&
                        string.Equals(NormalizeFileKey(s.File), fileKey, StringComparison.OrdinalIgnoreCase))
                    {
                        si = s;
                        break;
                    }
                }
                if (si == null)
                {
                    si = new SectionInfo();
                    si.File = fileKey;
                    si.Name = sec.Name;
                    si.CnName = "";
                    si.EnName = "";
                    si.Label = "";
                    si.Line = sec.HeaderIndex + 1;
                    si.Type = SectionTypeId(sec.Name);
                }
                LoadSection(si);
            }
            catch (Exception)
            {
            }
        }

        // ============================================================
        // 关联链接（v1.04）
        // ============================================================
        /// <summary>构建/重建引用索引（LoadAllData 后调用；编辑字段值后置脏，翻到关联页/切换段时惰性重建）。</summary>
        private void RebuildReferenceIndex()
        {
            references = null;
            referencesDirty = false;
            referencesBuilt = true;
            if (rulesDoc == null && artDoc == null)
            {
                return;
            }
            try
            {
                references = ReferenceIndex.Build(rulesDoc, artDoc);
            }
            catch (Exception)
            {
                references = null;
            }
        }

        private void EnsureReferenceIndex()
        {
            if (referencesDirty || !referencesBuilt)
            {
                RebuildReferenceIndex();
            }
        }

        private void MarkReferencesDirty()
        {
            referencesDirty = true;
        }

        /// <summary>刷新「关联链接」页：Outgoing = 本段字段指向的段，Incoming = 指向本段的段。</summary>
        private void RefreshLinksPanel()
        {
            if (lvOutgoing == null || lvIncoming == null)
            {
                return;
            }
            List<ListViewItem> outItems = new List<ListViewItem>();
            List<ListViewItem> inItems = new List<ListViewItem>();
            try
            {
                if (currentDoc == null || currentSection == null)
                {
                    ShowLinksEmpty("（未选择段）");
                    return;
                }
                EnsureReferenceIndex();
                if (references == null)
                {
                    ShowLinksEmpty("（关联索引不可用）");
                    return;
                }
                string file = CurrentFileKey();
                List<IniReference> outs = null;
                List<IniReference> ins = null;
                try
                {
                    outs = references.Outgoing(file, currentSection.Name);
                }
                catch (Exception)
                {
                    outs = null;
                }
                try
                {
                    ins = references.Incoming(file, currentSection.Name);
                }
                catch (Exception)
                {
                    ins = null;
                }
                if (outs != null)
                {
                    for (int i = 0; i < outs.Count; i++)
                    {
                        IniReference r = outs[i];
                        if (r == null || string.IsNullOrEmpty(r.Target))
                        {
                            continue;
                        }
                        ListViewItem item = new ListViewItem(Safe(r.Field));
                        item.SubItems.Add(TypeNameOf(r.Target));
                        item.SubItems.Add(Safe(r.Target));
                        item.Tag = r;
                        item.ToolTipText = CnNameOf(r.Target);
                        outItems.Add(item);
                    }
                }
                if (ins != null)
                {
                    for (int i = 0; i < ins.Count; i++)
                    {
                        IniReference r = ins[i];
                        if (r == null || string.IsNullOrEmpty(r.Source))
                        {
                            continue;
                        }
                        ListViewItem item = new ListViewItem(TypeNameOf(r.Source));
                        item.SubItems.Add(Safe(r.Source));
                        item.SubItems.Add(Safe(r.Field));
                        item.Tag = r;
                        item.ToolTipText = CnNameOf(r.Source);
                        inItems.Add(item);
                    }
                }
                if (outItems.Count == 0 && inItems.Count == 0)
                {
                    ShowLinksEmpty("无关联段（本段字段未指向已知段，也没有其它段的字段指向本段）");
                }
                else
                {
                    ShowLinksEmpty("");
                }
            }
            finally
            {
                // ListViewEx：排序/过滤由控件维护，主数据仍保留
                lvOutgoing.SetItems(outItems);
                lvIncoming.SetItems(inItems);
            }
        }

        private void ShowLinksEmpty(string text)
        {
            if (lblLinksEmpty == null)
            {
                return;
            }
            bool visible = !string.IsNullOrEmpty(text);
            lblLinksEmpty.Visible = visible;
            lblLinksEmpty.Text = visible ? text : "";
        }

        private void OnLinksDoubleClick(object sender, EventArgs e)
        {
            ListView lv = sender as ListView;
            if (lv == null || lv.SelectedItems.Count == 0)
            {
                return;
            }
            IniReference r = lv.SelectedItems[0].Tag as IniReference;
            if (r == null)
            {
                return;
            }
            string file;
            string name;
            if (lv == lvOutgoing)
            {
                file = r.TargetFile;
                name = r.Target;
            }
            else
            {
                file = r.SourceFile;
                name = r.Source;
            }
            if (string.IsNullOrEmpty(name))
            {
                return;
            }
            ReselectSection(NormalizeFileKey(file), name, SectionTypeId(name));
        }

        private void OnRightTabChanged(object sender, EventArgs e)
        {
            if (tabRight.SelectedTab == pageLinks)
            {
                SetupLinksSplitter();
                try
                {
                    // 新页首次显示时容器尺寸才确定，延迟再设一次分割条位置
                    this.BeginInvoke((MethodInvoker)delegate { SetupLinksSplitter(); });
                }
                catch (Exception)
                {
                }
                if (currentSection != null)
                {
                    RefreshLinksPanel();
                }
            }
        }

        /// <summary>当前段的文件标识（rulesmo / artmo）。</summary>
        private string CurrentFileKey()
        {
            if (currentInfo != null)
            {
                return NormalizeFileKey(currentInfo.File);
            }
            return currentDoc == artDoc && artDoc != null ? "artmo" : "rulesmo";
        }

        private static string NormalizeFileKey(string file)
        {
            if (!string.IsNullOrEmpty(file) &&
                file.IndexOf("artmo", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                return "artmo";
            }
            return "rulesmo";
        }

        /// <summary>段的类型 id（building / vehicle / weapon / ...）；查不到返回 ""。</summary>
        private string SectionTypeId(string sectionName)
        {
            if (kb == null || string.IsNullOrEmpty(sectionName))
            {
                return "";
            }
            try
            {
                string type = kb.SectionType(sectionName);
                return type == null ? "" : type;
            }
            catch (Exception)
            {
                return "";
            }
        }

        private string TypeNameOf(string sectionName)
        {
            string type = SectionTypeId(sectionName);
            if (type.Length == 0)
            {
                return "—";
            }
            return KnowledgeBase.TypeToCn(type);
        }

        private string CnNameOf(string sectionName)
        {
            if (kb == null || string.IsNullOrEmpty(sectionName))
            {
                return "";
            }
            try
            {
                SectionInfo si = kb.FindSectionInfo(sectionName);
                return si == null || si.CnName == null ? "" : si.CnName;
            }
            catch (Exception)
            {
                return "";
            }
        }

        // ============================================================
        // 搜索
        // ============================================================
        private void OnSearchTextChanged(object sender, EventArgs e)
        {
            tmrSearch.Stop();
            tmrSearch.Start();
        }

        private void OnSearchTimerTick(object sender, EventArgs e)
        {
            tmrSearch.Stop();
            PerformSearch();
        }

        private void OnSearchKeyDown(object sender, KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Enter)
            {
                tmrSearch.Stop();
                PerformSearch();
                e.Handled = true;
                e.SuppressKeyPress = true;
            }
        }

        private void OnSearchClick(object sender, EventArgs e)
        {
            tmrSearch.Stop();
            PerformSearch();
        }

        private void PerformSearch()
        {
            string query = txtSearch.Text == null ? "" : txtSearch.Text.Trim();
            int totalMatches = 0;
            List<SectionInfo> results = SearchLiveSections(query, MaxSearchResults + 1, out totalMatches);

            // v1.07：星标行置顶（组内保持原顺序）
            List<SectionInfo> ordered = new List<SectionInfo>();
            List<SectionInfo> starred = new List<SectionInfo>();
            List<SectionInfo> normal = new List<SectionInfo>();
            for (int i = 0; i < results.Count; i++)
            {
                SectionInfo si = results[i];
                if (si == null)
                {
                    continue;
                }
                if (IsStarredSection(si))
                {
                    starred.Add(si);
                }
                else
                {
                    normal.Add(si);
                }
            }
            ordered.AddRange(starred);
            ordered.AddRange(normal);

            int show = ordered.Count > MaxSearchResults ? MaxSearchResults : ordered.Count;
            List<ListViewItem> items = new List<ListViewItem>();
            for (int i = 0; i < show; i++)
            {
                items.Add(BuildResultItem(ordered[i], IsCreatedSection(ordered[i])));
            }
            // ListViewEx：主数据交给控件，排序/过滤只影响显示
            lvResults.SetItems(items);

            if (selectedTypes != null && selectedTypes.Count == 0)
            {
                lblResultCount.Text = "搜索结果（未选择任何显示类型）";
                SetMessage("未选择任何显示类型：请在「显示类型」下拉中至少勾选一项。");
            }
            else if (totalMatches > MaxSearchResults)
            {
                lblResultCount.Text = string.Format("搜索结果（{0} 条，仅显示前 {1} 条；共 {2} 段实时索引）",
                    totalMatches, MaxSearchResults, liveSections.Count);
                SetMessage(string.Format("搜索结果超过 {0} 条，仅显示前 {0} 条，请细化搜索条件。", MaxSearchResults));
            }
            else
            {
                lblResultCount.Text = string.Format("搜索结果（{0} 条；实时索引 {1} 段）", totalMatches, liveSections.Count);
                SetMessage("");
            }
            UpdateStatus();
        }

        // ============================================================
        // 实时段索引（v1.06：按当前 ini 实际内容重建，替代内嵌知识库快照）
        // ============================================================
        /// <summary>按当前 rulesmo/artmo 重建实时段索引；搜索与浏览全部改用该索引。</summary>
        private void RebuildLiveSections()
        {
            List<SectionInfo> list = null;
            try
            {
                list = LiveSectionIndex.Build(rulesDoc, artDoc, kb);
            }
            catch (Exception)
            {
                list = null;
            }
            liveSections = list == null ? new List<SectionInfo>() : list;
        }

        /// <summary>在实时索引上搜索（替代 kb.Sections）：类型过滤 + 名称评分排序。</summary>
        private List<SectionInfo> SearchLiveSections(string query, int maxResults, out int totalMatches)
        {
            totalMatches = 0;
            List<SectionInfo> result = new List<SectionInfo>();
            if (liveSections == null || liveSections.Count == 0)
            {
                return result;
            }
            if (selectedTypes == null || selectedTypes.Count == 0)
            {
                return result;
            }
            string q = query == null ? "" : query.Trim().ToLowerInvariant();
            bool allTypes = selectedTypes.Count >= TypeCodes.Length;
            if (maxResults <= 0)
            {
                maxResults = 100;
            }

            List<KeyValuePair<int, SectionInfo>> hits = new List<KeyValuePair<int, SectionInfo>>();
            for (int i = 0; i < liveSections.Count; i++)
            {
                SectionInfo si = liveSections[i];
                if (si == null || string.IsNullOrEmpty(si.Name))
                {
                    continue;
                }
                if (!allTypes && !MatchSelectedType(si.Type))
                {
                    continue;
                }
                if (q.Length == 0)
                {
                    hits.Add(new KeyValuePair<int, SectionInfo>(0, si));
                    continue;
                }
                int score = ScoreLiveSection(si, q);
                if (score > 0)
                {
                    hits.Add(new KeyValuePair<int, SectionInfo>(score, si));
                }
            }
            totalMatches = hits.Count;

            hits.Sort(delegate(KeyValuePair<int, SectionInfo> a, KeyValuePair<int, SectionInfo> b)
            {
                if (a.Key != b.Key)
                {
                    return b.Key.CompareTo(a.Key);
                }
                int la = a.Value.Name == null ? 0 : a.Value.Name.Length;
                int lb = b.Value.Name == null ? 0 : b.Value.Name.Length;
                if (la != lb)
                {
                    return la.CompareTo(lb);
                }
                return string.Compare(a.Value.Name, b.Value.Name, StringComparison.OrdinalIgnoreCase);
            });

            int take = hits.Count < maxResults ? hits.Count : maxResults;
            for (int i = 0; i < take; i++)
            {
                result.Add(hits[i].Value);
            }
            return result;
        }

        /// <summary>段类型是否在「显示类型」勾选的集合内。</summary>
        private bool MatchSelectedType(string sectionType)
        {
            if (selectedTypes == null || selectedTypes.Count >= TypeCodes.Length)
            {
                return true;
            }
            if (string.IsNullOrEmpty(sectionType))
            {
                return false;
            }
            for (int i = 0; i < selectedTypes.Count; i++)
            {
                if (string.Equals(sectionType, selectedTypes[i], StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return false;
        }

        private static int ScoreLiveSection(SectionInfo si, string q)
        {
            int best = 0;
            best = Math.Max(best, MatchScore(si.Name, q));
            best = Math.Max(best, MatchScore(si.CnName, q));
            best = Math.Max(best, MatchScore(si.EnName, q));
            if (!string.IsNullOrEmpty(si.Label))
            {
                best = Math.Max(best, MatchScore(si.Label, q));
                if (si.Label.StartsWith("NAME:", StringComparison.OrdinalIgnoreCase))
                {
                    best = Math.Max(best, MatchScore(si.Label.Substring(5), q));
                }
            }
            return best;
        }

        /// <summary>精确 1000 / 前缀 700 / 包含 400；越短略微加分。</summary>
        private static int MatchScore(string field, string q)
        {
            if (string.IsNullOrEmpty(field) || string.IsNullOrEmpty(q))
            {
                return 0;
            }
            string f = field.ToLowerInvariant();
            int baseScore;
            if (f == q)
            {
                baseScore = 1000;
            }
            else if (f.StartsWith(q, StringComparison.Ordinal))
            {
                baseScore = 700;
            }
            else if (f.IndexOf(q, StringComparison.Ordinal) >= 0)
            {
                baseScore = 400;
            }
            else
            {
                return 0;
            }
            return baseScore + Math.Max(0, 60 - f.Length);
        }

        private void OnRebuildLiveIndexClick(object sender, EventArgs e)
        {
            this.UseWaitCursor = true;
            try
            {
                RebuildLiveSections();
            }
            finally
            {
                this.UseWaitCursor = false;
            }
            PerformSearch();
            SetMessage(string.Format("已按当前 ini 重建段索引：{0} 段。", liveSections.Count));
            UpdateStatus();
        }

        // ============================================================
        // 数据行右键菜单（v1.06）
        // ============================================================
        private static void AddCopyMenuItem(ToolStripItemCollection items, string text, string value)
        {
            ToolStripMenuItem item = new ToolStripMenuItem(text);
            string v = value == null ? "" : value;
            item.Click += delegate { ListViewEx.CopyText(v); };
            items.Add(item);
        }

        private void OnSearchResultRowMenu(ListViewItem lvItem, ToolStripItemCollection items)
        {
            SectionInfo si = lvItem == null ? null : lvItem.Tag as SectionInfo;
            if (si == null)
            {
                return;
            }
            // v1.07：星标 / 取消星标
            string fileKey = NormalizeFileKey(si.File);
            bool starred = IsStarredSection(si);
            ToolStripMenuItem star = new ToolStripMenuItem(starred ? "☆ 取消星标" : "★ 星标此单位");
            star.Click += delegate
            {
                try
                {
                    StarStore.Toggle(fileKey, si.Name);
                }
                catch (Exception)
                {
                }
                PerformSearch();
            };
            items.Add(star);
            items.Add(new ToolStripSeparator());

            ToolStripMenuItem open = new ToolStripMenuItem("打开该段");
            open.Click += delegate { LoadSection(si); };
            items.Add(open);
            items.Add(new ToolStripSeparator());
            AddCopyMenuItem(items, "复制注册名", Safe(si.Name));
            AddCopyMenuItem(items, "复制中文名", Safe(si.CnName));
            AddCopyMenuItem(items, "复制英文名", Safe(si.EnName));
            AddCopyMenuItem(items, "复制整行", ListViewEx.RowText(lvItem));
            items.Add(new ToolStripSeparator());
            string typeText = lvItem.SubItems.Count > 0 ? Safe(lvItem.SubItems[0].Text) : Safe(si.TypeCn);
            ToolStripMenuItem filter = new ToolStripMenuItem("按此类型筛选");
            filter.Click += delegate
            {
                List<string> values = new List<string>();
                values.Add(typeText);
                lvResults.SetColumnFilter(0, values);
            };
            items.Add(filter);
        }

        private void OnChangeRowMenu(ListViewItem lvItem, ToolStripItemCollection items)
        {
            ChangeRecord c = lvItem == null ? null : lvItem.Tag as ChangeRecord;
            if (c == null)
            {
                return;
            }
            AddCopyMenuItem(items, "复制段名", Safe(c.Section));
            AddCopyMenuItem(items, "复制字段名", Safe(c.Key));
            AddCopyMenuItem(items, "复制整行", ListViewEx.RowText(lvItem));
            items.Add(new ToolStripSeparator());
            ToolStripMenuItem open = new ToolStripMenuItem("打开该段");
            open.Click += delegate { OpenChangeRecordSection(c); };
            items.Add(open);
        }

        private void OpenChangeRecordSection(ChangeRecord c)
        {
            if (c == null || string.IsNullOrEmpty(c.Section))
            {
                return;
            }
            string file = NormalizeFileKey(c.FileName);
            IniDocument doc = string.Equals(file, "artmo", StringComparison.OrdinalIgnoreCase) ? artDoc : rulesDoc;
            if (doc == null || doc.FindSection(c.Section) == null)
            {
                MessageBox.Show(this, "当前 ini 中未找到段 [" + c.Section + "]（可能已被删除或回滚）。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            ReselectSection(file, c.Section, SectionTypeId(c.Section));
        }

        private void OnOutgoingRowMenu(ListViewItem lvItem, ToolStripItemCollection items)
        {
            IniReference r = lvItem == null ? null : lvItem.Tag as IniReference;
            if (r == null)
            {
                return;
            }
            ToolStripMenuItem jump = new ToolStripMenuItem("跳转到目标");
            jump.Click += delegate { JumpToReference(r.TargetFile, r.Target); };
            items.Add(jump);
            AddCopyMenuItem(items, "复制目标名", Safe(r.Target));
            AddCopyMenuItem(items, "复制来源段", Safe(r.Source));
            AddCopyMenuItem(items, "复制整行", ListViewEx.RowText(lvItem));
        }

        private void OnIncomingRowMenu(ListViewItem lvItem, ToolStripItemCollection items)
        {
            IniReference r = lvItem == null ? null : lvItem.Tag as IniReference;
            if (r == null)
            {
                return;
            }
            ToolStripMenuItem jump = new ToolStripMenuItem("跳转到目标");
            jump.Click += delegate { JumpToReference(r.SourceFile, r.Source); };
            items.Add(jump);
            AddCopyMenuItem(items, "复制目标名", Safe(r.Target));
            AddCopyMenuItem(items, "复制来源段", Safe(r.Source));
            AddCopyMenuItem(items, "复制整行", ListViewEx.RowText(lvItem));
        }

        private void JumpToReference(string file, string name)
        {
            if (string.IsNullOrEmpty(name))
            {
                return;
            }
            ReselectSection(NormalizeFileKey(file), name, SectionTypeId(name));
        }

        // ============================================================
        // 必填字段检查（v1.06）
        // ============================================================
        /// <summary>按 kb.Fields 的 Required/IsApplicable 检查当前段缺失的必填字段。</summary>
        private void RefreshRequiredWarnings()
        {
            requiredWarnings.Clear();
            try
            {
                if (kb != null && kb.Fields != null && currentDoc != null && currentSection != null)
                {
                    string type = CurrentSectionType();
                    if (!string.IsNullOrEmpty(type))
                    {
                        string pref = KnowledgeBase.PreferredScope(type);
                        // 全局 / 其他 / 未映射类型没有可用字段作用域，跳过必填检查避免误报
                        if (!string.IsNullOrEmpty(pref))
                        {
                        for (int i = 0; i < kb.Fields.Count; i++)
                        {
                            FieldInfo fi = kb.Fields[i];
                            if (fi == null || string.IsNullOrEmpty(fi.Key) || string.IsNullOrEmpty(fi.Required))
                            {
                                continue;
                            }
                            if (!string.IsNullOrEmpty(pref) &&
                                !string.Equals(fi.Scope, pref, StringComparison.OrdinalIgnoreCase))
                            {
                                continue;
                            }
                            bool applicable = true;
                            try
                            {
                                applicable = fi.IsApplicable(type);
                            }
                            catch (Exception)
                            {
                                applicable = true;
                            }
                            if (!applicable)
                            {
                                continue;
                            }
                            string req = fi.Required.Trim().ToLowerInvariant();
                            if (req == "always")
                            {
                                if (IsSectionFieldMissing(fi.Key))
                                {
                                    requiredWarnings.Add(fi);
                                }
                            }
                            else if (req == "aircraft")
                            {
                                if (string.Equals(type, "aircraft", StringComparison.OrdinalIgnoreCase) &&
                                    IsSectionFieldMissingOrNone(fi.Key))
                                {
                                    requiredWarnings.Add(fi);
                                }
                            }
                            else if (req == "ammo!=none")
                            {
                                string ammo = GetCurrentSectionValue("Ammo");
                                if (!string.IsNullOrEmpty(ammo) &&
                                    !string.Equals(ammo.Trim(), "none", StringComparison.OrdinalIgnoreCase) &&
                                    IsSectionFieldMissing(fi.Key))
                                {
                                    requiredWarnings.Add(fi);
                                }
                            }
                        }
                        }
                    }
                }
            }
            catch (Exception)
            {
                requiredWarnings.Clear();
            }
            UpdateRequiredWarningUi();
        }

        private string GetCurrentSectionValue(string key)
        {
            if (currentDoc == null || currentSection == null || string.IsNullOrEmpty(key))
            {
                return "";
            }
            try
            {
                string v = currentDoc.GetValue(currentSection.Name, key);
                return v == null ? "" : v;
            }
            catch (Exception)
            {
                return "";
            }
        }

        private bool IsSectionFieldMissing(string key)
        {
            return GetCurrentSectionValue(key).Trim().Length == 0;
        }

        private bool IsSectionFieldMissingOrNone(string key)
        {
            string v = GetCurrentSectionValue(key).Trim();
            if (v.Length == 0)
            {
                return true;
            }
            return string.Equals(v, "none", StringComparison.OrdinalIgnoreCase);
        }

        private void UpdateRequiredWarningUi()
        {
            if (lblRequiredWarning == null)
            {
                return;
            }
            if (currentSection == null || requiredWarnings.Count == 0)
            {
                lblRequiredWarning.Visible = false;
                lblRequiredWarning.Text = "";
                return;
            }
            lblRequiredWarning.Text = string.Format("⚠ 缺少必填字段：{0} 项（点击查看详情）", requiredWarnings.Count);
            lblRequiredWarning.Visible = true;
        }

        private string BuildRequiredWarningsText()
        {
            StringBuilder sb = new StringBuilder();
            sb.AppendLine("缺少的必填字段（" + requiredWarnings.Count + " 项）：");
            sb.AppendLine();
            for (int i = 0; i < requiredWarnings.Count; i++)
            {
                FieldInfo fi = requiredWarnings[i];
                if (fi == null)
                {
                    continue;
                }
                sb.Append("· ").Append(fi.Key);
                if (!string.IsNullOrEmpty(fi.RequiredNote))
                {
                    sb.Append("：").Append(fi.RequiredNote);
                }
                else if (!string.IsNullOrEmpty(fi.Desc))
                {
                    sb.Append("：").Append(fi.Desc);
                }
                sb.AppendLine();
            }
            return sb.ToString();
        }

        private void OnRequiredWarningClick(object sender, EventArgs e)
        {
            if (requiredWarnings.Count == 0)
            {
                return;
            }
            MessageBox.Show(this, BuildRequiredWarningsText(), "缺少必填字段",
                MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }

        private static ListViewItem BuildResultItem(SectionInfo si, bool isCreated)
        {
            bool starred = IsStarredSection(si);
            string typeText = Safe(si.TypeCn);
            if (isCreated)
            {
                typeText = typeText + "·自建";
            }
            if (starred)
            {
                typeText = "★ " + typeText;
            }
            ListViewItem item = new ListViewItem(typeText);
            item.SubItems.Add(Safe(si.CnName));
            item.SubItems.Add(Safe(si.Name));
            item.SubItems.Add(Safe(si.EnName));
            item.SubItems.Add(si.Line.ToString());
            item.Tag = si;
            if (isCreated)
            {
                item.ForeColor = Color.FromArgb(0, 96, 160);
            }
            item.ToolTipText = starred ? "已星标" : "";
            return item;
        }

        // ============================================================
        // 我创建的段（标记注释扫描结果缓存）
        // ============================================================
        private void RefreshCreatedCache()
        {
            try
            {
                createdCache = CreatedForm.ScanCreated(kb, rulesDoc, artDoc);
            }
            catch (Exception)
            {
                createdCache = new List<SectionInfo>();
            }
            if (createdCache == null)
            {
                createdCache = new List<SectionInfo>();
            }
            // v1.06：实时索引里已经包含自建段，这里只维护「哪些段是自建」标记（搜索结果显示 ·自建 用）
            createdKeySet = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < createdCache.Count; i++)
            {
                SectionInfo si = createdCache[i];
                if (si == null || string.IsNullOrEmpty(si.Name))
                {
                    continue;
                }
                createdKeySet[CreatedKey(NormalizeFileKey(si.File), si.Name)] = true;
            }
        }

        private static string CreatedKey(string file, string name)
        {
            return (file == null ? "" : file) + "|" + (name == null ? "" : name.Trim().ToLowerInvariant());
        }

        private bool IsCreatedSection(SectionInfo si)
        {
            if (si == null || createdKeySet == null || createdKeySet.Count == 0)
            {
                return false;
            }
            return createdKeySet.ContainsKey(CreatedKey(NormalizeFileKey(si.File), si.Name));
        }

        private void OnResultDoubleClick(object sender, EventArgs e)
        {
            if (lvResults.SelectedItems.Count == 0)
            {
                return;
            }
            SectionInfo si = lvResults.SelectedItems[0].Tag as SectionInfo;
            if (si != null)
            {
                LoadSection(si);
            }
        }

        private void OnResultKeyDown(object sender, KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Enter)
            {
                if (lvResults.SelectedItems.Count > 0)
                {
                    SectionInfo si = lvResults.SelectedItems[0].Tag as SectionInfo;
                    if (si != null)
                    {
                        LoadSection(si);
                    }
                }
                e.Handled = true;
                e.SuppressKeyPress = true;
            }
        }

        // ============================================================
        // 载入段
        // ============================================================
        private void LoadSection(SectionInfo info)
        {
            if (info == null)
            {
                return;
            }
            string fileKey = NormalizeFileKey(info.File);
            IniDocument doc = string.Equals(fileKey, "artmo", StringComparison.OrdinalIgnoreCase) ? artDoc : rulesDoc;
            if (doc == null)
            {
                SetMessage("该段所属文件尚未加载：" + Safe(info.File));
                return;
            }
            IniSection sec = FindSectionByInfo(doc, info);
            if (sec == null)
            {
                SetMessage("未找到段 [" + Safe(info.Name) + "]，请重新加载后再试。");
                return;
            }

            // 已经打开过该段：直接激活对应标签，不重复新建
            EditorTab existing = FindOpenTab(fileKey, sec.Name, sec.HeaderIndex + 1);
            if (existing != null)
            {
                ActivateEditorTab(existing);
                SetMessage(string.Format("已切换到标签 [{0}]。", sec.Name));
                return;
            }
            if (editorTabs.Count >= MaxEditorTabs)
            {
                MessageBox.Show(this,
                    string.Format("同时最多打开 {0} 个字段编辑标签，请先关闭一些标签。", MaxEditorTabs),
                    "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            loadingSection = true;
            try
            {
                suppressFileTab = true;
                tabFiles.SelectedIndex = string.Equals(fileKey, "artmo", StringComparison.OrdinalIgnoreCase) ? 1 : 0;
                suppressFileTab = false;

                EditorTab tab = CreateEditorTab(info, doc, sec, fileKey);
                ActivateEditorTab(tab);
                SetMessage(string.Format("已载入段 [{0}]（{1} 个字段）", sec.Name, tab.Rows.Count));

                List<IniSection> sameName = doc.FindSections(sec.Name);
                if (sameName != null && sameName.Count > 1)
                {
                    SetMessage(string.Format("注意：{0} 中存在 {1} 个同名段 [{2}]，当前按第 {3} 个（行 {4}）显示。",
                        doc.FileName, sameName.Count, sec.Name, IndexOfSection(sameName, sec) + 1, sec.HeaderIndex + 1));
                }
                if (requiredWarnings.Count > 0)
                {
                    SetMessage(string.Format("已载入段 [{0}]；⚠ 缺少必填字段：{1} 项（点击段标题下方警告栏查看详情）",
                        sec.Name, requiredWarnings.Count));
                }
            }
            finally
            {
                loadingSection = false;
            }
        }

        private static IniSection FindSectionByInfo(IniDocument doc, SectionInfo info)
        {
            int line1 = info.Line;
            if (line1 > 0 && doc.Sections != null)
            {
                for (int i = 0; i < doc.Sections.Count; i++)
                {
                    IniSection s = doc.Sections[i];
                    if (s != null && s.HeaderIndex + 1 == line1 && string.Equals(s.Name, info.Name, StringComparison.OrdinalIgnoreCase))
                    {
                        return s;
                    }
                }
            }
            return doc.FindSection(info.Name);
        }

        private static int IndexOfSection(List<IniSection> list, IniSection sec)
        {
            for (int i = 0; i < list.Count; i++)
            {
                if (list[i] == sec)
                {
                    return i;
                }
            }
            return 0;
        }

        private List<RowData> BuildRows(string sectionName, string sectionType)
        {
            List<RowData> rows = new List<RowData>();
            if (currentDoc == null)
            {
                return rows;
            }
            List<KeyValuePair<string, string>> kvs = currentDoc.GetKeyValues(sectionName);
            if (kvs == null)
            {
                return rows;
            }
            for (int i = 0; i < kvs.Count; i++)
            {
                RowData rd = new RowData();
                rd.Key = kvs[i].Key == null ? "" : kvs[i].Key;
                rd.Value = kvs[i].Value == null ? "" : kvs[i].Value;
                ApplyFieldMeta(rd, sectionType);
                rows.Add(rd);
            }
            return rows;
        }

        /// <summary>补充字段元数据：说明（第三列 + tooltip）与缺省值（第四列 + 来源）。</summary>
        private void ApplyFieldMeta(RowData rd, string sectionType)
        {
            if (rd == null || string.IsNullOrEmpty(rd.Key))
            {
                return;
            }
            if (kb != null)
            {
                try
                {
                    FieldInfo fi = kb.BestField(sectionType, rd.Key);
                    if (fi != null)
                    {
                        rd.Desc = fi.Desc == null ? "" : fi.Desc.Trim();
                        rd.Note = BuildNote(fi);
                    }
                }
                catch (Exception)
                {
                }
            }
            string source;
            rd.Default = ResolveDefault(rd, out source);
            rd.DefaultSource = source;
        }

        /// <summary>
        /// 解析缺省值：① 词典明确缺省值；② 克隆段的原型单位同名字段值；③ 都没有则为空。
        /// source 为取值来源说明（缺省值列 tooltip）。
        /// </summary>
        private string ResolveDefault(RowData rd, out string source)
        {
            source = "";
            if (rd == null || string.IsNullOrEmpty(rd.Key))
            {
                return "";
            }
            string sectionType = CurrentSectionType();
            if (kb != null)
            {
                try
                {
                    FieldInfo fi = kb.BestField(sectionType, rd.Key);
                    if (fi != null && !string.IsNullOrEmpty(fi.DefaultValue))
                    {
                        source = "词典缺省值";
                        return fi.DefaultValue.Trim();
                    }
                }
                catch (Exception)
                {
                }
            }
            string baseName = CloneSourceOf(currentSection == null ? null : currentSection.Name);
            if (!string.IsNullOrEmpty(baseName) && currentDoc != null)
            {
                string v = null;
                try
                {
                    v = currentDoc.GetValue(baseName, rd.Key);
                }
                catch (Exception)
                {
                    v = null;
                }
                if (!string.IsNullOrEmpty(v))
                {
                    source = "取自原型单位 " + baseName + "（克隆自）";
                    return v;
                }
            }
            return "";
        }

        /// <summary>给「可新增字段」菜单用：按 FieldInfo 解析初始值（规则同 ResolveDefault）。</summary>
        private string ResolveDefaultFor(FieldInfo fi)
        {
            if (fi == null || string.IsNullOrEmpty(fi.Key))
            {
                return "";
            }
            if (!string.IsNullOrEmpty(fi.DefaultValue))
            {
                return fi.DefaultValue.Trim();
            }
            string baseName = CloneSourceOf(currentSection == null ? null : currentSection.Name);
            if (!string.IsNullOrEmpty(baseName) && currentDoc != null)
            {
                string v = null;
                try
                {
                    v = currentDoc.GetValue(baseName, fi.Key);
                }
                catch (Exception)
                {
                    v = null;
                }
                if (!string.IsNullOrEmpty(v))
                {
                    return v;
                }
            }
            return "";
        }

        /// <summary>当前段类型（building / vehicle / ...）；未载入段时返回空串。</summary>
        private string CurrentSectionType()
        {
            if (currentInfo == null || currentInfo.Type == null)
            {
                return "";
            }
            return currentInfo.Type;
        }

        /// <summary>克隆来源（段名 → 克隆自）。先查缓存，未命中时向文档查询并回填。</summary>
        private string CloneSourceOf(string sectionName)
        {
            if (string.IsNullOrEmpty(sectionName))
            {
                return "";
            }
            string src;
            if (cloneSourceCache.TryGetValue(sectionName, out src))
            {
                return src == null ? "" : src;
            }
            src = "";
            if (currentDoc != null)
            {
                try
                {
                    src = currentDoc.GetCloneSource(sectionName);
                }
                catch (Exception)
                {
                    src = "";
                }
            }
            if (src == null)
            {
                src = "";
            }
            cloneSourceCache[sectionName] = src;
            return src;
        }

        /// <summary>重建「段名 → 克隆自」缓存（LoadAllData / 保存成功 / 克隆完成后调用）。</summary>
        private void RefreshCloneSourceCache()
        {
            Dictionary<string, string> map =
                new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            AppendCloneSources(map, rulesDoc);
            AppendCloneSources(map, artDoc);
            cloneSourceCache = map;
        }

        private static void AppendCloneSources(Dictionary<string, string> map, IniDocument doc)
        {
            if (map == null || doc == null)
            {
                return;
            }
            List<CreatedSectionInfo> list = null;
            try
            {
                list = doc.FindCreatedSections();
            }
            catch (Exception)
            {
                list = null;
            }
            if (list == null)
            {
                return;
            }
            for (int i = 0; i < list.Count; i++)
            {
                CreatedSectionInfo c = list[i];
                if (c == null || string.IsNullOrEmpty(c.Section) || string.IsNullOrEmpty(c.Source))
                {
                    continue;
                }
                string key = c.Section.Trim().ToLowerInvariant();
                if (key.Length == 0 || map.ContainsKey(key))
                {
                    continue;
                }
                map[key] = c.Source.Trim();
            }
        }

        /// <summary>说明列 tooltip：字段说明 + 换行 + 「——章节」。</summary>
        private static string BuildNote(FieldInfo fi)
        {
            if (fi == null)
            {
                return "";
            }
            StringBuilder sb = new StringBuilder();
            if (!string.IsNullOrEmpty(fi.Desc))
            {
                sb.Append(fi.Desc);
            }
            if (!string.IsNullOrEmpty(fi.Chapter))
            {
                if (sb.Length > 0)
                {
                    sb.Append('\n');
                }
                sb.Append("——").Append(fi.Chapter);
            }
            return sb.ToString();
        }

        private void RebuildGrid()
        {
            dgvFields.Rows.Clear();
            if (currentSection == null)
            {
                return;
            }
            string filter = txtFieldFilter.Text == null ? "" : txtFieldFilter.Text.Trim();
            for (int i = 0; i < allRows.Count; i++)
            {
                RowData rd = allRows[i];
                if (filter.Length > 0 && !MatchFieldFilter(rd, filter))
                {
                    continue;
                }
                string defaultText = string.IsNullOrEmpty(rd.Default) ? "（未注明）" : rd.Default;
                int rowIndex = dgvFields.Rows.Add(rd.Key, rd.Value, rd.Desc, defaultText);
                DataGridViewRow gridRow = dgvFields.Rows[rowIndex];
                gridRow.Tag = rd;
                DataGridViewCell cellDesc = gridRow.Cells[ColDesc];
                DataGridViewCell cellDefault = gridRow.Cells[ColDefault];
                if (!string.IsNullOrEmpty(rd.Note))
                {
                    cellDesc.ToolTipText = rd.Note;
                    gridRow.Cells[ColKey].ToolTipText = rd.Note;
                }
                if (string.IsNullOrEmpty(rd.Default))
                {
                    cellDefault.Style.ForeColor = Color.Gray;
                }
                else if (!string.IsNullOrEmpty(rd.DefaultSource))
                {
                    cellDefault.ToolTipText = rd.DefaultSource;
                }
            }
            ApplyGridSortIfAny();
        }

        /// <summary>按当前表头 ▲/▼ 指示重新应用排序（重建行后保持排序）。</summary>
        private void ApplyGridSortIfAny()
        {
            if (dgvFields == null)
            {
                return;
            }
            for (int i = 0; i < dgvFields.Columns.Count; i++)
            {
                DataGridViewColumn col = dgvFields.Columns[i];
                if (col == null)
                {
                    continue;
                }
                SortOrder order = col.HeaderCell.SortGlyphDirection;
                if (order == SortOrder.None)
                {
                    continue;
                }
                try
                {
                    dgvFields.Sort(col, order == SortOrder.Ascending
                        ? ListSortDirection.Ascending : ListSortDirection.Descending);
                }
                catch (Exception)
                {
                }
                return;
            }
        }

        /// <summary>字段筛选：匹配字段名 / 说明 / 说明 tooltip。</summary>
        private static bool MatchFieldFilter(RowData rd, string filter)
        {
            if (rd == null || filter == null || filter.Length == 0)
            {
                return true;
            }
            if (rd.Key != null && rd.Key.IndexOf(filter, StringComparison.OrdinalIgnoreCase) >= 0)
            {
                return true;
            }
            if (rd.Desc != null && rd.Desc.IndexOf(filter, StringComparison.OrdinalIgnoreCase) >= 0)
            {
                return true;
            }
            if (rd.Note != null && rd.Note.IndexOf(filter, StringComparison.OrdinalIgnoreCase) >= 0)
            {
                return true;
            }
            return false;
        }

        // ============================================================
        // 字段编辑
        // ============================================================
        private void OnFieldFilterChanged(object sender, EventArgs e)
        {
            if (suppressFieldFilter)
            {
                return;
            }
            if (activeTab != null)
            {
                activeTab.FilterText = txtFieldFilter.Text == null ? "" : txtFieldFilter.Text;
            }
            RebuildGrid();
        }

        private void OnFieldCellValidating(object sender, DataGridViewCellValidatingEventArgs e)
        {
            if (e.RowIndex < 0 || e.ColumnIndex != ColValue)
            {
                return;
            }
            string val = e.FormattedValue == null ? "" : e.FormattedValue.ToString();
            if (val.IndexOf('\r') >= 0 || val.IndexOf('\n') >= 0)
            {
                e.Cancel = true;
                SetMessage("字段值不能包含换行符，已拒绝该修改。");
                MessageBox.Show(this, "字段值不能包含换行符（ini 单行字段不允许换行）。", "输入无效",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void OnGridDataError(object sender, DataGridViewDataErrorEventArgs e)
        {
            e.ThrowException = false;
        }

        private void OnFieldCellEndEdit(object sender, DataGridViewCellEventArgs e)
        {
            if (loadingSection || e.RowIndex < 0 || e.ColumnIndex != ColValue)
            {
                return;
            }
            if (currentDoc == null || currentSection == null)
            {
                return;
            }
            DataGridViewRow row = dgvFields.Rows[e.RowIndex];
            if (row == null)
            {
                return;
            }
            RowData rd = row.Tag as RowData;
            if (rd == null)
            {
                return;
            }
            object cellObj = row.Cells[ColValue].Value;
            string newValue = cellObj == null ? "" : cellObj.ToString();
            if (newValue.IndexOf('\r') >= 0 || newValue.IndexOf('\n') >= 0)
            {
                row.Cells[ColValue].Value = rd.Value;
                return;
            }
            if (newValue == rd.Value)
            {
                return;
            }
            try
            {
                currentDoc.SetValue(currentSection.Name, rd.Key, newValue);
                rd.Value = newValue;
                txtRaw.Text = currentDoc.GetSectionText(currentSection.Name);
                MarkReferencesDirty();
                if (tabRight.SelectedTab == pageLinks)
                {
                    RefreshLinksPanel();
                }
                RefreshChanges();
                RefreshRequiredWarnings();
                UpdateStatus();
                if (requiredWarnings.Count > 0)
                {
                    SetMessage(string.Format("已修改 {0} = {1}（未保存）；⚠ 缺少必填字段：{2} 项",
                        rd.Key, newValue, requiredWarnings.Count));
                }
                else
                {
                    SetMessage(string.Format("已修改 {0} = {1}（未保存）", rd.Key, newValue));
                }
            }
            catch (Exception ex)
            {
                row.Cells[ColValue].Value = rd.Value;
                MessageBox.Show(this, "修改失败：" + ex.Message, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        // ------------------------------------------------------------
        // 新增字段：下拉菜单（可新增 / 已有 / 不可用 / 高级手动）
        // ------------------------------------------------------------
        private void OnAddFieldClick(object sender, EventArgs e)
        {
            if (currentDoc == null || currentSection == null)
            {
                MessageBox.Show(this, "请先在左侧双击载入一个段。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            if (kb == null)
            {
                MessageBox.Show(this, "知识库未加载，无法列出候选字段；仍可用菜单里的「高级：手动写入字段…」。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            if (addFieldMenu != null)
            {
                addFieldMenu.Dispose();
                addFieldMenu = null;
            }
            addFieldMenu = BuildAddFieldMenu();
            addFieldMenu.Show(btnAddField, new Point(0, btnAddField.Height));
        }

        /// <summary>构建「新增字段」下拉菜单：类型信息 + 可新增 / 已有 / 不可用 / 高级手动。</summary>
        private ContextMenuStrip BuildAddFieldMenu()
        {
            ContextMenuStrip menu = new ContextMenuStrip();
            menu.ShowImageMargin = false;
            menu.Font = this.Font;

            string sectionType = CurrentSectionType();
            bool jumpjetYes = IsJumpjetYes();
            ToolStripMenuItem miType = new ToolStripMenuItem(
                "当前段类型：" + KnowledgeBase.TypeToCn(sectionType) + "（JumpJet=" + (jumpjetYes ? "yes" : "no") + "）");
            miType.Enabled = false;
            menu.Items.Add(miType);
            menu.Items.Add(new ToolStripSeparator());

            List<FieldInfo> candidates = new List<FieldInfo>();
            if (kb != null)
            {
                try
                {
                    List<FieldInfo> got = kb.CandidateFields(sectionType);
                    if (got != null)
                    {
                        candidates = got;
                    }
                }
                catch (Exception)
                {
                    candidates = new List<FieldInfo>();
                }
            }

            // 已有字段（保持段内顺序去重，再按字母序排列便于查找）
            List<string> existingKeys = new List<string>();
            Dictionary<string, bool> existing = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
            List<KeyValuePair<string, string>> kvs = currentDoc.GetKeyValues(currentSection.Name);
            if (kvs != null)
            {
                for (int i = 0; i < kvs.Count; i++)
                {
                    string k = kvs[i].Key == null ? "" : kvs[i].Key.Trim();
                    if (k.Length == 0 || existing.ContainsKey(k))
                    {
                        continue;
                    }
                    existing[k] = true;
                    existingKeys.Add(k);
                }
            }
            existingKeys.Sort(StringComparer.OrdinalIgnoreCase);

            // 候选分类：可新增 / 不可用（已有字段单列）
            List<FieldInfo> addable = new List<FieldInfo>();
            List<FieldInfo> unavailable = new List<FieldInfo>();
            Dictionary<string, bool> seenKey = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < candidates.Count; i++)
            {
                FieldInfo fi = candidates[i];
                if (fi == null || string.IsNullOrEmpty(fi.Key) || seenKey.ContainsKey(fi.Key))
                {
                    continue;
                }
                seenKey[fi.Key] = true;
                string unavailableReason = BuildFieldUnavailableReason(fi, sectionType, jumpjetYes);
                if (unavailableReason.Length > 0)
                {
                    unavailable.Add(fi);
                    continue;
                }
                if (existing.ContainsKey(fi.Key))
                {
                    continue;
                }
                addable.Add(fi);
            }

            ToolStripMenuItem miAdd = new ToolStripMenuItem(string.Format("可新增字段（{0}）", addable.Count));
            if (addable.Count == 0)
            {
                miAdd.DropDownItems.Add(BuildDisabledMenuItem("（无）"));
            }
            else
            {
                for (int i = 0; i < addable.Count; i++)
                {
                    FieldInfo fi = addable[i];
                    string init = ResolveDefaultFor(fi);
                    string text = string.IsNullOrEmpty(init) ? fi.Key : fi.Key + " = " + init;
                    ToolStripMenuItem item = new ToolStripMenuItem(text);
                    item.Tag = fi;
                    item.Click += new EventHandler(OnAddFieldFromMenuClick);
                    miAdd.DropDownItems.Add(item);
                }
                if (addable.Count > 80)
                {
                    miAdd.DropDownItems.Add(new ToolStripSeparator());
                    ToolStripMenuItem pick = new ToolStripMenuItem(
                        string.Format("选择窗中搜索…（共 {0} 项）", addable.Count));
                    pick.Click += new EventHandler(OnPickAddFieldClick);
                    miAdd.DropDownItems.Add(pick);
                }
            }
            menu.Items.Add(miAdd);

            ToolStripMenuItem miExisting = new ToolStripMenuItem(string.Format("已有字段（{0}）", existingKeys.Count));
            if (existingKeys.Count == 0)
            {
                miExisting.DropDownItems.Add(BuildDisabledMenuItem("（无）"));
            }
            else
            {
                for (int i = 0; i < existingKeys.Count; i++)
                {
                    ToolStripMenuItem item = new ToolStripMenuItem(existingKeys[i]);
                    item.Tag = existingKeys[i];
                    item.Click += new EventHandler(OnJumpToFieldClick);
                    miExisting.DropDownItems.Add(item);
                }
            }
            menu.Items.Add(miExisting);

            ToolStripMenuItem miUnavailable = new ToolStripMenuItem(
                string.Format("不可用字段（{0}）", unavailable.Count));
            if (unavailable.Count == 0)
            {
                miUnavailable.DropDownItems.Add(BuildDisabledMenuItem("（无）"));
            }
            else
            {
                for (int i = 0; i < unavailable.Count; i++)
                {
                    FieldInfo fi = unavailable[i];
                    ToolStripMenuItem item = new ToolStripMenuItem(
                        fi.Key + "（" + BuildFieldUnavailableReason(fi, sectionType, jumpjetYes) + "）");
                    item.Enabled = false;
                    miUnavailable.DropDownItems.Add(item);
                }
            }
            menu.Items.Add(miUnavailable);

            menu.Items.Add(new ToolStripSeparator());
            ToolStripMenuItem manual = new ToolStripMenuItem("高级：手动写入字段…");
            manual.Click += new EventHandler(OnManualAddFieldClick);
            menu.Items.Add(manual);
            return menu;
        }

        private static ToolStripMenuItem BuildDisabledMenuItem(string text)
        {
            ToolStripMenuItem item = new ToolStripMenuItem(text);
            item.Enabled = false;
            return item;
        }

        /// <summary>
        /// 字段对当前段不可用的原因（返回 "" 表示可用）：
        /// ① IsApplicable 为 false → exclude 命中「X无效」/ only 不含「仅X」；
        /// ② 字段需要 JumpJet，而当前段不是 JumpJet=yes 且段类型不是 aircraft → 「仅飞行单位（JumpJet=yes）」。
        /// </summary>
        private static string BuildFieldUnavailableReason(FieldInfo fi, string sectionType, bool jumpjetYes)
        {
            if (fi == null)
            {
                return "不适用";
            }
            string type = sectionType == null ? "" : sectionType.Trim().ToLowerInvariant();
            bool applicable = true;
            try
            {
                applicable = fi.IsApplicable(sectionType);
            }
            catch (Exception)
            {
                applicable = true;
            }
            if (!applicable)
            {
                if (!string.IsNullOrEmpty(fi.ExcludeTypes))
                {
                    string[] parts = fi.ExcludeTypes.Split(',');
                    for (int i = 0; i < parts.Length; i++)
                    {
                        string p = parts[i] == null ? "" : parts[i].Trim().ToLowerInvariant();
                        if (p.Length > 0 && p == type)
                        {
                            return KnowledgeBase.TypeToCn(type) + "无效";
                        }
                    }
                }
                if (!string.IsNullOrEmpty(fi.OnlyTypes))
                {
                    string[] parts = fi.OnlyTypes.Split(',');
                    StringBuilder sb = new StringBuilder("仅");
                    bool first = true;
                    for (int i = 0; i < parts.Length; i++)
                    {
                        string p = parts[i] == null ? "" : parts[i].Trim();
                        if (p.Length == 0)
                        {
                            continue;
                        }
                        if (!first)
                        {
                            sb.Append("、");
                        }
                        sb.Append(KnowledgeBase.TypeToCn(p));
                        first = false;
                    }
                    if (!first)
                    {
                        return sb.ToString();
                    }
                }
                return "不适用于当前段类型";
            }
            if (fi.RequiresJumpjet && !jumpjetYes &&
                !string.Equals(type, "aircraft", StringComparison.OrdinalIgnoreCase))
            {
                return "仅飞行单位（JumpJet=yes）";
            }
            return "";
        }

        /// <summary>当前段的 JumpJet 值是否为 yes（不区分大小写）。</summary>
        private bool IsJumpjetYes()
        {
            if (currentDoc == null || currentSection == null)
            {
                return false;
            }
            string v = null;
            try
            {
                v = currentDoc.GetValue(currentSection.Name, "JumpJet");
            }
            catch (Exception)
            {
                v = null;
            }
            if (v == null)
            {
                return false;
            }
            return string.Equals(v.Trim(), "yes", StringComparison.OrdinalIgnoreCase);
        }

        private void OnAddFieldFromMenuClick(object sender, EventArgs e)
        {
            ToolStripMenuItem item = sender as ToolStripMenuItem;
            if (item == null)
            {
                return;
            }
            FieldInfo fi = item.Tag as FieldInfo;
            if (fi == null)
            {
                return;
            }
            AddFieldFromMenu(fi);
        }

        private void OnPickAddFieldClick(object sender, EventArgs e)
        {
            List<FieldInfo> addable = CollectAddableFields();
            if (addable.Count == 0)
            {
                MessageBox.Show(this, "没有可新增的字段。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            List<KeyValuePair<FieldInfo, string>> items = new List<KeyValuePair<FieldInfo, string>>();
            for (int i = 0; i < addable.Count; i++)
            {
                items.Add(new KeyValuePair<FieldInfo, string>(addable[i], ResolveDefaultFor(addable[i])));
            }
            FieldInfo picked;
            if (AddFieldPickerForm.Ask(this, items, CurrentSectionType(), out picked) && picked != null)
            {
                AddFieldFromMenu(picked);
            }
        }

        /// <summary>收集「可新增字段」：候选 − 已有 − 不可用（与菜单口径一致）。</summary>
        private List<FieldInfo> CollectAddableFields()
        {
            List<FieldInfo> result = new List<FieldInfo>();
            if (kb == null || currentDoc == null || currentSection == null)
            {
                return result;
            }
            string sectionType = CurrentSectionType();
            bool jumpjetYes = IsJumpjetYes();
            List<FieldInfo> candidates = null;
            try
            {
                candidates = kb.CandidateFields(sectionType);
            }
            catch (Exception)
            {
                candidates = null;
            }
            if (candidates == null)
            {
                return result;
            }
            Dictionary<string, bool> existing = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
            List<KeyValuePair<string, string>> kvs = currentDoc.GetKeyValues(currentSection.Name);
            if (kvs != null)
            {
                for (int i = 0; i < kvs.Count; i++)
                {
                    string k = kvs[i].Key == null ? "" : kvs[i].Key.Trim();
                    if (k.Length > 0)
                    {
                        existing[k] = true;
                    }
                }
            }
            Dictionary<string, bool> seen = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < candidates.Count; i++)
            {
                FieldInfo fi = candidates[i];
                if (fi == null || string.IsNullOrEmpty(fi.Key) || seen.ContainsKey(fi.Key))
                {
                    continue;
                }
                seen[fi.Key] = true;
                if (BuildFieldUnavailableReason(fi, sectionType, jumpjetYes).Length > 0 ||
                    existing.ContainsKey(fi.Key))
                {
                    continue;
                }
                result.Add(fi);
            }
            return result;
        }

        private void AddFieldFromMenu(FieldInfo fi)
        {
            if (currentDoc == null || currentSection == null || fi == null || string.IsNullOrEmpty(fi.Key))
            {
                return;
            }
            string value = ResolveDefaultFor(fi);
            try
            {
                currentDoc.AddOrSetKey(currentSection.Name, fi.Key, value == null ? "" : value);
                RefreshSectionRows();
                string msg = string.IsNullOrEmpty(value)
                    ? string.Format("已新增字段：{0}（未保存，缺省值为空）", fi.Key)
                    : string.Format("已新增字段：{0} = {1}（未保存）", fi.Key, value);
                JumpToField(fi.Key, msg);
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "新增字段失败：" + ex.Message, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void OnJumpToFieldClick(object sender, EventArgs e)
        {
            ToolStripMenuItem item = sender as ToolStripMenuItem;
            if (item == null)
            {
                return;
            }
            string key = item.Tag as string;
            if (string.IsNullOrEmpty(key))
            {
                return;
            }
            JumpToField(key, null);
        }

        /// <summary>清空字段筛选（如有）、重建表格并定位选中指定字段行。</summary>
        private void JumpToField(string key, string message)
        {
            if (currentSection == null)
            {
                return;
            }
            if (txtFieldFilter.Text != null && txtFieldFilter.Text.Trim().Length > 0)
            {
                txtFieldFilter.Text = "";
            }
            RebuildGrid();
            int rowIndex = -1;
            for (int i = 0; i < dgvFields.Rows.Count; i++)
            {
                RowData rd = dgvFields.Rows[i].Tag as RowData;
                if (rd != null && string.Equals(rd.Key, key, StringComparison.OrdinalIgnoreCase))
                {
                    rowIndex = i;
                    break;
                }
            }
            if (rowIndex < 0)
            {
                SetMessage("未找到字段：" + Safe(key));
                return;
            }
            dgvFields.ClearSelection();
            DataGridViewRow row = dgvFields.Rows[rowIndex];
            dgvFields.CurrentCell = row.Cells[ColValue];
            row.Selected = true;
            try
            {
                dgvFields.FirstDisplayedScrollingRowIndex = rowIndex;
            }
            catch (Exception)
            {
            }
            if (!string.IsNullOrEmpty(message))
            {
                SetMessage(message);
            }
            else
            {
                SetMessage("已定位字段：" + Safe(key));
            }
        }

        /// <summary>按当前段重建 allRows / 表格 / 原文 / 变更列表。</summary>
        private void RefreshSectionRows()
        {
            if (currentDoc == null || currentSection == null)
            {
                return;
            }
            allRows.Clear();
            allRows.AddRange(BuildRows(currentSection.Name, CurrentSectionType()));
            RebuildGrid();
            txtRaw.Text = currentDoc.GetSectionText(currentSection.Name);
            MarkReferencesDirty();
            if (tabRight.SelectedTab == pageLinks)
            {
                RefreshLinksPanel();
            }
            RefreshChanges();
            RefreshRequiredWarnings();
            UpdateStatus();
            if (requiredWarnings.Count > 0)
            {
                SetMessage(string.Format("⚠ 缺少必填字段：{0} 项（点击段标题下方警告栏查看详情）", requiredWarnings.Count));
            }
        }

        /// <summary>高级：手动写入字段（保留原 NewFieldForm 流程）。</summary>
        private void OnManualAddFieldClick(object sender, EventArgs e)
        {
            if (currentDoc == null || currentSection == null)
            {
                MessageBox.Show(this, "请先在左侧双击载入一个段。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            string key;
            string value;
            if (!NewFieldForm.Ask(this, "新增字段", out key, out value))
            {
                return;
            }
            key = key == null ? "" : key.Trim();
            if (key.Length == 0)
            {
                MessageBox.Show(this, "字段名不能为空。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            if (key.IndexOf('=') >= 0 || key.IndexOf('\r') >= 0 || key.IndexOf('\n') >= 0)
            {
                MessageBox.Show(this, "字段名不能包含 '=' 或换行符。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            if (value != null && (value.IndexOf('\r') >= 0 || value.IndexOf('\n') >= 0))
            {
                MessageBox.Show(this, "字段值不能包含换行符。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            try
            {
                currentDoc.AddOrSetKey(currentSection.Name, key, value == null ? "" : value);
                RefreshSectionRows();
                SetMessage("已新增字段：" + key + "（未保存）");
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "新增字段失败：" + ex.Message, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        // ------------------------------------------------------------
        // 字段说明补丁：编辑入口 / 维护窗 / 刷新
        // ------------------------------------------------------------
        /// <summary>
        /// 字段说明补丁变更后刷新视图：当前段的说明/缺省值/不可用判定（字段词典与新增字段菜单在下次打开时重建）。
        /// </summary>
        private void RefreshKnowledgeViews()
        {
            try
            {
                if (currentDoc != null && currentSection != null)
                {
                    RefreshSectionRows();
                }
                else
                {
                    RebuildGrid();
                    UpdateStatus();
                }
            }
            catch (Exception ex)
            {
                SetMessage("刷新字段说明失败：" + ex.Message);
            }
        }

        /// <summary>段类型对应的字段作用域；未映射时退回按字段名在知识库中查找。</summary>
        private string ScopeForField(string key)
        {
            string scope = KnowledgeBase.PreferredScope(CurrentSectionType());
            if (scope.Length > 0)
            {
                return scope;
            }
            if (kb == null || kb.Fields == null || string.IsNullOrEmpty(key))
            {
                return "";
            }
            for (int i = 0; i < kb.Fields.Count; i++)
            {
                FieldInfo fi = kb.Fields[i];
                if (fi != null && string.Equals(fi.Key, key, StringComparison.OrdinalIgnoreCase))
                {
                    return fi.Scope == null ? "" : fi.Scope;
                }
            }
            return "";
        }

        /// <summary>「编辑本字段说明…」：编辑字段表中当前选中行的字段说明。</summary>
        private void OnEditFieldDocClick(object sender, EventArgs e)
        {
            if (currentDoc == null || currentSection == null)
            {
                MessageBox.Show(this, "请先在左侧双击载入一个段。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            if (kb == null)
            {
                MessageBox.Show(this, "知识库未加载，无法编辑字段说明。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            if (dgvFields.SelectedRows.Count == 0)
            {
                MessageBox.Show(this, "请先在字段表中选择一行（字段）。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            RowData rd = dgvFields.SelectedRows[0].Tag as RowData;
            if (rd == null || string.IsNullOrEmpty(rd.Key))
            {
                return;
            }
            string scope = ScopeForField(rd.Key);
            if (scope.Length == 0)
            {
                MessageBox.Show(this, "未能确定字段 [" + rd.Key + "] 的作用域，无法写入补丁。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            if (FieldDocForm.Edit(this, kb, scope, rd.Key))
            {
                RefreshKnowledgeViews();
                SetMessage("字段说明已更新（补丁已生效）：" + rd.Key);
            }
        }

        /// <summary>「工具 → 字段说明维护…」。</summary>
        private void OnFieldDocManagerClick(object sender, EventArgs e)
        {
            if (kb == null)
            {
                MessageBox.Show(this, "知识库未加载，无法维护字段说明。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            using (FieldDocManagerForm f = new FieldDocManagerForm(kb))
            {
                f.ShowDialog(this);
                if (f.Changed)
                {
                    RefreshKnowledgeViews();
                    SetMessage("字段说明补丁已更新。");
                }
            }
        }

        private void OnDeleteFieldClick(object sender, EventArgs e)
        {
            if (currentDoc == null || currentSection == null)
            {
                MessageBox.Show(this, "请先在左侧双击载入一个段。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            if (dgvFields.SelectedRows.Count == 0)
            {
                MessageBox.Show(this, "请先在表格中选择要删除的字段行。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            RowData rd = dgvFields.SelectedRows[0].Tag as RowData;
            if (rd == null)
            {
                return;
            }
            if (MessageBox.Show(this, string.Format("确定删除字段 \"{0}\" 吗？该操作会记录到变更列表，保存后才会写入磁盘。", rd.Key),
                "确认删除", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
            {
                return;
            }
            try
            {
                currentDoc.RemoveKey(currentSection.Name, rd.Key);
                RefreshSectionRows();
                SetMessage("已删除字段：" + rd.Key + "（未保存）");
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "删除字段失败：" + ex.Message, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void OnUndoSectionClick(object sender, EventArgs e)
        {
            ReloadAndReselect(true);
        }

        // ============================================================
        // 变更预览 / 保存
        // ============================================================
        private int PendingCount()
        {
            int n = 0;
            if (rulesDoc != null && rulesDoc.PendingChanges != null)
            {
                n += rulesDoc.PendingChanges.Count;
            }
            if (artDoc != null && artDoc.PendingChanges != null)
            {
                n += artDoc.PendingChanges.Count;
            }
            return n;
        }

        private void RefreshChanges()
        {
            if (lvChanges == null)
            {
                return;
            }
            List<ListViewItem> items = new List<ListViewItem>();
            CollectChangeItems(rulesDoc, items);
            CollectChangeItems(artDoc, items);
            lvChanges.SetItems(items);
            UpdateStatus();
        }

        private void CollectChangeItems(IniDocument doc, List<ListViewItem> items)
        {
            if (doc == null || doc.PendingChanges == null || items == null)
            {
                return;
            }
            for (int i = 0; i < doc.PendingChanges.Count; i++)
            {
                ChangeRecord c = doc.PendingChanges[i];
                if (c == null)
                {
                    continue;
                }
                ListViewItem item = new ListViewItem(Safe(c.FileName));
                item.SubItems.Add(Safe(c.Section));
                item.SubItems.Add(Safe(c.Key));
                item.SubItems.Add(Safe(c.OldValue));
                item.SubItems.Add(Safe(c.NewValue));
                item.SubItems.Add(c.Line.ToString());
                item.Tag = c;
                items.Add(item);
            }
        }

        private string BuildChangeSummary(int maxLines)
        {
            StringBuilder sb = new StringBuilder();
            int total = 0;
            int shown = 0;
            AppendDocSummary(sb, rulesDoc, maxLines, ref total, ref shown);
            AppendDocSummary(sb, artDoc, maxLines, ref total, ref shown);
            if (total > shown)
            {
                sb.AppendLine(string.Format("…… 共 {0} 条变更，以上仅列出前 {1} 条。", total, shown));
            }
            return sb.ToString();
        }

        private void AppendDocSummary(StringBuilder sb, IniDocument doc, int maxLines, ref int total, ref int shown)
        {
            if (doc == null || doc.PendingChanges == null)
            {
                return;
            }
            for (int i = 0; i < doc.PendingChanges.Count; i++)
            {
                ChangeRecord c = doc.PendingChanges[i];
                if (c == null)
                {
                    continue;
                }
                total++;
                if (shown >= maxLines)
                {
                    continue;
                }
                sb.AppendLine(string.Format("{0}. [{1}] {2}：{3} → {4}（第 {5} 行）",
                    total, Safe(c.Section), Safe(c.Key), ShowValue(c.OldValue), ShowValue(c.NewValue), c.Line));
                shown++;
            }
        }

        private static string ShowValue(string v)
        {
            if (string.IsNullOrEmpty(v))
            {
                return "（空）";
            }
            if (v.Length > 60)
            {
                return v.Substring(0, 60) + "…";
            }
            return v;
        }

        private void OnSaveAllClick(object sender, EventArgs e)
        {
            SaveAllChanges();
        }

        private void SaveAllChanges()
        {
            int total = PendingCount();
            if (total == 0)
            {
                MessageBox.Show(this, "没有修改。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            // v1.06：保存前必填字段缺失提醒（允许继续保存）
            RefreshRequiredWarnings();
            if (requiredWarnings.Count > 0)
            {
                if (MessageBox.Show(this,
                    "以下必填字段缺失，是否仍然保存？\n\n" + BuildRequiredWarningsText(),
                    "必填字段缺失", MessageBoxButtons.YesNo, MessageBoxIcon.Warning,
                    MessageBoxDefaultButton.Button2) != DialogResult.Yes)
                {
                    return;
                }
            }
            string summary = BuildChangeSummary(20);
            string confirm = "以下修改将被写入磁盘：\n\n" + summary + "\n保存前会自动完整备份，并追加变更日志。\n\n确定保存吗？";
            if (MessageBox.Show(this, confirm, "确认保存", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
            {
                return;
            }

            string keepName = currentSection == null ? null : currentSection.Name;
            string keepFile = currentInfo == null ? null : currentInfo.File;
            string keepType = currentInfo == null ? null : currentInfo.Type;

            bool failed = false;
            this.UseWaitCursor = true;
            try
            {
                if (rulesDoc != null && rulesDoc.PendingChanges != null && rulesDoc.PendingChanges.Count > 0)
                {
                    rulesDoc.Save(AppEnv.BackupDir);
                }
                if (artDoc != null && artDoc.PendingChanges != null && artDoc.PendingChanges.Count > 0)
                {
                    artDoc.Save(AppEnv.BackupDir);
                }
            }
            catch (Exception ex)
            {
                failed = true;
                MessageBox.Show(this, "保存失败：" + ex.Message, "保存失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            finally
            {
                this.UseWaitCursor = false;
            }
            if (failed)
            {
                return;
            }

            MessageBox.Show(this,
                "已保存。\n\n备份目录：" + AppEnv.BackupDir + "\n变更日志：" + Path.Combine(AppEnv.BackupDir, "变更日志.tsv"),
                "保存成功", MessageBoxButtons.OK, MessageBoxIcon.Information);

            ReloadAllDocuments(false);
            RefreshCreatedCache();
            RefreshCloneSourceCache();
            if (!string.IsNullOrEmpty(keepName) && !string.IsNullOrEmpty(keepFile))
            {
                ReselectSection(keepFile, keepName, keepType);
            }
            RefreshChanges();
            UpdateStatus();
        }

        private void ReloadAndReselect(bool confirmDiscard)
        {
            string keepName = currentSection == null ? null : currentSection.Name;
            string keepFile = currentInfo == null ? null : currentInfo.File;
            string keepType = currentInfo == null ? null : currentInfo.Type;
            if (!ReloadAllDocuments(confirmDiscard))
            {
                return;
            }
            if (!string.IsNullOrEmpty(keepName) && !string.IsNullOrEmpty(keepFile))
            {
                ReselectSection(keepFile, keepName, keepType);
            }
        }

        private bool ReloadAllDocuments(bool confirmDiscard)
        {
            int pending = PendingCount();
            if (pending > 0 && confirmDiscard)
            {
                if (MessageBox.Show(this,
                    string.Format("当前有 {0} 条未保存修改，重新加载会全部丢弃。确定继续吗？", pending),
                    "确认重新加载", MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes)
                {
                    return false;
                }
            }
            // v1.07：重新加载后把已打开的标签按 文件|段名 恢复
            List<string> reopen = new List<string>();
            EditorTab keepActive = activeTab;
            for (int i = 0; i < editorTabs.Count; i++)
            {
                EditorTab t = editorTabs[i];
                if (t != null && t.Info != null)
                {
                    reopen.Add(t.FileKey + "|" + Safe(t.Info.Name));
                }
            }
            string activeKey = keepActive == null || keepActive.Info == null
                ? "" : keepActive.FileKey + "|" + Safe(keepActive.Info.Name);
            LoadAllData();
            for (int i = 0; i < reopen.Count && i < MaxEditorTabs; i++)
            {
                string p = reopen[i];
                int bar = p.IndexOf('|');
                if (bar <= 0)
                {
                    continue;
                }
                OpenSectionByFileAndName(NormalizeFileKey(p.Substring(0, bar)), p.Substring(bar + 1));
            }
            if (activeKey.Length > 0)
            {
                int bar = activeKey.IndexOf('|');
                if (bar > 0)
                {
                    EditorTab last = FindOpenTab(NormalizeFileKey(activeKey.Substring(0, bar)), activeKey.Substring(bar + 1), 0);
                    if (last != null)
                    {
                        ActivateEditorTab(last);
                    }
                }
            }
            return true;
        }

        private void ReselectSection(string file, string name, string type)
        {
            IniDocument doc = string.Equals(file, "artmo", StringComparison.OrdinalIgnoreCase) ? artDoc : rulesDoc;
            if (doc == null)
            {
                return;
            }
            IniSection sec = doc.FindSection(name);
            if (sec == null)
            {
                return;
            }
            SectionInfo si = new SectionInfo();
            si.File = file;
            si.Name = sec.Name;
            si.CnName = "";
            si.EnName = "";
            si.Label = "";
            si.Line = sec.HeaderIndex + 1;
            si.Type = type == null ? "" : type;
            LoadSection(si);
        }

        // ============================================================
        // 菜单 / 工具栏动作
        // ============================================================
        private void OnReloadClick(object sender, EventArgs e)
        {
            ReloadAndReselect(true);
        }

        private void OnExitClick(object sender, EventArgs e)
        {
            this.Close();
        }

        private void OnOpenIniDirClick(object sender, EventArgs e)
        {
            OpenFolder(AppEnv.GameRoot);
        }

        private void OnOpenBackupDirClick(object sender, EventArgs e)
        {
            OpenFolder(AppEnv.BackupDir);
        }

        /// <summary>工具 → 回滚为原版 ini…（v1.05）：强警告 + 自动备份 + 覆盖 + 重新加载。</summary>
        private void OnRestoreOriginalClick(object sender, EventArgs e)
        {
            int fileCount;
            string detail;
            if (!AppEnv.CanRestoreOriginal(out fileCount, out detail))
            {
                MessageBox.Show(this, detail == null ? "没有可用的原版备份。" : detail,
                    "无法回滚", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            string warning = "此操作会用 iniviewer\\原版ini文件备份\\ 中的原版 rulesmo.ini / artmo.ini 覆盖当前文件，"
                + "你在游戏 ini 上的所有修改将被替换。\n\n"
                + "当前文件会先自动完整备份到 工具备份\\…-回滚前_…。\n\n"
                + "请先关闭游戏。\n\n"
                + detail + "\n\n确定回滚吗？";
            if (MessageBox.Show(this, warning, "确认回滚为原版 ini",
                MessageBoxButtons.YesNo, MessageBoxIcon.Warning,
                MessageBoxDefaultButton.Button2) != DialogResult.Yes)
            {
                return;
            }

            string message = "";
            bool ok = false;
            this.UseWaitCursor = true;
            try
            {
                ok = AppEnv.RestoreOriginalInis(out message);
            }
            catch (Exception ex)
            {
                ok = false;
                message = "回滚失败：" + ex.Message;
            }
            finally
            {
                this.UseWaitCursor = false;
            }

            if (ok)
            {
                LoadAllData();
                PerformSearch();
                SetMessage("已回滚为原版 ini，请检查变更/备份记录。");
                MessageBox.Show(this,
                    message + "\n\n提示：知识库（段数/行号/新字段）可能需重跑 tools\\extract_kb.py 同步后再使用。",
                    "回滚完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            else
            {
                MessageBox.Show(this, message == null ? "回滚未完成。" : message,
                    "回滚未完成", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        /// <summary>切换段时清空 DataGridView 的排序指示（排序后行序由本次重建恢复）。</summary>
        private void ResetGridSort()
        {
            if (dgvFields == null)
            {
                return;
            }
            for (int i = 0; i < dgvFields.Columns.Count; i++)
            {
                try
                {
                    dgvFields.Columns[i].HeaderCell.SortGlyphDirection = SortOrder.None;
                }
                catch (Exception)
                {
                }
            }
        }

        private void OpenFolder(string path)
        {
            try
            {
                if (string.IsNullOrEmpty(path))
                {
                    MessageBox.Show(this, "目录路径为空。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                if (!Directory.Exists(path))
                {
                    Directory.CreateDirectory(path);
                }
                System.Diagnostics.Process.Start("explorer.exe", "\"" + path + "\"");
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "无法打开目录：" + ex.Message, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void OnStatisticsClick(object sender, EventArgs e)
        {
            StringBuilder sb = new StringBuilder();
            sb.AppendLine("知识库：");
            if (kb == null)
            {
                sb.AppendLine("  （未加载）");
            }
            else
            {
                sb.AppendLine(string.Format("  段：{0} 个", kb.SectionCount));
                sb.AppendLine(string.Format("  字段：{0} 个", kb.FieldCount));
            }
            sb.AppendLine();
            if (rulesDoc != null)
            {
                sb.AppendLine(string.Format("rulesmo.ini：{0} 行 / {1} 段", rulesDoc.Lines.Count, rulesDoc.Sections.Count));
            }
            else
            {
                sb.AppendLine("rulesmo.ini：未加载");
            }
            if (artDoc != null)
            {
                sb.AppendLine(string.Format("artmo.ini：{0} 行 / {1} 段", artDoc.Lines.Count, artDoc.Sections.Count));
            }
            else
            {
                sb.AppendLine("artmo.ini：未加载");
            }
            sb.AppendLine();
            sb.AppendLine(string.Format("未保存变更：{0} 条", PendingCount()));
            sb.AppendLine(string.Format("游戏根目录：{0}", AppEnv.GameRoot));
            sb.AppendLine(string.Format("备份目录：{0}", AppEnv.BackupDir));
            MessageBox.Show(this, sb.ToString(), "数据统计", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        private void OnUsageClick(object sender, EventArgs e)
        {
            MessageBox.Show(this, HelpText, "使用说明", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        private void OnAboutClick(object sender, EventArgs e)
        {
            MessageBox.Show(this, AboutText, "关于", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        private void OnDictClick(object sender, EventArgs e)
        {
            if (kb == null)
            {
                MessageBox.Show(this, "知识库未加载，无法打开字段词典。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            using (FieldDictForm f = new FieldDictForm(kb))
            {
                f.ShowDialog(this);
                if (f.Changed)
                {
                    RefreshKnowledgeViews();
                    SetMessage("字段说明已更新（补丁已生效）。");
                }
            }
        }

        private void OnCloneClick(object sender, EventArgs e)
        {
            if (rulesDoc == null)
            {
                MessageBox.Show(this, "rulesmo.ini 尚未加载，无法克隆新建单位。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            if (kb == null)
            {
                MessageBox.Show(this, "知识库未加载，无法克隆新建单位。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            using (CloneForm f = new CloneForm(rulesDoc, artDoc, kb))
            {
                if (f.ShowDialog(this) == DialogResult.OK && !string.IsNullOrEmpty(f.CreatedName))
                {
                    AfterClone(f.CreatedName, f.CreatedRegistryTable, f.CreatedType);
                }
            }
        }

        private void AfterClone(string newName, string registryTable, string type)
        {
            // 先刷新「克隆来源」缓存，载入新段时缺省值列才能立刻回退到原型单位
            RefreshCreatedCache();
            RefreshCloneSourceCache();
            MarkReferencesDirty();

            SectionInfo si = null;
            IniSection sec = rulesDoc == null ? null : rulesDoc.FindSection(newName);
            if (sec != null)
            {
                si = new SectionInfo();
                si.File = "rulesmo";
                si.Name = sec.Name;
                si.CnName = "";
                si.EnName = "";
                si.Label = "";
                si.Line = sec.HeaderIndex + 1;
                si.Type = type == null ? "" : type;
                LoadSection(si);
            }
            RefreshChanges();
            tabRight.SelectedTab = pageChanges;
            UpdateStatus();
            MessageBox.Show(this,
                string.Format("已在内存中生成 [{0}]（注册表：{1}）及注册行。\n\n请在「变更预览」页核对后点击「保存全部修改」写入磁盘。\n保存后可在「工具 → 我创建的段」中按中文名/英文名快速找到它。",
                    newName, Safe(registryTable)),
                "克隆完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        // ============================================================
        // 我创建的段 / 设置
        // ============================================================
        private void OnCreatedSectionsClick(object sender, EventArgs e)
        {
            try
            {
                using (CreatedForm f = new CreatedForm(kb, rulesDoc, artDoc))
                {
                    if (f.ShowDialog(this) == DialogResult.OK && !string.IsNullOrEmpty(f.SelectedSection))
                    {
                        ReselectSection(f.SelectedFile, f.SelectedSection, f.SelectedType);
                        if (currentSection != null &&
                            string.Equals(currentSection.Name, f.SelectedSection, StringComparison.OrdinalIgnoreCase))
                        {
                            SetMessage("已跳转到自建段 [" + f.SelectedSection + "]。");
                        }
                        else
                        {
                            SetMessage("未找到自建段 [" + f.SelectedSection + "]，请刷新或重新加载后再试。");
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "打开「我创建的段」失败：" + ex.Message, "错误",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            RefreshCreatedCache();
        }

        private void OnSettingsClick(object sender, EventArgs e)
        {
            try
            {
                if (!SettingsForm.EditSettings(this))
                {
                    return;
                }
                if (rulesDoc != null)
                {
                    rulesDoc.BackupKeep = AppEnv.BackupKeep;
                }
                if (artDoc != null)
                {
                    artDoc.BackupKeep = AppEnv.BackupKeep;
                }
                LoadAllData();
                PerformSearch();
                SetMessage(string.Format("设置已保存。游戏根目录：{0}；备份目录：{1}", AppEnv.GameRoot, AppEnv.BackupDir));
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "应用设置失败：" + ex.Message, "错误",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void OnFileTabChanged(object sender, EventArgs e)
        {
            if (suppressFileTab)
            {
                return;
            }
            // v1.07：多标签编辑时当前文档由活动标签决定，文件页签仅用于查看
            if (activeTab != null)
            {
                UpdateStatus();
                return;
            }
            currentDoc = tabFiles.SelectedIndex == 0 ? rulesDoc : artDoc;
            if (currentDoc == null)
            {
                SetMessage("该文件未加载。");
            }
            UpdateStatus();
        }

        private void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            if (addFieldMenu != null)
            {
                addFieldMenu.Dispose();
                addFieldMenu = null;
            }
            SaveUiState();
            int pending = PendingCount();
            if (pending > 0)
            {
                if (MessageBox.Show(this,
                    string.Format("还有 {0} 条未保存修改，确定退出吗？", pending),
                    "确认退出", MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes)
                {
                    e.Cancel = true;
                }
            }
        }

        // ============================================================
        // 状态栏
        // ============================================================
        private void UpdateStatus()
        {
            if (lblStSection == null)
            {
                return;
            }
            if (currentSection != null && currentDoc != null)
            {
                lblStSection.Text = string.Format("当前：{0} / [{1}]", currentDoc.FileName, currentSection.Name);
            }
            else
            {
                lblStSection.Text = "当前：未选择段";
            }

            IniDocument doc = currentDoc;
            if (doc == null)
            {
                doc = rulesDoc;
            }
            if (doc == null)
            {
                doc = artDoc;
            }
            if (doc != null)
            {
                lblStCounts.Text = string.Format("行数：{0} / 段数：{1}", doc.Lines.Count, doc.Sections.Count);
            }
            else
            {
                lblStCounts.Text = "行数：0 / 段数：0";
            }
            // v1.06：内嵌知识库索引与当前 ini 不同步时给出提示
            if (kb != null && liveSections != null && kb.SectionCount != liveSections.Count)
            {
                lblStCounts.Text = lblStCounts.Text + string.Format(
                    " ｜ 知识库索引与当前 ini 不同步（{0}/{1} 段），已按实时索引显示；建议重跑 tools\\extract_kb.py",
                    kb.SectionCount, liveSections.Count);
            }

            lblStChanges.Text = string.Format("未保存变更：{0}", PendingCount());
            if (editorTabs != null && editorTabs.Count > 0)
            {
                lblStSection.Text = lblStSection.Text + string.Format(" ｜ 标签：{0}", editorTabs.Count);
            }
            lblStBackup.Text = "备份：" + AppEnv.BackupDir;
        }

        private void SetMessage(string message)
        {
            if (lblStMessage != null)
            {
                lblStMessage.Text = message == null ? "" : message;
            }
        }

        private static string Safe(string s)
        {
            return s == null ? "" : s;
        }
    }

    /// <summary>字段词典窗口：搜索字段，双击复制字段名。</summary>
    internal sealed class FieldDictForm : Form
    {
        private readonly KnowledgeBase kb;
        private TextBox txtSearch;
        private ListViewEx lvFields;
        private Label lblHint;

        /// <summary>本次窗口内是否发生过补丁变更（编辑/恢复默认），由主窗口读取后刷新表格。</summary>
        public bool Changed;

        public FieldDictForm(KnowledgeBase kb)
        {
            this.kb = kb;
            InitializeComponent();
        }

        private void InitializeComponent()
        {
            this.SuspendLayout();
            this.Text = "字段词典";
            this.Font = new Font("微软雅黑", 9f);
            this.ClientSize = new Size(780, 520);
            this.StartPosition = FormStartPosition.CenterParent;
            this.MinimizeBox = false;
            this.MaximizeBox = false;
            this.ShowInTaskbar = false;

            Panel top = new Panel();
            top.Dock = DockStyle.Top;
            top.Height = 42;

            Label lbl = new Label();
            lbl.Text = "搜索字段（支持说明关键词）：";
            lbl.AutoSize = true;
            lbl.Location = new Point(10, 13);

            txtSearch = new TextBox();
            txtSearch.Location = new Point(132, 10);
            txtSearch.Width = 420;
            txtSearch.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            txtSearch.TextChanged += new EventHandler(OnDictSearchChanged);

            Button btnSearch = new Button();
            btnSearch.Text = "搜索";
            btnSearch.Location = new Point(562, 8);
            btnSearch.Size = new Size(76, 27);
            btnSearch.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnSearch.Click += new EventHandler(OnDictSearchChanged);

            top.Controls.Add(lbl);
            top.Controls.Add(txtSearch);
            top.Controls.Add(btnSearch);

            lvFields = new ListViewEx();
            lvFields.Dock = DockStyle.Fill;
            lvFields.View = View.Details;
            lvFields.FullRowSelect = true;
            lvFields.GridLines = true;
            lvFields.MultiSelect = false;
            lvFields.HideSelection = false;
            lvFields.Columns.Add("字段", 190, HorizontalAlignment.Left);
            lvFields.Columns.Add("缺省值", 150, HorizontalAlignment.Left);
            lvFields.Columns.Add("作用域", 110, HorizontalAlignment.Left);
            lvFields.AddFilterColumn(2, "作用域");
            lvFields.RowMenuProvider = new ListViewEx.RowMenuBuilder(OnDictRowMenu);
            lvFields.ShowItemToolTips = true;
            lvFields.DoubleClick += new EventHandler(OnDictDoubleClick);

            lblHint = new Label();
            lblHint.AutoSize = true;
            lblHint.Location = new Point(10, 14);
            lblHint.ForeColor = Color.DimGray;
            lblHint.Text = "提示：双击行可编辑该字段说明；「编辑字段说明…」按钮同效。";

            Panel bottom = new Panel();
            bottom.Dock = DockStyle.Bottom;
            bottom.Height = 46;

            Button btnEdit = new Button();
            btnEdit.Text = "编辑字段说明…";
            btnEdit.Size = new Size(130, 28);
            btnEdit.Location = new Point(466, 9);
            btnEdit.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnEdit.Click += new EventHandler(OnDictEditClick);

            Button btnCopy = new Button();
            btnCopy.Text = "复制字段名";
            btnCopy.Size = new Size(100, 28);
            btnCopy.Location = new Point(604, 9);
            btnCopy.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnCopy.Click += new EventHandler(OnDictCopyClick);

            Button btnClose = new Button();
            btnClose.Text = "关闭";
            btnClose.Size = new Size(60, 28);
            btnClose.Location = new Point(712, 9);
            btnClose.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnClose.DialogResult = DialogResult.Cancel;

            bottom.Controls.Add(lblHint);
            bottom.Controls.Add(btnEdit);
            bottom.Controls.Add(btnCopy);
            bottom.Controls.Add(btnClose);

            this.Controls.Add(lvFields);
            this.Controls.Add(bottom);
            this.Controls.Add(top);

            this.CancelButton = btnClose;

            this.Load += new EventHandler(OnDictLoad);
            this.ResumeLayout(false);
        }

        private void OnDictLoad(object sender, EventArgs e)
        {
            SearchFields("");
        }

        private void OnDictSearchChanged(object sender, EventArgs e)
        {
            SearchFields(txtSearch.Text == null ? "" : txtSearch.Text.Trim());
        }

        private void SearchFields(string text)
        {
            List<FieldInfo> list = null;
            try
            {
                list = kb.LookupFieldsLike(text, 500);
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "字段词典搜索失败：" + ex.Message, "错误",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }
            List<ListViewItem> items = new List<ListViewItem>();
            if (list != null)
            {
                for (int i = 0; i < list.Count; i++)
                {
                    FieldInfo fi = list[i];
                    if (fi == null)
                    {
                        continue;
                    }
                    bool hasDefault = !string.IsNullOrEmpty(fi.DefaultValue);
                    ListViewItem item = new ListViewItem(fi.Key == null ? "" : fi.Key);
                    item.UseItemStyleForSubItems = false;
                    ListViewItem.ListViewSubItem subDefault = item.SubItems.Add(
                        hasDefault ? fi.DefaultValue.Trim() : "（未注明）");
                    subDefault.ForeColor = hasDefault ? Color.Black : Color.Gray;
                    item.SubItems.Add(fi.ScopeCn == null ? "" : fi.ScopeCn);
                    item.ToolTipText = fi.Desc == null ? "" : fi.Desc;
                    item.Tag = fi;
                    items.Add(item);
                }
            }
            lvFields.SetItems(items);
            lblHint.Text = string.Format("共 {0} 条，当前显示 {1} 条。双击行可编辑字段说明；鼠标悬停行可查看说明原文。",
                items.Count, lvFields.VisibleCount);
        }

        private void OnDictDoubleClick(object sender, EventArgs e)
        {
            EditSelectedField();
        }

        private void OnDictEditClick(object sender, EventArgs e)
        {
            EditSelectedField();
        }

        private void EditSelectedField()
        {
            if (lvFields.SelectedItems.Count == 0)
            {
                MessageBox.Show(this, "请先在列表中选择一个字段。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            FieldInfo fi = lvFields.SelectedItems[0].Tag as FieldInfo;
            EditFieldRow(fi);
        }

        /// <summary>编辑指定字段的说明（右键菜单与双击共用）。</summary>
        private void EditFieldRow(FieldInfo fi)
        {
            if (fi == null || string.IsNullOrEmpty(fi.Key))
            {
                return;
            }
            if (FieldDocForm.Edit(this, kb, fi.Scope, fi.Key))
            {
                Changed = true;
                SearchFields(txtSearch.Text == null ? "" : txtSearch.Text.Trim());
                lblHint.Text = "已更新字段说明并写入补丁：" + fi.Key;
            }
        }

        /// <summary>字段词典数据行右键菜单（v1.06）。</summary>
        private void OnDictRowMenu(ListViewItem lvItem, ToolStripItemCollection items)
        {
            FieldInfo fi = lvItem == null ? null : lvItem.Tag as FieldInfo;
            if (fi == null)
            {
                return;
            }
            ToolStripMenuItem edit = new ToolStripMenuItem("编辑此字段说明…");
            edit.Click += delegate { EditFieldRow(fi); };
            items.Add(edit);
            items.Add(new ToolStripSeparator());
            AddDictCopyItem(items, "复制字段名", fi.Key == null ? "" : fi.Key);
            AddDictCopyItem(items, "复制说明", fi.Desc == null ? "" : fi.Desc);
            items.Add(new ToolStripSeparator());
            string scopeText = fi.ScopeCn == null ? "" : fi.ScopeCn;
            ToolStripMenuItem filter = new ToolStripMenuItem("按作用域筛选");
            filter.Click += delegate
            {
                List<string> values = new List<string>();
                values.Add(scopeText);
                lvFields.SetColumnFilter(2, values);
            };
            items.Add(filter);
        }

        private static void AddDictCopyItem(ToolStripItemCollection items, string text, string value)
        {
            ToolStripMenuItem item = new ToolStripMenuItem(text);
            string v = value == null ? "" : value;
            item.Click += delegate { ListViewEx.CopyText(v); };
            items.Add(item);
        }

        private void OnDictCopyClick(object sender, EventArgs e)
        {
            if (lvFields.SelectedItems.Count == 0)
            {
                MessageBox.Show(this, "请先在列表中选择一个字段。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            FieldInfo fi = lvFields.SelectedItems[0].Tag as FieldInfo;
            if (fi == null || string.IsNullOrEmpty(fi.Key))
            {
                return;
            }
            try
            {
                Clipboard.SetText(fi.Key);
                lblHint.Text = "已复制字段名：" + fi.Key;
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "复制到剪贴板失败：" + ex.Message, "错误",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }
    }

    /// <summary>新增字段输入框：字段名 + 初始值。</summary>
    internal sealed class NewFieldForm : Form
    {
        private TextBox txtKey;
        private TextBox txtValue;

        private NewFieldForm()
        {
            this.Font = new Font("微软雅黑", 9f);
            this.ClientSize = new Size(440, 168);
            this.FormBorderStyle = FormBorderStyle.FixedDialog;
            this.StartPosition = FormStartPosition.CenterParent;
            this.MinimizeBox = false;
            this.MaximizeBox = false;
            this.ShowInTaskbar = false;

            Label l1 = new Label();
            l1.Text = "字段名：";
            l1.AutoSize = true;
            l1.Location = new Point(16, 22);
            txtKey = new TextBox();
            txtKey.Location = new Point(96, 19);
            txtKey.Width = 320;

            Label l2 = new Label();
            l2.Text = "初始值：";
            l2.AutoSize = true;
            l2.Location = new Point(16, 60);
            txtValue = new TextBox();
            txtValue.Location = new Point(96, 57);
            txtValue.Width = 320;

            Button btnOk = new Button();
            btnOk.Text = "确定";
            btnOk.DialogResult = DialogResult.OK;
            btnOk.Location = new Point(242, 112);
            btnOk.Size = new Size(80, 28);

            Button btnCancel = new Button();
            btnCancel.Text = "取消";
            btnCancel.DialogResult = DialogResult.Cancel;
            btnCancel.Location = new Point(336, 112);
            btnCancel.Size = new Size(80, 28);

            this.Controls.Add(l1);
            this.Controls.Add(txtKey);
            this.Controls.Add(l2);
            this.Controls.Add(txtValue);
            this.Controls.Add(btnOk);
            this.Controls.Add(btnCancel);
            this.AcceptButton = btnOk;
            this.CancelButton = btnCancel;
        }

        public static bool Ask(IWin32Window owner, string title, out string key, out string value)
        {
            key = "";
            value = "";
            using (NewFieldForm f = new NewFieldForm())
            {
                f.Text = title;
                if (f.ShowDialog(owner) == DialogResult.OK)
                {
                    key = f.txtKey.Text == null ? "" : f.txtKey.Text.Trim();
                    value = f.txtValue.Text == null ? "" : f.txtValue.Text;
                    return true;
                }
                return false;
            }
        }
    }

    /// <summary>候选字段选择窗：可新增字段很多（&gt;80）时用筛选框搜索后选择。</summary>
    internal sealed class AddFieldPickerForm : Form
    {
        private readonly List<KeyValuePair<FieldInfo, string>> items;
        private TextBox txtFilter;
        private ListBox lstFields;
        private Label lblHint;

        private sealed class RowItem
        {
            public FieldInfo Field;
            public string Text;

            public override string ToString()
            {
                return Text == null ? "" : Text;
            }
        }

        private AddFieldPickerForm(List<KeyValuePair<FieldInfo, string>> items, string sectionType)
        {
            this.items = items == null ? new List<KeyValuePair<FieldInfo, string>>() : items;
            InitializeComponent(sectionType);
        }

        /// <summary>返回用户选中的字段；取消返回 false。</summary>
        public static bool Ask(IWin32Window owner, List<KeyValuePair<FieldInfo, string>> items,
            string sectionType, out FieldInfo picked)
        {
            picked = null;
            using (AddFieldPickerForm f = new AddFieldPickerForm(items, sectionType))
            {
                if (f.ShowDialog(owner) == DialogResult.OK)
                {
                    RowItem row = f.lstFields.SelectedItem as RowItem;
                    if (row != null && row.Field != null)
                    {
                        picked = row.Field;
                        return true;
                    }
                }
                return false;
            }
        }

        private void InitializeComponent(string sectionType)
        {
            this.SuspendLayout();
            this.Font = new Font("微软雅黑", 9f);
            this.Text = "选择要新增的字段（" + KnowledgeBase.TypeToCn(sectionType) + "）";
            this.ClientSize = new Size(560, 470);
            this.StartPosition = FormStartPosition.CenterParent;
            this.MinimizeBox = false;
            this.MaximizeBox = false;
            this.ShowInTaskbar = false;

            Panel top = new Panel();
            top.Dock = DockStyle.Top;
            top.Height = 42;

            Label lbl = new Label();
            lbl.Text = "筛选：";
            lbl.AutoSize = true;
            lbl.Location = new Point(10, 13);

            txtFilter = new TextBox();
            txtFilter.Location = new Point(62, 10);
            txtFilter.Width = 470;
            txtFilter.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            txtFilter.TextChanged += new EventHandler(OnFilterChanged);

            top.Controls.Add(lbl);
            top.Controls.Add(txtFilter);

            lstFields = new ListBox();
            lstFields.Dock = DockStyle.Fill;
            lstFields.IntegralHeight = false;
            lstFields.DoubleClick += new EventHandler(OnListDoubleClick);
            lstFields.KeyDown += new KeyEventHandler(OnListKeyDown);

            Panel bottom = new Panel();
            bottom.Dock = DockStyle.Bottom;
            bottom.Height = 46;

            lblHint = new Label();
            lblHint.AutoSize = true;
            lblHint.Location = new Point(10, 16);
            lblHint.ForeColor = Color.DimGray;

            Button btnOk = new Button();
            btnOk.Text = "确定";
            btnOk.DialogResult = DialogResult.OK;
            btnOk.Size = new Size(88, 28);
            btnOk.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnOk.Location = new Point(this.ClientSize.Width - 196, 10);

            Button btnCancel = new Button();
            btnCancel.Text = "取消";
            btnCancel.DialogResult = DialogResult.Cancel;
            btnCancel.Size = new Size(88, 28);
            btnCancel.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnCancel.Location = new Point(this.ClientSize.Width - 100, 10);

            bottom.Controls.Add(lblHint);
            bottom.Controls.Add(btnOk);
            bottom.Controls.Add(btnCancel);

            this.Controls.Add(lstFields);
            this.Controls.Add(bottom);
            this.Controls.Add(top);

            this.AcceptButton = btnOk;
            this.CancelButton = btnCancel;
            this.Load += new EventHandler(OnPickLoad);
            this.ResumeLayout(false);
        }

        private void OnPickLoad(object sender, EventArgs e)
        {
            RefreshList();
            if (lstFields.Items.Count > 0)
            {
                lstFields.SelectedIndex = 0;
            }
        }

        private void OnFilterChanged(object sender, EventArgs e)
        {
            RefreshList();
        }

        private void RefreshList()
        {
            string q = txtFilter.Text == null ? "" : txtFilter.Text.Trim().ToLowerInvariant();
            lstFields.BeginUpdate();
            try
            {
                lstFields.Items.Clear();
                for (int i = 0; i < items.Count; i++)
                {
                    KeyValuePair<FieldInfo, string> kv = items[i];
                    FieldInfo fi = kv.Key;
                    if (fi == null)
                    {
                        continue;
                    }
                    string text = string.IsNullOrEmpty(kv.Value) ? fi.Key : fi.Key + " = " + kv.Value;
                    if (q.Length > 0)
                    {
                        string hay = (text == null ? "" : text.ToLowerInvariant())
                            + "\u0001" + (fi.Desc == null ? "" : fi.Desc.ToLowerInvariant());
                        if (hay.IndexOf(q, StringComparison.Ordinal) < 0)
                        {
                            continue;
                        }
                    }
                    RowItem row = new RowItem();
                    row.Field = fi;
                    row.Text = text;
                    lstFields.Items.Add(row);
                }
            }
            finally
            {
                lstFields.EndUpdate();
            }
            lblHint.Text = string.Format("共 {0} 项（可输入字段名或说明关键词过滤）", lstFields.Items.Count);
        }

        private void OnListDoubleClick(object sender, EventArgs e)
        {
            AcceptSelection();
        }

        private void OnListKeyDown(object sender, KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Enter)
            {
                AcceptSelection();
                e.Handled = true;
                e.SuppressKeyPress = true;
            }
        }

        private void AcceptSelection()
        {
            if (lstFields.SelectedItem == null)
            {
                return;
            }
            this.DialogResult = DialogResult.OK;
            this.Close();
        }
    }
}
