/**
 * 自動削除（retentionキュー）。
 *
 * ペイロードは`retentionPayloadSchema`（`@mirune/shared/queue`）の`maintenance`（維持の時刻に1回）と`capacity`（空き容量の定期の確認）。
 * 積むのは、coordinatorの定期の処理（リピートジョブ）で、管理コマンドと設定画面は`purge-detached`・`delete-reserved`を積む。
 * 実行中は排他ロック（`redisKeys.retentionLock`）を取り、取れなければその回を飛ばす。削除は何度やり直しても同じ結果になる（冪等）。
 * 消せなかった番組は、同じ回の中で除いて判定し直し（最大3回）、それでも残れば通知して、次の回で再び判定する。
 *
 * 判定（shared/domainのplanRetention、副作用なし）と実行（このファイル）を分ける。実行の安全策：
 * - 消すのはarchiveの保存先にあるファイルだけ：変換版（kind = 'converted'）と、archiveにコピーした放送画質
 *   （kind = 'broadcast'、status = 'copied'）。リングのファイルには触らない（外した局のリングの削除はdetached.tsで、
 *   orphan/ の下の、時刻のマーカーのついたリングのファイルのみ）
 * - 消す直前に、トランザクションの中で変換版の行をFOR UPDATEで押さえ、keepsを読み直す
 *   （判定のあとに残した番組は消さない。残す側も同じ行を押さえるので、どちらかが先に終わる）
 * - ファイルは保存先とMIRUNE_ARCHIVE_ROOTの両方の下の通常ファイルで、シンボリックリンクで外へ出ないものだけ
 * - 行を先に更新し、ファイルを最後に消す。途中で止まっても、やり直すと同じ結果になる（ファイルがなければ成功扱い）
 * - program_mediaの行は消さず、expired（保持期間）かdeleted（空き容量のため）にして残す
 *
 * @see docs/design/retention.md
 * @see docs/design/skeleton.md §4.5
 * @module
 */
import { stat, statfs } from 'node:fs/promises';
import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  type Database,
  channels,
  keeps,
  programMedia,
  programs,
  readSetting,
  recordings,
  storages,
} from '@mirune/shared/db';
import {
  OVERWRITE_WARN_WITHIN_MS,
  type RetentionAction,
  type RetentionMedia,
  type RetentionPlan,
  SCRAMBLED_BACKUP_SUFFIX,
  isManuallyDeletableOrigin,
  isOverwriteRisk,
  planRetention,
  resolveRetentionDays,
} from '@mirune/shared/domain';
import { redisKeys } from '@mirune/shared/queue';
import { PathRejected, removeFileInside } from '../../adapters/storage';
import { removeStoryboardFiles } from '../../adapters/storyboard-files';
import { sweepUnplayableCaptions } from './caption-extract';
import { DAY_MS, type Deps } from './deps';
import { keepRenewing, tryAcquireLock } from './lock';
import { raiseNotification } from './notify';
import {
  lowSpaceMessage,
  lowSpaceShortfallMessage,
  overwriteRiskMessage,
  pathRejectedMessage,
} from './notify-messages';
import { type PurgeSummary, purgeDetached } from './detached';
import { sweepStalePartialCopies } from './keep-copy';
import { pruneRecordingEvents } from './recording-events';
import { runHousekeeping } from './housekeeping';
import { applyAlwaysKeeps, applyAutoKeeps, loadEnabledRules, programGenres } from './rules';

/**
 * 維持の時刻をcron式にする。`04:30`は`30 4 * * *`になる（日本時間で数える）。
 *
 * @param time `HH:MM`形式の時刻
 * @returns cron式
 * @example
 * maintenanceCron('04:30'); // '30 4 * * *'
 */
export function maintenanceCron(time: string): string {
  const [hour = '4', minute = '0'] = time.split(':');
  return `${Number(minute)} ${Number(hour)} * * *`;
}

/** 自動削除の実行の種類。`maintenance`は維持の時刻の1回、`capacity`は空き容量の定期の確認 */
export type RetentionMode = 'maintenance' | 'capacity';

/** 変換済みの保存先（archive）の容量 */
export interface Capacity {
  /** 空き容量（バイト） */
  freeBytes: number;
  /** 全体の大きさ（バイト） */
  totalBytes: number;
}

/** 容量の測定の結果 */
export interface CapacityMeasurement {
  /** 容量。測れなかったときは`null` */
  capacity: Capacity | null;
  /** どこから得た値か。assumedは管理コマンドで空きの割合を仮定したとき */
  source: 'filesystem' | 'database' | 'assumed' | 'unavailable';
}

/** 自動削除の設定 */
export interface RetentionSettings {
  /** 自動削除を動かすか。`false`なら判定だけして消さない */
  enabled: boolean;
  /** 空きがこの割合（%）を下回ったら、空き容量のための削除をする */
  thresholdPercent: number;
  /** 1回の実行で消す上限（本数） */
  maxDeletes: number;
}

