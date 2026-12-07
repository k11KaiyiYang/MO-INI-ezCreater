# 知识库结构化 Schema（v2）—— 数据模型 / 构建管线 / 审核流程

## 1. 目标

把 v1 的两张运行时 TSV（`sections.tsv`、`fields.tsv`）升级为**结构化 Schema**，运行时不再直接读 TSV：

- **字段值类型** `valueType`：int / float / bool / enum / string / color / list / sectionRef / percent / unknown，含枚举候选、数值范围、列表元素类型、目标注册表。
- **可信度** `confidence`：`verified(1.0) / documented(0.85) / observed(0.55) / inferred(0.3) / unknown(0.1)`（可带小数微调），用于审核队列排序。
- **来源** `source`：tutorial（教程章节）/ ini-observed（实测值统计）/ auto-collected（自动收集占位）/ csf / manual（用户补录）/ derived（规则推导）。
- **统一要求** `requirement`（v2.1 起）：非必填 / X类必填（建筑·载具·步兵·飞行器）/ 依赖性必填 / X类禁填，替代原「必填规则 + 适用范围」；旧字段 applicability/required 保留用于兼容导出。
- **依赖关系** `dependencies`：字段 → 目标注册表（如 `Weapon=` → `WeaponTypes`、`Image=` → artmo 段），构建时对当前 ini 实测解析率。

TSV 降级为**构建输入与兼容导出格式**（v1 的 11 列可读可写），不再作为运行时模型。

## 2. 构建管线

```
data/raw/fields.tsv（v1 11 列，2274 条）
data/raw/sections.tsv（9271 段：file/type/name/cn/en/label/line）
        │
        ├─ tools/build-kb.mjs（零依赖 Node 脚本；可重复运行）
        │    1) 解析 TSV → 基础词条
        │    2) 扫描实际 ini（rulesmo.ini + artmo.ini）→ 每字段实测统计：
        │       出现次数、不同取值、段类型集合、取值类型推断、依赖解析率
        │    3) 值类型推断（教程已知 + 实测数据 + 字段名启发式，冲突时取高可信并标记）
        │    4) 依赖规则匹配（见 §4）→ DependencyRef
        │    5) 可信度打分（教程说明/必填/默认值/实测覆盖）
        │    6) 输出 data/kb/kb.json + data/kb/build-report.md + data/kb/stats.json
        │
data/kb/kb.json  ← 运行时只读基线（随程序交付，离线可用）
        │
        ├─ SQLite field_overrides（人工审核修改）
        │
        └─ KnowledgeService 合并 = 基线 + 用户覆盖 + 实时观测
```

重新构建：

```bat
cd iniviewer\INI快速编辑器
node tools/build-kb.mjs                       :: 默认读 ..\..\rulesmo.ini / artmo.ini
node tools/build-kb.mjs --root "<游戏根目录>" --out data\kb
```

ini 大改后可重跑；不重跑也不会崩溃（运行时实时索引会显示新段，仅旧的名称/统计可能过期，界面会提示）。

## 3. `data/kb/kb.json` 结构（TypeScript 见 `src/types.ts` 的 KbFile）

```jsonc
{
  "meta": {
    "schemaVersion": 3,
    "generatedAt": "2026-11-25T14:xx:xx.000Z",
    "generator": "tools/build-kb.mjs",
    "fields": 2274,
    "sections": 9271,
    "byScope": { "unit": 1500, ... },
    "byValueType": { "int": 900, "enum": 300, ... },
    "byConfidence": { "documented": 462, "inferred": 1812, ... },
    "tutorialDoc": "iniviewer/教程内容/心灵终结3.3.6 ini 修改总纲.md",
    "officialBackupDir": "iniviewer/原版ini文件备份"
  },
  "sections": [
    { "file": "rulesmo", "type": "building", "name": "NAFURY", "cn": "怒焰地雷",
      "en": "Deployed Fury Drone", "label": "NAME:NAFURY", "line": 22632 }
  ],
  "dependencyRules": [
    { "fromField": "Weapon", "scope": "unit", "kind": "section",
      "targetRegistry": "WeaponTypes", "evidence": "字段名=Weapon，值为武器注册名" }
  ],
  "fields": [
    {
      "scope": "unit",
      "key": "Prerequisite",
      "desc": "建造所需要的建筑。……",
      "example": "YAWEAP,ANYPLUG",
      "chapter": "建造核心代码",
      "defaultValue": "",
      "valueType": { "kind": "sectionRef", "itemType": "sectionRef",
                     "targetRegistry": "BuildingTypes", "evidence": "values-match:building" },
      "confidence": { "level": "documented", "score": 0.9 },
      "source": { "kind": "tutorial", "chapter": "建造核心代码",
                  "file": "iniviewer/教程内容/心灵终结3.3.6 ini 修改总纲.md" },
      "applicability": { "onlyTypes": [], "excludeTypes": [], "requiresJumpjet": false },
      "required": "",
      "requiredNote": "",
      "dependencies": [ { "kind": "section", "fromField": "Prerequisite",
                          "targetRegistry": "BuildingTypes", "resolved": true,
                          "samples": ["GAPOWR","GAPILE"], "unresolvedCount": 3 } ],
      "review": { "state": "unreviewed" },
      "stats": { "occurrences": 812, "sampleValues": ["GAPOWR","GAPILE","GADEPT"],
                 "sectionTypes": ["building","vehicle"] }
    }
  ]
}
```

