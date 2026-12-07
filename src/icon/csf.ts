/**
 * Westwood CSF v3 字符串表读写（图标工坊后端，零第三方依赖）
 *
 * 实测结构（ra2md.csf，274,057 字节 / 4,854 label）：
 * - 24 字节头：`" FSC"` + version(4) + numLabels(4) + numStrings(4) + unused(4) + language(4)；
 * - 逐条记录：`" LBL"` + numStrings(4) + labelLen(4) + label ASCII 字节（**不含 NUL**）；
 * - 每条字符串块：`" RTS"` 或 `"WRTS"` + 字符数(4) + 字符数×2 字节（字节 ^0xFF 后按 UTF-16LE 解码）；
 *   WRTS 在文本之后还有 uint32 波名长度 + 波名子块，必须原样保留；
 * - 本文件所有记录连续排列到 EOF（实测无填充、无尾部垃圾）。
 *
 * 写回策略：
 * - 未修改的 label 原样保留其 chunk 结构与 WRTS 波名数据（只重建外层标签/头）；
 * - 修改文本只替换首个字符串块的文本，保留块类型与其余子块；
 * - 新增 label 追加 `LBL + RTS`；
 * - 写后重新解析自校验（label 数/文本数/指针到 EOF）。
 *
 * 本文件为纯函数/内存文档，不读写磁盘。
 */

export interface CsfChunk {
  /** ' RTS'（普通文本）或 'WRTS'（文本 + 波名子块） */
  type: ' RTS' | 'WRTS';
  text: string;
  /** WRTS 的波名子块原始字节（原样保留） */
  waveData?: Buffer;
}

export interface CsfRecord {
  label: string;
  chunks: CsfChunk[];
}

export interface CsfParseResult {
  version: number;
  numLabels: number;
  numStrings: number;
  unused: number;
  language: number;
  records: CsfRecord[];
  errors: string[];
}

const MAGIC = Buffer.from([0x20, 0x46, 0x53, 0x43]); // " FSC"
const ID_LBL = Buffer.from(' LBL', 'latin1');
const ID_RTS = Buffer.from(' RTS', 'latin1');
const ID_WRTS = Buffer.from('WRTS', 'latin1');
/** label 合法字符（ASCII 可见字符；真实文件均为 Name:/GUI: 等） */
const LABEL_RE = /^[\x20-\x7e]{1,255}$/;
const MAX_CHUNKS = 32;

function readU32(buf: Buffer, pos: number): number {
  return buf.readUInt32LE(pos);
}

function writeU32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value >>> 0, 0);
  return out;
}

