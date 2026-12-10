import { reconcile } from './desk/inventory.js';
import { regionOf } from './plate/region.js';
import { checkSlip, makeSlip, slipCap } from './receipt/register-slip.js';
import { ProofFault, reject } from './errors.js';
import { plateCap } from './plate/binary.js';
import { encodePlate, scanPlate } from './plate/format.js';
import { Depot } from './desk/depot.js';
import { compare } from './desk/compare.js';
import { produce } from './desk/impression.js';
import { spotProof, spotFromWork } from './desk/spot.js';
import { archiveCap, checkRelease, release } from './receipt/archive.js';
import { checkSpot, releaseSpot, spotCap, spotTag } from './receipt/spot-archive.js';
import { readFile, writeComplete } from './cli/files.js';
import {
  configCap, draft, expected, isSpotJson, json, slip, spotOrder, spotWindow, window, work,
} from './cli/input.js';

const help = `离线版画样张交接台
  encode <印版 JSON> <输出印版>
  inspect <印版>
  region <窗口 JSON> <印版>
  inventory <预期 JSON> <印版> [更多印版...]
  calibrate <测量 JSON> <印版> <校准交接件>
  verify-alignment <校准交接件>
  sample <作业 JSON> <印版> [更多印版...]
  spot <小样作业 JSON> <印版> [更多印版...]
    小样作业在 sample 作业字段外另含 window: {x,y,w,h}（也接受 width/height），
    窗口为纸面坐标，只复算该小幅范围；窗口外的坏行不阻塞。
    也支持 <整幅作业 JSON> <窗口 JSON> <印版>... 两文件形式。
  release-spot <小样作业 JSON> <输出小样交接件> <印版> [更多印版...]
    只携带小样位图、作业规则、目录与窗口所需真实行片段；
    坏行落在窗口内或缺目录/长度核对时拒绝签发并指出行段。
  verify-spot <小样交接件> [工位登记清单 JSON]
  compare <旧作业 JSON> <新作业 JSON> <印版> [更多印版...]
  release <作业 JSON> <输出交接件> <印版> [更多印版...]
  verify <交接件>（自动识别完整交接件 PRFK 与小样交接件 SPOT）`;

function args(input: string[], min: number, max = min): void {
  if (input.length < min || input.length > max) {
    reject('format', '参数数量错误，请查看 --help');
  }
}

async function j(path: string): Promise<unknown> {
  return json(await readFile(path, configCap));
}

async function load(paths: string[]): Promise<Depot> {
  const depot = new Depot();
  for (const path of paths) depot.add(await readFile(path, plateCap));
  return depot;
}

/** spot 报告：标准小样作业，或“整幅作业 + 独立窗口文件”两文件形式。 */
async function runSpotCommand(input: string[]): Promise<unknown> {
  const parsed = await j(input[0]);
  if (isSpotJson(parsed)) {
    return spotProof(await load(input.slice(1)), spotOrder(parsed));
  }
  if (input.length >= 3) {
    const windowParsed = await j(input[1]);
    const order = spotFromWork(work(parsed), spotWindow(windowParsed));
    return spotProof(await load(input.slice(2)), order);
  }
  reject('format', '小样作业 JSON 必须显式包含 window 窗口，不能用猜测的边界');
}

/** 小样领取件签发：返回回读结果并原子写出。 */
async function runReleaseSpotCommand(input: string[]): Promise<unknown> {
  const order = spotOrder(await j(input[0]));
  const bytes = releaseSpot(await load(input.slice(2)), order);
  const result = checkSpot(bytes);
  await writeComplete(input[1], bytes);
  return result;
}

async function runVerifySpotCommand(input: string[]): Promise<unknown> {
  const bytes = await readFile(input[0], spotCap);
  const registry = input[1] ? expected(await j(input[1])) : undefined;
  return checkSpot(bytes, registry);
}

async function run([command, ...input]: string[]): Promise<unknown> {
  switch (command) {
    case 'encode': {
      args(input, 2);
      const bytes = encodePlate(draft(await j(input[0])));
      await writeComplete(input[1], bytes);
      const { header, fingerprint } = scanPlate(bytes);
      return { header, fingerprint, bytes: bytes.length };
    }
    case 'inspect': {
      args(input, 1);
      const mark = scanPlate(await readFile(input[0], plateCap));
      return { ...mark, lines: mark.lines.map(line => {
        if (line.status === 'bad') return line;
        const { values, ...location } = line;
        return { ...location, samples: Array.from(values) };
      }) };
    }
    case 'region':
      args(input, 2);
      return regionOf(await readFile(input[1], plateCap), window(await j(input[0])));
    case 'inventory': {
      args(input, 2, 65);
      const queue = [];
      for (const [i, file] of input.slice(1).entries()) {
        queue.push({ name: 'ARRIVAL-' + (i + 1), bytes: await readFile(file, plateCap) });
      }
      return reconcile(expected(await j(input[0])), queue);
    }
    case 'calibrate': {
      args(input, 3);
      const bytes = makeSlip(slip(await j(input[0])), await readFile(input[1], plateCap));
      const info = checkSlip(bytes);
      await writeComplete(input[2], bytes);
      return info;
    }
    case 'verify-alignment':
      args(input, 1);
      return checkSlip(await readFile(input[0], slipCap));
    case 'sample': {
      args(input, 2, 9);
      const parsed = await j(input[0]);
      if (isSpotJson(parsed)) {
        return spotProof(await load(input.slice(1)), spotOrder(parsed));
      }
      return produce(await load(input.slice(1)), work(parsed));
    }
    case 'spot':
    case 'partial':
    case 'spot-proof':
    case 'proof-spot':
      args(input, 2, 9);
      return runSpotCommand(input);
    case 'compare': {
      args(input, 3, 18);
      return compare(await load(input.slice(2)), work(await j(input[0])), work(await j(input[1])));
    }
    case 'release': {
      args(input, 3, 10);
      const parsed = await j(input[0]);
      if (isSpotJson(parsed)) {
        const order = spotOrder(parsed);
        const bytes = releaseSpot(await load(input.slice(2)), order);
        const result = checkSpot(bytes);
        await writeComplete(input[1], bytes);
        return result;
      }
      const bytes = release(await load(input.slice(2)), work(parsed));
      const result = checkRelease(bytes);
      await writeComplete(input[1], bytes);
      return result;
    }
    case 'release-spot':
    case 'spot-release':
    case 'release-partial':
    case 'spot-claim':
    case 'issue-spot':
    case 'claim': {
      args(input, 3, 10);
      return runReleaseSpotCommand(input);
    }
    case 'verify-spot':
    case 'verify-partial':
    case 'spot-verify':
    case 'check-spot':
      args(input, 1, 2);
      return runVerifySpotCommand(input);
    case 'verify': {
      args(input, 1);
      const bytes = await readFile(input[0], archiveCap);
      if (bytes.subarray(0, spotTag.length).toString('latin1') === spotTag) {
        return checkSpot(bytes);
      }
      return checkRelease(bytes);
    }
    default:
      reject('format', '未知命令，请查看 --help');
  }
}

const input = process.argv.slice(2);
if (!input.length || input[0] === '--help') {
  console.log(help);
} else {
  try {
    console.log(JSON.stringify(await run(input), null, 2));
  } catch (err) {
    const known = err instanceof ProofFault;
    console.error(JSON.stringify({
      code: known ? err.code : 'io', message: err instanceof Error ? err.message : String(err),
      ...(known && err.offset !== undefined ? { offset: err.offset } : {}),
    }));
    process.exitCode = 1;
  }
}
