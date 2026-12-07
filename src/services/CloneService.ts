/**
 * CloneService —— 克隆计划 / 预览 / 执行（backend-ini 作用域）
 *
 * 功能（对齐 v1.07 CloneEngine.cs 与 docs/API.md §4）：
 * - 新注册名校验：非空、≤31 字符、正则 ^[A-Za-z0-9_.-]+$、不与现有段名/注册名冲突；
 * - 注册表插入：找到基础段所属注册表（如 VehicleTypes），编号 = 现有最大 + 1；
 * - 段复制：按需剔除 Image= / UIName=，克隆自建段时不复制旧标记注释；
 * - 深度克隆：Weapon/EliteWeapon 等字段指向的武器段整段复制，并递归复制其
 *   Projectile/Warhead 子段（改名 <原名>M<序号>，与 v1 一致），回写引用；
 * - 标记注释：段内写 创建于/克隆自/中文名/英文名；单位注册行写 中文名/英文名（或克隆自）；
 * - 对比差异：compareWith 时给出 added / removed / changed。
 *
 * 执行（execute）复用 EditService 的保存流程：sha256 校验 → 自动备份 → 原子写回 → 变更日志。
 */
import type {
  BackupInfo,
  CloneOptions,
  ClonePreview,
  CloneRequest,
  CreatedLink,
  CreatedMarker,
  FileId,
  FileStat,
  SectionMeta,
  SectionType,
} from '../types.ts';
import { EDITOR_MARKER, IniDocument, replaceKeyValue, splitKeyValue } from '../ini/document.ts';
import { ServiceError, toServiceError } from '../ini/errors.ts';
import type { BackupService } from './BackupService.ts';
import type { ChangeLog } from './ChangeLog.ts';
import type { FileStore } from './FileStore.ts';
import type { SectionIndex } from './SectionIndex.ts';
import { persistDirtyDocuments } from './persistence.ts';
import { formatDateTime } from './utils.ts';

/** 新注册名规则（docs/API.md §4） */
const NEW_NAME_RE = /^[A-Za-z0-9_.-]+$/;
const NEW_NAME_MAX = 31;
/** 深度克隆改名最大长度（v1 MakeUniqueName 约定） */
const CLONE_SECTION_NAME_MAX = 24;
/** 武器字段：Primary / Secondary / ElitePrimary / EliteSecondary / Weapon1.. / EliteWeapon1.. */
const WEAPON_KEY_RE = /^(Primary|Secondary|ElitePrimary|EliteSecondary|Weapon\d+|EliteWeapon\d+)$/i;
const ELITE_WEAPON_KEY_RE = /^(ElitePrimary|EliteSecondary|EliteWeapon\d+)$/i;

export interface CloneServiceOptions {
  store: FileStore;
  backup: BackupService | null;
  changeLog?: ChangeLog | null;
  /** 段索引（提供中文名/英文名/类型/对比候选；可选） */
  sectionIndex?: SectionIndex | null;
  /** 时间源（测试可注入固定时间） */
  now?: () => Date;
}

/** 计划中的一个待追加段 */
export interface ClonePlanSection {
  name: string;
  registryTable: string;
  /** 含 [段头] 的完整段文本（CRLF） */
  text: string;
  type: SectionType;
  /** 克隆来源段名（写标记/对比用） */
  cloneFrom: string;
}

/** 计划中的一个注册行 */
export interface ClonePlanRegistration {
  table: string;
  name: string;
  comment: string | null;
}

/** 克隆计划（不落盘；preview 与 execute 共用） */
export interface ClonePlan {
  baseFile: FileId;
  baseName: string;
  newName: string;
  cn: string;
  en: string;
  registryTable: string;
  registryNumber: number;
  stamp: string;
  unitType: SectionType;
  unitSection: ClonePlanSection;
  extraSections: ClonePlanSection[];
  registrations: ClonePlanRegistration[];
  /** 自动记录的挂载关系：克隆出的武器/弹头/抛射体等 → 引用它的母段 */
  links: CreatedLink[];
  warnings: string[];
  conflicts: string[];
}

/** GET /api/clone/options/:file/:name 的数据 */
export interface CloneOptionsView {
  base: SectionMeta;
  suggested: { name: string; cn: string; en: string };
  registry: { file: FileId; name: string; nextId: number };
  deep: { weapons: string[]; projectiles: string[]; warheads: string[]; eliteWeapons: string[] };
  compareCandidates: SectionMeta[];
}

