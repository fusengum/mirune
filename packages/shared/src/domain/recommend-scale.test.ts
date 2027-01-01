import { describe, expect, it } from 'vitest';
import {
  RECOMMEND_PARAMS,
  type RecCandidate,
  type RecUnit,
  buildModel,
  diversify,
  pickExplore,
  recommend,
  scoreCandidate,
  unitResponse,
} from './recommend';

/*
 * おすすめの点の大きさを、本物の規模で確かめる。
 * 8局・90日相当の録画4,000単位、見たのは5〜30単位。見られた量に対して全体の割合p0が0.001〜0.01と小さく、
 * 寄せがほとんど効かない式だと、1回の視聴で項が+2.6に跳ね、見ないジャンルが-4〜-7に沈む。
 */

const NOW = new Date('2026-11-20T03:00:00Z');
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

/** 決まった種の乱数（テストを毎回同じにする） */
function rng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    return s / 4_294_967_296;
  };
}

interface Seen {
  lv1: number;
  lv2: number;
  /** 見たシリーズの数 */
  series: number;
  /** 1シリーズで見た回数 */
  eps: number;
}

/**
 * 大分類は、ニュース(0)30%、バラエティ(5)25%、情報(2)20%、ドラマ(3)8%、アニメ(7)7%、ドキュメンタリー(8)5%、映画(6)2%、その他(4)。
 * 中分類は4種。局は8つ。録画の新しさは90日に散らす
 */
function home(seen: readonly Seen[], total = 4000): RecUnit[] {
  const r = rng(1);
  const units: RecUnit[] = [];
  for (let i = 0; i < total; i += 1) {
    const x = r();
    const lv1 =
      x < 0.3
        ? 0
        : x < 0.55
          ? 5
          : x < 0.75
            ? 2
            : x < 0.83
              ? 3
              : x < 0.9
                ? 7
                : x < 0.95
                  ? 8
                  : x < 0.97
                    ? 6
                    : 4;
    const lv2 = Math.floor(r() * 4);
    const age = r() * 90 * DAY;
    units.push({
      key: `series:${i}`,
      groupKey: `g:${i}`,
      offeredAt: new Date(NOW.getTime() - (r() < 0.3 ? 0 : age)),
      channelId: 1 + Math.floor(r() * 8),
      startAt: new Date(NOW.getTime() - age),
      genres: [{ lv1, lv2 }],
      responses: [],
    });
  }
  for (const s of seen) {
    const pool = units.filter(
      (u) => u.genres[0]!.lv1 === s.lv1 && u.genres[0]!.lv2 === s.lv2 && u.responses.length === 0,
    );
    for (const u of pool.slice(0, s.series)) {
      (u as { responses: RecUnit['responses'] }).responses = Array.from(
        { length: s.eps },
        (_, e) => ({
          at: ago((e + 1) * 3),
          value: 1,
        }),
      );
    }
  }
  return units;
}

