/**
 * 全録の状態の画面（`/status`）に出す情報を、DB・Redisから集める。
 *
 * 局ごとの録画中・ドロップとエラー・変換の件数と、全体の空き容量・停止と再開の履歴を返す。読み取りのみで、書き込みはない。
 *
 * @see docs/design/recording-report.md
 * @module
 */
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import {
  type Database,
  channels,
  cmLogos,
  keptBroadcastUsage,
  loadPinnedTuners,
  notifications,
  programMedia,
  programs,
  recordings,
  readSetting,
  signalSourceCondition,
  storages,
  tunerHosts,
  tuners,
} from '@mirune/shared/db';
import {
  SIGNAL_MIN_ERRORS,
  type SignalDaySummary,
  type SignalSample,
  type StorageMarkerMissing,
  assignTuners,
  countScrambledPrograms,
  notificationTitle,
  summarizeSignalDay,
  channelNumberLabel,
  terrestrialChannelNumber,
  tunerLabels,
} from '@mirune/shared/domain';
import { drFallbackKeptCondition, drRemainsCondition } from './convert-failures';
import { hostLabel } from './host-label';
import { loadStorageMarkerMissing } from './storage-marker-status';
import { loadChannelStoreCopyCounts } from './store-copy-status';
import { jstHourOf, startOfJstDay } from '@mirune/shared/domain';

/** 全録の状態の画面に出す、局ごとの状態 */
export interface StatusChannel {
  /** 局のid */
  id: number;
  /** 局名 */
  name: string;
  /** 放送の種類 */
  type: 'GR' | 'BS' | 'CS';
  /** 同じ電波（トランスポート）でまとめる単位 */
  transportGroup: string;
  /** 画面に出すチャンネル番号。なければnull */
  number: string | null;
  /** サブチャンネル（番号の末尾が1でない）。画面では主チャンネルの下に畳む */
  isSub: boolean;
  /** 全録する設定か */
  timeshiftEnabled: boolean;
  /** 録画中のDR（放送画質）があるか（突き合わせの結果。最長5分の遅れ） */
  recording: boolean;
  /** いまの時刻が残す時間帯か */
  inKeepHours: boolean;
  /** 残す時間帯（24時間のビットマスク。ビットnがn時台） */
  keepHoursMask: number;
  /** 使うチューナーの画面での呼び方。全録していない局などはnull */
  tunerName: string | null;
  /** 同じチューナーでまとめて録る局の数（自分を含む） */
  sharedWith: number;
  /** 変換後の画質 */
  quality: 'high' | 'standard' | 'long';
  /** 変換済みを保持する日数 */
  retentionDays: number;
  /** 全録で見られる期間（日） */
  ringDays: number;
  /**
   * ドロップとエラーが多い番組（今日、直近7日。日本時間で、番組の始まりの日）。基準は通知と同じ：
   * 1分あたりの件数が`notify.signal_error_per_minute`以上で、合計の下限（`SIGNAL_MIN_ERRORS`）以上。なければnull
   */
  signalToday: SignalDaySummary | null;
  /** 直近7日の同じ集計。なければnull */
  signalWeek: SignalDaySummary | null;
  /** スクランブルが残った番組の数（今日、直近7日）。数え方はエラー・ドロップと同じ基準。契約していない局は0 */
  scrambleToday: number;
  /** 直近7日の同じ数 */
  scrambleWeek: number;
  /** その局をネットワーク越しのマシンで受信しているときの、マシンの呼び名。このマシンのチューナーならnull */
  remoteHost: string | null;
  /** 変換待ち・変換中の番組の数 */
  convertQueued: number;
  /** 変換中の番組の数 */
  convertActive: number;
  /** 変換に失敗した番組の数。DR（放送画質）が残っていて、やり直せるもののみ */
  convertFailed: number;
  /** DR（放送画質）のまま残す番組のうち、残す処理中の数（docs/design/dr-store.md §16.3）。古い応答にはない */
  storeCopying?: number;
  /** 同じく、残す処理を待っている数 */
  storePending?: number;
  /** 同じく、残せなかった（失敗した）数。DR（放送画質）が残っていて、やり直せるもののみ */
  storeFailed?: number;
}

