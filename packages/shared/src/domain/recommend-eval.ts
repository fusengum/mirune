/**
 * おすすめのオフライン評価。副作用のない部品のみ。
 *
 * 再生ごとの評価：おすすめ以外の入口から初めて見たシリーズの再生1件ごとに、その直前の記録のみで順を作り、
 * 見たシリーズが何位だったかを測る（同じ正解を日をずらして何度も数えない）。結果は数字を出すだけで、方式の採否は決めない。
 *
 * @see docs/design/recommendations.md §6.1
 * @module
 */
import {
  type RecCandidate,
  type RecUnit,
  type RecView,
  RECOMMEND_PARAMS,
  buildModel,
  frequentShows,
  recommendMarks,
  recommend,
  selectCandidates,
  timeBandKey,
} from './recommend';
import type { WordIndex } from './recommend-keywords';

/** 評価する方式（おすすめ、ランダム、新しい順、ジャンルなどを重みで足す基準） */
export const EVAL_METHODS = ['recommend', 'random', 'newest', 'baselineA'] as const;
/** 評価する方式 */
export type EvalMethod = (typeof EVAL_METHODS)[number];

/**
 * 評価で正解と比べるキー：同じ番組のまとめのキー。時刻の違いで分かれた同じ番組のシリーズを同じ正解にする（selectCandidatesと同じ）
 *
 * @param c 候補
 * @returns 正解と比べるキー
 */
export const evalKeyOf = (c: Pick<RecCandidate, 'groupKey'>): string => c.groupKey;

/** ある再生の順位（evalKeyOfの並び）から出す指標 */
export interface DayMetrics {
  /** 上位5本に正解が入ったか */
  hit5: boolean;
  /** 上位20本に入った正解の割合（候補にあった正解のうち） */
  recall20: number;
  /** 候補にあった正解の順位の逆数の平均 */
  mrr: number;
  /** 候補にあった正解の数 */
  truth: number;
}

/**
 * 順位から指標を出す
 *
 * @param ranking 順位（evalKeyOfの並び）
 * @param truth 正解のキー
 * @returns 指標。候補の中に正解がなければnull（その再生は測れない）
 */
export function evaluateRanking(
  ranking: readonly string[],
  truth: ReadonlySet<string>,
): DayMetrics | null {
  const ranks: number[] = [];
  ranking.forEach((key, i) => {
    if (truth.has(key)) ranks.push(i + 1);
  });
  if (ranks.length === 0) return null;
  return {
    hit5: ranks.some((r) => r <= 5),
    recall20: ranks.filter((r) => r <= 20).length / ranks.length,
    mrr: ranks.reduce((a, r) => a + 1 / r, 0) / ranks.length,
    truth: ranks.length,
  };
}

/** 再生ごとの指標を平均した値 */
export interface MetricsSummary {
  /** 測れた再生の数 */
  cases: number;
  /** hit5の平均 */
  hit5: number;
  /** recall20の平均 */
  recall20: number;
  /** mrrの平均 */
  mrr: number;
  /** 候補にあった正解の数の合計 */
  truth: number;
}

/**
 * 再生ごとの指標を平均する
 *
 * @param days 再生ごとの指標
 * @returns 平均。測れた再生がなければnull
 */
export function summarizeMetrics(days: readonly DayMetrics[]): MetricsSummary | null {
  if (days.length === 0) return null;
  const mean = (f: (d: DayMetrics) => number) => days.reduce((a, d) => a + f(d), 0) / days.length;
  return {
    cases: days.length,
    hit5: mean((d) => (d.hit5 ? 1 : 0)),
    recall20: mean((d) => d.recall20),
    mrr: mean((d) => d.mrr),
    truth: days.reduce((a, d) => a + d.truth, 0),
  };
}

/**
 * 決まった種から作る乱数（0以上1未満。同じ種なら同じ並び）
 *
 * @param seed 種
 * @returns 乱数を返す関数
 */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** {@link rankBy}に渡す値 */
export interface RankInput {
  /** 視聴の記録のまとまり */
  units: readonly RecUnit[];
  /** 候補の番組 */
  candidates: readonly RecCandidate[];
  /** いまの時刻 */
  now: Date;
  /** randomの種。省けば1 */
  seed?: number;
  /** 視聴の記録。省けば空 */
  views?: readonly RecView[];
  /** 単語の索引 */
  index?: WordIndex;
  /** 毎日のニュース・通販を外すか。省けばfalse */
  hideRoutine?: boolean;
}

/**
 * 方式ごとの順位（evalKeyOfの並び）。候補のまとめ方は本番と同じ：「よく視聴するシリーズ」に出る番組を外し、
 * selectCandidatesでまとめる
 *
 * @param method 方式
 * @param input 順位づけの入力
 * @returns 順位（evalKeyOfの並び）
 */
export function rankBy(method: EvalMethod, input: RankInput): string[] {
  const exclude = new Set(
    frequentShows(input.views ?? [], input.now, input.hideRoutine ?? false).map((s) => s.groupKey),
  );
  if (method === 'recommend') {
    return recommend(input).items.map((i) => evalKeyOf(i.candidate));
  }
  const candidates = selectCandidates(input.candidates, exclude);
  if (method === 'random') {
    const random = seededRandom(input.seed ?? 1);
    return candidates
      .map((c) => ({ key: evalKeyOf(c), r: random() }))
      .sort((a, b) => a.r - b.r)
      .map((x) => x.key);
  }
  if (method === 'newest') {
    return [...candidates]
      .sort((a, b) => b.startAt.getTime() - a.startAt.getTime() || a.programId - b.programId)
      .map(evalKeyOf);
  }
  // a：ジャンルの手応えの割合＋新番組＋よく見る局・時間帯を、決めた重みで足す（古さは同じ半減期）
  const model = buildModel(input.units, input.now);
  const w = RECOMMEND_PARAMS.baselineA;
  const share = (key: string) =>
    model.totalW > 0 ? (model.stats.get(key)?.w ?? 0) / model.totalW : 0;
  return candidates
    .map((c) => {
      const genre = c.genres[0];
      const score =
        w.genre * (genre === undefined ? 0 : share(`g1:${genre.lv1}`)) +
        (recommendMarks(c.name).isNew ? w.newSeries : 0) +
        w.channel * share(`ch:${c.channelId}`) +
        w.timeband * share(`tb:${timeBandKey(c.startAt)}`);
      return { c, score };
    })
    .sort((a, b) => b.score - a.score || a.c.programId - b.c.programId)
    .map((x) => evalKeyOf(x.c));
}
