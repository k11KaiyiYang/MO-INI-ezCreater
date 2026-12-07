/**
 * 心灵终结 INI 快速编辑器 v2 —— 共享类型定义（后端唯一契约源）
 *
 * 说明：
 * - 本文件只能包含可被 Node 类型擦除（type stripping）的语法：仅 interface / type /
 *   纯类型导出；不要 enum / namespace / 参数属性 / 装饰器。
 * - 前端同构类型见 web/src/types.ts（由本文件镜像而来），API 契约文档见 docs/API.md。
 * - 本文件由 Lead 维护；其他协作者如需扩展，先改 docs/API.md 并在交接消息中说明。
 */

export type FileId = 'rulesmo' | 'artmo';

export type SectionType =
  | 'building'
  | 'infantry'
  | 'vehicle'
  | 'aircraft'
  | 'weapon'
  | 'projectile'
  | 'warhead'
  | 'superweapon'
  | 'animation'
  | 'art'
  | 'global'
  | 'other';

export type ConfidenceLevel = 'verified' | 'documented' | 'observed' | 'inferred' | 'unknown';

export type SourceKind =
  | 'tutorial'
  | 'ini-observed'
  | 'auto-collected'
  | 'csf'
  | 'manual'
  | 'legacy-tsv'
  | 'derived';

export type ValueTypeKind =
  | 'int'
  | 'float'
  | 'bool'
  | 'enum'
  | 'string'
  | 'color'
  | 'list'
  | 'sectionRef'
  | 'percent'
  | 'unknown';

export interface ValueType {
  kind: ValueTypeKind;
  /** enum 时的候选值（来自教程/观测） */
  values?: string[];
  /** int/float 的合理范围（来自教程说明；可选） */
  min?: number;
  max?: number;
  /** list 时的元素类型 */
  itemType?: ValueTypeKind;
  /** sectionRef 时可解析的目标注册表名，如 BuildingTypes / artmo 段 */
  targetRegistry?: string;
  /** 生成依据，例如 "observed:all-int" */
  evidence?: string;
}

export interface SourceInfo {
  kind: SourceKind;
  /** 教程章节名，如 "建造核心代码" */
  chapter?: string;
  /** 来源文档或文件（工作区相对路径或绝对路径） */
  file?: string;
  /** 来源行号（教程/TSV 时可选） */
  line?: number;
  detail?: string;
}

export interface Confidence {
  level: ConfidenceLevel;
  /** 0..1，数字便于排序与阈值筛审核队列 */
  score: number;
}

export interface Applicability {
  onlyTypes?: string[];
  excludeTypes?: string[];
  requiresJumpjet?: boolean;
  note?: string;
}

/* ============================================================
 * 字段要求（v2.1 统一必填项与适用范围）
 * - none：非必填
 * - required：X类必填（classes 为建筑/载具/步兵/飞行器中的若干类）
 * - dependency：依赖性必填（依赖字段满足条件时必填，例如 Reload 在 Ammo 不为 none 时必填）
 * - forbidden：X类禁填（classes 中的大类不应填写该字段）
 * ============================================================ */

export type BuildableType = 'building' | 'infantry' | 'vehicle' | 'aircraft';

export type RequirementKind = 'none' | 'required' | 'dependency' | 'forbidden';

export interface RequirementDependency {
  /** 依赖的同段字段名（大小写不敏感），如 Ammo */
  field: string;
  /** 条件：not-none = 该字段存在且值不是 none；exists = 该字段存在即可 */
  condition: 'not-none' | 'exists';
  note?: string;
}

export interface Requirement {
  kind: RequirementKind;
  /** required / forbidden 适用的大类；空数组表示不限（仅 none/dependency 时为空） */
  classes: BuildableType[];
  /** kind=dependency 时的条件 */
  dependency?: RequirementDependency;
  /** 判定依据（命中的说明原文/规则来源），供审核追溯 */
  evidence?: string;
  /** 展示用备注（可覆盖/补充 evidence） */
  note?: string;
}

export type DependencyKind = 'section' | 'registry' | 'field' | 'csf' | 'sound';

