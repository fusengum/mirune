import { describe, expect, it } from 'vitest';
import type { TsInspection } from '../adapters/tsinspect';
import { closingPacket, planSegments, splitProgress } from './convert-split';

const inspection = (
  changes: {
    pid?: number;
    closePids?: number[];
    width: number;
    height: number;
    dar?: '4:3' | '16:9';
    byteOffset: number;
  }[],
) =>
  ({
    videoPid: 0x111,
    streamTypes: new Map([[0x111, 0x02]]),
    initialResolution: { pid: 0x111, width: 1440, height: 1080, dar: '16:9' },
    resolutionChanges: changes.map((c) => ({ pid: 0x111, dar: '16:9', closePids: [], ...c })),
  }) as unknown as TsInspection;

describe('planSegments', () => {
  it('変化の位置で、元のバイト範囲と各区間の解像度に分ける', () => {
    const segments = planSegments(
      inspection([
        { pid: 0x211, width: 720, height: 480, dar: '4:3', byteOffset: 1880 },
        { width: 1920, height: 1080, byteOffset: 5640 },
      ]),
      9400,
    );
    expect(segments).toEqual([
      { pid: 0x111, width: 1440, height: 1080, dar: '16:9', start: 0, end: 1880, closePids: [] },
      { pid: 0x211, width: 720, height: 480, dar: '4:3', start: 1880, end: 5640, closePids: [] },
      { pid: 0x111, width: 1920, height: 1080, dar: '16:9', start: 5640, end: 9400, closePids: [] },
    ]);
  });

  it('変化がない・映像がMPEG-2でなければnull', () => {
    expect(planSegments(inspection([]), 1000)).toBeNull();
    const hevc = inspection([{ width: 720, height: 480, byteOffset: 188 }]);
    hevc.streamTypes.set(0x111, 0x24);
    expect(planSegments(hevc, 1000)).toBeNull();
  });
});

describe('splitProgress', () => {
  it('部分の割合を元のバイト数の重みで全体に直し、残り時間はあとの部分の分を足す', () => {
    // 全体1000バイトのうち、前に200バイト済み、いまの部分は300バイトで半分
    const p = splitProgress(
      { percent: 50, etaSec: 30 },
      { doneBytes: 200, partBytes: 300, totalBytes: 1000 },
    );
    expect(p.percent).toBeCloseTo(35);
    // この部分の残り150バイトに30秒、あとの500バイトは同じ速さで100秒 → 130秒
    expect(p.etaSec).toBe(130);
  });

  it('残り時間が分からなければnullのまま。99 %を超えない', () => {
    const p = splitProgress(
      { percent: 99, etaSec: null },
      { doneBytes: 0, partBytes: 100, totalBytes: 100 },
    );
    expect(p.etaSec).toBeNull();
    expect(p.percent).toBeLessThanOrEqual(99);
  });
});

describe('closingPacket（前の区間のPIDを閉じる）', () => {
  it('PUSI・discontinuity_indicator・padding_streamのPES（長さ176）を持つ188バイト', () => {
    const packet = closingPacket(0x140);
    expect(packet).toHaveLength(188);
    expect([...packet.subarray(0, 12)]).toEqual([
      0x47, 0x41, 0x40, 0x30, 0x01, 0x80, 0x00, 0x00, 0x01, 0xbe, 0x00, 0xb0,
    ]);
    expect(packet.subarray(12).every((b) => b === 0xff)).toBe(true);
    expect(packet.subarray(12)).toHaveLength(176);
  });
});

describe('planSegments：閉じるPID', () => {
  it('区間の終わりで閉じるPIDは、その区切りのclosePids。最後の区間は空', () => {
    const segments = planSegments(
      inspection([
        { pid: 0x240, closePids: [0x140, 0x141], width: 720, height: 480, byteOffset: 1880 },
      ]),
      9400,
    );
    expect(segments?.map((s) => s.closePids)).toEqual([[0x140, 0x141], []]);
  });
});
