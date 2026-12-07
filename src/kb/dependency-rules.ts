/**
 * dependency-rules.ts —— 「字段 → 目标注册表」依赖规则的唯一定义点
 *
 * 用途（单点定义，构建脚本与运行时共用）：
 * - tools/build-kb.mjs：构建时按规则推导每个 KbField 的 dependencies / 值类型；
 * - 前端 / ReferenceIndex：运行时用同一张表判断「某个字段的值应能在哪个注册表/文件里解析」。
 *
 * 规则表是对 KB-SCHEMA.md §4.2 的具体化。相比文档多做了两点工程化约束（避免误报）：
 * 1) 字段名先精确匹配，再做通配；通配符约定：
 *      `*` = 任意字符（含空），`#` = 一个或多个数字（如 `Weapon#` 匹配 Weapon1/Weapon12，
 *      不匹配 WeaponCount / Weapon1FLH）。匹配不区分大小写、按整个字段名全串匹配。
 * 2) 允许用 `scope` 收窄（unit / weapon / projectile / warhead / sw / particle / art）；
 *    未写 scope 表示所有 scope 都适用。
 *
 * 同一 (fromField, scope) 命中多条规则 = 该字段值可能是「多个候选注册表」之一
 * （如 Spawns 可解析到 AircraftTypes 或 VehicleTypes）。候选按声明顺序为优先序；
 * 解析时逐个候选尝试，命中最多的候选作为 DependencyRef.targetRegistry。
 *
 * 有意不纳入本表的（文件头记录，便于审核时判断）：
 * - `Versus.<护甲名>`：字段名中暗含护甲名，但每个弹头有数百个 Versus.* 键，
 *   作为逐字段依赖会让引用图爆炸；需要时由审核页人工维护。
 * - `Name=`：artmo / rulesmo 段内的 Name= 多为英文显示名而非 CSF label
 *   （CSF 中文名走 `UIName=`），因此只对 UIName 建立 CSF 依赖。
 * - `Locomotor=`：值为 GUID，定义在引擎内建 locomotor 注册表而非本工作区 ini。
 * - `MovementZone` / `Foundation` / `Theater` 等：值来自引擎内建枚举，不是注册表名字。
 *
 * 导出：
 * - `REGISTRY`：目标注册表/资源集合的稳定 id。
 * - `REGISTRY_SOURCES`：每个目标注册表从哪个文件、以何种方式取值（供构建与运行时索引使用）。
 * - `DEPENDENCY_RULES`：DependencyRule[]（写入 kb.json 的 dependencyRules）。
 * - `matchDependencyRules(fromField, scope)`：按字段名/scope 匹配规则（含通配）。
 * - `matchFieldPattern(pattern, field)`：通配匹配（`*` / `#`）。
 * - `capturedFieldTarget(rule, field)`：kind='field' 时从字段名捕获目标名（暂未使用）。
 * - `targetRegistryInfo(id)` / `isExternalTargetRegistry(id)`：目标注册表元信息。
 * - `primaryTargetRegistry(rules)`：候选规则中的首选注册表。
 *
 * 本文件只包含可被 Node 类型擦除的语法。
 */

import type { DependencyKind, DependencyRule, FileId } from '../types.ts';

/** 目标注册表 / 外部资源集合的稳定 id（写入 DependencyRef.targetRegistry） */
export const REGISTRY = {
  building: 'BuildingTypes',
  infantry: 'InfantryTypes',
  vehicle: 'VehicleTypes',
  aircraft: 'AircraftTypes',
  weapon: 'WeaponTypes',
  projectile: 'Projectiles',
  warhead: 'Warheads',
  superWeapon: 'SuperWeaponTypes',
  animation: 'Animations',
  armor: 'ArmorTypes',
  country: 'Countries',
  /** artmo.ini 的段（图像/模型/动画段名） */
  artmo: 'artmo',
  /** rulesmo.ini 的 [Particles] 注册表（粒子名） */
  particles: 'Particles',
  /** rulesmo.ini 的 [ParticleSystems] 注册表（粒子系统名） */
  particleSystems: 'ParticleSystems',
  /** 外部：ra2md.csf 字符串表 */
  csf: 'ra2md.csf',
  /** 外部：soundmo.ini 音效键 */
  sound: 'soundmo.ini',
  /** 外部：缩略图 .pcx 资源（iniviewer\缩略图资源\） */
  pcx: 'PCX',
} as const;