/** POST /api/clone/execute 的数据 */
export interface CloneExecuteResult {
  files: FileStat[];
  backups: BackupInfo[];
  created: SectionMeta[];
  registration: { file: FileId; registry: string; id: number; line: number; text: string };
  /** 本次克隆自动记录的挂载关系（供 app 层写入 created_links） */
  links: CreatedLink[];
  warnings: string[];
}

export class CloneService {
  private readonly store: FileStore;
  private readonly backup: BackupService | null;
  private readonly changeLog: ChangeLog | null;
  private readonly sectionIndex: SectionIndex | null;
  private readonly now: () => Date;

  constructor(options: CloneServiceOptions) {
    if (!options || !options.store) throw new ServiceError('BAD_REQUEST', 'CloneService 需要 FileStore');
    this.store = options.store;
    this.backup = options.backup ?? null;
    this.changeLog = options.changeLog ?? null;
    this.sectionIndex = options.sectionIndex ?? null;
    this.now = options.now == null ? () => new Date() : options.now;
  }

  // ---------------------------------------------------------------- 选项 / 建议

  /** 克隆选项页数据：基础段信息、建议名、注册表下一个编号、深度克隆清单、对比候选 */
  getOptions(file: FileId, name: string, compareLimit = 100): CloneOptionsView {
    const rules = this.requireRules();
    const base = this.resolveSectionMeta(file, name);
    if (base == null) throw new ServiceError('NOT_FOUND', `段不存在：[${name}]`);
    if (file !== 'rulesmo') {
      throw new ServiceError('BAD_REQUEST', 'artmo 中的段落没有注册表，不支持克隆');
    }
    const sec = rules.findSection(base.name);
    if (sec == null) throw new ServiceError('NOT_FOUND', `段不存在：[${name}]`);
    const registry = rules.findRegistryTable(base.name);
    if (registry == null) {
      throw new ServiceError('BAD_REQUEST', `段 [${base.name}] 不在任何注册表中，无法克隆`);
    }
    const deep = this.collectDeepDependencies(sec);
    const candidates = this.compareCandidates(registry, base.name, compareLimit);
    return {
      base,
      suggested: {
        name: this.suggestNewName(base.name, rules),
        cn: base.cn.length > 0 ? `${base.cn}（副本）` : '',
        en: base.en.length > 0 ? `${base.en} Copy` : '',
      },
      registry: { file: 'rulesmo', name: registry, nextId: rules.maxRegistrationNumber(registry) + 1 },
      deep,
      compareCandidates: candidates,
    };
  }

  // ---------------------------------------------------------------- 预览

  /** 预览克隆：只读计算，返回新增段/注册行/差异（不修改文档） */
  preview(request: CloneRequest): ClonePreview {
    const plan = this.buildPlan(request);
    const rules = this.requireRules();
    const previewSections: ClonePreview['newSections'] = [];
    let predictedLine = rules.lineCount;
    let lastNonEmpty = rules.lines.length > 0 && rules.lines[rules.lines.length - 1].trim().length > 0;
    const sections = [plan.unitSection, ...plan.extraSections];
    for (const section of sections) {
      predictedLine = predictedLine + (lastNonEmpty ? 1 : 0) + 1;
      previewSections.push({ file: 'rulesmo', name: section.name, type: section.type, raw: section.text, line: predictedLine });
      const bodyCount = section.text.split('\r\n').length - 1;
      predictedLine += bodyCount;
      lastNonEmpty = true;
    }
    // 新段追加到 EOF 之后，注册行会插入到各注册表（都位于 EOF 之前），
    // 每条注册行都会把新段整体向下推 1 行 —— preview 行号据此修正（execute 后行号才是最终值）
    const registrationShift = plan.registrations.length;
    for (const section of previewSections) section.line += registrationShift;
    const registrationLine = rules.getRegistrationInsertIndex(plan.registryTable) + 1;
    const registrationText = this.registrationText(plan.registryNumber, plan.newName, plan.registrations[0]?.comment ?? null);
    const compare = this.compareForRequest(request);
    return {
      newSections: previewSections,
      registration: {
        file: 'rulesmo',
        registry: plan.registryTable,
        id: plan.registryNumber,
        line: registrationLine,
        text: registrationText,
      },
      compare,
      warnings: plan.warnings,
      conflicts: plan.conflicts,
    };
  }

