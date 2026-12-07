/**
 * 心灵终结 INI 快速编辑器 v1.10 —— 前端界面类型镜像
 *
 * 契约来源：src/types.ts（后端）+ docs/API.md。
 * 只镜像界面用到的类型；改动契约需先改 docs/API.md 并通知 Lead。
 *
 * 注意：本文件参与 `stripTypeScriptTypes(mode:'strip')`，只能使用可擦除语法。
 */

/* ============================ 基础枚举 ============================ */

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

export type DependencyKind = 'section' | 'registry' | 'field' | 'csf' | 'sound';

export type ReviewState = 'unreviewed' | 'approved' | 'edited' | 'deferred';

export type RouteName =
  | 'editor'
  | 'created'
  | 'dictionary'
  | 'review'
  | 'stats'
  | 'backup'
  | 'settings'
  | 'clone'
  | 'icons';

/* ============================ 知识库 Schema ============================ */

export interface ValueType {
  kind: ValueTypeKind;
  values?: string[];
  min?: number;
  max?: number;
  itemType?: ValueTypeKind;
  targetRegistry?: string;
  evidence?: string;
}

export interface SourceInfo {
  kind: SourceKind;
  chapter?: string;
  file?: string;
  line?: number;
  detail?: string;
}

export interface Confidence {
  level: ConfidenceLevel;
  score: number;
}

export interface Applicability {
  onlyTypes?: string[];
  excludeTypes?: string[];
  requiresJumpjet?: boolean;
  note?: string;
}

/* ===== v2.1 统一要求模型（非必填 / X类必填 / 依赖性必填 / X类禁填） ===== */

export type BuildableType = 'building' | 'infantry' | 'vehicle' | 'aircraft';

export type RequirementKind = 'none' | 'required' | 'dependency' | 'forbidden';

export interface RequirementDependency {
  field: string;
  condition: 'not-none' | 'exists';
  note?: string;
}

export interface Requirement {
  kind: RequirementKind;
  classes: BuildableType[];
  dependency?: RequirementDependency;
  evidence?: string;
  note?: string;
}

export interface DependencyRef {
  kind: DependencyKind;
  fromField: string;
  targetRegistry?: string;
  resolved: boolean;
  samples?: string[];
  unresolvedCount?: number;
}

export interface ReviewStatus {
  state: ReviewState;
  reviewer?: string;
  reviewedAt?: string;
  note?: string;
}

export interface FieldStats {
  occurrences: number;
  sampleValues: string[];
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
  required: '' | 'always' | 'aircraft' | 'ammo!=none';
  requiredNote: string;
  /** v2.1 统一要求模型 */
  requirement: Requirement;
  dependencies: DependencyRef[];
  review: ReviewStatus;
  stats: FieldStats;
}

export interface DependencyRule {
  fromField: string;
  scope?: string;
  kind: DependencyKind;
  targetRegistry: string;
  evidence: string;
}

/* ============================ 段 / 字段行 ============================ */

export interface CreatedMarker {
  createdAt: string;
  cloneFrom: string;
  cn: string;
  en: string;
}

export interface SectionMeta {
  file: FileId;
  name: string;
  type: SectionType;
  cn: string;
  en: string;
  label: string;
  line: number;
  starred: boolean;
  created: CreatedMarker | null;
}

