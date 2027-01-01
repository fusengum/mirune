/**
 * 残した番組の放送画質（DR）のコピーと、DRのまま残す設定・変換の代わりに残すDRのコピー（keep-copyキュー）。
 *
 * 残した番組（keeps.keep_broadcast）の放送画質が、録画が終わったら、上書きされる前にarchiveへコピーされる。
 *
 * - coordinator（ここ）：コピー待ちの放送画質をkeep-copyキューに積む。優先度は上書きまでの残り時間（短いほど先）。
 *   間に合わないおそれがあれば通知する。結果を登録し、番組ごとのコピーの状態（keeps.broadcast_copy）を保つ。
 * - encoder（encoder/keep-copy.ts）：リングまたはmirakcのAPIから読んでコピーし、検証して、registryに登録を依頼する。
 *
 * ペイロードは`@mirune/shared/queue`の`keepCopyPayloadSchema`。ジョブを積むのは{@link syncKeepCopies}（突き合わせのたびに呼ぶ）。
 * 何度呼んでも同じジョブIDで積むので重ならない（冪等）。再試行はBullMQに任せ、最後まで失敗したら
 * {@link mirrorKeepCopyFailure}がコピーの状態を失敗にして通知する。コピーする前に上書きされたら「残せなかった」にして通知する。
 *
 * @see docs/design/dr-store.md §2.2
 * @see docs/design/convert-failed-dr.md §2.2
 * @module
 */
import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { type Job, type Queue, QueueEvents } from 'bullmq';
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Redis } from 'ioredis';
import {
  type Queryable,
  channels,
  ensureProgramSeries,
  insertKeep as insertKeepWithCopy,
  jobs,
  keeps,
  programMedia,
  programs,
  readSetting,
  recordings,
  refreshKeepCopyStates,
  seriesRules,
  storages,
} from '@mirune/shared/db';
import {
  computeCopyPriority,
  copyStartWaitMs,
  decideFallbackCopy,
  isCopyRisk,
  resolveAutoKeep,
  resolveRetentionDays,
  ringFilesOf,
  jstYearMonthPath,
} from '@mirune/shared/domain';
import {
  BULL_PREFIX,
  KEEP_COPY_GONE,
  type KeepCopyPayload,
  type RegistryPayload,
  jobIds,
  keepCopyPayloadSchema,
  queueNames,
  redisKeys,
} from '@mirune/shared/queue';
import { removeFileInside } from '../../adapters/storage';
import { DAY_MS, type Deps } from './deps';
import { channelLabel } from './convert-jobs';
import {
  drStoreFailedMessage,
  drStoreMissedMessage,
  drStoreRiskMessage,
  fallbackCopyFailedMessage,
  fallbackCopyMissedMessage,
} from './notify-messages';
import { raiseNotification } from './notify';
import { isPartialRecord } from './partial-record';
import { insertKeep, loadEnabledRules, programGenres } from './rules';
import { enqueueStoryboard } from './storyboard';

/**
 * 残す前に上書きされた通知の重複排除キー。
 *
 * @param programId 番組のID
 * @returns 通知のdedupeキー
 */
const DEDUPE_RECORD_GONE = (programId: number) => `keep_copy_missed:${programId}`;

/**
 * 状態が変わった番組のうち、コピーする前に放送画質が失われたものを通知する（番組ごとに1回）。
 *
 * @param deps coordinatorの依存
 * @param changes 状態が変わった番組（変わる前と後のコピーの状態）
 */
export async function notifyKeepCopyChanges(
  deps: Deps,
  changes: readonly { programId: number; before: string | null; after: string }[],
): Promise<void> {
  const lost = changes.filter((change) => change.before === 'pending' && change.after === 'missed');
  for (const change of lost) {
    const [row] = await deps.db
      .select({ name: programs.name, channelName: channels.name })
      .from(programs)
      .innerJoin(channels, eq(channels.id, programs.channelId))
      .where(eq(programs.id, change.programId));
    await raiseNotification(deps, {
      kind: 'keep_copy_missed',
      severity: 'warning',
      message: `${row?.channelName ?? ''}「${row?.name ?? change.programId}」のDR（放送画質）は、残す前に上書きされました。変換済みの番組のみを残しました。`,
      payload: { programId: change.programId },
      dedupeKey: DEDUPE_RECORD_GONE(change.programId),
      once: true,
    });
  }
}

/** コピー待ちの放送画質と、コピーを決めるのに必要な行 */
interface PendingCopy {
  /** 残した番組。DRのまま残す設定（store.mode = dr）で、番組の終わりにコピーする番組（dr_store）はnull */
  keep: typeof keeps.$inferSelect | null;
  media: typeof programMedia.$inferSelect;
  recording: typeof recordings.$inferSelect;
  program: typeof programs.$inferSelect;
  channel: typeof channels.$inferSelect;
  /** 局のリングの保存先。なければnull */
  ringStorage: typeof storages.$inferSelect | null;
}

async function loadPendingCopies(deps: Deps): Promise<PendingCopy[]> {
  const rows = await deps.db
    .select({
      keep: keeps,
      media: programMedia,
      recording: recordings,
      program: programs,
      channel: channels,
      ringStorage: storages,
    })
    .from(programMedia)
    .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
    .innerJoin(keeps, eq(keeps.programId, programMedia.programId))
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .leftJoin(storages, eq(storages.id, channels.ringStorageId))
    .where(
      and(
        eq(programMedia.kind, 'broadcast'),
        inArray(programMedia.status, ['recording', 'available', 'detached']),
        isNull(programMedia.deletedAt),
        eq(keeps.keepBroadcast, true),
        inArray(keeps.broadcastCopy, ['pending', 'copying']),
      ),
    )
    .orderBy(asc(programMedia.recordedFrom), asc(programMedia.id));
  // DRのまま残す設定：変換しないと決めた（dr_store）、録画が終わったDRを、番組の終わりにコピーする（docs/design/dr-store.md §2.2）。
  // 残した番組は上で拾っているので除く。変換済みの番組（切り替えの前に変換した番組）はコピーしない。
  // 変換して残す設定に戻したあとも、コピー中のものは最後まで行う（待ちは取り下げ、突き合わせが変換の対象として決め直す。docs/design/dr-store.md §6）
  const found: PendingCopy[] = [...rows];
  found.push(...(await loadStoreCopies(deps, await readSetting(deps.db, 'store.mode'))));
  // 変換が最後まで失敗して、変換の代わりに残すと決めたDR（マーカーはmarkFallbackCopies。docs/design/convert-failed-dr.md §2.2）。
  // 残した番組（keepBroadcast）の流れが同じDRを持っていれば、そちらに任せる。DRのまま残す番組と重ならないよう、IDで除く
  const seen = new Set(found.map((item) => item.media.id));
  for (const item of await loadFallbackCopies(deps)) {
    if (!seen.has(item.media.id)) found.push(item);
  }
  return found;
}