  // ---------------------------------------------------------------- 执行

  /** 执行克隆：应用计划 → sha256 校验 → 备份 → 原子写回 → 变更日志 → 重建索引 */
  execute(request: CloneRequest, expectedSha?: Partial<Record<FileId, string>> | null): CloneExecuteResult {
    const plan = this.buildPlan(request);
    if (plan.conflicts.length > 0) {
      throw new ServiceError('CONFLICT', plan.conflicts[0], { conflicts: plan.conflicts });
    }
    const rules = this.requireRules();
    const affected: FileId[] = ['rulesmo'];
    try {
      rules.appendSectionText(plan.unitSection.text);
      for (const extra of plan.extraSections) rules.appendSectionText(extra.text);
      const registrationIds = new Map<string, number>();
      for (const registration of plan.registrations) {
        const id = rules.appendRegistration(registration.table, registration.name, registration.comment);
        registrationIds.set(`${registration.table}\u0001${registration.name.toLowerCase()}`, id);
      }
      plan.registryNumber = registrationIds.get(`${plan.registryTable}\u0001${plan.newName.toLowerCase()}`) ?? plan.registryNumber;
    } catch (err) {
      this.store.reload();
      throw toServiceError(err, 'BAD_REQUEST');
    }

    let persist;
    try {
      persist = persistDirtyDocuments(affected, {
        store: this.store,
        backup: this.backup,
        changeLog: this.changeLog,
        expectedSha: expectedSha ?? null,
        backupReason: '克隆',
      });
    } catch (err) {
      this.store.reload();
      throw toServiceError(err);
    }

    const created: SectionMeta[] = [];
    for (const section of [plan.unitSection, ...plan.extraSections]) {
      const sec = this.requireRules().findSection(section.name);
      if (sec == null) continue;
      const isUnit = section.name.toLowerCase() === plan.newName.toLowerCase();
      const marker: CreatedMarker = {
        createdAt: plan.stamp,
        cloneFrom: section.cloneFrom,
        cn: isUnit ? plan.cn : '',
        en: isUnit ? plan.en : '',
      };
      created.push({
        file: 'rulesmo',
        name: section.name,
        type: section.type,
        cn: marker.cn,
        en: marker.en,
        label: '',
        line: sec.headerIndex + 1,
        starred: false,
        created: marker,
      });
    }
    const finalLine = this.requireRules().getRegistrationLine(plan.registryTable, plan.newName);
    const registration = {
      file: 'rulesmo' as FileId,
      registry: plan.registryTable,
      id: plan.registryNumber,
      line: finalLine > 0 ? finalLine : rules.getRegistrationInsertIndex(plan.registryTable) + 1,
      text: this.registrationText(plan.registryNumber, plan.newName, plan.registrations[0]?.comment ?? null),
    };
    return {
      files: persist.files,
      backups: persist.backups,
      created,
      registration,
      links: plan.links,
      warnings: [...plan.warnings, ...persist.warnings],
    };
  }

  // ---------------------------------------------------------------- 计划构建

