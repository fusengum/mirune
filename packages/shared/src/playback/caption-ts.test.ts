import { calculateCRC32 } from 'arib-mmt-tlv-ts/crc-32.js';
import { describe, expect, it } from 'vitest';
import {
  CaptionTimeline,
  CaptionTsParser,
  type CaptionUnit,
  isManagementPayload,
  refeedAfterSeek,
} from './caption-ts';

/* ---- 試験用のTS（ffmpegのmpegtsが書く形：PAT → PMT 0x1000 → 字幕PID 0x100） ---- */

/** pointer_fieldのあとのセクションの末尾4バイトに、正しいCRC_32を入れる（読み手はCRCの合わないセクションを捨てる） */
function psi(pointerAndSection: number[]): number[] {
  const body = Uint8Array.from(pointerAndSection.slice(1, -4));
  const crc = calculateCRC32(body, -1) >>> 0;
  return [
    ...pointerAndSection.slice(0, -4),
    crc >>> 24,
    (crc >> 16) & 0xff,
    (crc >> 8) & 0xff,
    crc & 0xff,
  ];
}

function packet(pid: number, pusi: boolean, payload: number[], cc = 0): Uint8Array {
  const p = new Uint8Array(188).fill(0xff);
  p[0] = 0x47;
  p[1] = (pusi ? 0x40 : 0) | (pid >> 8);
  p[2] = pid & 0xff;
  p[3] = 0x10 | (cc & 0x0f);
  p.set(payload.slice(0, 184), 4);
  return p;
}

const PAT = packet(
  0,
  true,
  psi([
    0x00, // pointer
    0x00,
    0xb0,
    0x0d,
    0x00,
    0x01,
    0xc1,
    0x00,
    0x00,
    0x00,
    0x01,
    0xf0,
    0x00,
    0,
    0,
    0,
    0,
  ]),
);
// PMT：PCR 0x100、ESはstream_type 0x06のPID 0x100（記述子0x52 tag 0x30、0xfd 0008）
const PMT = packet(
  0x1000,
  true,
  psi([
    0x00, 0x02, 0xb0, 0x1a, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe1, 0x00, 0xf0, 0x00, 0x06, 0xe1, 0x00,
    0xf0, 0x08, 0x52, 0x01, 0x30, 0xfd, 0x03, 0x00, 0x08, 0x3d, 0, 0, 0, 0,
  ]),
);

function ptsBytes(pts: number): number[] {
  return [
    0x21 | ((Math.floor(pts / 2 ** 30) & 0x07) << 1),
    Math.floor(pts / 2 ** 22) & 0xff,
    0x01 | ((Math.floor(pts / 2 ** 15) & 0x7f) << 1),
    Math.floor(pts / 2 ** 7) & 0xff,
    0x01 | ((pts & 0x7f) << 1),
  ];
}

/** 字幕のPES。bodyはdata_identifier 0x80からのペイロード */
function pes(ptsSec: number, body: number[]): number[] {
  const header = [0x80, 0x80, 0x05, ...ptsBytes(Math.round(ptsSec * 90_000))];
  const length = header.length + body.length;
  return [0x00, 0x00, 0x01, 0xbd, length >> 8, length & 0xff, ...header, ...body];
}

/** data_group_idを持つ最小のペイロード（0x80, 0xff, ヘッダー長0、data_group_id<<2） */
const management = [0x80, 0xff, 0xf0, 0x00 << 2, 0x00, 0x00, 0x00, 0x01, 0x02];
const statement = [0x80, 0xff, 0xf0, 0x01 << 2, 0x00, 0x00, 0x00, 0x03, 0x04];

/** ヌルパケット（PID 0x1FFF） */
const NULL = packet(0x1fff, false, []);

/** パケットをつなぐ。読み手（TSReader）は同期バイトが6つ続いて初めて読み始めるので、後ろにヌルパケットを足す */
function stream(...packets: Uint8Array[]): Uint8Array {
  const all = [...packets, NULL, NULL, NULL, NULL];
  const out = new Uint8Array(all.length * 188);
  all.forEach((p, i) => {
    out.set(p, i * 188);
  });
  return out;
}

