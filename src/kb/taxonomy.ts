/**
 * taxonomy.ts —— 段类型 / 字段 scope / 注册表 的单一映射表（kb 模块内部共享）
 *
 * 对齐 v1 extract_kb.py 的口径：
 * - 段类型（SectionType）：building / infantry / vehicle / aircraft / weapon / projectile /
 *   warhead / superweapon / animation / art / global / other。
 * - fields.tsv 的 scope：unit / weapon / projectile / warhead / sw / particle / art / register。
 * - 段类型 → 自动收集 scope：四个单位类→unit；weapon→weapon；projectile→projectile；
 *   warhead→warhead；superweapon→sw；animation/art→art。
 *
 * 本文件只包含可被 Node 类型擦除的语法；无第三方依赖。
 */

import type { SectionType } from '../types.ts';

/** 段类型输出顺序（KB-SCHEMA / v1 SPEC 2.1，构建排序用） */
export const TYPE_ORDER: SectionType[] = [
  'building',
  'infantry',
  'vehicle',
  'aircraft',
  'weapon',
  'projectile',
  'warhead',
  'superweapon',
  'animation',
  'art',
  'global',
  'other',
];

/** 段类型中文名 */
export const TYPE_CN: Record<string, string> = {
  building: '建筑',
  infantry: '步兵',
  vehicle: '载具',
  aircraft: '飞行器',
  weapon: '武器',
  projectile: '抛射体',
  warhead: '弹头',
  superweapon: '超级武器',
  animation: '动画',
  art: '模型',
  global: '全局',
  other: '其他',
};

/** fields.tsv scope 输出顺序 */
export const SCOPE_ORDER = ['unit', 'weapon', 'projectile', 'warhead', 'sw', 'particle', 'art', 'register'];

/** scope 中文名（与 v1 Knowledge.ScopeToCn 一致） */
export const SCOPE_CN: Record<string, string> = {
  unit: '单位 / 建筑',
  weapon: '武器',
  projectile: '抛射体',
  warhead: '弹头',
  sw: '超级武器',
  particle: '粒子',
  art: '动画 / 模型',
  register: '注册表',
};

/** 段类型 → 该段字段所属 scope；global/other 返回空串（不参与字段匹配） */
export const SECTION_TYPE_TO_SCOPE: Record<string, string> = {
  building: 'unit',
  infantry: 'unit',
  vehicle: 'unit',
  aircraft: 'unit',
  weapon: 'weapon',
  projectile: 'projectile',
  warhead: 'warhead',
  superweapon: 'sw',
  animation: 'art',
  art: 'art',
  particle: 'particle',
};

/** 段类型 → 自动收集 scope（v1 TYPE_TO_SCOPE 口径，global/other 不收） */
export const TYPE_TO_SCOPE: Record<string, string> = {
  building: 'unit',
  infantry: 'unit',
  vehicle: 'unit',
  aircraft: 'unit',
  weapon: 'weapon',
  projectile: 'projectile',
  warhead: 'warhead',
  superweapon: 'sw',
  animation: 'art',
  art: 'art',
};

/** 段类型 → fields.tsv scope（v1 Knowledge.PreferredScope） */
export function preferredScope(sectionType: string): string {
  if (!sectionType) return '';
  const t = sectionType.trim().toLowerCase();
  if (t === 'unit') return 'unit';
  return SECTION_TYPE_TO_SCOPE[t] || '';
}

/** 是否 12 种合法段类型之一 */
export function isKnownSectionType(sectionType: string): boolean {
  if (!sectionType) return false;
  return TYPE_ORDER.indexOf(sectionType.trim().toLowerCase() as SectionType) >= 0;
}

/** 是否 8 种合法 scope 之一 */
export function isKnownScope(scope: string): boolean {
  if (!scope) return false;
  return SCOPE_ORDER.indexOf(scope.trim().toLowerCase()) >= 0;
}

/** 规范化为小写段类型；无法识别时返回 'other' */
export function normalizeSectionType(sectionType: string): string {
  const t = (sectionType || '').trim().toLowerCase();
  return isKnownSectionType(t) ? t : 'other';
}

/** rulesmo.ini 的已知全局配置/注册表/阵营段清单（v1 GLOBAL_SECTIONS，共 62 个） */
export const GLOBAL_SECTIONS: string[] = [
  'General', 'JumpjetControls', 'SpecialWeapons', 'GenericPrerequisites',
  'AudioVisual', 'CrateRules', 'Powerups', 'CombatDamage', 'Radiation',
  'ElevationModel', 'WallModel', 'GlobalControls', 'MultiplayerDialogSettings',
  'Maximums', 'AI', 'IQ', 'Easy', 'Normal', 'Difficult', 'MouseCursors',
  'Colors', 'ColorAdd', 'TunnelTypes', 'FatalTunnel', 'BasicTunnel',
  'ArmorTypes',
  'InfantryTypes', 'VehicleTypes', 'AircraftTypes', 'BuildingTypes',
  'TerrainTypes', 'SmudgeTypes', 'OverlayTypes',
  'Animations', 'VoxelAnims', 'Particles', 'ParticleSystems',
  'SuperWeaponTypes', 'Warheads', 'WeaponTypes', 'Projectiles',
  'Sides', 'GDI', 'Nod', 'ThirdSide', 'FourthSide', 'Civilian', 'Mutant',
  'Countries', 'UnitedStates', 'Europeans', 'Pacific', 'USSR', 'Latin',
  'Chinese', 'PsiCorps', 'ScorpionCell', 'Headquaters',
  'Guild1', 'Guild2', 'Guild3', 'Neutral',
];

/** 小写集合，便于 O(1) 判断 */
export const GLOBAL_LOWER: Set<string> = new Set(GLOBAL_SECTIONS.map((s) => s.toLowerCase()));

/**
 * 注册表 → 段类型（v1 REGISTRIES 顺序；先注册者优先）。
 * 也用于「注册名 → 类型」的 live 段分类。
 */
export const REGISTRY_TYPES: [string, SectionType][] = [
  ['InfantryTypes', 'infantry'],
  ['VehicleTypes', 'vehicle'],
  ['BuildingTypes', 'building'],
  ['AircraftTypes', 'aircraft'],
  ['WeaponTypes', 'weapon'],
  ['Projectiles', 'projectile'],
  ['Warheads', 'warhead'],
  ['SuperWeaponTypes', 'superweapon'],
  ['Animations', 'animation'],
  ['VoxelAnims', 'animation'],
  ['Particles', 'animation'],
  ['ParticleSystems', 'animation'],
];

/** 注册表名 → 其条目代表的段类型 */
export function registrySectionType(registry: string): SectionType | 'global' | 'other' {
  const hit = REGISTRY_TYPES.find(([name]) => name === registry);
  if (hit) return hit[1];
  if (registry === 'Countries') return 'global';
  if (registry === 'Animations') return 'animation';
  return 'other';
}
