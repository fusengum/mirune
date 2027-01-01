/**
 * 連続再生で次の回の再生画面へ移るときに渡す値。
 *
 * 番組の詳細などの「再生する」「続きから再生」「最初から再生する」から移るときも書き、押さなくても始める
 * （このときは速さ・消音・音量を持たず、プレーヤーの今の値のまま。{@link playNowFrom}）。
 * タブの間のみ覚える1回きりの値（sessionStorage）。URLには付けない（読み直し・戻る・共有したURLで、
 * 押さなくても再生が始まって同時再生の枠を使うため）。移る直前に書き、移った先のプレーヤーが読んで消す。
 *
 * @see docs/design/series-playthrough.md §6.3
 * @see docs/design/series-playthrough.md §6.4
 * @module
 */
import { PLAYBACK_SPEEDS } from './player-seek';

/** 値を入れるsessionStorageのキー */
export const PLAY_NEXT_KEY = 'mirune.playNext';

/** 次の再生画面へ渡す値 */
export interface PlayNext {
  /** 次に始める番組の番号。自分の番組と違えば何もしない */
  programId: number;
  /** 操作がないまま自動で移った回数（この移動を含む）。操作があれば0に戻す */
  unattended: number;
  /** 引き継ぐ再生の速さ、消音、音量（連続再生のときのみ。ないときは変えない） */
  speed?: number;
  muted?: boolean;
  /** 音量（0〜1） */
  volume?: number;
}

/**
 * 保存した文字列を検査して読む
 *
 * @param raw sessionStorageから読んだ文字列（なければnull）
 * @returns 値。壊れている・形が違う値はnull（何もしない）
 */
export function parsePlayNext(raw: string | null): PlayNext | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const { programId, unattended, speed, muted, volume } = v;
  if (typeof programId !== 'number' || !Number.isSafeInteger(programId) || programId <= 0) {
    return null;
  }
  if (typeof unattended !== 'number' || !Number.isSafeInteger(unattended) || unattended < 0) {
    return null;
  }
  const carried = speed !== undefined || muted !== undefined || volume !== undefined;
  if (!carried) return { programId, unattended };
  if (typeof speed !== 'number' || !(PLAYBACK_SPEEDS as readonly number[]).includes(speed)) {
    return null;
  }
  if (typeof muted !== 'boolean') return null;
  if (typeof volume !== 'number' || !(volume >= 0 && volume <= 1)) return null;
  return { programId, unattended, speed, muted, volume };
}

/**
 * 番組の詳細などの再生のボタンから移るときに書く（押した操作なので、移った先で押さなくても始める）
 *
 * @param programId 再生する番組の番号
 */
export function playNowFrom(programId: number): void {
  writePlayNext({ programId, unattended: 0 });
}

/**
 * 移る直前に書く。保存できなくても動く（その場合、次の回は押して始める）
 *
 * @param value 渡す値
 */
export function writePlayNext(value: PlayNext): void {
  try {
    window.sessionStorage.setItem(PLAY_NEXT_KEY, JSON.stringify(value));
  } catch {
    // 保存できなくても動く
  }
}

/**
 * 移った先で読む（消さない。開発時の二重の描画で、2回目に空になるのを避ける）。自分の番組の番号と違う値は使わない
 *
 * @param programId いま開いている番組の番号
 * @returns 渡された値。ない、壊れている、別の番組の値ならnull
 */
export function peekPlayNext(programId: number): PlayNext | null {
  try {
    const value = parsePlayNext(window.sessionStorage.getItem(PLAY_NEXT_KEY));
    return value !== null && value.programId === programId ? value : null;
  } catch {
    return null;
  }
}

/** 読んだあとに消す（読み直し・戻るで、押さなくても始まらないように） */
export function clearPlayNext(): void {
  try {
    window.sessionStorage.removeItem(PLAY_NEXT_KEY);
  } catch {
    // 保存できなくても動く
  }
}