export interface DependencyRef {
  kind: DependencyKind;
  /** 触发依赖的字段名（如 Weapon= 依赖 WeaponTypes） */
  fromField: string;
  /** 目标注册表/资源集合名，如 WeaponTypes / BuildingTypes / artmo */
  targetRegistry?: string;
  /** 是否可在当前 ini 中解析到 */
  resolved: boolean;
  /** 观测到的示例值（最多若干） */
  samples?: string[];
  /** 未解析计数（构建/统计时填充） */
  unresolvedCount?: number;
}

export interface ReviewStatus {
  state: 'unreviewed' | 'approved' | 'edited' | 'deferred';
  reviewer?: string;
  reviewedAt?: string;
  note?: string;
}

export interface FieldStats {
  /** 在当前 ini 中出现的段数/次数 */
  occurrences: number;
  /** 观测到的不同取值样本（最多 8 个） */
  sampleValues: string[];
  /** 出现该字段的段类型集合 */
  sectionTypes?: string[];
}

export interface KbField {
  scope: string;
  key: string;
  desc: string;
  example: string;
  chapter: string;
  defaultValue: string;
  valueType: ValueType;
  confidence: Confidence;
  source: SourceInfo;
  applicability: Applicability;
  /** 硬性必填规则：always / aircraft / ammo!=none；空串表示无硬性要求（旧字段，v2.1 起由 requirement 派生） */
  required: '' | 'always' | 'aircraft' | 'ammo!=none';
  requiredNote: string;
  /** v2.1 统一要求模型（必填项 + 适用范围合并为四项） */
  requirement: Requirement;
  dependencies: DependencyRef[];
  review: ReviewStatus;
  stats: FieldStats;
}

export interface KbSectionEntry {
  file: FileId;
  type: SectionType;
  name: string;
  cn: string;
  en: string;
  label: string;
  line: number;
}

export interface KbMeta {
  schemaVersion: number;
  generatedAt: string;
  generator: string;
  fields: number;
  sections: number;
  byScope: Record<string, number>;
  byValueType: Record<string, number>;
  byConfidence: Record<string, number>;
  /** v2.1 统一要求分类分布：none / required / dependency / forbidden */
  byRequirement: Record<string, number>;
  tutorialDoc: string;
  officialBackupDir: string;
}

export interface KbFile {
  meta: KbMeta;
  sections: KbSectionEntry[];
  fields: KbField[];
  /** 字段→依赖目标注册表的推导规则（构建产物，供前端展示/审查） */
  dependencyRules: DependencyRule[];
}

export interface DependencyRule {
  fromField: string;
  scope?: string;
  kind: DependencyKind;
  targetRegistry: string;
  evidence: string;
}

export interface CreatedMarker {
  createdAt: string;
  cloneFrom: string;
  cn: string;
  en: string;
}

/**
 * 「我创建的段」手动挂载关系：把子段（例如克隆出的武器/子单位）挂到某个母段之下。
 * 只影响「我创建的段」页面的展示分组，不改 ini 内容；child 唯一（一个子段只能挂一个母段）。
 */
export interface CreatedLink {
  childFile: FileId;
  childName: string;
  parentFile: FileId;
  parentName: string;
  createdAt: string;
}

export interface SectionMeta {
  file: FileId;
  name: string;
  type: SectionType;
  cn: string;
  en: string;
  label: string;
  /** 1-based 起始行号 */
  line: number;
  starred: boolean;
  created: CreatedMarker | null;
}

export interface KeyValue {
  key: string;
  value: string;
  /** 1-based 行号 */
  line: number;
}

export interface ApplicabilityState {
  state: 'applicable' | 'not-applicable' | 'unknown';
  reason: string;
}

export interface FieldRow {
  key: string;
  value: string;
  line: number;
  /** 已知字段说明（无词条时为空） */
  desc: string;
  defaultValue: string;
  /** tutorial / user / auto / none */
  descFrom: 'tutorial' | 'user' | 'auto' | 'none';
  valueType: ValueType;
  confidence: Confidence;
  source: SourceInfo;
  applicability: Applicability;
  applicabilityState: ApplicabilityState;
  required: boolean;
  requiredNote: string;
  /** v2.1 统一要求模型：非必填 / X类必填 / 依赖性必填 / X类禁填 */
  requirement: Requirement;
  dependencies: DependencyRef[];
}

