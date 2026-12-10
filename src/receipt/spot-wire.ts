import { integer, key, paperText, reject } from '../errors.js';
import { BufferSink, Cursor, hashBytes } from '../plate/binary.js';
import { inks, readInk, type Ink } from '../plate/format.js';
import { layerCap } from '../desk/layout.js';
import { validateSpot, type SpotOrder } from '../desk/spot.js';
import { readLayer, writeLayer } from './work-wire.js';

const maxSpotOrder = 4096;

/** 小样作业的确定性二进制规则：窗口与各层旋转/套准/摘要全部落盘。 */
export function encodeSpotOrder(value: SpotOrder): Buffer {
  validateSpot(value);
  const output = new BufferSink(maxSpotOrder);
  output.text(value.name, 120).text(value.station, 24)
    .short(value.width).short(value.height);
  output.short(value.window.x).short(value.window.y)
    .short(value.window.width).short(value.window.height);
  output.byte(value.pointBudget);
  const budgets = inks.filter(ink => Object.hasOwn(value.inkBudget, ink));
  output.byte(budgets.length);
  for (const ink of budgets) {
    output.byte(inks.indexOf(ink));
    output.word(value.inkBudget[ink] ?? 0);
  }
  output.byte(value.layers.length);
  for (const layer of value.layers) writeLayer(output, layer);
  return output.finish();
}

export function decodeSpotOrder(input: Buffer): SpotOrder {
  if (input.length > maxSpotOrder) reject('limit', '交接件所附的小样规则过大');
  const reader = new Cursor(input);
  const name = paperText(reader.text(120), '作业');
  const station = key(reader.text(24), '工位');
  const width = reader.short();
  const height = reader.short();
  const window = { x: reader.short(), y: reader.short(), width: reader.short(), height: reader.short() };
  const pointBudget = reader.byte();
  const count = integer(reader.byte(), 1, inks.length, '工位颜色数');
  const inkBudget: Partial<Record<Ink, number>> = {};
  let previous = -1;
  for (let i = 0; i < count; i += 1) {
    const value = reader.byte();
    if (value <= previous) {
      reject('format', '工位颜色重复或顺序不正确');
    }
    previous = value;
    inkBudget[readInk(inks[value])] = reader.word();
  }
  const layers = Array.from(
    { length: integer(reader.byte(), 1, layerCap, '版层数') },
    () => readLayer(reader),
  );
  reader.end();
  const value: SpotOrder = { name, station, width, height, window, pointBudget, inkBudget, layers };
  validateSpot(value);
  return value;
}