async function loadStoreCopies(deps: Deps, mode: 'convert' | 'dr'): Promise<PendingCopy[]> {
  const converted = alias(programMedia, 'converted');
  const store = await deps.db
    .select({
      media: programMedia,
      recording: recordings,
      program: programs,
      channel: channels,
      ringStorage: storages,
    })
    .from(programMedia)
    .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .leftJoin(storages, eq(storages.id, channels.ringStorageId))
    .leftJoin(keeps, eq(keeps.programId, programMedia.programId))
    // 切り替えで取り下げた変換（取り消し）は、変換済みに数えない
    .leftJoin(
      converted,
      and(
        eq(converted.kind, 'converted'),
        eq(converted.recordingId, programMedia.recordingId),
        ne(converted.status, 'cancelled'),
      ),
    )
    .where(
      and(
        eq(programMedia.kind, 'broadcast'),
        inArray(programMedia.status, ['available', 'detached']),
        isNull(programMedia.deletedAt),
        eq(programMedia.convertSkipReason, 'dr_store'),
        mode === 'dr'
          ? or(
              isNull(programMedia.storeCopy),
              inArray(programMedia.storeCopy, ['pending', 'copying']),
            )
          : eq(programMedia.storeCopy, 'copying'),
        isNull(keeps.programId),
        isNull(converted.id),
      ),
    )
    .orderBy(asc(programMedia.recordedFrom), asc(programMedia.id));
  return store.map((row) => ({ ...row, keep: null }));
}

async function loadFallbackCopies(deps: Deps): Promise<PendingCopy[]> {
  const rows = await deps.db
    .select({
      media: programMedia,
      recording: recordings,
      program: programs,
      channel: channels,
      ringStorage: storages,
    })
    .from(programMedia)
    .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .leftJoin(storages, eq(storages.id, channels.ringStorageId))
    .leftJoin(
      keeps,
      and(eq(keeps.programId, programMedia.programId), eq(keeps.keepBroadcast, true)),
    )
    .where(
      and(
        eq(programMedia.kind, 'broadcast'),
        inArray(programMedia.status, ['available', 'detached']),
        isNull(programMedia.deletedAt),
        isNotNull(programMedia.fallbackCopyAt),
        or(isNull(programMedia.storeCopy), inArray(programMedia.storeCopy, ['pending', 'copying'])),
        isNull(keeps.programId),
      ),
    )
    .orderBy(asc(programMedia.recordedFrom), asc(programMedia.id));
  return rows.map((row) => ({ ...row, keep: null }));
}

/**
 * コピーの期限（上書きされる見込み）。全録から外した局のリングは、削除する時期。
 *
 * @param media 放送画質の行
 * @returns コピーの期限。分からなければnull
 */
const deadlineOf = (media: typeof programMedia.$inferSelect): Date | null =>
  media.status === 'detached' ? media.expiresAt : media.estimatedOverwriteAt;

/**
 * 変換が最後まで失敗した番組のDRに、保存先へ残すマーカー（fallback_copy_at）を付ける。マーカーを付けるのはここだけ
 * （突き合わせのたびに動く。docs/design/convert-failed-dr.md §2.2）。対象と時間の決めは`decideFallbackCopy`。
 *
 * @param deps coordinatorの依存
 * @returns マーカーを付けた数
 */
export async function markFallbackCopies(deps: Deps): Promise<number> {
  const { db, log } = deps;
  const now = deps.now();
  const dr = alias(programMedia, 'dr');
  // 変換の行の、いちばん新しい変換ジョブ
  const latestJob = (column: 'attempt' | 'error') =>
    sql.raw(
      `(select j.${column} from jobs as j where j.media_id = "program_media"."id" and j.kind = 'convert' order by j.created_at desc, j.id desc limit 1)`,
    );
  const rows = await db
    .select({
      dr,
      convertStatus: programMedia.status,
      attempt: sql<number | null>`${latestJob('attempt')}`,
      error: sql<string | null>`${latestJob('error')}`,
    })
    .from(programMedia)
    .innerJoin(dr, and(eq(dr.recordingId, programMedia.recordingId), eq(dr.kind, 'broadcast')))
    .where(
      and(
        eq(programMedia.kind, 'converted'),
        isNull(programMedia.deletedAt),
        inArray(programMedia.status, ['failed', 'queued', 'extracting', 'encoding', 'verifying']),
        inArray(dr.status, ['available', 'detached']),
        isNull(dr.deletedAt),
        isNull(dr.fallbackCopyAt),
      ),
    );
  let marked = 0;
  for (const row of rows) {
    const decision = decideFallbackCopy({
      convertStatus: row.convertStatus,
      error: row.error,
      attempt: row.attempt ?? 0,
      deadline: deadlineOf(row.dr),
      now,
    });
    if (decision === null) continue;
    const updated = await db
      .update(programMedia)
      .set({ fallbackCopyAt: now, storeCopy: 'pending' })
      .where(
        and(
          eq(programMedia.id, row.dr.id),
          inArray(programMedia.status, ['available', 'detached']),
          isNull(programMedia.fallbackCopyAt),
        ),
      )
      .returning({ id: programMedia.id });
    if (updated.length === 0) continue;
    marked += 1;
    log.warn(
      { mediaId: row.dr.id, programId: row.dr.programId, decision },
      '変換の代わりにDR（放送画質）を保存先へ残す印を付けた',
    );
  }
  return marked;
}

/**
 * 変換の代わりに残すDRを、コピーする前に上書きされたものとして落とし、通知する（番組ごとに1回）。
 * 突き合わせが、記録が全録から消えたDRを上書き済みにしたあとに拾う（コピーのジョブが記録の消失を見つけた場合は
 * mirrorKeepCopyFailureが同じ処理を呼ぶ）。残した番組は、残した番組の通知（keep_copy_missed）に任せる。
 *
 * @param deps coordinatorの依存
 */
async function settleFallbackMissed(deps: Deps): Promise<void> {
  const rows = await deps.db
    .select({ id: programMedia.id, programId: programMedia.programId })
    .from(programMedia)
    .leftJoin(
      keeps,
      and(eq(keeps.programId, programMedia.programId), eq(keeps.keepBroadcast, true)),
    )
    .where(
      and(
        eq(programMedia.kind, 'broadcast'),
        eq(programMedia.status, 'overwritten'),
        isNotNull(programMedia.fallbackCopyAt),
        or(isNull(programMedia.storeCopy), inArray(programMedia.storeCopy, ['pending', 'copying'])),
        isNull(keeps.programId),
      ),
    );
  for (const row of rows) {
    await setStoreCopy(deps, row.id, 'missed');
    await notifyFallbackMissed(deps, row.id, row.programId);
  }
}

/**
 * DRのまま残す番組（dr_store）を、コピーする前に上書きされたものとして落とし、知らせる番組に加える。
 * 突き合わせが、記録が全録から消えたDRを上書き済みにしたあとに拾う（コピーのジョブが記録の消失を見つけた場合は
 * mirrorKeepCopyFailureが同じ印を付ける）。残した番組と、変換の代わりに残すDRは、それぞれの通知に任せる。
 *
 * @param deps coordinatorの依存
 */
