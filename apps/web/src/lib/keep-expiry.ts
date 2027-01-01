/**
 * 保持期間を過ぎた番組で「残すのをやめる」を押したときの確認を決める。
 *
 * 残すのをやめた番組は、放送が終わった時刻から数えた保持期間で消える（やめた時点からは数え直さない）。
 * すでに保持期間を過ぎていれば、次の自動削除（`maintenance.time`、既定04:00）で消えて取り戻せないので、
 * そのときだけ確認を出す。期限内の番組は確認なし。判定は副作用のない関数に閉じ込める。
 *
 * @module
 */

import { BROADCAST_STOP_CONFIRM, isBroadcastCopyInProgress } from './keep-messages';

const TIME_ZONE = 'Asia/Tokyo';

/** 残すのをやめたあとに自動削除の対象になる実体の期限（`expires_at`）。ないものはnull */
export interface KeepRetention {
  /** 変換済みの番組。録画が分かれていれば、いちばん早い期限 */
  converted: Date | null;
  /** DR（放送画質）のコピー（残した番組が保存先に残した分）。コピーが終わっていなければnull */
  broadcast: Date | null;
}

/** 期限のある実体がない状態 */
export const NO_RETENTION: KeepRetention = { converted: null, broadcast: null };

/**
 * いちばん早い期限を選ぶ。期限のないものは数えない。
 *
 * @param dates 期限の一覧（nullまたはundefinedは期限なし）
 * @returns いちばん早い期限。期限が1つもなければnull
 */
export function earliestExpiry(dates: readonly (Date | null | undefined)[]): Date | null {
  let earliest: Date | null = null;
  for (const date of dates) {
    if (date == null) continue;
    if (earliest === null || date.getTime() < earliest.getTime()) earliest = date;
  }
  return earliest;
}

/**
 * 番組の行の、残すのをやめたあとに消える実体の期限を求める（変換済みはいちばん早いもの、DR（放送画質）のコピー）。
 *
 * @param item 番組の行（変換済みの実体ごとの期限と、DR（放送画質）のコピーの期限）
 * @returns 実体の種類ごとの期限
 */
export const retentionOf = (item: {
  media: readonly { expiresAt: Date | null }[];
  broadcastExpiresAt: Date | null;
}): KeepRetention => ({
  converted: earliestExpiry(item.media.map((m) => m.expiresAt)),
  broadcast: item.broadcastExpiresAt,
});

/**
 * 変換済みかDR（放送画質）のコピーのどちらかが保持期間を過ぎているかを判定する（やめると次の自動削除で消える）。
 *
 * @param retention 実体の種類ごとの期限
 * @param now 現在の時刻
 * @returns どちらかの期限が過ぎていればtrue
 */
export function isPastRetention(retention: KeepRetention, now: Date): boolean {
  const nowMs = now.getTime();
  return [retention.converted, retention.broadcast].some(
    (date) => date !== null && date.getTime() <= nowMs,
  );
}

const clockParts = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE,
  hour: 'numeric',
  minute: 'numeric',
  hourCycle: 'h23',
});

/**
 * 日本時間の、その日の0:00からの分を求める。
 *
 * @param at 時刻
 * @returns 0:00からの分
 */
function minutesOfDay(at: Date): number {
  let hour = 0;
  let minute = 0;
  for (const part of clockParts.formatToParts(at)) {
    if (part.type === 'hour') hour = Number(part.value);
    if (part.type === 'minute') minute = Number(part.value);
  }
  return hour * 60 + minute;
}

/**
 * 設定の`HH:MM`（自動削除の時刻）を分に変換する。
 *
 * @param time 設定の`HH:MM`
 * @returns 0:00からの分と、画面に出す表記（`4:00`）。形が違えばnull
 */
function parseMaintenanceTime(time: string): { minutes: number; label: string } | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (match === null) return null;
  const hour = Number(match[1]);
  return { minutes: hour * 60 + Number(match[2]), label: `${hour}:${match[2]}` };
}

/**
 * 次の自動削除の時期を「今日の4:00」「明日の4:00」の形にする。
 *
 * 自動削除の時刻（日本時間）がまだ来ていなければ今日、過ぎていれば（ちょうどのときも）明日。
 *
 * @param maintenanceTime 設定の`HH:MM`（`maintenance.time`）
 * @param now 現在の時刻
 * @returns 次の自動削除の時期の文。設定の形が読めなければ「次の自動削除」としか言えないのでnull
 */
export function nextMaintenanceLabel(maintenanceTime: string, now: Date): string | null {
  const parsed = parseMaintenanceTime(maintenanceTime);
  if (parsed === null) return null;
  return minutesOfDay(now) < parsed.minutes ? `今日の${parsed.label}` : `明日の${parsed.label}`;
}

/**
 * 保持期間を過ぎた番組で「残すのをやめる」を押したときの確認の文を作る。
 *
 * @param maintenanceTime 設定の`HH:MM`（`maintenance.time`）
 * @param now 現在の時刻
 * @returns 確認の文
 */
export function pastRetentionConfirm(maintenanceTime: string, now: Date): string {
  const when = nextMaintenanceLabel(maintenanceTime, now);
  const timing = when === null ? '次の自動削除' : `次の自動削除（${when}）`;
  return `この番組は保持期間を過ぎているため、残すのをやめると${timing}で削除されます。よろしいですか？`;
}

/**
 * 「残すのをやめる」を押したときに出す確認を決める。
 *
 * DR（放送画質）を残している途中（準備中・進行中）の確認と、保持期間を過ぎた確認が重なるときは1つにまとめる。
 *
 * @param input 番組の状態（DR（放送画質）を残す状態、実体の期限、自動削除の時刻、現在の時刻）
 * @returns 確認の文。確認が要らなければnull
 */
export function unkeepConfirm(input: {
  copyState: unknown;
  retention: KeepRetention;
  maintenanceTime: string;
  now: Date;
}): string | null {
  const stopping = isBroadcastCopyInProgress(input.copyState);
  const expired = isPastRetention(input.retention, input.now);
  if (!stopping && !expired) return null;
  if (!expired) return BROADCAST_STOP_CONFIRM;
  const expiredText = pastRetentionConfirm(input.maintenanceTime, input.now);
  if (!stopping) return expiredText;
  return `${BROADCAST_STOP_CONFIRM.replace(/よろしいですか？$/, '')}${expiredText}`;
}
