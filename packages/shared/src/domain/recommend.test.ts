import { describe, expect, it } from 'vitest';
import {
  RECOMMEND_PARAMS,
  type RecCandidate,
  type RecUnit,
  type RecView,
  buildModel,
  countIgnoredDays,
  decay,
  diversify,
  finishedBeforeMark,
  frequentShows,
  isViewed,
  jstDay,
  pickExplore,
  recommend,
  pickReason,
  scoreCandidate,
  selectCandidates,
  timeBandKey,
  unitResponse,
} from './recommend';
import { type WordIndex, type WordKind, wordLabel } from './recommend-keywords';

const NOW = new Date('2026-11-20T03:00:00Z');
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

let seq = 0;
function unit(over: Partial<RecUnit> & { lv1?: number; lv2?: number } = {}): RecUnit {
  seq += 1;
  const { lv1 = 3, lv2 = 1, ...rest } = over;
  return {
    key: `series:${seq}`,
    groupKey: `g:${seq}`,
    offeredAt: ago(1),
    channelId: 1,
    startAt: ago(1),
    genres: [{ lv1, lv2 }],
    responses: [],
    ...rest,
  };
}
const watched = (days = 1, value = 1) => [{ at: ago(days), value }];

function cand(over: Partial<RecCandidate> & { lv1?: number; lv2?: number } = {}): RecCandidate {
  seq += 1;
  const { lv1 = 3, lv2 = 1, ...rest } = over;
  return {
    programId: seq,
    unitKey: `series:${seq}`,
    groupKey: `g:${seq}`,
    words: new Map(),
    normName: `n${seq}`,
    name: `番組${seq}`,
    channelName: '局A',
    channelId: 1,
    startAt: ago(1),
    durationMs: 30 * 60_000,
    hasSeries: true,
    genres: [{ lv1, lv2 }],
    watched: false,
    kept: false,
    reserved: false,
    ...rest,
  };
}

/** ドラマ（3）を多く見て、バラエティ（5）は見ていないMirune */
function dramaHome(): RecUnit[] {
  return [
    ...Array.from({ length: 6 }, () => unit({ lv1: 3, responses: watched() })),
    ...Array.from({ length: 4 }, () => unit({ lv1: 3 })),
    ...Array.from({ length: 10 }, () => unit({ lv1: 5 })),
  ];
}

describe('古さ', () => {
  it('半減期で半分になる', () => {
    expect(decay(30 * DAY, 30)).toBeCloseTo(0.5);
    expect(decay(60 * DAY, 30)).toBeCloseTo(0.25);
    expect(decay(-1, 30)).toBe(1);
  });
  it('古い記録は手応えが小さい', () => {
    expect(unitResponse(unit({ responses: watched(30) }), NOW)).toBeCloseTo(0.5 / 3);
  });
  it('1つのシリーズの手応えは3回ぶんで頭打ち', () => {
    const many = unit({ responses: Array.from({ length: 10 }, () => ({ at: NOW, value: 1 })) });
    expect(unitResponse(many, NOW)).toBe(1);
  });
});

describe('時間帯', () => {
  it('午前5時前は前の日に数え、土日と平日を分ける', () => {
    // 2026-11-20は金曜。日本時間の土曜午前1時は金曜の深夜
    expect(timeBandKey(new Date('2026-11-20T16:00:00Z'))).toBe('wd:late');
    expect(timeBandKey(new Date('2026-11-21T11:00:00Z'))).toBe('we:prime');
    expect(jstDay(new Date('2026-11-20T16:00:00Z'))).toBe('2026-11-21');
  });
});

describe('記録が0のとき', () => {
  it('どの材料も0で、新番組などのこのMiruneの記録によらない材料のみで並ぶ', () => {
    const result = recommend({
      units: [],
      now: NOW,
      candidates: [
        cand({ name: '普通の番組' }),
        cand({ name: '[新]新しい番組' }),
        cand({ name: '長い映画', lv1: 6, durationMs: 120 * 60_000 }),
      ],
    });
    expect(result.personal).toBe(false);
    expect(result.items.map((i) => i.reason)).toEqual(['新番組', '映画', '新しく録画された番組']);
    expect(result.items.every((i) => i.contributions.every((c) => c.kind !== 'genre'))).toBe(true);
  });
  it('見たシリーズが5未満のときは、注記を出す（personalはfalse）。点の付け方は変えない', () => {
    const units = [...Array.from({ length: 3 }, () => unit({ responses: watched() })), unit()];
    expect(recommend({ units, candidates: [cand()], now: NOW }).personal).toBe(false);
  });
});

