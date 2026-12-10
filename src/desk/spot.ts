import { ProofFault, integer, key, paperText, reject } from '../errors.js';
import { finger, rasterCap } from '../plate/binary.js';
import {
  inkFixedHeader, inks, readPlateCatalog,
  type Ink, type LineIdentity, type PlateHeader, type PlateScan,
} from '../plate/format.js';
import { decodeRow, maxTone } from '../plate/runs.js';
import type { Obstruction, LayerEvidence } from './impression.js';
import { Depot, refKey, type PlateRef } from './depot.js';
import {
  inBox, layerCap, orderedTotals, placed, transformed, validateBox,
  type Box, type Layer, type Work,
} from './layout.js';

/**
 * 指定小幅范围的打样作业。窗口使用纸面坐标（与 Work 的 width/height、
 * 各层 x/y 套准同一坐标系），小样只复算窗口内的点；窗口外的坏行不会
 * 阻塞出具。
 */
export interface SpotOrder {
  readonly name: string;
  readonly station: string;
  readonly width: number;
  readonly height: number;
  readonly window: Box;
  readonly pointBudget: number;
  readonly inkBudget: Readonly<Partial<Record<Ink, number>>>;
  readonly layers: readonly Layer[];
}

export interface RowSpan {
  /** 与窗口相交的最小印版行号（含）。 */
  readonly first: number;
  /** 与窗口相交的最大印版行号（含）。 */
  readonly last: number;
}

export interface SpotMissingSegment extends LineIdentity {
  readonly layer: string;
  readonly reason: string;
  readonly detail: string;
}

export interface SpotLayerReport {
  readonly name: string;
  readonly plate: PlateRef;
  readonly digest: string;
  readonly ink: Ink;
  readonly rotate: Layer['rotate'];
  readonly span: RowSpan | null;
  readonly needed: readonly number[];
  /** 本次来件目录中全部坏行（含小样窗口外的行），便于值守台诊断运输损伤。 */
  readonly arrivalBad: readonly number[];
  /** 确实压到小样窗口、因而无法确认的行段（出具阻塞项）。 */
  readonly missing: readonly SpotMissingSegment[];
  readonly fragments: readonly LineIdentity[];
  readonly fragmentBytes: number;
  readonly amount: number;
  readonly active: number;
  readonly error?: string;
}

export interface SpotImpression {
  readonly name: string;
  readonly station: string;
  readonly window: Box;
  readonly supported: boolean;
  readonly issueCount: number;
  readonly issues: readonly Obstruction[];
  readonly inkUse: Readonly<Record<string, number>>;
  readonly marked: number;
  readonly peak: number;
  readonly bitmapDigest: string;
  readonly layers: readonly SpotLayerReport[];
  readonly evidence: readonly LayerEvidence[];
  readonly missing: readonly SpotMissingSegment[];
  readonly fragmentLines: number;
  readonly fragmentBytes: number;
}

export interface SpotFragment {
  readonly line: number;
  readonly identity: LineIdentity;
  readonly payload: Buffer;
  readonly values: Uint8Array;
}

export interface SpotBundle {
  readonly layer: Layer;
  readonly header: PlateHeader;
  readonly catalog: Buffer;
  readonly catalogHash: Buffer;
  readonly span: RowSpan;
  readonly fragments: readonly SpotFragment[];
}

export interface SpotRun {
  readonly report: SpotImpression;
  readonly raster: Buffer;
  /** 与 order.layers 等长；来源缺失或与窗口无交集时为 null。 */
  readonly bundles: readonly (SpotBundle | null)[];
}

/** 调用方可能使用的同义类型名。 */
export type SpotReport = SpotImpression;
export type SpotProof = SpotImpression;
export type SpotRequest = SpotOrder;
export type SpotWindow = Box;

/** 片段交接件回读时，每层提供的目录与已核验行负载。 */
export interface PacketFragmentLayer {
  readonly layer: Layer;
  readonly header: PlateHeader;
  readonly lineSizes: readonly number[];
  readonly hashes: readonly Buffer[];
  readonly catalogLength: number;
  readonly catalog: Buffer;
  readonly catalogHash: Buffer;
  readonly payloads: ReadonlyMap<number, Buffer>;
}