describe('CaptionTsParser', () => {
  it('PAT → PMTで字幕のPIDを決め、PESをPTS（秒）付きで返す。管理データと字幕文を見分ける', () => {
    const parser = new CaptionTsParser();
    const got = parser.push(
      stream(
        PAT,
        PMT,
        packet(0x100, true, pes(1.5, management)),
        packet(0x100, true, pes(2.25, statement), 1),
      ),
    );
    expect(got).toHaveLength(2);
    expect(got[0]!.pts).toBeCloseTo(1.5, 5);
    expect(got[0]!.management).toBe(true);
    expect(Array.from(got[0]!.payload)).toEqual(management);
    expect(got[1]!.pts).toBeCloseTo(2.25, 5);
    expect(got[1]!.management).toBe(false);
    expect(Array.from(got[1]!.payload)).toEqual(statement);
    expect(parser.flush()).toEqual([]);
  });

  it('2パケットにまたがるPESと、途中で切れた受信（188の倍数でない）を組み立てる', () => {
    const parser = new CaptionTsParser();
    const body = Array.from({ length: 200 }, (_, i) => i & 0xff);
    const full = pes(10, [0x80, 0xff, 0xf0, 0x04, ...body]);
    const ts = stream(
      PAT,
      PMT,
      packet(0x100, true, full.slice(0, 184)),
      packet(0x100, false, full.slice(184), 1),
    );
    const got = [...parser.push(ts.subarray(0, 100)), ...parser.push(ts.subarray(100))];
    expect(got).toHaveLength(1);
    expect(got[0]!.payload.length).toBe(4 + body.length);
    expect(got[0]!.management).toBe(false);
  });

  it('字幕のPID以外と、PTSのないPESは無視する', () => {
    const parser = new CaptionTsParser();
    const got = parser.push(
      stream(
        PAT,
        PMT,
        packet(0x200, true, pes(1, statement)),
        packet(0x100, true, [0x00, 0x00, 0x01, 0xbd, 0x00, 0x0c, 0x80, 0x00, 0x00, ...statement]),
      ),
    );
    expect(got).toEqual([]);
    expect(parser.flush()).toEqual([]);
  });
});

describe('isManagementPayload', () => {
  it('グループA（0x00）とB（0x20）の管理データを管理とみなす', () => {
    expect(isManagementPayload(new Uint8Array([0x80, 0xff, 0xf0, 0x00]))).toBe(true);
    expect(isManagementPayload(new Uint8Array([0x80, 0xff, 0xf0, 0x20 << 2]))).toBe(true);
    expect(isManagementPayload(new Uint8Array([0x80, 0xff, 0xf0, 0x01 << 2]))).toBe(false);
    expect(isManagementPayload(new Uint8Array([0x80, 0xff, 0xf0, 0x21 << 2]))).toBe(false);
    // PES_data_packet_header_lengthが2なら、その分あとのdata_group_idを見る
    expect(isManagementPayload(new Uint8Array([0x80, 0xff, 0xf2, 0xaa, 0xbb, 0x01 << 2]))).toBe(
      false,
    );
  });
});

const unit = (pts: number, management: boolean): CaptionUnit => ({
  pts,
  payload: new Uint8Array([0x80]),
  management,
});

describe('CaptionTimeline / refeedAfterSeek', () => {
  it('時刻t以前の、最後の管理データと最後の字幕文を返す', () => {
    const timeline = new CaptionTimeline();
    for (const u of [
      unit(1, true),
      unit(1.5, true),
      unit(2, false),
      unit(2.5, true),
      unit(5, false),
    ]) {
      timeline.add(u);
    }
    expect(timeline.hasStatements).toBe(true);
    const at3 = timeline.latestBefore(3);
    expect(at3.management?.pts).toBe(2.5);
    expect(at3.statement?.pts).toBe(2);
    expect(timeline.latestBefore(0.5)).toEqual({ management: null, statement: null });
    expect(timeline.latestBefore(1.2).statement).toBeNull();
  });

  it('シークのあとは、管理データ → 字幕文の順に、いまの時刻のすぐ先へ入れ直す。字幕文がなければ何もしない', () => {
    const timeline = new CaptionTimeline();
    timeline.add(unit(1, true));
    expect(refeedAfterSeek(timeline, 1.2)).toEqual([]);
    timeline.add(unit(2, false));
    timeline.add(unit(2.5, true));
    const plan = refeedAfterSeek(timeline, 3);
    expect(plan.map((p) => [p.unit.pts, p.unit.management, p.at])).toEqual([
      [2.5, true, 3.05],
      [2, false, 3.06],
    ]);
  });

  it('順番が前後して届いても時刻順に持つ', () => {
    const timeline = new CaptionTimeline();
    timeline.add(unit(3, false));
    timeline.add(unit(1, false));
    timeline.add(unit(2, false));
    expect(timeline.size).toBe(3);
    expect(timeline.latestBefore(2.5).statement?.pts).toBe(2);
    expect(timeline.hasStatements).toBe(true);
    expect(new CaptionTimeline().hasStatements).toBe(false);
  });
});
