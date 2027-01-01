import { describe, expect, it } from 'vitest';
import {
  type PartVariantInput,
  type TimelinePartInput,
  type TimelineProgramInput,
  type WatchTimeline,
  buildWatchTimeline,
  effectiveVariant,
  initialWantedVariant,
  locate,
  moveBy,
  timelineCmSegments,
  toLineSec,
} from './watch-timeline';

// 21:00〜22:00（60分）の番組
const START = new Date('2026-11-05T12:00:00Z');
const PROGRAM: TimelineProgramInput = {
  startAt: START,
  endAt: new Date(START.getTime() + 3600_000),
  durationMs: 3600_000,
};

const at = (sec: number) => new Date(START.getTime() + sec * 1000);

const variant = (mediaId: number, durationSec: number | null, extra = {}): PartVariantInput => ({
  mediaId,
  durationMs: durationSec === null ? null : durationSec * 1000,
  ...extra,
});

/** 番組の先頭からfromSec後に始まる、durSec秒の録画（DRか変換済みのどちらか、または両方） */
function part(
  key: string,
  fromSec: number,
  durSec: number,
  kinds: { broadcast?: boolean; converted?: boolean } = { converted: true },
  id = 1,
): TimelinePartInput {
  return {
    key,
    recordedFrom: at(fromSec),
    recordedTo: at(fromSec + durSec),
    broadcast: kinds.broadcast === true ? variant(id * 10, durSec) : null,
    converted: kinds.converted === true ? variant(id * 10 + 1, durSec) : null,
    cm: null,
  };
}

function build(inputs: TimelinePartInput[]): WatchTimeline {
  const timeline = buildWatchTimeline(inputs, PROGRAM);
  if (timeline === null) throw new Error('線ができなかった');
  return timeline;
}