describe('点の付け方（見た割合の比）', () => {
  const model = buildModel(dramaHome(), NOW);
  it('よく視聴するジャンルは正、見ないジャンルは負になる', () => {
    const drama = scoreCandidate(model, cand({ lv1: 3 }), true);
    const variety = scoreCandidate(model, cand({ lv1: 5 }), true);
    expect(drama.contributions.find((c) => c.kind === 'genre')?.value).toBeGreaterThan(0);
    expect(variety.contributions.find((c) => c.kind === 'genre')?.value).toBeLessThan(0);
    expect(drama.score).toBeGreaterThan(variety.score);
  });
  it('記録の少ない値は全体の割合に寄る（1シリーズだけ見た中分類は、大きくは動かない）', () => {
    const units = [
      ...Array.from({ length: 30 }, () => unit({ lv1: 5 })),
      unit({ lv1: 3, lv2: 9, responses: watched() }),
    ];
    const m = buildModel(units, NOW);
    const rare = scoreCandidate(m, cand({ lv1: 3, lv2: 9 }), true).contributions.find(
      (c) => c.kind === 'genre',
    );
    // mが小さければlog(1/p0)に近づく。寄せるので、それよりずっと小さい
    const raw = Math.log(1 / m.p0);
    expect(rare?.value).toBeGreaterThan(0);
    expect(rare?.value).toBeLessThan(raw / 2);
  });
  it('理由は点にいちばん効いた材料から作る（ジャンル）', () => {
    const item = scoreCandidate(model, cand({ lv1: 3, lv2: 1 }), true);
    expect(item.reasonKind).toBe('genre');
    expect(item.reason).toMatch(/^よく視聴する.+と同じジャンル$/);
    expect(item.reason).not.toContain('。');
  });
  it('局・時間帯は、ほかに理由がないときのみ理由になる', () => {
    const units = [
      ...Array.from({ length: 6 }, () => unit({ lv1: 3, channelId: 7, responses: watched() })),
      ...Array.from({ length: 10 }, () => unit({ lv1: 3, channelId: 8 })),
    ];
    const m = buildModel(units, NOW);
    const item = scoreCandidate(m, cand({ lv1: 3, channelId: 7, hasSeries: true }), true);
    expect(['genre', 'channel', 'timeband', 'other']).toContain(item.reasonKind);
    const noGenre = scoreCandidate(m, cand({ channelId: 7, genres: [] }), true);
    const channel = noGenre.contributions.find((x) => x.kind === 'channel')?.value ?? 0;
    // 局の項が理由にする最小の値に届けば局、届かなければ「新しく録画された番組」
    expect(noGenre.reasonKind).toBe(channel >= 0.05 ? 'channel' : 'other');
  });
  it('予約で録った番組・残した番組には点が足される', () => {
    const plain = scoreCandidate(model, cand(), true);
    const kept = scoreCandidate(model, { ...cand(), kept: true }, true);
    expect(kept.score - plain.score).toBeCloseTo(0.5, 1);
  });
});

