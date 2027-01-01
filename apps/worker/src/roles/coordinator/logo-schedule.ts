/**
 * 局ロゴを集める順番と時刻の決め方（副作用なし）。
 *
 * 受信に予約・視聴用のチューナー（mirakc B）を使うので、Bの番組情報の収集（毎時41分、08:01 / 20:01、08:11 / 20:11）と
 * 重ねない（重なると、収集のほうが切られて、その回の局が飛ぶ）。集める処理は`./logos`にある。
 *
 * @module
 */
import { logoDisplayRank, jstHourOf } from '@mirune/shared/domain';
import { HOUR_MS } from './deps';

const MIN = 60_000;

/** 1つの電波を受けて集める時間の上限（1周約10分に余裕を足す） */
export const LOGO_TIMEOUT_MS = 12 * MIN;

/** 受け終わっていない局を、また集めに行くまでの間隔 */
export const LOGO_RETRY_AFTER_MS = 12 * HOUR_MS;
/** 受信できなかった（チューナーを取れない・途中で切れた）ときの、やり直しまでの間隔 */
export const LOGO_RETRY_AFTER_UNAVAILABLE_MS = HOUR_MS;
/** そろっていても、局のリニューアルを拾うために見直す間隔 */
export const LOGO_REFRESH_AFTER_MS = 30 * 24 * HOUR_MS;

/** 毎時40分から正時まで（41分の収集とその続き）。余裕をみて40分から */
const HOURLY_BUSY = { fromMin: 40, toMin: 60 } as const;
/** 08:00〜08:20、20:00〜20:20（日本時間。局の一覧の確認と時計合わせ） */
const DAILY_BUSY_HOURS_JST = [8, 20] as const;
const DAILY_BUSY_MINUTES = 20;

/**
 * [start, start + durationMs] が、Bの収集の時間帯と重なるか（日本時間で見る）。
 *
 * @param start 受信を始める時刻
 * @param durationMs 受信する時間（ミリ秒）
 * @returns Bの収集の時間帯と重なるならtrue
 */
export function overlapsBroadcastCollection(start: Date, durationMs: number): boolean {
  const from = start.getTime();
  const to = from + durationMs;
  const firstHour = Math.floor(from / HOUR_MS) * HOUR_MS;
  for (let hour = firstHour; hour < to + HOUR_MS; hour += HOUR_MS) {
    const hourOfDay = jstHourOf(hour);
    const busy: [number, number][] = [
      [hour + HOURLY_BUSY.fromMin * MIN, hour + HOURLY_BUSY.toMin * MIN],
    ];
    if ((DAILY_BUSY_HOURS_JST as readonly number[]).includes(hourOfDay)) {
      busy.push([hour, hour + DAILY_BUSY_MINUTES * MIN]);
    }
    if (busy.some(([a, b]) => from < b && to > a)) return true;
  }
  return false;
}

/** 前回の結果。次にいつ集めに行くかを決める */
export type LogoAttemptOutcome = 'complete' | 'timeout' | 'unavailable';

/** 局ロゴを集めに行った1回の記録 */
export interface LogoAttempt {
  /** 集めに行った時刻（エポックミリ秒） */
  at: number;
  outcome: LogoAttemptOutcome;
}

/** {@link isLogoGroupDue}の入力 */
export interface LogoDueInput {
  /** 表示向けの種類がそろっていない局ロゴがある */
  missing: boolean;
  /** 最後に集めに行った時刻（Redisの記録とDBの集めた日時の新しいほう）。なければnull */
  lastAt: number | null;
  /** 最後に集めに行った結果。記録がなければnull */
  lastOutcome: LogoAttemptOutcome | null;
  /** 現在の時刻（エポックミリ秒） */
  now: number;
}

/**
 * 集めに行く時期か。足りないうちは順に回し、そろったら月1回ほどの見直し。
 *
 * @param input 足りないロゴの有無、前回の時刻と結果、現在の時刻
 * @returns 集めに行く時期ならtrue
 */
export function isLogoGroupDue({ missing, lastAt, lastOutcome, now }: LogoDueInput): boolean {
  if (lastAt === null) return true;
  const elapsed = now - lastAt;
  if (!missing) return elapsed >= LOGO_REFRESH_AFTER_MS;
  return (
    elapsed >=
    (lastOutcome === 'unavailable' ? LOGO_RETRY_AFTER_UNAVAILABLE_MS : LOGO_RETRY_AFTER_MS)
  );
}

/** 集めたい局ロゴ（ネットワークとロゴの番号の組） */
export interface WantedLogo {
  networkId: number;
  logoId: number;
}

/**
 * ロゴを区別するキー。
 *
 * @param networkId ネットワークのID
 * @param logoId ロゴの番号
 * @returns `networkId:logoId`の形のキー
 */
const keyOf = (networkId: number, logoId: number) => `${networkId}:${logoId}`;

/**
 * 1回の収集の進み具合。受け取ったロゴを数え、求めているロゴのすべてに表示向けの種類が届いたら完了にする。
 * 同じロゴ（種類と版が同じ）は周回のたびに届くので、1回目だけ「新しい」とする。
 */
export class LogoTracker {
  private readonly wanted = new Set<string>();
  private readonly gotDisplay = new Set<string>();
  private readonly seen = new Set<string>();

  /**
   * @param wanted 求めているロゴ（重複なし）
   */
  constructor(wanted: readonly WantedLogo[]) {
    for (const w of wanted) this.wanted.add(keyOf(w.networkId, w.logoId));
  }

  /**
   * 受け取ったロゴを記録する。
   *
   * @param logo 受け取ったロゴのネットワーク、ロゴの番号、種類、版
   * @returns この回で初めて見た（種類と版の組）ならtrue（保存の対象）
   */
  add(logo: { networkId: number; logoId: number; type: number; version: number }): boolean {
    const key = keyOf(logo.networkId, logo.logoId);
    if (this.wanted.has(key) && logoDisplayRank(logo.type) !== null) this.gotDisplay.add(key);
    const unique = `${key}:${logo.type}:${logo.version}`;
    if (this.seen.has(unique)) return false;
    this.seen.add(unique);
    return true;
  }

  /**
   * 求めているロゴのすべてに、表示向けの種類（番組表に出す種類のどれか）が届いたか。
   *
   * @returns 届いていて完了ならtrue
   */
  get complete(): boolean {
    return this.wanted.size > 0 && this.gotDisplay.size === this.wanted.size;
  }

  /**
   * 表示向けの種類がまだ届いていない局ロゴの数。
   *
   * @returns 届いていない数
   */
  get missingCount(): number {
    return this.wanted.size - this.gotDisplay.size;
  }
}