async function settleStoreMissed(deps: Deps): Promise<void> {
  const rows = await deps.db
    .select({ id: programMedia.id })
    .from(programMedia)
    .leftJoin(keeps, eq(keeps.programId, programMedia.programId))
    .where(
      and(
        eq(programMedia.kind, 'broadcast'),
        eq(programMedia.status, 'overwritten'),
        eq(programMedia.convertSkipReason, 'dr_store'),
        isNull(programMedia.fallbackCopyAt),
        or(isNull(programMedia.storeCopy), inArray(programMedia.storeCopy, ['pending', 'copying'])),
        isNull(keeps.programId),
      ),
    );
  for (const row of rows) {
    await setStoreCopy(deps, row.id, 'missed');
    await noteStoreFailure(deps, row.id, 'missed');
  }
}

/** DRのまま残す番組の知らせを待つ集合の期限（秒）。知らせられないまま残っても、いずれ消える */
const DR_STORE_NOTICE_TTL_SECONDS = 7 * 24 * 3600;

/**
 * DRのまま残す番組（dr_store。残していない、変換の代わりに残すDRでない）が「残せなかった」「失敗した」になったことを、
 * 局ごとの知らせの待ちに加える。知らせるのは{@link flushStoreNotices}（局ごとに束ねる）。
 *
 * @param deps coordinatorの依存
 * @param mediaId 放送画質の行のID
 * @param kind 残せなかった（上書きされた）か、失敗したか
 */
async function noteStoreFailure(
  deps: Deps,
  mediaId: number,
  kind: 'missed' | 'failed',
): Promise<void> {
  const [row] = await deps.db
    .select({ channelId: programs.channelId })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .leftJoin(keeps, eq(keeps.programId, programMedia.programId))
    .where(
      and(
        eq(programMedia.id, mediaId),
        eq(programMedia.convertSkipReason, 'dr_store'),
        isNull(programMedia.fallbackCopyAt),
        isNull(keeps.programId),
      ),
    );
  if (row === undefined) return;
  const key = redisKeys.drStoreNotify(kind, row.channelId);
  await deps.redis.sadd(key, String(mediaId));
  await deps.redis.expire(key, DR_STORE_NOTICE_TTL_SECONDS);
}

/**
 * 局ごとにためた「残せなかった」「失敗した」を、局ごとに1件の通知にまとめて出す（クールダウンの間はためたまま、次の回に出す）。
 *
 * @param deps coordinatorの依存
 */
async function flushStoreNotices(deps: Deps): Promise<void> {
  const rows = await deps.db.select({ id: channels.id, name: channels.name }).from(channels);
  for (const channel of rows) {
    for (const kind of ['missed', 'failed'] as const) {
      const key = redisKeys.drStoreNotify(kind, channel.id);
      const members = await deps.redis.smembers(key);
      if (members.length === 0) continue;
      const result = await raiseNotification(deps, {
        kind: kind === 'missed' ? 'dr_store_missed' : 'dr_store_failed',
        severity: kind === 'missed' ? 'warning' : 'error',
        message:
          kind === 'missed'
            ? drStoreMissedMessage(channel.name, members.length)
            : drStoreFailedMessage(channel.name, members.length),
        payload: { channelId: channel.id, mediaIds: members.map(Number) },
        dedupeKey: `dr_store_${kind}:${channel.id}`,
      });
      if (result === 'queued') await deps.redis.srem(key, ...members);
    }
  }
}

/**
 * 変換の代わりに残すDR（fallback_copy_at）で、残した番組の流れでは扱わないもの。
 *
 * @param deps coordinatorの依存
 * @param mediaId 放送画質の行のID
 * @returns 対象の放送画質の行。なければnull
 */
async function fallbackOnlyMedia(
  deps: Deps,
  mediaId: number,
): Promise<typeof programMedia.$inferSelect | null> {
  const [row] = await deps.db
    .select({ media: programMedia })
    .from(programMedia)
    .leftJoin(
      keeps,
      and(eq(keeps.programId, programMedia.programId), eq(keeps.keepBroadcast, true)),
    )
    .where(
      and(
        eq(programMedia.id, mediaId),
        isNotNull(programMedia.fallbackCopyAt),
        isNull(keeps.programId),
      ),
    );
  return row?.media ?? null;
}

async function programNameOf(deps: Deps, programId: number): Promise<string> {
  const [row] = await deps.db
    .select({ name: programs.name })
    .from(programs)
    .where(eq(programs.id, programId));
  return row?.name ?? String(programId);
}

async function notifyFallbackMissed(deps: Deps, mediaId: number, programId: number): Promise<void> {
  await raiseNotification(deps, {
    kind: 'fallback_copy_missed',
    severity: 'warning',
    message: fallbackCopyMissedMessage(await programNameOf(deps, programId)),
    payload: { mediaId, programId },
    dedupeKey: `fallback_copy_missed:${mediaId}`,
    once: true,
  });
}

/**
 * 変換が済んだ録画の、変換の代わりに残していたDRを手放す（docs/design/convert-failed-dr.md §6）。
 * 保存先にコピー済みで、残していない番組：期限を今にして、次の自動削除に消させる。残している番組は期限を変えない。
 * まだコピーしていないものは、マーカーを消す（候補から外れ、コピーは取り下げられる）。マーカーがなければ何もしない。
 *
 * @param db DBまたはトランザクション
 * @param recordingId 変換が済んだ録画のID
 * @param now 現在時刻（期限を今にするときに使う）
 */
export async function releaseFallbackCopy(
  db: Queryable,
  recordingId: number,
  now: Date,
): Promise<void> {
  const [row] = await db
    .select({ id: programMedia.id, programId: programMedia.programId, status: programMedia.status })
    .from(programMedia)
    .where(
      and(
        eq(programMedia.recordingId, recordingId),
        eq(programMedia.kind, 'broadcast'),
        isNotNull(programMedia.fallbackCopyAt),
      ),
    )
    .for('update');
  if (row === undefined) return;
  if (row.status !== 'copied') {
    await db
      .update(programMedia)
      .set({ fallbackCopyAt: null, storeCopy: null })
      .where(eq(programMedia.id, row.id));
    return;
  }
  const [kept] = await db
    .select({ programId: keeps.programId })
    .from(keeps)
    .where(eq(keeps.programId, row.programId));
  await db
    .update(programMedia)
    .set({ fallbackCopyAt: null, ...(kept === undefined ? { expiresAt: now } : {}) })
    .where(eq(programMedia.id, row.id));
}

