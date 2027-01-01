/**
 * 再生のために変換するときの映像の品質（コーデックと解像度ごと）。遠くの回線（外から見る場合など）でも
 * 途切れないように、解像度ごとにビットレートの上限を決める。
 * 値はここ1か所にまとめ、実機で調整しやすくする。
 *
 * - maxrateKbps / bufsizeKbps：ビットレートの上限と、その平均を見る窓（約2秒分）
 * - quality：品質の指定（H.264はcq／crf、HEVCはcq／crf）。上限に収まる範囲で、これを満たす
 * - bframes：Bフレームの数。NVENCのHEVCはPascal世代（GTX 1080、GRID P4）でBフレームが使えないので0
 *
 * @see docs/design/playback.md §9.11
 * @module
 */
import type { Resolution } from './resolution';

/** 再生のために変換して送るコーデック */
export const streamCodecs = ['h264', 'hevc'] as const;
/** 再生のために変換して送るコーデック */
export type StreamCodec = (typeof streamCodecs)[number];

/** 解像度とコーデックごとの変換の品質 */
export interface StreamQuality {
  /** ビットレートの上限（kbps） */
  maxrateKbps: number;
  /** 上限の平均を見る窓の大きさ（kbit。約2秒分） */
  bufsizeKbps: number;
  /** 品質の指定（cq／crf）。小さいほど高画質 */
  quality: number;
  /** Bフレームの数 */
  bframes: number;
}

/** コーデックと解像度ごとの変換の品質。HEVCは同じ画質でH.264の約6割のビットレートを目安にする（余裕を見て6割） */
export const STREAM_QUALITY: Record<StreamCodec, Record<Resolution, StreamQuality | null>> = {
  h264: {
    '1080p': { maxrateKbps: 5000, bufsizeKbps: 10_000, quality: 24, bframes: 2 },
    '720p': { maxrateKbps: 3000, bufsizeKbps: 6000, quality: 25, bframes: 2 },
    '480p': { maxrateKbps: 1500, bufsizeKbps: 3000, quality: 26, bframes: 2 },
  },
  hevc: {
    '1080p': { maxrateKbps: 3000, bufsizeKbps: 6000, quality: 27, bframes: 0 },
    '720p': { maxrateKbps: 1800, bufsizeKbps: 3600, quality: 28, bframes: 0 },
    '480p': { maxrateKbps: 900, bufsizeKbps: 1800, quality: 29, bframes: 0 },
  },
};

/**
 * この解像度を、このコーデックで変換するときの品質を返す。
 *
 * @param codec 変換して送るコーデック
 * @param resolution 解像度
 * @returns 品質。対応していないならnull
 */
export const streamQualityOf = (codec: StreamCodec, resolution: Resolution): StreamQuality | null =>
  STREAM_QUALITY[codec][resolution];

/**
 * 端末が再生できるコーデックから、変換して送るコーデックを決める。HEVCを再生できればそれ（ビットレートが小さい）、
 * そうでなければH.264。`hevcEnabled`が偽（streamerの設定でHEVCを止めているとき）は、常にH.264。
 *
 * @param supported 端末が再生できるコーデック
 * @param hevcEnabled streamerでHEVCを使えるか
 * @returns 変換して送るコーデック
 */
export function chooseStreamCodec(
  supported: readonly StreamCodec[],
  hevcEnabled = true,
): StreamCodec {
  return hevcEnabled && supported.includes('hevc') ? 'hevc' : 'h264';
}