describe('キーワード（スキ・視聴した番組の言葉との一致）', () => {
  // 言葉の文書頻度：1000のまとめのうち、足切りを通るのは2〜10のまとめに出る言葉
  const INDEX: WordIndex = {
    groups: 1000,
    df: new Map([
      ['人:山田太郎', 2],
      ['人:鈴木花子', 5],
      ['冒険旅行', 4],
      ['古代遺跡', 4],
      ['湖畔', 3],
      ['ありふれた', 80],
    ]),
    channels: new Map([[1, { groups: 100, df: new Map() }]]),
    showSize: new Map(),
  };
  const view = (over: Partial<RecView> = {}): RecView => {
    seq += 1;
    return {
      programId: seq,
      groupKey: `g:v${seq}`,
      seriesId: null,
      channelId: 1,
      lv1: 3,
      name: '元の番組',
      at: ago(1),
      liked: false,
      watched: true,
      routine: false,
      words: new Map(),
      ...over,
    };
  };
  const words = (...entries: [string, WordKind][]): ReadonlyMap<string, WordKind> =>
    new Map(entries);
  const model = (...views: RecView[]) =>
    buildModel([], NOW, RECOMMEND_PARAMS, { views, index: INDEX });
  const kw = (m: ReturnType<typeof model>, c: RecCandidate) =>
    scoreCandidate(m, c, false).contributions.find((x) => x.kind === 'keyword');

  it('視聴した番組と同じ出演者は、重み0.7の点と「視聴した『〇〇』と同じ出演者：△△」の理由になる', () => {
    const m = model(view({ words: words(['人:山田太郎', 'person']) }));
    const item = scoreCandidate(m, cand({ words: words(['人:山田太郎', 'person']) }), false);
    const hit = item.contributions.find((x) => x.kind === 'keyword');
    expect(hit?.value).toBeCloseTo((Math.log(1000 / 2) * 1.0 * 0.7) / 10, 9);
    expect(hit?.label).toBe('山田太郎');
    expect(item.reason).toBe('視聴した『元の番組』と同じ出演者：山田太郎');
    expect(item.reasonKind).toBe('keyword');
    expect(item.reason).not.toContain('。');
  });
  it('スキした番組は重み1.0で、理由は「スキした…」（理由の種類は「スキ」）', () => {
    const m = model(view({ liked: true, watched: false, words: words(['冒険旅行', 'title']) }));
    const item = scoreCandidate(m, cand({ words: words(['冒険旅行', 'title']) }), false);
    expect(kw(m, cand({ words: words(['冒険旅行', 'title']) }))?.value).toBeCloseTo(
      Math.log(1000 / 4) / 10,
      9,
    );
    expect(item.reason).toBe('スキした『元の番組』と同じ言葉：冒険旅行');
    expect(item.reasonKind).toBe('liked');
  });
  it('点は、一致した言葉の重みの上位3つの合計÷10', () => {
    const m = model(
      view({
        words: words(
          ['人:山田太郎', 'person'],
          ['人:鈴木花子', 'person'],
          ['冒険旅行', 'title'],
          ['古代遺跡', 'title'],
        ),
      }),
    );
    const c = cand({
      words: words(
        ['人:山田太郎', 'person'],
        ['人:鈴木花子', 'person'],
        ['冒険旅行', 'title'],
        ['古代遺跡', 'title'],
      ),
    });
    const expected = [2, 5, 4, 4]
      .map((df) => Math.log(1000 / df) * 0.7)
      .sort((a, b) => b - a)
      .slice(0, 3)
      .reduce((a, b) => a + b, 0);
    expect(kw(m, c)?.value).toBeCloseTo(expected / 10, 9);
  });
  it('足切りを通らない言葉（ありふれた言葉）は使わない', () => {
    const m = model(view({ words: words(['ありふれた', 'title']) }));
    expect(kw(m, cand({ words: words(['ありふれた', 'title']) }))).toBeUndefined();
  });
  it('説明の言葉は、1つだけ当たったときは点にしない。2つなら点にする。元と大分類が違えば使わない', () => {
    const m = model(view({ words: words(['冒険旅行', 'body'], ['古代遺跡', 'body']) }));
    expect(kw(m, cand({ words: words(['冒険旅行', 'body']) }))).toBeUndefined();
    expect(
      kw(m, cand({ words: words(['冒険旅行', 'body'], ['古代遺跡', 'title']) })),
    ).toBeDefined();
    expect(
      kw(m, cand({ lv1: 5, words: words(['冒険旅行', 'body'], ['古代遺跡', 'body']) })),
    ).toBeUndefined();
  });
  it('題名の言葉は候補の題名に、出演者は候補の出演者に照らす', () => {
    const m = model(view({ words: words(['冒険旅行', 'title'], ['人:山田太郎', 'person']) }));
    expect(kw(m, cand({ words: words(['冒険旅行', 'body']) }))).toBeUndefined();
    expect(kw(m, cand({ words: words(['人:山田太郎', 'body']) }))).toBeUndefined();
    expect(kw(m, cand({ words: words(['冒険旅行', 'title']) }))).toBeDefined();
  });
  it('言葉の表示は、人名の「人:」と題名の「」を外す', () => {
    expect(wordLabel('人:山田太郎')).toBe('山田太郎');
    expect(wordLabel('「湖畔の宿」')).toBe('湖畔の宿');
    expect(wordLabel('冒険旅行')).toBe('冒険旅行');
  });
  it('元の番組がなければ、キーワードの項は付かない', () => {
    expect(kw(model(), cand({ words: words(['冒険旅行', 'title']) }))).toBeUndefined();
  });
});