  /** 构建克隆计划（只读；名称非法/段不存在/注册表缺失时抛 ServiceError） */
  buildPlan(request: CloneRequest): ClonePlan {
    if (!request || !request.base) throw new ServiceError('BAD_REQUEST', '缺少克隆基础段');
    const rules = this.requireRules();
    const art = this.store.doc('artmo');
    const baseFile = request.base.file;
    if (baseFile !== 'rulesmo') {
      throw new ServiceError('BAD_REQUEST', '只支持克隆 rulesmo 中已注册的段（artmo 段没有注册表）');
    }
    const baseName = (request.base.name ?? '').trim();
    if (baseName.length === 0) throw new ServiceError('BAD_REQUEST', '基础段名不能为空');
    const baseSec = rules.findSection(baseName);
    if (baseSec == null) throw new ServiceError('NOT_FOUND', `基础段不存在：[${baseName}]`);
    const newName = (request.newName ?? '').trim();
    this.validateNewName(newName);
    if (this.isNameInUse(newName, baseSec.name)) {
      throw new ServiceError('CONFLICT', `名称已被占用（段名或注册名）：[${newName}]`);
    }
    const registryTable = rules.findRegistryTable(baseSec.name);
    if (registryTable == null) {
      throw new ServiceError('BAD_REQUEST', `基础段 [${baseSec.name}] 不在任何注册表中，无法克隆`);
    }
    const options: CloneOptions = {
      keepImage: request.options?.keepImage !== false,
      keepUIName: request.options?.keepUIName !== false,
      deepWeapons: request.options?.deepWeapons === true,
      eliteWeapons: request.options?.eliteWeapons === true,
    };
    const cn = sanitizeNameText(request.cn);
    const en = sanitizeNameText(request.en);
    const stamp = formatDateTime(this.now());
    const warnings: string[] = [];
    const conflicts: string[] = [];
    if (!rules.isUtf8Text) {
      warnings.push('rulesmo.ini 不是 UTF-8 编码，中文标记注释可能无法正确写入');
    }
    if (/[_.-]P$/i.test(newName)) {
      warnings.push('新注册名以 P 结尾（如 _P），Ares 中通常表示精英武器，建议换名以免混淆');
    }

    // 1) 复制段正文（剔除旧标记 / 可选剔除 UIName、Image）
    const body: string[] = [];
    let hasImage = false;
    for (const line of baseSec.lines) {
      if (isEditorMarker(line.raw)) continue;
      const key = line.key;
      if (key != null && key.toLowerCase() === 'uiname' && !options.keepUIName) continue;
      if (key != null && key.toLowerCase() === 'image') {
        hasImage = true;
        if (!options.keepImage) continue;
      }
      body.push(line.raw);
    }

    // 2) 深度克隆武器 / 弹头 / 抛射体
    const reserved = new Set<string>([newName.toLowerCase()]);
    const renameMap = new Map<string, string>();
    const extraSections: ClonePlanSection[] = [];
    if (options.deepWeapons) {
      let seq = 0;
      for (const line of baseSec.keyLines) {
        const key = line.key as string;
        if (!WEAPON_KEY_RE.test(key)) continue;
        if (!options.eliteWeapons && ELITE_WEAPON_KEY_RE.test(key)) continue;
        const weaponName = splitKeyValue(line.raw).value;
        if (weaponName.length === 0 || weaponName.toLowerCase() === 'none') continue;
        const lower = weaponName.toLowerCase();
        if (renameMap.has(lower)) continue;
        seq += 1;
        this.cloneSectionAndChildren(weaponName, 'weapon', seq, stamp, reserved, renameMap, extraSections, warnings);
      }
    }

    // 3) Image= 处理：未显式写且 artmo 有同名段时补 Image=<基础段名>（与 v1 SetImage 一致）
    let imageValue: string | null = null;
    if (options.keepImage && !hasImage) {
      if (art != null && art.hasSection(baseSec.name)) imageValue = baseSec.name;
      else warnings.push(`artmo.ini 中找不到同名段 [${baseSec.name}]，未自动补 Image=，请手动指定模型`);
    }

    // 4) 回写正文中的 Image / 武器引用
    const outBody: string[] = [];
    for (const raw of body) {
      const parsedKey = parseRawKey(raw);
      if (parsedKey != null && parsedKey.toLowerCase() === 'image' && imageValue != null) {
        outBody.push(replaceKeyValue(raw, imageValue));
        continue;
      }
      if (parsedKey != null && WEAPON_KEY_RE.test(parsedKey)) {
        const oldValue = splitKeyValue(raw).value;
        const mapped = renameMap.get(oldValue.toLowerCase());
        if (mapped != null && mapped !== oldValue) {
          outBody.push(replaceKeyValue(raw, mapped));
          continue;
        }
      }
      outBody.push(raw);
    }
    if (imageValue != null && !hasImage) outBody.push('Image=' + imageValue);
    trimTrailingEmpty(outBody);

    // 5) 单位段文本（段头 + 标记注释 + 正文）
    const unitType = this.typeOfSection('rulesmo', baseSec.name);
    const unitLines: string[] = [`[${newName}]`];
    unitLines.push(`; ${EDITOR_MARKER} 创建于：${stamp}`);
    unitLines.push(`; ${EDITOR_MARKER} 克隆自：${baseSec.name}`);
    if (cn.length > 0) unitLines.push(`; ${EDITOR_MARKER} 中文名：${cn}`);
    if (en.length > 0) unitLines.push(`; ${EDITOR_MARKER} 英文名：${en}`);
    unitLines.push(...outBody);
    const unitSection: ClonePlanSection = {
      name: newName,
      registryTable,
      text: unitLines.join('\r\n'),
      type: unitType,
      cloneFrom: baseSec.name,
    };

    // 6) 注册行：单位行带标记注释，深度克隆段注册行不带注释（与 v1 一致）
    const unitComment = this.registrationComment(baseSec.name, cn, en);
    const registrations: ClonePlanRegistration[] = [
      { table: registryTable, name: newName, comment: unitComment },
    ];
    for (const extra of extraSections) {
      registrations.push({ table: extra.registryTable, name: extra.name, comment: null });
    }

    return {
      baseFile,
      baseName: baseSec.name,
      newName,
      cn,
      en,
      registryTable,
      registryNumber: rules.maxRegistrationNumber(registryTable) + 1,
      stamp,
      unitType,
      unitSection,
      extraSections,
      registrations,
      links: this.buildLinks(unitSection, extraSections, stamp),
      warnings,
      conflicts,
    };
  }

