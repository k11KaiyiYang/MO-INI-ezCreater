# 图标（Cameo / PCX）与 CSF 字符串表 —— 结构分析与图标工坊集成

> 本文记录 v2.2「图标工坊」的调研结论、文件结构、保存流程与安全约束。
> 相关文档：`docs/API.md` §10（HTTP 契约）、`docs/ARCH.md`、`iniviewer\缩略图与CSF-说明.md`（旧版说明，含历史调研）。

## 1. 结论速览

- **CSF 不是图片**。`ra2md.csf` 是 label → 文本的字符串表（Westwood CSF v3），`UIName=NAME:xxx` 通过它查中文显示名。
- **单位缩略图是 60×48、8bpp、256 色调色板、RLE 压缩的 `.pcx`**，由 `artmo.ini` 的 ART 段 `CameoPCX=` / `AltCameoPCX=` 指定；超武侧边栏图标是 `rulesmo.ini` 的 `SidebarPCX=`。
- **引用链**：`rulesmo.ini` 单位段 →（`Image=`，缺省则用段名）→ `artmo.ini` ART 段 → `CameoPCX/AltCameoPCX` → 游戏根散装文件 / mix 内文件。
- 图片文件本体原始打包在 `expandmo98.mix` 等，已解包到 `iniviewer\缩略图资源\`（631 个）；游戏根目录的**散装同名文件优先于 mix**。
- 旧版查看器（C# WinForms）已于 2026-12-06 移除；其**只读**能力（PCX 解码预览、CSF 字符串表查看、引用映射）由 v2.2「图标工坊」承接。
- v2.2 已把上述能力集成进 INI 快速编辑器：新「图标工坊」页支持导入 PNG/JPG/WebP/GIF → 60×48 像素化预览 → 中英文名预览 → 保存时写 PCX、`ra2md.csf`、`artmo.ini`/`rulesmo.ini`，写前自动备份。
- **图标图片里还烤有内容**（v2.2.2 实测修正）：真实 Cameo PCX 底部有「60% 黑色半透明条 + Zpix/Bavaria 点阵字体 + 行渐变 + 1px 阴影」的单位名（不是游戏运行时另画），精英图（AltCameoPCX）是同图左上角叠加 60×48 的 raiting_sign 黄色 V 形军衔标。工坊支持输入任意文字（可多行）叠加到图片、并自动生成带军衔标的精英图后与普通图一起写入。

## 2. CSF（ra2md.csf）二进制结构（实测）

文件 274,057 字节；解析结果 4,854 个 label / 4,854 个字符串块 / 1,204 个 WRTS 波名块；解析指针恰好到 EOF（无尾部垃圾）。

| 偏移 | 内容 |
| --- | --- |
| 0 | 魔数 **`" FSC"`**（`20 46 53 43`；不是 ` CSF`） |
| 4 | version = 3（uint32 LE） |
| 8 | numLabels = 4854（调研基线；用户 2026-11-27 保存图标后为 4855） |
| 12 | numStrings = 4854（同上） |
| 16 | unused = 0 |
| 20 | language = 0 |
| 24 起 | 逐条记录 |

每条记录：

```
' LBL' | numStrings(uint32) | labelLen(uint32) | label(ASCII，labelLen 字节，无 NUL)
for each string:
    ' RTS'  | charCount(uint32) | charCount×2 字节（每字节 ^0xFF 后 UTF-16LE 解码）
  或 'WRTS' | charCount(uint32) | 同上文本 | waveLen(uint32) | 波名子块（原样保留）
