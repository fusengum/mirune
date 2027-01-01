import { jstToEpochMs } from '../adapters/playback/ts-time';
import { withCrc } from './ts-fixture';

/*
 * 放送画質の再生のテスト用：映像のPES（PTSつき）とTOTを持つ小さなTSを作る。
 * 記録の「何秒目」に何が入っているかを、バイト位置から決められるようにしてある。
 */

const PACKET = 188;

function header(pid: number, pusi: boolean, cc: number): Buffer {
  const b = Buffer.alloc(PACKET, 0xff);
  b[0] = 0x47;
  b[1] = (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f);
  b[2] = pid & 0xff;
  b[3] = 0x10 | (cc & 0x0f);
  return b;
}

/** 映像のPESの先頭パケット（PTSつき）。ptsは90kHz */
export const videoPesPacket = (pts: number, cc = 0, pid = 0x111): Buffer =>
  pesPacket(pts, 0xe0, cc, pid);

/** 音声（AAC）のPESの先頭パケット（PTSつき） */
export const audioPesPacket = (pts: number, cc = 0, pid = 0x112): Buffer =>
  pesPacket(pts, 0xc0, cc, pid);

/** PESの先頭パケット（PTSつき）。stream_idで映像（0xE0）・音声（0xC0）・字幕など（0xBD）を分ける */
export function pesPacket(pts: number, streamId: number, cc = 0, pid = 0x111): Buffer {
  const b = header(pid, true, cc);
  const hi = Math.floor(pts / 2 ** 30) & 0x07;
  const rest = pts % 2 ** 30;
  const pes = [
    0x00,
    0x00,
    0x01,
    streamId,
    0x00,
    0x00,
    0x80,
    0x80,
    0x05,
    0x21 | (hi << 1),
    (rest >> 22) & 0xff,
    (((rest >> 15) & 0x7f) << 1) | 1,
    (rest >> 7) & 0xff,
    ((rest & 0x7f) << 1) | 1,
  ];
  Buffer.from(pes).copy(b, 4);
  return b;
}

/** 映像の続きのパケット（PESの先頭ではない） */
export const videoPayloadPacket = (cc = 0, pid = 0x111): Buffer => header(pid, false, cc);

const toBcd = (value: number): number => ((Math.floor(value / 10) << 4) | (value % 10)) & 0xff;

/** TOT（table_id 0x73）のパケット。epochMsの時刻をJSTのMJD + BCDにして入れる */
export function totPacket(epochMs: number, cc = 0): Buffer {
  const b = header(0x14, true, cc);
  const jst = epochMs + 9 * 3_600_000;
  const days = Math.floor(jst / 86_400_000);
  const mjd = days + 40_587;
  const secondsOfDay = Math.floor((jst - days * 86_400_000) / 1000);
  // section_length = 5（JST_time）+ 2（descriptors_loop_length）+ 4（CRC）
  const section = [
    0x00, // pointer_field
    ...withCrc([
      0x73,
      0x70,
      0x05 + 2 + 4,
      (mjd >> 8) & 0xff,
      mjd & 0xff,
      toBcd(Math.floor(secondsOfDay / 3600)),
      toBcd(Math.floor((secondsOfDay % 3600) / 60)),
      toBcd(secondsOfDay % 60),
      0xf0,
      0x00,
      0,
      0,
      0,
      0,
    ]),
  ];
  Buffer.from(section).copy(b, 4);
  return b;
}

/** 検算用：totPacketで入れた時刻をjstToEpochMsで組み直せる */
export const epochOf = (mjd: number, h: number, m: number, s: number): number =>
  jstToEpochMs(mjd, h, m, s);

export interface SyntheticTsOptions {
  /** 秒数（記録の長さ） */
  seconds: number;
  /** 1秒あたりのパケット数（ビットレートを決める）。既定100 */
  packetsPerSecond?: number;
  /** 記録の先頭のPTS（90kHz）。既定1,000,000 */
  firstPts?: number;
  /** 記録の開始時刻（UNIXミリ秒）。TOTはこの時刻から5秒ごとに入る */
  startMs: number;
  /** 映像のPESを何パケットごとに入れるか（既定3） */
  pesEvery?: number;
}

/**
 * 時間とともにバイトが進むTS。位置iのパケットの時刻はi / packetsPerSecond秒。
 * 先頭のパケットからPESとTOTが現れるので、途中から切ってもPTSが読める。
 */
export function syntheticTs(options: SyntheticTsOptions): Buffer {
  const pps = options.packetsPerSecond ?? 100;
  const total = Math.floor(options.seconds * pps);
  const pesEvery = options.pesEvery ?? 3;
  const first = options.firstPts ?? 1_000_000;
  const out: Buffer[] = [];
  let cc = 0;
  for (let i = 0; i < total; i += 1) {
    const sec = i / pps;
    if (i % (pps * 5) === 0) out.push(totPacket(options.startMs + sec * 1000, cc++));
    else if (i % pesEvery === 0) out.push(videoPesPacket(first + Math.round(sec * 90_000), cc++));
    else out.push(videoPayloadPacket(cc++));
  }
  return Buffer.concat(out);
}

/** ヌルパケット（PID 0x1FFF） */
export const nullPacket = (): Buffer => header(0x1fff, false, 0);

/**
 * パケットをつなぎ、後ろにヌルパケットを6つ足す。TSReader（arib-mmt-tlv-ts）は188バイトおきの同期バイトが
 * 6つ続いて初めて読み始めるので、1〜数パケットの試験のTSでも読めるようにする（実際の読み取りはもっと長い範囲で行う）
 */
export const withNulls = (...parts: Buffer[]): Buffer =>
  Buffer.concat([...parts, ...Array.from({ length: 6 }, nullPacket)]);
