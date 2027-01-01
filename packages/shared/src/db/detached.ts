/**
 * 全録から外した局の放送画質（detached）の問い合わせ。
 *
 * 局ごとの残っている量と削除する時期、リングを元にした変換・コピーを待っている番組を、画面と管理コマンドが読む。
 *
 * @see docs/design/retention.md §7
 * @module
 */
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { type RingWait, ringWaitOf } from '../domain/detached';
import type { Database } from './client';
import type { Queryable } from './keep-copy';
import { channels, keeps, programMedia, recordings } from './schema';
import { readSetting } from './settings';

/** 全録から外した局の放送画質。局ごとの、残っている量と削除する時期 */
export interface DetachedRing {
  /** channelsのid */
  channelId: number;
  /** 局の名前 */
  channelName: string;
  /** mirakcのサービスID */
  serviceId: number;
  /** 再生できる番組の数 */
  programs: number;
  /** 残っている放送画質の合計の大きさ（バイト） */
  bytes: number;
  /** 外した時刻（最も早いもの）。ないときはnull */
  detachedAt: Date | null;
  /** 削除する時期（最も早いもの）。決まっていないときはnull */
  expiresAt: Date | null;
  /** リングを元にした変換・コピーを待っている番組の数。待っている間は削除できない */
  waiting: RingWaitCounts;
}

/** リングを元にした処理を待っている番組の数 */
export interface RingWaitCounts {
  /** 変換を待っている番組の数 */
  convert: number;
  /** コピーを待っている番組の数（変換も待っている番組は含めない） */
  copy: number;
}

/** 外した局のリングを元にした処理を待っている番組1件。pathはリングのts-file */
export interface RingWaitRow extends RingWait {
  /** mirakcのサービスID。recorderの名前から読めないときはnull */
  serviceId: number | null;
  /** リングのts-fileのパス */
  path: string | null;
  /** 番組のid */
  programId: number;
}

/**
 * 外した局のリング（detachedの放送画質）を元にした、まだ済んでいない変換・コピーを待っている番組。
 * serviceIdで局に、tsFileでリングの1組に絞る。待ちの決め方は`ringWaitOf`。
 *
 * @param db 問い合わせ先のDB
 * @param filter 絞り込み。`serviceId`は局、`tsFile`はリングのts-fileのパス
 * @returns 待っている番組
 */
export async function listRingWaits(
  db: Queryable,
  filter: { serviceId?: number | null; tsFile?: string } = {},
): Promise<RingWaitRow[]> {
  const converted = alias(programMedia, 'converted');
  const rows = await db
    .select({
      recorder: recordings.mirakcRecorder,
      path: programMedia.path,
      programId: programMedia.programId,
      convertSkipReason: programMedia.convertSkipReason,
      storeCopy: programMedia.storeCopy,
      fallbackCopyAt: programMedia.fallbackCopyAt,
      convertStatus: converted.status,
      convertError: sql<
        string | null
      >`(select j.error from jobs as j where j.media_id = ${converted.id} and j.kind = 'convert' order by j.created_at desc, j.id desc limit 1)`,
      keepBroadcast: keeps.keepBroadcast,
      broadcastCopy: keeps.broadcastCopy,
    })
    .from(programMedia)
    .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
    .leftJoin(
      converted,
      and(eq(converted.kind, 'converted'), eq(converted.recordingId, programMedia.recordingId)),
    )
    .leftJoin(keeps, eq(keeps.programId, programMedia.programId))
    .where(
      and(
        eq(programMedia.kind, 'broadcast'),
        eq(programMedia.status, 'detached'),
        isNull(programMedia.deletedAt),
        filter.serviceId == null
          ? undefined
          : eq(recordings.mirakcRecorder, `ch_${filter.serviceId}`),
        filter.tsFile === undefined ? undefined : eq(programMedia.path, filter.tsFile),
      ),
    );
  if (rows.length === 0) return [];
  const storeModeDr = (await readSetting(db, 'store.mode')) === 'dr';
  const waits: RingWaitRow[] = [];
  for (const row of rows) {
    const wait = ringWaitOf({
      convertStatus: row.convertStatus,
      convertError: row.convertError,
      convertSkipReason: row.convertSkipReason,
      storeCopy: row.storeCopy,
      fallbackCopy: row.fallbackCopyAt !== null,
      storeModeDr,
      keep:
        row.keepBroadcast === null
          ? null
          : { keepBroadcast: row.keepBroadcast, broadcastCopy: row.broadcastCopy },
    });
    if (!wait.convert && !wait.copy) continue;
    const match = row.recorder === null ? null : /^ch_(\d{1,12})$/.exec(row.recorder);
    waits.push({
      serviceId: match?.[1] === undefined ? null : Number(match[1]),
      path: row.path,
      programId: row.programId,
      ...wait,
    });
  }
  return waits;
}

/**
 * 待っている番組の数を数える。同じ番組が変換とコピーの両方に当たれば、変換に数える。
 *
 * @param waits {@link listRingWaits}の結果
 * @returns 変換とコピーを待っている番組の数
 */
export function countRingWaits(waits: readonly RingWaitRow[]): RingWaitCounts {
  const convertPrograms = new Set(waits.filter((w) => w.convert).map((w) => w.programId));
  const copyPrograms = new Set(
    waits.filter((w) => !convertPrograms.has(w.programId)).map((w) => w.programId),
  );
  return { convert: convertPrograms.size, copy: copyPrograms.size };
}

/**
 * 全録から外した局で、いま再生できる放送画質が残っているものの一覧を返す。画面と管理コマンドが使う。
 *
 * @param db 問い合わせ先のDB
 * @returns 局ごとの一覧（局の並び順）
 */
export async function listDetachedRings(db: Database): Promise<DetachedRing[]> {
  const rows = await db
    .select({
      channelId: channels.id,
      channelName: channels.name,
      serviceId: channels.mirakcServiceId,
      programs: sql<number>`count(distinct ${programMedia.programId})::int`,
      bytes: sql<string>`coalesce(sum(${programMedia.sizeBytes}), 0)::text`,
      detachedAt: sql<Date | null>`min(${programMedia.detachedAt})`,
      expiresAt: sql<Date | null>`min(${programMedia.expiresAt})`,
    })
    .from(programMedia)
    .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
    .innerJoin(
      channels,
      eq(
        channels.mirakcServiceId,
        sql`cast(substring(${recordings.mirakcRecorder} from '^ch_([0-9]+)$') as bigint)`,
      ),
    )
    .where(
      and(
        eq(programMedia.kind, 'broadcast'),
        eq(programMedia.status, 'detached'),
        isNull(programMedia.deletedAt),
      ),
    )
    .groupBy(channels.id)
    .orderBy(asc(channels.sortOrder), asc(channels.id));
  const waits = rows.length === 0 ? [] : await listRingWaits(db);
  return rows.map((row) => ({
    ...row,
    waiting: countRingWaits(waits.filter((wait) => wait.serviceId === row.serviceId)),
    bytes: Number(row.bytes),
    detachedAt: row.detachedAt === null ? null : new Date(row.detachedAt),
    expiresAt: row.expiresAt === null ? null : new Date(row.expiresAt),
  }));
}
