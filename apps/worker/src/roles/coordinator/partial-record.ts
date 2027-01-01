/**
 * 録画が途中までの記録かを決める基準（突き合わせと放送画質のコピーの登録で共通）。
 *
 * @module
 */

/** 録画の開始が番組の開始よりこれ以上遅い、または終わりがこれ以上早ければ、途中までの記録とする */
export const PARTIAL_MARGIN_MS = 60_000;

/**
 * 記録が番組の途中までのものか（突き合わせと、放送画質のコピーの登録で同じ決め方を使う）。
 * 終わっていない記録（recording）は、終わりが早いことを理由にしない（まだ書かれている途中だから）。
 *
 * @param input 記録と番組の開始・終了（エポックミリ秒）、記録が書き込み中か
 * @returns 途中までの記録ならtrue
 */
export function isPartialRecord(input: {
  recordStartMs: number;
  recordEndMs: number;
  programStartMs: number;
  programEndMs: number;
  recording: boolean;
}): boolean {
  return (
    input.recordStartMs > input.programStartMs + PARTIAL_MARGIN_MS ||
    (!input.recording && input.recordEndMs < input.programEndMs - PARTIAL_MARGIN_MS)
  );
}
