import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { black, gold, task } from '../examples/sample.js';
import { Depot } from '../src/desk/depot.js';
import {
  spotProof, spotRowSpan, renderSpot, validateSpot, type SpotOrder,
} from '../src/desk/spot.js';
import {
  releaseSpot, checkSpot, spotTag,
} from '../src/receipt/spot-archive.js';
import { release } from '../src/receipt/archive.js';
import { encodePlate, scanPlate, type PlateDraft } from '../src/plate/format.js';
import { Cursor, finger, sha } from '../src/plate/binary.js';
import { decodeSpotOrder, encodeSpotOrder } from '../src/receipt/spot-wire.js';
import { producePartial } from '../src/desk/partial.js';
import { releasePartialPacket, checkPartialPacket } from '../src/receipt/partial.js';
import type { ExpectedPlate } from '../src/desk/inventory.js';

const cli = fileURLToPath(new URL('../src/main.js', import.meta.url));
function invoke(...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 10000 });
}

function damageAt(bytes: Buffer, line: number, at = 3): Buffer {
  const copy = Buffer.from(bytes);
  const row = scanPlate(copy).lines[line];
  assert.equal(row.status, 'ok');
  copy[row.offset + at] ^= 1;
  return copy;
}

function cornerOrder(): SpotOrder {
  const a = encodePlate(black);
  const b = encodePlate(gold);
  const work = task(a, b);
  return {
    name: work.name, station: work.station, width: work.width, height: work.height,
    window: { x: 3, y: 2, width: 4, height: 4 },
    pointBudget: work.pointBudget, inkBudget: work.inkBudget, layers: work.layers,
  };
}

test('四种旋转下窗口只选中真正压到小样的连续行段，不相交为 null', () => {
  const header = { studio: 'X', id: 'Y', revision: 1, ink: 'blue' as const, width: 8, height: 16 };
  const base = {
    name: 't', station: 'S', plate: { studio: 'X', id: 'Y', revision: 1 },
    digest: 'a'.repeat(64), ink: 'blue' as const, x: 2, y: 3, rotate: 90 as const,
  };
  const window = { x: 10, y: 6, width: 10, height: 6 };
  assert.deepEqual(spotRowSpan(header, base, window), { first: 0, last: 7 });
  assert.deepEqual(spotRowSpan(header, { ...base, rotate: 270 }, window), { first: 8, last: 15 });
  assert.deepEqual(
    spotRowSpan(header, { ...base, rotate: 0 }, { x: 6, y: 8, width: 8, height: 4 }),
    { first: 5, last: 8 },
  );
  assert.deepEqual(
    spotRowSpan(header, { ...base, rotate: 180 }, { x: 6, y: 8, width: 8, height: 4 }),
    { first: 7, last: 10 },
  );
  assert.equal(spotRowSpan(header, { ...base, rotate: 0 }, window), null);

  // 既定夹具：金版 90 度套准 (1,1)，坏的第 1 行映射到纸面 x=2。
  const b = encodePlate(gold);
  const goldHeader = scanPlate(b).header;
  const goldLayer = task(encodePlate(black), b).layers[1]!;
  assert.deepEqual(spotRowSpan(goldHeader, goldLayer, { x: 3, y: 2, width: 4, height: 4 }), { first: 0, last: 0 });
  assert.deepEqual(spotRowSpan(goldHeader, goldLayer, { x: 2, y: 2, width: 5, height: 4 }), { first: 0, last: 1 });
});

test('窗口外坏行不阻塞右下角小样，叠印点逐点保持旋转套准与色量累加', () => {
  const a = encodePlate(black);
  const b = encodePlate(gold);
  const damagedGold = damageAt(b, 1);
  const depot = new Depot();
  depot.add(a);
  depot.add(damagedGold);
  const order = cornerOrder();

  const report = spotProof(depot, order);
  assert.equal(report.supported, true, JSON.stringify(report.issues));
  assert.equal(report.issueCount, 0);
  assert.deepEqual(report.inkUse, { black: 2, gold: 5 });
  assert.equal(report.peak, 7); // 纸面 (3,2)：黑第1行第3列=2 + 金第0行第1列=5
  assert.deepEqual(report.missing, []);

  const frame = report.layers[0]!;
  const text = report.layers[1]!;
  assert.deepEqual(frame.span, { first: 1, last: 2 });
  assert.deepEqual(frame.needed, [1, 2]);
  assert.deepEqual(frame.arrivalBad, []);
  assert.deepEqual(frame.fragments.map(f => f.line), [1, 2]);
  assert.deepEqual(text.span, { first: 0, last: 0 });
  assert.deepEqual(text.needed, [0]);
  assert.deepEqual(text.arrivalBad, [1], '来件诊断仍保留窗口外坏行');
  assert.deepEqual(text.missing.map(m => m.line), []);
  assert.deepEqual(text.fragments.map(f => f.line), [0]);

  const run = renderSpot(depot, order);
  assert.equal(run.raster.readUInt16BE(0), 7, '窗口局部 (0,0) 即纸面 (3,2) 的叠印值');
  assert.equal(run.raster.length, 4 * 4 * 2);
});

