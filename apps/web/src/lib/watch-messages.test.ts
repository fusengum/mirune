import { describe, expect, it } from 'vitest';
import {
  CHAPTER_NEXT_LABEL,
  CHAPTER_NEXT_NONE,
  CHAPTER_PREV_LABEL,
  CM_AUTO_SKIP_LABEL,
  CM_AUTO_SKIP_SAVE_FAILED,
  CM_SKIPPED_NOTICE,
  CM_SKIP_ARIA_LABEL,
  CM_SKIP_BACK_ARIA_LABEL,
  CM_SKIP_BACK_LABEL,
  CM_SKIP_LABEL,
  ENDED_NOTICE,
  FINISHED_BADGE,
  MARK_UNWATCHED_LABEL,
  MARK_WATCHED_LABEL,
  REPLAY_LABEL,
  RESTART_LABEL,
  GAP_SELECTED_NOTICE,
  NEXT_PART_LOADING,
  PARTIAL_SOURCE_HINT,
  SWITCHED_TO_BROADCAST_NOTICE,
  SWITCHED_TO_CONVERTED_NOTICE,
  describeGaps,
  gapSkippedNotice,
  gapClock,
  gapDurationLabel,
  gapRangeLabel,
  gapTooltip,
  progressBarLabel,
  resumeLabel,
  WATCHED_SAVE_FAILED,
  watchPercent,
} from './watch-messages';

const FORBIDDEN = /HLS|TS|HEVC|mirakc|セッション|ストリーム|トランスコード|ring|watch_state|API/;

