/**
 * 放送画質の再生で、ffmpegに流す頭の部分から、最初の映像より前の時刻の音声・字幕などのPESを除く（同じ長さの
 * nullパケットに置き換える。副作用なし）。外部コマンドは呼び出さない。
 *
 * ffmpegは入力の0秒を、ストリームの最初のPTSのうち最も早いもの（format.start_time）にする。放送のTSは、同じ位置から
 * 読むと音声のPESが映像より0.3〜0.4秒早い時刻を持つので、そのまま流すと、セッションの出力の0秒が最初の映像より手前に
 * なる。DRの位置は映像の時間軸（記録の頭の最初の映像PTSを0秒とする。docs/design/playback.md §9.3）で数えるので、
 * 位置の表示、CMの区間、途中からの移動が、その分（録画で0.3〜0.4秒）手前にずれる。
 * ffmpegの`-ss`は、音声を詰め替える（`-c:a copy`）と
 * 標準入力では落とし方が値によって変わるので使わない。
 *
 * @see docs/design/playback.md §9.3
 * @module
 */
import { TS_PACKET, findSyncOffset, ptsDiffSec } from './ts-time';

/** 頭のこの長さを見たら、あとはそのまま流す（音声の先行は1秒未満。16Mbpsで約2秒分） */
const DEFAULT_LIMIT_BYTES = 4 * 1024 * 1024;
const SYNC = 0x47;

const NULL_PACKET = (() => {
  const b = Buffer.alloc(TS_PACKET, 0xff);
  b[0] = SYNC;
  b[1] = 0x1f;
  b[2] = 0xff;
  b[3] = 0x10;
  return b;
})();

/** 頭の部分から先行した音声・字幕のPESを除く、状態を持つ変換器 */
export interface LeadTrimmer {
  /** 流すバイト列を渡し、置き換えたものを受け取る。188の倍数でなくてよい（端数は次に回す） */
  push(chunk: Buffer): Buffer;
  /** 置き換えたパケットの数 */
  readonly dropped: number;
}

/**
 * パケットの中のPESヘッダーから、stream_idとPTSを読む
 *
 * @param packet 188バイトのTSパケット
 * @returns stream_idとPTS（PTSがなければnull）。PESの先頭でないパケットはnull
 */
function pesPts(packet: Buffer): { streamId: number; pts: number | null } | null {
  const control = ((packet[3] ?? 0) >> 4) & 0x03;
  if ((control & 0x01) === 0) return null;
  const start = (control & 0x02) === 0 ? 4 : 5 + (packet[4] ?? 0);
  if (start + 14 > TS_PACKET) return null;
  if (packet[start] !== 0 || packet[start + 1] !== 0 || packet[start + 2] !== 1) return null;
  const streamId = packet[start + 3] ?? 0;
  if ((((packet[start + 7] ?? 0) >> 6) & 0x03) < 2) return { streamId, pts: null };
  const b = (k: number) => packet[start + 9 + k] ?? 0;
  const pts =
    ((b(0) >> 1) & 0x07) * 2 ** 30 +
    b(1) * 2 ** 22 +
    (b(2) >> 1) * 2 ** 15 +
    b(3) * 2 ** 7 +
    (b(4) >> 1);
  return { streamId, pts };
}

/**
 * 音声（0xC0〜0xDF）と、PTSを持つprivate_stream_1（0xBD。ARIB字幕など）か
 *
 * @param streamId PESのstream_id
 * @returns 除く対象ならtrue
 */
const isTrimmable = (streamId: number): boolean =>
  (streamId >= 0xc0 && streamId <= 0xdf) || streamId === 0xbd;

/**
 * videoPts（流し始める位置の最初の映像PESのPTS）より前の時刻の、音声・字幕などのPESを、パケットごとnullに置き換える。
 * PIDごとに、videoPts以降の時刻のPESが来たら、そのPIDはあとはそのまま流す。映像・PSI・データカルーセルは触らない
 *
 * @param videoPts 流し始める位置の最初の映像PESのPTS（90kHz）
 * @param options `limitBytes`：頭のこのバイト数を見たら、あとはそのまま流す
 * @returns 変換器
 */
export function createLeadTrimmer(
  videoPts: number,
  options: {
    limitBytes?: number;
  } = {},
): LeadTrimmer {
  const limit = options.limitBytes ?? DEFAULT_LIMIT_BYTES;
  const state = new Map<number, 'drop' | 'pass'>();
  let rest: Buffer = Buffer.alloc(0);
  let seen = 0;
  let synced = false;
  let done = false;
  let dropped = 0;

  const process = (packet: Buffer): Buffer => {
    const pid = (((packet[1] ?? 0) & 0x1f) << 8) | (packet[2] ?? 0);
    const current = state.get(pid);
    if (current === 'pass') return packet;
    const pusi = ((packet[1] ?? 0) & 0x40) !== 0;
    if (pusi) {
      const pes = pesPts(packet);
      if (pes === null || !isTrimmable(pes.streamId)) {
        if (pes !== null) state.set(pid, 'pass');
        return packet;
      }
      if (pes.pts !== null && ptsDiffSec(pes.pts, videoPts) < 0) {
        state.set(pid, 'drop');
        dropped += 1;
        return NULL_PACKET;
      }
      state.set(pid, 'pass');
      return packet;
    }
    if (current === 'drop') {
      dropped += 1;
      return NULL_PACKET;
    }
    return packet;
  };

  return {
    get dropped() {
      return dropped;
    },
    push(chunk) {
      if (done) return chunk;
      let buf = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
      const parts: Buffer[] = [];
      if (!synced) {
        const offset = findSyncOffset(buf);
        if (offset < 0) {
          // 同期が見つからないまま長くなったら、触らずに流す
          if (buf.length > TS_PACKET * 4) {
            done = true;
            rest = Buffer.alloc(0);
            return buf;
          }
          rest = buf;
          return Buffer.alloc(0);
        }
        synced = true;
        parts.push(buf.subarray(0, offset));
        buf = buf.subarray(offset);
      }
      const whole = buf.length - (buf.length % TS_PACKET);
      for (let offset = 0; offset < whole; offset += TS_PACKET) {
        const packet = buf.subarray(offset, offset + TS_PACKET);
        if (packet[0] !== SYNC) {
          // 同期が崩れたら、これ以降は触らない
          done = true;
          parts.push(buf.subarray(offset));
          rest = Buffer.alloc(0);
          return Buffer.concat(parts);
        }
        parts.push(process(packet));
      }
      seen += whole;
      rest = Buffer.from(buf.subarray(whole));
      if (seen >= limit) {
        done = true;
        parts.push(rest);
        rest = Buffer.alloc(0);
      }
      return Buffer.concat(parts);
    },
  };
}
