import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gold } from './sample.js';
import { Depot } from '../src/desk/depot.js';
import { spotProof, spotRowSpan, renderSpot, type SpotOrder } from '../src/desk/spot.js';
import { releaseSpot, checkSpot } from '../src/receipt/spot-archive.js';
import { release } from '../src/receipt/archive.js';
import { encodePlate, scanPlate, type PlateDraft } from '../src/plate/format.js';
import { finger } from '../src/plate/binary.js';
import type { Work } from '../src/desk/layout.js';
import type { ExpectedPlate } from '../src/desk/inventory.js';

/**
 * 长版：64 列 × 256 行蓝版，每行都是实质色段（整版约数十 KB）。
 * 旋转 90 度、套准 (8,8) 后，版的一端（第 0..7 行）正好压在
 * 280×72 纸面的右下角窗口 {x:256,y:48,w:24,h:24} 上。
 */
const LONG_W = 64;
const LONG_H = 256;
const WINDOW = { x: 256, y: 48, width: 24, height: 24 } as const;

function longTone(line: number, col: number): number {
  if (line === 5 && col === 41) return 9; // 与金版叠印的定点
  return (line * 7 + col * 13) % 15; // 0..14 的丰富色量
}
export const longPlate: PlateDraft = {
  studio: 'HALL', id: 'LONG', revision: 1, ink: 'blue',
  width: LONG_W, height: LONG_H,
  rows: Array.from({ length: LONG_H }, (_, line) =>
    Array.from({ length: LONG_W }, (_, col) => longTone(line, col))),
};

function cornerOrder(longBytes: Buffer, goldBytes: Buffer): SpotOrder {
  return {
    name: '南厅右下角小样', station: 'BENCH-3',
    width: 280, height: 72,
    window: { ...WINDOW },
    pointBudget: 20,
    inkBudget: { blue: 20000, gold: 64 },
    layers: [
      {
        name: 'LONG-END', plate: { studio: 'HALL', id: 'LONG', revision: 1 },
        digest: finger(longBytes), ink: 'blue', x: 8, y: 8, rotate: 90,
      },
      {
        // 金版不旋转，套准 (257,49)：(col1,line0) 的色量 5 落在纸面 (258,49)，
        // 与蓝版第 5 行第 41 列的色量 9 精确叠印为 14。
        name: 'GOLD-MARK', plate: { studio: 'EAST', id: 'LETTER', revision: 1 },
        digest: finger(goldBytes), ink: 'gold', x: 257, y: 49, rotate: 0,
      },
    ],
  };
}

function damageRow(bytes: Buffer, line: number, flipAt = 3): Buffer {
  const copy = Buffer.from(bytes);
  const row = scanPlate(copy).lines[line];
  if (row.status !== 'ok') throw new Error(`目标行 ${line} 原本应有效`);
  copy[row.offset + flipAt] ^= 1;
  return copy;
}

function registryOf(longBytes: Buffer, goldBytes: Buffer): ExpectedPlate[] {
  return [
    { ref: { studio: 'HALL', id: 'LONG', revision: 1 }, digest: finger(longBytes),
      ink: 'blue', width: LONG_W, height: LONG_H },
    { ref: { studio: 'EAST', id: 'LETTER', revision: 1 }, digest: finger(goldBytes),
      ink: 'gold', width: gold.width, height: gold.height },
  ];
}