export function validateSpot(order: SpotOrder): void {
  paperText(order.name, '打样作业名');
  key(order.station, '工位编号');
  integer(order.width, 1, rasterCap, '样张宽度');
  integer(order.height, 1, rasterCap, '样张高度');
  validateBox(order.window, order.width, order.height, '小样窗口');
  integer(order.pointBudget, 1, maxTone * layerCap, '同点最大色量');
  const budget = Object.entries(order.inkBudget);
  if (!budget.length) {
    reject('format', '工位没有登记任何印色额度');
  }
  for (const [ink, total] of budget) {
    if (!inks.some(value => value === ink)) reject('format', '未知印色');
    integer(total, 0, order.window.width * order.window.height * maxTone * layerCap, '小样颜色总额度');
  }
  integer(order.layers.length, 1, layerCap, '印色层数');
  const names = new Set<string>();
  const refs = new Set<string>();
  for (const layer of order.layers) {
    key(layer.name, '版层名');
    const ref = refKey(layer.plate);
    if (names.has(layer.name) || refs.has(ref)) {
      reject('duplicate', '同一作业中版层名和原件版号必须各自唯一');
    }
    names.add(layer.name);
    refs.add(ref);
    if (!/^[a-f0-9]{64}$/.test(layer.digest)) reject('format', '制版摘要不是完整的摘要');
    if (!inks.some(value => value === layer.ink)) reject('format', '未知印色');
    if (!Object.hasOwn(order.inkBudget, layer.ink)) {
      reject('format', `工位未登记 ${layer.ink} 印色额度`);
    }
    if (![0, 90, 180, 270].some(value => value === layer.rotate)) {
      reject('format', '当前只接受四种直角方向');
    }
    integer(layer.x, -rasterCap, rasterCap, '套准横坐标');
    integer(layer.y, -rasterCap, rasterCap, '套准纵坐标');
  }
}

/** 把既有整幅作业与一个纸面窗口组合成小样作业（窗口必须显式给出）。 */
export function spotFromWork(work: Work, window: Box): SpotOrder {
  const order: SpotOrder = {
    name: work.name,
    station: work.station,
    width: work.width,
    height: work.height,
    window: { x: window.x, y: window.y, width: window.width, height: window.height },
    pointBudget: work.pointBudget,
    inkBudget: work.inkBudget,
    layers: work.layers,
  };
  validateSpot(order);
  return order;
}

/**
 * 计算一个印版行在该旋转/套准下映射出的纸面条段是否与小样窗口相交，
 * 返回相交的连续行号区间。四种旋转都以整数像素点集合为准，边界不猜测。
 */
export function spotRowSpan(header: PlateHeader, layer: Layer, win: Box): RowSpan | null {
  const board = placed(header, layer);
  const x0 = Math.max(board.x, win.x);
  const y0 = Math.max(board.y, win.y);
  const x1 = Math.min(board.x + board.width, win.x + win.width);
  const y1 = Math.min(board.y + board.height, win.y + win.height);
  if (x0 >= x1 || y0 >= y1) return null;
  const { rotate, x: dx, y: dy } = layer;
  const height = header.height;
  let first: number;
  let last: number;
  switch (rotate) {
    case 0:
      // 行号 -> 纸面 y = dy + line；行内各列铺在纸面 x 方向。
      first = y0 - dy;
      last = y1 - 1 - dy;
      break;
    case 90:
      // 行号 -> 纸面 x = dx + height - 1 - line。
      first = dx + height - x1;
      last = dx + height - 1 - x0;
      break;
    case 180:
      // 行号 -> 纸面 y = dy + height - 1 - line。
      first = dy + height - y1;
      last = dy + height - 1 - y0;
      break;
    case 270:
      // 行号 -> 纸面 x = dx + line。
      first = x0 - dx;
      last = x1 - 1 - dx;
      break;
    default:
      reject('format', '当前只接受四种直角方向');
  }
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)
      || first < 0 || last >= height || first > last) {
    return null;
  }
  return { first, last };
}

