/**
 * 番組の行と放送の番組が「同じ放送」かどうかの決まり。
 *
 * 放送の番号（mirakcの番組ID）は局が使い回すので、番号だけでは同じ番組と言えない。副作用はない。
 *
 * @see docs/design/program-identity.md §3.2
 * @module
 */

/** 開始の差がこれ未満なら同じ放送（ARIB TR-B14・B15の8.2.1：終了から24時間は同じイベントIDを別の番組に付けない） */
export const SAME_BROADCAST_WINDOW_MS = 24 * 60 * 60 * 1000;

/** 照合の相手になる番組の行（放送の番号が同じもの） */
export interface BroadcastCandidate {
  /** 開始の時刻 */
  startAt: Date;
  /** 終了の時刻 */
  endAt: Date;
}

/** {@link matchBroadcast}の設定 */
export interface MatchBroadcastOptions {
  /** いま。「まだ終わっていない」の判定に使う */
  now: Date;
  /**
   * 決まりの2（まだ終わっていない行があればその行）を使うか。番組情報の取り込みのみtrue。
   * 全録の記録の突き合わせは、古い記録を同じ番号の先の番組に当てないためfalse
   */
  allowUnfinished: boolean;
}

/**
 * 開始が最も近い行（同じ近さなら先に並んでいる行）
 *
 * @param rows 候補の行
 * @param startMs 基準の開始（エポックミリ秒）
 * @returns 最も近い行。候補がなければnull
 */
function nearest<T extends BroadcastCandidate>(rows: readonly T[], startMs: number): T | null {
  let best: T | null = null;
  let bestGap = Number.POSITIVE_INFINITY;
  for (const row of rows) {
    const gap = Math.abs(row.startAt.getTime() - startMs);
    if (gap < bestGap) {
      best = row;
      bestGap = gap;
    }
  }
  return best;
}

/**
 * 放送の番号が同じ行（candidates）から、届いた番組と同じ放送の行を選ぶ。なければnull（別の番組。新しい行を作る）。
 * 1. 開始の差が24時間未満の行があれば、最も近い行（時刻の変更を追う）
 * 2. なければ、allowUnfinishedのとき、まだ終わっていない行（終了が今より後）のうち開始が最も近い行（24時間以上の移動）
 * 3. どちらでもなければnull
 *
 * @param candidates 放送の番号が同じ行
 * @param startAt 届いた番組の開始の時刻
 * @param options 現在の時刻と、まだ終わっていない行を使うか
 * @returns 同じ放送の行。なければnull
 */
export function matchBroadcast<T extends BroadcastCandidate>(
  candidates: readonly T[],
  startAt: Date,
  options: MatchBroadcastOptions,
): T | null {
  const startMs = startAt.getTime();
  const close = nearest(
    candidates.filter((c) => Math.abs(c.startAt.getTime() - startMs) < SAME_BROADCAST_WINDOW_MS),
    startMs,
  );
  if (close !== null) return close;
  if (!options.allowUnfinished) return null;
  return nearest(
    candidates.filter((c) => c.endAt.getTime() > options.now.getTime()),
    startMs,
  );
}