describe('watch-messages', () => {
  it('続きから再生のボタンに位置を添える', () => {
    expect(resumeLabel(754)).toBe('続きから再生（12:34）');
    expect(resumeLabel(3723)).toBe('続きから再生（1:02:03）');
  });

  it('割合は1 %〜99 %の整数', () => {
    expect(watchPercent(0.004)).toBe(1);
    expect(watchPercent(0.456)).toBe(46);
    expect(watchPercent(1)).toBe(99);
  });

  it('案内はですます調で、内部用語を含まない', () => {
    const texts = [
      resumeLabel(10),
      RESTART_LABEL,
      ENDED_NOTICE,
      REPLAY_LABEL,
      FINISHED_BADGE,
      MARK_WATCHED_LABEL,
      MARK_UNWATCHED_LABEL,
      WATCHED_SAVE_FAILED,
      progressBarLabel({ ratio: 0.35, finished: false }),
    ];
    for (const text of texts) expect(text).not.toMatch(FORBIDDEN);
    expect(ENDED_NOTICE).toMatch(/ました。$/);
  });

  it('CMの区間の言葉は決めたとおり（番宣・広告・チャプターとは書かない）', () => {
    expect(CM_SKIP_LABEL).toBe('スキップ');
    expect(CM_AUTO_SKIP_LABEL).toBe('CMを自動でスキップする');
    expect(CM_SKIPPED_NOTICE).toBe('CMをスキップしました');
    expect(CM_SKIP_BACK_LABEL).toBe('戻る');
    for (const text of [CM_SKIP_ARIA_LABEL, CM_SKIP_BACK_ARIA_LABEL, CM_AUTO_SKIP_SAVE_FAILED]) {
      expect(text).not.toMatch(FORBIDDEN);
      expect(text).not.toMatch(/番宣|広告|チャプター|検出/);
    }
  });

  it('チャプター送りの言葉は決めたとおり（「チャプター」はこのボタンのみ。内部用語なし）', () => {
    expect(CHAPTER_PREV_LABEL).toBe('前のチャプター');
    expect(CHAPTER_NEXT_LABEL).toBe('次のチャプター');
    expect(CHAPTER_NEXT_NONE).toBe('次のチャプターはありません');
    for (const text of [CHAPTER_PREV_LABEL, CHAPTER_NEXT_LABEL, CHAPTER_NEXT_NONE]) {
      expect(text).not.toMatch(FORBIDDEN);
      expect(text).not.toMatch(/CM|番宣|広告|検出| /);
    }
  });

  describe('録画がない区間', () => {
    // 21:00の番組
    const start = new Date('2026-11-05T12:00:00Z');
    const gap = (startSec: number, endSec: number) => ({ startSec, endSec });

    it('1か所：時刻と長さを添える', () => {
      // 21:14:12〜21:16:05（113秒）
      expect(describeGaps([gap(852, 965)], start, 0)).toBe(
        '放送の途中で録画が中断したため、21:14〜21:16（約2分）は録画がありません。',
      );
    });

    it('1分に満たない区間は「ごろ」と秒で書く', () => {
      expect(describeGaps([gap(852, 882)], start, 0)).toBe(
        '放送の途中で録画が中断したため、21:14ごろ（約30秒）は録画がありません。',
      );
    });

    it('2か所以上は数と時刻の一覧', () => {
      expect(describeGaps([gap(852, 965), gap(2400, 2460)], start, 0)).toBe(
        '録画がない区間が2か所あります（21:14〜21:16、21:40〜21:41）。',
      );
    });

    it('線の頭のずれ（offsetMs）を放送の時刻に足す', () => {
      // 線の頭が番組の先頭の60秒後
      expect(describeGaps([gap(840, 960)], start, 60_000)).toBe(
        '放送の途中で録画が中断したため、21:15〜21:17（約2分）は録画がありません。',
      );
    });

    it('空きがなければnull', () => {
      expect(describeGaps([], start, 0)).toBeNull();
    });

    it('吹き出しとバーの読み上げ', () => {
      const g = gap(852, 965);
      expect(gapTooltip(g, gapClock(g, start, 0))).toBe('録画がない区間（21:14〜21:16）');
      const short = gap(852, 882);
      expect(gapTooltip(short, gapClock(short, start, 0))).toBe('録画がない区間（21:14ごろ）');
      expect(gapRangeLabel(g, gapClock(g, start, 0))).toBe('21:14〜21:16');
      expect(gapDurationLabel(gap(0, 59.6))).toBe('約1分');
      expect(gapDurationLabel(gap(0, 30))).toBe('約30秒');
      expect(gapDurationLabel(gap(0, 90))).toBe('約2分');
    });

    it('内部用語を含まず、ですます調', () => {
      const text = describeGaps([gap(852, 965)], start, 0) ?? '';
      expect(text).not.toMatch(FORBIDDEN);
      expect(text).toMatch(/(ます|ません)。$/);
    });
  });

  describe('録画の境目の案内', () => {
    it('内部用語を含まず、ですます調', () => {
      const texts = [
        GAP_SELECTED_NOTICE,
        NEXT_PART_LOADING,
        SWITCHED_TO_BROADCAST_NOTICE,
        SWITCHED_TO_CONVERTED_NOTICE,
        gapSkippedNotice({ startSec: 0, endSec: 120 }),
      ];
      for (const text of texts) {
        expect(text).not.toMatch(FORBIDDEN);
        expect(text).toMatch(/(ます|ました|です)。$/);
      }
      expect(PARTIAL_SOURCE_HINT).toBe('一部のみ');
    });

    it('とばした区間の長さを添える', () => {
      expect(gapSkippedNotice({ startSec: 0, endSec: 120 })).toBe(
        '録画がない区間（約2分）をスキップしました。',
      );
      expect(gapSkippedNotice({ startSec: 0, endSec: 30 })).toBe(
        '録画がない区間（約30秒）をスキップしました。',
      );
    });
  });
});

describe('場面から開く（?t=）', () => {
  it('主のボタンは「12:05から再生」', async () => {
    const { sceneLabel } = await import('./watch-messages');
    expect(sceneLabel(725)).toBe('12:05から再生');
  });

  it('線の全長より手前の整数の秒のみ読む', async () => {
    const { parseSceneSec } = await import('./watch-messages');
    expect(parseSceneSec('725', 1800)).toBe(725);
    expect(parseSceneSec(['0', '9'], 1800)).toBe(0);
    for (const raw of [undefined, '', '-1', '1.5', 'abc', '1800', '9999999']) {
      expect(parseSceneSec(raw, 1800)).toBeNull();
    }
  });
});