**约束**：字段键 `(scope,key)` 唯一；`sections` 只用于中文/英文名映射，搜索与段内容一律走实时索引；JSON 文件不得包含注释（上述 jsonc 仅文档示意）。

## 3.5 统一要求模型（v2.1）

```ts
// KbField.requirement
type Requirement = {
  kind: 'none' | 'required' | 'dependency' | 'forbidden';
  classes: ('building'|'infantry'|'vehicle'|'aircraft')[]; // required/forbidden 用
  dependency?: { field: string; condition: 'not-none' | 'exists' }; // kind=dependency
  evidence?: string; // 判定依据（审阅追溯）
  note?: string;     // 展示备注
};
```

- **非必填**：无硬性要求；
- **X类必填**：指定大类（4 个可建造大类）必须存在该字段（全选 4 类即「可建造单位必填」）；
- **依赖性必填**：同段依赖字段满足条件时必填（如 `Reload` 依赖 `Ammo != none`）；
- **X类禁填**：指定大类不应填写该字段（如 `Speed` 建筑禁填、`Turret` 步兵禁填）。

**构建期前期分类（task 5，Lead 逐条审阅）**：

| 规则 | 归类 |
| --- | --- |
| 说明含「X 不为 none 时不可缺省」等同类句式 | 依赖性必填 |
| 说明含「不能缺省 / 缺省时不能建造 / 必须填写」等 | 可建造单位必填（4 大类） |
| 说明含「飞机/飞行器 必须…」 | 飞行器必填 |
| 说明含「X 无效 / 禁用 / 不可用」或旧适用范围 only/exclude | 对应 X 类禁填 |
| 其余（含「不建议缺省」等建议项） | 非必填 |

当前分类结果：**none 2242 / required 2 / dependency 1 / forbidden 29**；其中 15 条经人工审阅修正（`src/kb/requirement-review.ts`），完整清单见 `data/kb/requirement-report.md`。运行时可在字段词典继续人工修改（SQLite 覆盖 `field_overrides.requirement_json`）。

## 4. 值类型与依赖推导规则（构建脚本 + 运行时共用）

### 4.1 值类型（优先级从高到低）

1. 教程已明确：`example`/`default` 形如 `2300；…`、`0/1`、`yes/no`、`r,g,b`、`1,2,3` → 判 int/enum/bool/color/list。
2. 实测值：当前 ini 中该字段所有出现值
   - 全部整数（含负号）→ `int`（记 min/max）
   - 全部小数 → `float`
   - 全部 `yes|no|true|false` → `bool`
   - 全部颜色三元组 `\d+,\d+,\d+` → `color`
   - 全部可由已知段/注册表名解析 → `sectionRef`（targetRegistry=解析命中最多者）
   - 全部为 `Name1,Name2,...` 且各元素命中段 → `list(itemType=sectionRef)`
   - 不同取值 ≤ 16 且全部为短 token → `enum(values=[...])`
   - 否则 → `string`
3. 字段名启发式：`*Sound*`→sound、`*Image*`/`*Anim*`→sectionRef(artmo)、`*Percent*`→percent、`*Frames*`/`*Speed*`/`*Rate*`/`*Damage*`/`*Range*`/`*Count*`/`*Limit*`→int、`*Color*`→color、`*Owner*`→list。
4. 都无 → `unknown`（进审核队列）。

