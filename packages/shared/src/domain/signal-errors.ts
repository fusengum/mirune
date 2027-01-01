/**
 * ドロップとエラーの通知の判定。副作用のない関数のみを持つ。
 *
 * 変換の元の録画から数えた2つの数を使う：
 *   - エラー（TEI）：電波が弱いなどで、受信の段階で壊れたデータ。アンテナ・分配器・受信の設定が原因になりやすい。
 *   - ドロップ（CCエラー）：データが途中で抜けたもの。ネットワーク越しの受信の途切れや、チューナーのあるマシンの
 *     負荷が原因になりやすい。エラーがあれば、その結果としてドロップも増える。
 * 判定は番組の長さに対する割合（1分あたりの件数）で行い、局ごとに1日1回、翌朝にまとめて知らせる。
 *
 * @see docs/design/retention.md §3.1
 * @module
 */
import { startOfJstDay } from './jst';

/** 1分あたりの件数の既定の基準。根拠はdocs/design/retention.md §3 */
export const DEFAULT_SIGNAL_ERRORS_PER_MINUTE = 5;

/**
 * 割合が基準を超えても、件数がこれに満たない番組は数えない。短い番組（1分ほど）では数件で割合が跳ね上がるため。
 * 録画の再起動の継ぎ目で出る件数（20ほど）より大きくしてある
 */
export const SIGNAL_MIN_ERRORS = 30;

/** まとめて知らせる時刻（日本時間の時）。前の日の分を、この時刻以降の最初の確認で知らせる */
export const SIGNAL_DIGEST_HOUR_JST = 8;

/** 知らせそびれた日を、さかのぼって知らせる日数。長く止まっていたあとに通知が押し寄せないようにする */
export const SIGNAL_DIGEST_LOOKBACK_DAYS = 2;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MINUTE_MS = 60_000;

/** 番組1本の録画から数えた、エラーとドロップの数 */
export interface SignalSample {
  /** 番組のID */
  programId: number;
  /** 番組名 */
  programName: string;
  /** エラー（TEI）の数 */
  tei: number;
  /** ドロップ（CCエラー）の数 */
  ccErrors: number;
  /** スクランブル（暗号が解けていないパケット）の数。判定には使わない。契約していない局は呼ぶ側が0にする */
  scrambled?: number;
  /** 録画の長さ（ミリ秒） */
  durationMs: number;
}

/**
 * 1分あたりの件数を求める。
 *
 * @param sample エラーとドロップの数と録画の長さ
 * @returns 1分あたりの件数。長さが0以下なら0（割り算を避ける）
 */
export function errorsPerMinute(
  sample: Pick<SignalSample, 'tei' | 'ccErrors' | 'durationMs'>,
): number {
  if (sample.durationMs <= 0) return 0;
  return (sample.tei + sample.ccErrors) / (sample.durationMs / MINUTE_MS);
}

/**
 * 基準を超えた番組か判定する。1分あたりの件数が基準以上で、件数も下限（SIGNAL_MIN_ERRORS）以上のとき超えている。
 *
 * @param sample 番組の数
 * @param perMinute 1分あたりの件数の基準
 * @returns 基準を超えていればtrue
 */
export function exceedsSignalThreshold(sample: SignalSample, perMinute: number): boolean {
  return sample.tei + sample.ccErrors >= SIGNAL_MIN_ERRORS && errorsPerMinute(sample) >= perMinute;
}

/**
 * スクランブルが残った番組か：エラー・ドロップと同じ基準を、スクランブルの数のみに当てる。
 * 録画の頭で鍵が届く前の少しのスクランブルは、件数の下限（SIGNAL_MIN_ERRORS）で数えない。
 *
 * @param sample スクランブルの数と録画の長さ
 * @param perMinute 1分あたりの件数の基準
 * @returns スクランブルが基準を超えていればtrue
 */
export function exceedsScrambleThreshold(
  sample: Pick<SignalSample, 'scrambled' | 'durationMs'>,
  perMinute: number,
): boolean {
  const count = sample.scrambled ?? 0;
  return (
    count >= SIGNAL_MIN_ERRORS &&
    sample.durationMs > 0 &&
    count / (sample.durationMs / MINUTE_MS) >= perMinute
  );
}

/**
 * スクランブルが残った番組の数を数える（同じ番組が複数の録画に分かれていても1本）。
 *
 * @param samples 番組の数の一覧
 * @param perMinute 1分あたりの件数の基準
 * @returns スクランブルが残った番組の数
 */