/** 全録の状態の画面に出す、保存先の使用量 */
export interface StatusStorage {
  /** 保存先のid */
  id: number;
  /** 内部の名前（画面には出さない） */
  name: string;
  /** 利用者が付けた名前。なければnull */
  displayName: string | null;
  /** 全録の録画先（`ring`）か変換済みの保存先（`archive`）か */
  kind: 'ring' | 'archive';
  /** ディレクトリ（画面には末尾のみを出す） */
  path: string;
  /** 全体の容量（バイト） */
  totalBytes: number;
  /** 使用中の容量（バイト） */
  usedBytes: number;
  /** 容量を測った時刻。まだ測っていなければnull */
  measuredAt: Date | null;
}

/** 全録の停止・再開などの記録（通知の1件） */
export interface StatusEvent {
  /** 通知のid */
  id: number;
  /** 通知の種類 */
  kind: string;
  /** 画面に出す題 */
  title: string;
  /** 通知の本文 */
  message: string;
  /** 記録した時刻 */
  at: Date;
}

/**
 * 全録の状態。
 *
 * 局ごとに、録画中かどうか、ドロップとエラーが多い番組の数、変換待ちの件数、使うチューナー、変換後の画質、見られる期間。
 * 全体では空き容量、残している番組のDR（放送画質）の合計、全録の停止・再開の履歴（healthの通知の記録）。
 * 受信レベルはmirakcから取れないので出さない。
 */
export interface RecordingStatus {
  /** 番組の残し方。古い応答にはない（変換して残すとして読む） */
  storeMode?: 'convert' | 'dr';
  /** 局ごとの状態 */
  channels: StatusChannel[];
  /** 保存先ごとの使用量 */
  storages: StatusStorage[];
  /** 残している番組のDR（放送画質）の使用量 */
  keptBroadcast: Awaited<ReturnType<typeof keptBroadcastUsage>>;
  /** 全録の停止・再開の履歴（新しい順、最大20件） */
  history: StatusEvent[];
  /** チューナーのあるマシンの状態 */
  hosts: { name: string; status: 'online' | 'offline' | 'unknown'; lastSeenAt: Date | null }[];
  /**
   * CMスキップの透かしロゴが合わなくなった疑いのある局。使用中のロゴにマーカーが付いた局のみ
   *
   * @see docs/design/cm-detection.md §4.10
   */
  cmLogoMismatch: { channelId: number; name: string; since: Date }[];
  /** 録画用のディスクが見つからないディレクトリ（マーカーのファイルがない。coordinatorがRedisに書く状態）。なければ空 */
  storageMarkerMissing: StorageMarkerMissing[];
  /** この状態を作った時刻 */
  generatedAt: Date;
}

/** 履歴に出す通知の種類 */
const HEALTH_KINDS = [
  'recording_down',
  'recording_recovered',
  'recording_repaired',
  'undecoded_recording',
  'storage_missing',
  'storage_recovered',
  'tuner_fault',
  'host_down',
  'host_recovered',
];
/** 日本時間の時（0〜23）を返す。{@link jstHourOf}と同じ */
export const jstHour = jstHourOf;

/**
 * 全録の状態を、DBとRedisから集める
 *
 * @param db DB
 * @param now 現在時刻（今日・直近7日の基準）
 * @returns 全録の状態
 */
