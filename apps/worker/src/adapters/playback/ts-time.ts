/**
 * 放送TSから時刻を読む。
 *
 * TSの読み取り（同期、パケット、TOTのセクション）はarib-mmt-tlv-ts（@mirune/shared/playbackのts-reader.ts）に任せ、
 * ここは放送画質の再生で使う形にするだけ。
 *
 * - 映像のPESのPTS：記録の頭からの位置（秒）に直す
 * - TOTの時刻：リングのどこまでが「いま書かれたデータ」か（古い周回の残りとの境）を判定する
 *
 * @see docs/design/playback.md §9.14
 * @module
 */
import { mjdBCDToUnixEpoch } from 'arib-mmt-tlv-ts/utils.js';
import { PTS_HZ, TSReader, payloadOf, ptsDiffSec, readPesHeader } from '@mirune/shared/playback';

export { PTS_HZ, PTS_MODULO, ptsDiffSec, readFirstVideoPts } from '@mirune/shared/playback';

/** TSパケットの大きさ（バイト） */
export const TS_PACKET = 188;
const SYNC = 0x47;
const TOT_PID = 0x14;

/**
 * バッファの中で、188バイトおきに同期バイトが続く最初の位置を探す。
 * TSを書き換える処理（lead-trim.ts）が、書き換える位置を自分で数えるのに使う（読むだけの処理はTSReaderが同期を取る）
 *
 * @param buf TSのバイト列
 * @returns 最初の同期バイトの位置。見つからなければ-1
 */
export function findSyncOffset(buf: Uint8Array): number {
  const last = Math.min(buf.length - 1, TS_PACKET - 1 + TS_PACKET);
  for (let offset = 0; offset <= last; offset += 1) {
    if (buf[offset] !== SYNC) continue;
    let ok = true;
    for (let k = 1; k <= 2; k += 1) {
      const next = offset + k * TS_PACKET;
      if (next < buf.length && buf[next] !== SYNC) {
        ok = false;
        break;
      }
    }
    if (ok) return offset;
  }
  return -1;
}

/** ffmpegが主のストリームの開始時刻とみなさない（字幕・データの）開始時刻を、主より前でも数える幅（90kHz。1秒） */
const TEXT_START_WINDOW = PTS_HZ;

/**
 * 切り出したTSを入力にしたとき、ffmpegの入力の0秒（format.start_time）が、最初の映像PTSより何秒手前か（0以上）。
 * 放送のTSは音声のPESが映像より先に並ぶので、同じ位置から読むと最初の音声のPTSが映像より0.3〜0.4秒早い。
 * ffmpegの決め方（libavformatの`update_stream_timings`）に合わせ、映像・音声はPIDごとの最初のPESのPTSの最も
 * 早いものを、それ以外のPTSつきのPES（stream_id 0xBD。字幕など）は、それより1秒以内に早いときだけ使う。
 * 映像のPESがなければnull
 *
 * @param buf 切り出したTSのバイト列
 * @returns 手前の秒（0以上）。映像のPESがなければnull
 */
export function readStartLeadSec(buf: Uint8Array): number | null {
  // コールバックの中で決まるので、型の絞り込みが効く形（オブジェクト）で持つ
  const first: { video: number | null } = { video: null };
  const firstByPid = new Map<number, { pts: number; text: boolean }>();
  const reader = new TSReader();
  reader.addEventListener('packet', ({ packet }) => {
    if (!packet.payloadUnitStartIndicator || firstByPid.has(packet.pid)) return;
    const header = readPesHeader(payloadOf(packet));
    const pts = header?.pts ?? null;
    if (header === null || pts === null) return;
    const av = header.streamId >= 0xc0 && header.streamId <= 0xef;
    if (!av && header.streamId !== 0xbd) return;
    firstByPid.set(packet.pid, { pts, text: !av });
    if (first.video === null && header.streamId >= 0xe0) first.video = pts;
  });
  reader.push(buf);
  if (first.video === null) return null;
  const base = first.video;
  // 映像の最初のPTSからの差（負は映像より早い）。折り返しはptsDiffSecと同じに近い方を取る
  const offsets = [...firstByPid.values()].map(({ pts, text }) => ({
    diff: ptsDiffSec(pts, base) * PTS_HZ,
    text,
  }));
  let earliest = Math.min(0, ...offsets.filter((o) => !o.text).map((o) => o.diff));
  const text = Math.min(
    Number.POSITIVE_INFINITY,
    ...offsets.filter((o) => o.text).map((o) => o.diff),
  );
  if (text < earliest && earliest - text < TEXT_START_WINDOW) earliest = text;
  return earliest === 0 ? 0 : -earliest / PTS_HZ;
}

/** バッファの中で見つけたTOTの位置と時刻 */
export interface TotTime {
  /** バッファの先頭からのバイト位置（パケットの先頭） */
  offset: number;
  /** UNIXミリ秒（放送の時刻はJSTなので9時間引いてある） */
  epochMs: number;
}

/**
 * 修正ユリウス日と時刻（JST）をUNIXミリ秒にする（試験の組み立てに使う）
 *
 * @param mjd 修正ユリウス日
 * @param hour 時（JST）
 * @param minute 分
 * @param second 秒
 * @returns UNIXミリ秒
 */
export function jstToEpochMs(mjd: number, hour: number, minute: number, second: number): number {
  return (mjd - 40_587) * 86_400_000 + (hour * 3600 + minute * 60 + second) * 1000 - 9 * 3_600_000;
}

/**
 * バッファの中のTOTをすべて返す（TOTのセクションの読み取りとCRCの確かめはTSReader）。位置はTOTのセクションが
 * 載ったパケットの先頭（バッファの先頭から）。リングの読み出しは記録の頭から188バイトの倍数の位置で行う。
 * TDT（table_id 0x70）は読まない（放送はTOTを5秒ごとに送る）
 *
 * @param buf TSのバイト列
 * @returns 見つかったTOTを、バッファの先頭に近い順に並べたもの
 */
export function findTots(buf: Uint8Array): TotTime[] {
  const found: TotTime[] = [];
  let lastTotPacket = -1;
  const reader = new TSReader();
  reader.addEventListener('packet', ({ offset, packet }) => {
    if (packet.pid === TOT_PID && packet.payloadUnitStartIndicator) lastTotPacket = offset;
  });
  reader.addEventListener('tot', ({ section }) => {
    if (lastTotPacket >= 0)
      found.push({ offset: lastTotPacket, epochMs: mjdBCDToUnixEpoch(section.jstTime) * 1000 });
  });
  reader.push(buf);
  return found;
}