  /**
   * 从克隆计划文本推导「子段 → 母段」挂载关系（v1.10 自动记录）。
   * 兼容共享子段：同一子段只保留第一条父段关系（与 created_links 主键一致）。
   */
  private buildLinks(unitSection: ClonePlanSection, extraSections: ClonePlanSection[], stamp: string): CreatedLink[] {
    const created = [unitSection, ...extraSections];
    const byName = new Map<string, ClonePlanSection>();
    for (const section of created) byName.set(section.name.toLowerCase(), section);
    const links = new Map<string, CreatedLink>();
    const add = (child: string, parent: string): void => {
      const childKey = child.toLowerCase();
      if (!byName.has(childKey)) return;
      const key = childKey;
      if (links.has(key)) return;
      links.set(key, { childFile: 'rulesmo', childName: child, parentFile: 'rulesmo', parentName: parent, createdAt: stamp });
    };
    const scan = (section: ClonePlanSection): void => {
      for (const raw of section.text.split('\r\n').slice(1)) {
        const line = raw.trim();
        if (!line || line.startsWith(';') || line.startsWith('[')) continue;
        const parts = splitKeyValue(raw);
        if (!parts || parts.value.length === 0) continue;
        const child = parts.value.trim();
        if (child.length === 0 || child.toLowerCase() === 'none') continue;
        add(child, section.name);
      }
    };
    for (const section of extraSections) scan(section);
    scan(unitSection);
    return [...links.values()];
  }

  // ---------------------------------------------------------------- 深度克隆

  /**
   * 克隆一个段及其子引用（武器 → Projectile/Warhead）。
   * 结果追加到 extraSections，返回新段名；被引用段不存在时保留原引用并记 warning。
   */
  private cloneSectionAndChildren(
    origName: string,
    kind: 'weapon' | 'projectile' | 'warhead',
    seq: number,
    stamp: string,
    reserved: Set<string>,
    renameMap: Map<string, string>,
    out: ClonePlanSection[],
    warnings: string[],
  ): string {
    const rules = this.requireRules();
    const lower = origName.toLowerCase();
    const mapped = renameMap.get(lower);
    if (mapped != null) return mapped;
    const sec = rules.findSection(origName);
    if (sec == null) {
      renameMap.set(lower, origName);
      warnings.push(`引用的${kindLabel(kind)}段 [${origName}] 未找到，引用保持原值`);
      return origName;
    }
    const newName = this.makeUniqueName(`${origName}M${seq}`, reserved);
    reserved.add(newName.toLowerCase());
    renameMap.set(lower, newName);

    const outLines: string[] = [];
    const childPositions: number[] = [];
    const childNames: string[] = [];
    const childKinds: ('projectile' | 'warhead')[] = [];
    for (const line of sec.lines) {
      if (isEditorMarker(line.raw)) continue;
      if (kind === 'weapon' && line.key != null) {
        const key = (line.key as string).toLowerCase();
        if (key === 'projectile' || key === 'eliteprojectile') {
          const childName = splitKeyValue(line.raw).value;
          if (childName.length > 0 && childName.toLowerCase() !== 'none') {
            childPositions.push(outLines.length);
            childNames.push(childName);
            childKinds.push('projectile');
          }
        } else if (key === 'warhead' || key === 'elitewarhead') {
          const childName = splitKeyValue(line.raw).value;
          if (childName.length > 0 && childName.toLowerCase() !== 'none') {
            childPositions.push(outLines.length);
            childNames.push(childName);
            childKinds.push('warhead');
          }
        }
      }
      outLines.push(line.raw);
    }
    for (let i = 0; i < childNames.length; i++) {
      const childOrig = childNames[i];
      const before = renameMap.get(childOrig.toLowerCase());
      const childNew = before ?? this.cloneSectionAndChildren(childOrig, childKinds[i], seq, stamp, reserved, renameMap, out, warnings);
      if (childNew !== childOrig) {
        const pos = childPositions[i];
        outLines[pos] = replaceKeyValue(outLines[pos], childNew);
      }
    }

    const text = [
      `[${newName}]`,
      `; ${EDITOR_MARKER} 创建于：${stamp}`,
      `; ${EDITOR_MARKER} 克隆自：${sec.name}`,
      ...trimTrailingEmpty(outLines),
    ].join('\r\n');
    const registryTable = rules.findRegistryTable(sec.name) ?? defaultTableFor(kind);
    out.push({
      name: newName,
      registryTable,
      text,
      type: kind === 'weapon' ? 'weapon' : kind,
      cloneFrom: sec.name,
    });
    return newName;
  }

