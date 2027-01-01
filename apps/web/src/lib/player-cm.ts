/**
 * 再生画面のCMの区間の判定（副作用なし）。
 *
 * - 区間は再生している実体（DRか変換済みか）の頭からの秒（WatchTarget.cm.broadcast／converted）。
 *   再生位置（記録の頭からの秒）と同じ時間軸なので、そのまま比べる。
 * - 「スキップ」：区間の頭から終わりの1秒手前まで出す。押すと区間の終わりの0.5秒手前へ移る
 *   （移る仕組みのずれで番組の頭を欠かさないため。docs/design/cm-detection.md §4.6）。
 * - 自動でとばす：再生が区間の頭を越えたときのみ。利用者が区間の中へ移ったとき、区間の中から再生を始めたとき
 *   （続きから）はとばさない。「始めから」の0秒が区間の中なら、とばす（0秒の手前から再生が進んだとみなす）。
 * - 「戻る」：自動でとばした区間の頭へ戻る。その再生の間は、その区間をもう自動でとばさない。
 *
 * @see docs/design/cm-detection.md §4.6、§4.11、§4.16
 * @module
 */

/** 区間（再生している実体の頭からの秒） */
export interface CmRange {
  /** 区間の頭（秒） */
  startSec: number;
  /** 区間の終わり（秒） */
  endSec: number;
}

/** 「スキップ」と自動でとばすときに移る位置：区間の終わりのこの秒数手前 */
export const CM_SKIP_LEAD_SEC = 0.5;
/** 「スキップ」を出すのは、区間の終わりのこの秒数手前まで */
export const CM_SKIP_SHOW_UNTIL_END_SEC = 1;
/** 自動でとばしたときの知らせ（「CMをとばしました」と「戻る」）を出しておく長さ */
export const CM_AUTO_NOTICE_MS = 3_000;
/**
 * 続けて見た2つの位置の差がこれより大きければ、再生が進んだのではなく移動したとみなす
 * （timeupdateはおよそ0.25秒ごと。2倍速で0.5秒。裏のタブで間が空いたときも、とばさない側に倒す）
 */
export const CM_NATURAL_STEP_SEC = 3;
/** DRと変換済みで同じ区間とみなす、区間の頭の差（実体の原点の差は1.3秒以内。docs/design/cm-detection.md §4.6） */
export const CM_SAME_SEGMENT_SEC = 2;
/**
 * 先頭（0秒）から再生を始めたときの「直前の位置」。0秒から始まる区間も、頭を越えたものとして扱う
 * （「始めから」の0秒が区間の中なら、とばす）
 */
export const CM_PREV_AT_START_SEC = -0.001;

/**
 * 位置が「スキップ」を出す範囲（区間の頭から、終わりの1秒手前まで）にある区間の番号。なければnull
 *
 * @param segments CMの区間
 * @param positionSec 再生位置（秒）
 * @returns 区間の番号。なければnull
 */
export function skippableSegmentAt(
  segments: readonly CmRange[],
  positionSec: number,
): number | null {
  if (!Number.isFinite(positionSec)) return null;
  const index = segments.findIndex(
    (segment) =>
      positionSec >= segment.startSec && positionSec < segment.endSec - CM_SKIP_SHOW_UNTIL_END_SEC,
  );
  return index < 0 ? null : index;
}

/**
 * 区間をとばすときに移る位置（終わりの0.5秒手前。区間が短くても頭より前にはしない）
 *
 * @param segment とばす区間
 * @returns 移る位置（秒）
 */
export function skipTargetSec(segment: CmRange): number {
  return Math.max(segment.startSec, segment.endSec - CM_SKIP_LEAD_SEC);
}

/**
 * 「スキップ」を出す区間の番号。
 *
 * @param segments CMの区間
 * @param positionSec 再生位置（秒）
 * @param doneIndex いまとばした区間の番号（移る仕組みのずれで、とばした先が終わりの1秒より手前になっても、同じ区間で「スキップ」を出し直さない）。なければnull
 * @returns 区間の番号。出さないときはnull
 */
export function skipButtonSegment(
  segments: readonly CmRange[],
  positionSec: number,
  doneIndex: number | null,
): number | null {
  const index = skippableSegmentAt(segments, positionSec);
  return index === null || index === doneIndex ? null : index;
}

/**
 * とばした区間の記録を続けるか。位置がその区間の頭より前か、終わりから1秒より後へ出たら忘れる（null）。
 * 利用者が自分で移動したときは、呼ぶ側が忘れる
 *
 * @param segments CMの区間
 * @param positionSec 再生位置（秒）
 * @param doneIndex とばした区間の番号。なければnull
 * @returns 続けるときはその区間の番号、忘れるときはnull
 */
export function keepSkipDone(
  segments: readonly CmRange[],
  positionSec: number,
  doneIndex: number | null,
): number | null {
  if (doneIndex === null) return null;
  const segment = segments[doneIndex];
  if (segment === undefined || !Number.isFinite(positionSec)) return null;
  return positionSec >= segment.startSec && positionSec < segment.endSec + 1 ? doneIndex : null;
}

/**
 * 「戻る」を押した区間か（区間の頭で見分ける。DRと変換済みを切り替えても同じ区間とみなす）
 *
 * @param segment 調べる区間
 * @param suppressedStarts 「戻る」を押した区間の頭（秒）
 * @returns 「戻る」を押した区間のときはtrue
 */
