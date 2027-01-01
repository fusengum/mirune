/**
 * シリーズの連続再生の判定（副作用なし）。
 *
 * 候補を絞る（再生できる回のみ、録画中を除く）のはSQL（`series.ts`）。ここは並びと「とばす」の決まりを持つ。
 *
 * @see docs/design/series-playthrough.md §5
 * @see docs/design/series-playthrough.md §6.4
 * @module
 */

/** 次の回の候補（同じシリーズの再生できる番組） */
export interface NextCandidate {
  programId: number;
  /** 放送の開始時刻 */
  startAt: Date;
  /** 自分が見終わった回（`watch_states.finished`） */
  finished: boolean;
  /** 放送の情報の話数。なければnull */
  episode: number | null;
}

/** 予告を出してから次の回を始めるまでの秒数（決め打ち。設定にしない） */
export const NEXT_EPISODE_COUNTDOWN_SEC = 10;
/** 操作がないまま自動で続けて移る回数の上限（これに達したら、次は自動で始めない） */
export const MAX_UNATTENDED_ADVANCES = 3;

/**
 * 放送の日時の古い順（同じ時刻は番号の小さい順）の比較関数。
 *
 * @param a - 比べる番組
 * @param b - 比べる番組
 * @returns `a`が先なら負、後なら正、同じなら0
 */
function byBroadcast(
  a: { startAt: Date; programId: number },
  b: { startAt: Date; programId: number },
): number {
  return a.startAt.getTime() - b.startAt.getTime() || a.programId - b.programId;
}

/**
 * 次の回：いまの回より放送が後で最も近いもの。古い回へは戻らない。
 * `skipWatched`のときは見終わった回もとばす（見ている途中の回は除かない）。なければnull。
 *
 * @param current - いまの回
 * @param candidates - 次の回の候補
 * @param skipWatched - 見終わった回をとばすか
 * @returns 次の回。なければnull
 */
export function pickNextEpisode(
  current: { programId: number; startAt: Date },
  candidates: readonly NextCandidate[],
  skipWatched: boolean,
): NextCandidate | null {
  const later = candidates.filter(
    (c) => c.programId !== current.programId && byBroadcast(c, current) > 0,
  );
  later.sort(byBroadcast);
  return later.find((c) => !(skipWatched && c.finished)) ?? null;
}

/**
 * 話数が2つ以上とんだときの案内（`第6話は録画がありません。`）を作る。話数が分からない・とんでいないときはnull。
 *
 * @param currentEpisode - いまの回の話数。分からなければnull
 * @param nextEpisode - 次の回の話数。分からなければnull
 * @returns 案内の文。出さないときはnull
 */
export function skippedEpisodesText(
  currentEpisode: number | null,
  nextEpisode: number | null,
): string | null {
  if (currentEpisode === null || nextEpisode === null) return null;
  const first = currentEpisode + 1;
  const last = nextEpisode - 1;
  if (last < first) return null;
  return first === last
    ? `第${first}話は録画がありません。`
    : `第${first}話〜第${last}話は録画がありません。`;
}

/**
 * 操作がないまま自動で移った回数がまだ上限に達していなければ、次も自動で始める。
 *
 * @param unattendedAdvances - 操作がないまま自動で移った回数
 * @returns 自動で始めるときtrue
 */
export function shouldAutoAdvance(unattendedAdvances: number): boolean {
  return unattendedAdvances < MAX_UNATTENDED_ADVANCES;
}

/**
 * 「続きから見る」の回：見終わっていない最も古い回。全部が視聴済みなら最も古い回。なければnull
 * （docs/design/series-playthrough.md §5.3。「視聴済みの回をとばす」の設定にはよらない）。
 *
 * @param candidates - 同じシリーズの再生できる回
 * @returns 続きから見る回。なければnull
 */
export function pickResumeEpisode(candidates: readonly NextCandidate[]): NextCandidate | null {
  const sorted = [...candidates].sort(byBroadcast);
  return sorted.find((c) => !c.finished) ?? sorted[0] ?? null;
}
