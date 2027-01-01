import { describe, expect, it } from 'vitest';
import { type CmMarkRow, judgeCmMarks } from './cm-marks';

/* 「CMスキップ」の印と、調べている途中の案内の判定（cm-detection.md §4.18） */

const SEGMENTS = [{ startMs: 600_000, endMs: 690_000 }];

function row(overrides: Partial<CmMarkRow> = {}): CmMarkRow {
  return {
    mediaId: 1,
    programId: 10,
    kind: 'broadcast',
    mediaStatus: 'available',
    recordingId: 100,
    analysisId: 50,
    attempt: 0,
    status: 'done',
    skipReason: null,
    originPts: 900_000,
    segments: SEGMENTS,
    logoId: 7,
    logoVersion: 1,
    logoStatus: 'active',
    channelHasActiveLogo: true,
    ...overrides,
  };
}

describe('judgeCmMarks', () => {
  it('使用中のロゴで区間がある記録は、DRと変換済みの両方に印を出す', () => {
    const result = judgeCmMarks([
      row({ mediaId: 1 }),
      row({ mediaId: 2, kind: 'converted', mediaStatus: 'ready' }),
    ]);
    expect([...result.readyMedia].sort()).toEqual([1, 2]);
    expect(result.pending).toEqual([]);
  });

  it('DRが消えて変換済みのみでも、前に調べた区間があれば印を出す（再生にも区間が渡る）', () => {
    const result = judgeCmMarks([row({ mediaId: 2, kind: 'converted', mediaStatus: 'ready' })]);
    expect([...result.readyMedia]).toEqual([2]);
  });

  it('区間が空・原点がない・区間が読めない結果には出さない', () => {
    expect(judgeCmMarks([row({ segments: [] })]).readyMedia.size).toBe(0);
    expect(judgeCmMarks([row({ originPts: null })]).readyMedia.size).toBe(0);
    expect(judgeCmMarks([row({ segments: [{ startMs: -1 }] })]).readyMedia.size).toBe(0);
  });

  it('局がロゴを使うのをやめたら出さない', () => {
    const result = judgeCmMarks([row({ logoStatus: 'retired', channelHasActiveLogo: false })]);
    expect(result.readyMedia.size).toBe(0);
    expect(result.pending).toEqual([]);
  });

  it('使用中のロゴで使わないと決めた（一致率が低い）記録は、古いロゴの結果があっても出さない', () => {
    const result = judgeCmMarks([
      row({
        analysisId: 50,
        logoId: 7,
        logoVersion: 2,
        status: 'skipped',
        skipReason: 'logo_absent',
      }),
      row({ analysisId: 49, logoId: 6, logoVersion: 1, logoStatus: 'retired' }),
    ]);
    expect(result.readyMedia.size).toBe(0);
  });

  it('使用中のロゴでまだ調べていなければ、古いロゴの結果で出す', () => {
    const result = judgeCmMarks([
      row({ analysisId: 50, logoId: 7, logoVersion: 2, status: 'queued', segments: null }),
      row({ analysisId: 49, logoId: 6, logoVersion: 1, logoStatus: 'retired' }),
    ]);
    expect([...result.readyMedia]).toEqual([1]);
    expect(result.pending).toEqual([]);
  });

  it('録画中の記録には出さない', () => {
    expect(judgeCmMarks([row({ mediaStatus: 'recording' })]).readyMedia.size).toBe(0);
  });

  it('使用中のロゴで順番を待っている記録は、DRが残るときだけ待ちにする', () => {
    const waiting = row({ status: 'queued', segments: null, originPts: null, attempt: 2 });
    expect(judgeCmMarks([waiting]).pending).toEqual([
      { programId: 10, analysisId: 50, attempt: 2 },
    ]);
    expect(judgeCmMarks([{ ...waiting, mediaStatus: 'copied' }]).pending).toHaveLength(1);
    // 全録から外した局のDR：リングを直接読んで調べるので、待ちにする（cm-detection.md §4.24）
    expect(judgeCmMarks([{ ...waiting, mediaStatus: 'detached' }]).pending).toHaveLength(1);
    // 変換済みのみ：調べないので待ちにしない
    expect(judgeCmMarks([{ ...waiting, kind: 'converted', mediaStatus: 'ready' }]).pending).toEqual(
      [],
    );
  });

  it('失敗・対象外の結果は、印も待ちも出さない', () => {
    for (const status of ['failed', 'skipped']) {
      const result = judgeCmMarks([row({ status, skipReason: 'overwritten', segments: null })]);
      expect(result.readyMedia.size).toBe(0);
      expect(result.pending).toEqual([]);
    }
  });

  it('録画が分かれた番組は、記録ごとに決める', () => {
    const result = judgeCmMarks([
      row({ mediaId: 1, recordingId: 100 }),
      row({ mediaId: 3, recordingId: 101, analysisId: 51, status: 'queued', segments: null }),
    ]);
    expect([...result.readyMedia]).toEqual([1]);
    expect(result.pending).toEqual([{ programId: 10, analysisId: 51, attempt: 0 }]);
  });
});