describe('新しさ', () => {
  it('放送から3日で半分。ほかに理由がなければ、理由は「新しく録画された番組」', () => {
    const m = buildModel([], NOW);
    const today = scoreCandidate(m, cand({ startAt: ago(0) }), false);
    const old = scoreCandidate(m, cand({ startAt: ago(3) }), false);
    expect(today.contributions.find((x) => x.kind === 'fresh')?.value).toBeCloseTo(2.0, 9);
    expect(old.contributions.find((x) => x.kind === 'fresh')?.value).toBeCloseTo(1.0, 9);
    expect(today.reason).toBe('新しく録画された番組');
    expect(today.prior).toBeGreaterThan(old.prior);
  });
  it('局・時間帯のごく小さい項は理由にしない', () => {
    const m = buildModel([], NOW);
    const item = scoreCandidate(m, cand({ startAt: ago(0) }), false);
    const withTiny = {
      ...item,
      contributions: [
        ...item.contributions,
        { kind: 'channel' as const, label: '局', value: 0.02, reasonText: 'よく視聴する局の番組' },
      ],
    };
    expect(pickReason(withTiny.contributions).text).toBe('新しく録画された番組');
  });
});

describe('理由の符号', () => {
  it('効いた材料があっても合計が負なら、理由に「よく視聴する…」と書かない', () => {
    const units = [
      ...Array.from({ length: 6 }, () => unit({ lv1: 3, channelId: 7, responses: watched() })),
      ...Array.from({ length: 10 }, () => unit({ lv1: 5, channelId: 8 })),
    ];
    const m = buildModel(units, NOW);
    const item = scoreCandidate(m, cand({ lv1: 5, channelId: 7, startAt: ago(90) }), true);
    expect(item.contributions.some((c) => c.kind === 'channel' && c.value > 0)).toBe(true);
    expect(item.score).toBeLessThan(0);
    expect(item.reasonKind).toBe('other');
  });
});

describe('候補', () => {
  it('見たもの、5分未満、名前のない番組を外す', () => {
    const seen = cand({ watched: true });
    const short = cand({ durationMs: 4 * 60_000 });
    const noName = cand({ name: '[字]' });
    const ok = cand();
    expect(selectCandidates([seen, short, noName, ok]).map((c) => c.programId)).toEqual([
      ok.programId,
    ]);
  });
  it('まだ視聴していない番組は、同じ番組のまとめの再生できる最も新しい回の1本にする', () => {
    const a = cand({ groupKey: 'g:x', startAt: ago(1), programId: 11 });
    const b = cand({ groupKey: 'g:x', startAt: ago(3), programId: 10 });
    const other = cand({ groupKey: 'g:y' });
    const picked = selectCandidates([a, b, other]);
    expect(picked.map((c) => c.programId).sort()).toEqual([11, other.programId].sort());
  });
  it('視聴した回のある番組は、最後に視聴した回より新しい、視聴していない最も古い回（連続ものの続き）', () => {
    const through = ago(5);
    const eps = [10, 7, 3, 1].map((days, i) =>
      cand({ groupKey: 'g:x', startAt: ago(days), programId: 20 + i, watchedThrough: through }),
    );
    const seenEp = cand({
      groupKey: 'g:x',
      startAt: ago(5),
      programId: 30,
      watchedThrough: through,
      watched: true,
    });
    // 10日前・7日前の回は、視聴した回（5日前）より古いので続きではない
    expect(selectCandidates([...eps, seenEp]).map((c) => c.programId)).toEqual([22]);
  });
  it('視聴した回より新しい回がなければ、その番組は出さない', () => {
    const old = cand({ groupKey: 'g:x', startAt: ago(9), watchedThrough: ago(2) });
    expect(selectCandidates([old])).toEqual([]);
  });
  it('外す番組（単位のキーか、同じ番組のまとめの鍵）を除く', () => {
    const c = cand({ unitKey: 'series:901', groupKey: 'g:901' });
    const d = cand({ unitKey: 'series:902', groupKey: 'g:902' });
    expect(selectCandidates([c, d], new Set(['series:901']))).toEqual([d]);
    expect(selectCandidates([c, d], new Set(['g:902']))).toEqual([c]);
  });
});