describe('buildWatchTimeline', () => {
  it('録画が1つ：partsが1つ、gapsは空、頭は0秒', () => {
    const t = build([part('a', 0, 3600)]);
    expect(t.parts).toHaveLength(1);
    expect(t.gaps).toEqual([]);
    expect(t.totalSec).toBe(3600);
    expect(t.offsetMs).toBe(0);
    expect(t.parts[0]).toMatchObject({ startSec: 0, durationSec: 3600, trimHeadSec: 0 });
    expect(t.recording).toBe(false);
  });

  it('番組の先頭より後に始まる録画1つ：線の頭は録画の頭で、offsetMsにずれが入る', () => {
    const t = build([part('a', 90, 1800)]);
    expect(t.parts[0]?.startSec).toBe(0);
    expect(t.totalSec).toBe(1800);
    expect(t.offsetMs).toBe(90_000);
  });

  it('番組の始まりより前に始まる録画（休止明け）：線の頭は番組の始まり。頭の分は番組の前として切る', () => {
    const t = build([part('a', -300, 3900)]);
    expect(t.offsetMs).toBe(0);
    expect(t.totalSec).toBe(3600);
    expect(t.parts[0]).toMatchObject({ startSec: 0, durationSec: 3600, trimHeadSec: 300 });
    // 線の0秒は、録画の300秒（番組の始まり）
    expect(locate(t, 0)).toEqual({ kind: 'part', partIndex: 0, partSec: 300 });
    expect(toLineSec(t, 0, 300)).toBe(0);
  });

  it('番組の始まりより2秒未満だけ前に始まる録画は、切らない', () => {
    const t = build([part('a', -1, 3601)]);
    expect(t.parts[0]).toMatchObject({ startSec: 0, trimHeadSec: 0 });
    expect(t.offsetMs).toBe(-1000);
  });

  it('録画ぜんぶが番組の前なら切らない（再生できなくなるため）', () => {
    const t = build([part('a', -1800, 600)]);
    expect(t.parts[0]).toMatchObject({ startSec: 0, durationSec: 600, trimHeadSec: 0 });
  });

  it('番組の前から始まる録画に、続きの録画がつながる：続きの位置は番組の始まりから数える', () => {
    // 録画1は番組の300秒前から1500秒の間（番組の1200秒まで）、録画2は番組の1500秒から
    const t = build([part('a', -300, 1500), part('b', 1500, 2100, undefined, 2)]);
    expect(t.parts[0]).toMatchObject({ startSec: 0, durationSec: 1200, trimHeadSec: 300 });
    expect(t.gaps).toEqual([{ startSec: 1200, endSec: 1500 }]);
    expect(t.parts[1]?.startSec).toBe(1500);
    expect(t.totalSec).toBe(3600);
  });

  it('頭を切った分のCMの区間は落とす', () => {
    const input: TimelinePartInput = {
      ...part('a', -300, 3900),
      cm: {
        broadcast: [],
        converted: [
          { startSec: 100, endSec: 200 },
          { startSec: 600, endSec: 700 },
        ],
      },
    };
    const t = build([input]);
    expect(timelineCmSegments(t, 'converted')).toEqual([{ startSec: 300, endSec: 400 }]);
  });

  it('延長した番組（予定より長い録画）：全長は録画の長さ', () => {
    const t = build([part('a', 0, 4000)]);
    expect(t.totalSec).toBe(4000);
  });

  it('全録が途中で作り直されて割れた番組：1本の線に並び、止まっていた間は録画がない区間', () => {
    // 0〜58秒（短い断片）と、71秒から30分まで（間は13秒）
    const t = build([part('a', 0, 58, { broadcast: true }), part('b', 71, 1729, undefined, 2)]);
    expect(t.parts.map((p) => p.key)).toEqual(['a', 'b']);
    expect(t.gaps).toEqual([{ startSec: 58, endSec: 71 }]);
    expect(t.totalSec).toBe(1800);
  });

  it('録画の頭が分からなければ番組の先頭として扱う', () => {
    const input: TimelinePartInput = { ...part('a', 0, 600), recordedFrom: null, recordedTo: null };
    const t = build([input]);
    expect(t.offsetMs).toBe(0);
    expect(t.totalSec).toBe(600);
  });

  it('途切れた予約録画の続き（録画2つ、間は録れていない）：1本の線につなぎ、間は空白になる', () => {
    // 前半は0〜20分、続きは22分〜60分（途切れた間は2分）
    const t = build([part('recording/1', 0, 1200), part('recording/2', 1320, 2280, undefined, 2)]);
    expect(t.parts).toHaveLength(2);
    expect(t.gaps).toEqual([{ startSec: 1200, endSec: 1320 }]);
    expect(t.totalSec).toBe(3600);
  });

  it('2つが隙間なく続く：空きなし、2つ目の頭は1つ目の終わり', () => {
    const t = build([part('a', 0, 840), part('b', 840, 2760, undefined, 2)]);
    expect(t.parts.map((p) => p.startSec)).toEqual([0, 840]);
    expect(t.gaps).toEqual([]);
    expect(t.totalSec).toBe(3600);
  });

  it('放送の時刻の順に並べ直す（入力の順に依らない）', () => {
    const t = build([part('b', 900, 600, undefined, 2), part('a', 0, 600)]);
    expect(t.parts.map((p) => p.key)).toEqual(['a', 'b']);
  });

  it('録画がない区間は詰めずに残す：全長は放送の時間のまま', () => {
    // 21:00〜21:14:12が録れ、21:16:05から録れる（空きは113秒）
    const t = build([part('a', 0, 852), part('b', 965, 2635, undefined, 2)]);
    expect(t.gaps).toEqual([{ startSec: 852, endSec: 965 }]);
    expect(t.parts[1]?.startSec).toBe(965);
    expect(t.totalSec).toBe(3600);
  });

  it('3つ：空きが2か所', () => {
    const t = build([
      part('a', 0, 600),
      part('b', 700, 600, undefined, 2),
      part('c', 1500, 600, undefined, 3),
    ]);
    expect(t.gaps).toEqual([
      { startSec: 600, endSec: 700 },
      { startSec: 1300, endSec: 1500 },
    ]);
    expect(t.totalSec).toBe(2100);
  });

  it('2秒未満の空きは境目：空きにせず、次の録画を前の終わりに詰める', () => {
    const t = build([part('a', 0, 600), part('b', 601.5, 600, undefined, 2)]);
    expect(t.gaps).toEqual([]);
    expect(t.parts[1]?.startSec).toBe(600);
    expect(t.totalSec).toBe(1200);
  });

  it('ちょうど2秒の空きは録画がない区間', () => {
    const t = build([part('a', 0, 600), part('b', 602, 600, undefined, 2)]);
    expect(t.gaps).toEqual([{ startSec: 600, endSec: 602 }]);
  });

  it('2秒未満の重なりは、前の終わりに詰めるだけで切らない', () => {
    const t = build([part('a', 0, 600), part('b', 599, 600, undefined, 2)]);
    expect(t.parts[1]).toMatchObject({ startSec: 600, durationSec: 600, trimHeadSec: 0 });
    expect(t.gaps).toEqual([]);
  });

  it('2秒以上の重なりは、次の録画の頭から切る', () => {
    const t = build([part('a', 0, 600), part('b', 590, 600, undefined, 2)]);
    expect(t.parts[1]).toMatchObject({ startSec: 600, durationSec: 590, trimHeadSec: 10 });
    expect(t.totalSec).toBe(1190);
    // 録画の秒 = 線の秒 − startSec + trimHeadSec
    expect(toLineSec(t, 1, 10)).toBe(600);
    expect(toLineSec(t, 1, 70)).toBe(660);
  });

  it('前の録画にすっぽり入る録画は線に入れない', () => {
    const t = build([part('a', 0, 600), part('inner', 100, 200, undefined, 2)]);
    expect(t.parts.map((p) => p.key)).toEqual(['a']);
    expect(t.gaps).toEqual([]);
  });

  it('すっぽり入る録画のあとに続く録画は、前の終わりを基準に並ぶ', () => {
    const t = build([
      part('a', 0, 600),
      part('inner', 100, 200, undefined, 2),
      part('c', 700, 300, undefined, 3),
    ]);
    expect(t.parts.map((p) => p.key)).toEqual(['a', 'c']);
    expect(t.gaps).toEqual([{ startSec: 600, endSec: 700 }]);
  });

  it('実体のない録画は線に入れず、その時間は録画がない区間になる', () => {
    const empty: TimelinePartInput = { ...part('gone', 600, 600, undefined, 2), converted: null };
    const t = build([part('a', 0, 600), empty, part('c', 1200, 600, undefined, 3)]);
    expect(t.parts.map((p) => p.key)).toEqual(['a', 'c']);
    expect(t.gaps).toEqual([{ startSec: 600, endSec: 1200 }]);
  });

  it('再生できる録画がなければnull', () => {
    expect(buildWatchTimeline([], PROGRAM)).toBeNull();
    const none: TimelinePartInput = { ...part('x', 0, 60), converted: null };
    expect(buildWatchTimeline([none], PROGRAM)).toBeNull();
  });

  it('長さは変換済み、DR、録画の頭と終わりの差、番組の長さの順', () => {
    const both: TimelinePartInput = {
      ...part('a', 0, 600, { broadcast: true, converted: true }),
      broadcast: variant(10, 610),
      converted: variant(11, 600),
    };
    expect(build([both]).totalSec).toBe(600);
    const drOnly: TimelinePartInput = { ...both, converted: null };
    expect(build([drOnly]).totalSec).toBe(610);
    const unknown: TimelinePartInput = {
      ...both,
      converted: variant(11, null),
      broadcast: null,
      recordedTo: at(500),
    };
    expect(build([unknown]).totalSec).toBe(500);
    const nothing: TimelinePartInput = { ...unknown, recordedTo: null };
    expect(build([nothing]).totalSec).toBe(3600);
  });

  it('変換済みとDRの混在：録画ごとにある実体が違ってよい', () => {
    const t = build([
      part('a', 0, 600, { broadcast: true }),
      part('b', 600, 600, { converted: true }, 2),
      part('c', 1200, 600, { broadcast: true, converted: true }, 3),
    ]);
    expect(t.parts.map((p) => [p.broadcast !== null, p.converted !== null])).toEqual([
      [true, false],
      [false, true],
      [true, true],
    ]);
    expect(initialWantedVariant(t)).toBe('broadcast');
    expect(initialWantedVariant(build([part('b', 0, 60)]))).toBe('converted');
  });

  it('録画中の最後の録画は番組の終わりまで。recordingが立つ', () => {
    const live: TimelinePartInput = {
      key: 'live',
      recordedFrom: at(1200),
      recordedTo: null,
      broadcast: variant(90, 120, { recording: true }),
      converted: null,
      cm: null,
    };
    const t = build([part('a', 0, 900), live]);
    expect(t.gaps).toEqual([{ startSec: 900, endSec: 1200 }]);
    expect(t.parts[1]?.durationSec).toBe(2400);
    expect(t.totalSec).toBe(3600);
    expect(t.recording).toBe(true);
    expect(t.parts[1]?.broadcast?.recording).toBe(true);
  });

  it('録画中の録画が途中から始まっても、番組の終わりまで', () => {
    const live: TimelinePartInput = {
      key: 'live',
      recordedFrom: at(600),
      recordedTo: null,
      broadcast: variant(90, 5, { recording: true }),
      converted: null,
      cm: null,
    };
    expect(build([live]).totalSec).toBe(3000);
  });

  it('最後が録画中でなければrecordingは偽（途中の録画が録画中でも）', () => {
    const t = build([part('a', 0, 600), part('b', 600, 600, { converted: true }, 2)]);
    expect(t.recording).toBe(false);
  });

  it('期限と録画中の印を実体に引き継ぐ', () => {
    const expiresAt = new Date('2026-12-01T00:00:00Z');
    const p: TimelinePartInput = {
      ...part('a', 0, 60, { converted: true }),
      broadcast: variant(10, 60, { expiresAt, stored: 'copy' }),
    };
    expect(build([p]).parts[0]?.broadcast).toEqual({
      mediaId: 10,
      recording: false,
      expiresAt,
      stored: 'copy',
    });
    expect(build([p]).parts[0]?.converted).toEqual({
      mediaId: 11,
      recording: false,
      expiresAt: null,
      stored: null,
    });
  });
});

