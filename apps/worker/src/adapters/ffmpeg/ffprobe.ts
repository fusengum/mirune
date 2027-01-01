/**
 * ffprobeで録画のストリームと長さを読む。
 *
 * 呼び出す外部コマンドはffprobe。
 *
 * @module
 */
import { z } from 'zod';
import { runChecked } from '../process/run';

const num = z.coerce.number();

const streamSchema = z.object({
  index: z.number().int(),
  /** MPEG-TSではPID（`0x111`） */
  id: z.string().optional(),
  codec_type: z.string().optional(),
  codec_name: z.string().optional(),
  width: z.number().int().optional(),
  height: z.number().int().optional(),
  avg_frame_rate: z.string().optional(),
  r_frame_rate: z.string().optional(),
  field_order: z.string().optional(),
});

const probeSchema = z.object({
  streams: z.array(streamSchema).default([]),
  format: z
    .object({ duration: num.optional(), size: num.optional(), start_time: num.optional() })
    .default({}),
});

/** ffprobeが読んだストリーム1本。読めなかった項目はnull */
export interface ProbedStream {
  /** ストリームのPID。MPEG-TS以外ではnull */
  pid: number | null;
  /** 種類（video、audio、subtitleなど） */
  type: string | null;
  /** コーデックの名前 */
  codec: string | null;
  /** 映像の幅（ピクセル） */
  width: number | null;
  /** 映像の高さ（ピクセル） */
  height: number | null;
  /** 59.94のように、平均のフレームレート */
  fps: number | null;
  /** fpsの元の分数（"30000/1001"）。読めなければnull */
  frameRate: string | null;
  /** フィールドの順（tt、bbなど）。プログレッシブならprogressive */
  fieldOrder: string | null;
}

/** {@link ffprobe}の結果 */
export interface ProbeResult {
  /** 長さ（秒）。読めなければnull */
  durationSec: number | null;
  /**
   * ffmpegの入力の0秒（format.start_time、流れの頭の早い方）。CMの区間を実体の秒に直す原点に使う
   * （docs/design/cm-detection.md §4.6）。読めなければnull
   */
  startTimeSec: number | null;
  /** すべてのストリーム */
  streams: ProbedStream[];
  /** 最初の映像のストリーム。なければnull */
  video: ProbedStream | null;
}

/**
 * "60000/1001"のような分数を、小数にする
 *
 * @param rate 分数の文字列
 * @returns 小数（59.94…）。0/0や読めない値はnull
 */
export function parseRate(rate: string | undefined): number | null {
  if (rate === undefined) return null;
  const [n, d] = rate.split('/').map(Number);
  if (n === undefined || d === undefined || !Number.isFinite(n) || !Number.isFinite(d) || d === 0) {
    return null;
  }
  return n / d;
}

/**
 * ffprobeの`-of json`の出力から、ストリームと長さを読む。
 *
 * @param json ffprobeの出力を`JSON.parse`したもの
 * @returns 読んだ結果
 * @throws 出力の形が違うとき（zodの検査に通らないとき）
 */
export function parseProbe(json: unknown): ProbeResult {
  const parsed = probeSchema.parse(json);
  const streams: ProbedStream[] = parsed.streams.map((s) => ({
    pid: s.id === undefined ? null : Number.parseInt(s.id, 16),
    type: s.codec_type ?? null,
    codec: s.codec_name ?? null,
    width: s.width ?? null,
    height: s.height ?? null,
    fps: parseRate(s.avg_frame_rate) ?? parseRate(s.r_frame_rate),
    frameRate:
      parseRate(s.avg_frame_rate) !== null
        ? (s.avg_frame_rate ?? null)
        : parseRate(s.r_frame_rate) !== null
          ? (s.r_frame_rate ?? null)
          : null,
    fieldOrder: s.field_order ?? null,
  }));
  return {
    durationSec: parsed.format.duration ?? null,
    startTimeSec:
      parsed.format.start_time !== undefined && Number.isFinite(parsed.format.start_time)
        ? parsed.format.start_time
        : null,
    streams,
    video: streams.find((s) => s.type === 'video') ?? null,
  };
}

/**
 * 字幕のストリーム（arib_caption、または種類が字幕）があるかを判定する
 *
 * @param probe {@link ffprobe}の結果
 * @returns あればtrue
 */
export const hasCaptionStream = (probe: ProbeResult): boolean =>
  probe.streams.some((s) => s.codec === 'arib_caption' || s.type === 'subtitle');

/**
 * ffprobeで録画のストリームと長さを読む。
 *
 * @param command ffprobeの実行ファイル
 * @param file 読む録画ファイル
 * @param options `logFile`にffprobeの標準エラーを残すファイル
 * @returns 読んだ結果
 */
export async function ffprobe(
  command: string,
  file: string,
  options: { logFile?: string } = {},
): Promise<ProbeResult> {
  const result = await runChecked({
    command,
    // PMTが途中で変わる録画（マルチ編成の切り替え）は、バージョンをまたいで1本の映像・音声として読む（付けないと映像が2本に分かれ、再生時間がN/Aになる）
    args: [
      '-v',
      'error',
      '-merge_pmt_versions',
      '1',
      '-show_streams',
      '-show_format',
      '-of',
      'json',
      file,
    ],
    captureStdout: true,
    timeoutMs: 10 * 60_000,
    ...(options.logFile === undefined ? {} : { logFile: options.logFile }),
  });
  return parseProbe(JSON.parse(result.stdout));
}