export interface RefEdge {
  direction: 'out' | 'in';
  field: string;
  value: string;
  targetFile: FileId;
  targetName: string;
  targetType: SectionType;
  resolved: boolean;
}

export interface SectionView {
  meta: SectionMeta;
  keys: KeyValue[];
  fields: FieldRow[];
  duplicateKeys: string[];
  missingRequired: { key: string; note: string }[];
  outgoing: RefEdge[];
  incoming: RefEdge[];
  raw: string;
  startLine: number;
  endLine: number;
  warnings: string[];
  unknownKeys: string[];
}

export interface SearchItem {
  meta: SectionMeta;
  /** 命中字段：name / cn / en / label */
  matched: string;
}

export interface SearchResult {
  total: number;
  items: SearchItem[];
  limit: number;
  offset: number;
}

/** 编辑变更：value 传 null 表示删除该键 */
export interface SaveChange {
  file: FileId;
  section: string;
  key: string;
  value: string | null;
}

export interface PreviewChange {
  key: string;
  oldValue: string | null;
  newValue: string | null;
  line: number;
  action: 'add' | 'modify' | 'delete';
}

export interface PreviewSection {
  name: string;
  exists: boolean;
  changes: PreviewChange[];
  added: boolean;
  removed: boolean;
}

export interface PreviewFile {
  file: FileId;
  sections: PreviewSection[];
}

export interface PreviewResult {
  files: PreviewFile[];
  warnings: string[];
}

export interface BackupInfo {
  name: string;
  path: string;
  bytes: number;
  mtime: string;
  reason: string;
  file: FileId | null;
}

export interface FileStat {
  file: FileId;
  path: string;
  exists: boolean;
  bytes: number;
  lines: number;
  sections: number;
  sha256: string;
  mtime: string;
}

export interface KbLiveStats {
  sections: number;
  byType: Record<string, number>;
  fieldsSeen: number;
  knownFieldKeys: number;
  unknownFieldKeys: number;
  cnCoverage: number;
  enCoverage: number;
  fieldCoverage: number;
  dependencyEdges: number;
  unresolvedDependencyEdges: number;
  duplicateKeys: number;
}

export interface ReviewStats {
  pending: number;
  approved: number;
  edited: number;
  deferred: number;
  lowConfidence: number;
  missingDesc: number;
  missingDefault: number;
  unknownType: number;
}

export interface KbStats extends KbMeta {
  live: KbLiveStats;
  review: ReviewStats;
  topUnresolved: { field: string; targetRegistry: string; count: number }[];
  topUnknownFields: { scope: string; key: string; count: number }[];
}

export interface ReviewAuditItem {
  id: number;
  ts: string;
  scope: string;
  key: string;
  action: string;
  before: string;
  after: string;
  note: string;
  reviewer: string;
}

export interface Settings {
  gameRoot: string;
  backupDir: string;
  retainCount: number;
  port: number;
  autoOpenBrowser: boolean;
  lastOpenedTabs: string;
}

export interface ChangeLogItem {
  ts: string;
  file: FileId;
  section: string;
  field: string;
  oldValue: string;
  newValue: string;
  line: number;
}

export interface CloneOptions {
  /** 是否给克隆段显式写 Image= */
  keepImage: boolean;
  /** 是否保留 UIName= */
  keepUIName: boolean;
  /** 深度克隆武器/弹头/抛射体 */
  deepWeapons: boolean;
  /** 深度克隆精英武器（_P 后缀） */
  eliteWeapons: boolean;
}

export interface CloneRequest {
  base: { file: FileId; name: string };
  newName: string;
  cn: string;
  en: string;
  options: CloneOptions;
  compareWith?: { file: FileId; name: string } | null;
}

export interface ClonePreview {
  newSections: { file: FileId; name: string; type: SectionType; raw: string; line: number }[];
  registration: { file: FileId; registry: string; id: number; line: number; text: string };
  compare: { added: string[]; removed: string[]; changed: { key: string; base: string; compare: string }[] };
  warnings: string[];
  conflicts: string[];
}