export function countScrambledPrograms(
  samples: readonly SignalSample[],
  perMinute: number,
): number {
  return new Set(
    samples.filter((sample) => exceedsScrambleThreshold(sample, perMinute)).map((s) => s.programId),
  ).size;
}

/** 原因の見立て：エラーがドロップ以上なら電波・アンテナ側（reception）、ドロップの方が多ければ受け渡し側（loss） */
export type SignalCause = 'reception' | 'loss';

/** 1つの局の1日分のまとめ */
export interface SignalDaySummary {
  /** 基準を超えた番組の数（同じ番組が複数の録画に分かれていても1本） */
  programs: number;
  /** 基準を超えた番組の番号（昇順）。ホームのバナーの「同じ知らせか」の判定に使う */
  programIds: number[];
  /** 基準を超えた録画のエラー（TEI）の合計 */
  tei: number;
  /** 基準を超えた録画のドロップ（CCエラー）の合計 */
  ccErrors: number;
  /** 基準を超えた録画のスクランブルの合計 */
  scrambled: number;
  /** 原因の見立て */
  cause: SignalCause;
  /** いちばん多かった番組（1分あたりの件数が最大。同じなら件数の合計が多い方） */
  worst: SignalSample & { perMinute: number };
}

/**
 * 1つの局の1日分のサンプルから、基準を超えた番組をまとめる。
 *
 * @param samples 1つの局の1日分のサンプル
 * @param perMinute 1分あたりの件数の基準
 * @returns まとめ。超えた番組がなければnull
 */
export function summarizeSignalDay(
  samples: readonly SignalSample[],
  perMinute: number,
): SignalDaySummary | null {
  const hits = samples
    .filter((sample) => exceedsSignalThreshold(sample, perMinute))
    .map((sample) => ({ ...sample, perMinute: errorsPerMinute(sample) }));
  const first = hits[0];
  if (first === undefined) return null;
  let worst = first;
  for (const hit of hits) {
    const better =
      hit.perMinute > worst.perMinute ||
      (hit.perMinute === worst.perMinute && hit.tei + hit.ccErrors > worst.tei + worst.ccErrors);
    if (better) worst = hit;
  }
  const programIds = [...new Set(hits.map((hit) => hit.programId))].sort((a, b) => a - b);
  const tei = hits.reduce((sum, hit) => sum + hit.tei, 0);
  const ccErrors = hits.reduce((sum, hit) => sum + hit.ccErrors, 0);
  return {
    programs: programIds.length,
    programIds,
    tei,
    ccErrors,
    scrambled: hits.reduce((sum, hit) => sum + (hit.scrambled ?? 0), 0),
    cause: tei >= ccErrors ? 'reception' : 'loss',
    worst,
  };
}

// 曜日の表示名（日曜から土曜の順）
const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'] as const;

/**
 * 通知の本文の日付（「11/10（月）」）を作る。
 *
 * @param key 日本時間の日付（yyyy-mm-dd）。1日の区切りは日本時間の0時で、番組の始まりの日に数える
 * @returns 日付の文字列
 */
export function jstDateLabel(key: string): string {
  const [year, month, day] = key.split('-').map(Number);
  const date = new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1));
  return `${month}/${day}（${WEEKDAYS[date.getUTCDay()]}）`;
}

/**
 * いま知らせる対象の日の範囲（番組の始まりがこの範囲にあるもの）。fromを含み、toを含まない。
 * 日本時間の8時を日の替わりと見なして、前の日までが対象になる（8時前は前々日まで）。さかのぼるのは2日分まで。
 *
 * @param now 現在時刻
 * @returns 対象の範囲
 */
export function signalDigestWindow(now: Date): { from: Date; to: Date } {
  const to = startOfJstDay(now.getTime() - SIGNAL_DIGEST_HOUR_JST * HOUR_MS).getTime();
  return { from: new Date(to - SIGNAL_DIGEST_LOOKBACK_DAYS * DAY_MS), to: new Date(to) };
}

/**
 * 局と日ごとの通知のキーを作る。同じキーの通知は二度と出さない。
 *
 * @param channelId 局のID
 * @param dayKey 日本時間の日付（yyyy-mm-dd）
 * @returns 通知のキー
 */
export function signalDigestKey(channelId: number, dayKey: string): string {
  return `signal_errors:${channelId}:${dayKey}`;
}
