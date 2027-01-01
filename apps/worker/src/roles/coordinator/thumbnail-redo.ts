/**
 * 変換済みのサムネイルの取り直し。
 *
 * 変換のときのサムネイルはCM解析の結果を持たない（CM解析は変換のあとに終わることが多い）ので、CM解析の結果がそろった時点で、
 * CMを避けた位置から取り直す。取り直しのジョブ（`converted-thumbnail`）をcm-originキューに積むのがここ、
 * 取るのはencoder、行への登録（`register-thumbnail`）はregistryキューのペイロード（`registryPayloadSchema`、`@mirune/shared/queue`）
 * を受けて、ここ（`handleThumbnailRegistry`）が行う。取り直しのきっかけは、CM解析と変換の終わり、管理コマンド（`request-thumbnails`）。
 * ジョブIDに積んだ時刻を含めるので、取り直しは何度でも積める。積めなかった番組は警告のログを出して飛ばし、次のきっかけで取り直す。
 * 登録は、行が空のときだけ書くので、同じペイロードを再び受けても結果は変わらない（冪等）。
 *
 * DR（放送画質）のまま残す設定（store.mode = dr）では、変換のときのサムネイルがないので、保存先にコピーしたDR（copied）と
 * 予約で録ったDR（recorded）のファイルから作る（`broadcast-thumbnail`。突き合わせのたびに`enqueueBroadcastThumbnails`が積む）。
 *
 * @see docs/design/thumbnails.md §3
 * @see docs/design/dr-store.md §4
 * @module
 */
import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { cmAnalyses, programMedia, programs, readSetting } from '@mirune/shared/db';
import type { RegistryPayload } from '@mirune/shared/queue';
import { jobIds } from '@mirune/shared/queue';
import type { Deps } from './deps';
import { cmOf } from './telop';

/** registryキューのペイロードのうち、サムネイルに関するもの */
type ThumbnailRegistryPayload = Extract<
  RegistryPayload,
  { kind: 'register-thumbnail' | 'request-thumbnails' }
>;

/**
 * registryキューのペイロードが、サムネイルに関するものかを判定する。
 *
 * @param payload registryキューのペイロード
 * @returns サムネイルの登録または取り直しの要求なら`true`
 */
export const isThumbnailRegistryPayload = (
  payload: RegistryPayload,
): payload is ThumbnailRegistryPayload =>
  payload.kind === 'register-thumbnail' || payload.kind === 'request-thumbnails';

/** 取り直す変換済みの絞り込み。`channelId`・`mediaId`がともに`null`か省略なら、条件に合うすべて */
export interface ThumbnailRedoFilter {
  /** 取り直す局のID。`null`か省略なら局で絞らない */
  channelId?: number | null;
  /** 取り直す実体（`program_media`）のID。`null`か省略なら実体で絞らない */
  mediaId?: number | null;
  /** trueなら、CMの解析が使えるものだけ取り直す（変換・CM解析の終わりのきっかけ）。falseなら解析がなくても取り直す（管理コマンド） */
  requireCm: boolean;
}

/**
 * 条件に合う変換済みの取り直しを、cm-originキューに積む。
 *
 * @param deps coordinatorの依存
 * @param filter 取り直す変換済みの絞り込み
 * @returns 積んだ数
 */
