import { describe, expect, it } from 'vitest';
import {
  ALL_PLACES,
  parseSearchScope,
  restrictScope,
  sceneLineSec,
  sceneStartSec,
  scopeIncludes,
  scopeParams,
  scopeSources,
} from './caption-search';
import { searchHref, parseSearchFilter } from './search';
import { findMatchRanges, markParts } from './search-query';
import {
  SCENE_SOURCE_MARKS,
  SEARCH_SCOPE_NOTE,
  moreScenesText,
  sceneBadgeText,
  sceneCardNote,
  sceneCardTexts,
  searchNotice,
  searchFoundText,
  searchScopeNote,
  sourceBadgeText,
} from './search-messages';
import { type TimelinePartInput, buildWatchTimeline } from './watch-timeline';

const T0 = new Date('2026-11-05T21:00:00+09:00');
const program = { startAt: T0, endAt: new Date(T0.getTime() + 3_600_000), durationMs: 3_600_000 };

/** 録画1つ分の入力（変換済みのみ。DRがあれば`dr`） */
function part(
  recordingId: number,
  fromSec: number,
  lengthSec: number,
  mediaId: number,
  dr?: number,
): TimelinePartInput {
  return {
    key: `recording/${recordingId}`,
    recordedFrom: new Date(T0.getTime() + fromSec * 1000),
    recordedTo: new Date(T0.getTime() + (fromSec + lengthSec) * 1000),
    broadcast: dr === undefined ? null : { mediaId: dr, durationMs: lengthSec * 1000 },
    converted: { mediaId, durationMs: lengthSec * 1000 },
    cm: null,
  };
}

describe('検索する場所（in=）の読み書き', () => {
  it('URLにinがないときと、すべて選択したときはすべて', () => {
    expect(parseSearchScope(undefined)).toEqual(ALL_PLACES);
    expect(parseSearchScope(['info', 'captions', 'audio', 'telop'])).toEqual(ALL_PLACES);
    expect(parseSearchScope([])).toEqual(ALL_PLACES);
  });

  it('選択した場所だけ。読めない値・何もないときはすべて', () => {
    expect(parseSearchScope('info')).toEqual(['info']);
    expect(parseSearchScope('captions')).toEqual(['captions']);
    expect(parseSearchScope(['audio', 'info'])).toEqual(['info', 'audio']);
    expect(parseSearchScope('all')).toEqual(ALL_PLACES);
    expect(parseSearchScope(undefined)).toEqual(ALL_PLACES);
  });

  it('URLに書く値：すべてのときは書かない', () => {
    expect(scopeParams(ALL_PLACES)).toBeNull();
    expect(scopeParams(['info'])).toEqual(['info']);
    expect(scopeParams(['captions', 'audio'])).toEqual(['captions', 'audio']);
    expect(scopeIncludes(ALL_PLACES, 'audio')).toBe(true);
    expect(scopeIncludes(['info'], 'captions')).toBe(false);
  });

  it('読む行の出どころ：字幕は字幕、音声は音声。番組情報は行を読まない', () => {
    expect(scopeSources(ALL_PLACES)).toEqual(['caption', 'audio', 'telop']);
    expect(scopeSources(['info'])).toEqual([]);
    expect(scopeSources(['audio'])).toEqual(['audio']);
  });

  it('この環境で選べない場所を外す。空になれば選べる場所すべて', () => {
    const none = { captions: false, audio: false, telop: false };
    expect(restrictScope(ALL_PLACES, none)).toEqual(['info']);
    expect(restrictScope(ALL_PLACES, { captions: true, audio: false, telop: false })).toEqual([
      'info',
      'captions',
    ]);
    expect(restrictScope(['audio'], { captions: true, audio: false, telop: false })).toEqual([
      'info',
      'captions',
    ]);
    expect(restrictScope(['captions'], { captions: true, audio: true, telop: false })).toEqual([
      'captions',
    ]);
    // テロップが使えない環境では、in=telopだけの指定は選べる場所すべてに戻る
    expect(restrictScope(['telop'], { captions: true, audio: true, telop: false })).toEqual([
      'info',
      'captions',
      'audio',
    ]);
    expect(restrictScope(ALL_PLACES, { captions: true, audio: true, telop: true })).toEqual(
      ALL_PLACES,
    );
  });

  it('検索のURLに書いて、読み戻せる。ページ送りでも落ちない', () => {
    const filter = parseSearchFilter({ q: 'ラーメン', in: 'captions', channel: '3' });
    expect(filter.scope).toEqual(['captions']);
    const href = searchHref(filter, { page: 2 });
    expect(href).toContain('in=captions');
    expect(href).toContain('page=2');
    const again = parseSearchFilter(Object.fromEntries(new URL(href, 'http://x').searchParams));
    expect(again.scope).toEqual(['captions']);
    // 2つ以上は、並べて書いて読み戻せる
    const two = searchHref(parseSearchFilter({ q: 'a', in: ['captions', 'audio'] }));
    expect(two).toContain('in=captions&in=audio');
    const params = new URL(two, 'http://x').searchParams;
    expect(parseSearchFilter({ q: 'a', in: params.getAll('in') }).scope).toEqual([
      'captions',
      'audio',
    ]);
    // すべてのときは何も付けない
    expect(searchHref(parseSearchFilter({ q: 'ラーメン' }))).toBe(
      '/search?q=%E3%83%A9%E3%83%BC%E3%83%A1%E3%83%B3',
    );
    // フォームが送る複数（in=info&in=captions）は、その場所
    expect(parseSearchFilter({ q: 'a', in: ['info', 'captions'] }).scope).toEqual([
      'info',
      'captions',
    ]);
  });
});