test('坏行确实压到小样时阻止出具，并指出具体缺哪一小段', () => {
  const a = encodePlate(black);
  const b = encodePlate(gold);
  const damagedGold = damageAt(b, 1);
  const depot = new Depot();
  depot.add(a);
  depot.add(damagedGold);
  const order = { ...cornerOrder(), window: { x: 2, y: 2, width: 5, height: 4 } };

  const report = spotProof(depot, order);
  assert.equal(report.supported, false);
  assert.equal(report.issueCount, 1);
  const segment = report.missing.find(m => m.layer === 'TEXT' && m.line === 1);
  assert.ok(segment);
  assert.equal(segment!.reason, 'digest');
  assert.ok(segment!.digest.length === 64);
  assert.ok(report.issues.some(i => i.kind === 'damaged' && i.layer === 'TEXT' && i.row === 1));
  assert.throws(() => releaseSpot(depot, order), /尚不能领取.*第 1 行/);
});

test('小样额度在窗口内逐点与整色两层生效，越界坐标按纸面位置报告', () => {
  const depot = new Depot();
  depot.add(encodePlate(black));
  depot.add(encodePlate(gold));
  const order = cornerOrder();
  const tight = spotProof(depot, { ...order, pointBudget: 6 });
  assert.equal(tight.supported, false);
  assert.ok(tight.issues.some(i => i.kind === 'budget' && i.x === 3 && i.y === 2));
  const lowInk = spotProof(depot, { ...order, inkBudget: { black: 1, gold: 5 } });
  assert.equal(lowInk.supported, false);
  assert.ok(lowInk.issues.some(i => i.kind === 'budget' && i.text.includes('black')));
  // 界限相等可以出件。
  const exact = spotProof(depot, { ...order, pointBudget: 7, inkBudget: { black: 2, gold: 5 } });
  assert.equal(exact.supported, true);
});

test('错色、缺件和同版号不同有效资料都不能按名字顶替', () => {
  const depot = new Depot();
  depot.add(encodePlate(black));
  depot.add(encodePlate(gold));
  const order = cornerOrder();
  const wrongInk = spotProof(depot, {
    ...order,
    layers: [order.layers[0]!, { ...order.layers[1]!, ink: 'black' as const }],
  });
  assert.equal(wrongInk.supported, false);
  assert.equal(wrongInk.issues[0]!.kind, 'ink');

  const missing = spotProof(new Depot(), order);
  assert.equal(missing.supported, false);
  assert.ok(missing.issues.some(i => i.kind === 'source' && /未收到/.test(i.text)));

  // 同工作室/版号/版本但内容不同、且所有行都有效：必须查清。
  const alternate: PlateDraft = {
    studio: 'EAST', id: 'LETTER', revision: 1, ink: 'gold', width: 3, height: 3,
    rows: [[1, 1, 1], [2, 2, 2], [3, 3, 3]],
  };
  const altBytes = encodePlate(alternate);
  const altDepot = new Depot();
  altDepot.add(altBytes);
  const conflict = spotProof(altDepot, order);
  assert.equal(conflict.supported, false);
  assert.ok(conflict.issues.some(i => i.kind === 'source' && /不同的资料|摘要不符/.test(i.text)));
});

function longFixture() {
  const width = 32;
  const height = 96;
  const draft: PlateDraft = {
    studio: 'HALL', id: 'LONG', revision: 1, ink: 'blue', width, height,
    rows: Array.from({ length: height }, (_, line) =>
      Array.from({ length: width }, (_, col) => (line * 7 + col * 5) % 15)),
  };
  const bytes = encodePlate(draft);
  const order: SpotOrder = {
    name: '长版右下角小样', station: 'BENCH-9', width: 110, height: 40,
    window: { x: 94, y: 20, width: 16, height: 20 },
    pointBudget: 120, inkBudget: { blue: 20000 },
    layers: [{
      name: 'LONG-END', plate: { studio: 'HALL', id: 'LONG', revision: 1 },
      digest: finger(bytes), ink: 'blue', x: 4, y: 4, rotate: 90,
    }],
  };
  const registry: ExpectedPlate[] = [{
    ref: order.layers[0]!.plate, digest: finger(bytes), ink: 'blue', width, height,
  }];
  return { bytes, order, registry, draft };
}

