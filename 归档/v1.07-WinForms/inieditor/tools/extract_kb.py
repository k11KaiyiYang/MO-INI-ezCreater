# -*- coding: utf-8 -*-
"""extract_kb.py —— 《心灵终结 INI 快速编辑器》知识库数据抽取

从以下只读数据源生成 inieditor/gen/ 下的 3 个知识库文件：
  1) <游戏根>\\ra2md.csf                     → CSF label → 中文名
  2) <游戏根>\\rulesmo.ini / artmo.ini       → 段清单、注册表分类、UIName/Name
  3) iniviewer/教程内容/心灵终结3.3.6 ini 修改总纲.md → 字段说明（fields.tsv）

产物（UTF-8 无 BOM、LF、Tab 分隔、首行表头、字段值内无 Tab/换行）：
  gen/sections.tsv   file/type/name/cn/en/label/line
  gen/fields.tsv     scope/key/desc/ref/chapter/default/only_types/exclude_types/requires_jumpjet/required/required_note
  gen/kb_report.txt  统计与异常清单

用法（中文 Windows 控制台需 UTF-8 输出）：
  set PYTHONIOENCODING=utf-8
  python iniviewer\\inieditor\\tools\\extract_kb.py [游戏根目录]
可重复运行；不改动任何数据源文件。
"""
import io
import os
import re
import struct
import sys

try:
    SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
except NameError:  # 交互环境兜底
    SCRIPT_DIR = os.path.abspath('.')

INEDITOR_DIR = os.path.abspath(os.path.join(SCRIPT_DIR, '..'))
GEN_DIR = os.path.join(INEDITOR_DIR, 'gen')
DEFAULT_ROOT = os.path.abspath(os.path.join(INEDITOR_DIR, '..', '..'))
MD_REL = os.path.join('iniviewer', '教程内容', '心灵终结3.3.6 ini 修改总纲.md')

# ---------------------------------------------------------------- 常量

# 12 张注册表 → sections.tsv 的 type（顺序即优先级：同名先注册者生效）
REGISTRIES = [
    ('InfantryTypes', 'infantry'),
    ('VehicleTypes', 'vehicle'),
    ('BuildingTypes', 'building'),
    ('AircraftTypes', 'aircraft'),
    ('WeaponTypes', 'weapon'),
    ('Projectiles', 'projectile'),
    ('Warheads', 'warhead'),
    ('SuperWeaponTypes', 'superweapon'),
    ('Animations', 'animation'),
    ('VoxelAnims', 'animation'),
    ('Particles', 'animation'),
    ('ParticleSystems', 'animation'),
]

# type 输出顺序（SPEC 2.1）
TYPE_ORDER = ['building', 'infantry', 'vehicle', 'aircraft', 'weapon', 'projectile',
              'warhead', 'superweapon', 'animation', 'art', 'global', 'other']
TYPE_INDEX = dict((t, i) for i, t in enumerate(TYPE_ORDER))

# 已知全局规则段清单（rulesmo.ini 首个内容段之前的全部配置/注册/阵营段，共 62 个）
GLOBAL_SECTIONS = [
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
]
GLOBAL_LOWER = set(x.lower() for x in GLOBAL_SECTIONS)

SECTION_RE = re.compile(r'^\s*\[([^\]]+)\]\s*(?:[;:].*)?$')
SECTION_RE_PURE = re.compile(r'^\s*\[([^\]]+)\]\s*$')
SECTION_COMMENT_RE = re.compile(r'^\s*\[[^\]]+\]\s*([;:].*)?$')
REG_LINE_RE = re.compile(r'^\s*(\d+)\s*=\s*([^;\s]+)')
UINAME_RE = re.compile(r'^\s*UIName\s*=\s*(.*)$', re.IGNORECASE)
NAME_RE = re.compile(r'^\s*Name\s*=\s*(.*)$', re.IGNORECASE)
FIELD_KEY_RE = re.compile(r'^[A-Za-z][A-Za-z0-9_.]*$')
CJK_RE = re.compile(u'[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]')

CHAPTER_RE = re.compile(u'^([一二三四五六七八九十]+)、')
CN_NUM = {u'一': 1, u'二': 2, u'三': 3, u'四': 4,
          u'五': 5, u'六': 6, u'七': 7, u'八': 8,
          u'九': 9, u'十': 10}


def clean_field(value):
    """TSV 单元格清洗：去掉 Tab / CR / LF（保留其它原文）。"""
    if value is None:
        return ''
    value = value.replace('\t', ' ').replace('\r', ' ').replace('\n', ' ')
    return value.strip()


def strip_comment(value):
    """去掉行尾 `;` 注释（ini 值里不含分号语义）。"""
    idx = value.find(';')
    if idx >= 0:
        value = value[:idx]
    return value.strip()


# ---------------------------------------------------------------- CSF

CSF_HEADER_RE = re.compile(r'^ FSC$')
KNOWN_IDS = (b' LBL', b' RTS', b'WRTS')


def read_u32(data, pos):
    if pos + 4 > len(data):
        raise ValueError('unexpected EOF')
    return struct.unpack('<I', data[pos:pos + 4])[0]


def parse_csf(path):
    """解析 Westwood CSF v3，返回 (label_lower -> text, stats)。

    结构：24 字节头（4s + 5×uint32）；
    每个 label：' LBL' + numStrings + labelLen + label(含\\0)；
    每个字符串块：' RTS'/'WRTS' + 字符数 + 字符数*2 字节（每字节 ^0xFF 后 UTF-16LE）。
    实测：WRTS 块（带语音的字符串）在文本数据之后还有一个「波名」子块：
    uint32 字节长度 + 明文字节（非取反）；按此解析可完整走通全部 4854 个 label。
    """
    data = open(path, 'rb').read()
    stats = {'bytes': len(data), 'labels': 0, 'strings': 0, 'wave_blocks': 0,
             'resync_lbl': 0, 'skip2': 0, 'errors': [], 'header': None}
    if len(data) < 24 or data[0:4] != b' FSC':
        raise ValueError('不是 Westwood CSF 文件: %s' % path)
    version, num_labels, num_strings, unused, lang = struct.unpack('<5I', data[4:24])
    stats['header'] = (version, num_labels, num_strings, unused, lang)

    labels = {}
    pos = 24
    while pos + 4 <= len(data):
        if data[pos:pos + 4] != b' LBL':
            nxt = data.find(b' LBL', pos)
            stats['resync_lbl'] += 1
            stats['errors'].append('位置 %d 处期望 LBL，实际 %r，重新同步到 %s'
                                   % (pos, data[pos:pos + 4], nxt))
            if nxt < 0:
                break
            pos = nxt
            continue
        pos += 4
        nstr = read_u32(data, pos)
        llen = read_u32(data, pos + 4)
        pos += 8
        if llen == 0 or pos + llen > len(data):
            stats['errors'].append('label 长度异常 %d @%d' % (llen, pos))
            nxt = data.find(b' LBL', pos + 1)
            if nxt < 0:
                break
            pos = nxt
            continue
        name = data[pos:pos + llen].split(b'\0')[0].decode('latin-1')
        pos += llen
        texts = []
        broken = False
        for _ in range(nstr):
            rid = data[pos:pos + 4]
            if rid not in KNOWN_IDS:
                stats['errors'].append('label %r 字符串块 id 异常 %r @%d'
                                       % (name, rid, pos))
                broken = True
                break
            pos += 4
            ln = read_u32(data, pos)
            pos += 4
            nbytes = ln * 2
            if pos + nbytes > len(data):
                stats['errors'].append('label %r 数据截断 @%d' % (name, pos))
                broken = True
                break
            raw = data[pos:pos + nbytes]
            pos += nbytes
            texts.append(bytes(byte ^ 0xFF for byte in raw).decode('utf-16-le', 'replace'))
            stats['strings'] += 1
            if rid == b'WRTS':
                # 实测格式：文本之后紧跟 uint32 长度 + 明文波名
                if pos + 4 <= len(data):
                    wl = read_u32(data, pos)
                    if 0 <= wl <= 1024 and pos + 4 + wl <= len(data):
                        pos += 4 + wl
                        stats['wave_blocks'] += 1
                    else:
                        stats['errors'].append('label %r 波名长度异常 %d @%d'
                                               % (name, wl, pos))
        if broken:
            nxt = data.find(b' LBL', pos)
            if nxt < 0:
                break
            pos = nxt
            continue
        if name:
            key = name.lower()
            if key not in labels:
                labels[key] = texts[0] if texts else ''
            stats['labels'] += 1
        # 校验下一块 id，必要时按 SPEC 降级（跳 2 字节 / 扫描下一个 LBL）
        if pos + 4 <= len(data) and data[pos:pos + 4] not in KNOWN_IDS:
            if data[pos + 2:pos + 6] in KNOWN_IDS:
                stats['skip2'] += 1
                pos += 2
            else:
                nxt = data.find(b' LBL', pos)
                stats['resync_lbl'] += 1
                stats['errors'].append('label %r 之后无法识别下一块 %r @%d'
                                       % (name, data[pos:pos + 4], pos))
                if nxt < 0:
                    break
                pos = nxt
    if pos != len(data):
        stats['errors'].append('解析结束位置 %d != 文件长度 %d' % (pos, len(data)))
    return labels, stats