/**
 * 自動削除の設定を読む。
 *
 * @param db DB
 * @returns 自動削除の設定
 */
export async function loadRetentionSettings(db: Database): Promise<RetentionSettings> {
  const [enabled, thresholdPercent, maxDeletes] = await Promise.all([
    readSetting(db, 'retention.enabled'),
    readSetting(db, 'storage.free_threshold_percent'),
    readSetting(db, 'retention.max_deletes_per_run'),
  ]);
  return { enabled, thresholdPercent, maxDeletes };
}

/** 変換が進行中の状態 */
const CONVERT_IN_PROGRESS = ['queued', 'extracting', 'encoding', 'verifying'] as const;

/** 削除の判定に渡す実体と、削除の実行や通知に使う情報 */
export interface RetentionCandidate extends RetentionMedia {
  /** 番組名（通知の文に出す） */
  programName: string;
  /** 局名（通知の文に出す） */
  channelName: string;
  /** 保存先のID。`null`はファイルがない */
  storageId: number | null;
  /** 保存先の中のファイルのパス。`null`はファイルがない */
  path: string | null;
  /** サムネイルのパス。`null`なら本体のパスから決める */
  thumbnailPath: string | null;
}

/**
 * 消す候補になりうる実体と、保存されているか：変換版（`ready`でファイルのあるもの）と、
 * archiveにコピーした放送画質（`copied`。残すのをやめたあとに、変換版と同じ保持期間で削除される）。
 *
 * @param db DB
 * @returns 削除の候補（実体のIDの昇順）
 */