/**
 * DRのまま残す番組（dr_store）と、変換の代わりに残すDR（fallback_copy_at）のコピーの状態を動かす。待ち・進行中のあいだ、または失敗・残せなかったへ
 * （NULLは待ちと同じ。コピー済みは行の状態そのものなので、ここでは触らない）。
 *
 * @param deps DB
 * @param mediaId 放送画質の行のID
 * @param to 新しいコピーの状態
 */
async function setStoreCopy(
  deps: Pick<Deps, 'db'>,
  mediaId: number,
  to: 'pending' | 'copying' | 'failed' | 'missed',
): Promise<void> {
  await deps.db
    .update(programMedia)
    .set({ storeCopy: to })
    .where(
      and(
        eq(programMedia.id, mediaId),
        // 登録が済んだあとに届いたジョブの出来事（始まった、など）で、コピー済みの行に印を戻さない
        ne(programMedia.status, 'copied'),
        or(eq(programMedia.convertSkipReason, 'dr_store'), isNotNull(programMedia.fallbackCopyAt)),
        or(isNull(programMedia.storeCopy), inArray(programMedia.storeCopy, ['pending', 'copying'])),
      ),
    );
}

/**
 * archiveの下の相対パス：<局>/<yyyy>/<mm>/<番組ID>-<記録ID>-broadcast.ts。変換版と別のファイルにする。
 *
 * @example
 * keepCopyRelPath('NHK総合', new Date('2026-01-05T00:00:00+09:00'), 12, 345);
 * // 'NHK総合/2026/01/12-345-broadcast.ts'
 * @param label 局の呼び名（ディレクトリ名）
 * @param recordedFrom 録画の開始時刻
 * @param programId 番組のID
 * @param recordId mirakcの記録のID
 * @returns archiveの下の相対パス
 */
export function keepCopyRelPath(
  label: string,
  recordedFrom: Date,
  programId: number,
  recordId: number,
): string {
  return `${label}/${jstYearMonthPath(recordedFrom)}/${programId}-${recordId}-broadcast.ts`;
}

/**
 * keep-copyジョブのペイロードを作る。
 *
 * @param deps coordinatorの依存
 * @param item コピー待ちの放送画質
 * @param target コピー先の保存先
 * @returns keep-copyジョブのペイロード
 */
function buildPayload(
  deps: Deps,
  item: PendingCopy,
  target: typeof storages.$inferSelect,
): KeepCopyPayload | null {
  const { media, recording, program, channel, ringStorage } = item;
  if (recording.mirakcRecorder === null || recording.mirakcRecordId === null) return null;
  const detached = media.status === 'detached';
  let ring: { tsFile: string; dataFile: string } | undefined;
  if (detached) {
    if (media.path === null || media.dataPath === null) return null;
    ring = { tsFile: media.path, dataFile: media.dataPath };
  } else if (ringStorage !== null && ringStorage.kind === 'ring') {
    ring = ringFilesOf(ringStorage.path, channel.mirakcServiceId);
  }
  const label = channelLabel(channel.name);
  return keepCopyPayloadSchema.parse({
    mediaId: media.id,
    programId: program.id,
    source: detached ? 'detached' : 'timeshift',
    recorder: recording.mirakcRecorder,
    recordId: recording.mirakcRecordId,
    mirakcABaseUrl: deps.mirakcABaseUrl,
    ...(ring === undefined ? {} : { ring }),
    expectedSizeBytes: media.sizeBytes ?? 0,
    expectedDurationMs: media.durationMs ?? 0,
    targetStorage: { id: target.id, path: target.path },
    targetRelPath: keepCopyRelPath(
      label,
      media.recordedFrom ?? program.startAt,
      program.id,
      recording.mirakcRecordId,
    ),
    channelLabel: label,
    // 乱れは番組の放送時間の中だけ数える（変換と同じ。休止明けの番組の記録には、休止中のデータが入っている）
    ...(media.recordedFrom === null
      ? {}
      : {
          errorWindow: {
            fromMs: program.startAt.getTime() - media.recordedFrom.getTime(),
            toMs: program.endAt.getTime() - media.recordedFrom.getTime(),
          },
        }),
  });
}

/**
 * もう残さないコピーを取り下げる（残すのをやめた、放送画質が上書きされた）。
 *   - 待っているジョブは外す。
 *   - 実行中のジョブには止めるシグナルを出す（Redis。encoderが数秒で気づき、コピーを止めて書きかけのファイルを消す）。
 *
 * @param deps coordinatorの依存
 * @param wanted 今もコピーが必要な放送画質の行のID
 * @returns 取り下げた数（待ち + 実行中）
 */
async function cancelStaleCopies(deps: Deps, wanted: ReadonlySet<number>): Promise<number> {
  const { queues, redis, db, log } = deps;
  let cancelled = 0;
  const forget = async (mediaId: number, from: 'queued' | 'active') => {
    await db
      .update(jobs)
      .set({ state: 'cancelled', finishedAt: deps.now() })
      .where(
        and(
          eq(jobs.mediaId, mediaId),
          eq(jobs.kind, 'keep_copy'),
          // 実行中のジョブの履歴は、動き出しの反映（mirror）がactiveにしていなくても、取り下げにする
          from === 'active' ? inArray(jobs.state, OPEN) : eq(jobs.state, from),
        ),
      );
  };
  for (const queued of await queues.keepCopy.getJobs(['waiting', 'prioritized', 'delayed'])) {
    if (wanted.has(queued.data.mediaId)) continue;
    try {
      await queued.remove();
    } catch {
      continue; // 取り下げる間に動き出した。次の回で止めるシグナルを出す
    }
    await forget(queued.data.mediaId, 'queued');
    log.info(
      { mediaId: queued.data.mediaId, programId: queued.data.programId },
      '放送画質を残す処理を取り下げた（始める前）',
    );
    cancelled += 1;
  }
  for (const running of await queues.keepCopy.getJobs(['active'])) {
    if (wanted.has(running.data.mediaId)) continue;
    await redis.set(redisKeys.keepCopyCancel(running.data.mediaId), '1', 'EX', 600);
    await forget(running.data.mediaId, 'active');
    log.info(
      { mediaId: running.data.mediaId, programId: running.data.programId },
      '放送画質を残す処理を止める合図を出した（実行中）',
    );
    cancelled += 1;
  }
  return cancelled;
}

/** {@link syncKeepCopies}の結果 */
export interface KeepCopySyncSummary {
  /** 新しく積んだジョブの数 */
  enqueued: number;
  /** 優先度を計算し直した数 */
  reprioritized: number;
  /** 取り下げた（残すのをやめた、記録が失われたなど）ジョブ。待ちと、止めるシグナルを出した実行中 */
  cancelled: number;
  /** 残してからの待ち時間が過ぎていないため、まだ積まなかった数 */
  waiting: number;
  /** 上書きまでの時間が短く、間に合わないおそれのあるコピーの数 */
  risk: number;
}