  // ---------------------------------------------------------------- 工具

  private requireRules(): IniDocument {
    const rules = this.store.doc('rulesmo');
    if (rules == null) throw new ServiceError('NOT_FOUND', 'rulesmo.ini 尚未加载');
    return rules;
  }

  /** 深度依赖清单（供克隆选项页展示） */
  private collectDeepDependencies(sec: { keyLines: { key: string | null; raw: string }[] }): CloneOptionsView['deep'] {
    const rules = this.requireRules();
    const weapons: string[] = [];
    const eliteWeapons: string[] = [];
    const projectiles: string[] = [];
    const warheads: string[] = [];
    const seenWeapon = new Set<string>();
    const seenProjectile = new Set<string>();
    const seenWarhead = new Set<string>();
    const pushUnique = (list: string[], seen: Set<string>, value: string): void => {
      const lower = value.toLowerCase();
      if (value.length === 0 || lower === 'none' || seen.has(lower)) return;
      seen.add(lower);
      list.push(value);
    };
    for (const line of sec.keyLines) {
      const key = line.key as string;
      if (!WEAPON_KEY_RE.test(key)) continue;
      const value = splitKeyValue(line.raw).value;
      if (value.length === 0) continue;
      if (ELITE_WEAPON_KEY_RE.test(key)) pushUnique(eliteWeapons, seenWeapon, value);
      else pushUnique(weapons, seenWeapon, value);
    }
    for (const weaponName of [...weapons, ...eliteWeapons]) {
      const weaponSec = rules.findSection(weaponName);
      if (weaponSec == null) continue;
      for (const line of weaponSec.keyLines) {
        const key = (line.key as string).toLowerCase();
        const value = splitKeyValue(line.raw).value;
        if (value.length === 0) continue;
        if (key === 'projectile' || key === 'eliteprojectile') pushUnique(projectiles, seenProjectile, value);
        else if (key === 'warhead' || key === 'elitewarhead') pushUnique(warheads, seenWarhead, value);
      }
    }
    return { weapons, projectiles, warheads, eliteWeapons };
  }

  /** 同注册表内其它段作为对比候选 */
  private compareCandidates(registryTable: string, baseName: string, limit: number): SectionMeta[] {
    const rules = this.requireRules();
    const registry = rules.findSection(registryTable);
    if (registry == null) return [];
    const result: SectionMeta[] = [];
    for (const line of registry.keyLines) {
      const key = line.key as string;
      if (!/^\d+$/.test(key)) continue;
      const value = splitKeyValue(line.raw).value;
      if (value.length === 0 || value.toLowerCase() === baseName.toLowerCase()) continue;
      const meta = this.resolveSectionMeta('rulesmo', value);
      if (meta != null) result.push(meta);
      if (result.length >= limit) break;
    }
    return result;
  }

