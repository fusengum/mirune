/**
 * 変換済みの番組から、データ放送のパケットを除く（設定「データ放送を残す」がオフのとき）。
 *
 * 変換のジョブ（`convert-stages.ts`）が、出力のファイルをtsreadexで書き換える。
 * tsreplaceの出力は映像以外を放送のまま残すので、データカルーセルがファイルの4割ほどを占める。
 *
 * @see docs/design/data-broadcast-setting.md §3
 * @module
 */
import { excludePidsInPlace } from '../adapters/tsreadex';

/** データ放送のstream_type：0x0D（データカルーセル）。0x0B・0x0Cも同じ扱い */
const DATA_BROADCAST_STREAM_TYPES: ReadonlySet<number> = new Set([0x0b, 0x0c, 0x0d]);

/**
 * PMTのPID→stream_typeから、除くPID（データ放送のES）を昇順で選ぶ。字幕・文字スーパー（0x06）などは選ばない。
 *
 * @param streamTypes PMTのPIDからstream_typeへの対応
 * @returns 除くPIDの昇順の配列
 */
export function dataBroadcastPids(streamTypes: ReadonlyMap<number, number>): number[] {
  return [...streamTypes]
    .filter(([, type]) => DATA_BROADCAST_STREAM_TYPES.has(type))
    .map(([pid]) => pid)
    .sort((a, b) => a - b);
}

/**
 * keepDataBroadcastの扱い：項目がない（古いジョブ）ときは残す。
 *
 * @param payload 変換のペイロード
 * @returns データ放送を残すならtrue
 */
export const keepsDataBroadcast = (payload: { keepDataBroadcast?: boolean | undefined }): boolean =>
  payload.keepDataBroadcast !== false;

/**
 * 出力のファイルからデータ放送を除く。
 *
 * 除くPIDがなければ何もしない。tsreadexがなければ除かずに残す。
 *
 * @param options 対象のファイルと、tsreadexのパス、PMTのstream_type、中断のシグナル、ログのファイル
 * @returns 除いたPIDの配列（なければ空）
 */
export async function stripDataBroadcast(options: {
  tsreadex: string | null | undefined;
  file: string;
  streamTypes: ReadonlyMap<number, number>;
  signal?: AbortSignal;
  logFile?: string;
}): Promise<number[]> {
  const pids = dataBroadcastPids(options.streamTypes);
  if (pids.length === 0 || options.tsreadex == null) return [];
  await excludePidsInPlace({
    tsreadex: options.tsreadex,
    file: options.file,
    pids,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.logFile === undefined ? {} : { logFile: options.logFile }),
  });
  return pids;
}