test('片段交接件只含所需行段，体积显著小于完整交接件并可离线复算', () => {
  const { bytes, order, registry } = longFixture();
  // 运输损伤在第 90 行（窗口所需 0..5 之外的另一端）。
  const damaged = damageAt(bytes, 90);
  const depot = new Depot();
  depot.add(damaged);

  const report = spotProof(depot, order);
  assert.equal(report.supported, true, JSON.stringify(report.issues));
  assert.deepEqual(report.layers[0]!.arrivalBad, [90]);
  assert.deepEqual(report.layers[0]!.needed, [0, 1, 2, 3, 4, 5]);

  const packet = releaseSpot(depot, order);
  const handover = checkSpot(packet);
  assert.equal(handover.registry, 'none');
  assert.equal(handover.report.supported, true);
  assert.equal(handover.rasterDigest, handover.report.bitmapDigest);
  assert.deepEqual(handover.layers[0]!.fragmentLines, [0, 1, 2, 3, 4, 5]);
  assert.ok(handover.layers[0]!.fragmentBytes < bytes.length);
  assert.ok(!packet.includes(bytes), '交接件不得内嵌完整原印版');

  const matched = checkSpot(packet, registry);
  assert.equal(matched.registry, 'matched');
  assert.equal(matched.orderDigest, finger(encodeSpotOrder(order)));

  const wrongRegistry = [{ ...registry[0]!, digest: 'b'.repeat(64) }];
  assert.throws(() => checkSpot(packet, wrongRegistry), /登记的原件标识不符/);
  const otherRegistry = [{ ...registry[0]!, ref: { studio: 'OTHER', id: 'NOPE', revision: 1 } }];
  assert.throws(() => checkSpot(packet, otherRegistry), /标识中没有/);

  // 完整交接件携带全部行，体积对照。
  const fullWork = {
    name: '完整', station: 'BENCH-9', width: 32, height: 96,
    trim: { x: 0, y: 0, width: 32, height: 96 }, pointBudget: 120,
    inkBudget: { blue: 200000 },
    layers: [{ ...order.layers[0]!, x: 0, y: 0, rotate: 0 as const }],
  };
  const fullDepot = new Depot();
  fullDepot.add(bytes);
  const fullPacket = release(fullDepot, fullWork);
  assert.ok(packet.length < fullPacket.length, `spot ${packet.length} < full ${fullPacket.length}`);
  assert.ok(packet.length < fullPacket.length / 2, `spot ${packet.length} 应不到完整件一半`);

  // 别名入口可用。
  const partialReport = producePartial(depot, order);
  assert.equal(partialReport.supported, true);
  const partialHandover = checkPartialPacket(packet);
  assert.equal(partialHandover.report.bitmapDigest, handover.report.bitmapDigest);
  assert.equal(releasePartialPacket(depot, order).equals(packet), true);
});

test('小样交接件被篡改片段或目录时拒绝，外层摘要失配也拒绝', () => {
  const { bytes, order } = longFixture();
  const depot = new Depot();
  depot.add(bytes);
  const packet = releaseSpot(depot, order);

  // 直接改末字节且不重算外层摘要。
  const outerTampered = Buffer.from(packet);
  outerTampered[outerTampered.length - 1] ^= 7;
  assert.throws(() => checkSpot(outerTampered), /内容和摘要/);

  // 改目录字节并重算外层摘要 -> 目录摘要链拦截。
  const catalogTampered = Buffer.from(packet);
  const r1 = new Cursor(catalogTampered.subarray(37), 37);
  const orderLen = r1.short();
  r1.bytes(orderLen);
  r1.byte();
  const rasterLen = r1.word();
  r1.bytes(rasterLen);
  r1.word(); r1.word();
  const inkCount = r1.byte();
  for (let i = 0; i < inkCount; i += 1) { r1.byte(); r1.word(); }
  r1.word(); // catalog length
  const catalogStart = r1.offset;
  catalogTampered[catalogStart] ^= 1;
  sha(catalogTampered.subarray(37)).copy(catalogTampered, 5);
  assert.throws(() => checkSpot(catalogTampered), /目录摘要不符/);

  // 改某个真实片段负载并重算外层摘要 -> 逐行目录摘要拦截。
  const fragmentTampered = Buffer.from(packet);
  const r2 = new Cursor(fragmentTampered.subarray(37), 37);
  const ol = r2.short();
  r2.bytes(ol);
  r2.byte();
  const rl = r2.word();
  r2.bytes(rl);
  r2.word(); r2.word();
  const ic = r2.byte();
  for (let i = 0; i < ic; i += 1) { r2.byte(); r2.word(); }
  const catLen = r2.word();
  r2.bytes(catLen);
  r2.bytes(32);
  r2.short(); // fragment count
  const firstLine = r2.short();
  const rowSize = scanPlate(bytes).lines[firstLine]!.count;
  const payloadStart = r2.offset;
  fragmentTampered[payloadStart + Math.min(3, rowSize - 1)] ^= 1;
  sha(fragmentTampered.subarray(37)).copy(fragmentTampered, 5);
  assert.throws(() => checkSpot(fragmentTampered), /真实片段未通过目录摘要核验/);
});