# ---------------------------------------------------------------- INI

def load_ini(path):
    """Latin-1 逐字节保真读取，按 LF 切分并去掉行尾 CR。"""
    with open(path, 'r', encoding='latin-1') as handle:
        text = handle.read()
    lines = text.split('\n')
    return [line.rstrip('\r') for line in lines], len(text)


def scan_sections(lines):
    """返回 [(header_line_1based, name, header_idx0, header_note)]。

    段头判定与 kb-core 的 C# 解析器一致：行以 `[` 开头、含 `]`，`]` 之后只允许空白
    或 `;` / `:` 开头的行尾注释（artmo 大量模型段写作 `[NAME] ; English Name`，
    rulesmo 亦有少量；另有 `[LEVI] : Leviathan Helicarrier` 这类冒号注释）。
    header_note = 注释文本（去掉 `;`/`:` 前缀与首尾空白），无则空串。
    """
    out = []
    for idx, line in enumerate(lines):
        match = SECTION_RE.match(line)
        if not match:
            continue
        note = ''
        cmatch = SECTION_COMMENT_RE.match(line)
        if cmatch and cmatch.group(1):
            note = cmatch.group(1)[1:].strip()
        out.append((idx + 1, match.group(1), idx, note))
    return out


def section_bodies(lines, sections):
    """遍历 (name, header_line, body_lines, header_note)。"""
    for k, (line_no, name, idx0, note) in enumerate(sections):
        end = sections[k + 1][2] if k + 1 < len(sections) else len(lines)
        yield line_no, name, lines[idx0 + 1:end], note


def first_value(body_lines, regex):
    for line in body_lines:
        if line.lstrip().startswith(';'):
            continue
        match = regex.match(line)
        if match:
            return strip_comment(match.group(1))
    return None


def build_type_map(rules_lines, rules_sections):
    """12 张注册表：注册名(小写) -> type；先注册者优先。"""
    type_map = {}
    counts = {}
    order = [(name.lower(), typ) for name, typ in REGISTRIES]
    for line_no, name, body, note in section_bodies(rules_lines, rules_sections):
        low = name.lower()
        typ = None
        for reg_name, reg_type in order:
            if low == reg_name:
                typ = reg_type
                break
        if typ is None:
            continue
        n = 0
        for line in body:
            if line.lstrip().startswith(';'):
                continue
            match = REG_LINE_RE.match(line)
            if not match:
                continue
            reg_name_orig = match.group(2)
            n += 1
            key = reg_name_orig.lower()
            if key not in type_map:
                type_map[key] = typ
        counts[name] = n
    return type_map, counts


# ------------------------------------------------ 自动收集（SPEC_V5 §1）
# 段类型 → fields.tsv 的 scope；未列出的 global/other 段不收集。
TYPE_TO_SCOPE = {
    'building': 'unit', 'infantry': 'unit', 'vehicle': 'unit',
    'aircraft': 'unit', 'weapon': 'weapon', 'projectile': 'projectile',
    'warhead': 'warhead', 'superweapon': 'sw', 'animation': 'art',
    'art': 'art',
}
AUTO_CHAPTER_FMT = u'自动收集·待补充（出现%d次）'


def collect_ini_keys(type_map, rules_lines, rules_sections,
                     art_lines, art_sections):
    """遍历 rulesmo.ini / artmo.ini 的所有段收集键，返回 (order, collected)。

    order = [(scope, key_lower), ...]，按首次出现顺序；
    collected = {(scope, key_lower): {'scope','key','count'}}，
    key 保留首次出现的大小写，count = 该键在对应 scope 全部段中的出现次数。
    规则（SPEC_V5 §1）：段类型经 TYPE_TO_SCOPE 映射为 scope；
    只收 `Key=` 行且键名匹配 ^[A-Za-z][A-Za-z0-9_.]*$。
    """
    collected = {}
    order = []

    def add(scope, key):
        low = key.lower()
        slot = (scope, low)
        item = collected.get(slot)
        if item is None:
            collected[slot] = {'scope': scope, 'key': key, 'count': 1}
            order.append(slot)
        else:
            item['count'] += 1

    def scan(body, scope):
        for line in body:
            stripped = line.strip()
            if not stripped or stripped.startswith(';') or '=' not in stripped:
                continue
            key = stripped.split('=', 1)[0].strip()
            if FIELD_KEY_RE.match(key):
                add(scope, key)

    for _line_no, name, body, _note in section_bodies(rules_lines, rules_sections):
        low = name.lower()
        typ = type_map.get(low)
        if typ is None:
            typ = 'global' if low in GLOBAL_LOWER else 'other'
        scope = TYPE_TO_SCOPE.get(typ)
        if scope:
            scan(body, scope)
    for _line_no, _name, body, _note in section_bodies(art_lines, art_sections):
        scan(body, 'art')
    return order, collected


# ---------------------------------------------------------------- 总纲 MD

TABLE_HEADER_RE = re.compile(u'^\\s*\\|\\s*条目\\s*\\|\\s*取值\\s*/\\s*说明\\s*\\|\\s*$')
HEADING_RE = re.compile(r'^(#{1,6})\s+(.+)$')
SCOPE_NAMES = ['unit', 'weapon', 'projectile', 'warhead', 'sw', 'register',
               'particle', 'art']


def chapter_number(h2_text):
    if h2_text is None:
        return None
    text = h2_text.strip()
    match = CHAPTER_RE.match(text)
    if match:
        numeral = match.group(1)
        if numeral in CN_NUM:
            return CN_NUM[numeral]
        return None
    return None


def scope_of(chapter_no, h3_text, h4_text):
    """按章节 + 最近 H3/H4 标题判定 scope；返回 None 表示跳过该章。"""
    stack = [t for t in (h4_text, h3_text) if t]

    def match_any(keywords):
        for text in stack:
            for kw in keywords:
                if kw in text:
                    return True
        return False

    if chapter_no == 3:
        return 'unit'
    if chapter_no == 4:
        if match_any([u'抛射体']):
            return 'projectile'
        if match_any([u'弹头']):
            return 'warhead'
        return 'weapon'
    if chapter_no == 5:
        if match_any([u'粒子']):
            return 'particle'
        if match_any([u'碎片']):
            return 'art'
        if match_any([u'溅射', u'空爆', u'分裂']):
            return 'projectile'
        if match_any([u'语音', u'音效']):
            return 'unit'
        return 'unit'
    if chapter_no == 6:
        return 'sw'
    if chapter_no == 2:
        return 'register'
    return None


def split_ref(desc):
    """desc 形如 `取值；说明` 且分号前片段不含汉字 → ref=该片段（desc 不截断）。"""
    candidates = [i for i in (desc.find(u'；'), desc.find(';')) if i >= 0]
    if not candidates:
        return ''
    idx = min(candidates)
    head = desc[:idx].strip()
    if head and not CJK_RE.search(head):
        return head
    return ''


# ------------------------------------------------ 缺省值（SPEC_V2 §3）
# gen/fields.tsv 第 6 列 default：从 desc 文本按四条正则的优先级取第一个命中。
DEFAULT_PATTERNS = [
    re.compile(u'默认值\\s*[为是：:]?\\s*([^\\s，。；、,;）)]+)'),
    re.compile(u'缺省值\\s*[为是：:]?\\s*([^\\s，。；、,;）)]+)'),
    re.compile(u'默认\\s*[为是：:]?\\s*([^\\s，。；、,;）)]+)'),
    re.compile(u'不写时\\s*(?:默认|缺省)?\\s*[为是：:]?\\s*([^\\s，。；、,;）)]+)'),
]

# 命中这些词（含单字虚词）视为「没有给出有意义的缺省值」，按 SPEC 置空。
DEFAULT_MEANINGLESS = set([
    u'无', u'没有', u'未知', u'视情况', u'相关', u'而定',
    u'与', u'和', u'同', u'相同', u'按', u'取', u'见', u'如', u'等',
    u'不', u'由', u'是', u'为', u'的', u'视', u'或', u'及',
    u'使用', u'值', u'来源同上',
])

# 命中值中出现这些片段说明抓到的是叙述句而不是取值。
DEFAULT_BAD_PARTS = (u'无法', u'不能', u'不会', u'不得', u'没法', u'未知')


def clean_default_value(raw):
    """清洗缺省值：去掉反引号/引号/括号残留与首尾标点。"""
    value = raw.strip()
    value = value.strip(u'`\'"“”‘’[]【】「」 ')
    for opener in (u'（', u'(', u'【', u'「', u'《'):
        idx = value.find(opener)
        if idx >= 0:
            value = value[:idx]
    value = value.strip(u'`\'"“”‘’[]【】「」 ')
    return value.strip(u'.。,，:：;；')