let seq = 100_000;
function cand(over: Partial<RecCandidate> & { lv1?: number; lv2?: number } = {}): RecCandidate {
  seq += 1;
  const { lv1 = 3, lv2 = 0, ...rest } = over;
  return {
    programId: seq,
    unitKey: `series:c${seq}`,
    groupKey: `g:c${seq}`,
    words: new Map(),
    normName: `c${seq}`,
    name: `番組${seq}`,
    channelName: '局',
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

const score = (units: RecUnit[], c: RecCandidate) =>
  scoreCandidate(buildModel(units, NOW), c, true);
const genreTerm = (units: RecUnit[], c: RecCandidate) =>
  score(units, c).contributions.find((x) => x.kind === 'genre')?.value ?? 0;

/** 5単位ちょうど：ドラマ2、アニメ1、ドキュメンタリー1、ニュース1を各1回 */
const FIVE: Seen[] = [
  { lv1: 3, lv2: 0, series: 2, eps: 1 },
  { lv1: 7, lv2: 0, series: 1, eps: 1 },
  { lv1: 8, lv2: 0, series: 1, eps: 1 },
  { lv1: 0, lv2: 0, series: 1, eps: 1 },
];
/** 30単位：ドラマ10、アニメ8、ドキュメンタリー6、バラエティ6 */
const THIRTY: Seen[] = [
  { lv1: 3, lv2: 0, series: 5, eps: 3 },
  { lv1: 3, lv2: 1, series: 5, eps: 3 },
  { lv1: 7, lv2: 0, series: 8, eps: 3 },
  { lv1: 8, lv2: 0, series: 6, eps: 2 },
  { lv1: 5, lv2: 0, series: 6, eps: 1 },
];

// 本物の規模のデータで計算するので、CIでほかのジョブとCPUを取り合うと5秒を超えることがある
describe('本物の規模での点の大きさ', { timeout: 30_000 }, () => {
  it('全体の割合p0は小さい（この規模では、期待した量が小さく擬似の数が効く）', () => {
    expect(buildModel(home(FIVE), NOW).p0).toBeLessThan(0.01);
    expect(buildModel(home(THIRTY), NOW).p0).toBeLessThan(0.02);
  });

  it('1回の視聴で、ジャンルの項が跳ねない（+2.6だった）', () => {
    const before = home([]);
    const after = home([{ lv1: 8, lv2: 0, series: 1, eps: 1 }]);
    const target = cand({ lv1: 8, lv2: 0 });
    // 記録がなければ項は出ない。1シリーズ1回見ただけでは、0.5を超えて動かない
    expect(genreTerm(before, target)).toBe(0);
    expect(genreTerm(after, target)).toBeGreaterThan(0);
    expect(genreTerm(after, target)).toBeLessThan(0.5);
  });

  it('見ないジャンルが沈みすぎない（-4〜-7だった）。項の下限で、新番組の+1.0が消えない', () => {
    for (const seen of [FIVE, THIRTY]) {
      const units = home(seen);
      const unseen = cand({ lv1: 5, lv2: 1 }); // 大量に録られて見ていない
      const total = score(units, unseen);
      const floor = -1.5;
      for (const c of total.contributions) {
        expect(c.value).toBeGreaterThanOrEqual(floor * 1.0 - 1e-9);
      }
      expect(total.score).toBeGreaterThan(-3);
      // 新番組なら、見ないジャンルでも見たジャンルの普通の番組と同じ土俵で競える
      const fresh = score(units, cand({ lv1: 5, lv2: 1, name: '[新]新番組' }));
      expect(fresh.score - total.score).toBeCloseTo(1.0, 5);
    }
  });

  it('新番組・残した番組が、見ないジャンルの普通の番組より上に出る', () => {
    const units = home(THIRTY);
    const plain = score(units, cand({ lv1: 5, lv2: 1 }));
    const fresh = score(units, cand({ lv1: 5, lv2: 1, name: '[新]新番組' }));
    const kept = score(units, cand({ lv1: 5, lv2: 1, kept: true }));
    expect(fresh.score).toBeGreaterThan(plain.score);
    expect(kept.score).toBeGreaterThan(plain.score);
  });

  it('よく視聴するジャンルは、見ないジャンルより明らかに高い。記録が増えるほど差が開く', () => {
    const gap = (seen: Seen[]) => {
      const units = home(seen);
      return (
        genreTerm(units, cand({ lv1: 3, lv2: 0 })) - genreTerm(units, cand({ lv1: 5, lv2: 1 }))
      );
    };
    // ジャンルの重みで割った差が1.5を超える
    expect(gap(THIRTY) / RECOMMEND_PARAMS.weights.genre).toBeGreaterThan(1.5);
    expect(gap(THIRTY)).toBeGreaterThan(gap(FIVE));
  });

  it('見たシリーズが5になる前後で、点がなめらかに変わる（切り替えで跳ねない）', () => {
    const four = home(FIVE.map((s) => (s.lv1 === 0 ? { ...s, series: 0 } : s)));
    const five = home(FIVE);
    expect(buildModel(four, NOW).seenUnits).toBe(4);
    expect(buildModel(five, NOW).seenUnits).toBe(5);
    for (const c of [cand({ lv1: 3 }), cand({ lv1: 0 }), cand({ lv1: 5 }), cand({ lv1: 8 })]) {
      expect(Math.abs(score(five, c).score - score(four, c).score)).toBeLessThan(0.5);
    }
    // 注記の出し分けのみが5で切り替わる
    const input = (units: RecUnit[]) => ({ units, candidates: [cand()], now: NOW });
    expect(recommend(input(four)).personal).toBe(false);
    expect(recommend(input(five)).personal).toBe(true);
  });
});

describe('単発と連続ものの釣り合い', () => {
  const single = (value: number): RecUnit => ({
    key: 'program:1',
    groupKey: 'g:p1',
    offeredAt: NOW,
    channelId: 1,
    startAt: NOW,
    genres: [{ lv1: 6, lv2: 0 }],
    responses: [{ at: NOW, value }],
  });
  const series = (eps: number): RecUnit => ({
    ...single(1),
    key: 'series:1',
    responses: Array.from({ length: eps }, () => ({ at: NOW, value: 1 })),
  });
  it('単発は最後まで見れば1.0（0.33にならない）。連続ものは3回ぶんで1.0', () => {
    expect(unitResponse(single(1), NOW)).toBe(1);
    expect(unitResponse(single(0.4), NOW)).toBeCloseTo(0.4);
    expect(unitResponse(series(1), NOW)).toBeCloseTo(1 / 3);
    expect(unitResponse(series(3), NOW)).toBe(1);
  });
});

describe('見ているシリーズの新しい回', () => {
  // 見ているシリーズを、同じ番組のまとめの鍵（g:next）つきにする
  const units = home(THIRTY);
  const watching = units.find((u) => u.responses.length > 0)!;
  const shown = units.map((u) => (u === watching ? { ...u, groupKey: 'g:next' } : u));
  const next = (over: Partial<RecCandidate> = {}) =>
    cand({
      genres: watching.genres.slice(),
      groupKey: 'g:next',
      unitKey: 'series:new-ep',
      ...over,
    });
  it('手応えのあるシリーズの新しい回に点が足され、理由に書く', () => {
    // ジャンルの点が大きいと理由はそちらになるので、ここではジャンルなしで比べる
    const other = score(shown, next({ groupKey: 'g:other', genres: [] }));
    const item = score(shown, next({ genres: [] }));
    expect(item.contributions.find((x) => x.kind === 'series')?.value).toBeGreaterThan(0);
    expect(item.score).toBeGreaterThan(other.score + 0.5);
    expect(item.reason).toBe('視聴中のシリーズの新しい回');
    expect(item.reasonKind).toBe('series');
  });
  it('その番組自身の残す・予約の手応えは数えない。シリーズのない単位には付けない', () => {
    const own = units.map((u) =>
      u === watching
        ? { ...u, groupKey: 'g:next', responses: [{ at: ago(1), value: 1, programId: 777 }] }
        : u,
    );
    const itself = score(own, next({ programId: 777 }));
    expect(itself.contributions.some((x) => x.kind === 'series')).toBe(false);
    // ほかの回の手応えがあれば、その回だけから数える
    const other = score(own, next({ programId: 778 }));
    expect(other.contributions.some((x) => x.kind === 'series')).toBe(true);
    const single = score(shown, next({ hasSeries: false, unitKey: 'program:9' }));
    expect(single.contributions.some((x) => x.kind === 'series')).toBe(false);
  });
  it('別の番組のまとめの番組には足されない', () => {
    expect(
      score(shown, next({ groupKey: 'g:other' })).contributions.some((x) => x.kind === 'series'),
    ).toBe(false);
  });
});

describe('理由の証拠', () => {
  it('見たシリーズが1つなら「よく視聴する」と書かず、「最近視聴した」にする', () => {
    const one = home([{ lv1: 8, lv2: 0, series: 1, eps: 3 }]);
    const item = score(one, cand({ lv1: 8, lv2: 0 }));
    expect(item.reason).toMatch(/^最近視聴した.+と同じジャンル$/);
    expect(item.reason).not.toContain('よく視聴する');
  });
  it('2つ以上のシリーズを見ていれば「よく視聴する」', () => {
    const two = home([{ lv1: 8, lv2: 0, series: 2, eps: 2 }]);
    expect(score(two, cand({ lv1: 8, lv2: 0 })).reason).toMatch(/^よく視聴する.+と同じジャンル$/);
  });
  it('局・時間帯は、見たシリーズが1つなら理由にしない（ほかに理由がなければ「最近録画された番組」）', () => {
    const one = home([{ lv1: 8, lv2: 0, series: 1, eps: 3 }]);
    const item = score(
      one,
      cand({ genres: [], channelId: one.find((u) => u.responses.length > 0)?.channelId ?? 1 }),
    );
    expect(['other', 'channel']).toContain(item.reasonKind);
    if (item.reasonKind === 'channel') expect(item.reason).toBe('よく視聴する局の番組');
  });
  it('ジャンルの語は1番目のジャンルを優先する（2番目の「天気」などを出さない）', () => {
    const units = home([
      { lv1: 0, lv2: 0, series: 3, eps: 2 },
      { lv1: 0, lv2: 3, series: 3, eps: 2 },
    ]);
    const c = cand({
      genres: [
        { lv1: 0, lv2: 0 },
        { lv1: 0, lv2: 3 },
      ],
    });
    const item = score(units, c);
    const first = score(units, { ...c, genres: [{ lv1: 0, lv2: 0 }] });
    expect(item.reason).toBe(first.reason);
  });
});

describe('同点の並びと多様さ（使い始め）', () => {
  const none = buildModel([], NOW);
  const zero = (over: Partial<RecCandidate> & { lv1?: number }) =>
    scoreCandidate(none, cand(over), false);
  const prime = new Date('2026-11-19T11:00:00Z'); // 日本時間の20時
  const morning = new Date('2026-11-19T00:00:00Z'); // 日本時間の9時
  it('0点どうしは、ゴールデン・長い・新しい番組の順で並ぶ（番組IDの順ではない）', () => {
    const early = zero({ startAt: morning });
    const short = zero({ startAt: prime, durationMs: 30 * 60_000 });
    const long = zero({ startAt: prime, durationMs: 60 * 60_000 });
    const out = recommend({
      units: [],
      candidates: [early, short, long].map((i) => i.candidate),
      now: NOW,
    }).items;
    expect(out.map((i) => i.candidate.programId)).toEqual([
      long.candidate.programId,
      short.candidate.programId,
      early.candidate.programId,
    ]);
  });
  it('多様さは0点にも効く：同じ大分類・同じ局が続かない', () => {
    const a = zero({ lv1: 3, channelId: 1, startAt: prime, durationMs: 60 * 60_000 });
    const b = zero({ lv1: 3, channelId: 1, startAt: prime, durationMs: 59 * 60_000 });
    const c = zero({ lv1: 5, channelId: 2, startAt: prime, durationMs: 30 * 60_000 });
    const out = diversify([a, b, c]);
    expect(out.map((i) => i.candidate.programId)).toEqual([
      a.candidate.programId,
      c.candidate.programId,
      b.candidate.programId,
    ]);
  });
});

describe('探索の選び方', () => {
  const units = home(THIRTY);
  const model = buildModel(units, NOW);
  const pool = (list: RecCandidate[]) => list.map((c) => scoreCandidate(model, c, true));
  it('大量に録られて一度も見ていない大分類（ニュース）は対象にしない。記録の少ない大分類（映画）から選ぶ', () => {
    const news = cand({ lv1: 0, lv2: 0, name: '[新]ニュースの新番組' });
    const movie = cand({ lv1: 6, lv2: 0 });
    const picked = pickExplore(pool([news, movie]), model, '2026-11-20');
    expect(picked?.candidate.programId).toBe(movie.programId);
    expect(pickExplore(pool([news]), model, '2026-11-20')).toBeNull();
  });
  it('すでに上位にある番組は選ばない。同点ならゴールデン・長い番組', () => {
    const prime = new Date('2026-11-19T11:00:00Z');
    const a = cand({ lv1: 6, lv2: 0, startAt: ago(1), durationMs: 120 * 60_000 });
    const b = cand({ lv1: 6, lv2: 0, startAt: prime, durationMs: 90 * 60_000 });
    const c = cand({ lv1: 6, lv2: 0, startAt: prime, durationMs: 60 * 60_000 });
    const items = pool([a, b, c]);
    expect(pickExplore(items, model, '2026-11-20')?.candidate.programId).toBe(b.programId);
    const skip = new Set([b.programId]);
    expect(pickExplore(items, model, '2026-11-20', skip)?.candidate.programId).toBe(c.programId);
  });
  it('recommendは、上位4本にある番組を探索に選ばず、5本目に入れる', () => {
    const candidates = [
      ...Array.from({ length: 6 }, (_, i) => cand({ lv1: 3, lv2: i % 4, channelId: 1 + i })),
      ...Array.from({ length: 3 }, (_, i) => cand({ lv1: 6, lv2: i, channelId: 2 + i })),
    ];
    const result = recommend({ units, candidates, now: NOW });
    const explored = result.items.filter((i) => i.explore);
    expect(explored).toHaveLength(1);
    expect(result.items[4]?.explore).toBe(true);
    expect(new Set(result.items.map((i) => i.candidate.programId)).size).toBe(result.items.length);
  });
});

describe('見せても開かれない番組', () => {
  const units = home(THIRTY);
  const model = buildModel(units, NOW);
  const kept = (ignoredDays: number) =>
    scoreCandidate(model, cand({ lv1: 3, lv2: 0, kept: true, ignoredDays }), true);
  it('予約・残した番組は出るが、見せた日が続いても開かれなければ点が下がる', () => {
    expect(kept(0).score).toBeGreaterThan(0);
    expect(kept(2).score).toBeCloseTo(kept(0).score, 9);
    expect(kept(3).score).toBeLessThan(kept(0).score);
    expect(kept(5).score).toBeLessThan(kept(3).score);
    // 下げる量には上限がある
    expect(kept(30).score).toBeCloseTo(kept(20).score, 9);
    expect(kept(30).contributions.find((x) => x.kind === 'ignored')?.value).toBeCloseTo(-1.5);
  });
});

describe('計算量', () => {
  it('多様さの選び直しは上位40本で打ち切る。それより下は点の順のまま、全部残る', () => {
    const model = buildModel([], NOW);
    const items = Array.from({ length: 4500 }, (_, i) => ({
      ...scoreCandidate(model, cand({ lv1: i % 8, channelId: 1 + (i % 8) }), false),
      score: 1 - i / 10_000,
    }));
    const out = diversify(items);
    expect(out).toHaveLength(4500);
    expect(out.slice(40).map((i) => i.score)).toEqual(
      [...out.slice(40)].map((i) => i.score).sort((a, b) => b - a),
    );
    expect(new Set(out.map((i) => i.candidate.programId)).size).toBe(4500);
  });
});
