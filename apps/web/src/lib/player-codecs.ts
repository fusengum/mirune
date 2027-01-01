/**
 * この端末（ブラウザ）が再生できる映像のコーデックを、ブラウザに問い合わせて決める。再生の依頼に載せて、
 * streamerが送るコーデックを選ぶ（HEVCを再生できればHEVC、できなければH.264）。副作用はなく、問い合わせは渡す。
 * 判定に使う型の文字列は、送る映像（fMP4、1080p59.94のMainプロファイル）と同じ形にする。
 *
 * @see docs/design/playback.md §9.11
 * @module
 */
import type { StreamCodec } from '@mirune/shared/domain';
import type { PlayerEngine } from './player-engine';

/** HEVC（hvc1、Main、レベル4.1）とAACのfMP4 */
export const HEVC_MIME_TYPE = 'video/mp4; codecs="hvc1.1.6.L123.B0,mp4a.40.2"';
/** H.264（High、レベル4.2）とAACのfMP4 */
export const H264_MIME_TYPE = 'video/mp4; codecs="avc1.64002a,mp4a.40.2"';

/** コーデックの問い合わせ（ブラウザの機能を渡す） */
export interface CodecProbe {
  /** 再生のしかた。hls.jsはMSE（MediaSource）、nativeはSafariのHLSの直読み */
  engine: Exclude<PlayerEngine, 'unsupported'>;
  /** `MediaSource.isTypeSupported`（hls.jsのとき）。なければ使えない */
  isTypeSupported: ((type: string) => boolean) | null;
  /** `video.canPlayType`（nativeのとき）。空の文字列は再生できない */
  canPlayType: (type: string) => string;
}

/**
 * 型の映像を再生できるかをブラウザに問い合わせる
 *
 * @param probe ブラウザへの問い合わせ
 * @param type 型の文字列
 * @returns 再生できるときはtrue
 */
function supports(probe: CodecProbe, type: string): boolean {
  if (probe.engine === 'hls.js') return probe.isTypeSupported?.(type) === true;
  return probe.canPlayType(type) !== '';
}

/**
 * 再生できるコーデック。HEVCを再生できれば先頭に置く。H.264は常に入れる
 * （再生できない端末はほぼなく、問い合わせが誤って空でも、何も送れなくならないように）。
 *
 * @param probe ブラウザへの問い合わせ
 * @returns 再生できるコーデック（優先する順）
 */
export function detectCodecs(probe: CodecProbe): StreamCodec[] {
  return supports(probe, HEVC_MIME_TYPE) ? ['hevc', 'h264'] : ['h264'];
}

/**
 * 「互換性を優先する」（利用者の設定）がオンなら、端末がHEVCを再生できてもH.264のみにする。
 * HEVCを再生できない端末向けの変換を、HEVCを再生できる端末で確かめるときにも使う
 *
 * @param codecs 端末が再生できるコーデック
 * @param preferCompatibility 「互換性を優先する」がオンか
 * @returns 送るコーデックの候補
 */
export function applyCompatibility(
  codecs: readonly StreamCodec[],
  preferCompatibility: boolean,
): StreamCodec[] {
  return preferCompatibility ? ['h264'] : [...codecs];
}
