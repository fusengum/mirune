/**
 * ドロップとエラーの通知（局ごとに1日1回のまとめ）。
 *
 * 番組ごとではなく局ごとに1日1回、翌朝（日本時間の8時以降）に前の日の分をまとめて通知する。
 * healthの確認から呼ばれ、キューには積まない。通知は`raiseNotification`でnotifyキューに積まれる。
 * - 判定は番組の長さに対する割合（1分あたりの件数。notify.signal_error_per_minute）。件数が少なすぎる番組は数えない
 * - 日は、番組の始まりの日本時間の日付で決める
 * - 通知の内容：基準を超えた番組の数、いちばん多かった番組、エラーとドロップのどちらが多いか（確認する場所が変わる）、
 *   ネットワーク越しに受信している局ならそのマシンの名前
 * - 通知のキーは局×日。一度出した日は二度と出さない（notificationsに残っているので、Redisが空になっても重ならない）。
 *   通知したあとに変換が終わった番組は、通知せず、全録の状態画面の数に入るだけ
 * - 状態は持たず、毎回DBから組み立てる（何度呼んでも同じ。workerが止まっていても、再開後にさかのぼって通知する）
 *
 * @see docs/design/retention.md §3
 * @module
 */
import { and, eq, gte, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import {
  channels,
  notifications,
  programMedia,
  programs,
  readSetting,
  signalSourceCondition,
} from '@mirune/shared/db';
import {
  SIGNAL_MIN_ERRORS,
  type SignalSample,
  jstDateKey,
  jstDateLabel,
  signalDigestKey,
  signalDigestWindow,
  summarizeSignalDay,
} from '@mirune/shared/domain';
import type { Deps } from './deps';
import { raiseNotification } from './notify';
import { signalErrorsMessage } from './notify-messages';
import { remoteHostOf } from './tuner-faults';

/**
 * 前の日までの分の、局ごとのドロップとエラーの通知を積む。
 *
 * @param deps coordinatorの依存
 * @returns 積んだ通知の数
 */
export async function runSignalDigest(deps: Deps): Promise<number> {
  const { db, now, log } = deps;
  const perMinute = await readSetting(db, 'notify.signal_error_per_minute').catch(() => null);
  if (perMinute === null) return 0;
  const { from, to } = signalDigestWindow(now());

  // 件数の下限に届かない録画は、割合に関係なく数えないので、SQLで先に落とす
  const rows = await db
    .select({
      channelId: programs.channelId,
      channelName: channels.name,
      mirakcServiceId: channels.mirakcServiceId,
      programId: programs.id,
      programName: programs.name,
      startAt: programs.startAt,
      durationMs: programMedia.durationMs,
      tei: programMedia.sourceTei,
      ccErrors: programMedia.sourceCcErrors,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programMedia.programId, programs.id))
    .innerJoin(channels, eq(programs.channelId, channels.id))
    .where(
      and(
        signalSourceCondition(),
        isNotNull(programMedia.durationMs),
        isNotNull(programMedia.sourceTei),
        isNotNull(programMedia.sourceCcErrors),
        gte(programs.startAt, from),
        lt(programs.startAt, to),
        sql`${programMedia.sourceTei} + ${programMedia.sourceCcErrors} >= ${SIGNAL_MIN_ERRORS}`,
      ),
    );

  interface Group {
    channelId: number;
    channelName: string;
    mirakcServiceId: number;
    day: string;
    samples: SignalSample[];
  }
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const day = jstDateKey(row.startAt);
    const key = signalDigestKey(row.channelId, day);
    const group = groups.get(key) ?? {
      channelId: row.channelId,
      channelName: row.channelName,
      mirakcServiceId: row.mirakcServiceId,
      day,
      samples: [],
    };
    group.samples.push({
      programId: row.programId,
      programName: row.programName,
      tei: row.tei ?? 0,
      ccErrors: row.ccErrors ?? 0,
      durationMs: row.durationMs ?? 0,
    });
    groups.set(key, group);
  }
  if (groups.size === 0) return 0;

  // すでに知らせた局×日は、通知の組み立て（マシンの検索を含む）をしない
  const done = await db
    .select({ key: notifications.dedupeKey })
    .from(notifications)
    .where(inArray(notifications.dedupeKey, [...groups.keys()]));
  const notified = new Set(done.map((row) => row.key));

  let raised = 0;
  for (const [dedupeKey, group] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    if (notified.has(dedupeKey)) continue;
    const summary = summarizeSignalDay(group.samples, perMinute);
    if (summary === null) continue;
    const remote = await remoteHostOf(deps, group.mirakcServiceId).catch(() => null);
    const result = await raiseNotification(deps, {
      kind: 'signal_errors',
      severity: 'warning',
      message: signalErrorsMessage({
        channelName: group.channelName,
        dateLabel: jstDateLabel(group.day),
        programs: summary.programs,
        cause: summary.cause,
        worst: {
          programName: summary.worst.programName,
          tei: summary.worst.tei,
          ccErrors: summary.worst.ccErrors,
          perMinute: summary.worst.perMinute,
        },
        remote,
      }),
      payload: {
        channelId: group.channelId,
        day: group.day,
        programs: summary.programs,
        tei: summary.tei,
        ccErrors: summary.ccErrors,
        cause: summary.cause,
        worstProgramId: summary.worst.programId,
        perMinute,
        remote,
      },
      dedupeKey,
      once: true,
    });
    if (result === 'queued') {
      raised += 1;
      log.info(
        { channel: group.channelName, day: group.day, programs: summary.programs },
        'ドロップとエラーの通知を積んだ',
      );
    }
  }
  return raised;
}