/**
 * コピー待ちの放送画質（録画が終わったもの）をkeep-copyに積み、積んである分の優先度を計算し直す。何度呼んでも同じ結果になる。
 * 上書きまで2時間を切ってもコピーが終わっていないものは、番組ごとに1回通知する。
 *
 * @param deps coordinatorの依存
 * @returns 積んだ数、優先度を直した数、取り下げた数、待っている数、間に合わないおそれの数
 */
export async function syncKeepCopies(deps: Deps): Promise<KeepCopySyncSummary> {
  const { db, queues, log } = deps;
  const summary: KeepCopySyncSummary = {
    enqueued: 0,
    reprioritized: 0,
    cancelled: 0,
    waiting: 0,
    risk: 0,
  };
  await markFallbackCopies(deps);
  await settleFallbackMissed(deps);
  await settleStoreMissed(deps);
  await flushStoreNotices(deps);
  const pending = await loadPendingCopies(deps);
  summary.cancelled = await cancelStaleCopies(deps, new Set(pending.map((item) => item.media.id)));
  if (pending.length === 0) return summary;
  const now = deps.now();
  const delayMs = (await readSetting(db, 'keep_copy.start_delay_minutes')) * 60_000;
  const running = new Set(
    (await queues.keepCopy.getJobs(['active'])).map((running) => running.data.programId),
  );
  let wakeInMs: number | null = null;
  // DRのまま残す番組で、上書きに間に合わないおそれがあるもの（局ごとに束ねて知らせる。本数が多くなりうるため）
  const risks = new Map<number, { channel: typeof channels.$inferSelect; programs: string[] }>();

  const [target] = await db
    .select()
    .from(storages)
    .where(and(eq(storages.kind, 'archive'), eq(storages.enabled, true)))
    .orderBy(desc(sql`${storages.totalBytes} - ${storages.usedBytes}`), asc(storages.id))
    .limit(1);

  for (const item of pending) {
    const { media, program, channel, keep } = item;
    const deadline = deadlineOf(media);
    const copying =
      keep === null ? media.storeCopy === 'copying' : keep.broadcastCopy === 'copying';
    // 進行中のマーカーなのに、実行中のジョブがない（workerが落ちた、あとに回された）ものは、待ちに戻す
    if (copying && !running.has(program.id)) {
      if (keep === null) await setStoreCopy(deps, media.id, 'pending');
      else
        await db
          .update(keeps)
          .set({ broadcastCopy: 'pending', broadcastCopyPercent: null })
          .where(and(eq(keeps.programId, program.id), eq(keeps.broadcastCopy, 'copying')));
    }

    if (keep === null && media.convertSkipReason === 'dr_store' && isCopyRisk(deadline, now)) {
      const entry = risks.get(channel.id) ?? { channel, programs: [] };
      entry.programs.push(program.name); // 候補は録画の古い順なので、先頭がいちばん上書きが近い
      risks.set(channel.id, entry);
    }
    // 上書きに間に合わないおそれの通知は、残した番組は番組ごと（DRのまま残す番組は上で局ごとに束ねる）
    if (keep !== null && isCopyRisk(deadline, now)) {
      const minutes = Math.max(
        0,
        Math.round(((deadline?.getTime() ?? 0) - now.getTime()) / 60_000),
      );
      const result = await raiseNotification(deps, {
        kind: 'keep_copy_risk',
        severity: 'warning',
        message: `${channel.name}「${program.name}」のDR（放送画質）が、約${minutes}分後に上書きされます。DR（放送画質）を残す処理は、まだ完了していません（${media.status === 'recording' ? '録画中' : media.status === 'detached' || copying ? '進行中' : '準備中'}）。`,
        payload: { mediaId: media.id, programId: program.id, minutes, status: media.status },
        dedupeKey: `keep_copy_risk:${media.id}`,
        once: true,
      });
      if (result === 'queued') summary.risk += 1;
    }

    if (media.status === 'recording') continue; // 録画が終わるのを待つ
    if (target === undefined) {
      log.warn(
        { mediaId: media.id },
        '保存先（archive）が登録されていないので、放送画質をコピーできない',
      );
      continue;
    }
    const payload = buildPayload(deps, item, target);
    if (payload === null) {
      log.warn({ mediaId: media.id }, '放送画質のコピーに必要な情報が足りない');
      continue;
    }
    const priority = computeCopyPriority(deadline, now);
    const id = jobIds.keepCopy(media.id);
    const existing = await queues.keepCopy.getJob(id);
    const state = existing === undefined ? null : await existing.getState();
    const reusable =
      existing !== undefined &&
      (state === 'failed' ||
        // 止められた（残すのをやめられた）あとに、また残された。積み直す
        (state === 'completed' &&
          (existing.returnvalue as { cancelled?: boolean } | null)?.cancelled === true));
    if (keep !== null && (existing === undefined || reusable)) {
      // 残してから少し待つ（すぐ「やめる」と言われることがある）。上書きまでが短ければ待たない
      const wait = copyStartWaitMs({ keptAt: keep.createdAt, delayMs, deadline, now });
      if (wait > 0) {
        summary.waiting += 1;
        wakeInMs = wakeInMs === null ? wait : Math.min(wakeInMs, wait);
        continue;
      }
    }
    if (existing !== undefined) {
      if (reusable) {
        await existing.remove(); // 失敗のマーカーを戻された、または止められたあとに残された。積み直す
      } else {
        if (
          (state === 'waiting' || state === 'prioritized' || state === 'delayed') &&
          existing.priority !== priority
        ) {
          await existing.changePriority({ priority });
          await db
            .update(jobs)
            .set({ priority })
            .where(
              and(eq(jobs.mediaId, media.id), eq(jobs.kind, 'keep_copy'), eq(jobs.state, 'queued')),
            );
          summary.reprioritized += 1;
        }
        continue;
      }
    }
    const [open] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.mediaId, media.id),
          eq(jobs.kind, 'keep_copy'),
          inArray(jobs.state, ['queued', 'active']),
        ),
      );
    if (open === undefined) {
      await db.insert(jobs).values({
        kind: 'keep_copy',
        programId: program.id,
        mediaId: media.id,
        queue: queueNames.keepCopy,
        bullmqJobId: id,
        priority,
      });
    }
    // 前に出した止めるシグナルは、もう効かせない
    await deps.redis.del(redisKeys.keepCopyCancel(media.id));
    await queues.keepCopy.add('keep-copy', payload, { jobId: id, priority });
    summary.enqueued += 1;
    log.info(
      {
        mediaId: media.id,
        programId: program.id,
        source: payload.source,
        priority,
        deadline: deadline?.toISOString() ?? null,
      },
      '放送画質のコピーを積んだ',
    );
  }
  for (const { channel, programs: names } of risks.values()) {
    const result = await raiseNotification(deps, {
      kind: 'dr_store_risk',
      severity: 'warning',
      message: drStoreRiskMessage({
        channelName: channel.name,
        count: names.length,
        nearestProgramName: names[0] ?? '',
      }),
      payload: { channelId: channel.id, count: names.length },
      dedupeKey: `dr_store_risk:${channel.id}`,
    });
    if (result === 'queued') summary.risk += names.length;
  }
  // 待ち時間が過ぎるころに、もう一度ここへ来る（次の定期の突き合わせを待たない）
  if (wakeInMs !== null) {
    await queues.reconcile
      .add('reconcile', { recorder: null }, { jobId: jobIds.keepCopyWake, delay: wakeInMs + 1_000 })
      .catch((error: unknown) => {
        log.warn({ err: error }, '放送画質を残す処理の開始の合図を積めなかった');
      });
  }
  return summary;
}