export interface KeyValue {
  key: string;
  value: string;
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
  desc: string;
  defaultValue: string;
  descFrom: 'tutorial' | 'user' | 'auto' | 'none';
  valueType: ValueType;
  confidence: Confidence;
  source: SourceInfo;
  applicability: Applicability;
  applicabilityState: ApplicabilityState;
  required: boolean;
  requiredNote: string;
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

export interface RefsResult {
  outgoing: RefEdge[];
  incoming: RefEdge[];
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

/* ============================ 搜索 ============================ */

export interface SearchItem {
  meta: SectionMeta;
  matched: string;
}

export interface SearchResult {
  total: number;
  items: SearchItem[];
  limit: number;
  offset: number;
}

/* ============================ 保存 / 预览 ============================ */

/** value 传 null 表示删除该键 */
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

export interface SaveResult {
  files: FileStat[];
  backups: BackupInfo[];
  changeLogRows: number;
  warnings: string[];
}

/* ============================ 文件 / 备份 ============================ */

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

export interface BackupInfo {
  name: string;
  path: string;
  bytes: number;
  mtime: string;
  reason: string;
  file: FileId | null;
}

export interface BackupsResult {
  dir: string;
  retainCount: number;
  total: number;
  items: BackupInfo[];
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

export interface ImportExecuteResult {
  files: FileStat[];
  backup: BackupInfo;
  detectedFile: FileId;
}

export interface RestoreResult {
  files: FileStat[];
  backups: BackupInfo[];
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

export interface ChangeLogResult {
  total: number;
  items: ChangeLogItem[];
}

/* ============================ 克隆 ============================ */

export interface CloneOptions {
  keepImage: boolean;
  keepUIName: boolean;
  deepWeapons: boolean;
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

export interface CloneOptionsData {
  base: SectionMeta;
  suggested: { name: string; cn: string; en: string };
  registry: { file: FileId; name: string; nextId: number };
  deep: { weapons: string[]; projectiles: string[]; warheads: string[]; eliteWeapons: string[] };
  compareCandidates: SectionMeta[];
}

export interface ClonePreview {
  newSections: { file: FileId; name: string; type: SectionType; raw: string; line: number }[];
  registration: { file: FileId; registry: string; id: number; line: number; text: string };
  compare: { added: string[]; removed: string[]; changed: { key: string; base: string; compare: string }[] };
  warnings: string[];
  conflicts: string[];
}

export interface CloneExecuteResult {
  files: FileStat[];
  backups: BackupInfo[];
  created: SectionMeta[];
  registration: { file: FileId; registry: string; id: number; line: number; text: string };
  /** v1.10：克隆自动记录的挂载关系（武器/弹头/抛射体等 → 母段） */
  links: CreatedLink[];
  warnings: string[];
}

/* ============================ 设置 / 元信息 / 统计 ============================ */

export interface Settings {
  gameRoot: string;
  backupDir: string;
  retainCount: number;
  port: number;
  autoOpenBrowser: boolean;
  lastOpenedTabs: string;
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
  tutorialDoc: string;
  officialBackupDir: string;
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

export interface KbStats {
  schemaVersion?: number;
  generatedAt?: string;
  generator?: string;
  fields: number;
  sections: number;
  byScope?: Record<string, number>;
  byValueType?: Record<string, number>;
  byConfidence?: Record<string, number>;
  tutorialDoc?: string;
  officialBackupDir?: string;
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

export interface Meta {
  appVersion: string;
  nodeVersion: string;
  port: number;
  gameRoot: string;
  backupDir: string;
  officialBackupDir: string;
  dataDir: string;
  dbPath: string;
  files: { rulesmo: FileStat; artmo: FileStat };
  kb: { generatedAt: string; fields: number; sections: number; paths: Record<string, string> };
  reviewPending: number;
  warnings: string[];
}

export interface KbFieldsResult {
  total: number;
  items: KbField[];
}

export interface KbFieldDetail {
  field: KbField;
  history: ReviewAuditItem[];
  appliedIn: { file: FileId; section: string; line: number }[];
}

export interface CreatedResult {
  items: SectionMeta[];
  /** v1.10：自建图标记录（图标工坊登记，可成批删除并回滚） */
  icons: CreatedIcon[];
}

/** 「自建内容」手动/自动挂载关系（仅页面分组，不改 ini；v1.10 起克隆会自动写入） */
export interface CreatedLink {
  childFile: FileId;
  childName: string;
  parentFile: FileId;
  parentName: string;
  createdAt: string;
}

export interface CreatedLinksResult {
  items: CreatedLink[];
}

export interface CreatedLinkUpdateResult {
  link: CreatedLink | null;
  removed: boolean;
}

/** v1.10：自建图标（图标工坊登记到「自建内容」的记录） */
export interface CreatedIcon {
  id: number;
  targetFile: FileId;
  targetSection: string;
  mode: 'artmo' | 'sidebar';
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

export interface CreatedSectionRef {
  file: FileId;
  name: string;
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

export interface StarsResult {
  rulesmo: string[];
  artmo: string[];
}

export interface StarUpdateResult {
  file: FileId;
  name: string;
  starred: boolean;
}

export interface ReloadResult {
  files?: unknown;
  sha256?: Record<string, string>;
}

export interface ImportTsvResult {
  applied: number;
  skipped: number;
  errors: string[];
}

export interface ReviewQueueResult {
  total: number;
  items: KbField[];
}

export type ReviewQueueFilter =
  | 'pending'
  | 'low-confidence'
  | 'missing-desc'
  | 'missing-default'
  | 'unknown-type';

/* ============================ API 封装 ============================ */

export type ApiErrorCode =
  | 'BAD_REQUEST'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'STALE_FILE'
  | 'WRITE_DENIED'
  | 'INVALID_INI'
  | 'PORT_IN_USE'
  | 'INTERNAL'
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'BAD_RESPONSE';

export interface ApiErrorShape {
  code: ApiErrorCode;
  message: string;
  details?: unknown;
}

export interface ApiOk<T> {
  ok: true;
  data: T;
}

export interface ApiFail {
  ok: false;
  error: ApiErrorShape;
}

export type ApiResult<T> = ApiOk<T> | ApiFail;

/* ============================ 图标工坊（v2.2，契约见 docs/API.md §10） ============================ */

/** 图标引用来源字段 */
export type IconKind = 'CameoPCX' | 'AltCameoPCX' | 'SidebarPCX';

/** PCX 文件位置（root=游戏根散装，resource=缩略图资源目录） */
export type IconFileSource = 'root' | 'resource' | 'both';

/** 图标文件解析状态 */
export type IconEntrySource = 'root' | 'resource' | 'missing';

export type IconLabelStrategy = 'new' | 'update';

export type IconSaveMode = 'replace' | 'register';

export interface IconPaths {
  gameRoot: string;
  resourceDir: string;
  csfPath: string;
  backupDir: string;
}

export interface IconFile {
  name: string;
  source: IconFileSource;
  bytes: number;
  mtime: string;
  width: number;
  height: number;
  referenced: number;
}

export interface IconEntry {
  kind: IconKind;
  file: FileId;
  section: string;
  type: SectionType;
  /** 经注册表 / Image= 反查的注册名，无则空串 */
  unit: string;
  cn: string;
  en: string;
  uiname: string;
  csfLabel: string;
  csfText: string;
  pcx: string;
  source: IconEntrySource;
  exists: boolean;
  width: number;
  height: number;
  bytes: number;
  /** 引用该 ART 段（Image=）的单位段名 */
  sharedBy: string[];
}

export interface IconCsfMeta {
  path: string;
  exists: boolean;
  bytes: number;
  sha256: string;
  labels: number;
  strings: number;
  waveBlocks: number;
  language?: string | number;
}

export interface IconStats {
  files: number;
  entries: number;
  referenced: number;
  missing: number;
}

export interface IconCatalog {
  paths: IconPaths;
  files: IconFile[];
  entries: IconEntry[];
  csf: IconCsfMeta;
  stats: IconStats;
}

export interface IconCsfItem {
  label: string;
  text: string;
}

export interface IconCsfResult {
  total: number;
  items: IconCsfItem[];
  meta: IconCsfMeta;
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
  labelStrategy: IconLabelStrategy;
}

export interface IconTarget {
  found: boolean;
  file: 'rulesmo';
  section: string;
  type: SectionType;
  iconMode: 'artmo' | 'sidebar';
  artSection: string;
  artExists: boolean;
  /** ART 段是否专属（被多个单位 Image= 引用时为 false） */
  artOwn: boolean;
  sharedBy: string[];
  current: IconTargetCurrent;
  suggested: IconTargetSuggested;
  warnings: string[];
}

/** 前端缩放/像素化后的 60×48 RGBA（base64，无 data: 前缀） */
export interface IconImagePayload {
  width: number;
  height: number;
  rgbaBase64: string;
}

export interface IconOptionsPayload {
  writePcx?: boolean;
  writeCsf?: boolean;
  updateArtmo?: boolean;
  updateRulesmo?: boolean;
  createArtSection?: boolean;
  altCameo?: boolean;
}

export interface IconNamesPayload {
  cn?: string;
  en?: string;
  csfLabel?: string;
  labelStrategy?: IconLabelStrategy;
}

export interface IconPreviewRequest {
  mode: IconSaveMode;
  replace?: { pcx: string };
  target?: { file: 'rulesmo'; section: string };
  image: IconImagePayload;
  /** 精英图（文字 + 角标）RGBA；仅注册模式勾选精英角标时提交；不传则后端复制主图 */
  altImage?: IconImagePayload | null;
  pcx?: { fileName: string };
  names?: IconNamesPayload;
  options?: IconOptionsPayload;
  expectedSha?: { rulesmo?: string; artmo?: string; csf?: string };
}

export interface IconPlanImage {
  width: number;
  height: number;
  colors: number;
  bytes: number;
  /** 量化后 60×48 ×6 的预览 PNG（base64，无 data: 前缀） */
  pngBase64: string;
  /** 精英图（AltCameo）量化预览 PNG；勾选精英角标时由后端返回 */
  altPngBase64?: string;
}

export interface IconPlanFieldChange {
  key: string;
  oldValue: string;
  newValue: string;
}

export interface IconPlanArtmo {
  section: string;
  create: boolean;
  fields: IconPlanFieldChange[];
}

export interface IconPlanRulesmo {
  section: string;
  fields: IconPlanFieldChange[];
}

export interface IconPlanCsf {
  label: string;
  action: 'add' | 'update' | 'unchanged';
  oldText: string;
  newText: string;
  labelStrategy: IconLabelStrategy;
}

export interface IconPlanChanges {
  artmo?: IconPlanArtmo;
  rulesmo?: IconPlanRulesmo;
  csf?: IconPlanCsf;
}

export interface IconPcxPlan {
  fileName: string;
  path: string;
  exists: boolean;
  overwrite: boolean;
  /** AltCameo（精英图标）PCX 计划；仅勾选精英角标时由后端返回 */
  altFileName?: string;
  altPath?: string;
  altExists?: boolean;
  altOverwrite?: boolean;
}

export interface IconPlan {
  mode: IconSaveMode;
  image: IconPlanImage;
  pcx: IconPcxPlan;
  target?: IconTarget;
  changes: IconPlanChanges;
  /** 将备份的文件（绝对路径） */
  backups: string[];
  warnings: string[];
}

export interface IconPcxSavedAlt {
  fileName: string;
  path: string;
  bytes: number;
  sha256: string;
  overwritten: boolean;
}

export interface IconPcxSaved {
  fileName: string;
  path: string;
  bytes: number;
  sha256: string;
  overwritten: boolean;
  /** 精英图标（AltCameoPCX）写入结果；仅勾选精英角标时返回 */
  alt?: IconPcxSavedAlt;
}

export interface IconCsfSaved {
  path: string;
  bytes: number;
  sha256: string;
  label: string;
  action: 'add' | 'update';
}

export interface IconSaveResult {
  files: FileStat[];
  backups: BackupInfo[];
  pcx: IconPcxSaved;
  csf?: IconCsfSaved;
  changes: IconPlanChanges;
  /** v1.10：本次保存登记到「自建内容」的图标记录（后端另含内部回滚快照，前端忽略） */
  createdIcon?: CreatedIcon;
  warnings: string[];
}

/* ============================ 字体与角标素材（v2.2.3） ============================ */

/** 需由用户在本机导入的点阵字体/角标素材种类（不随公开仓库分发） */
export type CameoAssetKind = 'font-en' | 'font-ch' | 'badge';

/** 素材来源：imported = 通过「字体与角标素材」面板导入；legacy = 开发机 web/public 旧副本 */
export type CameoAssetSource = 'imported' | 'legacy';

export interface CameoAssetInfo {
  kind: CameoAssetKind;
  /** 落盘文件名（后端保存用） */
  fileName: string;
  /** 导入时的原始文件名 */
  originalName: string;
  source: CameoAssetSource;
  bytes: number;
  sha256: string;
  /** 导入时间（ISO）；legacy 副本可能为空 */
  importedAt?: string;
  /** 图片类素材（badge）尺寸 */
  width?: number;
  height?: number;
}

export interface CameoAssetsStatus {
  /** 三类素材是否都已可用 */
  ready: boolean;
  /** 缺失的素材种类 */
  missing: string[];
  /** 检测到的开发机本地旧副本（未随仓库分发） */
  legacy: string[];
  assets: CameoAssetInfo[];
}

export interface CameoAssetImportRequest {
  kind: CameoAssetKind;
  fileName: string;
  /** 文件内容 base64（不含 data: 前缀） */
  dataBase64: string;
}

/* ============================ 前端本地状态补充 ============================ */

/** 编辑器中一个待保存的字段变更（前端 pending，不落盘） */
export interface PendingEdit {
  key: string;
  /** null = 删除该键 */
  value: string | null;
  /** 变更前的原始值；null 表示该段原本没有此键 */
  original: string | null;
}

/** 字段表排序方向 */
export interface SortState {
  key: string;
  dir: 1 | -1 | 0;
}

/** 界面记忆（PUT /api/ui-state 的 payload） */
export interface UiState {
  route?: RouteName;
  theme?: 'dark' | 'light';
  sidebarWidth?: number;
  search?: { q?: string; types?: SectionType[]; starredOnly?: boolean };
  editorTabs?: { file: FileId; name: string }[];
  activeTabId?: string | null;
  reviewFilter?: ReviewQueueFilter;
  dictionary?: {
    q?: string;
    scope?: string;
    type?: string;
    confidence?: string;
    review?: string;
    sort?: string;
  };
  backupFile?: FileId;
  [key: string]: unknown;
}