  /** 两段键值差异（added=对比段多出的键；removed=基础段有而对比段没有；changed=值不同） */
  compareSections(baseFile: FileId, baseName: string, compareFile: FileId, compareName: string): ClonePreview['compare'] {
    const baseDoc = this.store.doc(baseFile);
    const compareDoc = this.store.doc(compareFile);
    if (baseDoc == null || compareDoc == null) return { added: [], removed: [], changed: [] };
    const baseSec = baseDoc.findSection(baseName);
    const compareSec = compareDoc.findSection(compareName);
    if (baseSec == null || compareSec == null) return { added: [], removed: [], changed: [] };
    const collect = (sec: { keyLines: { key: string | null; raw: string }[] }): Map<string, { key: string; value: string }> => {
      const map = new Map<string, { key: string; value: string }>();
      for (const line of sec.keyLines) {
        const key = line.key as string;
        map.set(key.toLowerCase(), { key, value: splitKeyValue(line.raw).value });
      }
      return map;
    };
    const baseKeys = collect(baseSec);
    const compareKeys = collect(compareSec);
    const added: string[] = [];
    const removed: string[] = [];
    const changed: { key: string; base: string; compare: string }[] = [];
    for (const [lower, entry] of compareKeys) {
      if (!baseKeys.has(lower)) added.push(entry.key);
    }
    for (const [lower, entry] of baseKeys) {
      const other = compareKeys.get(lower);
      if (other == null) removed.push(entry.key);
      else if (other.value !== entry.value) changed.push({ key: entry.key, base: entry.value, compare: other.value });
    }
    return { added, removed, changed };
  }

  private compareForRequest(request: CloneRequest): ClonePreview['compare'] {
    if (request.compareWith == null) return { added: [], removed: [], changed: [] };
    return this.compareSections(
      request.base.file,
      request.base.name,
      request.compareWith.file,
      request.compareWith.name,
    );
  }

  private validateNewName(newName: string): void {
    if (newName.length === 0) throw new ServiceError('BAD_REQUEST', '新注册名不能为空');
    if (newName.length > NEW_NAME_MAX) {
      throw new ServiceError('BAD_REQUEST', `新注册名过长：最多 ${NEW_NAME_MAX} 个字符`);
    }
    if (!NEW_NAME_RE.test(newName)) {
      throw new ServiceError('BAD_REQUEST', '新注册名只能包含字母、数字、下划线、点和连字符（不能含空格/括号/分号）');
    }
  }

  /** 名称是否已被占用（段名、注册名都算；大小写不敏感） */
  private isNameInUse(name: string, baseName: string): boolean {
    const rules = this.store.doc('rulesmo');
    const art = this.store.doc('artmo');
    if (rules != null && rules.hasSection(name)) return true;
    if (art != null && art.hasSection(name)) return true;
    if (rules != null && rules.isRegisteredName(name)) return true;
    return name.toLowerCase() === baseName.toLowerCase();
  }

  /** 生成不冲突的深度克隆段名（原名 + M<seq>，最长 24 字符，与 v1 一致） */
  private makeUniqueName(want: string, reserved: Set<string>): string {
    const rules = this.store.doc('rulesmo');
    const art = this.store.doc('artmo');
    const inUse = (name: string): boolean => {
      const lower = name.toLowerCase();
      if (reserved.has(lower)) return true;
      if (rules != null && (rules.hasSection(name) || rules.isRegisteredName(name))) return true;
      if (art != null && art.hasSection(name)) return true;
      return false;
    };
    let name = want.length > CLONE_SECTION_NAME_MAX ? want.slice(0, CLONE_SECTION_NAME_MAX) : want;
    let n = 2;
    while (inUse(name)) {
      const suffix = 'M' + n;
      const head = want.length + suffix.length > CLONE_SECTION_NAME_MAX ? want.slice(0, CLONE_SECTION_NAME_MAX - suffix.length) : want;
      name = head + suffix;
      n += 1;
      if (n > 9999) break;
    }
    return name;
  }

  /** 建议新注册名：基础名 + 2/3…，规避已占用 */
  private suggestNewName(baseName: string, rules: IniDocument): string {
    for (let n = 2; n < 10000; n++) {
      let candidate = `${baseName}${n}`;
      if (candidate.length > NEW_NAME_MAX) candidate = candidate.slice(0, NEW_NAME_MAX);
      if (!this.isNameInUse(candidate, baseName)) return candidate;
    }
    return `${baseName}New`.slice(0, NEW_NAME_MAX);
  }

