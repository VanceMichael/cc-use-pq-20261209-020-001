import { integer, reject } from '../errors.js';
import {
  BufferSink, finger, hashBytes, plateCap, sha, unwrap, wrap,
} from '../plate/binary.js';
import { catalogMax, inks, parseCatalog, readInk } from '../plate/format.js';
import { decodeRow } from '../plate/runs.js';
import { layerCap } from '../desk/layout.js';
import { refKey, type Depot, type PlateRef } from '../desk/depot.js';
import type { ExpectedPlate } from '../desk/inventory.js';
import {
  renderSpot, renderSpotPacket, spotRowSpan,
  type SpotImpression, type SpotOrder,
} from '../desk/spot.js';
import { decodeSpotOrder, encodeSpotOrder } from './spot-wire.js';

/** 小样领取件识别码：只携带小样位图、作业规则、目录与实际用到的行片段。 */
export const spotTag = 'SPOT';
export const spotCap = 3 * plateCap;
const orderCap = 4096;

export interface SpotLayerCheck {
  readonly name: string;
  readonly ref: PlateRef;
  readonly digest: string;
  readonly catalogBytes: number;
  readonly fragmentLines: readonly number[];
  readonly fragmentBytes: number;
}

export interface SpotHandover {
  readonly receipt: string;
  readonly orderDigest: string;
  readonly order: SpotOrder;
  readonly report: SpotImpression;
  readonly rasterDigest: string;
  readonly layers: readonly SpotLayerCheck[];
  /** none=未附工位登记清单；matched=每层标识与登记清单逐一吻合。 */
  readonly registry: 'none' | 'matched';
}

/** 调用方可能使用的同义类型名。 */
export type SpotReceipt = SpotHandover;

/**
 * 值守台出具小样领取件。只有窗口所需的行段全部可确认、且叠印/额度全部
 * 通过时才签发；包内不含任何未使用的原印版行，因此小于携带全部原件的
 * 完整交接件。
 */
export function releaseSpot(depot: Depot, order: SpotOrder): Buffer {
  const run = renderSpot(depot, order);
  if (!run.report.supported) {
    const first = run.report.issues[0]?.text ?? '存在未确认材料';
    reject('incomplete', `工位尚不能领取小样。共 ${run.report.issueCount} 项问题，首项：${first}`);
  }
  if (run.bundles.length !== order.layers.length || run.bundles.some(bundle => bundle === null)) {
    reject('incomplete', '小样仍有版层缺少可核对的行片段');
  }
  const orderBytes = encodeSpotOrder(order);
  const sink = new BufferSink(spotCap - 37);
  sink.short(orderBytes.length).bytes(orderBytes);
  sink.byte(order.layers.length);
  sink.word(run.raster.length).bytes(run.raster);
  sink.word(run.report.peak).word(run.report.marked);

  const budgetInks = inks.filter(ink => Object.hasOwn(order.inkBudget, ink));
  sink.byte(budgetInks.length);
  for (const ink of budgetInks) {
    sink.byte(inks.indexOf(ink));
    sink.word(run.report.inkUse[ink] ?? 0);
  }

  for (const bundle of run.bundles) {
    if (!bundle) reject('incomplete', '小样仍有版层缺少可核对的行片段');
    sink.word(bundle.catalog.length).bytes(bundle.catalog);
    sink.bytes(bundle.catalogHash);
    sink.short(bundle.fragments.length);
    for (const fragment of bundle.fragments) {
      // 只登记原始行号；字节长度一律以目录该行保存的范围为准，不另猜边界。
      sink.short(fragment.line);
      sink.bytes(fragment.payload);
    }
  }
  return wrap(spotTag, sink.finish(), spotCap);
}

/**
 * 外地工位离线回读小样领取件：
 * 1. 校验外层摘要与作业规则；
 * 2. 用目录摘要和逐行摘要核对每个真实片段的边界与内容（不猜边界）；
 * 3. 按同一旋转/套准/印色/叠印规则从片段重新累加，比对小样位图与统计；
 * 4. 若附工位自登记的预期清单，再核对版号与原件摘要标识。
 */