describe('多様さ', () => {
  const m = buildModel([], NOW);
  const item = (lv1: number, channelId: number, score: number) => ({
    ...scoreCandidate(m, cand({ lv1, channelId }), false),
    score,
  });
  const key = (i: ReturnType<typeof item>) =>
    `${i.candidate.genres[0]?.lv1}/${i.candidate.channelId}`;
  it('同じ大分類・同じ局が重なるたびに点が弱まるので、同じ局が続かない', () => {
    const out = diversify([item(3, 1, 1.0), item(3, 1, 0.9), item(5, 2, 0.8), item(7, 3, 0.7)]);
    expect(out.map(key)).toEqual(['3/1', '5/2', '7/3', '3/1']);
  });
  it('点が大きく離れていれば、重なっていても順は逆転しない', () => {
    const out = diversify([item(3, 1, 3.0), item(3, 1, 2.9), item(5, 2, 0.1)]);
    expect(out.map(key)).toEqual(['3/1', '3/1', '5/2']);
    // 0.91の番組が、重なっていても-0.03の番組より下に来ない
    const same = [item(3, 1, 1.2), item(3, 1, 1.1), item(3, 1, 0.91), item(5, 2, -0.03)];
    const order = diversify(same).map((i) => i.score);
    expect(order.indexOf(0.91)).toBeLessThan(order.indexOf(-0.03));
  });
  it('点の合計が負の番組は、一覧の全体で、正の番組が尽きてから並ぶ', () => {
    const positives = Array.from({ length: 12 }, (_, i) => item(3, 1, 0.8 - i * 0.01));
    const negative = item(5, 2, -0.5);
    const out = diversify([...positives, negative]);
    expect(out.slice(0, 12).every((i) => i.score >= 0)).toBe(true);
    expect(out[12]).toBe(negative);
    expect(diversify([negative, item(7, 3, -0.2)])).toHaveLength(2);
  });
});

describe('探索', () => {
  const units = dramaHome();
  const model = buildModel(units, NOW);
  const pool = () => [
    ...Array.from({ length: 6 }, (_, i) =>
      scoreCandidate(model, cand({ lv1: 3, channelId: 10 + i }), true),
    ),
    scoreCandidate(
      model,
      cand({ lv1: 8, name: '地味な番組', channelId: 21, startAt: ago(12) }),
      true,
    ),
    scoreCandidate(
      model,
      cand({ lv1: 8, name: '[新]新しい番組', channelId: 22, startAt: ago(12) }),
      true,
    ),
  ];
  it('ふだん視聴しないジャンルで、このMiruneの記録によらない材料の点が最も高い番組を選び、理由に書く', () => {
    const item = pickExplore(pool(), model, '2026-11-20');
    expect(item?.explore).toBe(true);
    expect(item?.candidate.name).toBe('[新]新しい番組');
    expect(item?.reason).toBe('ふだん視聴しないジャンルから');
  });
  it('新番組でなくても同じ言い方', () => {
    const item = pickExplore([pool()[6]!], model, '2026-11-20');
    expect(item?.reason).toBe('ふだん視聴しないジャンルから');
  });
  it('同じ日なら同じ選び方になる', () => {
    const p = pool();
    expect(pickExplore(p, model, '2026-11-20')?.candidate.programId).toBe(
      pickExplore(p, model, '2026-11-20')?.candidate.programId,
    );
  });
  it('見たジャンルしか候補にないときは混ぜない', () => {
    expect(pickExplore(pool().slice(0, 6), model, '2026-11-20')).toBeNull();
  });
  it('recommendは、このMiruneの記録があるときのみ、5本目に探索の1本を入れる', () => {
    const candidates = pool().map((i) => i.candidate);
    const out = recommend({ units, candidates, now: NOW }).items;
    expect(out[4]?.explore).toBe(true);
    expect(out.filter((i) => i.explore)).toHaveLength(1);
    expect(out).toHaveLength(8);
    expect(new Set(out.map((o) => o.candidate.programId)).size).toBe(8);
    expect(recommend({ units: [], candidates, now: NOW }).items.some((i) => i.explore)).toBe(false);
  });
  it('「おすすめに出さない」にした番組は、候補からも探索の1本からも外れる', () => {
    const candidates = pool().map((i) => i.candidate);
    const before = recommend({ units, candidates, now: NOW }).items;
    const explored = before.find((i) => i.explore)?.candidate;
    expect(explored).toBeDefined();
    const after = recommend({
      units,
      candidates,
      now: NOW,
      excludeKeys: new Set([explored?.unitKey ?? '']),
    }).items;
    expect(after.some((i) => i.candidate.programId === explored?.programId)).toBe(false);
  });
});