  /** 单位注册行注释正文（含标记；有中/英文名写名字，否则写克隆自） */
  private registrationComment(baseName: string, cn: string, en: string): string {
    const parts: string[] = [];
    if (cn.length > 0) parts.push(`中文名：${cn}`);
    if (en.length > 0) parts.push(`英文名：${en}`);
    if (parts.length === 0) parts.push(`克隆自：${baseName}`);
    return `${EDITOR_MARKER} ${parts.join(' ')}`;
  }

  private registrationText(id: number, name: string, comment: string | null): string {
    const base = `${id}=${name}`;
    return comment != null && comment.length > 0 ? `${base} ; ${comment}` : base;
  }

  /** 解析段类型（优先 SectionIndex，其次注册表推断） */
  private typeOfSection(file: FileId, name: string): SectionType {
    if (this.sectionIndex != null) {
      const type = this.sectionIndex.typeOf(file, name);
      if (type != null) return type;
    }
    const doc = this.store.doc(file);
    if (doc == null) return 'other';
    const table = doc.findRegistryTable(name);
    if (table != null) {
      const type = registryTypeOfTable(table);
      if (type != null) return type;
    }
    return file === 'artmo' ? 'art' : 'other';
  }

  /** 组装 SectionMeta（有 SectionIndex 时直接用它，保证 cn/en/label/created 一致） */
  private resolveSectionMeta(file: FileId, name: string): SectionMeta | null {
    if (this.sectionIndex != null) {
      const meta = this.sectionIndex.get(file, name);
      if (meta != null) return meta;
    }
    const doc = this.store.doc(file);
    if (doc == null) return null;
    const sec = doc.findSection(name);
    if (sec == null) return null;
    return {
      file,
      name: sec.name,
      type: this.typeOfSection(file, sec.name),
      cn: '',
      en: '',
      label: '',
      line: sec.headerIndex + 1,
      starred: false,
      created: null,
    };
  }
}

// ============================================================================
// 局部工具
// ============================================================================

function isEditorMarker(raw: string): boolean {
  const t = raw.trim();
  return t.length > 0 && t.charAt(0) === ';' && t.includes(EDITOR_MARKER);
}

/** 解析原始行的键名（非键行返回 null） */
function parseRawKey(raw: string): string | null {
  const t = raw.trim();
  if (t.length === 0 || t.charAt(0) === ';') return null;
  const eq = t.indexOf('=');
  if (eq <= 0) return null;
  const key = t.slice(0, eq).trim();
  return key.length > 0 ? key : null;
}

/** 去掉末尾空行（与 appendSectionText 的正文规整一致，保证预览行号与实际一致） */
function trimTrailingEmpty(lines: string[]): string[] {
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  return lines;
}

/** 名字文本规整为单行（去换行/制表符与首尾空白） */
function sanitizeNameText(value: string | null | undefined): string {
  if (value == null) return '';
  return String(value).replace(/\r/g, ' ').replace(/\n/g, ' ').replace(/\t/g, ' ').trim();
}

function kindLabel(kind: 'weapon' | 'projectile' | 'warhead'): string {
  if (kind === 'weapon') return '武器';
  if (kind === 'projectile') return '抛射体';
  return '弹头';
}

function defaultTableFor(kind: 'weapon' | 'projectile' | 'warhead'): string {
  if (kind === 'weapon') return 'WeaponTypes';
  if (kind === 'projectile') return 'Projectiles';
  return 'Warheads';
}

function registryTypeOfTable(table: string): SectionType | null {
  const lower = table.toLowerCase();
  if (lower === 'infantrytypes') return 'infantry';
  if (lower === 'vehicletypes') return 'vehicle';
  if (lower === 'buildingtypes') return 'building';
  if (lower === 'aircrafttypes') return 'aircraft';
  if (lower === 'weapontypes') return 'weapon';
  if (lower === 'projectiles') return 'projectile';
  if (lower === 'warheads') return 'warhead';
  if (lower === 'superweapontypes') return 'superweapon';
  if (lower === 'animations' || lower === 'voxelanims' || lower === 'particles' || lower === 'particlesystems') {
    return 'animation';
  }
  return null;
}