describe('場面の位置（線の秒）', () => {
  const origin = (map: Record<number, number | null>) => (mediaId: number) => map[mediaId] ?? null;

  it('録画が1つ：字幕の時刻と、再生する実体の原点の差で決まる', () => {
    const timeline = buildWatchTimeline([part(1, 0, 1800, 10)], program);
    if (timeline === null) throw new Error('線ができない');
    const line = { recordingId: 1, startMs: 728_000, originPts: 1_036_000 };
    // 原点が同じ：字幕の時刻そのまま
    expect(sceneLineSec(timeline, line, origin({ 10: 1_036_000 }))).toBe(728);
    // 変換済みの原点が0.4秒前（36,000 ÷ 90,000）：0.4秒あと
    expect(sceneLineSec(timeline, line, origin({ 10: 1_000_000 }))).toBeCloseTo(728.4, 6);
    // 原点が分からなければ差は0
    expect(sceneLineSec(timeline, line, origin({}))).toBe(728);
  });

  it('DRが残っていれば、DRの原点で直す', () => {
    const timeline = buildWatchTimeline([part(1, 0, 1800, 10, 11)], program);
    if (timeline === null) throw new Error('線ができない');
    const line = { recordingId: 1, startMs: 100_000, originPts: 1_036_000 };
    expect(sceneLineSec(timeline, line, origin({ 10: 1_000_000, 11: 1_036_000 }))).toBe(100);
  });

  it('PTSの33ビットの折り返しをまたいでも、近い方で差を取る', () => {
    const timeline = buildWatchTimeline([part(1, 0, 1800, 10)], program);
    if (timeline === null) throw new Error('線ができない');
    const wrap = 2 ** 33;
    // 字幕の原点が折り返しの直後、実体の原点が折り返しの直前（0.2秒の差）
    const line = { recordingId: 1, startMs: 50_000, originPts: 9_000 };
    expect(sceneLineSec(timeline, line, origin({ 10: wrap - 9_000 }))).toBeCloseTo(50.2, 6);
  });

  it('分かれた録画：後ろの録画の場面は、録画の頭の分だけ線の上でずれる', () => {
    // 1本目は0〜600秒、2本目は録画の頭が番組の700秒（空き100秒）から600秒
    const timeline = buildWatchTimeline([part(1, 0, 600, 10), part(2, 700, 600, 20)], program);
    if (timeline === null) throw new Error('線ができない');
    const origins = origin({ 10: 1_000_000, 20: 2_000_000 });
    expect(
      sceneLineSec(timeline, { recordingId: 1, startMs: 30_000, originPts: 1_000_000 }, origins),
    ).toBe(30);
    // 線の上では、2本目は1本目の終わり（600秒）から続く（録画がない区間は線に数えない）
    const second = sceneLineSec(
      timeline,
      { recordingId: 2, startMs: 30_000, originPts: 2_000_000 },
      origins,
    );
    const secondStart = timeline.parts[1]?.startSec ?? -1;
    expect(second).toBe(secondStart + 30);
  });

  it('前の録画と重なって切られた頭の場面は表示しない。切られた後ろの場面は、線の上に詰めて出る', () => {
    // 1本目は0〜600秒、2本目は録画の頭が500秒で、100秒が重なる（2本目の頭の100秒が切られる）
    const timeline = buildWatchTimeline([part(1, 0, 600, 10), part(2, 500, 600, 20)], program);
    if (timeline === null) throw new Error('線ができない');
    const second = timeline.parts[1];
    expect(second?.trimHeadSec).toBe(100);
    const origins = origin({ 10: 1_000_000, 20: 2_000_000 });
    const at = (ms: number) =>
      sceneLineSec(timeline, { recordingId: 2, startMs: ms, originPts: 2_000_000 }, origins);
    expect(at(50_000)).toBeNull();
    // 録画の秒100（切った頭の分）は、線の上では2本目の頭
    expect(at(100_000)).toBe(second?.startSec);
    expect(at(150_000)).toBe((second?.startSec ?? 0) + 50);
  });

  it('頭より少し手前（原点の差）は頭に寄せる。録画の終わりより後の行と、線にない録画の行は表示しない', () => {
    const timeline = buildWatchTimeline([part(1, 0, 600, 10)], program);
    if (timeline === null) throw new Error('線ができない');
    // 実体の原点が字幕の原点より0.5秒あと：録画の秒が−0.5
    expect(
      sceneLineSec(
        timeline,
        { recordingId: 1, startMs: 0, originPts: 1_000_000 },
        origin({ 10: 1_045_000 }),
      ),
    ).toBe(0);
    expect(
      sceneLineSec(
        timeline,
        { recordingId: 1, startMs: 601_000, originPts: 1_000_000 },
        origin({ 10: 1_000_000 }),
      ),
    ).toBeNull();
    expect(
      sceneLineSec(timeline, { recordingId: 9, startMs: 1, originPts: 1 }, origin({})),
    ).toBeNull();
  });

  it('再生を開始する秒は、字幕の3秒手前（0より小さければ0。整数）', () => {
    expect(sceneStartSec(728.4)).toBe(725);
    expect(sceneStartSec(2)).toBe(0);
    expect(sceneStartSec(3)).toBe(0);
    expect(sceneStartSec(3.9)).toBe(0);
    expect(sceneStartSec(4.2)).toBe(1);
  });
});

