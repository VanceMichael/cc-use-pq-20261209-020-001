/**
 * 小样领取件的简洁入口；完整实现与二进制格式在 ./spot-archive.js。
 */
export {
  spotTag,
  spotCap,
  releaseSpot,
  checkSpot,
  issueSpot,
  claimSpot,
  makeSpotPacket,
  verifySpot,
  readSpotPacket,
} from './spot-archive.js';
export type { SpotHandover, SpotLayerCheck, SpotReceipt } from './spot-archive.js';
export { encodeSpotOrder, decodeSpotOrder } from './spot-wire.js';
export type {
  SpotOrder, SpotImpression, SpotLayerReport, SpotMissingSegment,
  SpotReport, SpotProof, SpotRequest, SpotWindow, RowSpan,
} from '../desk/spot.js';
