import { describe, expect, it } from 'vitest';
import {
  audioPesPacket,
  pesPacket,
  videoPayloadPacket,
  videoPesPacket,
} from '../../testing/ts-time-fixture';
import { createLeadTrimmer } from './lead-trim';
import { PTS_MODULO, TS_PACKET, readStartLeadSec } from './ts-time';

const pidOf = (packet: Buffer): number => (((packet[1] ?? 0) & 0x1f) << 8) | (packet[2] ?? 0);
const pids = (buf: Buffer): number[] => {
  const out: number[] = [];
  for (let at = 0; at + TS_PACKET <= buf.length; at += TS_PACKET) {
    out.push(pidOf(buf.subarray(at, at + TS_PACKET)));
  }
  return out;
};
/** 音声のPESの続きのパケット */
const audioPayload = (cc = 0): Buffer => videoPayloadPacket(cc, 0x112);

const VIDEO = 1_000_000;

describe('createLeadTrimmer', () => {
  it('最初の映像より前の時刻の音声のPESを、続きのパケットごとnullにし、長さは変えない', () => {
    const ts = Buffer.concat([
      audioPesPacket(VIDEO - 34_650, 0),
      audioPayload(1),
      videoPesPacket(VIDEO, 0),
      audioPesPacket(VIDEO - 1_920, 2),
      audioPayload(3),
      videoPayloadPacket(1),
      audioPesPacket(VIDEO + 50, 4),
      audioPayload(5),
      audioPesPacket(VIDEO - 9_000, 6),
    ]);
    const trimmer = createLeadTrimmer(VIDEO);
    const out = trimmer.push(ts);
    expect(out.length).toBe(ts.length);
    expect(pids(out)).toEqual([
      0x1fff, 0x1fff, 0x111, 0x1fff, 0x1fff, 0x111, 0x112, 0x112,
      // 一度そのまま流したPIDは、あとは触らない
      0x112,
    ]);
    expect(trimmer.dropped).toBe(4);
    // 置き換えたあとの頭は、ffmpegの0秒が最初の映像に揃う
    expect(readStartLeadSec(out)).toBe(0);
    expect(readStartLeadSec(ts)).toBeCloseTo(0.385, 6);
  });

  it('字幕など（0xBD）も同じに除き、映像とPSIは触らない', () => {
    const pat = videoPayloadPacket(0, 0x0000);
    const ts = Buffer.concat([
      pat,
      pesPacket(VIDEO - 4_500, 0xbd, 0, 0x130),
      videoPesPacket(VIDEO),
      pesPacket(VIDEO + 3_000, 0xbd, 1, 0x130),
    ]);
    expect(pids(createLeadTrimmer(VIDEO).push(ts))).toEqual([0x0000, 0x1fff, 0x111, 0x130]);
  });

  it('半端な大きさに分けて渡しても、まとめて渡したときと同じ', () => {
    const ts = Buffer.concat([
      audioPesPacket(VIDEO - 30_000, 0),
      audioPayload(1),
      videoPesPacket(VIDEO, 0),
      audioPesPacket(VIDEO + 1_920, 2),
      videoPayloadPacket(1),
    ]);
    const whole = createLeadTrimmer(VIDEO).push(ts);
    const trimmer = createLeadTrimmer(VIDEO);
    const parts: Buffer[] = [];
    for (let at = 0; at < ts.length; at += 77) parts.push(trimmer.push(ts.subarray(at, at + 77)));
    expect(Buffer.concat(parts).equals(whole)).toBe(true);
  });

  it('33ビットの折り返しをまたいでも、近い方で比べる', () => {
    const ts = Buffer.concat([
      audioPesPacket(PTS_MODULO - 9_000, 0),
      videoPesPacket(18_000),
      audioPesPacket(19_000, 1),
    ]);
    expect(pids(createLeadTrimmer(18_000).push(ts))).toEqual([0x1fff, 0x111, 0x112]);
  });

  it('決めた長さを見たら、あとはそのまま流す', () => {
    const trimmer = createLeadTrimmer(VIDEO, { limitBytes: TS_PACKET * 2 });
    trimmer.push(Buffer.concat([videoPesPacket(VIDEO), videoPayloadPacket(1)]));
    const late = audioPesPacket(VIDEO - 9_000, 0, 0x115);
    expect(trimmer.push(late).equals(late)).toBe(true);
  });

  it('頭が同期していない切り出しは、同期の前のバイトをそのまま残す', () => {
    const ts = Buffer.concat([
      Buffer.alloc(5, 0x00),
      audioPesPacket(VIDEO - 9_000),
      videoPesPacket(VIDEO),
    ]);
    const out = createLeadTrimmer(VIDEO).push(ts);
    expect(out.length).toBe(ts.length);
    expect(pids(out.subarray(5))).toEqual([0x1fff, 0x111]);
  });
});
