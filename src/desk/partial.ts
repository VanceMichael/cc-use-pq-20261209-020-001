/**
 * 兼容入口：指定小幅范围（partial spot）打样的核心实现位于 ./spot.js。
 * 这里以 partial 命名再导出，便于按“局部小样”语义引用。
 */
export {
  validateSpot as validatePartial,
  spotFromWork as partialOrderFromWork,
  spotRowSpan as partialRowSpan,
  neededRowSpan,
  renderSpot as renderPartial,
  renderSpotPacket as renderPartialPacket,
  spotProof as producePartial,
  spotProof as spotPartial,
  produceSpot,
  spot,
  refKey,
} from './spot.js';
export type {
  SpotOrder as PartialOrder,
  SpotImpression as PartialImpression,
  SpotLayerReport as PartialLayerReport,
  SpotMissingSegment as PartialMissingSegment,
  RowSpan as PartialRowSpanResult,
  SpotRun as PartialRun,
  SpotBundle as PartialBundle,
  PacketFragmentLayer as PartialFragmentLayer,
} from './spot.js';