### 4.2 依赖规则（目标注册表）

| 触发字段 | 目标注册表 |
| --- | --- |
| Prerequisite / PrerequisiteOverride / BuildTime prerequisite 类 | BuildingTypes（building 段） |
| Weapon / SecondaryWeapon / EliteWeapon / PrimaryWeapon / Burst 相关 | WeaponTypes |
| Warhead / *Warhead | Warheads |
| Projectile / *Projectile | Projectiles |
| Image / *Anim / *Animation / Cameo* | artmo 段（animation/art） |
| Spawns / FreeUnit / Deliver.Types / *Unit | VehicleTypes / InfantryTypes / AircraftTypes（命中最多者） |
| Armor / *Armor | 全局 armor 列表（rulesmo 的 [ArmorTypes] 或同名段） |
| UIName / Name / *Label | CSF（ra2md.csf，不在当前 ini 内） |
| Owner / RequiredHouses / ForbiddenHouses | 房名列表（`[Countries]` / `[Houses]`） |
| SuperWeapon / *SW | SuperWeaponTypes（超武段） |
| Sound / *Sound | soundmo.ini 键（标记 unresolved，不阻止） |

构建脚本产 `dependencyRules`；运行时 `ReferenceIndex` 用同一规则表（由 `src/kb/dependency-rules.ts` 单点定义，构建脚本 import 它）。

## 5. 可信度打分

| 情形 | level | score |
| --- | --- | --- |
| 用户审核通过（approve）或人工编辑（edit，含 /api/kb/field 普通保存） | verified | 1.0 |
| 教程有实质说明（非"自动收集"占位） | documented | 0.85~0.95（有 default/required 再 +） |
| 无说明但实测值明确（全量一致推断出类型/枚举） | observed | 0.55~0.7 |
| 自动收集·待补充（v1 的 1812 条） | inferred | 0.3~0.4 |
| 无任何信息 | unknown | 0.1 |

> 说明：approve 与 edit 都视为"用户已核实"；defer 不提升置信度。若审核时显式提供 `patch.confidence`，以显式值为准。

## 6. 自动统计（`GET /api/kb/stats`）

- 内置：字段总数、按 scope / valueType / confidence 分布；段数（按 file/type）；中英文名覆盖率。
- 实时（当前 ini）：段数、类型分布、字段实际出现数、已知/未知字段键数、依赖边总数与未解析数、重复键数、字段覆盖率。
- 审核：待审 / 已通过 / 已编辑 / 已搁置；低可信、缺说明、缺默认值、类型未知计数；统一要求分布 `byRequirement`。
- 榜单：未解析依赖 Top、未知字段 Top（含出现次数）。

## 7. 人工审核流程

1. 打开「字段词典 / 审核」页 → 默认队列 `pending`（confidence < 0.6 或 desc 为空，按出现次数降序）。
2. 逐条处理：
   - **通过**：确认现有 Schema（可同时补说明/默认值）→ `decision=approve`，state=approved，confidence=verified。
   - **编辑**：改 desc / default / valueType / applicability / required / dependencies → `decision=edit`，记 `review_audit` 前后值。
   - **搁置**：暂不处理 → `decision=defer`（不进入自动队列头）。
3. 所有修改写 SQLite `field_overrides`（只存覆盖列），**绝不改内置 kb.json**，程序升级不丢用户数据。
4. 每次操作写 `review_audit`（ts/scope/key/action/before/after/note/reviewer）；字段详情页可看历史。
5. 导出：`GET /api/kb/export-kb.tsv` 输出 11 列旧格式（含全部覆盖后的合并值），供备份/迁移/v1 使用；`export-extended.json` 输出完整结构化 schema。

## 8. 兼容与迁移

- 首次启动自动迁移 `%APPDATA%\INI快速编辑器\字段说明补丁.tsv`（11 列或旧 9 列）→ SQLite `field_overrides`，原文件保留不动。
- v1 的 `sections.tsv/fields.tsv` 原文件已复制到 `data/raw/` 作为构建输入（v1 工程在 `归档\v1.07-WinForms\`）。
- 中文名/英文名映射仍来自 sections.tsv（CSF 抽取结果），artmo 中文覆盖约 33%，与 v1 一致；后续可再加 CSF 解析脚本。