describe('locate', () => {
  // 線：a 0〜600、空き 600〜690、b 690〜1300、c 1300〜1900（bとcは接している）
  const t = build([
    part('a', 0, 600),
    part('b', 690, 610, undefined, 2),
    part('c', 1300, 600, undefined, 3),
  ]);
  it('録画の中：録画の秒を返す', () => {
    expect(locate(t, 0)).toEqual({ kind: 'part', partIndex: 0, partSec: 0 });
    expect(locate(t, 599.5)).toEqual({ kind: 'part', partIndex: 0, partSec: 599.5 });
    expect(locate(t, 750)).toEqual({ kind: 'part', partIndex: 1, partSec: 60 });
  });

  it('録画がない区間：次の録画の頭を添える', () => {
    expect(locate(t, 600)).toEqual({
      kind: 'gap',
      gapIndex: 0,
      next: { partIndex: 1, partSec: 0 },
    });
    expect(locate(t, 650)).toMatchObject({ kind: 'gap', gapIndex: 0 });
  });

  it('接している境目は次の録画に属する', () => {
    expect(locate(t, 1300)).toEqual({ kind: 'part', partIndex: 2, partSec: 0 });
  });

  it('頭より前は頭、全長以上は最後の録画の終わりに丸める', () => {
    expect(locate(t, -5)).toEqual({ kind: 'part', partIndex: 0, partSec: 0 });
    expect(locate(t, Number.NaN)).toEqual({ kind: 'part', partIndex: 0, partSec: 0 });
    expect(locate(t, 1900)).toEqual({ kind: 'part', partIndex: 2, partSec: 600 });
    expect(locate(t, 99_999)).toEqual({ kind: 'part', partIndex: 2, partSec: 600 });
  });

  it('頭を切った録画：録画の秒にtrimHeadSecが入る', () => {
    const trimmed = build([part('a', 0, 600), part('b', 590, 600, undefined, 2)]);
    expect(locate(trimmed, 600)).toEqual({ kind: 'part', partIndex: 1, partSec: 10 });
    expect(locate(trimmed, 650)).toEqual({ kind: 'part', partIndex: 1, partSec: 60 });
    expect(locate(trimmed, 1190)).toEqual({ kind: 'part', partIndex: 1, partSec: 600 });
  });

  it('録画が1つの線は、線の秒がそのまま録画の秒', () => {
    const one = build([part('a', 0, 3600)]);
    expect(locate(one, 1234)).toEqual({ kind: 'part', partIndex: 0, partSec: 1234 });
  });

  it('頭を切った録画の頭の空きは、次の録画の頭（録画の秒はtrimHeadSec）', () => {
    // 空きは入らない（重なりのみ）ので、空きのある2つ目で確かめる
    const g = build([part('a', 0, 100), part('b', 200, 100, undefined, 2)]);
    expect(locate(g, 150)).toEqual({
      kind: 'gap',
      gapIndex: 0,
      next: { partIndex: 1, partSec: 0 },
    });
  });
});