/** 目标注册表的数据来源方式 */
export type RegistrySourceKind = 'registry' | 'sections' | 'mapping' | 'external';

export interface RegistrySource {
  kind: RegistrySourceKind;
  /** 定义该注册表的 ini 文件；external 用 'rulesmo' 占位 */
  file: FileId;
  /** 注册表段名（kind=registry/mapping 时） */
  sectionName: string;
  /** 该注册表条目代表的段类型（供 ReferenceIndex 映射） */
  sectionType: string;
  /** 是否为当前分析的两个 ini 之外的外部资源（无法在构建时解析） */
  external: boolean;
  /** 人类可读说明 */
  note: string;
}

const RULE_SRC = (registry: string, sectionType: string): RegistrySource => ({
  kind: 'registry',
  file: 'rulesmo',
  sectionName: registry,
  sectionType,
  external: false,
  note: `[${registry}] 注册表条目`,
});

const ES = (id: string, note: string): RegistrySource => ({
  kind: 'external',
  file: 'rulesmo',
  sectionName: '',
  sectionType: 'other',
  external: true,
  note,
});

/**
 * 目标注册表 → 数据来源。
 * kind:
 * - registry：ini 里的 `[XxxTypes]` 注册表，条目为 `编号=名字`（也允许名字出现在值里）；
 * - sections：直接取某文件里的段名（artmo 段）；
 * - mapping：`名字=名字` 形式的映射段，键和值都是合法目标名（ArmorTypes）；
 * - external：当前两个 ini 之外（CSF / soundmo / pcx），构建时标记为未解析。
 */
export const REGISTRY_SOURCES: Record<string, RegistrySource> = {
  BuildingTypes: RULE_SRC('BuildingTypes', 'building'),
  InfantryTypes: RULE_SRC('InfantryTypes', 'infantry'),
  VehicleTypes: RULE_SRC('VehicleTypes', 'vehicle'),
  AircraftTypes: RULE_SRC('AircraftTypes', 'aircraft'),
  WeaponTypes: RULE_SRC('WeaponTypes', 'weapon'),
  Projectiles: RULE_SRC('Projectiles', 'projectile'),
  Warheads: RULE_SRC('Warheads', 'warhead'),
  SuperWeaponTypes: RULE_SRC('SuperWeaponTypes', 'superweapon'),
  Animations: RULE_SRC('Animations', 'animation'),
  Countries: RULE_SRC('Countries', 'global'),
  ArmorTypes: {
    kind: 'mapping',
    file: 'rulesmo',
    sectionName: 'ArmorTypes',
    sectionType: 'other',
    external: false,
    note: '[ArmorTypes] 映射段：键与值都是护甲名（别名 → 基础护甲）',
  },
  artmo: {
    kind: 'sections',
    file: 'artmo',
    sectionName: '',
    sectionType: 'art',
    external: false,
    note: 'artmo.ini 中的段名（图像/模型段）',
  },
  Particles: RULE_SRC('Particles', 'animation'),
  ParticleSystems: RULE_SRC('ParticleSystems', 'animation'),
  'ra2md.csf': ES('ra2md.csf', 'ra2md.csf 字符串表（外部文件，构建不校验）'),
  'soundmo.ini': ES('soundmo.ini', 'soundmo.ini 音效键（外部文件，构建不校验）'),
  PCX: ES('PCX', '缩略图 .pcx 文件名（iniviewer\\缩略图资源\\，外部资源）'),
};