/** register-keep-copyのペイロード */
type KeepCopyResult = Extract<RegistryPayload, { kind: 'register-keep-copy' }>;

/**
 * encoderのコピーの結果を登録する。放送画質の行をcopiedにして、archiveのファイルを指させる。
 * 何度届いても同じ結果になる（すでにcopiedなら何もしない）。コピーした放送画質は、変換版と同じ保持期間で、
 * 残すのをやめたあとの自動削除の対象になる（残している間は削除されない）。
 *
 * @param deps coordinatorの依存
 * @param payload `register-keep-copy`のペイロード（放送画質の行のIDとコピーの結果）
 * @returns 登録したら`registered`、すでにcopiedなら`duplicate`
 */
export async function registerKeepCopy(
  deps: Deps,
  payload: KeepCopyResult,
): Promise<'registered' | 'duplicate'> {
  const { db, now, log } = deps;
  const { mediaId, result } = payload;

  const outcome = await db.transaction(async (tx) => {
    const [media] = await tx
      .select()
      .from(programMedia)
      .where(and(eq(programMedia.id, mediaId), eq(programMedia.kind, 'broadcast')))
      .for('update');
    if (media === undefined) throw new Error(`放送画質の行がない: ${mediaId}`);
    if (media.status === 'copied' && media.deletedAt === null) return 'duplicate' as const;

    const [program] = await tx.select().from(programs).where(eq(programs.id, media.programId));
    if (program === undefined) throw new Error(`番組がない: ${media.programId}`);
    const [channel] = await tx.select().from(channels).where(eq(channels.id, program.channelId));
    if (channel === undefined) throw new Error(`局がない: ${program.channelId}`);
    const rules = await loadEnabledRules(tx);
    const programInfo = {
      name: program.name,
      description: program.description,
      genres: programGenres(program.genres),
      searchText: program.searchText,
    };
    const retentionDays = resolveRetentionDays(rules, programInfo, {
      id: channel.id,
      retentionDays: channel.retentionDays,
    });
    // コピーした記録の確定した範囲で、長さと記録の始まり・終わりを書き直す（録画中の古い値を残さない）。
    // 範囲が届かなかったとき（全録から外した局のリングのコピー）は、行の値のまま
    const span =
      result.record === undefined
        ? undefined
        : {
            durationMs: result.record.durationMs,
            recordedFrom: new Date(result.record.startMs),
            recordedTo: new Date(result.record.startMs + result.record.durationMs),
            isPartial: isPartialRecord({
              recordStartMs: result.record.startMs,
              recordEndMs: result.record.startMs + result.record.durationMs,
              programStartMs: program.startAt.getTime(),
              programEndMs: program.endAt.getTime(),
              recording: false,
            }),
          };
    const base = span?.recordedTo ?? media.recordedTo ?? now();
    await tx
      .update(programMedia)
      .set({
        status: 'copied',
        storageId: result.storageId,
        path: result.path,
        dataPath: null,
        sizeBytes: result.sizeBytes,
        sha256: result.sha256,
        ...span,
        expiresAt: new Date(base.getTime() + retentionDays * DAY_MS),
        deletedAt: null,
        storeCopy: null,
        // 変換しない番組（DRのまま残す番組）は、受信の状態をコピーのときに数えた値で残す（変換する番組は変換の検査が書く）
        ...(result.errors === undefined
          ? {}
          : {
              sourceTei: result.errors.tei,
              sourceCcErrors: result.errors.ccErrors,
              sourceScrambled: result.errors.scrambled,
            }),
      })
      .where(eq(programMedia.id, mediaId));
    await tx
      .update(storages)
      .set({ usedBytes: sql`${storages.usedBytes} + ${result.sizeBytes}` })
      .where(eq(storages.id, result.storageId));
    await tx
      .update(jobs)
      .set({ state: 'completed', finishedAt: now(), metrics: result.metrics, error: null })
      .where(
        and(
          eq(jobs.mediaId, mediaId),
          eq(jobs.kind, 'keep_copy'),
          inArray(jobs.state, ['queued', 'active', 'completed']),
        ),
      );
    // DRのまま残す番組（dr_store）は変換の登録（registerConverted）を通らないので、「毎回残す」と自動で残すのルールは、
    // ここで当てる（残すのは1番組1行。残すとコピー済みなので、押した時点で完了になる）
    if (media.convertSkipReason === 'dr_store') {
      let seriesId = program.seriesId;
      if (program.seriesBasis === null)
        seriesId = (await ensureProgramSeries(tx, program.id))?.id ?? null;
      if (seriesId !== null) {
        const alwaysRules = await tx
          .select()
          .from(seriesRules)
          .where(and(eq(seriesRules.seriesId, seriesId), eq(seriesRules.alwaysKeep, true)))
          .orderBy(asc(seriesRules.createdAt), asc(seriesRules.userId));
        for (const rule of alwaysRules) {
          await insertKeepWithCopy(tx, { programId: program.id, userId: rule.userId });
        }
      }
      if (resolveAutoKeep(rules, { ...programInfo, endAt: program.endAt }, channel.id)) {
        await insertKeep(tx, program.id, null);
      }
    }
    await refreshKeepCopyStates(tx, [media.programId]);
    log.info(
      { mediaId, path: result.path, sizeBytes: result.sizeBytes },
      '放送画質のコピーを登録した',
    );
    return 'registered' as const;
  });
  // ストーリーボードは、DRをコピーしたときに、低い優先度で作る（storyboard.md §3）
  if (outcome === 'registered') {
    await enqueueStoryboard(deps, { mediaId, kind: 'broadcast', path: result.path });
  }
  return outcome;
}

/**
 * コピー済み（copied）の放送画質の行の大きさ・長さが、コピーしたファイルと食い違っていたら直す。
 *
 * 突き合わせはコピー済みの行を書き換えない（reconcile.tsのupsertBroadcast）が、食い違った行が残っていることがある。
 * リングは上書きが進むと古い記録の頭から削られて小さくなるので、mirakcの記録の値がコピー済みの行に入ると、
 * 行が「リングの1チャンク（約1分）」のような値になり、再生の全長が狂う。
 * そうした行を直す：archiveのファイルの大きさが行と違えば、ファイルの大きさを書き、長さは記録の始まりから終わりまでに合わせる
 * （記録の始まり・終わりは、最初に記録を見つけたときの値から変わらない）。
 * ファイルがない、または別のマシンにあって見えないときは触らない。storages.used_bytesは、登録のときにコピーの大きさを足してあるので動かさない。
 *
 * @param deps coordinatorの依存
 * @returns 直した行の数
 */