export function isSuppressed(segment: CmRange, suppressedStarts: readonly number[]): boolean {
  return suppressedStarts.some(
    (start) => Math.abs(start - segment.startSec) <= CM_SAME_SEGMENT_SEC,
  );
}

/** {@link decideAutoSkip}の入力 */
export interface AutoSkipInput {
  /** 「CMを自動でとばす」がオンか */
  enabled: boolean;
  /** CMの区間 */
  segments: readonly CmRange[];
  /**
   * 直前に見た再生位置。移動したあと・始め直したあとはnull（次の位置からを「進んだ」とみなす）。
   * 先頭から始めたときはCM_PREV_AT_START_SEC
   */
  prevSec: number | null;
  /** いまの再生位置 */
  nowSec: number;
  /** 「戻る」を押した区間の頭（その再生の間は自動でとばさない） */
  suppressedStarts: readonly number[];
}

/**
 * 自動でとばすか。再生が進んで（直前の位置から少しだけ先へ）区間の頭を越え、まだ「スキップ」を出す範囲にいるときのみ、
 * その区間と移る位置を返す。移動したとき（prevSecがnull、後ろへ、大きく先へ）はとばさない
 *
 * @param input 自動でとばす設定、区間、直前とそのときの再生位置
 * @returns とばす区間の番号と移る位置（秒）。とばさないときはnull
 */
export function decideAutoSkip(input: AutoSkipInput): { index: number; targetSec: number } | null {
  const { prevSec, nowSec } = input;
  if (!input.enabled || prevSec === null || !Number.isFinite(nowSec)) return null;
  const step = nowSec - prevSec;
  if (step <= 0 || step > CM_NATURAL_STEP_SEC) return null;
  const index = input.segments.findIndex(
    (segment) =>
      prevSec < segment.startSec &&
      nowSec >= segment.startSec &&
      nowSec < segment.endSec - CM_SKIP_SHOW_UNTIL_END_SEC &&
      !isSuppressed(segment, input.suppressedStarts),
  );
  if (index < 0) return null;
  const segment = input.segments[index];
  return segment === undefined ? null : { index, targetSec: skipTargetSec(segment) };
}

/** シークバーに塗る区間1つ（バーの全長に対する百分率） */
export interface CmBand {
  /** 区間の左端（百分率） */
  left: number;
  /** 区間の幅（百分率） */
  width: number;
  /** 区間の左から、再生した範囲に重なる幅（百分率） */
  playedWidth: number;
}

/** シークバーの区間の表示 */
export interface CmBarLayout {
  /** 塗る区間 */
  bands: CmBand[];
  /**
   * バーの線（背景・見られる範囲・読み込み済み・再生した範囲・区間）を、区間の両端の外側で切る`mask-image`。
   * 切れ目の幅はCSSの変数`--cm-gap`。切れ目がなければnull
   */
  mask: string | null;
}

/**
 * 比率を百分率にする（小数第3位まで）
 *
 * @param value 比率（0〜1）
 * @returns 百分率
 */
const pct = (value: number): number => Math.round(value * 100_000) / 1000;

/**
 * シークバーの区間の表示と、切れ目のマスク。
 * バーの全長より先の区間は切り、空になった区間は捨てる。バーの両端（0秒と全長）には切れ目を入れない
 *
 * @param segments CMの区間
 * @param totalSec バーの全長（秒）
 * @param played 再生した範囲（セッションの0秒から、いまの位置まで。記録の頭からの秒）
 * @returns 区間の表示とマスク
 */
export function cmBarLayout(
  segments: readonly CmRange[],
  totalSec: number,
  played: { fromSec: number; toSec: number },
): CmBarLayout {
  if (!(totalSec > 0)) return { bands: [], mask: null };
  const ratio = (sec: number) => Math.min(1, Math.max(0, sec / totalSec));
  const bands: CmBand[] = [];
  const stops: string[] = [];
  for (const segment of [...segments].sort((a, b) => a.startSec - b.startSec)) {
    const start = ratio(segment.startSec);
    const end = ratio(segment.endSec);
    if (end <= start) continue;
    const playedFrom = Math.max(start, ratio(played.fromSec));
    const playedTo = Math.min(end, ratio(played.toSec));
    bands.push({
      left: pct(start),
      width: pct(end - start),
      playedWidth: playedTo > playedFrom ? pct(playedTo - start) : 0,
    });
    // 切れ目は区間の外側に置く（短い区間でも塗った幅が細らない）。前の切れ目より手前の位置は、CSSが前の位置に揃える
    if (start > 0) {
      const at = `${pct(start)}%`;
      stops.push(
        `#000 calc(${at} - var(--cm-gap))`,
        `transparent calc(${at} - var(--cm-gap)) ${at}`,
        `#000 ${at}`,
      );
    }
    if (end < 1) {
      const at = `${pct(end)}%`;
      stops.push(
        `#000 ${at}`,
        `transparent ${at} calc(${at} + var(--cm-gap))`,
        `#000 calc(${at} + var(--cm-gap))`,
      );
    }
  }
  return {
    bands,
    mask: stops.length === 0 ? null : `linear-gradient(to right, ${stops.join(', ')})`,
  };
}