describe('moveBy（録れている時間だけを数える）', () => {
  // a 0〜600、空き 600〜700、b 700〜1300
  const t = build([part('a', 0, 600), part('b', 700, 600, undefined, 2)]);

  it('同じ録画の中ならそのまま', () => {
    expect(moveBy(t, 100, 30)).toBe(130);
    expect(moveBy(t, 100, -30)).toBe(70);
  });

  it('次の録画の頭から5秒の位置で30秒戻ると、前の録画の終わりの25秒手前', () => {
    expect(moveBy(t, 705, -30)).toBe(575);
  });

  it('前の録画の終わりの10秒手前で30秒進むと、次の録画の頭から20秒', () => {
    expect(moveBy(t, 590, 30)).toBe(720);
  });

  it('録画がない区間から動く：次の録画の頭を起点にする', () => {
    expect(moveBy(t, 650, 10)).toBe(710);
    expect(moveBy(t, 650, -10)).toBe(590);
  });

  it('録画がない区間に止まらない：境目ちょうどは次の録画の頭', () => {
    expect(moveBy(t, 570, 30)).toBe(700);
    expect(moveBy(t, 730, -30)).toBe(700);
  });

  it('頭と全長に丸める', () => {
    expect(moveBy(t, 10, -30)).toBe(0);
    expect(moveBy(t, 1290, 30)).toBe(1300);
    expect(moveBy(t, 1300, 30)).toBe(1300);
  });

  it('2秒未満の境目（空きなし）は、ふつうに続く', () => {
    const seamless = build([part('a', 0, 600), part('b', 601, 600, undefined, 2)]);
    expect(moveBy(seamless, 595, 10)).toBe(605);
    expect(moveBy(seamless, 605, -10)).toBe(595);
  });

  it('頭を切った録画をまたいでも、録れている時間だけを数える', () => {
    const trimmed = build([part('a', 0, 600), part('b', 590, 600, undefined, 2)]);
    // 線の秒では連続（trimで重なりを落としてある）
    expect(moveBy(trimmed, 595, 10)).toBe(605);
    expect(moveBy(trimmed, 605, -10)).toBe(595);
  });

  it('録画が1つなら足し引きだけ', () => {
    const one = build([part('a', 0, 3600)]);
    expect(moveBy(one, 100, 30)).toBe(130);
    expect(moveBy(one, 3590, 30)).toBe(3600);
  });

  it('3つ以上の録画と2か所の空きをまたぐ', () => {
    const three = build([
      part('a', 0, 100),
      part('b', 200, 100, undefined, 2),
      part('c', 400, 100, undefined, 3),
    ]);
    // cの頭から10秒の位置で50秒戻る → b の終わりの40秒手前
    expect(moveBy(three, 410, -50)).toBe(260);
    // aの終わり10秒前から150秒進む → aの10 + bの100 + cの40 → cの40秒
    expect(moveBy(three, 90, 150)).toBe(440);
  });
});