```

- label 例：`Name:PHNT`、`MSG:PingInfo`、`GUI:SaveMission`；labelLen = ASCII 字符数，**不含 NUL**。
- 值长度是 **UTF-16 字符数**（不是字节数）；文本经 `^0xFF` 混淆后按 UTF-16LE 存储，因此中文可直接写入，无需 GBK。
- `RTS` = 普通文本；`WRTS` = 文本 + 波名子块（语音），**写回时必须原样保留**，否则会破坏游戏语音。
- 写回时头部 numLabels/numStrings 必须重算；未修改的 label 保留原始块结构与波名；新增 label 追加为 `LBL + RTS`。

## 3. PCX 缩略图结构（实测 `palaicon.pcx`）

| 字段 | 值 |
| --- | --- |
| 文件头 | 128 字节 |
| manufacturer | 0x0A |
| version | 5 |
| encoding | 1（RLE） |
| bitsPerPixel | 8 |
| xmin/ymin/xmax/ymax | 0/0/59/47（即 60×48） |
| hdpi/vdpi | 300/300 |
| nplanes | 1 |
| bytesPerLine | 60 |
| paletteInfo | 1（彩色调色板） |
| 像素数据 | 128 字节起，逐行 RLE：`byte >= 0xC0` 表示「重复次数=低 6 位，下一字节为像素值」；否则为单像素 |
| 尾部调色板 | 769 字节：0x0C 标记 + 256×RGB |

- 缩略图为**不透明**整幅图（不是透明贴图）；现有样本背景/边框通常已画进图片，颜色数 255 左右。
- `AltCameoPCX` 是“维修/升级后”备用图标（常见 `xxxuico.pcx`），触发条件未在本次验证中确认，默认不强制生成。
- 生成 256 色时使用 median cut 量化；图片质量以最终调色板效果为准（图标工坊在保存前显示服务端量化后的预览图）。

### 3.1 图标底部的名称文字（实测）

真实图标**并不是只有画面**：底部还烤有单位名（中文），游戏运行时不另外绘制图标上的文字。以 `giicon.pcx`（盟军大兵）、`palaicon.pcx`（圣骑士坦克）、`phnticon.pcx`（幻光火箭炮）为例：

- **底部黑条**：`rgba(0,0,0,0.60)` 的半透明黑条，起始 y=38，高 10px；黑条与图像内容混合后形成“灰底”观感；
- **字体**：中文为 **Zpix（最像素）9px 点阵**，英文为 **Bavaria Regular 8px 点阵**；文字从 y=39 开始，按 9px 行高排版；
- **渐变**：文字按行渐变——上 5 行纯白 `#ffffff`，后 3 行依次 `#d1d1d1 / #b2b2b2 / #949494`（实测与游戏内一致），末行通常为空；
- **阴影**：先绘制 1px 右移的纯黑阴影，再叠加彩色文字；没有四向描边；
- **字间距**：中文每字 +1px；ASCII 每字 +2px；2 字文本中缝 +4px；≥6 字时每字再 -1px（与开源实现一致）；
- **内容**：通常是该单位的中文显示名，但**不一定是 CSF 全名**（例如 `phnticon` 图上是“幻光火箭炮”，CSF 是“幻光多管火箭炮”），且与 CSF 文本互不联动——改 CSF 不会改图标上的字；
- 既有样本由制作者用同一套字体/位置批量生成，风格统一。

图标工坊因此把“文字”当作图片编辑的一部分：可输入任意文本（不必等于注册名/中文名，可换行多行），在 60×48 画布上按上述规则绘制；单行宽度超过 60px 会被裁切，界面会提示建议换行或缩短。

**参考实现/资源**：文字排版与精英角标参考开源仓库 **iamapig120/ra2-cameo-gen**（AGPL-3.0），其 `public/zpix-9.bdf`、`public/zpix-8.bdf`、`public/raiting_sign.png` 在开发机上曾保存为本地副本（`web/public/`，**仅 legacy**；公开仓库不包含）；用户需通过「图标工坊 → 字体与角标素材」导入到 `data/user-assets/cameo/`，运行时经 `GET /api/cameo-assets/:kind` 读取。BDF 解析按 zswang/bdfjs（MPL-2.0）的绘制语义重写。字体与授权说明见 `docs/THIRD-PARTY.md`。

### 3.2 精英化图标（AltCameoPCX）与黄色军衔标

- `AltCameoPCX` 是与 `CameoPCX` **不同的另一张图**（不是同图换色）：画面基本相同，但左上角多一个金黄色 V 形（人字形）军衔标；
- 游戏在单位“精英化”（老兵/精英等级，例如偷科技、部分建筑初始老兵）时显示 AltCameo 图标；具体触发条件由引擎/单位等级决定，本工具只负责生成图；
- 角标为 60×48 的透明 PNG（`raiting_sign.png`，有效像素 bbox 约 x=1–21、y=0–12）：金黄色 V 形 + 暗橄榄/白高光边；直接按 1:1 叠加在图像左上角；
- 该资产取自开源仓库 `iamapig120/ra2-cameo-gen` 的 `public/raiting_sign.png`（AGPL-3.0），与游戏内 AltCameo 角标一致；

图标工坊在注册模式下可勾选「同时生成精英图标」：前端 canvas 用同一文字/基础图绘制普通图，再用同一 base + 文字 + `raiting_sign.png` 绘制精英图，得到第二张 60×48 RGBA（`altImage`）；后端分别写主图 `CameoPCX` 与 `AltCameoPCX`（缺 `altImage` 时向后兼容复制主图）。

