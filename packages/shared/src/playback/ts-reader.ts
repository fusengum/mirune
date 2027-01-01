/**
 * 放送TSの読み取りの入り口。
 *
 * 読み取りは、arib-mmt-tlv-ts（otya128、MIT。web-bmlと同じもの）のTSReaderに任せる：同期の検出と取り直し、
 * パケットのヘッダー、PSI/SIのセクションの組み立てとCRCの確かめ、PAT・PMT・SDT・TOTなどの解釈。
 * ここには、ライブラリにない小さな部品（PESのヘッダーのPTS）と、Miruneの使い方に合わせた入り口だけを置く。
 *
 * @module
 */
import type { TSPacket } from 'arib-mmt-tlv-ts/ts/packet.js';
import { TSReader } from 'arib-mmt-tlv-ts/ts/reader.js';

export { TSReader };
export type { TSPacket };

/** PTSの折り返しの値。PTSは33ビットで、約26.5時間で折り返す */
export const PTS_MODULO = 2 ** 33;
/** PTSの周波数（Hz） */
export const PTS_HZ = 90_000;

/**
 * a − bの秒数。折り返しを考えて、近い方（−約13時間〜+約13時間）に取る。
 *
 * @param a PTS（90kHz）
 * @param b 引くPTS（90kHz）
 * @returns 差（秒）
 */
export function ptsDiffSec(a: number, b: number): number {
  let diff = (a - b) % PTS_MODULO;
  if (diff < 0) diff += PTS_MODULO;
  if (diff >= PTS_MODULO / 2) diff -= PTS_MODULO;
  return diff / PTS_HZ;
}

/**
 * パケットのペイロード（適応フィールドのあと）。
 *
 * @param packet TSパケット
 * @returns ペイロード。なければ空
 */
export function payloadOf(packet: TSPacket): Uint8Array {
  if ((packet.adaptationFieldControl & 0x01) === 0) return new Uint8Array(0);
  return packet.data.subarray(Math.min(packet.payloadOffset, packet.data.length));
}

/** PESのヘッダーから読んだ値 */
export interface PesHeader {
  /** stream_id（映像0xE0〜0xEF、音声0xC0〜0xDF、字幕などの私的PES 0xBD） */
  streamId: number;
  /** PTS（90kHz）。なければnull */
  pts: number | null;
  /** DTS（90kHz）。なければPTSと同じ（PTSもなければnull） */
  dts: number | null;
  /** ペイロードの開始位置（PESの頭から） */
  payloadStart: number;
}

/**
 * PESの頭（00 00 01から。PUSIのパケットのペイロードか、組み立てたPES）のstream_idとPTS。PESの頭でなければnull。
 * ISO/IEC 13818-1 2.4.3.6（ライブラリはPESの組み立てまでで、ヘッダーは読まない）
 *
 * @param pes PESの先頭からのバイト列
 * @returns ヘッダーの値。PESの頭でなければnull
 */
export function readPesHeader(pes: Uint8Array): PesHeader | null {
  if (pes.length < 9 || pes[0] !== 0 || pes[1] !== 0 || pes[2] !== 1) return null;
  const streamId = pes[3] ?? 0;
  const payloadStart = 9 + (pes[8] ?? 0);
  const flags = ((pes[7] ?? 0) >> 6) & 0x03;
  if (flags < 2 || pes.length < 14) return { streamId, pts: null, dts: null, payloadStart };
  const pts = readTimestamp(pes, 9);
  const dts = flags === 3 && pes.length >= 19 ? readTimestamp(pes, 14) : pts;
  return { streamId, pts, dts, payloadStart };
}

/**
 * PESのヘッダーの33ビットの時刻（5バイト）を読む。
 *
 * @param pes PESのバイト列
 * @param at 時刻の先頭の位置
 * @returns 時刻（90kHz）
 */
function readTimestamp(pes: Uint8Array, at: number): number {
  const b = (k: number) => pes[at + k] ?? 0;
  return (
    ((b(0) >> 1) & 0x07) * 2 ** 30 +
    b(1) * 2 ** 22 +
    (b(2) >> 1) * 2 ** 15 +
    b(3) * 2 ** 7 +
    (b(4) >> 1)
  );
}

/**
 * 映像のPESか（stream_id 0xE0〜0xEF）。
 *
 * @param streamId PESのstream_id
 * @returns 映像ならtrue
 */
export const isVideoStreamId = (streamId: number): boolean => streamId >= 0xe0 && streamId <= 0xef;

/**
 * 伸びていくTSから、最初の映像のPESのPTS（90kHz）を見つける。チャンクはどこで区切ってもよい（同期はTSReaderが取る）。
 * 見つかるまではnull
 */
export class FirstVideoPts {
  private found: number | null = null;
  private readonly reader = new TSReader();

  constructor() {
    this.reader.addEventListener('packet', ({ packet }) => {
      if (this.found !== null || !packet.payloadUnitStartIndicator) return;
      if (packet.transportScramblingControl !== 0) return;
      const header = readPesHeader(payloadOf(packet));
      const pts = header?.pts ?? null;
      if (header === null || pts === null || !isVideoStreamId(header.streamId)) return;
      this.found = pts;
    });
  }

  /**
   * 見つけたPTS（90kHz）。
   *
   * @returns PTS。見つかるまではnull
   */
  get pts(): number | null {
    return this.found;
  }

  /**
   * TSの続きを渡す。見つけたあとは読まない。
   *
   * @param chunk TSのバイト列
   * @returns 見つけたPTS（90kHz）。見つかっていなければnull
   */
  push(chunk: Uint8Array): number | null {
    if (this.found === null) this.reader.push(chunk);
    return this.found;
  }
}

/**
 * バッファの中の最初の映像のPESのPTS（90kHz）。途中から切ったTSでも読める。
 *
 * @param buf TSのバイト列
 * @returns PTS（90kHz）。見つからなければnull
 */
export function readFirstVideoPts(buf: Uint8Array): number | null {
  return new FirstVideoPts().push(buf);
}