export async function repairCopiedMedia(deps: Pick<Deps, 'db' | 'log'>): Promise<number> {
  const { db, log } = deps;
  const rows = await db
    .select({ media: programMedia, program: programs })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .where(
      and(
        eq(programMedia.kind, 'broadcast'),
        eq(programMedia.status, 'copied'),
        isNull(programMedia.deletedAt),
        sql`${programMedia.path} is not null`,
      ),
    );
  let repaired = 0;
  for (const { media, program } of rows) {
    if (media.path === null) continue;
    let actual: number;
    try {
      const info = await stat(media.path);
      if (!info.isFile()) continue;
      actual = info.size;
    } catch {
      continue; // 見えない（別のマシン、消えた）。触らない
    }
    if (actual <= 0 || actual === media.sizeBytes) continue;

    const from = media.recordedFrom;
    const to = media.recordedTo;
    const span = from !== null && to !== null && to > from ? to.getTime() - from.getTime() : null;
    await db
      .update(programMedia)
      .set({
        sizeBytes: actual,
        ...(from === null || to === null || span === null
          ? {}
          : {
              durationMs: span,
              isPartial: isPartialRecord({
                recordStartMs: from.getTime(),
                recordEndMs: to.getTime(),
                programStartMs: program.startAt.getTime(),
                programEndMs: program.endAt.getTime(),
                recording: false,
              }),
            }),
      })
      .where(and(eq(programMedia.id, media.id), eq(programMedia.status, 'copied')));
    repaired += 1;
    log.warn(
      {
        mediaId: media.id,
        programId: media.programId,
        sizeBefore: media.sizeBytes,
        sizeAfter: actual,
        durationBeforeMs: media.durationMs,
        durationAfterMs: span ?? media.durationMs,
      },
      'コピー済みの放送画質の大きさ・長さを、コピーしたファイルに合わせて直した',
    );
  }
  return repaired;
}

const OPEN = ['queued', 'active'] as const;

/**
 * 番組のコピーの状態を、待ち（pending）と進行中（copying）のあいだで動かす（完了・失敗・残せなかった、は動かさない）。
 *
 * @param deps DB
 * @param programId 番組のID
 * @param to 新しい状態
 * @param percent 進み具合（0〜100）。分からなければnull
 */
async function moveCopyState(
  deps: Deps,
  programId: number,
  to: 'pending' | 'copying',
  percent: number | null,
): Promise<void> {
  await deps.db
    .update(keeps)
    .set({ broadcastCopy: to, broadcastCopyPercent: to === 'copying' ? (percent ?? 0) : null })
    .where(
      and(eq(keeps.programId, programId), inArray(keeps.broadcastCopy, ['pending', 'copying'])),
    );
}

/**
 * keep-copyジョブの進み具合をjobsに反映し、最終的な失敗を番組ごとのコピーの状態に反映する（変換のjobs-mirrorと同じ役割）。
 *
 * @param deps coordinatorの依存
 * @param connection QueueEventsに使うRedisの接続
 * @returns 購読を止める関数と、イベントを受け始める準備ができたら解決するPromise
 */
export function startKeepCopyMirror(
  deps: Deps,
  connection: Redis,
): { stop: () => Promise<void>; ready: Promise<void> } {
  const { db, log } = deps;
  const events = new QueueEvents(queueNames.keepCopy, { connection, prefix: BULL_PREFIX });
  const queue: Queue<KeepCopyPayload> = deps.queues.keepCopy;

  const guard = (what: string, run: () => Promise<void>) => {
    run().catch((error: unknown) => {
      log.error({ err: error }, `jobsに写せなかった（放送画質のコピー）：${what}`);
    });
  };

  events.on('active', ({ jobId }) => {
    guard('active', async () => {
      const job = await queue.getJob(jobId);
      if (job === undefined) return;
      await db
        .update(jobs)
        .set({ state: 'active', attempt: job.attemptsMade + 1, startedAt: deps.now() })
        .where(
          and(
            eq(jobs.mediaId, job.data.mediaId),
            eq(jobs.kind, 'keep_copy'),
            inArray(jobs.state, OPEN),
          ),
        );
      await setStoreCopy(deps, job.data.mediaId, 'copying');
      // 待ちから進行中へ（進み具合が先に届いていたら、0に戻さない）
      await deps.db
        .update(keeps)
        .set({ broadcastCopy: 'copying', broadcastCopyPercent: 0 })
        .where(and(eq(keeps.programId, job.data.programId), eq(keeps.broadcastCopy, 'pending')));
      log.info(
        { jobId, mediaId: job.data.mediaId, programId: job.data.programId },
        '放送画質のコピーが始まった',
      );
    });
  });

  // 進み具合（encoderが数秒に1回）をkeepsに反映する。画面が「…残しています（N %）」と出す
  events.on('progress', ({ jobId, data }) => {
    guard('progress', async () => {
      const percent = (data as { percent?: unknown } | null)?.percent;
      if (typeof percent !== 'number') return;
      const job = await queue.getJob(jobId);
      if (job === undefined) return;
      const rounded = Math.max(0, Math.min(100, Math.round(percent)));
      await moveCopyState(deps, job.data.programId, 'copying', rounded);
      // 残していない番組（DRのまま残す番組）は`keeps`の行がないので、処理の状況はジョブの記録から読む
      // （変換と同じ`{ progress: { percent } }`の形。docs/design/dr-store.md §16.2）
      await db
        .update(jobs)
        .set({ metrics: { progress: { percent: rounded, etaSec: null } } })
        .where(
          and(
            eq(jobs.mediaId, job.data.mediaId),
            eq(jobs.kind, 'keep_copy'),
            eq(jobs.state, 'active'),
          ),
        );
    });
  });

  events.on('completed', ({ jobId }) => {
    guard('completed', async () => {
      const job = await queue.getJob(jobId);
      if (job === undefined) return;
      // 放送画質の行をcopiedにするのはregistryの登録だけ。ここは履歴だけ
      await db
        .update(jobs)
        .set({ state: 'completed', finishedAt: deps.now() })
        .where(
          and(
            eq(jobs.mediaId, job.data.mediaId),
            eq(jobs.kind, 'keep_copy'),
            inArray(jobs.state, OPEN),
          ),
        );
    });
  });

  events.on('delayed', ({ jobId }) => {
    guard('delayed', async () => {
      const job = await queue.getJob(jobId);
      if (job === undefined) return;
      await db
        .update(jobs)
        .set({ state: 'queued' })
        .where(
          and(
            eq(jobs.mediaId, job.data.mediaId),
            eq(jobs.kind, 'keep_copy'),
            eq(jobs.state, 'active'),
          ),
        );
      // あとに回された（録画がまだ書かれている、空きがない）：進行中ではなく待ちに戻す
      await moveCopyState(deps, job.data.programId, 'pending', null);
      await setStoreCopy(deps, job.data.mediaId, 'pending');
    });
  });

  events.on('failed', ({ jobId, failedReason }) => {
    guard('failed', async () => {
      const job = await queue.getJob(jobId);
      if (job === undefined) return;
      await mirrorKeepCopyFailure(deps, job, failedReason);
    });
  });

  return {
    stop: () => events.close(),
    // イベントを受け始める準備ができたら解決する（テストが、始める前のイベントを取りこぼさないため）
    ready: events.waitUntilReady().then(() => undefined),
  };
}