describe('「視聴した」回', () => {
  const MIN = 60_000;
  it('10分以上か番組の半分以上の視聴、または最後まで到達して3割以上。数分の再生は数えない', () => {
    expect(isViewed(10 * MIN, 120 * MIN, false)).toBe(true);
    expect(isViewed(15 * MIN, 30 * MIN, false)).toBe(true);
    expect(isViewed(6 * MIN, 12 * MIN, false)).toBe(true);
    expect(isViewed(5 * MIN, 60 * MIN, false)).toBe(false);
    expect(isViewed(8 * MIN, 30 * MIN, true)).toBe(false);
    expect(isViewed(9 * MIN, 25 * MIN, true)).toBe(true);
    expect(isViewed(2 * MIN, 5 * MIN, false)).toBe(false);
    expect(isViewed(1, 0, true)).toBe(false);
  });
});

describe('再生のあとに「視聴済みにする」を押した番組', () => {
  const MIN = 60_000;
  it('終わりまでが番組の2割と10分の小さいほう以内で、半分以上視聴していれば、本編を最後まで視聴したとみなす', () => {
    // 30分の番組：終わりの6分（番宣・CM）を残して押した
    expect(finishedBeforeMark(24 * MIN, 22 * MIN, 30 * MIN)).toBe(true);
    expect(finishedBeforeMark(23 * MIN, 22 * MIN, 30 * MIN)).toBe(false);
    // 2時間の番組は10分まで
    expect(finishedBeforeMark(110 * MIN, 100 * MIN, 120 * MIN)).toBe(true);
    expect(finishedBeforeMark(105 * MIN, 100 * MIN, 120 * MIN)).toBe(false);
  });

  it('終わりに飛んでから押しただけ（視聴が半分未満）は数えない。長さが不明なら数えない', () => {
    expect(finishedBeforeMark(28 * MIN, 14 * MIN, 30 * MIN)).toBe(false);
    expect(finishedBeforeMark(28 * MIN, 15 * MIN, 30 * MIN)).toBe(true);
    expect(finishedBeforeMark(1, 1, 0)).toBe(false);
  });
});