export interface ImportInspect {
  path: string;
  exists: boolean;
  fileName: string;
  bytes: number;
  lines: number;
  sections: number;
  sha256: string;
  detectedFile: FileId | null;
  sameAsCurrent: boolean;
  warnings: string[];
}

export interface ApiError {
  code:
    | 'BAD_REQUEST'
    | 'NOT_FOUND'
    | 'CONFLICT'
    | 'STALE_FILE'
    | 'WRITE_DENIED'
    | 'INVALID_INI'
    | 'PORT_IN_USE'
    | 'INTERNAL';
  message: string;
  details?: unknown;
}

export interface ApiOk<T> {
  ok: true;
  data: T;
}

export interface ApiFail {
  ok: false;
  error: ApiError;
}

export type ApiResult<T> = ApiOk<T> | ApiFail;

/* ============================================================
 * 图标工坊（v2.2）：Cameo PCX / CSF 字符串表
 * ============================================================ */

export type IconKind = 'CameoPCX' | 'AltCameoPCX' | 'SidebarPCX';

export type IconFileSource = 'root' | 'resource' | 'both';

export interface IconFile {
  name: string;
  source: IconFileSource;
  bytes: number;
  mtime: string;
  width: number;
  height: number;
  /** 被 ini 引用的次数（按文件名不区分大小写） */
  referenced: number;
}

export interface IconEntry {
  kind: IconKind;
  /** 引用该图标的 ini 文件 */
  file: FileId;
  /** 引用它的段名（artmo ART 段或 rulesmo 超武段） */
  section: string;
  type: SectionType;
  /** 归属注册名（经注册表 / Image= 反查；无则空串） */
  unit: string;
  cn: string;
  en: string;
  uiname: string;
  csfLabel: string;
  csfText: string;
  pcx: string;
  source: 'root' | 'resource' | 'missing';
  exists: boolean;
  width: number;
  height: number;
  bytes: number;
  /** 该 ART 段被哪些单位段通过 Image= 引用（含自身以外的单位） */
  sharedBy: string[];
}

export interface CsfSummary {
  path: string;
  exists: boolean;
  bytes: number;
  sha256: string;
  labels: number;
  strings: number;
  waveBlocks: number;
  language: number;
}

export interface IconCatalog {
  paths: { gameRoot: string; resourceDir: string; csfPath: string; backupDir: string };
  files: IconFile[];
  entries: IconEntry[];
  csf: CsfSummary;
  stats: { files: number; entries: number; referenced: number; missing: number };
  warnings: string[];
}

export interface CsfEntry {
  label: string;
  text: string;
}

export interface CsfSearchResult {
  total: number;
  items: CsfEntry[];
  meta: CsfSummary;
}

export interface IconTargetCurrent {
  cameo: string;
  altCameo: string;
  sidebarPcx: string;
  uiname: string;
  name: string;
  csfLabel: string;
  csfText: string;
  cn: string;
  en: string;
}

export interface IconTargetSuggested {
  pcxFileName: string;
  altPcxFileName: string;
  csfLabel: string;
  labelStrategy: 'new' | 'update';
}

export interface IconTarget {
  found: boolean;
  file: FileId;
  section: string;
  type: SectionType;
  iconMode: 'artmo' | 'sidebar';
  /** artmo 模式下的实际 ART 段名（Image= 或同名段） */
  artSection: string;
  artExists: boolean;
  /** 该 ART 段是否专属（无其它单位引用） */
  artOwn: boolean;
  sharedBy: string[];
  current: IconTargetCurrent;
  suggested: IconTargetSuggested;
  warnings: string[];
}

export interface IconImageData {
  width: number;
  height: number;
  /** 60×48 RGBA 的 base64（不含 data: 前缀） */
  rgbaBase64: string;
}

export interface IconSaveOptions {
  writePcx?: boolean;
  writeCsf?: boolean;
  updateArtmo?: boolean;
  updateRulesmo?: boolean;
  createArtSection?: boolean;
  altCameo?: boolean;
}