test('小样作业规则确定性二进制往返', () => {
  const order = cornerOrder();
  const moved: SpotOrder = {
    ...order,
    layers: [{ ...order.layers[1]!, x: -5, y: 7, rotate: 270 as const }, order.layers[0]!],
  };
  const encoded = encodeSpotOrder(moved);
  assert.deepEqual(decodeSpotOrder(encoded), moved);
  const extra = Buffer.concat([encoded, Buffer.from([0])]);
  assert.throws(() => decodeSpotOrder(extra), /未登记字节/);
  assert.throws(() => validateSpot({ ...order, window: { x: 0, y: 0, width: 0, height: 1 } }), /宽度/);
});

test('正式 CLI 办理小样、签发片段交接件并凭登记清单离线复算', async context => {
  const dir = await mkdtemp(join(tmpdir(), 'spot-cli-'));
  context.after(() => rm(dir, { force: true, recursive: true }));
  const a = encodePlate(black);
  const b = encodePlate(gold);
  const damagedGold = damageAt(b, 1);
  const blackPath = join(dir, 'black.inkb');
  const goldPath = join(dir, 'gold.inkb');
  const badGoldPath = join(dir, 'gold-bad.inkb');
  const orderPath = join(dir, 'spot-order.json');
  const widePath = join(dir, 'spot-wide.json');
  const workPath = join(dir, 'work.json');
  const windowPath = join(dir, 'window.json');
  const registryPath = join(dir, 'registry.json');
  const packetPath = join(dir, 'spot.pkt');
  const markerPath = join(dir, 'marker.pkt');
  await writeFile(blackPath, a);
  await writeFile(goldPath, b);
  await writeFile(badGoldPath, damagedGold);
  await writeFile(orderPath, JSON.stringify(cornerOrder()));
  await writeFile(widePath, JSON.stringify({ ...cornerOrder(), window: { x: 2, y: 2, w: 5, h: 4 } }));
  await writeFile(workPath, JSON.stringify(task(a, b)));
  await writeFile(windowPath, JSON.stringify({ x: 3, y: 2, w: 4, h: 4 }));
  await writeFile(registryPath, JSON.stringify([
    { ref: task(a, b).layers[0]!.plate, digest: finger(a), ink: black.ink, width: black.width, height: black.height },
    { ref: task(a, b).layers[1]!.plate, digest: finger(b), ink: gold.ink, width: gold.width, height: gold.height },
  ]));
  await writeFile(markerPath, '旧交接件');

  const help = invoke('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /release-spot/);
  assert.match(help.stdout, /verify-spot/);

  const spot = invoke('spot', orderPath, blackPath, goldPath);
  assert.equal(spot.status, 0, spot.stderr);
  const spotJson = JSON.parse(spot.stdout);
  assert.equal(spotJson.supported, true);
  assert.equal(spotJson.peak, 7);

  // 两文件形式：整幅作业 + 独立窗口 JSON（w/h 风格）。
  const twoFile = invoke('spot', workPath, windowPath, blackPath, goldPath);
  assert.equal(twoFile.status, 0, twoFile.stderr);
  assert.equal(JSON.parse(twoFile.stdout).supported, true);

  const released = invoke('release-spot', orderPath, packetPath, blackPath, goldPath);
  assert.equal(released.status, 0, released.stderr);
  const releasedJson = JSON.parse(released.stdout);
  assert.equal(releasedJson.report.supported, true);
  assert.equal(releasedJson.registry, 'none');
  const packet = await readFile(packetPath);
  assert.equal(packet.subarray(0, 4).toString(), spotTag);

  const verified = invoke('verify-spot', packetPath, registryPath);
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).registry, 'matched');

  const auto = invoke('verify', packetPath);
  assert.equal(auto.status, 0, auto.stderr);
  assert.equal(JSON.parse(auto.stdout).report.supported, true);

  // 窗口内坏行：spot 报告仍可打印（exit 0），签发被拒（exit 1, incomplete），
  // 且不覆盖既有交接件。
  const blockedSpot = invoke('spot', widePath, blackPath, badGoldPath);
  assert.equal(blockedSpot.status, 0, blockedSpot.stderr);
  const blockedJson = JSON.parse(blockedSpot.stdout);
  assert.equal(blockedJson.supported, false);
  assert.ok(blockedJson.missing.some((m: { line: number }) => m.line === 1));

  const refused = invoke('release-spot', widePath, markerPath, blackPath, badGoldPath);
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stderr).code, 'incomplete');
  assert.equal((await readFile(markerPath)).toString(), '旧交接件');
});