describe('effectiveVariant と timelineCmSegments', () => {
  it('希望の実体があればそれ、なければもう一方', () => {
    const t = build([
      part('a', 0, 600, { broadcast: true }),
      part('b', 600, 600, { converted: true }, 2),
      part('c', 1200, 600, { broadcast: true, converted: true }, 3),
    ]);
    const kinds = (wanted: 'broadcast' | 'converted') =>
      t.parts.map((p) => effectiveVariant(p, wanted));
    expect(kinds('broadcast')).toEqual(['broadcast', 'converted', 'broadcast']);
    expect(kinds('converted')).toEqual(['broadcast', 'converted', 'converted']);
  });

  it('CMの区間を線の秒に直して並べる（録画ごとの実際の映像の区間を使う）', () => {
    const a: TimelinePartInput = {
      ...part('a', 0, 600, { broadcast: true, converted: true }),
      cm: {
        broadcast: [{ startSec: 100, endSec: 160 }],
        converted: [{ startSec: 101, endSec: 161 }],
      },
    };
    const b: TimelinePartInput = {
      ...part('b', 700, 600, { converted: true }, 2),
      cm: { broadcast: [], converted: [{ startSec: 10, endSec: 70 }] },
    };
    const t = build([a, b]);
    expect(timelineCmSegments(t, 'broadcast')).toEqual([
      { startSec: 100, endSec: 160 },
      { startSec: 710, endSec: 770 },
    ]);
    expect(timelineCmSegments(t, 'converted')).toEqual([
      { startSec: 101, endSec: 161 },
      { startSec: 710, endSec: 770 },
    ]);
  });

  it('頭を切った録画：trimHeadSecを引き、切った分に掛かる区間は頭で切る', () => {
    const b: TimelinePartInput = {
      ...part('b', 590, 600, undefined, 2),
      cm: {
        broadcast: [],
        converted: [
          { startSec: 0, endSec: 8 }, // 切った頭に収まる
          { startSec: 5, endSec: 40 }, // 頭をまたぐ
          { startSec: 100, endSec: 160 },
        ],
      },
    };
    const t = build([part('a', 0, 600), b]);
    // b: startSec 600、trimHeadSec 10
    expect(timelineCmSegments(t, 'converted')).toEqual([
      { startSec: 600, endSec: 630 },
      { startSec: 690, endSec: 750 },
    ]);
  });

  it('録画の終わりを越える区間は、その録画の終わりで切る。解析のない録画は出さない', () => {
    const a: TimelinePartInput = {
      ...part('a', 0, 600),
      cm: { broadcast: [], converted: [{ startSec: 580, endSec: 9999 }] },
    };
    const t = build([a, part('b', 600, 600, undefined, 2)]);
    expect(timelineCmSegments(t, 'converted')).toEqual([{ startSec: 580, endSec: 600 }]);
  });

  it('録画が1つなら録画の秒のまま', () => {
    const a: TimelinePartInput = {
      ...part('a', 0, 600),
      cm: { broadcast: [], converted: [{ startSec: 100, endSec: 160 }] },
    };
    expect(timelineCmSegments(build([a]), 'converted')).toEqual([{ startSec: 100, endSec: 160 }]);
  });
});