/**
 * keep-copyジョブの失敗を反映する。再試行が残っていれば待ちに戻し、尽きていればコピーの状態を失敗にして通知する。
 * 放送画質がもう読めない失敗は、「残せなかった」にして通知する。
 *
 * @param deps coordinatorの依存
 * @param job 失敗したジョブ
 * @param reason 失敗の理由
 */
export async function mirrorKeepCopyFailure(
  deps: Deps,
  job: Job<KeepCopyPayload>,
  reason: string,
): Promise<void> {
  const { db, now, log } = deps;
  const { mediaId, programId } = job.data;
  const final = (await job.getState()) === 'failed';
  if (!final) {
    log.warn(
      { jobId: job.id, mediaId, programId, attempt: job.attemptsMade, reason },
      '放送画質のコピーが失敗した。再試行を待つ',
    );
    await db
      .update(jobs)
      .set({ state: 'queued', attempt: job.attemptsMade, error: reason })
      .where(and(eq(jobs.mediaId, mediaId), eq(jobs.kind, 'keep_copy'), inArray(jobs.state, OPEN)));
    await moveCopyState(deps, programId, 'pending', null);
    await setStoreCopy(deps, mediaId, 'pending');
    return;
  }

  await db
    .update(jobs)
    .set({ state: 'failed', attempt: job.attemptsMade, error: reason, finishedAt: now() })
    .where(and(eq(jobs.mediaId, mediaId), eq(jobs.kind, 'keep_copy'), inArray(jobs.state, OPEN)));

  if (reason.includes(KEEP_COPY_GONE)) {
    // 記録がリングから消えていた：もう読めないので、上書き済みにして、番組の状態を「残せなかった」に変える
    await db
      .update(programMedia)
      .set({ status: 'overwritten' })
      .where(
        and(
          eq(programMedia.id, mediaId),
          inArray(programMedia.status, ['recording', 'available', 'detached']),
        ),
      );
    await setStoreCopy(deps, mediaId, 'missed');
    await noteStoreFailure(deps, mediaId, 'missed');
    await notifyKeepCopyChanges(deps, await refreshKeepCopyStates(db, [programId]));
    if ((await fallbackOnlyMedia(deps, mediaId)) !== null) {
      await notifyFallbackMissed(deps, mediaId, programId);
    }
    log.warn({ mediaId, programId }, '放送画質をコピーする前に上書きされた');
    return;
  }

  await db
    .update(keeps)
    .set({ broadcastCopy: 'failed' })
    .where(and(eq(keeps.programId, programId), eq(keeps.broadcastCopy, 'pending')));
  await setStoreCopy(deps, mediaId, 'failed');
  // 残した番組でなければ、DRのまま残す番組は局ごとに束ねて知らせる（次の突き合わせ）
  const [kept] = await db
    .select({ programId: keeps.programId })
    .from(keeps)
    .where(eq(keeps.programId, programId));
  if (kept === undefined) {
    log.error({ mediaId, programId, reason }, 'DR（放送画質）を残すコピーが規定回数失敗した');
    await noteStoreFailure(deps, mediaId, 'failed');
    const fallback = await fallbackOnlyMedia(deps, mediaId);
    if (fallback !== null) {
      const deadline = deadlineOf(fallback);
      const remainingMs = deadline === null ? 0 : deadline.getTime() - now().getTime();
      await raiseNotification(deps, {
        kind: 'fallback_copy_failed',
        severity: 'error',
        message: fallbackCopyFailedMessage(
          await programNameOf(deps, programId),
          remainingMs > 0 ? Math.ceil(remainingMs / 3_600_000) : null,
        ),
        payload: { mediaId, programId, reason, attempts: job.attemptsMade },
        dedupeKey: `fallback_copy_failed:${mediaId}`,
        once: true,
      });
    }
    return;
  }
  const [row] = await db
    .select({ name: programs.name, channelName: channels.name })
    .from(programs)
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .where(eq(programs.id, programId));
  await raiseNotification(deps, {
    kind: 'keep_copy_failed',
    severity: 'error',
    message: `${row?.channelName ?? ''}「${row?.name ?? programId}」のDR（放送画質）を残すことができませんでした。変換済みの番組は残っていますが、DR（放送画質）は上書きされると失われます。`,
    payload: { mediaId, programId, reason, attempts: job.attemptsMade },
    dedupeKey: `keep_copy_failed:${mediaId}`,
    once: true,
  });
  log.error({ mediaId, programId, reason }, '放送画質のコピーが規定回数失敗した');
}

/** 書きかけのファイル（`*.partial`）が、これより古ければ、落ちたときの残りとみなして削除する */
const STALE_PARTIAL_MS = DAY_MS;

/**
 * 落ちたなどで残った、古い書きかけのファイルを削除する（維持の時刻に1回）。放送画質のコピー（`-broadcast.ts.partial`）、
 * 変換の結果の移動（`.ts.partial`など）、解き直したDRの置き換え（`.decoded.partial`）が残す。
 * 消せるのは、保存先とMIRUNE_ARCHIVE_ROOTの両方の下にある、`.partial`で終わる通常ファイルのみ
 * （自動削除と同じ確かめ方。`removeFileInside`）。
 *
 * @param deps DB、ロガー、現在時刻、archiveのルート
 * @returns 削除した数
 */
export async function sweepStalePartialCopies(
  deps: Pick<Deps, 'db' | 'log' | 'now' | 'archiveRoot'>,
): Promise<number> {
  const rows = await deps.db
    .select()
    .from(storages)
    .where(and(eq(storages.kind, 'archive'), eq(storages.enabled, true)));
  let removed = 0;
  for (const storage of rows) {
    let entries: Dirent[];
    try {
      entries = await readdir(storage.path, { recursive: true, withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.partial')) continue;
      const file = join(entry.parentPath, entry.name);
      try {
        const age = deps.now().getTime() - (await stat(file)).mtimeMs;
        if (age < STALE_PARTIAL_MS) continue;
        if ((await removeFileInside([storage.path, deps.archiveRoot], file)) === 'removed') {
          removed += 1;
          deps.log.info({ file }, '古い書きかけのファイルを削除した');
        }
      } catch (error) {
        deps.log.warn({ err: error, file }, '古い書きかけのファイルを削除できなかった');
      }
    }
  }
  return removed;
}