## 4. 引用映射（图标 ↔ 单位 ↔ CSF）

- 四个单位注册表：`[InfantryTypes]/[VehicleTypes]/[AircraftTypes]/[BuildingTypes]` → 单位段名与类型。
- `Image=` 反查：`artmo.ini` 的 ART 段可能被多个单位共用（例：克隆单位 `PHNT_NEW` 的 `Image=PHNT`，与原型共用 `[PHNT]` 的图标）。**直接改共享 ART 段会波及其它单位**，因此图标工坊默认在需要时新建专属 ART 段：
  1. 复制原型 ART 段（`Image=` 指向的段）的全部键（去掉 `CameoPCX/AltCameoPCX`）；
  2. 新建段名 = 单位段名（若已被占用则加 `ART` 后缀），写入 `CameoPCX=(+AltCameoPCX)` 与 `; [INI快速编辑器] 创建于/克隆自/中文名/英文名` 标记；
  3. 把 `rulesmo.ini` 该单位的 `Image=` 指向新 ART 段。
- CSF：`UIName=NAME:XXX` → CSF label。实际 label 存储为 `Name:XXX`（大小写不敏感查询；程序同时尝试 `NAME:`/`Name:` 前缀互换）。克隆单位常沿用原型的 `UIName`，所以模板默认建议**新建独立标签**（`Name:<单位段名>`）+ 把 `UIName` 指向它，避免改原型中文名。
- 超武侧边栏图标：`rulesmo.ini` 超武段的 `SidebarPCX=` 直接指向 PCX（不经过 artmo）。图标工坊会自动识别这种目标类型。

## 5. 保存流程（图标工坊）

