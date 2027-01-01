/**
 * 変換の合否の判定。変換後のファイルを、元のTSと比べる。
 *
 * 変換のジョブ（`convert-stages.ts`）が、変換の後に呼ぶ。純粋な関数で、外部コマンドは呼び出さない。
 *
 * @module
 */
import type { ProbeResult } from '../adapters/ffmpeg/ffprobe';
import { type TsInspection, nonVideoStreams, phantomStreams } from '../adapters/tsinspect';
import type { ProfileSnapshot } from '@mirune/shared/queue';

/** 変換後の再生時間が元とずれてよい範囲（秒）。実測は0.15秒 */
export const MAX_DURATION_DIFF_SEC = 1;
/** HEVCのstream_type（PMT） */
const HEVC_STREAM_TYPE = 0x24;
/** 59.94fpsとの差の許し幅 */
const FPS_TOLERANCE = 0.05;
const TARGET_FPS = 60000 / 1001;

/** 変換の合否の判定に渡す値 */
export interface VerifyInput {
  /** 変換に使ったプロファイル */
  profile: ProfileSnapshot;
  /** 元のTSのffprobeの結果と検査の結果 */
  source: { probe: ProbeResult; inspection: TsInspection };
  /** 変換後のファイルのffprobeの結果と検査の結果 */
  output: { probe: ProbeResult; inspection: TsInspection };
  /** 全編デコードをしたときの、映像のデコードエラーの行数。しなかったらnull */
  videoDecodeErrors: number | null;
}

/** 変換の合否の判定の結果 */
export interface VerifyResult {
  /** 合格ならtrue */
  ok: boolean;
  /** 不合格の理由（利用者に出す文）。合格なら空 */
  failures: string[];
  /** ジョブのmetricsに残す値 */
  facts: {
    /** 元と変換後の再生時間の差（秒）。どちらかを読めなければnull */
    durationDiffSec: number | null;
    /** 変換後のTEIのパケットの数 */
    outputTei: number;
    /** 変換後の映像のフレームレート。映像がなければnull */
    outputFps: number | null;
    /** 映像のデコードエラーの行数。全編デコードをしなかったらnull */
    videoDecodeErrors: number | null;
  };
}

/**
 * 変換の合否：映像がHEVC、フレームレートがプロファイルの指定、再生時間の差が1秒以内、
 * 映像以外のPIDとstream_typeの集合が元と同じ、出力のTEIが0、（行ったときは）映像のデコードエラーが0。
 * 音声のデコードエラーは元の放送の乱れに由来するので、不合格にしない。
 *
 * @param input プロファイル、元と変換後の検査の結果、映像のデコードエラーの行数
 * @returns 合否と、不合格の理由、metricsに残す値
 */
export function verifyConversion(input: VerifyInput): VerifyResult {
  const { source, output, profile } = input;
  const failures: string[] = [];

  const video = output.probe.video;
  if (video === null) failures.push('出力に映像がない');
  else if (video.codec !== 'hevc') failures.push(`映像がHEVCでない（${video.codec ?? '不明'}）`);

  // 元が順次走査でも変換できる（none）ので、そのときはフレームレートを問わない。
  // film24・vfrは未検証でcfr60の引数で変換するため、同じ値を期待する
  const outputFps = video?.fps ?? null;
  if (profile.deinterlace !== 'none' && video !== null) {
    if (outputFps === null || Math.abs(outputFps - TARGET_FPS) > FPS_TOLERANCE) {
      failures.push(`フレームレートが59.94でない（${outputFps?.toFixed(3) ?? '不明'}）`);
    }
  }

  const a = source.probe.durationSec;
  const b = output.probe.durationSec;
  const durationDiffSec = a === null || b === null ? null : Math.abs(a - b);
  if (durationDiffSec === null) failures.push('再生時間を読めない');
  else if (durationDiffSec > MAX_DURATION_DIFF_SEC) {
    failures.push(`再生時間が元と${durationDiffSec.toFixed(2)}秒ずれている`);
  }

  const before = nonVideoStreams(source.inspection);
  // tsreplaceは元のPMTの版が変わる瞬間に、記述子をPIDと読み違えたPMTを1度だけ出すことがある
  // （CRCは正しく、直後に正しいPMTへ戻る）。パケットのない増えた分は比べない。元にある分は残す
  const phantom = phantomStreams(output.inspection);
  const after = nonVideoStreams(output.inspection).filter(
    (stream) => before.includes(stream) || !phantom.has(stream),
  );
  if (before.join(',') !== after.join(',')) {
    failures.push(
      `映像以外のPIDと種類が元と違う（元${before.join(' ')} / 変換後${after.join(' ')}）`,
    );
  }

  const outVideoPid = output.inspection.videoPid;
  if (outVideoPid === null) failures.push('出力のPMTに映像がない');
  else {
    if (outVideoPid !== source.inspection.videoPid) failures.push('映像のPIDが元と違う');
    if (output.inspection.streamTypes.get(outVideoPid) !== HEVC_STREAM_TYPE) {
      failures.push('PMTの映像の種類がHEVCでない');
    }
  }

  if (output.inspection.tei !== 0)
    failures.push(`出力にTEIのパケットが${output.inspection.tei}個ある`);
  if (input.videoDecodeErrors !== null && input.videoDecodeErrors !== 0) {
    failures.push(`映像のデコードエラーが${input.videoDecodeErrors}行ある`);
  }

  return {
    ok: failures.length === 0,
    failures,
    facts: {
      durationDiffSec,
      outputTei: output.inspection.tei,
      outputFps,
      videoDecodeErrors: input.videoDecodeErrors,
    },
  };
}
