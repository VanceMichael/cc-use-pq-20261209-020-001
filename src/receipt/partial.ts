/**
 * 兼容入口：局部小样交接件（partial handoff）。
 */
export {
  spotTag as partialTag,
  spotCap as partialCap,
  releaseSpot as releasePartialPacket,
  checkSpot as checkPartialPacket,
  releasePartial,
  checkPartial,
} from './spot-archive.js';
export {
  encodeSpotOrder as encodePartialOrder,
  decodeSpotOrder as decodePartialOrder,
} from './spot-wire.js';
export type { SpotHandover as PartialHandover } from './spot-archive.js';