export interface IconSaveNames {
  cn?: string;
  en?: string;
  csfLabel?: string;
  labelStrategy?: 'new' | 'update';
}

export interface IconPlanRequest {
  mode: 'replace' | 'register';
  replace?: { pcx: string } | null;
  target?: { file: FileId; section: string } | null;
  image: IconImageData;
  /** 可选：精英化图标（带黄色角标）的 60×48 RGBA；options.altCameo=true 时用于 AltCameoPCX，缺省则复制主图 */
  altImage?: IconImageData | null;
  pcx?: { fileName: string; altFileName?: string } | null;
  names?: IconSaveNames | null;
  options?: IconSaveOptions | null;
  expectedSha?: Partial<Record<'rulesmo' | 'artmo' | 'csf', string>> | null;
}

export interface IconFieldChange {
  key: string;
  oldValue: string;
  newValue: string;
}

export interface IconPlanChanges {
  artmo?: { section: string; create: boolean; fields: IconFieldChange[] };
  rulesmo?: { section: string; fields: IconFieldChange[] };
  csf?: {
    label: string;
    action: 'add' | 'update' | 'unchanged';
    oldText: string;
    newText: string;
    labelStrategy: 'new' | 'update';
  };
}

export interface IconPlan {
  mode: 'replace' | 'register';
  image: { width: number; height: number; colors: number; bytes: number; pngBase64: string; altPngBase64?: string };
  pcx: {
    fileName: string;
    path: string;
    exists: boolean;
    overwrite: boolean;
    altFileName?: string;
    altPath?: string;
    altExists?: boolean;
    altOverwrite?: boolean;
  };
  target?: IconTarget;
  changes: IconPlanChanges;
  backups: string[];
  warnings: string[];
}

export interface IconSaveResult {
  files: FileStat[];
  backups: BackupInfo[];
  pcx: {
    fileName: string;
    path: string;
    bytes: number;
    sha256: string;
    overwritten: boolean;
    alt?: { fileName: string; path: string; bytes: number; sha256: string; overwritten: boolean };
  };
  csf?: { path: string; bytes: number; sha256: string; label: string; action: 'add' | 'update' };
  changes: IconPlanChanges;
  /** v1.10：本次保存登记到「自建内容」的图标记录（含回滚快照，内部使用） */
  createdIcon?: CreatedIconRecord;
  warnings: string[];
}

/* ============================================================
 * v1.10：自建内容（克隆挂载关系 / 成段删除 / 自建图标）
 * ============================================================ */

export interface CreatedSectionRef {
  file: FileId;
  name: string;
}

/** 自建图标删除时用于回滚的现场快照（存 created_icons.snapshot_json，前端不渲染） */
export interface CreatedIconSnapshot {
  /** 图标写入的 ini 字段所在文件/段（artmo 的 ART 段 或 rulesmo 的段） */
  iconFile: FileId;
  iconSection: string;
  /** artmo 模式下该 ART 段是否为本次新建 */
  createdArtSection: boolean;
  artSectionExisted: boolean;
  /** 旧字段值（用于删除时恢复；had* 表示字段原本是否存在） */
  oldCameo: string;
  oldAltCameo: string;
  oldSidebarPcx: string;
  oldImage: string;
  oldUiname: string;
  oldName: string;
  hadCameo: boolean;
  hadAltCameo: boolean;
  hadSidebarPcx: boolean;
  hadImage: boolean;
  hadUiname: boolean;
  hadName: boolean;
  /** CSF 标签原始状态 */
  csfLabel: string;
  csfExisted: boolean;
  csfOldText: string;
  /** 本次图标保存是否写过 CSF（删除时只回滚写过的） */
  csfTouched: boolean;
  /** 图标文件原状态：false 表示是本次新建（删除时移除） */
  pcxExisted: boolean;
  altPcxExisted: boolean;
  /** 本次写盘前的备份文件绝对路径（若存在） */
  pcxBackupPath: string;
  altPcxBackupPath: string;
  csfBackupPath: string;
  /** 目标注册表行（用于追加/移除自建图标关键词） */
  registry: { table: string; name: string } | null;
  /** 标记注释位置（用于删除时移除） */
  markers: { file: FileId; section: string; prefix: string; registry?: { table: string; name: string } | null }[];
}