/** spotRowSpan 的语义化别名，供“需要哪些行段”的调用方使用。 */
export const neededRowSpan = spotRowSpan;

interface RowResultOk {
  readonly status: 'ok';
  readonly identity: LineIdentity;
  readonly values: Uint8Array;
}
interface RowResultBad {
  readonly status: 'bad';
  readonly identity: LineIdentity;
  readonly reason: string;
  readonly detail: string;
}
type RowResult = RowResultOk | RowResultBad;

interface LayerSource {
  readonly header: PlateHeader;
  /** 来件中所有未通过目录/格式核验的行号（窗口外坏行也包含）。 */
  readonly badLines: readonly number[];
  row(line: number): RowResult;
}

function identityOf(line: { line: number; offset: number; count: number; digest: string }): LineIdentity {
  return { line: line.line, offset: line.offset, count: line.count, digest: line.digest };
}

function scanLayerSource(scan: PlateScan): LayerSource {
  const byLine = new Map(scan.lines.map(line => [line.line, line]));
  return {
    header: scan.header,
    badLines: scan.lines.filter(line => line.status !== 'ok').map(line => line.line),
    row(line) {
      const found = byLine.get(line);
      if (!found) reject('length', `目录中没有第 ${line} 行`);
      const identity = identityOf(found);
      if (found.status === 'ok') {
        return { status: 'ok', identity, values: found.values };
      }
      return { status: 'bad', identity, reason: found.reason, detail: found.detail };
    },
  };
}

function packetLayerSource(packet: PacketFragmentLayer): LayerSource {
  const offsets = new Map<number, number>();
  let cursor = inkFixedHeader + packet.catalogLength;
  packet.lineSizes.forEach((size, line) => {
    offsets.set(line, cursor);
    cursor += size;
  });
  return {
    header: packet.header,
    badLines: [],
    row(line) {
      const identity: LineIdentity = {
        line,
        offset: offsets.get(line) ?? inkFixedHeader + packet.catalogLength,
        count: packet.lineSizes[line] ?? 0,
        digest: packet.hashes[line]?.toString('hex') ?? '',
      };
      const payload = packet.payloads.get(line);
      if (!payload) {
        return { status: 'bad', identity, reason: 'missing', detail: '片段交接件未携带小样所需的该行' };
      }
      try {
        return { status: 'ok', identity, values: decodeRow(payload, packet.header.width) };
      } catch (error) {
        if (error instanceof ProofFault) {
          return { status: 'bad', identity, reason: error.code, detail: error.message };
        }
        throw error;
      }
    },
  };
}

class IssueBox {
  readonly values: Obstruction[] = [];
  total = 0;

  add(issue: Obstruction): void {
    this.total += 1;
    if (this.values.length < 16) this.values.push(issue);
  }
}

class SpotBuilder {
  readonly pixels: Uint16Array;
  readonly body: Buffer;
  readonly inkUse: Record<string, number>;
  readonly blockers = new IssueBox();
  readonly layerReports: SpotLayerReport[] = [];
  readonly evidence: LayerEvidence[] = [];
  readonly missing: SpotMissingSegment[] = [];

  constructor(readonly order: SpotOrder) {
    this.pixels = new Uint16Array(order.window.width * order.window.height);
    this.body = Buffer.alloc(this.pixels.length * 2);
    this.inkUse = orderedTotals(order.inkBudget);
  }

  addSourceFailure(layer: Layer, message: string): void {
    this.blockers.add({ kind: 'source', layer: layer.name, text: message });
    this.layerReports.push({
      name: layer.name, plate: layer.plate, digest: layer.digest, ink: layer.ink,
      rotate: layer.rotate, span: null, needed: [], arrivalBad: [], missing: [],
      fragments: [], fragmentBytes: 0, amount: 0, active: 0, error: message,
    });
  }