def extract_default(desc):
    """按 SPEC_V2 §3 提取缺省值；无有意义值返回空串（UI 显示「（未注明）」）。"""
    if not desc:
        return ''
    for pattern in DEFAULT_PATTERNS:
        match = pattern.search(desc)
        if not match:
            continue
        value = clean_default_value(match.group(1))
        if not value or value in DEFAULT_MEANINGLESS:
            return ''
        for bad in DEFAULT_BAD_PARTS:
            if bad in value:
                return ''
        # 纯中文且过长 → 是叙述句（如「母弹会在命中目标后引爆」），不是取值。
        if len(value) > 6 and CJK_RE.search(value) and not re.search(r'[A-Za-z0-9]', value):
            return ''
        return value
    return ''


# ------------------------------------------------ 适用类型限制（SPEC_V4 §1）
# target 词 → sections.tsv 的 type；长词优先，避免「建筑单位」被拆成「建筑」+「单位」。
TYPE_TARGETS = [(u'建筑单位', 'building'), (u'建筑', 'building'),
                (u'载具单位', 'vehicle'), (u'载具', 'vehicle'),
                (u'步兵', 'infantry'), (u'机场战机', 'aircraft'),
                (u'飞机', 'aircraft')]
TYPE_WORD_MAP = dict(TYPE_TARGETS)
TYPE_WORD_ALTS = u'|'.join(word for word, _ in TYPE_TARGETS)

# A. 仅飞行单位（JumpJet=yes）
JUMPJET_TOKENS = (u'非飞行载具和飞行步兵无效', u'非飞行单位无效')
# B. only_types（互斥，按优先级命中即写）
ONLY_NOT_INVALID_RE = re.compile(u'非(%s)无效' % TYPE_WORD_ALTS)
ONLY_DEDICATED_RE = re.compile(u'(%s)专用' % TYPE_WORD_ALTS)
ONLY_TABLE_RE = re.compile(
    u'仅适用于\\s*(VehicleTypes|BuildingTypes|InfantryTypes|AircraftTypes)')
TABLE_ONLY_MAP = {'VehicleTypes': 'vehicle', 'BuildingTypes': 'building',
                  'InfantryTypes': 'infantry', 'AircraftTypes': 'aircraft'}
# C. exclude_types：`<target>无效`（前面不是「非」），支持「X和Y无效」并列
EXCLUDE_RE = re.compile(
    u'((?:%s)(?:(?:和|与)(?:%s))*)无效' % (TYPE_WORD_ALTS, TYPE_WORD_ALTS))


def extract_type_limits(desc):
    """从说明文本提取 (only_types, exclude_types, requires_jumpjet)。

    规则（SPEC_V4 §1，对 desc 全文全局匹配；按优先级先 only 后 exclude）：
      A) 含 `非飞行载具和飞行步兵无效` / `非飞行单位无效` → requires_jumpjet=1；
      B) only_types（互斥，命中即写）：`非<target>无效` > `<target>专用` >
         `仅适用于 VehicleTypes/BuildingTypes/InfantryTypes/AircraftTypes`；
      C) exclude_types（可多个）：`<target>无效` 且前面不是「非」，
         `建筑和机场战机无效` 这类并列逐个收；
      D) `飞行载具和飞行步兵无效`（无「非」前缀）等不写限制。
      target 映射：建筑/建筑单位→building、载具/载具单位→vehicle、
      步兵→infantry、机场战机/飞机→aircraft。
    """
    if not desc:
        return '', '', ''
    jumpjet = ''
    for token in JUMPJET_TOKENS:
        if token in desc:
            jumpjet = '1'
            break
    only = ''
    match = ONLY_NOT_INVALID_RE.search(desc)
    if match:
        only = TYPE_WORD_MAP[match.group(1)]
    if not only:
        match = ONLY_DEDICATED_RE.search(desc)
        if match:
            only = TYPE_WORD_MAP[match.group(1)]
    if not only:
        match = ONLY_TABLE_RE.search(desc)
        if match:
            only = TABLE_ONLY_MAP[match.group(1)]
    exclude = []
    for match in EXCLUDE_RE.finditer(desc):
        group = match.group(1)
        base = match.start(1)
        offset = 0
        for part in re.split(u'(和|与)', group):
            if not part:
                continue
            position = base + offset
            offset += len(part)
            if part in (u'和', u'与'):
                continue
            if desc[max(0, position - 1):position] == u'非':
                continue        # 「非X无效」属 only 规则，不进 exclude
            if part in (u'载具', u'步兵') and desc[max(0, position - 2):position] == u'飞行':
                continue        # 「飞行载具/飞行步兵无效」复合说法忽略
            typ = TYPE_WORD_MAP[part]
            if typ not in exclude:
                exclude.append(typ)
    return only, ','.join(exclude), jumpjet


# ------------------------------------------------ 必填字段（SPEC_V7 §1）
# 只认「明确的硬性要求」；建议性（不建议缺省/可缺省）、值要求（必须注册/必须两栖）、
# 值约束（「不能为空否则弹窗」= 若填写则不能为空，如 art/Image 碎片模型）均不算。
REQUIRED_RULES = [
    (u'不写时单位无法建造', 'always', u'不写时单位无法建造'),
    (u'机场战机类单位不可缺省', 'aircraft', u'机场战机不可缺省或为 none'),
    (u'Ammo 不为 none 时不可缺省', 'ammo!=none', u'Ammo 不为 none 时不可缺省'),
]
# 用于报告「未计入 required」的候选关键词
REQUIRED_HINT_TOKENS = (u'必须', u'否则', u'缺省', u'不能为空', u'必需', u'不可省略')


def extract_required(desc):
    """从 desc 解析 (required, required_note)；无硬性要求返回 ('', '')。"""
    if not desc:
        return '', ''
    for token, value, note in REQUIRED_RULES:
        if token in desc:
            return value, note
    return '', ''


def required_skip_reason(desc):
    """给「含必须/否则/缺省但未计入 required」的行一个原因分类（仅用于报告）。"""
    if u'不能为空否则弹窗' in desc:
        return u'值约束（若填写则不能为空，如 art/Image 碎片模型），非必须存在的字段'
    if u'不建议缺省' in desc or u'建议' in desc or u'可缺省' in desc:
        return u'建议性（不建议缺省/可缺省），非硬性必填'
    if u'必须' in desc:
        return u'值/机制要求（必须注册/必须两栖/必须搭配等），非字段必填'
    if u'不能为空' in desc or u'否则' in desc:
        return u'条件性说明，非该字段的硬性必填'
    return u'一般说明，非硬性必填'


def search_rank(rows, query, target='PANTHER'):
    """模拟 KnowledgeBase.Search 的两种排序，返回 (命中数, 数据序名次, 相关性序名次, 前12名)。

    数据序 = sections.tsv 原始顺序（SPEC 2.1 排序）；相关性序 = 注册名精确/前缀/片段优先，
    其余字段（cn/en）命中靠后。用于自检「搜索关键词能否找到目标段」。
    """
    q = query.lower()
    hits = []
    for idx, row in enumerate(rows):
        hay = (row['cn'] + '\n' + row['en'] + '\n' + row['name']).lower()
        if q in hay:
            name = row['name'].lower()
            if name == q:
                score = 0
            elif name.startswith(q):
                score = 1
            elif q in name:
                score = 2
            else:
                score = 3
            hits.append((score, idx, row['name']))
    order_names = [h[2] for h in sorted(hits, key=lambda x: x[1])]
    rel_names = [h[2] for h in sorted(hits, key=lambda x: (x[0], x[1]))]

    def pos_of(names):
        for k, name in enumerate(names):
            if name.upper() == target.upper():
                return k + 1
        return None

    return len(hits), pos_of(order_names), pos_of(rel_names), rel_names[:12]