/** 自建图标（API/页面展示） */
export interface CreatedIcon {
  id: number;
  targetFile: FileId;
  targetSection: string;
  /** artmo 模式（CameoPCX）或 sidebar 模式（SidebarPCX） */
  mode: 'artmo' | 'sidebar';
  /** 具体写入的图标字段 */
  kind: 'CameoPCX' | 'AltCameoPCX' | 'SidebarPCX';
  artSection: string;
  pcx: string;
  altPcx: string;
  cn: string;
  en: string;
  csfLabel: string;
  createdArtSection: boolean;
  createdAt: string;
}

/** 内部：自建图标 + 回滚快照 */
export interface CreatedIconRecord extends CreatedIcon {
  snapshot: CreatedIconSnapshot;
}

/** POST /api/created/delete 请求 */
export interface CreatedDeleteRequest {
  sections?: CreatedSectionRef[];
  iconIds?: number[];
  /** 是否连带删除与选中段有挂载关系的子段（默认 true） */
  cascade?: boolean;
  expectedSha?: Partial<Record<'rulesmo' | 'artmo', string>> | null;
}

/** POST /api/created/delete 结果 */
export interface CreatedDeleteResult {
  files: FileStat[];
  backups: BackupInfo[];
  removedSections: SectionMeta[];
  removedRegistrations: { file: FileId; table: string; name: string; line: number }[];
  removedIcons: CreatedIcon[];
  removedLinks: CreatedLink[];
  warnings: string[];
}

/** GET /api/created 的数据（v1.10 起同时返回自建段与自建图标） */
export interface CreatedPageData {
  items: SectionMeta[];
  icons: CreatedIcon[];
}

/** 会话级：服务器内存中的两个 ini 文档状态（不落盘） */
export interface LoadedFileState {
  file: FileId;
  path: string;
  sha256: string;
  bytes: number;
  lines: number;
  loadedAt: string;
}

/* ------------------------------------------------------------------ *
 * v2.3：字体 / 角标素材（本地导入，公开仓库不附带素材文件）
 * ------------------------------------------------------------------ */

/**
 * 素材种类：
 * - font-en：名称文字用的英文 8px 点阵字体（规范文件名 zpix-8.bdf）；
 * - font-ch：名称文字用的中文 9px 点阵字体（规范文件名 zpix-9.bdf）；
 * - badge：精英单位角标（规范文件名 raiting-sign.png，60×48）。
 */
export type CameoAssetKind = 'font-en' | 'font-ch' | 'badge';

/**
 * 素材来源：
 * - imported：用户通过 POST /api/cameo-assets/import 导入到数据目录；
 * - legacy：开发机本地副本（projectRoot/web/public/...），公开版通常不存在；
 * - missing：两者都没有，前端应提示用户导入。
 */
export type CameoAssetSource = 'imported' | 'legacy' | 'missing';

/** 单个素材的元信息（不包含服务器绝对路径，可安全下发前端） */
export interface CameoAssetInfo {
  kind: CameoAssetKind;
  /** 规范文件名（写入用户目录时使用的名字） */
  fileName: string;
  /** 导入时的原始文件名；legacy/缺失时与 fileName 相同 */
  originalName: string;
  source: Exclude<CameoAssetSource, 'missing'>;
  bytes: number;
  sha256: string;
  /** 导入时间（ISO 8601）；legacy 取文件修改时间 */
  importedAt: string;
  /** 字体为 FONTBOUNDINGBOX 的宽/高；角标为 PNG 固有宽高 */
  width?: number;
  height?: number;
}

/** GET /api/cameo-assets 的数据；也作为导入成功后的返回 */
export interface CameoAssetsStatus {
  /** 三类素材是否全部可用 */
  ready: boolean;
  missing: CameoAssetKind[];
  /** 仍回退到开发机本地副本的种类 */
  legacy: CameoAssetKind[];
  assets: CameoAssetInfo[];
}