  addLayer(layer: Layer, source: LayerSource): void {
    if (source.header.ink !== layer.ink) {
      this.blockers.add({ kind: 'ink', layer: layer.name, text: '原件印色与小样指定印色不同' });
      this.layerReports.push({
        name: layer.name, plate: layer.plate, digest: layer.digest, ink: layer.ink,
        rotate: layer.rotate, span: null, needed: [], arrivalBad: [...source.badLines],
        missing: [], fragments: [], fragmentBytes: 0, amount: 0, active: 0,
      });
      return;
    }
    const span = spotRowSpan(source.header, layer, this.order.window);
    if (!span) {
      this.blockers.add({ kind: 'outside', layer: layer.name, text: '版层旋转套准后与小样窗口没有交集' });
      this.layerReports.push({
        name: layer.name, plate: layer.plate, digest: layer.digest, ink: layer.ink,
        rotate: layer.rotate, span: null, needed: [], arrivalBad: [...source.badLines],
        missing: [], fragments: [], fragmentBytes: 0, amount: 0, active: 0,
      });
      return;
    }

    const needed: number[] = [];
    const missing: SpotMissingSegment[] = [];
    const fragments: LineIdentity[] = [];
    const evidenceLines: LineIdentity[] = [];
    let fragmentBytes = 0;
    let amount = 0;
    let active = 0;

    for (let line = span.first; line <= span.last; line += 1) {
      needed.push(line);
      const row = source.row(line);
      if (row.status === 'bad') {
        this.blockers.add({
          kind: 'damaged', layer: layer.name, row: line,
          text: `小样窗口压到的第 ${line} 行资料不可确认：${row.detail}`,
        });
        const segment: SpotMissingSegment = { layer: layer.name, ...row.identity, reason: row.reason, detail: row.detail };
        missing.push(segment);
        this.missing.push(segment);
        continue;
      }
      fragments.push(row.identity);
      evidenceLines.push(row.identity);
      fragmentBytes += row.identity.count;
      for (const [col, tone] of row.values.entries()) {
        const [x, y] = transformed(col, line, source.header, layer);
        if (!inBox(x, y, this.order.window) || tone === 0) continue;
        const localX = x - this.order.window.x;
        const localY = y - this.order.window.y;
        const index = localY * this.order.window.width + localX;
        this.pixels[index] += tone;
        this.inkUse[layer.ink] += tone;
        amount += tone;
        active += 1;
      }
    }

    this.evidence.push({ label: layer.name, plateDigest: layer.digest, lines: evidenceLines });
    this.layerReports.push({
      name: layer.name, plate: layer.plate, digest: layer.digest, ink: layer.ink,
      rotate: layer.rotate, span, needed, arrivalBad: [...source.badLines], missing,
      fragments, fragmentBytes, amount, active,
    });
  }

  finish(): { report: SpotImpression; raster: Buffer } {
    let peak = 0;
    let marked = 0;
    const { width: w, window, pointBudget, inkBudget, name, station } = this.order;
    for (let index = 0; index < this.pixels.length; index += 1) {
      const tone = this.pixels[index];
      peak = Math.max(peak, tone);
      if (tone) marked += 1;
      if (tone > pointBudget) {
        this.blockers.add({
          kind: 'budget',
          x: window.x + (index % w),
          y: window.y + Math.floor(index / w),
          text: '小样合成色量超过同点叠印额度',
        });
      }
      this.body.writeUInt16BE(tone, index * 2);
    }
    for (const [ink, cap] of Object.entries(inkBudget)) {
      if ((this.inkUse[ink] ?? 0) > cap) {
        this.blockers.add({ kind: 'budget', text: `${ink} 小样总色量超过工位额度` });
      }
    }
    if (marked === 0) {
      this.blockers.add({ kind: 'trim', text: '小样窗口内没有可见内容' });
    }
    const report: SpotImpression = {
      name,
      station,
      window: { ...window },
      supported: this.blockers.total === 0,
      issueCount: this.blockers.total,
      issues: this.blockers.values,
      inkUse: { ...this.inkUse },
      marked,
      peak,
      bitmapDigest: finger(this.body),
      layers: this.layerReports,
      evidence: this.evidence,
      missing: this.missing,
      fragmentLines: this.layerReports.reduce((sum, layer) => sum + layer.fragments.length, 0),
      fragmentBytes: this.layerReports.reduce((sum, layer) => sum + layer.fragmentBytes, 0),
    };
    return { report, raster: this.body };
  }
}

