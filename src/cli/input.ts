import { hex, integer, key, paperText, reject } from '../errors.js';
import { type Box, layerCap, rotation, validateWork, type Layer, type Work } from '../desk/layout.js';
import { validateSpot, type SpotOrder } from '../desk/spot.js';
import { rasterCap } from '../plate/binary.js';
import { readInk, type Ink, type PlateDraft } from '../plate/format.js';

const decoder = new TextDecoder('utf8', { fatal: true });
export const configCap = 1_200_000;

export function json(bytes: Buffer): unknown {
  try {
    return JSON.parse(decoder.decode(bytes)) as unknown;
  } catch {
    reject('format', '需要 UTF-8 JSON 文件');
  }
}

function object(value: unknown, fields?: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || !value || Array.isArray(value)) {
    reject('format', '需要对象');
  }
  const record = value as Record<string, unknown>;
  if (fields) {
    for (const field of fields) {
      if (!Object.hasOwn(record, field)) reject('format', `缺少 ${field}`);
    }
    if (Object.keys(record).some(k => !fields.includes(k))) {
      reject('format', '包含未登记输入字段');
    }
  }
  return record;
}

function list(value: unknown, min: number, max: number, name: string): unknown[] {
  if (!Array.isArray(value)) {
    reject('format', `${name}需要数组`);
  }
  integer(value.length, min, max, name);
  return value;
}

function dimensions(value: Record<string, unknown>): { width: number; height: number } {
  return { width: integer(value.width, 1, rasterCap, '宽'), height: integer(value.height, 1, rasterCap, '高') };
}

export function draft(value: unknown): PlateDraft {
  const obj = object(value, ['studio', 'id', 'revision', 'ink', 'width', 'height', 'rows']);
  const { width, height } = dimensions(obj);
  return {
    width, height, studio: key(obj.studio, '制版室'), id: key(obj.id, '印版号'),
    revision: integer(obj.revision, 1, 65535, '版号'), ink: readInk(obj.ink),
    rows: list(obj.rows, height, height, '行数')
      .map(row => list(row, width, width, '行宽').map(tone => integer(tone, 0, 15, '色量'))),
  };
}

function trim(value: unknown): Box {
  const obj = object(value, ['x', 'y', 'width', 'height']);
  return { ...dimensions(obj), x: integer(obj.x, 0, rasterCap, '横坐标'),
    y: integer(obj.y, 0, rasterCap, '纵坐标') };
}

function layer(value: unknown): Layer {
  const obj = object(value, ['name', 'plate', 'digest', 'ink', 'x', 'y', 'rotate']);
  const ref = object(obj.plate, ['studio', 'id', 'revision']);
  return {
    name: key(obj.name, '版层名'), ink: readInk(obj.ink), digest: hex(obj.digest, '原件摘要'),
    x: integer(obj.x, -rasterCap, rasterCap, '横坐标'), y: integer(obj.y, -rasterCap, rasterCap, '纵坐标'),
    rotate: rotation(obj.rotate),
    plate: { studio: key(ref.studio, '制版室'), id: key(ref.id, '印版号'),
      revision: integer(ref.revision, 1, 65535, '版号') },
  };
}

export function work(value: unknown): Work {
  const obj = object(value, ['name', 'station', 'width', 'height', 'trim', 'pointBudget', 'inkBudget', 'layers']);
  const budget: Partial<Record<Ink, number>> = {};
  for (const [color, value] of Object.entries(object(obj.inkBudget))) {
    budget[readInk(color)] = integer(value, 0, 0xffffffff, '颜色总额度');
  }
  const job = {
    name: paperText(obj.name, '作业名'), station: key(obj.station, '工位'),
    ...dimensions(obj), trim: trim(obj.trim), inkBudget: budget,
    pointBudget: integer(obj.pointBudget, 1, 120, '单点额度'),
    layers: list(obj.layers, 1, layerCap, '版层数').map(layer),
  };
  validateWork(job);
  return job;
}

export function window(value: unknown): import('../plate/region.js').Window {
  const obj = object(value, ['x', 'y', 'w', 'h']);
  return {
    x: integer(obj.x, 0, rasterCap - 1, '窗口起始横轴'),
    y: integer(obj.y, 0, rasterCap - 1, '窗口起始纵轴'),
    w: integer(obj.w, 1, rasterCap, '窗口宽'),
    h: integer(obj.h, 1, rasterCap, '窗口高'),
  };
}