export async function loadRecordingStatus(
  db: Database,
  now: Date = new Date(),
): Promise<RecordingStatus> {
  const todayStart = startOfJstDay(now);
  const weekStart = new Date(todayStart.getTime() - 6 * 86_400_000);
  const perMinute = await readSetting(db, 'notify.signal_error_per_minute');
  const storeMode = await readSetting(db, 'store.mode');
  const storeCounts =
    storeMode === 'dr' ? await loadChannelStoreCopyCounts(db) : new Map<number, never>();
  const [
    channelRows,
    tunerRows,
    storageRows,
    recordingRows,
    signalRows,
    convertRows,
    eventRows,
    hostRows,
    kept,
    mismatchRows,
    pinned,
    storageMarkerMissing,
  ] = await Promise.all([
    db.select().from(channels).orderBy(asc(channels.sortOrder), asc(channels.id)),
    db
      .select({ t: tuners, hostName: tunerHosts.name })
      .from(tuners)
      .innerJoin(tunerHosts, eq(tuners.hostId, tunerHosts.id)),
    db.select().from(storages).where(eq(storages.enabled, true)).orderBy(asc(storages.id)),
    db
      .selectDistinct({ channelId: channels.id })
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
          eq(programMedia.status, 'recording'),
          isNull(programMedia.deletedAt),
        ),
      ),
    // 基準を超えうる録画（件数の下限以上）のサンプル。割合の判定は下のsummarizeSignalDayで行う
    db
      .select({
        channelId: programs.channelId,
        programId: programs.id,
        programName: programs.name,
        startAt: programs.startAt,
        durationMs: programMedia.durationMs,
        tei: programMedia.sourceTei,
        ccErrors: programMedia.sourceCcErrors,
        scrambled: programMedia.sourceScrambled,
      })
      .from(programMedia)
      .innerJoin(programs, eq(programMedia.programId, programs.id))
      .where(
        and(
          signalSourceCondition(),
          isNotNull(programMedia.durationMs),
          isNotNull(programMedia.sourceTei),
          isNotNull(programMedia.sourceCcErrors),
          gte(programs.startAt, weekStart),
          sql`(${programMedia.sourceTei} + ${programMedia.sourceCcErrors} >= ${SIGNAL_MIN_ERRORS} or coalesce(${programMedia.sourceScrambled}, 0) >= ${SIGNAL_MIN_ERRORS})`,
        ),
      ),
    db
      .select({
        channelId: channels.id,
        queued: sql<number>`count(*) filter (where ${programMedia.status} = 'queued')::int`,
        active: sql<number>`count(*) filter (where ${programMedia.status} in ('extracting', 'encoding', 'verifying'))::int`,
        // DR（放送画質）が上書きされたあとの失敗は、やり直せないので数えない（convert-failures.ts）。
        // DRを保存先に残せた失敗も数えない（期限まで警告が出続けるのを避ける）
        failed: sql<number>`count(*) filter (where ${programMedia.status} = 'failed' and ${drRemainsCondition()} and not ${drFallbackKeptCondition()})::int`,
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
          eq(programMedia.kind, 'converted'),
          isNull(programMedia.deletedAt),
          inArray(programMedia.status, ['queued', 'extracting', 'encoding', 'verifying', 'failed']),
        ),
      )
      .groupBy(channels.id),
    db
      .select()
      .from(notifications)
      .where(inArray(notifications.kind, HEALTH_KINDS))
      .orderBy(desc(notifications.id))
      .limit(20),
    db.select().from(tunerHosts).orderBy(asc(tunerHosts.id)),
    keptBroadcastUsage(db),
    db
      .select({ channelId: channels.id, name: channels.name, since: cmLogos.mismatchSince })
      .from(cmLogos)
      .innerJoin(channels, eq(cmLogos.channelId, channels.id))
      .where(and(eq(cmLogos.status, 'active'), isNotNull(cmLogos.mismatchSince)))
      .orderBy(asc(channels.sortOrder), asc(channels.id)),
    loadPinnedTuners(db),
    loadStorageMarkerMissing(),
  ]);

  const timeshiftTuners = tunerRows.filter(({ t }) => t.role === 'timeshift');
  const { assignments } = assignTuners(
    channelRows
      .filter((c) => c.timeshiftEnabled)
      .map((c) => ({
        mirakcServiceId: c.mirakcServiceId,
        type: c.type,
        transportGroup: c.transportGroup,
      })),
    timeshiftTuners.map(({ t }) => ({ id: t.id, band: t.band, sortOrder: t.sortOrder })),
    pinned,
  );
  // 画面での呼び方（「チューナー1」。チューナーを持つマシンが複数なら「このマシンのチューナー1」）。内部の名前は出さない
  const labels = tunerLabels(
    tunerRows.map(({ t }) => t),
    hostRows,
  );
  const tunerLabel = new Map([...labels].map(([id, label]) => [id, label.full]));
  const byGroup = new Map(assignments.map((a) => [a.transportGroup, a]));
  const recording = new Set(recordingRows.map((r) => r.channelId));
  const samplesByChannel = new Map<number, (SignalSample & { startAt: Date })[]>();
  const unwatchable = new Set(channelRows.filter((c) => c.access === 'none').map((c) => c.id));
  for (const r of signalRows) {
    const list = samplesByChannel.get(r.channelId) ?? [];
    list.push({
      programId: r.programId,
      programName: r.programName,
      tei: r.tei ?? 0,
      ccErrors: r.ccErrors ?? 0,
      // 契約していない局は録画全体が暗号のままなので、数を出さない
      scrambled: unwatchable.has(r.channelId) ? 0 : (r.scrambled ?? 0),
      durationMs: r.durationMs ?? 0,
      startAt: r.startAt,
    });
    samplesByChannel.set(r.channelId, list);
  }
  const hostById = new Map(hostRows.map((h) => [h.id, h]));
  const tunerById = new Map(tunerRows.map(({ t }) => [t.id, t]));
  const converts = new Map(convertRows.map((r) => [r.channelId, r]));
  const hour = jstHour(now);

  return {
    storeMode,
    channels: channelRows.map((c) => {
      // 使うチューナーは全録している局のみ（同じ電波の主チャンネルを録っていても、録っていない局には出さない）
      const assigned = c.timeshiftEnabled ? byGroup.get(c.transportGroup) : undefined;
      const number =
        c.type === 'GR' ? terrestrialChannelNumber(c.remoteControlKeyId, c.serviceId) : null;
      const samples = samplesByChannel.get(c.id) ?? [];
      const host = hostById.get(tunerById.get(assigned?.tunerId ?? -1)?.hostId ?? -1);
      const v = converts.get(c.id);
      const store = storeCounts.get(c.id);
      return {
        id: c.id,
        name: c.name,
        type: c.type,
        transportGroup: c.transportGroup,
        number: channelNumberLabel(c.type, c.remoteControlKeyId, c.serviceId),
        isSub: number?.isSub ?? false,
        timeshiftEnabled: c.timeshiftEnabled,
        recording: recording.has(c.id),
        inKeepHours: (c.keepHoursMask & (1 << hour)) !== 0,
        keepHoursMask: c.keepHoursMask,
        tunerName: assigned === undefined ? null : (tunerLabel.get(assigned.tunerId) ?? null),
        sharedWith: assigned?.mirakcServiceIds.length ?? 0,
        quality: c.quality,
        retentionDays: c.retentionDays,
        ringDays: Number(c.ringDays),
        signalToday: summarizeSignalDay(
          samples.filter((x) => x.startAt >= todayStart),
          perMinute,
        ),
        signalWeek: summarizeSignalDay(samples, perMinute),
        scrambleToday: countScrambledPrograms(
          samples.filter((x) => x.startAt >= todayStart),
          perMinute,
        ),
        scrambleWeek: countScrambledPrograms(samples, perMinute),
        remoteHost: host === undefined || host.kind === 'local' ? null : hostLabel(host),
        convertQueued: v?.queued ?? 0,
        convertActive: v?.active ?? 0,
        convertFailed: v?.failed ?? 0,
        storeCopying: store?.copying ?? 0,
        storePending: store?.pending ?? 0,
        storeFailed: store?.failed ?? 0,
      };
    }),
    storages: storageRows.map((s) => ({
      id: s.id,
      name: s.name,
      displayName: s.displayName,
      kind: s.kind,
      path: s.path,
      totalBytes: s.totalBytes,
      usedBytes: s.usedBytes,
      measuredAt: s.measuredAt,
    })),
    keptBroadcast: kept,
    history: eventRows.map((r) => ({
      id: r.id,
      kind: r.kind,
      title: notificationTitle(r.kind),
      message: r.message,
      at: r.createdAt,
    })),
    hosts: hostRows.map((h) => ({ name: h.name, status: h.status, lastSeenAt: h.lastSeenAt })),
    cmLogoMismatch: mismatchRows.flatMap((r) =>
      r.since === null ? [] : [{ channelId: r.channelId, name: r.name, since: r.since }],
    ),
    storageMarkerMissing,
    generatedAt: now,
  };
}
