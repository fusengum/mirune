/**
 * 使えるエンコーダーの判定と選択。副作用がなく、外部コマンドは呼び出さない。
 *
 * @see docs/design/encoders.md §5
 * @module
 */
import { AUTO_ENCODER_ORDER, type EncodeBackend, type EncoderId } from '@mirune/shared/domain';

/** 見つかったツールのパス（なければnull） */
export interface EncoderTools {
  /** tsreplace */
  tsreplace: string | null;
  /** ffmpeg */
  ffmpeg: string | null;
  /** NVEncC */
  nvencc: string | null;
  /** QSVEncC */
  qsvencc: string | null;
  /** VCEEncC */
  vceencc: string | null;
  /** IntelとAMDのGPUのレンダーノード（/dev/dri/renderD*）。なければnull */
  renderNode: string | null;
}

/**
 * ツールが見つかっているエンコーダーを挙げる（docs/design/encoders.md §5.1）。
 * QSV・AMDは、tsreplaceとQSVEncC・VCEEncCに加えて、GPUのレンダーノードが見えているときのみ入れる
 * （イメージにはGPUの種類ごとに片方のツールしか入らず、GPUのないマシンで選べるエンコーダーとして挙がらないようにする）。
 * ソフトウェアはtsreplaceとffmpegだけで動く
 *
 * @param tools 見つかったツールのパス
 * @returns 使えるエンコーダー（nvenc、qsv、amf、softwareの順）
 */
export function availableEncoders(tools: EncoderTools): EncoderId[] {
  const list: EncoderId[] = [];
  if (tools.tsreplace !== null && tools.nvencc !== null) list.push('nvenc');
  if (tools.tsreplace !== null && tools.qsvencc !== null && tools.renderNode !== null) {
    list.push('qsv');
  }
  if (tools.tsreplace !== null && tools.vceencc !== null && tools.renderNode !== null) {
    list.push('amf');
  }
  if (tools.tsreplace !== null && tools.ffmpeg !== null) list.push('software');
  return list;
}

/** {@link selectEncoder}の結果 */
export type EncoderChoice =
  | { ok: true; encoder: EncoderId }
  | {
      ok: false;
      /**
       * no-hardware：自動で、使えるハードウェアのエンコーダーがない（ソフトウェアには切り替えない）。
       * unavailable：名前で選んだエンコーダーが、このマシンでは使えない
       */
      reason: 'no-hardware' | 'unavailable';
    };

/**
 * 設定（自動・名前）と、このマシンで使えるものから、変換に使うエンコーダーを1つ選ぶ
 *
 * @see docs/design/encoders.md §5.2
 * @param setting 設定。autoなら`AUTO_ENCODER_ORDER`の順で最初に使えるもの
 * @param available このマシンで使えるエンコーダー
 * @returns 選んだエンコーダー。選べなければ理由
 */
export function selectEncoder(
  setting: EncodeBackend,
  available: readonly EncoderId[],
): EncoderChoice {
  if (setting === 'auto') {
    const found = AUTO_ENCODER_ORDER.find((id) => available.includes(id));
    return found === undefined
      ? { ok: false, reason: 'no-hardware' }
      : { ok: true, encoder: found };
  }
  return available.includes(setting)
    ? { ok: true, encoder: setting }
    : { ok: false, reason: 'unavailable' };
}
