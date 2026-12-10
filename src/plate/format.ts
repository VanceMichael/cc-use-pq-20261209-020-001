import { ProofFault, integer, key, reject } from '../errors.js';
import { BufferSink, Cursor, finger, hashBytes, plateCap, rasterCap, sha } from './binary.js';
import { decodeRow, encodeRow } from './runs.js';

const signature = 'INKB';
const version = 1;
const rowEntryBytes = 2 + hashBytes;
export const inks = ['black', 'gold', 'blue', 'red'] as const;
export type Ink = typeof inks[number];

/** 固定文件头：识别码 4 + 版本 1 + 目录长度 2 + 目录摘要 32。 */
export const inkFixedHeader = 4 + 1 + 2 + hashBytes;
export const catalogMax = 24 + 24 + 8 + rasterCap * rowEntryBytes;

export interface ParsedCatalog {
  readonly header: PlateHeader;
  readonly lineSizes: number[];
  readonly hashes: Buffer[];
}

export interface PlateHeader {
  readonly studio: string;
  readonly id: string;
  readonly revision: number;
  readonly ink: Ink;
  readonly width: number;
  readonly height: number;
}

export interface PlateDraft extends PlateHeader {
  readonly rows: readonly (readonly number[])[];
}

export interface LineIdentity {
  readonly line: number;
  readonly offset: number;
  readonly count: number;
  readonly digest: string;
}

export type InspectedLine = LineIdentity & (
  { readonly status: 'ok'; readonly values: Uint8Array } |
  { readonly status: 'bad'; readonly reason: string; readonly detail: string }
);

export interface PlateScan {
  readonly header: PlateHeader;
  readonly fingerprint: string;
  readonly lines: readonly InspectedLine[];
}

export function readInk(value: unknown): Ink {
  if (typeof value !== 'string' || !inks.some(ink => ink === value)) {
    reject('format', '未知印色');
  }
  return value as Ink;
}

function validate(header: PlateHeader): void {
  key(header.studio, '制版室');
  key(header.id, '印版号码');
  integer(header.revision, 1, 65535, '版号');
  readInk(header.ink);
  integer(header.height, 1, rasterCap, '印版高');
  integer(header.width, 1, rasterCap, '印版宽');
}

function headerBytes(header: PlateHeader): BufferSink {
  return new BufferSink(24 + 24 + 8 + rasterCap * rowEntryBytes)
    .text(header.studio, 24).text(header.id, 24).short(header.revision)
    .byte(inks.indexOf(header.ink)).short(header.width).short(header.height);
}

export function encodePlate(draft: PlateDraft): Buffer {
  validate(draft);
  if (draft.rows.length !== draft.height) {
    reject('length', '画幅高度和行数不符');
  }
  const directory = headerBytes(draft);
  const rows: Buffer[] = [];
  let dataBytes = 0;
  for (const values of draft.rows) {
    if (values.length !== draft.width) {
      reject('range', '画幅宽度和色量个数不符');
    }
    const row = encodeRow(values);
    directory.short(row.length).bytes(sha(row));
    rows.push(row);
    dataBytes += row.length;
    if (dataBytes > plateCap) {
      reject('limit', '印版像素无法装入本格式允许的大小');
    }
  }
  const index = directory.finish();
  const output = new BufferSink(plateCap).bytes(Buffer.from(signature)).byte(version).short(index.length)
    .bytes(sha(index)).bytes(index);
  for (const row of rows) {
    output.bytes(row);
  }
  return output.finish();
}

/**
 * 解析 INKB 目录（固定头之后的目录字节）。offsetBase 用于把错误偏移
 * 还原成完整来件中的绝对位置；片段交接件单独携带目录时传 0。
 */
export function parseCatalog(directory: Buffer, offsetBase = 0): ParsedCatalog {
  const body = new Cursor(directory, offsetBase);
  const header = {
    studio: body.text(24), id: body.text(24), revision: body.short(),
    ink: inks[body.byte()], width: body.short(), height: body.short(),
  };
  validate(header);
  const lineSizes: number[] = [];
  const hashes: Buffer[] = [];
  for (let row = 0; row < header.height; row += 1) {
    lineSizes.push(integer(body.short(), 5, 2 + header.width * 3, '行长度'));
    hashes.push(body.bytes(hashBytes));
  }
  body.end();
  return { header, lineSizes, hashes };
}

export interface PlateCatalogView extends ParsedCatalog {
  readonly catalog: Buffer;
  readonly catalogHash: Buffer;
}

/** 读取完整印版来件的固定头与目录，供只携带真实行片段的交接件复用边界。 */
export function readPlateCatalog(bytes: Buffer): PlateCatalogView {
  if (bytes.length > plateCap) {
    reject('limit', '印版来件超过大小限制');
  }
  return readHeader(new Cursor(bytes));
}

function readHeader(reader: Cursor): PlateCatalogView {
  reader.tag(signature);
  if (reader.byte() !== version) {
    reject('format', '未知印版版本', 4);
  }
  const size = reader.short();
  if (size > catalogMax) {
    reject('limit', '印版目录大小超过上限');
  }
  const catalogHash = reader.bytes(hashBytes);
  const start = reader.offset;
  const catalog = reader.bytes(size);
  if (!sha(catalog).equals(catalogHash)) {
    reject('digest', '目录校验失败，无法识别行边界', start);
  }
  const parsed = parseCatalog(catalog, start);
  return { ...parsed, catalog, catalogHash };
}

export function scanPlate(bytes: Buffer): PlateScan {
  if (bytes.length > plateCap) {
    reject('limit', '印版来件超过大小限制');
  }
  const stream = new Cursor(bytes);
  const { header, lineSizes, hashes } = readHeader(stream);
  if (lineSizes.reduce((sum, length) => sum + length, 0) !== stream.remaining) {
    reject('length', '印版目录与来件长度不符', stream.offset);
  }
  const lines = lineSizes.map((count, line): InspectedLine => {
    const offset = stream.offset;
    const expected = hashes[line];
    const identity = { line, offset, count, digest: expected.toString('hex') };
    const input = stream.bytes(count);
    if (!sha(input).equals(expected)) {
      return { ...identity, status: 'bad', reason: 'digest', detail: '该行实际字节未通过目录核验' };
    }
    try {
      return { ...identity, status: 'ok', values: decodeRow(input, header.width, offset) };
    } catch (error) {
      if (!(error instanceof ProofFault)) throw error;
      return { ...identity, status: 'bad', reason: error.code, detail: error.message };
    }
  });
  return { header, fingerprint: finger(bytes), lines };
}