async function main(): Promise<void> {
  const longBytes = encodePlate(longPlate);
  const goldBytes = encodePlate(gold);
  const order = cornerOrder(longBytes, goldBytes);

  const span = spotRowSpan(scanPlate(longBytes).header, order.layers[0]!, WINDOW);
  assert.deepEqual(span, { first: 0, last: 7 }, '右下角窗口应选中长版一端的 0..7 行');
  const goldSpan = spotRowSpan(scanPlate(goldBytes).header, order.layers[1]!, WINDOW);
  assert.deepEqual(goldSpan, { first: 0, last: 2 }, '金版三层行都落在窗口内');

  // 场景一：坏行在长版另一端（第 200 行，属于 8..255 的 bulk 段），
  // 旋转后完全不压右下角小样 -> 无需补送，直接领取片段交接件。
  const endDamaged = damageRow(longBytes, 200);
  const depotEnd = new Depot();
  depotEnd.add(endDamaged);
  depotEnd.add(goldBytes);
  const outsideReport = spotProof(depotEnd, order);
  assert.equal(outsideReport.supported, true, JSON.stringify(outsideReport.issues, null, 2));
  assert.deepEqual(outsideReport.layers[0]!.arrivalBad, [200]);
  assert.deepEqual(outsideReport.layers[0]!.missing.map(m => m.line), []);
  assert.deepEqual(outsideReport.layers[0]!.needed, Array.from({ length: 8 }, (_, i) => i));
  assert.equal(outsideReport.peak, 14, '蓝 9 + 金 5 的叠印点应为峰值 14');

  const packetEnd = releaseSpot(depotEnd, order);
  const handover = checkSpot(packetEnd, registryOf(longBytes, goldBytes));
  assert.equal(handover.registry, 'matched');
  assert.equal(handover.report.peak, 14);
  assert.deepEqual(handover.layers[0]!.fragmentLines, [0, 1, 2, 3, 4, 5, 6, 7]);

  // 逐点核对叠印：纸面 (258,49) 对应窗口局部 (2,1)，合成色量必须恰为 14。
  const rendered = renderSpot(depotEnd, order);
  const overlapIndex = (49 - WINDOW.y) * WINDOW.width + (258 - WINDOW.x);
  assert.equal(rendered.raster.readUInt16BE(overlapIndex * 2), 14);
  assert.equal(rendered.report.bitmapDigest, handover.rasterDigest);

  // 体积对照：同一批原件的完整交接件携带全部行。
  const completeWork: Work = {
    name: '完整印版交接对照', station: 'BENCH-3', width: 64, height: 256,
    trim: { x: 0, y: 0, width: 64, height: 256 }, pointBudget: 120,
    inkBudget: { blue: 200000, gold: 64 },
    layers: [
      { name: 'LONG', plate: order.layers[0]!.plate, digest: finger(longBytes),
        ink: 'blue', x: 0, y: 0, rotate: 0 },
      { name: 'GOLD', plate: order.layers[1]!.plate, digest: finger(goldBytes),
        ink: 'gold', x: 0, y: 0, rotate: 0 },
    ],
  };
  const fullDepot = new Depot();
  fullDepot.add(longBytes);
  fullDepot.add(goldBytes);
  const fullPacket = release(fullDepot, completeWork);
  assert.ok(packetEnd.length < fullPacket.length,
    `小样交接件 ${packetEnd.length} 应小于完整交接件 ${fullPacket.length}`);
  assert.ok(packetEnd.length < fullPacket.length / 2,
    `小样交接件 ${packetEnd.length} 应不到完整交接件 ${fullPacket.length} 的一半`);
  // 包内不得包含长版的完整字节（只应有目录与 0..7 行片段）。
  assert.ok(!packetEnd.includes(longBytes), '小样交接件不得内嵌完整长版');

  // 场景二：坏行正是小样段内的第 5 行 -> 阻止出具，并明确指出缺哪一段。
  const segmentDamaged = damageRow(longBytes, 5);
  const depotIn = new Depot();
  depotIn.add(segmentDamaged);
  depotIn.add(goldBytes);
  const insideReport = spotProof(depotIn, order);
  assert.equal(insideReport.supported, false);
  const missing5 = insideReport.missing.find(m => m.layer === 'LONG-END' && m.line === 5);
  assert.ok(missing5, '报告应明确指出小样缺少第 5 行片段');
  assert.equal(missing5!.reason, 'digest');
  assert.ok(insideReport.issues.some(i => i.kind === 'damaged' && i.layer === 'LONG-END' && i.row === 5));
  assert.throws(() => releaseSpot(depotIn, order), /尚不能领取/);

  // 场景三：目录或长度无法核对的来件不能进入工位，更不能猜边界签发。
  const truncated = endDamaged.subarray(0, endDamaged.length - 40);
  const depotBroken = new Depot();
  assert.throws(() => depotBroken.add(truncated), /来件长度不符|区域长度/);
  const badCatalog = Buffer.from(longBytes);
  badCatalog[40] ^= 1; // 翻动目录区字节（目录摘要将失配）
  assert.throws(() => depotBroken.add(badCatalog), /目录校验/);

  // CLI 端到端：spot 诊断、release-spot 签发、verify-spot 凭登记清单离线复算。
  const dir = await mkdtemp(join(tmpdir(), 'spot-accept-'));
  try {
    const paths = {
      long: join(dir, 'long.inkb'), gold: join(dir, 'gold.inkb'),
      order: join(dir, 'spot-order.json'), registryFile: join(dir, 'registry.json'),
      packet: join(dir, 'spot.pkt'),
    };
    await writeFile(paths.long, longBytes);
    await writeFile(paths.gold, goldBytes);
    await writeFile(paths.order, JSON.stringify(order));
    await writeFile(paths.registryFile, JSON.stringify(registryOf(longBytes, goldBytes)));
    const cli = fileURLToPath(new URL('../src/main.js', import.meta.url));
    const spotRun = spawnSync(process.execPath,
      [cli, 'spot', paths.order, paths.long, paths.gold], { encoding: 'utf8' });
    assert.equal(spotRun.status, 0, spotRun.stderr);
    assert.equal(JSON.parse(spotRun.stdout).supported, true);

    const releaseRun = spawnSync(process.execPath,
      [cli, 'release-spot', paths.order, paths.packet, paths.long, paths.gold], { encoding: 'utf8' });
    assert.equal(releaseRun.status, 0, releaseRun.stderr);

    const verifyRun = spawnSync(process.execPath,
      [cli, 'verify-spot', paths.packet, paths.registryFile], { encoding: 'utf8' });
    assert.equal(verifyRun.status, 0, verifyRun.stderr);
    const verifyJson = JSON.parse(verifyRun.stdout);
    assert.equal(verifyJson.registry, 'matched');
    assert.equal(verifyJson.report.supported, true);

    const autoVerify = spawnSync(process.execPath, [cli, 'verify', paths.packet], { encoding: 'utf8' });
    assert.equal(autoVerify.status, 0, autoVerify.stderr);

    // 受损在窗口内时，CLI spot 仍输出报告（exit 0），release-spot 拒绝（exit 1）。
    const badLong = join(dir, 'long-segment-bad.inkb');
    await writeFile(badLong, segmentDamaged);
    const blockedSpot = spawnSync(process.execPath,
      [cli, 'spot', paths.order, badLong, paths.gold], { encoding: 'utf8' });
    assert.equal(blockedSpot.status, 0, blockedSpot.stderr);
    const blockedJson = JSON.parse(blockedSpot.stdout);
    assert.equal(blockedJson.supported, false);
    assert.ok(blockedJson.missing.some((m: { line: number }) => m.line === 5));
    const blockedRelease = spawnSync(process.execPath,
      [cli, 'release-spot', paths.order, join(dir, 'should-not-exist.pkt'), badLong, paths.gold],
      { encoding: 'utf8' });
    assert.equal(blockedRelease.status, 1);
    assert.equal(JSON.parse(blockedRelease.stderr).code, 'incomplete');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  console.log(JSON.stringify({
    span,
    endDamage: { badRows: outsideReport.layers[0]!.arrivalBad, claimable: outsideReport.supported },
    segmentDamageMissing: insideReport.missing.map(m => `${m.layer}#${m.line}`),
    overlapPeak: handover.report.peak,
    spotPacketBytes: packetEnd.length,
    fullPacketBytes: fullPacket.length,
    ratio: Number((packetEnd.length / fullPacket.length).toFixed(3)),
    registry: handover.registry,
  }, null, 2));
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