/** 纸面小样窗口：同时接受 {x,y,width,height} 与 region 风格的 {x,y,w,h}。 */
export function spotWindow(value: unknown): Box {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    reject('format', '小样窗口需要对象');
  }
  const obj = value as Record<string, unknown>;
  const hasLong = Object.hasOwn(obj, 'width') || Object.hasOwn(obj, 'height');
  const width = hasLong
    ? integer(obj.width, 1, rasterCap, '小样窗口宽')
    : integer(obj.w, 1, rasterCap, '小样窗口宽');
  const height = hasLong
    ? integer(obj.height, 1, rasterCap, '小样窗口高')
    : integer(obj.h, 1, rasterCap, '小样窗口高');
  return {
    x: integer(obj.x, 0, rasterCap - 1, '小样窗口横坐标'),
    y: integer(obj.y, 0, rasterCap - 1, '小样窗口纵坐标'),
    width,
    height,
  };
}

/** 判断一份 JSON 是否携带显式纸面窗口（spot 作业）。 */
export function isSpotJson(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return ['window', 'spot', 'scope', 'region'].some(key => Object.hasOwn(record, key));
}

/** 小样作业使用的窗口字段名（window 为正式名，其余为兼容别名）。 */
function spotWindowValue(obj: Record<string, unknown>): unknown {
  return obj.window ?? obj.spot ?? obj.scope ?? obj.region;
}

/**
 * 小样作业 JSON：字段与 sample 作业一致，另需显式 window 指定小幅范围。
 * 为便于复用既有整幅作业，允许附带 trim（仅校验，不作为窗口边界）。
 */
export function spotOrder(value: unknown): SpotOrder {
  const obj = object(value);
  const allowed = ['name', 'station', 'width', 'height', 'trim', 'window', 'spot', 'scope', 'region',
    'pointBudget', 'inkBudget', 'layers'];
  for (const field of ['name', 'station', 'width', 'height', 'pointBudget', 'inkBudget', 'layers']) {
    if (!Object.hasOwn(obj, field)) reject('format', `缺少 ${field}`);
  }
  if (!spotWindowValue(obj)) reject('format', '缺少 window 小样窗口');
  if (Object.keys(obj).some(key => !allowed.includes(key))) {
    reject('format', '包含未登记输入字段');
  }
  const budget: Partial<Record<Ink, number>> = {};
  for (const [color, amount] of Object.entries(object(obj.inkBudget))) {
    budget[readInk(color)] = integer(amount, 0, 0xffffffff, '颜色总额度');
  }
  if (obj.trim !== undefined) trim(obj.trim);
  const order: SpotOrder = {
    name: paperText(obj.name, '作业名'),
    station: key(obj.station, '工位'),
    ...dimensions(obj),
    window: spotWindow(spotWindowValue(obj)),
    pointBudget: integer(obj.pointBudget, 1, 120, '单点额度'),
    inkBudget: budget,
    layers: list(obj.layers, 1, layerCap, '版层数').map(layer),
  };
  validateSpot(order);
  return order;
}

function point(value: unknown) {
  const obj = object(value, ['x', 'y']);
  return { x: integer(obj.x, 0, rasterCap, '横坐标'), y: integer(obj.y, 0, rasterCap, '纵坐标') };
}

export function slip(value: unknown): import('../receipt/register-slip.js').SlipRequest {
  const obj = object(value, ['workbench', 'paper', 'tolerance', 'marks']);
  return {
    workbench: paperText(obj.workbench, '校准场地'), paper: point(obj.paper),
    tolerance: integer(obj.tolerance, 0, 8, '校准允许偏差'),
    marks: list(obj.marks, 2, 12, '校准标记').map(item => {
      const mark = object(item, ['id', 'plate', 'print']);
      return { id: key(mark.id, '标记号'), plate: point(mark.plate), print: point(mark.print) };
    }),
  };
}

export function expected(value: unknown): import('../desk/inventory.js').ExpectedPlate[] {
  return list(value, 1, 64, '预期印版').map(item => {
    const row = object(item, ['ref', 'digest', 'width', 'height', 'ink']);
    const r = object(row.ref, ['studio', 'id', 'revision']);
    return { ...dimensions(row), digest: hex(row.digest, '原件摘要'), ink: readInk(row.ink),
      ref: { studio: key(r.studio, '制版室'), id: key(r.id, '印版号'), revision: integer(r.revision, 1, 65535, '版号') } };
  });
}