/** 解析 CSF 字节流为可编辑文档；结构损坏时抛中文错误（便于保存前校验）。 */
export function parseCsf(data: Uint8Array | Buffer): CsfParseResult {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (buf.length < 24) throw new Error('CSF 文件过短（不足 24 字节文件头）');
  if (!buf.subarray(0, 4).equals(MAGIC)) throw new Error('不是 Westwood CSF 文件（缺少 " FSC" 魔数）');
  const version = readU32(buf, 4);
  const numLabels = readU32(buf, 8);
  const numStrings = readU32(buf, 12);
  const unused = readU32(buf, 16);
  const language = readU32(buf, 20);
  if (version !== 3) throw new Error(`仅支持 CSF v3（实际版本 ${version}）`);

  const records: CsfRecord[] = [];
  const errors: string[] = [];
  let pos = 24;
  while (pos < buf.length) {
    if (pos + 4 > buf.length) {
      errors.push(`位置 ${pos}：文件尾部不完整`);
      break;
    }
    if (!buf.subarray(pos, pos + 4).equals(ID_LBL)) {
      // 兼容极少数文件在记录间有 2 字节填充
      if (pos + 6 <= buf.length && buf.subarray(pos + 2, pos + 6).equals(ID_LBL)) {
        pos += 2;
      } else {
        throw new Error(`位置 ${pos} 处期望 " LBL"（CSF 结构损坏）`);
      }
    }
    pos += 4;
    if (pos + 8 > buf.length) throw new Error(`位置 ${pos}：label 头被截断`);
    const nstr = readU32(buf, pos);
    const llen = readU32(buf, pos + 4);
    pos += 8;
    if (llen === 0 || llen > 4096 || pos + llen > buf.length) {
      throw new Error(`位置 ${pos}：label 长度异常（${llen}）`);
    }
    const label = buf.subarray(pos, pos + llen).toString('latin1');
    pos += llen;
    if (!LABEL_RE.test(label)) throw new Error(`label 含非法字符：${JSON.stringify(label)}`);
    if (nstr === 0 || nstr > MAX_CHUNKS) throw new Error(`label ${label} 的字符串块数量异常（${nstr}）`);

    const chunks: CsfChunk[] = [];
    for (let k = 0; k < nstr; k += 1) {
      if (pos + 8 > buf.length) throw new Error(`label ${label} 的字符串块被截断`);
      const tag = buf.subarray(pos, pos + 4);
      const isRts = tag.equals(ID_RTS);
      const isWrts = tag.equals(ID_WRTS);
      if (!isRts && !isWrts) throw new Error(`label ${label} 的字符串块 id 异常（${JSON.stringify(tag.toString('latin1'))}）`);
      pos += 4;
      const charCount = readU32(buf, pos);
      pos += 4;
      if (charCount > 4_194_304) throw new Error(`label ${label} 的文本长度异常（${charCount}）`);
      const byteCount = charCount * 2;
      if (pos + byteCount > buf.length) throw new Error(`label ${label} 的文本数据被截断`);
      const rawText = Buffer.allocUnsafe(byteCount);
      for (let i = 0; i < byteCount; i += 1) rawText[i] = buf[pos + i] ^ 0xff;
      pos += byteCount;
      const text = rawText.toString('utf16le');
      const chunk: CsfChunk = { type: isWrts ? 'WRTS' : ' RTS', text };
      if (isWrts) {
        if (pos + 4 > buf.length) throw new Error(`label ${label} 的 WRTS 波名长度被截断`);
        const waveLen = readU32(buf, pos);
        pos += 4;
        if (pos + waveLen > buf.length) throw new Error(`label ${label} 的 WRTS 波名数据被截断`);
        chunk.waveData = Buffer.from(buf.subarray(pos, pos + waveLen));
        pos += waveLen;
      }
      chunks.push(chunk);
    }
    records.push({ label, chunks });
  }

  // 结构校验（统计与文件头不一致时只记 errors，由调用方决定是否接受）
  if (records.length !== numLabels) errors.push(`头部声明 ${numLabels} 个 label，实际解析 ${records.length} 个`);
  const actualStrings = records.reduce((sum, record) => sum + record.chunks.length, 0);
  if (actualStrings !== numStrings) errors.push(`头部声明 ${numStrings} 个字符串，实际解析 ${actualStrings} 个`);
  if (pos !== buf.length) errors.push(`解析结束位置 ${pos} 与文件长度 ${buf.length} 不一致`);
  if (errors.length > 0) throw new Error(`CSF 结构校验失败：${errors.join('；')}`);
  return { version, numLabels, numStrings, unused, language, records, errors };
}

/** 可编辑 CSF 文档：内存内合并 label，写出时保持未修改记录原样。 */
export class CsfDocument {
  version = 3;
  unused = 0;
  language = 0;
  records: CsfRecord[] = [];
  private index = new Map<string, number>();

  static parse(data: Uint8Array | Buffer): CsfDocument {
    const parsed = parseCsf(data);
    const doc = new CsfDocument();
    doc.version = parsed.version;
    doc.unused = parsed.unused;
    doc.language = parsed.language;
    doc.records = parsed.records;
    doc.reindex();
    return doc;
  }

  static empty(language = 0): CsfDocument {
    const doc = new CsfDocument();
    doc.language = language;
    doc.records = [];
    doc.reindex();
    return doc;
  }

  private reindex(): void {
    this.index.clear();
    for (let i = 0; i < this.records.length; i += 1) {
      const key = this.records[i].label.toLowerCase();
      if (!this.index.has(key)) this.index.set(key, i);
    }
  }