describe('強調', () => {
  it('当たった範囲を強調する部分に分ける（全角・半角を越えて）', () => {
    const text = 'この店のラーメン、スープはＮＨＫ';
    const ranges = findMatchRanges(text, ['ラーメン', 'nhk']);
    expect(markParts(text, ranges)).toEqual([
      { text: 'この店の', mark: false },
      { text: 'ラーメン', mark: true },
      { text: '、スープは', mark: false },
      { text: 'ＮＨＫ', mark: true },
    ]);
  });

  it('範囲がなければ文全体、文の頭と終わりに当たっても空の部分を作らない', () => {
    expect(markParts('こんにちは', [])).toEqual([{ text: 'こんにちは', mark: false }]);
    expect(markParts('ラーメン', [{ start: 0, end: 4 }])).toEqual([
      { text: 'ラーメン', mark: true },
    ]);
  });
});

describe('画面の言葉', () => {
  it('件数の行：場面があれば「3件・6場面が見つかりました」（字幕だけでも同じ形）、なければ今のまま', () => {
    expect(searchFoundText(3, 6)).toBe('3件・6場面が見つかりました');
    expect(searchFoundText(3, 0)).toBe('3本の番組が見つかりました');
    expect(searchFoundText(3)).toBe('3本の番組が見つかりました');
  });

  it('印と、残りの場面を開く文', () => {
    expect(sceneBadgeText(5)).toBe('字幕 5場面');
    expect(sourceBadgeText('audio', 2)).toBe('音声 2場面');
    expect(SCENE_SOURCE_MARKS.caption).toBeNull();
    expect(SCENE_SOURCE_MARKS.audio).toBe('音声から');
    expect(sourceBadgeText('telop', 1)).toBe('テロップ 1場面');
    expect(SCENE_SOURCE_MARKS.telop).toBe('テロップから');
    expect(moreScenesText(2)).toBe('ほか2場面を表示');
  });

  it('カードの入力欄の見出しは、番組にあるものに合わせる', () => {
    expect(sceneCardTexts({ captions: true, audio: true, telop: false }).label).toBe(
      'この番組の字幕と音声を検索',
    );
    expect(sceneCardTexts({ captions: false, audio: true, telop: false }).label).toBe(
      'この番組の音声を検索',
    );
    expect(sceneCardTexts({ captions: true, audio: false, telop: false })).toEqual({
      label: 'この番組の字幕を検索',
      notFound: 'この番組の字幕には見つかりませんでした。',
    });
  });

  it('カードの入力欄の見出し：3つのときは「・」でつなぐ', () => {
    expect(sceneCardTexts({ captions: true, audio: true, telop: true }).label).toBe(
      'この番組の字幕・音声・テロップを検索',
    );
    expect(sceneCardTexts({ captions: false, audio: false, telop: true }).label).toBe(
      'この番組のテロップを検索',
    );
  });

  it('誤りの1文：結果にある印の名前のみを言う（3通り）', () => {
    expect(searchNotice({ audio: false, telop: false })).toBeNull();
    expect(searchNotice({ audio: true, telop: false })).toContain('「音声から」の場面は');
    expect(searchNotice({ audio: false, telop: true })).toBe(
      '「テロップから」の場面は、番組の画面の文字を読み取ったものです。誤りが含まれることがあります。',
    );
    expect(searchNotice({ audio: true, telop: true })).toContain('「音声から」「テロップから」');
    expect(sceneCardNote({ audio: false, telop: false })).toBeNull();
    expect(sceneCardNote({ audio: false, telop: true })).toBe(
      '「テロップから」の行は、誤りが含まれることがあります。',
    );
    expect(sceneCardNote({ audio: true, telop: true })).toBe(
      '「音声から」「テロップから」の行は、誤りが含まれることがあります。',
    );
  });

  it('案内の文は、探せる場所に合わせる', () => {
    expect(searchScopeNote({ captions: true, audio: true, telop: true })).toContain(
      '字幕・音声・テロップから検索します',
    );
    expect(searchScopeNote({ captions: true, audio: true, telop: false })).toContain(
      '字幕・音声から検索します',
    );
    expect(searchScopeNote({ captions: false, audio: true, telop: false })).toContain(
      '番組の音声から検索します',
    );
    expect(searchScopeNote({ captions: false, audio: false, telop: false })).toBe(
      SEARCH_SCOPE_NOTE,
    );
  });
});