def parse_md_fields(path):
    lines = io.open(path, 'r', encoding='utf-8').read().split('\n')
    records = []
    skipped = []
    stats = {'rows': 0, 'ref_stripped': 0, 'strip_empty_kept': 0}
    h2 = h3 = h4 = None
    i = 0
    total = len(lines)
    while i < total:
        line = lines[i]
        match = HEADING_RE.match(line)
        if match:
            level = len(match.group(1))
            text = match.group(2).strip()
            if level == 2:
                h2, h3, h4 = text, None, None
            elif level == 3:
                h3, h4 = text, None
            elif level == 4:
                h4 = text
            i += 1
            continue
        if not TABLE_HEADER_RE.match(line):
            i += 1
            continue
        # 收集表格行
        j = i + 1
        rows = []
        while j < total and lines[j].strip().startswith('|'):
            rows.append(lines[j])
            j += 1
        chapter_no = chapter_number(h2)
        scope = scope_of(chapter_no, h3, h4)
        chapter = h4 or h3 or h2 or ''
        for row in rows:
            stripped = row.strip()
            if not stripped.startswith('|'):
                continue
            cells = [c.strip() for c in stripped.strip('|').split('|')]
            if len(cells) != 2:
                skipped.append((i + 1, 'table row has %d cells' % len(cells), row[:80]))
                continue
            if re.match(r'^-{2,}$', cells[0]):
                continue
            if scope is None:
                skipped.append((i + 1, 'chapter skipped (h2=%r)' % h2, row[:80]))
                continue
            key = cells[0].replace('`', '').strip().rstrip('=').strip()
            if not FIELD_KEY_RE.match(key):
                skipped.append((i + 1, 'invalid key %r' % key, row[:80]))
                continue
            desc_full = clean_field(cells[1])
            ref = clean_field(split_ref(desc_full))
            desc = desc_full
            if ref:
                stats['ref_stripped'] += 1
                position = desc_full.find(ref)
                if position >= 0:
                    # 去掉 `ref；` 前缀，desc 只保留分号后的说明文本
                    tail = desc_full[position + len(ref):].lstrip(u'；;').strip()
                    if tail:
                        desc = tail
                    else:
                        stats['strip_empty_kept'] += 1
            only_types, exclude_types, requires_jumpjet = extract_type_limits(desc)
            required, required_note = extract_required(desc)
            stats['rows'] += 1
            records.append({'scope': scope, 'key': key, 'desc': desc,
                            'ref': ref, 'chapter': clean_field(chapter),
                            'line': i + 1, 'full_len': len(desc_full),
                            'default': extract_default(desc_full),
                            'only_types': only_types,
                            'exclude_types': exclude_types,
                            'requires_jumpjet': requires_jumpjet,
                            'required': required,
                            'required_note': required_note})
        i = j
    return records, skipped, stats


# ---------------------------------------------------------------- 主流程

def write_tsv(path, header, rows):
    with open(path, 'w', encoding='utf-8', newline='\n') as handle:
        handle.write('\t'.join(header) + '\n')
        for row in rows:
            handle.write('\t'.join(clean_field(x) for x in row) + '\n')