function bundleFor(layer: Layer, scan: PlateScan, raw: Buffer, order: SpotOrder): SpotBundle | null {
  const span = spotRowSpan(scan.header, layer, order.window);
  if (!span) return null;
  // 目录与其摘要直接取自完整来件的固定头之后，边界与扫描诊断完全同源。
  const catalogView = readPlateCatalog(raw);
  const catalog = Buffer.from(catalogView.catalog);
  const catalogHash = Buffer.from(catalogView.catalogHash);
  const fragments: SpotFragment[] = [];
  for (let line = span.first; line <= span.last; line += 1) {
    const row = scan.lines[line];
    if (!row || row.status !== 'ok') continue;
    const payload = Buffer.from(raw.subarray(row.offset, row.offset + row.count));
    fragments.push({
      line,
      identity: { line: row.line, offset: row.offset, count: row.count, digest: row.digest },
      payload,
      values: row.values,
    });
  }
  return { layer, header: scan.header, catalog, catalogHash, span, fragments };
}

/** 值守台持有完整来件时，按小样窗口逐点复算并收集真实行片段。 */
export function renderSpot(depot: Depot, order: SpotOrder): SpotRun {
  validateSpot(order);
  const builder = new SpotBuilder(order);
  const bundles: (SpotBundle | null)[] = [];
  for (const layer of order.layers) {
    let scan: PlateScan;
    let raw: Buffer;
    try {
      scan = depot.scanArrival(layer.plate);
      raw = depot.arrivalBytes(layer.plate);
    } catch (error) {
      if (!(error instanceof ProofFault)) throw error;
      builder.addSourceFailure(layer, error.message);
      bundles.push(null);
      continue;
    }
    // 作业登记摘要是制版原件标识。来件整文件摘要不一致时：
    // - 若存在坏行，属于运输损伤来件，能否领取只看窗口所需行段是否全部可核验；
    // - 若所有行都有效却摘要不同，是同版号的另一份资料，必须查清，不能按名字顶替。
    if (scan.fingerprint !== layer.digest && scan.lines.every(line => line.status === 'ok')) {
      builder.addSourceFailure(
        layer,
        '同版号来件与作业登记的原件摘要不符且各行均有效，属于内容不同的资料，需先查清',
      );
      bundles.push(null);
      continue;
    }
    builder.addLayer(layer, scanLayerSource(scan));
    bundles.push(bundleFor(layer, scan, raw, order));
  }
  const { report, raster } = builder.finish();
  return { report, raster, bundles };
}

/** 只拿到目录与所需行片段的外地工位，用同一套逐点规则离线复算小样。 */
export function renderSpotPacket(
  order: SpotOrder,
  packetLayers: readonly PacketFragmentLayer[],
): { report: SpotImpression; raster: Buffer } {
  validateSpot(order);
  if (packetLayers.length !== order.layers.length) {
    reject('length', '片段层数与小样规则不一致');
  }
  const builder = new SpotBuilder(order);
  order.layers.forEach((layer, index) => {
    const packet = packetLayers[index];
    if (!packet || packet.layer.name !== layer.name || refKey(packet.layer.plate) !== refKey(layer.plate)) {
      reject('proof', '片段层顺序或版号与小样规则不同');
    }
    builder.addLayer(layer, packetLayerSource(packet));
  });
  return builder.finish();
}

/** 值守台办理指定小幅范围打样，返回可直接展示的报告（不通过时 supported=false）。 */
export function spotProof(depot: Depot, order: SpotOrder): SpotImpression {
  return renderSpot(depot, order).report;
}

/** 与代码库中 produce 命名对齐的别名。 */
export const produceSpot = spotProof;
export const spot = spotProof;
export const producePartial = spotProof;
export const spotReport = spotProof;

/** 几何区间的别名，便于以“需要哪些行段”的语义调用。 */
export const rowsInWindow = spotRowSpan;
export const windowRowSpan = spotRowSpan;

/** 供登记清单核对使用的版号键。 */
export { refKey };