export async function loadCandidates(db: Database): Promise<RetentionCandidate[]> {
  const rows = await db
    .select({
      kind: programMedia.kind,
      mediaId: programMedia.id,
      programId: programMedia.programId,
      quality: programMedia.quality,
      sizeBytes: programMedia.sizeBytes,
      recordedFrom: programMedia.recordedFrom,
      expiresAt: programMedia.expiresAt,
      storageId: programMedia.storageId,
      path: programMedia.path,
      thumbnailPath: programMedia.thumbnailPath,
      programName: programs.name,
      channelName: channels.name,
      keptProgramId: keeps.programId,
      status: programMedia.status,
      recordingId: programMedia.recordingId,
      convertSkipReason: programMedia.convertSkipReason,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .leftJoin(keeps, eq(keeps.programId, programMedia.programId))
    .where(
      and(
        or(
          and(eq(programMedia.kind, 'converted'), eq(programMedia.status, 'ready')),
          // archiveにコピーした放送画質と、予約で録ったDR（docs/design/reservation.md §6.2）
          and(
            eq(programMedia.kind, 'broadcast'),
            inArray(programMedia.status, ['copied', 'recorded']),
          ),
        ),
        isNull(programMedia.deletedAt),
      ),
    )
    .orderBy(asc(programMedia.id));
  // 予約で録ったDRは、変換済みができるまでは期限が来ても消さない（変換の元が消えて見られなくなるため）。
  // 空き容量のための削除では、変換済みがなくても候補になる（録画の古い順。planRetentionの順）。
  // ルールで変換しない番組（rule_skip）のDRも、変換済みを待たず、取り込みで決めた期限で消す。
  // 変換を待っている・変換中のDRは、空き容量のための削除でほかの候補より後に回す（変換の元が消えるため）
  const broadcastRows = rows.filter((row) => row.kind === 'broadcast');
  const convertedByRecording = new Set<number>();
  const convertingRecordings = new Set<number>();
  if (broadcastRows.length > 0) {
    const converted = await db
      .select({ recordingId: programMedia.recordingId, status: programMedia.status })
      .from(programMedia)
      .where(
        and(
          eq(programMedia.kind, 'converted'),
          inArray(programMedia.status, ['ready', ...CONVERT_IN_PROGRESS]),
          isNull(programMedia.deletedAt),
          inArray(
            programMedia.recordingId,
            broadcastRows.map((row) => row.recordingId),
          ),
        ),
      );
    for (const row of converted) {
      (row.status === 'ready' ? convertedByRecording : convertingRecordings).add(row.recordingId);
    }
  }
  const convertedPrograms = new Set(
    rows.filter((row) => row.kind === 'converted').map((row) => row.programId),
  );
  return rows.map(({ keptProgramId, kind, status, recordingId, convertSkipReason, ...row }) => ({
    ...row,
    broadcast: kind === 'broadcast',
    hasConverted: convertedPrograms.has(row.programId),
    converting: kind === 'broadcast' && convertingRecordings.has(recordingId),
    kept: keptProgramId !== null,
    expiresAt:
      status === 'recorded' &&
      convertSkipReason !== 'rule_skip' &&
      // DRのまま残す設定の番組は変換しないので、保持期間（取り込みで決めた期限）で消す
      convertSkipReason !== 'dr_store' &&
      !convertedByRecording.has(recordingId)
        ? null
        : row.expiresAt,
  }));
}

/**
 * 有効な変換済みの保存先（archive）を読む。
 *
 * @param db DB
 * @returns `storages`の行（IDの昇順）
 */
const archiveStorages = (db: Database) =>
  db
    .select()
    .from(storages)
    .where(and(eq(storages.kind, 'archive'), eq(storages.enabled, true)))
    .orderBy(asc(storages.id));

/** 保存先のファイルシステムの容量 */
interface FsStats {
  /** ファイルシステムのdev（stat().dev）。同じファイルシステムの保存先を1回だけ数えるため */
  device: number;
  /** 全体の大きさ（バイト） */
  totalBytes: number;
  /** 空き容量（バイト）。一般のユーザーが使える分（bavail） */
  freeBytes: number;
  /** 使用量（バイト） */
  usedBytes: number;
}

/**
 * 保存先のパスのファイルシステムの容量を測る。空きは一般のユーザーが使える分（bavail）。
 *
 * @param path 保存先のパス
 * @returns ファイルシステムの容量
 */
export async function statStorage(path: string): Promise<FsStats> {
  const [fs, info] = await Promise.all([statfs(path), stat(path)]);
  return {
    device: info.dev,
    totalBytes: fs.blocks * fs.bsize,
    freeBytes: fs.bavail * fs.bsize,
    usedBytes: (fs.blocks - fs.bfree) * fs.bsize,
  };
}

/**
 * archiveの空きと全体の合計。
 * 同じファイルシステムにある複数の保存先は1回だけ数える。測れない保存先は飛ばし、すべて測れなければnull。
 * 測れた保存先の使用量はstoragesに書く（`record`のとき）。
 *
 * @param db DB
 * @param options `stat`は容量の測り方（テストで差し替える）、`record`は使用量を書くときの現在時刻、`log`は測れなかったときの警告の出力先
 * @returns archiveの空きと全体の合計。測れた保存先がなければ`capacity`が`null`
 */
export async function measureArchiveCapacity(
  db: Database,
  options: {
    stat?: (path: string) => Promise<FsStats>;
    record?: { now: Date };
    log?: Deps['log'];
  } = {},
): Promise<CapacityMeasurement> {
  const statFn = options.stat ?? statStorage;
  const rows = await db.select().from(storages).orderBy(asc(storages.id));
  const seen = new Set<number>();
  let free = 0;
  let total = 0;
  let measured = 0;

  for (const row of rows) {
    if (!row.enabled) continue;
    let fs: FsStats;
    try {
      fs = await statFn(row.path);
    } catch (error) {
      options.log?.warn({ err: error, storage: row.name }, '保存先の容量を測れなかった');
      continue;
    }
    if (options.record !== undefined) {
      await db
        .update(storages)
        .set({
          totalBytes: fs.totalBytes,
          usedBytes: fs.usedBytes,
          measuredAt: options.record.now,
        })
        .where(eq(storages.id, row.id));
    }
    if (row.kind !== 'archive' || seen.has(fs.device)) continue;
    seen.add(fs.device);
    free += fs.freeBytes;
    total += fs.totalBytes;
    measured += 1;
  }
  return measured === 0
    ? { capacity: null, source: 'unavailable' }
    : { capacity: { freeBytes: free, totalBytes: total }, source: 'filesystem' };
}

/**
 * 容量を測れない環境（管理コマンドなど）で、coordinatorが最後に書いた値から合計を出す。
 *
 * @param db DB
 * @returns 容量。書かれた値がなければ`capacity`が`null`
 */
export async function capacityFromDatabase(db: Database): Promise<CapacityMeasurement> {
  const rows = (await archiveStorages(db)).filter((row) => row.totalBytes > 0);
  if (rows.length === 0) return { capacity: null, source: 'unavailable' };
  const total = rows.reduce((sum, row) => sum + row.totalBytes, 0);
  const used = rows.reduce((sum, row) => sum + row.usedBytes, 0);
  return {
    capacity: { freeBytes: Math.max(0, total - used), totalBytes: total },
    source: 'database',
  };
}

/**
 * 空きの割合を仮定した容量を作る（`retention-plan --free-percent`）。全体の大きさは測った値か、なければ1TB。
 *
 * @param percent 仮定する空きの割合（%）
 * @param basis 全体の大きさの元にする、測った容量
 * @returns 仮定した容量
 */
export function assumeFreePercent(percent: number, basis: Capacity | null): CapacityMeasurement {
  const totalBytes = basis?.totalBytes ?? 1_000_000_000_000;
  return {
    capacity: { totalBytes, freeBytes: Math.floor((totalBytes * percent) / 100) },
    source: 'assumed',
  };
}

/**
 * 保持期間（expires_at）が入っていない変換版を埋める。登録のときに入れているが、入っていない行
 * （古いバージョンで登録したもの）は、録画の終わり（なければ作成時刻）から、当たるルールか局の保持期間で決める。
 *
 * @param deps DBとログ
 * @returns 埋めた数
 */
export async function backfillExpiresAt(deps: Pick<Deps, 'db' | 'log'>): Promise<number> {
  const { db, log } = deps;
  const rows = await db
    .select({
      mediaId: programMedia.id,
      recordedTo: programMedia.recordedTo,
      createdAt: programMedia.createdAt,
      name: programs.name,
      description: programs.description,
      genres: programs.genres,
      searchText: programs.searchText,
      channelId: channels.id,
      retentionDays: channels.retentionDays,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .where(
      and(
        eq(programMedia.kind, 'converted'),
        eq(programMedia.status, 'ready'),
        isNull(programMedia.deletedAt),
        isNull(programMedia.expiresAt),
      ),
    );
  if (rows.length === 0) return 0;

  const rules = await loadEnabledRules(db);
  for (const row of rows) {
    const days = resolveRetentionDays(
      rules,
      {
        name: row.name,
        description: row.description,
        genres: programGenres(row.genres),
        searchText: row.searchText,
      },
      { id: row.channelId, retentionDays: row.retentionDays },
    );
    const base = row.recordedTo ?? row.createdAt;
    await db
      .update(programMedia)
      .set({ expiresAt: new Date(base.getTime() + days * DAY_MS) })
      .where(and(eq(programMedia.id, row.mediaId), isNull(programMedia.expiresAt)));
  }
  log.info({ count: rows.length }, '保持期間が入っていない変換版を埋めた');
  return rows.length;
}

/**
 * 1つの実体を消した結果。`skipped`は判定のあとに状態が変わった、`rejected`は保存先の外などで何も消さなかった、`failed`は途中で失敗した。
 */
export type DeleteOutcome =
  | { kind: 'deleted'; freedBytes: number }
  | {
      kind: 'skipped';
      reason: 'not_ready' | 'kept' | 'not_expired' | 'not_reserved' | 'storage_missing';
    }
  | { kind: 'rejected'; message: string }
  | { kind: 'failed'; error: unknown };

/**
 * 拡張子を .jpgにしたパスを返す（thumbnail_pathが空のときの代わり）。
 *
 * @param path 本体のパス
 * @returns サムネイルのパス
 */
const siblingThumbnail = (path: string) => path.replace(/\.[^./]+$/, '') + '.jpg';

/**
 * 1つの変換版（またはarchiveにコピーした放送画質）を消す。判定のあとに状態が変わっていないかを、
 * 行を押さえたうえで確かめ直す。保存先の外・archiveでない・シンボリックリンクなどは、何も消さずにrejectedを返す。
 * コピーした放送画質は、消したあとoverwritten（deleted_at付き）にし、パスと保存先を外す
 * （リングにまだ記録があれば、突き合わせが再生できる状態に戻す）。
 * `reason`が`manual`のときは、予約で録った番組を手で削除する（docs/design/reservation.md §6.2.1）。
 * 消せるのは予約で録った実体（origin = 'reservation'）の変換済み（ready）とDR（recorded）のみで、
 * 残している番組でも消す（残すのをやめる処理は呼び出し側）。全録の実体は、行を押さえたあとにも確かめて拒む。
 *
 * @param deps DB、ログ、現在時刻、archiveのルート、保存先のガード
 * @param action 消す実体のIDと、消す理由
 * @returns 消した結果。例外は投げず、失敗は`failed`で返す
 */
export async function deleteConverted(
  deps: Pick<Deps, 'db' | 'log' | 'now' | 'archiveRoot' | 'storageGuard'>,
  action: { mediaId: number; reason: RetentionAction['reason'] | 'manual' },
): Promise<DeleteOutcome> {
  const { db, now, archiveRoot } = deps;
  // 保存先のディスクが外れているあいだは消さない（ファイルが見えないのを「消した」ことにしない）
  if (deps.storageGuard !== undefined && !(await deps.storageGuard.check('archive'))) {
    return { kind: 'skipped', reason: 'storage_missing' };
  }
  try {
    return await db.transaction(async (tx): Promise<DeleteOutcome> => {
      const [media] = await tx
        .select()
        .from(programMedia)
        .where(
          and(
            eq(programMedia.id, action.mediaId),
            inArray(programMedia.kind, ['converted', 'broadcast']),
          ),
        )
        .for('update');
      const isCopy = media?.kind === 'broadcast';
      // 放送画質で消せるのは、archiveにコピーしたもの（copied）と予約で録ったDR（recorded）
      const manual = action.reason === 'manual';
      const deletable = isCopy ? (manual ? ['recorded'] : ['copied', 'recorded']) : ['ready'];
      if (media === undefined || !deletable.includes(media.status) || media.deletedAt !== null) {
        return { kind: 'skipped', reason: 'not_ready' };
      }
      // 手での削除は予約で録った実体のみ（全録の実体は自動削除のみ）
      if (manual) {
        const [recording] = await tx
          .select({ origin: recordings.origin })
          .from(recordings)
          .where(eq(recordings.id, media.recordingId));
        if (recording === undefined || !isManuallyDeletableOrigin(recording.origin)) {
          return { kind: 'skipped', reason: 'not_reserved' };
        }
      }
      const isRecorded = media.status === 'recorded';
      // 判定のあとに保存された番組は消さない（ここで読み直す）。手での削除は残している番組も消す
      if (!manual) {
        const [kept] = await tx
          .select({ programId: keeps.programId })
          .from(keeps)
          .where(eq(keeps.programId, media.programId));
        if (kept !== undefined) return { kind: 'skipped', reason: 'kept' };
      }
      if (
        action.reason === 'expired' &&
        (media.expiresAt === null || media.expiresAt.getTime() >= now().getTime())
      ) {
        return { kind: 'skipped', reason: 'not_expired' };
      }

      const storageId = media.storageId;
      const [storage] =
        storageId === null
          ? []
          : await tx.select().from(storages).where(eq(storages.id, storageId));
      if (storage?.kind !== 'archive') {
        return { kind: 'rejected', message: '変換版の保存先（archive）にない' };
      }

      const roots = [storage.path, archiveRoot];
      const files = isCopy
        ? media.path !== null
          ? // 解き直して置き換えたDRは、暗号のままの元が隣に残っている（なければ何もしない）。
            // DR（放送画質）のまま残した番組のサムネイルは隣の.jpg（docs/design/dr-store.md §4）
            [
              ...(media.thumbnailPath !== null ? [media.thumbnailPath] : []),
              `${media.path}${SCRAMBLED_BACKUP_SUFFIX}`,
              media.path,
            ]
          : []
        : [
            ...(media.thumbnailPath !== null
              ? [media.thumbnailPath]
              : media.path !== null
                ? [siblingThumbnail(media.path)]
                : []),
            ...(media.path !== null ? [media.path] : []),
          ];
      // 先に全部のパスを確かめる。1つでも外ならどれも消さない
      try {
        for (const file of files) await removeFileInside(roots, file, { dryRun: true });
        if (media.path !== null) await removeStoryboardFiles(roots, media.path, { dryRun: true });
      } catch (error) {
        if (error instanceof PathRejected) return { kind: 'rejected', message: error.message };
        throw error;
      }
      // 行を先に書き換え、ファイルは最後に消す。書き換えに失敗して巻き戻ったとき、行が消えたファイルを指さないように
      // （ファイルを消す途中で失敗して巻き戻っても、ないファイルは次の回で成功扱いになる）
      await tx
        .update(programMedia)
        .set(
          isCopy && !isRecorded
            ? {
                status: 'overwritten',
                deletedAt: now(),
                path: null,
                storageId: null,
                thumbnailPath: null,
              }
            : {
                // 予約で録ったDRは、変換済みと同じ理由の分け方（docs/design/reservation.md §3.3）
                status: action.reason === 'expired' ? 'expired' : 'deleted',
                deletedAt: now(),
              },
        )
        .where(eq(programMedia.id, media.id));
      const freedBytes = media.sizeBytes ?? 0;
      if (freedBytes > 0) {
        await tx
          .update(storages)
          .set({ usedBytes: sql`greatest(${storages.usedBytes} - ${freedBytes}, 0)` })
          .where(eq(storages.id, storage.id));
      }
      // ストーリーボード → サムネイル → 本体の順。本体のあとにサムネイルなどだけが残らないように
      if (media.path !== null) await removeStoryboardFiles(roots, media.path);
      for (const file of files) await removeFileInside(roots, file);
      return { kind: 'deleted', freedBytes };
    });
  } catch (error) {
    return { kind: 'failed', error };
  }
}

/**
 * 放送画質が上書きされる前に変換が終わらない番組を通知する。
 * 変換の優先度は、上書きまで6時間を切った時点でreconcile（syncQueuedJobs）がconvert-urgentへ移している。
 * ここは、2時間を切ってもまだ変換版ができていない番組を、番組ごとに1回だけ通知する。
 *
 * @see docs/design/skeleton.md §4.5
 * @param deps coordinatorの依存
 * @returns 積んだ通知の数
 */
export async function checkOverwriteRisk(deps: Deps): Promise<number> {
  const { db, now } = deps;
  const broadcast = alias(programMedia, 'broadcast');
  const at = now();
  const rows = await db
    .select({
      mediaId: programMedia.id,
      status: programMedia.status,
      programId: programs.id,
      programName: programs.name,
      channelName: channels.name,
      overwriteAt: broadcast.estimatedOverwriteAt,
    })
    .from(programMedia)
    .innerJoin(
      broadcast,
      and(eq(broadcast.kind, 'broadcast'), eq(programMedia.recordingId, broadcast.recordingId)),
    )
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .where(
      and(
        eq(programMedia.kind, 'converted'),
        inArray(programMedia.status, ['queued', 'extracting', 'encoding', 'verifying', 'failed']),
        inArray(broadcast.status, ['recording', 'available']),
        lte(broadcast.estimatedOverwriteAt, new Date(at.getTime() + OVERWRITE_WARN_WITHIN_MS)),
      ),
    );

  let raised = 0;
  for (const row of rows) {
    if (!isOverwriteRisk(row.overwriteAt, at)) continue;
    const minutes = Math.max(
      0,
      Math.round(((row.overwriteAt?.getTime() ?? 0) - at.getTime()) / 60_000),
    );
    const result = await raiseNotification(deps, {
      kind: 'overwrite_risk',
      severity: 'warning',
      message: overwriteRiskMessage({
        channelName: row.channelName,
        programName: row.programName,
        minutes,
        status: row.status,
      }),
      payload: { mediaId: row.mediaId, programId: row.programId, minutes, status: row.status },
      dedupeKey: `overwrite_risk:${row.mediaId}`,
      once: true,
    });
    if (result === 'queued') raised += 1;
  }
  return raised;
}

/** 自動削除の1回の結果 */
export interface RetentionRunSummary {
  /** 実行の種類 */
  mode: RetentionMode;
  /** 排他ロックを取れず、何もしなかった */
  skippedByLock: boolean;
  /** retention.enabledがfalseで、判定だけして消さなかった */
  dryRun: boolean;
  /** 消した数 */
  deleted: number;
  /** 消して空けた容量（バイト） */
  freedBytes: number;
  /** 判定のあとに状態が変わり、消さなかった数 */
  skipped: number;
  /** 保存先の外などで、消さなかった数 */
  rejected: number;
  /** 消すのに失敗した数 */
  failed: number;
  /** 1回の上限に達したか */
  limitReached: boolean;
  /** 空きがしきい値を下回っていたか */
  belowThreshold: boolean;
  /** 最初の判定の結果。判定しなかったときは`null` */
  plan: RetentionPlan | null;
}

/** 自動削除の実行時の調整 */
export interface RetentionOptions {
  /** 容量の測り方。テストで差し替える */
  measure?: (db: Database, log: Deps['log'], now: Date) => Promise<CapacityMeasurement>;
}

/**
 * 保存先の容量（total_bytes・used_bytes・measured_at）をstatfsで測り直して書く。coordinatorがhealthの間隔（1分）で呼ぶ。
 * 自動削除の確認（5分ごと）も測るが、あちらは保持期間の補完や自動で残すの反映の途中で止まると更新されない。
 * 測れない保存先と無効の保存先は飛ばす。測り方は自動削除と同じ（`options.measure`を差し替えれば同じ差し替えが効く）。
 *
 * @param deps DB、ログ、現在時刻
 * @param options 容量の測り方の差し替え
 */
export async function refreshStorageUsage(
  deps: Pick<Deps, 'db' | 'log' | 'now'>,
  options: RetentionOptions = {},
): Promise<void> {
  const measure = options.measure ?? defaultMeasure;
  await measure(deps.db, deps.log, deps.now());
}

/**
 * 既定の容量の測り方。使用量も書く。
 *
 * @param database DB
 * @param logger ログ
 * @param at 測った時刻
 * @returns archiveの容量の測定結果
 */
const defaultMeasure = (database: Database, logger: Deps['log'], at: Date) =>
  measureArchiveCapacity(database, { record: { now: at }, log: logger });

/** 消せなかった番組を除いて判定し直す回数の上限 */
const MAX_ROUNDS = 3;
/** 排他ロックの有効期間（ミリ秒）。実行中は更新し続ける */
const LOCK_TTL_MS = 120_000;

/**
 * 自動削除を1回実行する（retentionキューの処理）。
 * - maintenance：維持の時刻（既定04:00）に1回。期限切れを消し、空きがしきい値を下回っていればそちらも消す
 * - capacity：定期の空き容量の確認。下回っているときだけ動く。そのとき期限切れは先に消す
 * 空きの測定と使用量の記録、保持期間の補完、「自動で残す」の取りこぼしの補完、上書き間近の通知もここで行う。
 *
 * @param deps coordinatorの依存
 * @param mode 実行の種類
 * @param options 容量の測り方の差し替え
 * @returns 実行の結果
 */
export async function runRetention(
  deps: Deps,
  mode: RetentionMode,
  options: RetentionOptions = {},
): Promise<RetentionRunSummary> {
  const { db, redis, log, now } = deps;
  const summary: RetentionRunSummary = {
    mode,
    skippedByLock: false,
    dryRun: false,
    deleted: 0,
    freedBytes: 0,
    skipped: 0,
    rejected: 0,
    failed: 0,
    limitReached: false,
    belowThreshold: false,
    plan: null,
  };

  // 古くなった番組と履歴の片づけ（維持の時刻に1回。DBだけの処理なので、ディスクの確かめの前に行う）
  if (mode === 'maintenance') await runHousekeeping(deps);

  // 変換済みの保存先のディスクが外れているあいだは、この回を飛ばす（容量の測定も、ファイルの削除も、ルートのディスクを見てしまう）
  if (deps.storageGuard !== undefined && !(await deps.storageGuard.check('archive'))) {
    log.warn(
      { mode },
      '録画用のディスクが見つからないので、自動削除の回を飛ばした（変換済みの保存先）',
    );
    return summary;
  }
  const lock = await tryAcquireLock(redis, 'retention', LOCK_TTL_MS, redisKeys.retentionLock);
  if (lock === null) {
    summary.skippedByLock = true;
    log.info({ mode }, '自動削除は別の処理が動いているので飛ばした');
    return summary;
  }
  // 削除の前の処理（全録から外した局のリングの削除、容量の測定など）がロックの期限より長くかかっても、ロックを失わない
  const stopRenewing = keepRenewing(lock, LOCK_TTL_MS);
  try {
    const measure = options.measure ?? defaultMeasure;
    const settings = await loadRetentionSettings(db);

    await backfillExpiresAt(deps);
    // 全録に関わる出来事の記録は、保持期間（60日）を過ぎたものを維持の時刻に消す
    if (mode === 'maintenance') {
      await pruneRecordingEvents(deps).catch((error: unknown) => {
        log.error({ err: error }, '全録の出来事の記録の掃除に失敗した');
      });
    }
    await applyAutoKeeps(deps);
    await applyAlwaysKeeps(deps);
    // 落ちたときに残った、古い書きかけのファイル（維持の時刻に1回）
    if (mode === 'maintenance' && settings.enabled) {
      await sweepStalePartialCopies(deps).catch((error: unknown) => {
        log.error({ err: error }, '古い書きかけのファイルの削除に失敗した');
      });
    }
    // 全録から外した局のリングのうち、放送画質の期間が過ぎたものを削除する（止めている間は何もしない）
    if (settings.enabled) {
      await purgeDetached(deps, { force: false, serviceId: null }).catch((error: unknown) => {
        log.error({ err: error }, '全録から外した局のリングの削除に失敗した');
      });
    }
    await checkOverwriteRisk(deps).catch((error: unknown) => {
      log.error({ err: error }, '上書き間近の確認に失敗した');
    });

    let { capacity } = await measure(db, log, now());
    if (capacity === null) {
      log.warn('変換版の置き場の容量を測れないので、空き容量のための削除は行わない');
    }
    const below =
      capacity !== null &&
      capacity.totalBytes > 0 &&
      capacity.freeBytes < (capacity.totalBytes * settings.thresholdPercent) / 100;
    summary.belowThreshold = below;
    if (mode === 'capacity' && !below) {
      log.debug({ capacity }, '空き容量は足りている');
      return summary;
    }

    const excluded = new Set<number>();
    let budget = settings.maxDeletes;
    let lowSpaceNotified = false;
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      const candidates = await loadCandidates(db);
      const plan = planRetention({
        media: candidates,
        now: now(),
        expire: true,
        capacity,
        thresholdPercent: settings.thresholdPercent,
        maxDeletes: budget,
        excludeMediaIds: excluded,
      });
      summary.plan ??= plan;
      summary.limitReached ||= plan.limitReached;

      if (plan.belowThreshold && capacity !== null && !lowSpaceNotified) {
        lowSpaceNotified = true;
        await raiseNotification(deps, {
          kind: 'low_space',
          severity: 'warning',
          message: lowSpaceMessage({
            capacity,
            thresholdPercent: settings.thresholdPercent,
            enabled: settings.enabled,
            plannedCount: plan.actions.length,
            plannedBytes: plan.totalBytes,
          }),
          payload: {
            freeBytes: capacity.freeBytes,
            totalBytes: capacity.totalBytes,
            thresholdPercent: settings.thresholdPercent,
            planned: plan.actions.length,
          },
          dedupeKey: 'low_space',
        });
      }

      if (plan.actions.length === 0) break;
      if (!settings.enabled) {
        summary.dryRun = true;
        log.info(
          { expired: plan.expiredCount, lowSpace: plan.lowSpaceCount, bytes: plan.totalBytes },
          '自動削除は止めているので、判定だけして消さなかった',
        );
        break;
      }

      // 消せなかった・判定のあとに状態が変わった番組があれば、それを除いて足りない分を判定し直す
      let failedThisRound = 0;
      for (const action of plan.actions) {
        if (!(await lock.renew().catch(() => false))) {
          log.error('自動削除の排他の鍵を失ったので、途中で止めた');
          return summary;
        }
        const outcome = await deleteConverted(deps, action);
        excluded.add(action.mediaId);
        if (outcome.kind === 'deleted') {
          summary.deleted += 1;
          summary.freedBytes += outcome.freedBytes;
          budget -= 1;
          if (capacity !== null) {
            capacity = { ...capacity, freeBytes: capacity.freeBytes + outcome.freedBytes };
          }
          log.info(
            { mediaId: action.mediaId, programId: action.programId, reason: action.reason },
            '変換版を削除した',
          );
        } else if (outcome.kind === 'skipped') {
          summary.skipped += 1;
          failedThisRound += 1;
          log.info(
            { mediaId: action.mediaId, reason: outcome.reason },
            '判定のあとに状態が変わったので、消さなかった',
          );
        } else if (outcome.kind === 'rejected') {
          summary.rejected += 1;
          failedThisRound += 1;
          log.error(
            { mediaId: action.mediaId, reason: outcome.message },
            '置き場の外などのため、変換版を消さなかった',
          );
          const program = candidates.find((m) => m.mediaId === action.mediaId);
          await raiseNotification(deps, {
            kind: 'retention_path_rejected',
            severity: 'error',
            message: pathRejectedMessage({
              channelName: program?.channelName ?? '',
              programName: program?.programName ?? '',
              converted: !action.broadcast,
            }),
            payload: { mediaId: action.mediaId, programId: action.programId },
            dedupeKey: `retention_path_rejected:${action.mediaId}`,
            once: true,
          });
        } else {
          summary.failed += 1;
          failedThisRound += 1;
          log.error({ err: outcome.error, mediaId: action.mediaId }, '変換版を消せなかった');
        }
      }
      if (failedThisRound === 0 || budget <= 0) break;
    }

    if (summary.limitReached && settings.enabled) {
      await raiseNotification(deps, {
        kind: 'retention_limit',
        severity: 'warning',
        message: `自動削除の1回の上限（${settings.maxDeletes}本）に達しました。残りは次回の実行で削除します。設定が誤っていないか確認してください。`,
        payload: { limit: settings.maxDeletes, skipped: summary.plan?.skippedByLimit ?? 0 },
        dedupeKey: 'retention_limit',
      });
    }

    // 消したあとも下回っていれば（残した番組しか残っていない、消せなかった）通知する
    if (summary.belowThreshold && settings.enabled && !summary.limitReached) {
      const after = (await measure(db, log, now())).capacity ?? capacity;
      if (
        after !== null &&
        after.totalBytes > 0 &&
        after.freeBytes < (after.totalBytes * settings.thresholdPercent) / 100
      ) {
        await raiseNotification(deps, {
          kind: 'low_space_shortfall',
          severity: 'error',
          message: lowSpaceShortfallMessage({
            deleted: summary.deleted,
            capacity: after,
            thresholdPercent: settings.thresholdPercent,
            notDeleted: summary.rejected + summary.failed,
          }),
          payload: {
            freeBytes: after.freeBytes,
            totalBytes: after.totalBytes,
            deleted: summary.deleted,
            rejected: summary.rejected,
            failed: summary.failed,
          },
          dedupeKey: 'low_space_shortfall',
        });
      }
    }
    // 再生できる実体がなくなった録画の字幕を消す（docs/design/caption-search.md §8）。消したあとに数えるので、最後に行う
    if (mode === 'maintenance') {
      await sweepUnplayableCaptions(deps).catch((error: unknown) => {
        log.error({ err: error }, '再生できない録画の字幕を消せなかった');
      });
    }
    log.info(
      {
        mode,
        deleted: summary.deleted,
        freedBytes: summary.freedBytes,
        skipped: summary.skipped,
        rejected: summary.rejected,
        failed: summary.failed,
        limitReached: summary.limitReached,
      },
      '自動削除を実行した',
    );
    return summary;
  } finally {
    stopRenewing();
    await lock.release().catch(() => undefined);
  }
}

/**
 * 全録から外した局のリング（放送画質）を、期間を待たずに今すぐ削除する（管理コマンドと設定画面からの依頼）。
 * 自動削除と同じ排他ロックを取る。取れなければ（別の削除が動いている）何もしない。
 * 自動削除を止めていても（retention.enabled = false）、頼まれた削除は行う。
 *
 * @param deps coordinatorの依存
 * @param serviceId 対象の局のmirakcのサービスID。`null`なら外したすべての局
 * @returns 削除の結果。ロックを取れずに何もしなかったときは`null`
 */
export async function runPurgeDetached(
  deps: Deps,
  serviceId: number | null,
): Promise<PurgeSummary | null> {
  const { redis, log } = deps;
  const lock = await tryAcquireLock(redis, 'retention', LOCK_TTL_MS, redisKeys.retentionLock);
  if (lock === null) {
    log.info('全録から外した局のリングの削除は、別の削除が動いているので飛ばした');
    return null;
  }
  const stopRenewing = keepRenewing(lock, LOCK_TTL_MS);
  try {
    const summary = await purgeDetached(deps, { force: true, serviceId });
    log.info({ serviceId, ...summary }, '全録から外した局のリングを、頼まれて削除した');
    return summary;
  } finally {
    stopRenewing();
    await lock.release().catch(() => undefined);
  }
}