export async function enqueueThumbnailRedo(
  deps: Deps,
  filter: ThumbnailRedoFilter,
): Promise<number> {
  const rows = await deps.db
    .select({
      id: programMedia.id,
      recordingId: programMedia.recordingId,
      path: programMedia.path,
      durationMs: programMedia.durationMs,
      recordedFrom: programMedia.recordedFrom,
      programStartAt: programs.startAt,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .where(
      and(
        eq(programMedia.kind, 'converted'),
        eq(programMedia.status, 'ready'),
        isNull(programMedia.deletedAt),
        isNotNull(programMedia.path),
        filter.mediaId == null ? undefined : eq(programMedia.id, filter.mediaId),
        filter.channelId == null ? undefined : eq(programs.channelId, filter.channelId),
      ),
    )
    .orderBy(asc(programMedia.id));
  let queued = 0;
  for (const row of rows) {
    if (!row.path?.endsWith('.ts')) continue;
    try {
      const cm = await cmOf(deps, row.recordingId);
      if (cm === null && filter.requireCm) continue;
      const payload = {
        kind: 'converted-thumbnail' as const,
        mediaId: row.id,
        path: row.path,
        thumbnailPath: row.path.replace(/\.ts$/, '.jpg'),
        durationMs: row.durationMs !== null && row.durationMs > 0 ? row.durationMs : null,
        // 休止明けの番組：録画の頭が番組の始まりより前なら、その分は番組の前
        leadMs:
          row.recordedFrom === null
            ? 0
            : Math.max(0, row.programStartAt.getTime() - row.recordedFrom.getTime()),
        cm:
          cm === null
            ? null
            : {
                originPts: cm.originPts,
                segments: cm.ranges.map(([startMs, endMs]) => ({ startMs, endMs })),
              },
      };
      await deps.queues.cmOrigin.add(payload.kind, payload, {
        jobId: jobIds.convertedThumbnail(row.id, deps.now().getTime()),
      });
      queued += 1;
    } catch (error) {
      deps.log.warn({ err: error, mediaId: row.id }, 'サムネイルの取り直しを積めなかった');
    }
  }
  return queued;
}

/** 1回の突き合わせで積むDR（放送画質）のサムネイルの上限（切り替えの直後に多くたまっていても、少しずつ積む） */
export const BROADCAST_THUMBNAIL_BATCH = 50;
/** CM解析の結果を待つ長さ（放送の終わりから。過ぎたら解析なしの位置で作る） */
export const BROADCAST_THUMBNAIL_CM_WAIT_MS = 6 * 3_600_000;

/**
 * DR（放送画質）のまま残す設定のとき、サムネイルのないDRのファイル（保存先にコピーしたものと予約で録ったもの）の
 * サムネイルを作るジョブを積む。同じ番組に変換済みのサムネイルがあれば積まない（web はそちらを出す）。
 * CM解析が順番待ち・処理中の録画は、放送の終わりから6時間まで待ち、本編の区間から取る。
 * ジョブIDはDRの行ごとに1つなので、終わった・失敗したジョブが残る間（1日）は積み直さない。
 *
 * @param deps coordinatorの依存
 * @param now 現在時刻（ミリ秒）。既定は`deps.now()`
 * @returns 積んだ数
 * @see docs/design/dr-store.md §4
 */
export async function enqueueBroadcastThumbnails(
  deps: Deps,
  now: number = deps.now().getTime(),
): Promise<number> {
  if ((await readSetting(deps.db, 'store.mode')) !== 'dr') return 0;
  const rows = await deps.db
    .select({
      id: programMedia.id,
      recordingId: programMedia.recordingId,
      path: programMedia.path,
      durationMs: programMedia.durationMs,
      recordedFrom: programMedia.recordedFrom,
      programStartAt: programs.startAt,
      programEndAt: programs.endAt,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .where(
      and(
        eq(programMedia.kind, 'broadcast'),
        inArray(programMedia.status, ['copied', 'recorded']),
        isNull(programMedia.deletedAt),
        isNotNull(programMedia.path),
        isNull(programMedia.thumbnailPath),
        sql`not exists (select 1 from program_media c where c.program_id = ${programMedia.programId}
          and c.kind = 'converted' and c.status = 'ready' and c.deleted_at is null
          and c.thumbnail_path is not null)`,
      ),
    )
    .orderBy(sql`${programs.endAt} desc`)
    .limit(BROADCAST_THUMBNAIL_BATCH);
  let queued = 0;
  for (const row of rows) {
    if (!row.path?.endsWith('.ts')) continue;
    try {
      // CM解析が終わっていなければ待つ（放送の終わりから6時間まで）
      if (now - row.programEndAt.getTime() < BROADCAST_THUMBNAIL_CM_WAIT_MS) {
        const [pending] = await deps.db
          .select({ id: cmAnalyses.id })
          .from(cmAnalyses)
          .where(
            and(
              eq(cmAnalyses.recordingId, row.recordingId),
              inArray(cmAnalyses.status, ['queued', 'running']),
            ),
          )
          .limit(1);
        if (pending !== undefined) continue;
      }
      const cm = await cmOf(deps, row.recordingId);
      const payload = {
        kind: 'broadcast-thumbnail' as const,
        mediaId: row.id,
        path: row.path,
        thumbnailPath: row.path.replace(/\.ts$/, '.jpg'),
        durationMs: row.durationMs !== null && row.durationMs > 0 ? row.durationMs : null,
        leadMs:
          row.recordedFrom === null
            ? 0
            : Math.max(0, row.programStartAt.getTime() - row.recordedFrom.getTime()),
        cm:
          cm === null
            ? null
            : {
                originPts: cm.originPts,
                segments: cm.ranges.map(([startMs, endMs]) => ({ startMs, endMs })),
              },
      };
      await deps.queues.cmOrigin.add(payload.kind, payload, {
        jobId: jobIds.broadcastThumbnail(row.id),
      });
      queued += 1;
    } catch (error) {
      deps.log.warn({ err: error, mediaId: row.id }, 'DR（放送画質）のサムネイルを積めなかった');
    }
  }
  return queued;
}

/**
 * 変換・CM解析の終わりのきっかけで取り直しを積む。取り直しの失敗で、登録の処理を失敗にしない。
 *
 * @param deps coordinatorの依存
 * @param filter 取り直す変換済みの絞り込み
 */
export async function enqueueThumbnailRedoQuietly(
  deps: Deps,
  filter: ThumbnailRedoFilter,
): Promise<void> {
  await enqueueThumbnailRedo(deps, filter).catch((error: unknown) => {
    deps.log.warn({ err: error }, 'サムネイルの取り直しを積めなかった');
  });
}

/**
 * registryキューのサムネイルに関するペイロードを処理する。
 *
 * @param deps coordinatorの依存
 * @param payload `request-thumbnails`（取り直しの要求）か`register-thumbnail`（取り直したサムネイルの登録）
 * @returns 取り直しを積んだときは`queued:<数>`。登録したときは`registered`、すでに登録済みで変えなかったときは`unchanged`
 */
export async function handleThumbnailRegistry(
  deps: Deps,
  payload: ThumbnailRegistryPayload,
): Promise<string> {
  if (payload.kind === 'request-thumbnails') {
    const queued = await enqueueThumbnailRedo(deps, {
      channelId: payload.channelId,
      mediaId: payload.mediaId,
      requireCm: false,
    });
    deps.log.info(
      { queued, channelId: payload.channelId, mediaId: payload.mediaId },
      'サムネイルの取り直しを積んだ',
    );
    return `queued:${queued}`;
  }
  // ファイルは同じ場所に置き直してある。行が空だった（変換のときに取れなかった）ときだけ書く。
  // DR（放送画質）は、ファイルのある行（copied・recorded）で、ファイルの隣のパスのときだけ書く（消したあとに届いても書かない）
  const updated = await deps.db
    .update(programMedia)
    .set({ thumbnailPath: payload.thumbnailPath })
    .where(
      and(
        eq(programMedia.id, payload.mediaId),
        isNull(programMedia.thumbnailPath),
        isNull(programMedia.deletedAt),
        sql`(${programMedia.kind} = 'converted' or (${programMedia.kind} = 'broadcast'
          and ${programMedia.status} in ('copied', 'recorded')
          and ${programMedia.path} is not null
          and regexp_replace(${programMedia.path}, '\\.ts$', '.jpg') = ${payload.thumbnailPath}))`,
      ),
    )
    .returning({ id: programMedia.id });
  return updated.length > 0 ? 'registered' : 'unchanged';
}