/** 目标注册表 id 是否属于当前两个 ini 之外的外部资源 */
export function isExternalTargetRegistry(id: string): boolean {
  const src = REGISTRY_SOURCES[id];
  return !src || src.external === true;
}

/** 取目标注册表元信息；未知注册表返回一个保守的占位（external=false, file=rulesmo） */
export function targetRegistryInfo(id: string): RegistrySource {
  return (
    REGISTRY_SOURCES[id] || {
      kind: 'registry',
      file: 'rulesmo',
      sectionName: id,
      sectionType: 'other',
      external: false,
      note: `未登记的注册表「${id}」`,
    }
  );
}

/** 把 fromField 通配模式编译为正则（`*` 任意字符，`#` 一个或多个数字；整串、忽略大小写） */
const patternCache = new Map<string, RegExp>();

function compilePattern(pattern: string): RegExp {
  const hit = patternCache.get(pattern);
  if (hit) return hit;
  let src = '';
  for (const ch of pattern) {
    if (ch === '*') src += '.*';
    else if (ch === '#') src += '\\d+';
    else src += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  const re = new RegExp(`^${src}$`, 'i');
  patternCache.set(pattern, re);
  return re;
}

/** 字段名是否匹配规则模式（`*` / `#` 通配，整串、忽略大小写） */
export function matchFieldPattern(pattern: string, field: string): boolean {
  return compilePattern(pattern).test(field);
}

/** 模式两端是否带通配符（用于判断规则是否「具体到字段名」） */
export function isExactFieldPattern(pattern: string): boolean {
  return pattern.indexOf('*') < 0 && pattern.indexOf('#') < 0;
}

const R = (
  fromField: string,
  kind: DependencyKind,
  targetRegistry: string,
  evidence: string,
  scope?: string,
): DependencyRule => ({ fromField, ...(scope ? { scope } : {}), kind, targetRegistry, evidence });

/**
 * 规则表（顺序 = 候选优先级；同字段多条目 = 多候选注册表）。
 * 与 KB-SCHEMA.md §4.2 的对应关系逐条写在 evidence 里。
 */
export const DEPENDENCY_RULES: DependencyRule[] = [
  // ── 建造前提 → BuildingTypes ────────────────────────────────────────────
  R('Prerequisite', 'section', REGISTRY.building, '建造前提：逗号分隔的建筑注册名（[BuildingTypes]）', 'unit'),
  R('PrerequisiteOverride', 'section', REGISTRY.building, 'Ares 建造前提覆盖：建筑注册名', 'unit'),
  R('Prerequisite.List*', 'section', REGISTRY.building, 'Ares 前置条件列表字段（Prerequisite.List1 等）：建筑注册名列表', 'unit'),

  // ── 武器 → WeaponTypes ──────────────────────────────────────────────────
  R('Weapon', 'section', REGISTRY.weapon, '武器注册名（[WeaponTypes]）'),
  R('Primary', 'section', REGISTRY.weapon, 'MO 单位段写法：主武器直接填武器注册名（如 Primary=120mm；比 Weapon= / Weapon1= 更常见）', 'unit'),
  R('Secondary', 'section', REGISTRY.weapon, 'MO 单位段写法：副武器直接填武器注册名（如 Secondary=Super120mm）', 'unit'),
  R('ElitePrimary', 'section', REGISTRY.weapon, 'MO 单位段写法：精英主武器直接填武器注册名（如 ElitePrimary=120mmE）', 'unit'),
  R('EliteSecondary', 'section', REGISTRY.weapon, 'MO 单位段写法：精英副武器直接填武器注册名', 'unit'),
  R('PrimaryWeapon', 'section', REGISTRY.weapon, '主武器注册名'),
  R('SecondaryWeapon', 'section', REGISTRY.weapon, '副武器注册名'),
  R('EliteWeapon', 'section', REGISTRY.weapon, '精英武器注册名'),
  R('EliteWeapon#', 'section', REGISTRY.weapon, '编号精英武器槽位（EliteWeapon1..N）：武器注册名', 'unit'),
  R('Weapon#', 'section', REGISTRY.weapon, '编号武器槽位（Weapon1..N）：武器注册名', 'unit'),
  R('DeathWeapon', 'section', REGISTRY.weapon, '死亡武器注册名'),
  R('AirburstWeapon', 'section', REGISTRY.weapon, '空爆武器注册名'),
  R('ShrapnelWeapon', 'section', REGISTRY.weapon, '破片武器注册名'),
  R('OpenTransportWeapon', 'section', REGISTRY.weapon, '载员开火武器注册名'),
  R('OccupyWeapon', 'section', REGISTRY.weapon, '驻军武器注册名'),
  R('EliteOccupyWeapon', 'section', REGISTRY.weapon, '精英驻军武器注册名'),

  // ── 弹头 → Warheads ────────────────────────────────────────────────────
  R('Warhead', 'section', REGISTRY.warhead, '弹头注册名（[Warheads]）', 'weapon'),
  R('*Warhead', 'section', REGISTRY.warhead, '字段名以 Warhead 结尾（SW.Warhead / IvanBomb.Warhead / Missile.EliteWarhead 等）：弹头注册名', 'weapon'),

  // ── 抛射体 → Projectiles ───────────────────────────────────────────────
  R('Projectile', 'section', REGISTRY.projectile, '抛射体注册名（[Projectiles]）', 'weapon'),
  R('*Projectile', 'section', REGISTRY.projectile, '字段名以 Projectile 结尾（NukeProjectile / EMPulseProjectile 等）：抛射体注册名'),

  // ── 图像 / 动画 → artmo 段、[Animations] ────────────────────────────────
  R('Image', 'section', REGISTRY.artmo, '图像/模型：artmo.ini 的 art 段名（KB-SCHEMA §4.2 Image → artmo）'),
  R('*Image', 'section', REGISTRY.artmo, '字段名以 Image 结尾（AlphaImage / WaterImage / SidebarImage 等）：artmo 段名'),
  R('*Anim', 'section', REGISTRY.animation, '字段名以 Anim 结尾（ActiveAnim / IdleAnim / DeathAnim 等）：动画注册名（[Animations]）'),
  R('*Anims', 'section', REGISTRY.animation, '字段名以 Anims 结尾（DebrisAnims 等）：动画注册名列表'),
  R('*Animation', 'section', REGISTRY.animation, '字段名以 Animation 结尾（AttachEffect.Animation / SW.Animation 等）：动画注册名'),
  R('*Animations', 'section', REGISTRY.animation, '字段名以 Animations 结尾：动画注册名列表'),
  R('Explosion', 'section', REGISTRY.animation, '爆炸动画：动画注册名（[Animations]）', 'unit'),
  R('Explosion', 'section', REGISTRY.animation, '爆炸动画：动画注册名（[Animations]）', 'art'),
  R('Particle', 'section', REGISTRY.particleSystems, 'warhead 段 Particle= 指向 [ParticleSystems] 粒子系统注册名（如 PromeLightSys），不是 [Particles] 粒子名；实测 42 处/18 个取值全部命中 ParticleSystems', 'warhead'),
  R('*ParticleSystem', 'section', REGISTRY.particleSystems, '字段名以 ParticleSystem 结尾（AttachedParticleSystem 等）：粒子系统注册名（[ParticleSystems]）', 'unit'),
  R('*ParticleSystems', 'section', REGISTRY.particleSystems, '字段名以 ParticleSystems 结尾（DamageParticleSystems 等）：粒子系统注册名列表', 'unit'),
  R('*Particle', 'section', REGISTRY.particles, '字段名以 Particle 结尾（SpawnsParticle / NextParticle 等）：粒子注册名（[Particles]）'),
  R('*Particles', 'section', REGISTRY.particles, '字段名以 Particles 结尾：粒子注册名列表'),
  R('Cameo*', 'registry', REGISTRY.pcx, '缩略图 .pcx 文件名（外部资源，构建不校验）', 'art'),

  // ── 声音 → soundmo.ini（外部，标记 unresolved 但不阻止）─────────────────
  R('Sound', 'sound', REGISTRY.sound, '音效键：soundmo.ini（外部文件，构建不校验）'),
  R('*Sound', 'sound', REGISTRY.sound, '字段名以 Sound 结尾（DieSound / MoveSound / CrushSound 等）：soundmo.ini 音效键'),
  R('*Sounds', 'sound', REGISTRY.sound, '字段名以 Sounds 结尾：soundmo.ini 音效列表'),
  R('Report', 'sound', REGISTRY.sound, '单位/武器报告音（如 TankDestroyerAttack）：soundmo.ini 音效键'),
  R('Voice*', 'sound', REGISTRY.sound, '语音字段（VoiceSelect / VoiceMove 等）：soundmo.ini 音效键'),

  // ── CSF label → ra2md.csf（外部）────────────────────────────────────────
  R('UIName', 'csf', REGISTRY.csf, 'CSF 标签（NAME:xxx）：ra2md.csf（外部文件，构建不校验）'),
  R('*UIName', 'csf', REGISTRY.csf, '字段名以 UIName 结尾（EnemyUIName 等）：CSF 标签'),

  // ── 所属国家 / 阵营 → [Countries] ───────────────────────────────────────
  R('Owner', 'section', REGISTRY.country, '所属国：国家注册名（[Countries]）'),
  R('RequiredHouses', 'section', REGISTRY.country, '必需国家：国家注册名（[Countries]）'),
  R('ForbiddenHouses', 'section', REGISTRY.country, '禁止国家：国家注册名（[Countries]）'),
  R('SW.RequiredHouses', 'section', REGISTRY.country, 'Ares 超武必需国家：国家注册名'),
  R('SW.ForbiddenHouses', 'section', REGISTRY.country, 'Ares 超武禁止国家：国家注册名'),
  R('FactoryOwners', 'section', REGISTRY.country, '工厂所属国家：国家注册名'),

  // ── 护甲 → [ArmorTypes] ─────────────────────────────────────────────────
  R('Armor', 'registry', REGISTRY.armor, '护甲类型：[ArmorTypes] 中的护甲名（含别名映射）', 'unit'),

  // ── 超级武器 → SuperWeaponTypes ─────────────────────────────────────────
  R('SuperWeapon', 'section', REGISTRY.superWeapon, '超级武器注册名（[SuperWeaponTypes]）', 'unit'),
  R('SuperWeapon#', 'section', REGISTRY.superWeapon, '编号超武槽位（SuperWeapon2 等）：超级武器注册名', 'unit'),
  R('SuperWeapons', 'section', REGISTRY.superWeapon, '超武列表：超级武器注册名', 'unit'),
  R('SW.AuxBuildings', 'section', REGISTRY.building, 'Ares 超武辅助建筑：建筑注册名', 'unit'),
  R('SW.NegBuildings', 'section', REGISTRY.building, 'Ares 超武禁用建筑：建筑注册名', 'unit'),
  R('SW.Designators', 'section', REGISTRY.infantry, 'Ares 超武指示者：步兵注册名', 'unit'),

  // ── 单位列表（子机/免费单位/投送/空投/初始载荷）→ 注册表 ─────────────────
  R('Spawns', 'section', REGISTRY.aircraft, '子机：AircraftTypes 注册名（实测命中率最高）', 'unit'),
  R('Spawns', 'section', REGISTRY.vehicle, '子机候选：VehicleTypes 注册名', 'unit'),
  R('FreeUnit', 'section', REGISTRY.vehicle, '免费附赠单位：VehicleTypes 注册名', 'unit'),
  R('FreeUnit', 'section', REGISTRY.infantry, '免费附赠单位候选：InfantryTypes 注册名', 'unit'),
  R('Deliver.Types', 'section', REGISTRY.vehicle, '超武投送单位：VehicleTypes 注册名', 'sw'),
  R('Deliver.Types', 'section', REGISTRY.infantry, '超武投送单位：InfantryTypes 注册名', 'sw'),
  R('Deliver.Types', 'section', REGISTRY.building, '超武投送单位候选：BuildingTypes 注册名', 'sw'),
  R('ParaDrop*.Types', 'section', REGISTRY.infantry, '空投单位：InfantryTypes 注册名', 'unit'),
  R('ParaDrop*.Types', 'section', REGISTRY.vehicle, '空投单位候选：VehicleTypes 注册名', 'unit'),
  R('InitialPayload.Types', 'section', REGISTRY.vehicle, '初始载荷：VehicleTypes 注册名', 'unit'),
  R('InitialPayload.Types', 'section', REGISTRY.infantry, '初始载荷候选：InfantryTypes 注册名', 'unit'),
  R('DropPod.Types', 'section', REGISTRY.infantry, '空降舱单位：InfantryTypes 注册名', 'unit'),
  R('DropPod.Types', 'section', REGISTRY.vehicle, '空降舱单位候选：VehicleTypes 注册名', 'unit'),
  R('Academy.Types', 'section', REGISTRY.infantry, '学院单位：InfantryTypes 注册名', 'unit'),
  R('Academy.Types', 'section', REGISTRY.vehicle, '学院单位候选：VehicleTypes 注册名', 'unit'),
  R('*Unit', 'section', REGISTRY.vehicle, '字段名以 Unit 结尾（BaseUnit / HarvesterUnit 等）：载具注册名', 'unit'),
  R('*Unit', 'section', REGISTRY.building, '字段名以 Unit 结尾：建筑注册名候选', 'unit'),
];

/** 按字段名 + scope 匹配依赖规则（精确名与通配都会参与，保持声明顺序） */
export function matchDependencyRules(fromField: string, scope?: string): DependencyRule[] {
  const key = (fromField || '').trim();
  if (!key) return [];
  const sc = (scope || '').trim().toLowerCase();
  const out: DependencyRule[] = [];
  for (const rule of DEPENDENCY_RULES) {
    if (rule.scope && rule.scope.toLowerCase() !== sc) continue;
    if (!matchFieldPattern(rule.fromField, key)) continue;
    out.push(rule);
  }
  return out;
}

/** kind='field' 规则：从字段名中捕获目标名（`*` 覆盖的片段；多段通配取第一段） */
export function capturedFieldTarget(rule: DependencyRule, field: string): string {
  const pattern = rule.fromField;
  const star = pattern.indexOf('*');
  if (star < 0) return field;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  if (suffix.indexOf('*') >= 0) return '';
  const name = field.trim();
  if (prefix && suffix) {
    if (!name.toLowerCase().startsWith(prefix.toLowerCase())) return '';
    if (!name.toLowerCase().endsWith(suffix.toLowerCase())) return '';
    return name.slice(prefix.length, name.length - suffix.length);
  }
  if (prefix) return name.toLowerCase().startsWith(prefix.toLowerCase()) ? name.slice(prefix.length) : '';
  return name.toLowerCase().endsWith(suffix.toLowerCase()) ? name.slice(0, name.length - suffix.length) : '';
}

/** 候选规则中的首选目标注册表（第一条规则的 targetRegistry） */
export function primaryTargetRegistry(rules: DependencyRule[]): string {
  return rules.length > 0 ? rules[0].targetRegistry : '';
}

/** 去重后的候选目标注册表（保持声明顺序） */
export function candidateRegistries(rules: DependencyRule[]): string[] {
  const out: string[] = [];
  for (const rule of rules) {
    if (out.indexOf(rule.targetRegistry) < 0) out.push(rule.targetRegistry);
  }
  return out;
}

/** 规则表按目标注册表分组的统计（构建报告用） */
export function ruleCountsByTarget(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const rule of DEPENDENCY_RULES) {
    out[rule.targetRegistry] = (out[rule.targetRegistry] || 0) + 1;
  }
  return out;
}