def main(argv):
    root = os.path.abspath(argv[1]) if len(argv) > 1 else DEFAULT_ROOT
    csf_path = os.path.join(root, 'ra2md.csf')
    rules_path = os.path.join(root, 'rulesmo.ini')
    art_path = os.path.join(root, 'artmo.ini')
    md_path = os.path.join(root, MD_REL)
    for path in (csf_path, rules_path, art_path, md_path):
        if not os.path.isfile(path):
            raise SystemExit('缺少数据源: ' + path)
    os.makedirs(GEN_DIR, exist_ok=True)

    print('[1/5] 解析 CSF ...')
    csf, csf_stats = parse_csf(csf_path)

    print('[2/5] 解析 rulesmo.ini / artmo.ini ...')
    rules_lines, rules_chars = load_ini(rules_path)
    art_lines, art_chars = load_ini(art_path)
    rules_sections = scan_sections(rules_lines)
    art_sections = scan_sections(art_lines)
    rules_pure = sum(1 for line in rules_lines if SECTION_RE_PURE.match(line))
    art_pure = sum(1 for line in art_lines if SECTION_RE_PURE.match(line))

    print('[3/5] 建立注册表类型映射 ...')
    type_map, reg_counts = build_type_map(rules_lines, rules_sections)

    # --- rulesmo 段 ---
    rules_rows = []
    ui_hits = 0
    ui_resolved = 0
    ui_missing = {}
    note_en_rulesmo = 0
    note_en_artmo = 0
    for line_no, name, body, note in section_bodies(rules_lines, rules_sections):
        low = name.lower()
        typ = type_map.get(low)
        if typ is None:
            typ = 'global' if low in GLOBAL_LOWER else 'other'
        ui = first_value(body, UINAME_RE)
        en = first_value(body, NAME_RE)
        if not en and note:
            en = note
            note_en_rulesmo += 1
        cn = ''
        label = ''
        if ui:
            label = clean_field(ui)
            ui_hits += 1
            text = csf.get(label.lower(), '')
            if text:
                ui_resolved += 1
                cn = clean_field(text)
            else:
                ui_missing[label.lower()] = label
        rules_rows.append({'file': 'rulesmo', 'type': typ, 'name': name,
                           'cn': cn, 'en': clean_field(en or ''), 'label': label,
                           'line': line_no, 'note': note})
    rules_cn_map = {}
    for row in rules_rows:
        if row['cn'] and row['name'].lower() not in rules_cn_map:
            rules_cn_map[row['name'].lower()] = row['cn']

    # --- artmo 段（全部 art；同名段借 rulesmo 的 cn）---
    art_rows = []
    art_borrowed = 0
    for line_no, name, body, note in section_bodies(art_lines, art_sections):
        ui = first_value(body, UINAME_RE)
        en = first_value(body, NAME_RE)
        if not en and note:
            en = note
            note_en_artmo += 1
        label = clean_field(ui or '')
        cn = clean_field(csf.get(label.lower(), '')) if label else ''
        if not cn:
            borrowed = rules_cn_map.get(name.lower(), '')
            if borrowed:
                cn = borrowed
                art_borrowed += 1
        art_rows.append({'file': 'artmo', 'type': 'art', 'name': name,
                         'cn': cn, 'en': clean_field(en or ''), 'label': label,
                         'line': line_no, 'note': note})

    rules_rows.sort(key=lambda r: (TYPE_INDEX.get(r['type'], 99), r['line']))
    art_rows.sort(key=lambda r: (TYPE_INDEX.get(r['type'], 99), r['line']))
    section_rows = rules_rows + art_rows

    print('[4/5] 解析总纲字段表 ...')
    field_records, field_skipped, md_stats = parse_md_fields(md_path)
    merged = {}
    order = []
    for rec in field_records:
        key = (rec['scope'], rec['key'])
        if key not in merged:
            merged[key] = rec
            order.append(key)
        # 去重胜负仍按「原始 desc 长度」判定，保持与旧版选择一致（default 覆盖不变）
        elif rec.get('full_len', 0) > merged[key].get('full_len', 0):
            merged[key] = rec
    field_rows = [merged[k] for k in order]
    builtin_count = len(field_rows)
    builtin_keys = set((row['scope'], row['key'].lower()) for row in field_rows)
    builtin_scope_counts = {}
    builtin_default_counts = {}
    for row in field_rows:
        scope = row['scope']
        builtin_scope_counts[scope] = builtin_scope_counts.get(scope, 0) + 1
        if row.get('default'):
            builtin_default_counts[scope] = builtin_default_counts.get(scope, 0) + 1

    print('[4b/5] 自动收集 ini 字段（SPEC_V5 §1）...')
    auto_order, collected = collect_ini_keys(
        type_map, rules_lines, rules_sections, art_lines, art_sections)
    auto_rows = []
    for slot in auto_order:
        if slot in builtin_keys:
            continue
        item = collected[slot]
        auto_rows.append({'scope': item['scope'], 'key': item['key'],
                          'desc': '', 'ref': '',
                          'chapter': AUTO_CHAPTER_FMT % item['count'],
                          'default': '', 'only_types': '', 'exclude_types': '',
                          'requires_jumpjet': '', 'required': '',
                          'required_note': '',
                          'auto_count': item['count'],
                          'auto': True})
    scope_index = dict((s, i) for i, s in enumerate(SCOPE_NAMES))
    auto_rows.sort(key=lambda r: (scope_index.get(r['scope'], 99),
                                  -r['auto_count'], r['key'].lower()))
    # 各 scope：ini 实际出现 / 知识库已有 / 新增
    auto_scope_stats = []
    for scope in SCOPE_NAMES:
        actual = [slot for slot in collected if slot[0] == scope]
        if not actual:
            continue
        existing = sum(1 for slot in actual if slot in builtin_keys)
        auto_scope_stats.append((scope, len(actual), existing,
                                 len(actual) - existing))
    auto_total_actual = sum(x[1] for x in auto_scope_stats)
    auto_total_existing = sum(x[2] for x in auto_scope_stats)
    auto_total_new = sum(x[3] for x in auto_scope_stats)
    top_missing = sorted(auto_rows,
                         key=lambda r: (-r['auto_count'], r['scope'],
                                        r['key'].lower()))[:50]
    field_rows = field_rows + auto_rows
    # 去重自检：同一 (scope,key 小写) 不得出现两行
    seen_slots = set()
    duplicate_rows = []
    for row in field_rows:
        slot = (row['scope'], row['key'].lower())
        if slot in seen_slots:
            duplicate_rows.append(slot)
        else:
            seen_slots.add(slot)
    auto_empty_ok = all((not r['desc']) and r['chapter'].startswith(u'自动收集')
                        for r in auto_rows)

    print('[5/5] 写出 gen/ 产物 ...')
    sections_path = os.path.join(GEN_DIR, 'sections.tsv')
    fields_path = os.path.join(GEN_DIR, 'fields.tsv')
    report_path = os.path.join(GEN_DIR, 'kb_report.txt')

    write_tsv(sections_path, ['file', 'type', 'name', 'cn', 'en', 'label', 'line'],
              [[r['file'], r['type'], r['name'], r['cn'], r['en'], r['label'],
                str(r['line'])] for r in section_rows])
    write_tsv(fields_path,
              ['scope', 'key', 'desc', 'ref', 'chapter', 'default',
               'only_types', 'exclude_types', 'requires_jumpjet',
               'required', 'required_note'],
              [[r['scope'], r['key'], r['desc'], r['ref'], r['chapter'],
                r.get('default', ''), r.get('only_types', ''),
                r.get('exclude_types', ''),
                r.get('requires_jumpjet', ''), r.get('required', ''),
                r.get('required_note', '')] for r in field_rows])

    # ---------------- 统计 ----------------
    type_counts = dict((t, 0) for t in TYPE_ORDER)
    type_cn = dict((t, 0) for t in TYPE_ORDER)
    type_en = dict((t, 0) for t in TYPE_ORDER)
    for row in section_rows:
        type_counts[row['type']] = type_counts.get(row['type'], 0) + 1
        if row['cn']:
            type_cn[row['type']] = type_cn.get(row['type'], 0) + 1
        if row['en']:
            type_en[row['type']] = type_en.get(row['type'], 0) + 1
    merged_drop = len(field_records) - builtin_count
    scope_counts = {}
    for row in field_rows:
        scope_counts[row['scope']] = scope_counts.get(row['scope'], 0) + 1
    default_count = sum(1 for row in field_rows if row.get('default'))
    limit_rows = [row for row in field_rows
                  if row.get('only_types') or row.get('exclude_types')]
    only_count = sum(1 for row in field_rows if row.get('only_types'))
    exclude_count = sum(1 for row in field_rows if row.get('exclude_types'))
    jumpjet_rows = [row for row in field_rows
                    if row.get('requires_jumpjet') == '1']
    jumpjet_only_count = sum(1 for row in jumpjet_rows
                             if not row.get('only_types')
                             and not row.get('exclude_types'))
    required_rows = [row for row in field_rows if row.get('required')]
    required_unaccounted = []
    for row in field_rows:
        if row.get('auto') or row.get('required'):
            continue
        row_desc = row.get('desc', '')
        if any(token in row_desc for token in REQUIRED_HINT_TOKENS):
            required_unaccounted.append((row, required_skip_reason(row_desc)))
    # 所有提到「无效/专用/仅」的行，用于逐条打印归类结果
    keyword_rows = [row for row in field_rows
                    if u'无效' in row['desc'] or u'专用' in row['desc']
                    or u'仅' in row['desc']]
    # 其中按规则没有归类的行（无类型词的「无效」句等），写进报告
    unclassified_rows = [row for row in keyword_rows
                         if not row.get('only_types') and not row.get('exclude_types')
                         and row.get('requires_jumpjet') != '1']

    lines = []
    lines.append(u'心灵终结 INI 快速编辑器 —— 知识库抽取报告')
    lines.append(u'生成脚本：iniviewer/inieditor/tools/extract_kb.py')
    lines.append(u'游戏根目录：%s' % root)
    lines.append('')
    lines.append(u'== CSF ==')
    version, num_labels, num_strings, unused, lang = csf_stats['header']
    lines.append(u'  文件字节数：%d' % csf_stats['bytes'])
    lines.append(u'  头部 version=%d numLabels=%d numStrings=%d unused=%d lang=0x%X'
                 % (version, num_labels, num_strings, unused, lang))
    lines.append(u'  成功解析 label 数：%d（应等于 numLabels）' % csf_stats['labels'])
    lines.append(u'  字符串块数：%d，其中 WRTS 波名子块：%d'
                 % (csf_stats['strings'], csf_stats['wave_blocks']))
    lines.append(u'  LBL 重新同步次数：%d，跳 2 字节次数：%d'
                 % (csf_stats['resync_lbl'], csf_stats['skip2']))
    lines.append(u'  解析异常数：%d' % len(csf_stats['errors']))
    for err in csf_stats['errors'][:20]:
        lines.append(u'    - ' + err)
    lines.append('')
    lines.append(u'== ini 段 ==')
    lines.append(u'  rulesmo.ini：%d 行 / %d 字符 / %d 段'
                 % (len(rules_lines), rules_chars, len(rules_sections)))
    lines.append(u'  artmo.ini：%d 行 / %d 字符 / %d 段'
                 % (len(art_lines), art_chars, len(art_sections)))
    lines.append(u'  sections.tsv 总行数（不含表头）：%d' % len(section_rows))
    lines.append(u'  段头判定规则：行以 `[` 开头、含 `]`，`]` 之后只允许空白或 `;` / `:`'
                 u' 开头的行尾注释（与 kb-core 的 C# 解析器一致）。')
    lines.append(u'    rulesmo.ini：纯 `[段名]` 段头 %d 行，含行尾注释段头 %d 行（+%d）'
                 % (rules_pure, len(rules_sections), len(rules_sections) - rules_pure))
    lines.append(u'    artmo.ini：纯 `[段名]` 段头 %d 行，含行尾注释段头 %d 行（+%d）'
                 % (art_pure, len(art_sections), len(art_sections) - art_pure))
    lines.append(u'    两文件合计 %d 行（= sections.tsv 行数）'
                 % (len(rules_sections) + len(art_sections)))
    lines.append(u'  段头注释文本补 en：rulesmo %d 段、artmo %d 段（段内有 Name= 时以 Name= 优先）'
                 % (note_en_rulesmo, note_en_artmo))
    note_samples = [r for r in art_rows if r.get('note')][:3]
    for row in note_samples:
        lines.append(u'    样例：artmo 行 %d  %s  en=%s'
                     % (row['line'], row['name'], row['en']))
    lines.append(u'  注册表条目数：')
    for reg_name, _ in REGISTRIES:
        lines.append(u'    %-18s %d' % (reg_name, reg_counts.get(reg_name, 0)))
    lines.append(u'  注册名总数（去重）：%d，其中在 rulesmo 有对应段：%d'
                 % (len(type_map), sum(1 for r in rules_rows if r['type'] not in
                                       ('global', 'other'))))
    lines.append(u'  全局段清单：%d 个' % len(GLOBAL_SECTIONS))
    lines.append(u'  artmo 借用 rulesmo 中文名的段：%d' % art_borrowed)
    lines.append('')
    lines.append(u'  各类型段数（cn 覆盖率 / en 覆盖率）：')
    for typ in TYPE_ORDER:
        count = type_counts.get(typ, 0)
        if not count:
            continue
        cn_pct = 100.0 * type_cn.get(typ, 0) / count
        en_pct = 100.0 * type_en.get(typ, 0) / count
        lines.append(u'    %-12s %5d   cn %5.1f%%   en %5.1f%%'
                     % (typ, count, cn_pct, en_pct))
    total = len(section_rows)
    total_cn = sum(1 for r in section_rows if r['cn'])
    total_en = sum(1 for r in section_rows if r['en'])
    lines.append(u'    合计         %5d   cn %5.1f%%   en %5.1f%%'
                 % (total, 100.0 * total_cn / total if total else 0,
                    100.0 * total_en / total if total else 0))
    lines.append('')
    lines.append(u'== 中文名解析（UIName → CSF）==')
    lines.append(u'  rulesmo 含 UIName 的段：%d，label 在 CSF 命中：%d（%.1f%%）'
                 % (ui_hits, ui_resolved,
                    100.0 * ui_resolved / ui_hits if ui_hits else 0))
    lines.append(u'  CSF 未包含的 label：%d 个' % len(ui_missing))
    for label in sorted(ui_missing.values())[:40]:
        lines.append(u'    - ' + label)
    lines.append('')
    lines.append(u'== fields.tsv ==')
    lines.append(u'  列定义：scope / key / desc / ref / chapter / default / '
                 u'only_types / exclude_types / requires_jumpjet / required / '
                 u'required_note（共 11 列）')
    lines.append(u'  源表格数据行：%d，按 (scope,key) 去重后：%d（合并 %d 行）'
                 % (len(field_records), builtin_count, merged_drop))
    lines.append(u'  内置（总纲抽取）行：%d；自动收集追加：%d；总行数：%d'
                 % (builtin_count, len(auto_rows), len(field_rows)))
    lines.append(u'  各 scope 行数（内置 + 自动收集 = 合计）：')
    for scope in SCOPE_NAMES:
        if scope in scope_counts:
            lines.append(u'    %-12s %5d + %5d = %5d'
                         % (scope, builtin_scope_counts.get(scope, 0),
                            scope_counts[scope] - builtin_scope_counts.get(scope, 0),
                            scope_counts[scope]))
    fields_total = len(field_rows)
    default_pct = (100.0 * default_count / builtin_count) if builtin_count else 0.0
    lines.append(u'  default 覆盖（内置 %d 条）：%d / %d（%.1f%%）'
                 % (builtin_count, default_count, builtin_count, default_pct))
    lines.append(u'  各 scope 的 default 数（有值 / 该 scope 内置行数）：')
    for scope in SCOPE_NAMES:
        if scope in builtin_scope_counts:
            lines.append(u'    %-12s %d / %d'
                         % (scope, builtin_default_counts.get(scope, 0),
                            builtin_scope_counts[scope]))
    lines.append(u'  default 前 20 条样例（scope / key => default）：')
    shown = 0
    for row in field_rows:
        if not row.get('default'):
            continue
        lines.append(u'    %-10s %-30s => %s'
                     % (row['scope'], row['key'], row['default']))
        shown += 1
        if shown >= 20:
            break
    lines.append(u'  desc 清洗（SPEC_V3 沿用）：剥离 ref 前缀的行 %d / %d；'
                 u'剥离后说明为空而保留原文的行 %d'
                 % (md_stats['ref_stripped'], len(field_records),
                    md_stats['strip_empty_kept']))
    for row in [r for r in field_rows if r['ref']][:5]:
        lines.append(u'    ref=%-12s desc=%s' % (row['ref'], row['desc'][:50]))
    lines.append(u'  适用类型限制（SPEC_V4 §1）：only/exclude 非空 %d 行'
                 u'（only_types %d / exclude_types %d）；requires_jumpjet=1 的 %d 行'
                 % (len(limit_rows), only_count, exclude_count, len(jumpjet_rows)))
    lines.append(u'    规则（对 desc 全文全局匹配，先 only 后 exclude）：')
    lines.append(u'      A) `非飞行载具和飞行步兵无效` / `非飞行单位无效` → requires_jumpjet=1')
    lines.append(u'      B) only：`非<target>无效` > `<target>专用` > '
                 u'`仅适用于 VehicleTypes/BuildingTypes/InfantryTypes/AircraftTypes`')
    lines.append(u'         target：建筑/建筑单位→building、载具/载具单位→vehicle、'
                 u'步兵→infantry、机场战机/飞机→aircraft')
    lines.append(u'      C) exclude：`<target>无效`（前面不是「非」），`X和Y无效` 逐个收')
    lines.append(u'      D) `飞行载具和飞行步兵无效`（无「非」前缀）等不写限制')
    lines.append(u'    全部含「无效/专用/仅」的行（%d 行：key / only / exclude / jumpjet / desc 前 34 字）：'
                 % len(keyword_rows))
    for row in keyword_rows:
        lines.append(u'    %-26s %-12s %-18s %-2s %s'
                     % (row['key'], row.get('only_types', '') or u'-',
                        row.get('exclude_types', '') or u'-',
                        row.get('requires_jumpjet', '') or u'-',
                        row['desc'][:34]))
    lines.append(u'  未归类（%d 行，无类型词的「无效」叙述句，按规范忽略）：'
                 % len(unclassified_rows))
    for row in unclassified_rows:
        lines.append(u'    %-26s %s' % (row['key'], row['desc'][:46]))
    lines.append(u'  指定 key 的类型限制自检：')
    probes = (
        ('AIBuildThis', 'only_types', 'building'),
        ('UndeploysInto', 'only_types', 'building'),
        ('DeploysInto', 'only_types', 'vehicle'),
        ('Crusher', 'only_types', 'vehicle'),
        ('Spawns', 'only_types', 'vehicle'),
        ('Bunkerable', 'only_types', 'vehicle'),
        ('Reload', 'exclude_types', 'aircraft'),
        ('EmptyReload', 'exclude_types', 'aircraft'),
        ('Turret', 'exclude_types', 'infantry'),
        ('IsGattling', 'exclude_types', 'infantry'),
        ('JumpjetHeight', 'requires_jumpjet', '1'),
        ('JumpJetAccel', 'requires_jumpjet', '1'),
        ('JumpjetClimb', 'requires_jumpjet', '1'),
        ('JumpjetSpeed', 'requires_jumpjet', '1'),
        ('JumpJetTurnRate', 'requires_jumpjet', '1'),
        ('JumpjetNoWobbles', 'requires_jumpjet', '1'),
        ('Speed', 'exclude_types', 'building'),
        ('Weight', 'exclude_types', 'building'),
        ('Size', 'exclude_types', 'building'),
        ('OpportunityFire', 'exclude_types', 'building'),
        ('OmniCrushResistant', 'exclude_types', 'building,aircraft'),
    )
    for probe_key, probe_field, probe_want in probes:
        rows = [r for r in field_rows if r['key'] == probe_key]
        values = [r.get(probe_field, '') for r in rows if r.get(probe_field)]
        if ',' in probe_want:
            wanted = probe_want.split(',')
            hit = any(all(w in value.split(',') for w in wanted) for value in values)
        else:
            hit = any(probe_want in value.split(',') for value in values)
        lines.append(u'    %-22s %-16s %-18s %s'
                     % (probe_key, probe_field, probe_want,
                        u'OK' if hit else (u'不存在该 key' if not rows else u'未命中')))
    lines.append(u'  关键 key 的 default 自检：')
    key_probe = ('Strength', 'Prerequisite', 'TechLevel', 'Owner', 'BuildLimit',
                 'ROF', 'Range', 'Damage', 'Burst', 'Projectile', 'Cooldown')
    key_default_hit = 0
    for key in key_probe:
        values = [row['default'] for row in field_rows
                  if row['key'] == key and row.get('default')]
        if values:
            key_default_hit += 1
        lines.append(u'    %-14s %s'
                     % (key, (u'有 default（%d 处，如 %s）'
                              % (len(values), values[0])) if values
                        else u'无 default（源 desc 未写默认值）'))
    lines.append(u'    有 default 的关键 key：%d / %d'
                 % (key_default_hit, len(key_probe)))
    lines.append(u'  关键 key 是否存在：')
    for key in ('Damage', 'Prerequisite', 'Armor', 'Verses', 'Image', 'UIName'):
        hit = [r for r in field_rows if r['key'] == key]
        lines.append(u'    %-14s %s' % (key, ('存在 (%d 处 scope=%s)'
                                              % (len(hit), ','.join(sorted(set(r['scope'] for r in hit)))))
                                        if hit else u'不存在'))
    lines.append(u'  跳过行数：%d' % len(field_skipped))
    reason_counts = {}
    for _line, reason, _row in field_skipped:
        reason_counts[reason] = reason_counts.get(reason, 0) + 1
    for reason, count in sorted(reason_counts.items(), key=lambda x: -x[1]):
        lines.append(u'    %-40s %d' % (reason, count))
    lines.append('')
    lines.append(u'== 自动收集字段（SPEC_V5 §1）==')
    lines.append(u'  口径：遍历 rulesmo.ini / artmo.ini 每个段，按段类型→scope'
                 u'（building/infantry/vehicle/aircraft→unit；weapon→weapon；'
                 u'projectile→projectile；warhead→warhead；superweapon→sw；'
                 u'animation/art→art）；只收 `Key=` 行且键名匹配 '
                 u'^[A-Za-z][A-Za-z0-9_.]*$；按 (scope, key 小写) 去重；'
                 u'出现次数 = 该键在对应 scope 所有段中的出现总次数。')
    lines.append(u'  各 scope（ini 实际出现 / 知识库已有 / 新增）：')
    for scope, actual, existing, added in auto_scope_stats:
        lines.append(u'    %-12s %5d / %5d / %5d' % (scope, actual, existing, added))
    lines.append(u'    合计         %5d / %5d / %5d'
                 % (auto_total_actual, auto_total_existing, auto_total_new))
    lines.append(u'  fields.tsv 总行数：%d（内置 %d + 自动收集 %d）'
                 % (len(field_rows), builtin_count, len(auto_rows)))
    lines.append(u'  自动收集条目 desc 为空且 chapter 以「自动收集」开头：%s'
                 % (u'全部符合' if auto_empty_ok else u'存在异常'))
    lines.append(u'  重复 (scope,key)：%d 行（应为 0）' % len(duplicate_rows))
    lines.append(u'  缺失字段出现次数 Top 50（scope / key / 次数）：')
    for row in top_missing:
        lines.append(u'    %-12s %-32s %d'
                     % (row['scope'], row['key'], row['auto_count']))
    lines.append(u'  自动收集样例（前 20 条：scope / key / chapter）：')
    for row in auto_rows[:20]:
        lines.append(u'    %-12s %-30s %s'
                     % (row['scope'], row['key'], row['chapter']))
    lines.append('')
    lines.append(u'== 必填字段（SPEC_V7 §1）==')
    lines.append(u'  规则（只认明确的硬性要求；建议性「不建议缺省/可缺省」与'
                 u'值要求「必须注册/必须两栖」等不计入）：')
    for token, value, note in REQUIRED_RULES:
        lines.append(u'    desc 含「%s」→ required=%s（required_note：%s）'
                     % (token, value, note))
    lines.append(u'  说明：SPEC_V7 原第 4 条「不能为空否则弹窗」→always 已按评审修正移除——'
                 u'该句是「若填写则不能为空」的值约束（art/Image 碎片模型），'
                 u'不是「必须存在的字段」，否则 artmo 段会大量误报；'
                 u'对应行已列入下方「未计入 required」清单。')
    lines.append(u'  命中 %d 行明细（scope / key / required / required_note / desc 前 40 字）：'
                 % len(required_rows))
    for row in required_rows:
        lines.append(u'    %-10s %-22s %-11s %-24s %s'
                     % (row['scope'], row['key'], row['required'],
                        row['required_note'], row['desc'][:40]))
    auto_required_ok = all(not r.get('required') and not r.get('required_note')
                           for r in auto_rows)
    lines.append(u'  自动收集条目 required/required_note 为空：%s'
                 % (u'OK' if auto_required_ok else u'异常'))
    lines.append(u'  未计入 required 的「必须/否则/缺省」条目：%d 行'
                 u'（原因 / key / desc 前 36 字）：' % len(required_unaccounted))
    for row, reason in required_unaccounted:
        lines.append(u'    %-34s %-22s %s'
                     % (reason, row['key'], row['desc'][:36]))
    lines.append('')
    lines.append(u'== 异常与说明 ==')
    lines.append(u'  1) CSF 的 WRTS 值块在文本数据后带「波名」子块（uint32 长度 + 明文字节）；'
                 u'按此解析后 LBL 结构与文件长度完全对齐，0 处重新同步。')
    lines.append(u'  2) artmo.ini 存在重复段名 GAOREFBB（2 次），按出现顺序各保留一行。')
    lines.append(u'  3) 注册名在 rulesmo 无对应段的条目（共 %d 个，主要是 artmo 动画与未使用注册）'
                 u'不产生 sections.tsv 行。' % (len(type_map) - sum(
                     1 for r in rules_rows if r['type'] not in ('global', 'other'))))
    lines.append(u'  4) UIName 中部分 label 在 ra2md.csf 中不存在（见上「CSF 未包含的 label」），'
                 u'这些段 cn 为空，属数据源缺失而非解析失败。')
    lines.append(u'  5) 总纲中 `Versus.<护甲名>=` 等列名含非 ASCII 的 key 不满足 SPEC 的 key 正则，'
                 u'已跳过（见跳过行数）。')
    lines.append(u'  6) weapon / projectile / warhead / animation 类段在 ini 中本就没有 '
                 u'UIName= 与 Name= 键（武器的中文名由所属单位的 UIName 决定），'
                 u'因此这些类型 cn/en 覆盖率为 0 属数据源事实，不是解析问题。')
    lines.append(u'  7) 第二章（注册表与注册机制）没有 `| 条目 | 取值 / 说明 |` 形状的表格，'
                 u'故 fields.tsv 中没有 scope=register 的行。')
    lines.append(u'  8) 搜索排序提示：数据序（file→type→line）下搜索 "PAN" 时，'
                 u'英文名含 Pandora 的建筑类段会排在 PANTHER 之前；'
                 u'建议 KnowledgeBase.Search 采用「注册名精确 > 名前缀 > 名片段 > cn/en 片段」的'
                 u'相关性排序（见下方自检数字）。')
    lines.append(u'  9) 适用类型规则按 SPEC_V4 §1 全面化（`非X无效`/`X专用`/'
                 u'`仅适用于 XxxTypes` → only；`X无效` → exclude；'
                 u'`非飞行载具和飞行步兵无效` → requires_jumpjet=1）；'
                 u'only/exclude 非空 %d 行、requires_jumpjet=1 行 %d。'
                 % (len(limit_rows), len(jumpjet_rows)))
    lines.append(u'  10) 口径核对：fields.tsv 内提到「无效/专用/仅」共 %d 行 = '
                 u'only/exclude 非空 %d 行 + 仅 requires_jumpjet %d 行 + 未归类 %d 行。'
                 u'总纲中另有 3 行同词（TIBERIUM_PROOF / VEIN_PROOF / TIBERIUM_HEAL，'
                 u'护甲表表头非「条目/取值说明」）不属于字段表，故未计入。'
                 % (len(keyword_rows), len(limit_rows), jumpjet_only_count,
                    len(unclassified_rows)))
    panther_rules_line = [r['line'] for r in section_rows
                          if r['name'].upper() == 'PANTHER'
                          and r['file'] == 'rulesmo']
    expected_rules, expected_art, expected_panther = 4744, 4538, 21135
    lines.append(u'  11) 段统计基线：SPEC_V7 期望 rulesmo %d 段 + artmo %d 段 = %d 段、'
                 u'PANTHER 第 %d 行。本机当前 rulesmo.ini = %d 行 / %d 字节 / %d 段，'
                 u'artmo.ini = %d 行 / %d 字节 / %d 段，PANTHER 第 %s 行，'
                 u'sections.tsv = %d 行；与期望相差 rulesmo %+d 段、artmo %+d 段、'
                 u'PANTHER %s。若差值非 0，说明本机 ini 与 SPEC 基线不是同一版本，'
                 u'重跑本脚本即按当前 ini 生成（fields.tsv 自动收集部分也随之取自当前 ini）。'
                 % (expected_rules, expected_art, expected_rules + expected_art,
                    expected_panther,
                    len(rules_lines), os.path.getsize(rules_path), len(rules_sections),
                    len(art_lines), os.path.getsize(art_path), len(art_sections),
                    panther_rules_line[0] if panther_rules_line else u'-',
                    len(section_rows),
                    len(rules_sections) - expected_rules,
                    len(art_sections) - expected_art,
                    (u'一致' if panther_rules_line
                     and panther_rules_line[0] == expected_panther
                     else u'不一致（%s vs %d）'
                     % (panther_rules_line[0] if panther_rules_line else u'-',
                        expected_panther))))
    lines.append(u'  12) fields.tsv 行数 = 内置 %d + 自动收集 %d = %d'
                 u'（SPEC 预期 462+1813=2275，差 %+d）；自动收集数量随当前 ini 版本变化，'
                 u'回到 SPEC 基线版本的 ini 时会回到 1813（本机当前少 %d 个键）。'
                 % (builtin_count, len(auto_rows), len(field_rows),
                    len(field_rows) - 2275, 1813 - len(auto_rows)))
    lines.append('')
    lines.append(u'== 自检 ==')
    lines.append(u'  sections.tsv 行数：%d（= 本机 rulesmo %d 段 + artmo %d 段；'
                 u'SPEC_V7 期望 4744 + 4538 = 9282，差异见「异常与说明」第 11 条）'
                 % (len(section_rows), len(rules_sections), len(art_sections)))
    panther = [r for r in section_rows if r['name'].upper() == 'PANTHER']
    lines.append(u'  PANTHER 记录数：%d' % len(panther))
    for row in panther:
        lines.append(u'    %s / %s / %s / cn=%s / en=%s / label=%s / line=%d'
                     % (row['file'], row['type'], row['name'], row['cn'], row['en'],
                        row['label'], row['line']))
    for query in (u'圣骑士', u'panther', u'PAN'):
        hit_count, order_rank, rel_rank, head = search_rank(section_rows, query)
        lines.append(u'    搜索 %-8s 命中 %4d 条；PANTHER 数据序名次 %-4s，相关性序名次 %-4s'
                     % (query, hit_count, order_rank if order_rank else u'未命中',
                        rel_rank if rel_rank else u'未命中'))
        lines.append(u'      相关性序前 8：%s' % u','.join(head[:8]))
    lines.append(u'  fields.tsv 行数：%d（内置 %d + 自动收集 %d；'
                 u'SPEC 预期 ≈ 462+1813=2275，以当前 ini 实测为准）'
                 % (len(field_rows), builtin_count, len(auto_rows)))
    lines.append(u'  fields.tsv 不同 key 数：%d；重复 (scope,key)：%d 行（应为 0）'
                 % (len(set(r['key'] for r in field_rows)), len(duplicate_rows)))
    lines.append(u'  自动收集条目 desc 为空且 chapter 以「自动收集」开头：%s'
                 % (u'OK' if auto_empty_ok else u'异常'))
    lines.append(u'  旧 462 条抽查（desc 未被覆盖）：')
    for spot_key in ('Prerequisite', 'Strength', 'AIBuildThis', 'JumpjetHeight'):
        spot_rows = [r for r in field_rows
                     if r['key'] == spot_key and not r.get('auto')]
        if not spot_rows:
            lines.append(u'    %-16s 不存在' % spot_key)
            continue
        spot = spot_rows[0]
        lines.append(u'    %-16s desc=%r default=%r only=%r jump=%r'
                     % (spot_key, spot['desc'][:16], spot.get('default'),
                        spot.get('only_types'), spot.get('requires_jumpjet')))
    lines.append(u'  fields.tsv 列数：11（scope/key/desc/ref/chapter/default/'
                 u'only_types/exclude_types/requires_jumpjet/required/required_note），'
                 u'default 非空：%d / %d（%.1f%%）'
                 % (default_count, builtin_count, default_pct))
    lines.append(u'  fields.tsv required 非空：%d 行（%s）'
                 % (len(required_rows),
                    u'；'.join(u'%s=%s' % (r['key'], r['required'])
                              for r in required_rows)))
    lines.append(u'  required 未计入候选：%d 行（明细见「必填字段」小节）'
                 % len(required_unaccounted))
    lines.append(u'  fields.tsv only_types/exclude_types 非空：%d 行（only %d / exclude %d）'
                 % (len(limit_rows), only_count, exclude_count))
    lines.append(u'  fields.tsv requires_jumpjet=1：%d 行（%s）'
                 % (len(jumpjet_rows),
                    u','.join(r['key'] for r in jumpjet_rows)))
    lines.append(u'  fields.tsv desc 已剥离 ref 前缀：%d 行（剥离后为空保留原文 %d 行）'
                 % (md_stats['ref_stripped'], md_stats['strip_empty_kept']))
    lines.append(u'  fields.tsv default 为空的常见情形：desc 未写「默认/缺省」措辞，'
                 u'或只写了「默认值未知 / 默认与 X 相同」这类无具体取值的话。')
    keys = set(r['key'] for r in field_rows)
    lines.append(u'  关键 key：%s'
                 % u'  '.join(u'%s=%s' % (k, u'有' if k in keys else u'无')
                              for k in ('Damage', 'Prerequisite', 'Armor', 'Verses',
                                        'Image', 'UIName', 'Elbumn')))
    report = u'\n'.join(lines) + u'\n'
    with open(report_path, 'w', encoding='utf-8', newline='\n') as handle:
        handle.write(report)

    # ---------------- 自检输出 ----------------
    print('')
    print('输出文件：')
    print('  ' + sections_path)
    print('  ' + fields_path)
    print('  ' + report_path)
    print('')
    print('sections.tsv：%d 行（rulesmo %d + artmo %d）'
          % (len(section_rows), len(rules_rows), len(art_rows)))
    print('  段头：rulesmo 纯 %d / 含注释 %d；artmo 纯 %d / 含注释 %d'
          % (rules_pure, len(rules_sections), art_pure, len(art_sections)))
    note_samples = [r for r in art_rows if r.get('note')][:3]
    for row in note_samples:
        print('  带注释 artmo 段样例：line %d  %s  en=%s'
              % (row['line'], row['name'], row['en']))
    print('fields.tsv：%d 行（内置 %d + 自动收集 %d；11 列，'
          'default 覆盖 %d / %d = %.1f%%，only/exclude 非空 %d 行：'
          'only %d / exclude %d，requires_jumpjet=1 %d 行，required 非空 %d 行，'
          '重复 (scope,key) %d 行）'
          % (len(field_rows), builtin_count, len(auto_rows),
             default_count, builtin_count,
             100.0 * default_count / builtin_count if builtin_count else 0,
             len(limit_rows), only_count, exclude_count, len(jumpjet_rows),
             len(required_rows), len(duplicate_rows)))
    print('  自动收集：ini 实际 (scope,key) %d 个，知识库已有 %d，新增 %d'
          % (auto_total_actual, auto_total_existing, auto_total_new))
    print('  各 scope（实际 / 已有 / 新增 / fields.tsv 合计）：')
    for scope, actual, existing, added in auto_scope_stats:
        print('    %-12s %5d / %5d / %5d / %5d'
              % (scope, actual, existing, added, scope_counts.get(scope, 0)))
    print('  自动收集样例（前 20 条：scope / key / chapter）：')
    for row in auto_rows[:20]:
        print('    %-12s %-30s %s'
              % (row['scope'], row['key'], row['chapter']))
    print('  旧 462 条抽查：')
    for spot_key in ('Prerequisite', 'Strength', 'AIBuildThis', 'JumpjetHeight'):
        spot_rows = [r for r in field_rows
                     if r['key'] == spot_key and not r.get('auto')]
        if spot_rows:
            spot = spot_rows[0]
            print('    %-16s desc=%r default=%r only=%r jump=%r'
                  % (spot_key, spot['desc'][:16], spot.get('default'),
                     spot.get('only_types'), spot.get('requires_jumpjet')))
        else:
            print('    %-16s 不存在' % spot_key)
    print('  必填字段命中（%d 行：scope / key / required / required_note）：'
          % len(required_rows))
    print('    （SPEC_V7 原「不能为空否则弹窗」→always 已移除：值约束非必填，')
    print('      已并入下方未计入清单，避免 artmo 大量误报）')
    for row in required_rows:
        print('    %-10s %-22s %-11s %s'
              % (row['scope'], row['key'], row['required'],
                 row['required_note']))
    print('  未计入 required 的「必须/否则/缺省」条目：%d 行（原因 / key）'
          % len(required_unaccounted))
    for row, reason in required_unaccounted:
        print('    %-34s %-22s' % (reason, row['key']))
    print('  desc 剥离 ref 前缀：%d 行（剥离后为空保留原文 %d 行）'
          % (md_stats['ref_stripped'], md_stats['strip_empty_kept']))
    print('  default 样例（有值）：')
    shown = 0
    for row in field_rows:
        if row.get('default'):
            print('    %-10s %-30s => %s'
                  % (row['scope'], row['key'], row['default']))
            shown += 1
            if shown >= 5:
                break
    print('  全部含「无效/专用/仅」的行（%d 行：key / only / exclude / jumpjet）'
          % len(keyword_rows))
    for row in keyword_rows:
        print('    %-26s %-12s %-18s %-2s %s'
              % (row['key'], row.get('only_types', '') or '-',
                 row.get('exclude_types', '') or '-',
                 row.get('requires_jumpjet', '') or '-', row['desc'][:34]))
    print('  未归类（%d 行）' % len(unclassified_rows))
    for row in unclassified_rows:
        print('    %-26s %s' % (row['key'], row['desc'][:46]))
    print('  指定 key 自检：')
    for probe_key, probe_field, probe_want in probes:
        rows = [r for r in field_rows if r['key'] == probe_key]
        values = [r.get(probe_field, '') for r in rows if r.get(probe_field)]
        if ',' in probe_want:
            wanted = probe_want.split(',')
            hit = any(all(w in value.split(',') for w in wanted) for value in values)
        else:
            hit = any(probe_want in value.split(',') for value in values)
        print('    %-22s %-16s %-18s %s'
              % (probe_key, probe_field, probe_want,
                 'OK' if hit else ('（无此 key）' if not rows else 'MISS')))
    print('')
    print('sections.tsv 前 3 行：')
    print('  file\ttype\tname\tcn\ten\tlabel\tline')
    for row in section_rows[:3]:
        print('  ' + '\t'.join(clean_field(x) for x in
                               [row['file'], row['type'], row['name'], row['cn'],
                                row['en'], row['label'], str(row['line'])]))
    print('fields.tsv 前 3 行：')
    print('  scope\tkey\tdesc\tref\tchapter\tdefault\tonly_types\texclude_types\trequires_jumpjet\trequired\trequired_note')
    for row in field_rows[:3]:
        print('  ' + '\t'.join(clean_field(x) for x in
                               [row['scope'], row['key'], row['desc'], row['ref'],
                                row['chapter'], row.get('default', ''),
                                row.get('only_types', ''),
                                row.get('exclude_types', ''),
                                row.get('requires_jumpjet', ''),
                                row.get('required', ''),
                                row.get('required_note', '')]))

    # PANTHER 校验
    panthers = [r for r in section_rows if r['name'].upper() == 'PANTHER']
    print('')
    print('PANTHER 记录：%d 条' % len(panthers))
    for row in panthers:
        print('  ' + '\t'.join(clean_field(x) for x in
                               [row['file'], row['type'], row['name'], row['cn'],
                                row['en'], row['label'], str(row['line'])]))

    print('')
    print('模拟搜索（PANTHER 名次：数据序 / 相关性序）：')
    for query in (u'圣骑士', u'panther', u'PAN'):
        hit_count, order_rank, rel_rank, head = search_rank(section_rows, query)
        flag = 'OK' if (rel_rank is not None and rel_rank <= 20) else 'MISS'
        print(u'  %-8s 命中 %4d 条；数据序 %-4s 相关性序 %-4s [%s]  相关性序前8=%s'
              % (query, hit_count, order_rank if order_rank else '未命中',
                 rel_rank if rel_rank else '未命中', flag, ','.join(head[:8])))
    print('')
    print('关键字段 key 检查：')
    keys = set(r['key'] for r in field_rows)
    for key in ('Damage', 'Prerequisite', 'Armor', 'Verses', 'Image'):
        print('  %-14s %s' % (key, 'OK' if key in keys else 'MISSING'))
    print('')
    print('各类型段数：')
    for typ in TYPE_ORDER:
        if type_counts.get(typ):
            print('  %-12s %d' % (typ, type_counts[typ]))
    print('')
    print('完成。')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
