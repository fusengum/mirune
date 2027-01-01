/**
 * チューナーの異常（全録の録画器の繰り返しの停止）の検出と、局を受信しているマシンの調べ。
 *
 * mirakcのtimeshift.stoppedのイベントをRedisで数え、しきい値に届けば`tuner_fault`の通知を出す。
 * 触れるのは、Redis（`redisKeys.recorderStops`）、DBの読み取り（局、チューナー、マシン）、通知（`raiseNotification`）。
 *
 * @see docs/design/broadcast-break.md
 * @module
 */
import { eq } from 'drizzle-orm';
import {
  channels,
  isInBroadcastBreak,
  loadPinnedTuners,
  tunerHosts,
  tuners,
} from '@mirune/shared/db';
import { assignTuners, hostLabel } from '@mirune/shared/domain';
import { redisKeys } from '@mirune/shared/queue';
import type { Deps } from './deps';
import { raiseNotification } from './notify';
import { tunerFaultMessage } from './notify-messages';

/** 異常とみなす停止の回数。壊れたチューナーは毎分startedとstoppedを繰り返すので、{@link TUNER_FAULT_WINDOW_MS}の中で3回とした */
export const TUNER_FAULT_STOPS = 3;
/** 停止を数える期間（ミリ秒）。10分 */
export const TUNER_FAULT_WINDOW_MS = 10 * 60_000;

/**
 * timeshift.stoppedを数え、繰り返し止まるなら「全録が止まっている」として通知する（通知の経路はnotify.ts。
 * 同じ局の通知は30分に1回）。設定の反映による再起動は1回なので、しきい値には届かない。
 * 放送休止（その局の番組情報に番組がない時間帯）の止まりは数えない。休止中は流れてくるデータが少なく、受信の
 * 低速切断（curlの --speed-limit）で毎分のように受け直すため、本物の異常と見分けられない。そこまでに数えた分も
 * 捨てて、休止が明けてからまだ止まっているなら、そこから数え直す。
 *
 * @see docs/design/broadcast-break.md
 * @param deps coordinatorの依存
 * @param recorder 止まった録画器の名前（`ch_<サービスID>`）
 * @returns 異常の通知を積んだら`true`。しきい値に届かない、休止中、通知を積めなかったときは`false`
 */
export async function recordRecorderStop(deps: Deps, recorder: string): Promise<boolean> {
  const { redis, db, now, log } = deps;
  const key = redisKeys.recorderStops(recorder);
  const at = now().getTime();
  if (await isInBroadcastBreak(db, recorder, new Date(at))) {
    await redis.del(key);
    log.debug({ recorder }, '放送休止のあいだの録画の停止なので、異常として数えない');
    return false;
  }
  await redis
    .multi()
    .zremrangebyscore(key, 0, at - TUNER_FAULT_WINDOW_MS)
    .zadd(key, at, `${at}-${Math.random().toString(36).slice(2)}`)
    .pexpire(key, TUNER_FAULT_WINDOW_MS * 2)
    .exec();
  const stops = await redis.zcard(key);
  if (stops < TUNER_FAULT_STOPS) return false;

  const serviceId = Number(/^ch_(\d+)$/.exec(recorder)?.[1] ?? Number.NaN);
  const [channel] = Number.isNaN(serviceId)
    ? []
    : await db.select().from(channels).where(eq(channels.mirakcServiceId, serviceId));
  const label = channel?.name ?? recorder;
  const remote = Number.isNaN(serviceId) ? null : await remoteHostOf(deps, serviceId);
  const result = await raiseNotification(deps, {
    kind: 'tuner_fault',
    severity: 'error',
    message: tunerFaultMessage(label, remote),
    payload: { recorder, stops, windowMs: TUNER_FAULT_WINDOW_MS },
    dedupeKey: `tuner_fault:${recorder}`,
  });
  if (result !== 'queued') return false;
  log.error({ recorder, stops }, 'チューナーの異常を記録した');
  return true;
}

/**
 * 局を録っているネットワーク越しのマシンの名前（画面の呼び方）を返す。
 * 割り当てはmirakcの設定を作るときと同じassignTunersで出す（host-healthと同じ）。
 *
 * @param deps DB
 * @param mirakcServiceId 局のサービスID
 * @returns マシンの呼び名。このマシンのチューナーで録っている、または割り当てがないときは`null`
 */
export async function remoteHostOf(deps: Deps, mirakcServiceId: number): Promise<string | null> {
  const { db } = deps;
  const [tunerRows, hostRows, channelRows, pinned] = await Promise.all([
    db.select().from(tuners),
    db.select().from(tunerHosts),
    db.select().from(channels).where(eq(channels.timeshiftEnabled, true)),
    loadPinnedTuners(db),
  ]);
  const { assignments } = assignTuners(
    channelRows.map((c) => ({
      mirakcServiceId: c.mirakcServiceId,
      type: c.type,
      transportGroup: c.transportGroup,
    })),
    tunerRows
      .filter((t) => t.role === 'timeshift')
      .map((t) => ({ id: t.id, band: t.band, sortOrder: t.sortOrder })),
    pinned,
  );
  const assignment = assignments.find((a) => a.mirakcServiceIds.includes(mirakcServiceId));
  const tuner = tunerRows.find((t) => t.id === assignment?.tunerId);
  const host = hostRows.find((h) => h.id === tuner?.hostId);
  return host === undefined || host.kind === 'local' ? null : hostLabel(host);
}