  /** 按 label（大小写不敏感）取首条文本；不存在返回 undefined */
  get(label: string): string | undefined {
    const idx = this.index.get(String(label || '').trim().toLowerCase());
    if (idx == null) return undefined;
    const chunk = this.records[idx].chunks[0];
    return chunk ? chunk.text : '';
  }

  has(label: string): boolean {
    return this.index.has(String(label || '').trim().toLowerCase());
  }

  /** 实际存储的 label 原文（大小写以文件为准） */
  actualLabel(label: string): string | null {
    const idx = this.index.get(String(label || '').trim().toLowerCase());
    return idx == null ? null : this.records[idx].label;
  }

  count(): number {
    return this.records.length;
  }

  totalStrings(): number {
    return this.records.reduce((sum, record) => sum + record.chunks.length, 0);
  }

  /** 删除 label（自建图标回滚时移除新建的 CSF 标签）；返回是否存在并删除。 */
  removeLabel(label: string): boolean {
    const idx = this.index.get(String(label || '').trim().toLowerCase());
    if (idx == null) return false;
    this.records.splice(idx, 1);
    this.reindex();
    return true;
  }

  /** 设置/新增 label 文本；返回动作。文本必须是字符串（可用空串）。 */
  setString(label: string, text: string): 'add' | 'update' | 'unchanged' {
    const trimmed = String(label || '').trim();
    if (!LABEL_RE.test(trimmed)) throw new Error(`CSF label 非法（只允许 ASCII 可见字符）：${JSON.stringify(label)}`);
    const value = String(text ?? '');
    const idx = this.index.get(trimmed.toLowerCase());
    if (idx == null) {
      this.records.push({ label: trimmed, chunks: [{ type: ' RTS', text: value }] });
      this.reindex();
      return 'add';
    }
    const record = this.records[idx];
    if (record.chunks.length === 0) {
      record.chunks.push({ type: ' RTS', text: value });
      return 'update';
    }
    const first = record.chunks[0];
    if (first.text === value) return 'unchanged';
    first.text = value;
    return 'update';
  }

  /** 序列化为 CSF 字节（重新计算头部计数；保留所有 WRTS 子块）。 */
  toBytes(): Buffer {
    const chunks: Buffer[] = [Buffer.concat([MAGIC, writeU32(this.version), writeU32(this.records.length), writeU32(this.totalStrings()), writeU32(this.unused), writeU32(this.language)])];
    for (const record of this.records) {
      const labelBuf = Buffer.from(record.label, 'latin1');
      chunks.push(ID_LBL, writeU32(record.chunks.length), writeU32(labelBuf.length), labelBuf);
      for (const chunk of record.chunks) {
        const textBuf = Buffer.from(chunk.text, 'utf16le');
        if (textBuf.length !== chunk.text.length * 2) {
          throw new Error(`label ${record.label} 的文本无法编码为 UTF-16LE（含孤立代理项）`);
        }
        const xored = Buffer.allocUnsafe(textBuf.length);
        for (let i = 0; i < textBuf.length; i += 1) xored[i] = textBuf[i] ^ 0xff;
        chunks.push(chunk.type === 'WRTS' ? ID_WRTS : ID_RTS, writeU32(chunk.text.length), xored);
        if (chunk.type === 'WRTS') {
          const wave = chunk.waveData ?? Buffer.alloc(0);
          chunks.push(writeU32(wave.length), wave);
        }
      }
    }
    return Buffer.concat(chunks);
  }

  /** 序列化并重新解析自校验；失败抛错（写盘前调用）。 */
  toVerifiedBytes(): Buffer {
    const bytes = this.toBytes();
    const check = parseCsf(bytes);
    if (check.records.length !== this.records.length) throw new Error('CSF 自校验失败：label 数不一致');
    if (check.numStrings !== this.totalStrings()) throw new Error('CSF 自校验失败：字符串数不一致');
    const sample = this.records[0];
    if (sample && check.records[0] && check.records[0].label !== sample.label) {
      throw new Error('CSF 自校验失败：首条 label 不一致');
    }
    return bytes;
  }
}
