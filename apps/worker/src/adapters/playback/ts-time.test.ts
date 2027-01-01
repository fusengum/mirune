import { describe, expect, it } from 'vitest';
import {
  audioPesPacket,
  epochOf,
  pesPacket,
  syntheticTs,
  totPacket,
  videoPayloadPacket,
  videoPesPacket,
  withNulls,
} from '../../testing/ts-time-fixture';
import {
  PTS_MODULO,
  findSyncOffset,
  findTots,
  jstToEpochMs,
  ptsDiffSec,
  readFirstVideoPts,
  readStartLeadSec,
} from './ts-time';

describe('ptsDiffSec', () => {
  it('差を秒で返す', () => {
    expect(ptsDiffSec(180_000, 90_000)).toBe(1);
    expect(ptsDiffSec(90_000, 180_000)).toBe(-1);
  });

  it('33ビットの折り返しをまたいでも、近い方を取る', () => {
    expect(ptsDiffSec(90_000, PTS_MODULO - 90_000)).toBe(2);
    expect(ptsDiffSec(PTS_MODULO - 90_000, 90_000)).toBe(-2);
  });
});

describe('readFirstVideoPts', () => {
  it('最初の映像PESのPTSを読む（33ビット全体）', () => {
    for (const pts of [0, 1, 90_000, 2 ** 31 + 12345, PTS_MODULO - 1]) {
      expect(readFirstVideoPts(withNulls(videoPesPacket(pts)))).toBe(pts);
    }
  });

  it('PESの先頭でないパケットは飛ばし、途中から切ったバイトでも同期を合わせる', () => {
    const ts = withNulls(
      ...[
        videoPayloadPacket(0),
        videoPayloadPacket(1),
        videoPesPacket(555_000, 2),
        videoPesPacket(999_000, 3),
      ],
    );
    expect(readFirstVideoPts(ts)).toBe(555_000);
    // 先頭の100バイトが欠けた切り出し
    expect(readFirstVideoPts(ts.subarray(100))).toBe(555_000);
  });

  it('映像のPESがなければnull', () => {
    expect(
      readFirstVideoPts(withNulls(...[videoPayloadPacket(0), videoPayloadPacket(1)])),
    ).toBeNull();
    expect(readFirstVideoPts(Buffer.alloc(1000, 0))).toBeNull();
    expect(readFirstVideoPts(Buffer.alloc(0))).toBeNull();
  });
});

describe('readStartLeadSec', () => {
  it('音声のPESが映像より早ければ、その差（ffmpegの0秒が映像の何秒手前か）', () => {
    const ts = withNulls(
      ...[
        videoPayloadPacket(0),
        audioPesPacket(1_000_000 - 34_650),
        audioPesPacket(1_000_000 - 34_650 + 1_920, 1),
        videoPesPacket(1_000_000, 1),
      ],
    );
    expect(readStartLeadSec(ts)).toBeCloseTo(0.385, 6);
    // 先頭の100バイトが欠けた切り出しでも同じ
    expect(readStartLeadSec(ts.subarray(100))).toBeCloseTo(0.385, 6);
  });

  it('PIDごとの最初のPESのうち最も早いもの。映像が先なら0', () => {
    const ts = withNulls(
      ...[
        audioPesPacket(1_000_000 - 9_000, 0, 0x112),
        // 副音声は後から現れるが、PTSは主音声より早い
        audioPesPacket(1_000_000 - 18_000, 0, 0x113),
        videoPesPacket(1_000_000),
      ],
    );
    expect(readStartLeadSec(ts)).toBeCloseTo(0.2, 6);
    expect(
      readStartLeadSec(withNulls(...[videoPesPacket(1_000_000), audioPesPacket(1_009_000)])),
    ).toBe(0);
  });

  it('33ビットの折り返しをまたいでも、近い方で測る', () => {
    const ts = withNulls(...[audioPesPacket(PTS_MODULO - 9_000), videoPesPacket(18_000)]);
    expect(readStartLeadSec(ts)).toBeCloseTo(0.3, 6);
  });

  it('字幕など（0xBD）は、映像・音声より1秒以内に早いときだけ数える（ffmpegと同じ）', () => {
    const near = withNulls(
      ...[
        pesPacket(1_000_000 - 45_000, 0xbd, 0, 0x130),
        audioPesPacket(1_000_000 - 9_000),
        videoPesPacket(1_000_000),
      ],
    );
    expect(readStartLeadSec(near)).toBeCloseTo(0.5, 6);
    const far = withNulls(
      ...[
        pesPacket(1_000_000 - 9_000 - 90_000, 0xbd, 0, 0x130),
        audioPesPacket(1_000_000 - 9_000),
        videoPesPacket(1_000_000),
      ],
    );
    expect(readStartLeadSec(far)).toBeCloseTo(0.1, 6);
  });

  it('映像のPESがなければnull', () => {
    expect(readStartLeadSec(withNulls(...[audioPesPacket(9_000)]))).toBeNull();
    expect(readStartLeadSec(Buffer.alloc(0))).toBeNull();
  });
});

describe('findSyncOffset', () => {
  it('188バイトおきに0x47が続く最初の位置', () => {
    const ts = withNulls(...[videoPayloadPacket(0), videoPayloadPacket(1), videoPayloadPacket(2)]);
    expect(findSyncOffset(ts)).toBe(0);
    expect(findSyncOffset(ts.subarray(7))).toBe(181);
  });
});

describe('TOT', () => {
  it('JSTの時刻をUNIXミリ秒にする', () => {
    // 2026-11-07 21:30:15 JST = 12:30:15 UTC
    const epoch = Date.UTC(2026, 10, 7, 12, 30, 15);
    expect(findTots(withNulls(totPacket(epoch)))).toEqual([{ offset: 0, epochMs: epoch }]);
    // MJD 1858-11-17が0。1970-01-01が40587
    expect(jstToEpochMs(40_587, 9, 0, 0)).toBe(0);
    expect(epochOf(Math.floor((epoch + 9 * 3_600_000) / 86_400_000) + 40_587, 21, 30, 15)).toBe(
      epoch,
    );
  });

  it('TOTのないパケットは無視し、位置を返す', () => {
    const t0 = Date.UTC(2026, 10, 7, 0, 0, 0);
    const ts = withNulls(
      ...[videoPayloadPacket(0), totPacket(t0), videoPesPacket(1), totPacket(t0 + 5000)],
    );
    expect(findTots(ts)).toEqual([
      { offset: 188, epochMs: t0 },
      { offset: 188 * 3, epochMs: t0 + 5000 },
    ]);
  });

  it('日付をまたぐ時刻（JSTの0時前後）も正しい', () => {
    const t = Date.UTC(2026, 10, 6, 15, 0, 1); // JST 11/7 00:00:01
    expect(findTots(withNulls(totPacket(t)))[0]?.epochMs).toBe(t);
  });
});

describe('syntheticTs', () => {
  it('バイト位置と時刻が比例する（テスト用のTS）', () => {
    const start = Date.UTC(2026, 10, 7, 0, 0, 0);
    const ts = syntheticTs({ seconds: 20, startMs: start });
    expect(ts.length).toBe(20 * 100 * 188);
    const tots = findTots(ts);
    expect(tots.map((t) => (t.epochMs - start) / 1000)).toEqual([0, 5, 10, 15]);
    expect(ptsDiffSec(readFirstVideoPts(ts.subarray(10 * 100 * 188)) ?? 0, 1_000_000)).toBeCloseTo(
      10,
      1,
    );
  });
});