export function checkSpot(source: Buffer, registry?: readonly ExpectedPlate[]): SpotHandover {
  const reader = unwrap(spotTag, source, spotCap);
  const orderRaw = reader.bytes(integer(reader.short(), 1, orderCap, '小样规则长度'));
  const order = decodeSpotOrder(orderRaw);

  const layerCount = integer(reader.byte(), 1, layerCap, '附带片段版层数');
  if (layerCount !== order.layers.length) {
    reject('length', '片段包附带层数与小样规则不同');
  }

  const expectedRaster = order.window.width * order.window.height * 2;
  const rasterLength = integer(reader.word(), 2, expectedRaster, '小样位图长度');
  if (rasterLength !== expectedRaster) {
    reject('length', '小样位图长度与窗口尺寸不符');
  }
  const raster = reader.bytes(rasterLength);
  const peak = reader.word();
  const marked = reader.word();

  const expectedInkIndices = inks
    .map((ink, index) => (Object.hasOwn(order.inkBudget, ink) ? index : -1))
    .filter(index => index >= 0);
  const inkCount = integer(reader.byte(), 1, inks.length, '颜色统计数');
  if (inkCount !== expectedInkIndices.length) {
    reject('length', '颜色统计数量与小样额度不符');
  }
  const inkTotals: Record<string, number> = {};
  let previous = -1;
  for (let i = 0; i < inkCount; i += 1) {
    const index = reader.byte();
    if (index <= previous || index !== expectedInkIndices[i]) {
      reject('format', '颜色统计顺序或印色与小样额度不一致');
    }
    previous = index;
    const ink = readInk(inks[index]);
    inkTotals[ink] = reader.word();
  }

  const registryByRef = registry
    ? new Map(registry.map(entry => [refKey(entry.ref), entry]))
    : null;
  const packetLayers = [];
  const layerChecks: SpotLayerCheck[] = [];

  for (let i = 0; i < order.layers.length; i += 1) {
    const layer = order.layers[i]!;
    const catalogLength = integer(reader.word(), 1, catalogMax, '目录长度');
    const catalog = reader.bytes(catalogLength);
    const catalogHash = reader.bytes(hashBytes);
    if (!sha(catalog).equals(catalogHash)) {
      reject('digest', '片段包目录摘要不符，无法识别行边界', reader.offset - hashBytes);
    }
    const catalogView = parseCatalog(catalog, 0);
    const header = catalogView.header;

    if (header.studio !== layer.plate.studio
        || header.id !== layer.plate.id
        || header.revision !== layer.plate.revision) {
      reject('proof', `片段目录的版号与小样规则第 ${i + 1} 层不同`);
    }
    if (header.ink !== layer.ink) {
      reject('proof', `片段目录印色与小样规则第 ${i + 1} 层指定印色不同`);
    }
    if (registryByRef) {
      const registered = registryByRef.get(refKey(layer.plate));
      if (!registered) {
        reject('unknown', `工位自己登记的标识中没有 ${refKey(layer.plate)}`);
      }
      if (registered.digest !== layer.digest) {
        reject('digest', '小样所引原件摘要与工位登记的原件标识不符');
      }
      if (registered.width !== header.width
          || registered.height !== header.height
          || registered.ink !== header.ink) {
        reject('proof', '工位登记的原件尺寸或印色与片段目录不符');
      }
    }

    const fragmentCount = integer(reader.short(), 1, header.height, '片段行数');
    const payloads = new Map<number, Buffer>();
    const fragmentLines: number[] = [];
    let fragmentBytes = 0;
    for (let f = 0; f < fragmentCount; f += 1) {
      const line = integer(reader.short(), 0, header.height - 1, '片段行号');
      // 边界只来自目录中该行保存的长度；目录与实际长度无法核对即拒绝。
      const length = catalogView.lineSizes[line] ?? reject('length', `目录缺少第 ${line} 行的范围`);
      const payload = reader.bytes(length);
      if (payloads.has(line)) {
        reject('duplicate', `第 ${line} 行片段在交接件中重复`);
      }
      if (!sha(payload).equals(catalogView.hashes[line])) {
        reject('digest', `第 ${line} 行真实片段未通过目录摘要核验`);
      }
      // 行格式（色段合并、填满宽度）也必须成立，否则不是可核对的真实行。
      decodeRow(payload, header.width);
      payloads.set(line, payload);
      fragmentLines.push(line);
      fragmentBytes += length;
    }

    const span = spotRowSpan(header, layer, order.window);
    if (!span) {
      reject('proof', `第 ${i + 1} 层旋转套准后与小样窗口没有交集`);
    }
    const expectedLines: number[] = [];
    for (let line = span.first; line <= span.last; line += 1) expectedLines.push(line);
    if (fragmentCount !== expectedLines.length
        || fragmentLines.some((line, index) => line !== expectedLines[index])) {
      reject('proof', '携带的片段行没有恰好覆盖窗口所需的连续行段');
    }

    packetLayers.push({
      layer,
      header,
      lineSizes: catalogView.lineSizes,
      hashes: catalogView.hashes,
      catalogLength: catalog.length,
      catalog,
      catalogHash,
      payloads,
    });
    layerChecks.push({
      name: layer.name,
      ref: layer.plate,
      digest: layer.digest,
      catalogBytes: catalog.length,
      fragmentLines,
      fragmentBytes,
    });
  }
  reader.end();

  const rebuilt = renderSpotPacket(order, packetLayers);
  if (!rebuilt.report.supported) {
    reject('proof', `从真实片段重新打样未通过限制：${rebuilt.report.issues[0]?.text ?? ''}`);
  }
  if (!rebuilt.raster.equals(raster)) {
    reject('proof', '从真实片段重新套准、叠印累加的小样与交接件位图不一致');
  }
  if (rebuilt.report.peak !== peak || rebuilt.report.marked !== marked) {
    reject('proof', '小样峰值或可见点数与交接记录不一致');
  }
  for (const [ink, total] of Object.entries(inkTotals)) {
    if ((rebuilt.report.inkUse[ink] ?? 0) !== total) {
      reject('proof', `${ink} 色量统计与交接记录不一致`);
    }
  }

  return {
    receipt: finger(source),
    orderDigest: finger(orderRaw),
    order,
    report: rebuilt.report,
    rasterDigest: finger(raster),
    layers: layerChecks,
    registry: registryByRef ? 'matched' : 'none',
  };
}

/** 签发/回读的命名别名，兼容不同调用习惯。 */
export const issueSpot = releaseSpot;
export const claimSpot = releaseSpot;
export const makeSpotPacket = releaseSpot;
export const verifySpot = checkSpot;
export const readSpotPacket = checkSpot;
export const releasePartial = releaseSpot;
export const checkPartial = checkSpot;
