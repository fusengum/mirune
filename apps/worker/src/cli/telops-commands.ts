/**
 * テロップの読み取りの状況・設定・積み直しの管理コマンド。文字起こし（transcripts-commands.ts）と同じ作り。
 *
 * @example
 * ```sh
 * mirune admin telops status
 * mirune admin telops set --enabled on --genres 0,1,7
 * mirune admin telops requeue --failed
 * ```
 * @see docs/design/transcript-search.md §8.6
 * @module
 */
import { eq, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import {
  type Database,
  programs,
  readTelopSettings,
  recordingTelops,
  recordings,
  writeSetting,
} from '@mirune/shared/db';
import { normalizeTelopGenres } from '@mirune/shared/domain';
import { readTelopStatuses, redisKeys, telopBacklogSchema } from '@mirune/shared/queue';

/** `telops`コマンドの実行に使うもの */
export interface TelopsContext {
  /** DB接続 */
  db: Database;
  /** 1行を標準出力へ出す関数 */
  print: (line: string) => void;
  /** なければ、encoderの状況と待ちの数は出さない（REDIS_URLがない） */
  redis?: Pick<Redis, 'scan' | 'get'>;
  /** 突き合わせのシグナル（coordinatorが5分ごとの定期より早く動く）。なければ次の定期を待つ */
  signalReconcile?: () => Promise<void>;
}

/**
 * ミリ秒を`分秒`の形にする。
 *
 * @param ms - ミリ秒
 * @returns `○分○○秒`の文字列
 */
const minutes = (ms: number): string => {
  const total = Math.floor(ms / 1000);
  return `${Math.floor(total / 60)}分${String(total % 60).padStart(2, '0')}秒`;
};

/**
 * テロップの読み取りの状況を出力する。読むだけ。
 *
 * @param ctx - 実行に使うもの
 */
export async function telopsStatus(ctx: TelopsContext): Promise<void> {
  const { db, print } = ctx;
  const settings = await readTelopSettings(db);
  print(
    `テロップの読み取り：${settings.enabled ? 'オン' : 'オフ'}、ジャンル ${settings.genres.join(',')}`,
  );

  if (ctx.redis === undefined) {
    print('テロップを受けるencoder：不明（REDIS_URLがない）');
  } else {
    const statuses = await readTelopStatuses(ctx.redis);
    if (statuses.length === 0) print('テロップを受けるencoder：なし（鍵がない）');
    for (const { worker, status } of statuses) {
      const now =
        status.current === null
          ? ''
          : ` 読み取り中 録画${status.current.recordingId} ${minutes(status.current.doneMs)}/${minutes(status.current.totalMs)}`;
      const blocked = status.blocked === null ? '' : ` 止まっている理由 ${status.blocked}`;
      print(`  ${worker}：${status.state} provider=${status.provider ?? '-'}${now}${blocked}`);
    }
    const raw = await ctx.redis.get(redisKeys.telopsBacklog);
    const backlog = raw === null ? null : telopBacklogSchema.safeParse(JSON.parse(raw));
    print(
      backlog?.success === true
        ? `待っている録画：${backlog.data.count}（突き合わせのたびに更新）`
        : '待っている録画：不明（まだ数えていない）',
    );
  }

  const counts = await db
    .select({ status: recordingTelops.status, count: sql<number>`count(*)::int` })
    .from(recordingTelops)
    .groupBy(recordingTelops.status);
  const count = (status: string) => counts.find((row) => row.status === status)?.count ?? 0;
  print(
    `録画の状態：待ち ${count('queued')}、済み ${count('done')}、映像なし ${count('none')}、失敗 ${count('failed')}`,
  );
  const partial = await db
    .select({
      recordingId: recordingTelops.recordingId,
      progressMs: recordingTelops.progressMs,
      durationMs: programs.durationMs,
      name: programs.name,
    })
    .from(recordingTelops)
    .innerJoin(recordings, eq(recordings.id, recordingTelops.recordingId))
    .innerJoin(programs, eq(programs.id, recordings.programId))
    .where(sql`${recordingTelops.status} = 'queued' and ${recordingTelops.progressMs} > 0`);
  for (const row of partial) {
    print(
      `途中：録画${row.recordingId} ${row.name} ${minutes(row.progressMs)}/${minutes(row.durationMs)}`,
    );
  }
}

/**
 * テロップの読み取りのオン・オフと、対象のジャンルを書き、突き合わせのシグナルを出す。
 *
 * @param ctx - 実行に使うもの
 * @param command - 変更の内容。nullの項目は変えない
 */
export async function telopsSet(
  ctx: TelopsContext,
  command: { enabled: boolean | null; genres: number[] | null },
): Promise<void> {
  const { db, print } = ctx;
  if (command.enabled !== null) {
    await writeSetting(db, 'telops.enabled', command.enabled);
    print(
      command.enabled
        ? 'テロップの読み取りをオンにした。新しい番組から読む'
        : 'テロップの読み取りをオフにした。新しくは読まない（読み取り済みは残る）',
    );
  }
  if (command.genres !== null) {
    const genres = normalizeTelopGenres(command.genres);
    await writeSetting(db, 'telops.genres', genres);
    print(`対象のジャンルを ${genres.join(',')} にした。外したジャンルのテロップは消える`);
  }
  await ctx.signalReconcile?.();
}

/**
 * 手順のバージョンを古いものにして、次の突き合わせで、attemptを進めて積み直す（待ちの2件の決まりに従う）。
 *
 * @param ctx - 実行に使うもの
 * @param command - 対象の録画。`recordingId`がnullなら、失敗した録画すべて
 */
export async function telopsRequeue(
  ctx: TelopsContext,
  command: { recordingId: number | null },
): Promise<void> {
  const { db, print } = ctx;
  const where =
    command.recordingId === null
      ? eq(recordingTelops.status, 'failed')
      : sql`${recordingTelops.recordingId} = ${command.recordingId} and ${recordingTelops.status} <> 'queued'`;
  const updated = await db
    .update(recordingTelops)
    .set({ methodVersion: 0 })
    .where(where)
    .returning({ recordingId: recordingTelops.recordingId });
  print(
    updated.length === 0
      ? '読み直す録画がない（待ち・実行中のものは対象外）'
      : `${updated.length}本を読み直す。次の突き合わせ（5分以内）で積む`,
  );
  if (updated.length > 0) await ctx.signalReconcile?.();
}