describe('「よく視聴するシリーズ」', () => {
  let n = 0;
  const v = (groupKey: string, over: Partial<RecView> = {}): RecView => {
    n += 1;
    return {
      programId: 1000 + n,
      groupKey,
      seriesId: 1,
      channelId: 1,
      lv1: 3,
      name: '番組',
      at: ago(1),
      liked: false,
      watched: true,
      routine: false,
      words: new Map(),
      ...over,
    };
  };
  it('違う回を2回以上視聴したシリーズのみを、視聴した回の多い順（同じなら最後に視聴した新しい順）に出す', () => {
    const out = frequentShows(
      [
        v('a'),
        v('a'),
        v('b'),
        v('c', { at: ago(2) }),
        v('c', { at: ago(3) }),
        v('d', { at: ago(1) }),
        v('d', { at: ago(1) }),
        v('d', { at: ago(1) }),
      ],
      NOW,
      false,
    );
    expect(out.map((s) => [s.groupKey, s.count])).toEqual([
      ['d', 3],
      ['a', 2],
      ['c', 2],
    ]);
  });
  it('同じ回の視聴は1回と数える。ジャンルで絞らず、段の大分類は最後に視聴した回のもの', () => {
    const same = v('a');
    const out = frequentShows(
      [
        same,
        { ...same },
        v('a', { lv1: 7, at: ago(0.5) }),
        v('b', { lv1: -1 }),
        v('b', { lv1: -1 }),
      ],
      NOW,
      false,
    );
    expect(out.find((s) => s.groupKey === 'a')).toMatchObject({ count: 2, major: 7 });
    expect(out.find((s) => s.groupKey === 'b')?.major).toBe(15);
  });
  it('スキは1回視聴したのと同じ重さだが、スキのみでは出さない（視聴した回が1つ以上）', () => {
    const likedOnly = [
      v('a', { liked: true, watched: false }),
      v('a', { liked: true, watched: false }),
    ];
    expect(frequentShows(likedOnly, NOW, false)).toEqual([]);
    const mixed = [v('a', { liked: true, watched: false }), v('a')];
    expect(frequentShows(mixed, NOW, false).map((s) => s.count)).toEqual([2]);
  });
  it('8週間より前の視聴は数えない', () => {
    expect(frequentShows([v('a', { at: ago(70) }), v('a')], NOW, false)).toEqual([]);
  });
  it('毎日のニュースと通販の番組は、切り替えがオンのときに外す', () => {
    const news = [v('a', { routine: true }), v('a', { routine: true })];
    expect(frequentShows(news, NOW, true)).toEqual([]);
    expect(frequentShows(news, NOW, false)).toHaveLength(1);
  });
  it('視聴した回のシリーズを、視聴した回の多い順に並べる', () => {
    const out = frequentShows(
      [v('a', { seriesId: 5 }), v('a', { seriesId: 9 }), v('a', { seriesId: 9 })],
      NOW,
      false,
    );
    expect(out[0]?.seriesIds).toEqual([9, 5]);
  });
  it('recommendは、段に出るシリーズの回を候補から外す', () => {
    const views = [v('g:show'), v('g:show')];
    const inShow = cand({ groupKey: 'g:show' });
    const other = cand();
    const result = recommend({ units: [], candidates: [inShow, other], now: NOW, views });
    expect(result.frequent.map((s) => s.groupKey)).toEqual(['g:show']);
    expect(result.items.map((i) => i.candidate.programId)).toEqual([other.programId]);
  });
});