1. **预览（不写盘）**：校验图片 60×48 RGBA → 量化 256 色 → 编码 PCX；计算目标解析、artmo/rulesmo 字段差异、CSF label add/update、将备份的文件清单。
2. **确认保存**：
   1. 备份 `ra2md.csf`（若修改）与游戏根同名 PCX（若覆盖）到 `iniviewer\工具备份\`（命名 `时间戳-图标前_文件名`）；
   2. 原子写 PCX：主图标 `CameoPCX`；若勾选精英化，再写另一张带军衔标的 `AltCameoPCX`（名字默认按主名派生，如 `xxxicon.pcx` → `xxxuico.pcx`）；
   3. 写 CSF（写后重新解析自校验：label 数/字符串数/指针到 EOF）；
   4. 通过 EditService 写 `rulesmo.ini`/`artmo.ini`（自动备份 + 7 列变更日志 + 冲突校验），支持“新建 ART 段”；
   5. 失败时尽力回滚已写 PCX/CSF，并在结果 warnings 中说明（ini 由 EditService 备份保证可恢复）。
3. 所有写操作只由用户点击保存触发；测试/E2E 一律使用 fixture 副本，绝不写真实游戏文件。

## 6. 安全与限制

- **未实机验证**：CSF 新增 label 是否被游戏引擎接受、新 ART 段的显示效果、AltCameo 触发条件，均需用户进游戏确认。
- 图片格式支持由浏览器解码（PNG/JPG/WebP/GIF）；服务端只接收 60×48 RGBA，负责量化与 PCX 编码。
- 中文名写入 CSF；英文名写入 `Name=`（CSF 是单语言字符串表，英文名不进 CSF）。
- 图标上的名称文字与精英角标属于图片内容：可输入任意文本（不写 CSF/ini），与「中文名/CSF」输入相互独立；字体/角标资源来自第三方（Zpix 个人免费、商业需授权；ra2-cameo-gen 为 AGPL-3.0），详见 `docs/THIRD-PARTY.md`。v2.3 起这些素材不再随公开仓库分发，需用户本地导入（见 §9）。
- 散装 PCX 写游戏根目录（以覆盖 mix 内同名文件；这是 RA2/YR 官方支持的覆盖机制，不修改 mix 包）。
- 图标工坊不会自动打包回 mix；也不会修改 `ra2md.csf` 以外的 CSF（如 `Map Editor\ra2tmp.csf`）。
- 对共享 ART 段、已存在的 CSF 标签、已存在的图标文件，保存计划都会给出警告或冲突错误，需要用户显式确认选项。

## 7. 代码位置

| 文件 | 说明 |
| --- | --- |
| `src/icon/pcx.ts` | PCX 8bpp/RLE 编解码、PNG 编码、RGBA→256 色 median cut 量化 |
| `src/icon/csf.ts` | CSF v3 解析/写回（保留 RTS/WRTS 结构，写后自校验） |
| `src/icon/IconService.ts` | 图标库目录、目标解析、预览计划、保存（备份/回滚） |
| `src/icon/CameoAssetService.ts` | 字体/角标素材的本地导入、校验、导入优先 + legacy 回退、manifest 管理（v2.3） |
| `src/app/context.ts` | 组装 IconService / CameoAssetService；记录备份历史；暴露图标 API 方法 |
| `src/server/routes.ts` | `/api/icons*` 6 条路由 + `/api/cameo-assets*` 3 条素材路由 |
| `web/src/views/icons.ts` | 图标工坊页面（图标库 + 图片编辑 + 名称文字/精英角标 + 预览 + 保存计划） |
| `web/src/views/icon-image.ts` | 浏览器 canvas 图片处理：缩放/像素化/背景/亮度等 + 调用 cameo-font 叠加名称文字/精英角标 |
| `web/src/views/cameo-font.ts` | BDF 点阵字体解析、名称文字排版（黑条/渐变/阴影/字距）、raiting_sign.png 角标、资源加载 |
| `web/public/fonts/zpix-9.bdf` / `zpix-8.bdf` | Zpix 9px 中文点阵 / Bavaria 8px 英文点阵（来源 ra2-cameo-gen；v2.3 起公开仓库不再分发，仅开发机可能有 legacy 副本） |
| `web/public/raiting-sign.png` | 60×48 精英化黄色 V 形军衔标（来源 ra2-cameo-gen；同上，仅开发机 legacy 副本） |
| `tests/icon/*.test.ts` | 编解码/服务集成测试（含 `cameo-assets.test.ts`：素材导入/回退/校验） |
| `tests/e2e/acceptance.mjs` | 端到端：预览/保存/替换/冲突/真实文件未变 |

## 8. 旧版查看器已移除（2026-12-06）

- 原 C# WinForms 查看器程序及其源码目录已于 2026-12-06 移除；其只读能力（`CameoPCX/AltCameoPCX/SidebarPCX` 引用列表、4 倍最近邻预览、按中文/英文/注册名/文件名搜索、CSF 字符串表只读浏览、导出 PNG）由 v2.2「图标工坊」承接并扩展。
- 图标工坊新增：写入 PCX、独立 ART 段、CSF 标签策略、备份/回滚与冲突校验。实现要点（IniSection/IniFile 通用解析、CSF v3 解析含 WRTS 跳过、PCX 8bpp 解析、注册表类型 + `Image=` 反查 + `UIName` → CSF 映射）已在新后端复刻。

## 9. 字体 / 角标素材的本地导入（v2.3）

受版权约束，`zpix-8.bdf`、`zpix-9.bdf`、`raiting-sign.png` 三个素材**不再随公开仓库分发**；缺失时图片编辑与保存仍可使用，但名称文字/精英角标叠加不可用。

- 存放位置：`<dataDir>/user-assets/cameo/`（规范文件名固定：`zpix-8.bdf`、`zpix-9.bdf`、`raiting-sign.png`），同目录 `manifest.json` 记录原始文件名、导入时间与 sha256。
- 导入方式：前端调用 `POST /api/cameo-assets/import`（body `{kind,fileName,dataBase64}`），服务端校验后原子写入；`GET /api/cameo-assets` 查看 `ready/missing/legacy`，`GET /api/cameo-assets/:kind` 取原始内容（契约见 `docs/API.md` §11）。
- 校验：BDF 必须严格 UTF-8 且含 `STARTFONT`/`FONTBOUNDINGBOX`，英文 ≥32 字形、中文 ≥1000 字形（≤8 MiB）；PNG 必须 8 字节签名 + IHDR 且宽高 60×48（≤1 MiB）。
- 回退：开发机上仍保留 `web/public/` 下的旧副本时，导入目录为空会回退读取（`source=legacy`，仅本机开发用途）；公开版没有这些文件，必须导入。
- 安全：接口响应不含服务器绝对路径；文件名只取 basename，导入目录固定，不会写到游戏根目录或 ini/csf。
- 测试：`tests/icon/cameo-assets.test.ts` 用临时 projectRoot/dataDir 覆盖导入、校验、回退与超限，不依赖真实游戏文件或 `web/public` 是否存在。
