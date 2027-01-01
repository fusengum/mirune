/**
 * 放送休止（その局の番組情報に番組がない時間帯）の判定。副作用のない純粋関数のみで、DBは読まない。
 *
 * 深夜のメンテナンスなどで、放送が止まる局がある。その間は電波に映像がなく、受信コマンドの流れも細くなるので、
 * 全録の「止まり」の通知や録りこぼしの集計が、本物の故障と見分けられなくなる。
 * 休止かどうかは、番組情報の隙間（前の番組の終わりと、次の番組の始まりの間）で決める。
 *
 * 休止と言い切れないときは休止にしない。番組情報が取れていない局、前の番組か次の番組の
 * どちらかが分からない時間は、休止ではない（通知を出す側＝本物の故障を見逃さない側に倒す）。
 *
 * @see docs/design/broadcast-break.md
 * @module
 */

/** 隙間がこの長さに満たなければ、休止とは見なさない（番組情報の秒の丸めや、番組どうしの小さな隙間） */
export const MIN_BREAK_MS = 60_000;

/**
 * 休止が明けたあと、止まりを数え始めずに待つ長さ。休止中の受信は1分ごとに受け直されるので、
 * 休止が明けても、録画が戻るまでに最大1分ほどかかる。その間は休止のつづきとして扱い、そこから数え直す
 */
export const BREAK_GRACE_MS = 90_000;

/** 1つの局の番組1つ分の放送時間 */
export interface ProgramSpan {
  /** 番組の始まり */
  startAt: Date;
  /** 番組の終わり */
  endAt: Date;
}

/** 放送休止の時間帯 */
export interface BroadcastBreak {
  /** 休止の始まり（前の番組の終わり） */
  from: Date;
  /** 休止の終わり（次の番組の始まり） */
  to: Date;
}

/**
 * ある時刻が放送休止の中なら、その休止を返す。そうでなければnull。
 * spansは1つの局の番組（順不同、重なってよい）。次のときnull：
 *   - その時刻に放送中の番組がある
 *   - 前の番組（その時刻までに終わったもの）か、次の番組（その時刻より後に始まるもの）が分からない
 *   - 隙間がMIN_BREAK_MSに満たない
 * graceMsを渡すと、休止が明けてからその時間までは、まだ休止のうちとして返す（`to`は休止の本当の終わりのまま）。
 *
 * @param spans 1つの局の番組（順不同、重なってよい）
 * @param at 調べる時刻
 * @param graceMs 休止が明けたあと、休止のうちとして扱う長さ（ミリ秒）
 * @returns 休止の時間帯。休止の中でなければnull
 */
export function broadcastBreakAt(
  spans: readonly ProgramSpan[],
  at: Date,
  graceMs = 0,
): BroadcastBreak | null {
  const atMs = at.getTime();
  const direct = breakContaining(spans, atMs);
  if (direct !== null || graceMs <= 0) return direct;
  // 猶予のうち：猶予の長さだけ前の時刻が休止の中だったなら、その休止が明けて間もない
  return breakContaining(spans, atMs - graceMs);
}

function breakContaining(spans: readonly ProgramSpan[], atMs: number): BroadcastBreak | null {
  let prevEnd = -Infinity;
  let nextStart = Infinity;
  for (const span of spans) {
    const start = span.startAt.getTime();
    const end = span.endAt.getTime();
    if (end <= start) continue; // 壊れた行は無いものとする
    if (start <= atMs && atMs < end) return null; // 放送中
    if (end <= atMs && end > prevEnd) prevEnd = end;
    if (start > atMs && start < nextStart) nextStart = start;
  }
  if (!Number.isFinite(prevEnd) || !Number.isFinite(nextStart)) return null;
  if (nextStart - prevEnd < MIN_BREAK_MS) return null;
  return { from: new Date(prevEnd), to: new Date(nextStart) };
}

/**
 * [from, to] と重なる放送休止を、時刻順にすべて返す（録りこぼしの集計用）。
 * 前と後ろの番組がともに分かる隙間のみを返す。spansは期間の前後の番組も含めて渡す。
 *
 * @param spans 1つの局の番組
 * @param from 期間の始まり
 * @param to 期間の終わり
 * @returns 期間と重なる放送休止（時刻順）
 */
export function findBroadcastBreaks(
  spans: readonly ProgramSpan[],
  from: Date,
  to: Date,
): BroadcastBreak[] {
  const sorted = spans
    .filter((s) => s.endAt.getTime() > s.startAt.getTime())
    .sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
  const result: BroadcastBreak[] = [];
  let cursor: number | null = null;
  for (const span of sorted) {
    const start = span.startAt.getTime();
    if (cursor !== null && start - cursor >= MIN_BREAK_MS) {
      if (start >= from.getTime() && cursor <= to.getTime()) {
        result.push({ from: new Date(cursor), to: new Date(start) });
      }
    }
    cursor = Math.max(cursor ?? -Infinity, span.endAt.getTime());
  }
  return result;
}