describe('手応えの上限、特別番組、統計と減点', () => {
  it('手応えの上限は、単位の回数と3回ぶんの小さいほう（1回だけのシリーズは、1回見れば1.0）', () => {
    expect(unitResponse(unit({ episodes: 1, responses: watched(0) }), NOW)).toBeCloseTo(1);
    expect(unitResponse(unit({ episodes: 2, responses: watched(0) }), NOW)).toBeCloseTo(0.5);
    expect(unitResponse(unit({ episodes: 40, responses: watched(0) }), NOW)).toBeCloseTo(1 / 3);
    // 回数を渡さなければ3回ぶん
    expect(unitResponse(unit({ responses: watched(0) }), NOW)).toBeCloseTo(1 / 3);
  });

  it('特別番組は、回数1・60分以上・[新]の印なし（名前のある番組も1回目からシリーズになるので、シリーズの有無で分けない）', () => {
    const model = buildModel([], NOW);
    const kinds = (c: RecCandidate) =>
      scoreCandidate(model, c, false).contributions.map((x) => x.kind);
    const long = 90 * 60_000;
    expect(kinds(cand({ hasSeries: true, episodes: 1, durationMs: long }))).toContain('special');
    expect(kinds(cand({ hasSeries: true, episodes: 2, durationMs: long }))).not.toContain(
      'special',
    );
    expect(
      kinds(cand({ hasSeries: true, episodes: 1, durationMs: long, name: '[新]ドラマ' })),
    ).not.toContain('special');
    expect(kinds(cand({ hasSeries: false, durationMs: long }))).toContain('special');
  });

  it('その番組自身の残す・予約は、ジャンル・局・時間帯の統計から抜く（印の点は+0.5のみ）', () => {
    const c = { ...cand({ lv1: 5, channelId: 9 }), kept: true };
    // 印のみの手応えのある単位（まだ見ていないので、手応えは印のみ）
    const own = unit({
      key: c.unitKey,
      lv1: 5,
      channelId: 9,
      responses: [{ at: ago(1), value: 1, programId: c.programId }],
    });
    const none = { ...own, responses: [] };
    const withMark = scoreCandidate(buildModel([...dramaHome(), own], NOW), c, true);
    const withoutMark = scoreCandidate(
      buildModel([...dramaHome(), none], NOW),
      { ...c, kept: false },
      true,
    );
    expect(withMark.score - withoutMark.score).toBeCloseTo(RECOMMEND_PARAMS.keptBonus, 9);
  });

  it('開かれなかった日数は、まとめの鍵ごとに日を数え、おすすめから開いた日までは数えない', () => {
    const shown = [
      // 毎日の帯番組：回（番組）は毎日替わるが、鍵は同じ
      { key: '1:帯', day: '2026-11-15' },
      { key: '1:帯', day: '2026-11-16' },
      { key: '1:帯', day: '2026-11-16' },
      { key: '1:帯', day: '2026-11-17' },
      { key: '1:週1', day: '2026-11-10' },
      { key: '1:週1', day: '2026-11-17' },
      { key: '1:週1', day: '2026-11-18' },
    ];
    const days = countIgnoredDays(shown, [{ key: '1:週1', day: '2026-11-10' }]);
    expect(days.get('1:帯')).toBe(3);
    expect(days.get('1:週1')).toBe(2);
  });

  it('探索の1本に、減点の日数に達した番組は選ばない', () => {
    const model = buildModel(dramaHome(), NOW);
    const ignored = scoreCandidate(
      model,
      cand({ lv1: 8, name: '[新]出続けた番組', channelId: 22, ignoredDays: 3 }),
      true,
    );
    const plain = scoreCandidate(
      model,
      cand({ lv1: 8, name: '地味な番組', channelId: 21, startAt: ago(12) }),
      true,
    );
    expect(pickExplore([ignored, plain], model, '2026-11-20')?.candidate.name).toBe('地味な番組');
    expect(pickExplore([ignored], model, '2026-11-20')).toBeNull();
  });
});

describe('スキ', () => {
  const now = NOW;
  const liked = (programId = 9_999) => [{ at: now, value: 3, programId, liked: true }];

  it('スキした回のシリーズの新しい回は、シリーズの項が最大で、理由は「スキした番組と同じシリーズ」', () => {
    const s = unit({ lv1: 5, groupKey: 'g:ドラマ', responses: liked() });
    const model = buildModel([...dramaHome(), s], now);
    const item = scoreCandidate(model, cand({ lv1: 5, groupKey: 'g:ドラマ' }), true);
    expect(item.contributions.find((x) => x.kind === 'series')?.value).toBeCloseTo(
      RECOMMEND_PARAMS.seriesNext,
    );
    expect(item.reason).toBe('スキした番組と同じシリーズ');
    expect(item.reasonKind).toBe('liked');
  });

  it('スキしたジャンルの番組の理由は「スキした〇〇と同じジャンル」', () => {
    // スキは1つの単発の番組のみ（見たシリーズは2未満なので「よく視聴する」とは書かない）
    const s = unit({ key: 'program:1', lv1: 8, lv2: 0, responses: liked() });
    const model = buildModel([s, ...Array.from({ length: 10 }, () => unit({ lv1: 5 }))], now);
    const item = scoreCandidate(model, cand({ lv1: 8, lv2: 0, channelId: 3 }), true);
    expect(item.reason).toMatch(/^スキした.+と同じジャンル$/);
    expect(item.reasonKind).toBe('liked');
  });
});
