# tests/kb —— 知识库/统计/审核模块测试

跑法（Node 24；**不要**把目录直接传给 `--test`，Node 24 会把目录当模块加载而报错）：

```bat
cd iniviewer\INI快速编辑器

:: 只跑 kb 套件（103 项）
node --disable-warning=ExperimentalWarning --test "tests/kb/**/*.test.ts"

:: 或让 Node 自动发现所有测试（等价于全仓）
node --disable-warning=ExperimentalWarning --test

:: 或使用 Lead 提供的运行器（推荐，含 --test-force-exit）
node tools\run-tests.mjs --filter=kb
```

覆盖范围：

| 文件 | 内容 |
| --- | --- |
| `tsv.test.ts` | TSV 解析（11 列 / 旧 9 列 / 无表头裁剪 / BOM+CRLF） |
| `infer.test.ts` | 值类型推断（int/float/bool/color/percent/enum/list/sectionRef/unknown、教程优先级与冲突）、依赖发现与解析、可信度打分、必填规则、适用规则（v1 SPEC_V4 句式） |
| `rules-review.test.ts` | `dependency-rules.ts` 精确/通配（`*`/`#`）/scope 匹配与误报防护、候选注册表顺序、审核覆盖合并与 approve/edit/defer 决策、审核队列筛选/排序 |
| `knowledge.test.ts` | `KnowledgeBase` 加载/降级/search/byScope/sectionEntry/applicability*/requiredMissing/reviewQueue/applyPatch/applyDecision/revert/toKbFile、`stats.ts` 实时扫描与 review 口径（pending 与队列同口径） |
| `export.test.ts` | 11 列 TSV 导出（CRLF/无 BOM）→ 导入往返、旧 9 列兼容、新增字段覆盖、非法行错误反馈、完整 KbFile JSON 导出 |
| `build.test.ts` | `tools/build-kb.mjs` 端到端：fixture 构建 → KbFile/KbStats 形状校验、推断抽样断言、`--generated-at` 逐字节确定性、默认真实时间戳、`--help`；以及真实 `data/kb/*` 产物的结构与统计数字校验 |

fixtures（`tests/kb/fixtures/`）是**迷你** ini/TSV 样本，只被构建脚本读取；
`buildFixture()` 会构建到系统临时目录并在测试结束清理，不会写真实 ini / 备份目录。
`data/kb/*` 产物缺失时，相关真实产物测试自动 skip。

重新生成产物：`node tools/build-kb.mjs`（默认读 `..\..\rulesmo.ini`/`artmo.ini`，只读，绝不写游戏目录）。
