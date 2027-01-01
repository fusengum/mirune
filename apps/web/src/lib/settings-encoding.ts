/**
 * 変換の設定の読み書き。
 *
 * ワーカーごとのエンコーダー・同時実行数・変換する時間帯と、1日分を処理しきれるかの見積もり、
 * ジャンル別の変換プロファイルの一覧を扱う。`workers`・`encode_profiles`・`jobs`などを読み、
 * 書き込むのは`saveWorkerSettings`の`workers`のみ。
 *
 * @see docs/design/encoders.md §5.2
 * @module
 */
import { and, asc, desc, eq, gte, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  type Database,
  channels,
  encodeProfiles,
  jobs,
  programMedia,
  qualityRules,
  workers,
} from '@mirune/shared/db';
import {
  CM_DETECT_CONCURRENCY_MAX,
  type EncodeBackend,
  type EncodeCapacity,
  type EncoderId,
  type QualityParams,
  type WorkerSettings,
  countKeepHours,
  defaultQualityParams,
  encodeBackendValues,
  isReadyBackend,
  isReadyStreamBackend,
  isUnavailableBackend,
  parseCapableEncoders,
  qualityParamsSchema,
  speedFactorOf,
} from '@mirune/shared/domain';
import { capacityOf } from './encode-plan';
import { normalizeDisplayName } from './host-label';

/** 変換の設定画面に出すワーカー1台 */
export interface SettingsWorker {
  id: number;
  /** 内部の名前（MIRUNE_WORKER_NAME）。画面には出さない（workerLabelを使う） */
  name: string;
  /** 利用者が付けた名前。nullなら役割から決める */
  displayName: string | null;
  roles: string[];
  flavor: 'nvidia' | 'intel' | 'amd' | 'cpu';
  encodeBackend: EncodeBackend;
  /** 変換が失敗し続けたとき、最後の試行をソフトウェアで行う（workers.software_fallback） */
  softwareFallback: boolean;
  /** このマシンで使える変換のエンコーダー（workers.capabilitiesのencoders）。古い行や未起動でnullなら絞り込まない */
  availableEncoders: EncoderId[] | null;
  /** 視聴のためのトランスコードに使うエンコーダー */
  streamBackend: EncodeBackend;
  concurrency: number;
  /** CMの位置を同時に調べる数の上限（cm-detection.md §4.22） */
  cmDetectConcurrency: number;
  /** CMの位置を調べるツールが揃っている（workers.capabilitiesのcm） */
  cmCapable: boolean;
  /** 変換する時間帯の開始（時。0〜23）。時間帯を決めていなければnull */
  windowStart: number | null;
  /** 変換する時間帯の終了（時。0〜24）。時間帯を決めていなければnull */
  windowEnd: number | null;
  status: 'online' | 'offline' | 'unknown';
  /** 最後にハートビートを受けた時刻。受けたことがなければnull */
  lastHeartbeatAt: Date | null;
  /** 直近7日の変換から求めた倍速。記録がなければnull */
  speedFactor: number | null;
}

/** 変換の設定画面に出すジャンル別の変換プロファイル */
export interface SettingsProfile {
  id: number;
  name: string;
  /** 使うジャンルの大分類（ARIBの番号） */
  genreLv1: number[];
  fpsMode: 'cfr60' | 'film24' | 'vfr';
  deinterlace: 'bwdif' | 'bob' | 'none';
  qualityParams: QualityParams;
  /** 追加の指定（外部コマンドの生の引数）の数。画面では編集せず、あるかどうかのみ見せる */
  extraArgsCount: number;
  /** 同梱のプロファイルか */
  isBuiltin: boolean;
  /** 並びの順（小さいほど先） */
  sortOrder: number;
  /** この設定を使っているルールの件数と、局の既定にしている局の数 */
  usedBy: { rules: number; channels: number };
}

/** 変換の設定画面に出す内容 */
export interface EncodingSettings {
  workers: SettingsWorker[];
  profiles: SettingsProfile[];
  capacity: EncodeCapacity;
  /** 1日に変換する番組の長さの合計（全録する局の残す時間帯の合計） */
  contentHoursPerDay: number;
}

export { capacityOf, isWorkerAlive } from './encode-plan';

const SPEED_WINDOW_DAYS = 7;

/**
 * 変換の設定を読む。
 *
 * @param db - DBの接続
 * @param now - 現在の時刻。倍速を求める期間と、ワーカーの生存の判定に使う
 * @returns ワーカー、プロファイル、1日分を処理しきれるかの見積もり
 */
export async function loadEncodingSettings(
  db: Database,
  now: Date = new Date(),
): Promise<EncodingSettings> {
  const since = new Date(now.getTime() - SPEED_WINDOW_DAYS * 86_400_000);
  const [workerRows, profileRows, channelRows, jobRows, ruleUse, channelUse] = await Promise.all([
    db.select().from(workers).orderBy(asc(workers.id)),
    db.select().from(encodeProfiles).orderBy(asc(encodeProfiles.sortOrder), asc(encodeProfiles.id)),
    db
      .select({ mask: channels.keepHoursMask })
      .from(channels)
      .where(eq(channels.timeshiftEnabled, true)),
    db
      .select({
        durationMs: programMedia.durationMs,
        totalSeconds: sql<string | null>`${jobs.metrics} ->> 'totalSeconds'`,
        encoder: sql<string | null>`${jobs.metrics} ->> 'encoder'`,
      })
      .from(jobs)
      .innerJoin(programMedia, eq(jobs.mediaId, programMedia.id))
      .where(
        and(
          eq(jobs.kind, 'convert'),
          eq(jobs.state, 'completed'),
          isNotNull(jobs.finishedAt),
          gte(jobs.finishedAt, since),
        ),
      )
      .orderBy(desc(jobs.finishedAt))
      .limit(500),
    db
      .select({ profileId: qualityRules.profileId, count: sql<number>`count(*)::int` })
      .from(qualityRules)
      .where(isNotNull(qualityRules.profileId))
      .groupBy(qualityRules.profileId),
    db
      .select({ profileId: channels.defaultProfileId, count: sql<number>`count(*)::int` })
      .from(channels)
      .where(isNotNull(channels.defaultProfileId))
      .groupBy(channels.defaultProfileId),
  ]);
  const rulesByProfile = new Map(ruleUse.map((row) => [row.profileId, row.count]));
  const channelsByProfile = new Map(channelUse.map((row) => [row.profileId, row.count]));
  // 変換の履歴はworkerごとには結びついていない（jobs.worker_idは未使用）ので、倍速はエンコーダーごとに1つ。
  // 自動のworkerは、何で変換したかを問わない
  const speedOf = (backend: EncodeBackend) =>
    speedFactorOf(
      jobRows
        .filter((row) => backend === 'auto' || row.encoder === backend)
        .map((row) => ({
          durationMs: row.durationMs ?? 0,
          totalSeconds: Number(row.totalSeconds ?? 0),
        })),
    );
  const list: SettingsWorker[] = workerRows.map((w) => ({
    id: w.id,
    name: w.name,
    displayName: w.displayName,
    roles: w.roles,
    flavor: w.flavor,
    encodeBackend: w.encodeBackend,
    softwareFallback: w.softwareFallback,
    availableEncoders: parseCapableEncoders(w.capabilities),
    streamBackend: w.streamBackend,
    concurrency: w.concurrency,
    cmDetectConcurrency: w.cmDetectConcurrency,
    cmCapable: isCmCapable(w.capabilities),
    windowStart: w.encodeWindowStart,
    windowEnd: w.encodeWindowEnd,
    status: w.status,
    lastHeartbeatAt: w.lastHeartbeatAt,
    speedFactor: speedOf(w.encodeBackend),
  }));
  const contentHoursPerDay = channelRows.reduce((sum, row) => sum + countKeepHours(row.mask), 0);
  return {
    workers: list,
    profiles: profileRows.map((p) => ({
      id: p.id,
      name: p.name,
      genreLv1: p.genreLv1,
      fpsMode: p.fpsMode,
      deinterlace: p.deinterlace,
      qualityParams: parseQualityParams(p.qualityParams),
      extraArgsCount: p.extraArgs.length,
      isBuiltin: p.isBuiltin,
      sortOrder: p.sortOrder,
      usedBy: {
        rules: rulesByProfile.get(p.id) ?? 0,
        channels: channelsByProfile.get(p.id) ?? 0,
      },
    })),
    capacity: capacityOf(list, contentHoursPerDay, now),
    contentHoursPerDay,
  };
}

/**
 * `workers.capabilities`にCMのツール（cm）があるかを調べる。
 *
 * @param capabilities - `workers.capabilities`の値
 * @returns あるときtrue
 */
const isCmCapable = (capabilities: unknown): boolean =>
  typeof capabilities === 'object' &&
  capabilities !== null &&
  (capabilities as Record<string, unknown>).cm === true;

/**
 * 保存してある画質の値を読む。読めなければ同梱の既定の値にする（画面が壊れないように）。
 *
 * @param value - 保存してある値
 * @returns 画質の値
 */
function parseQualityParams(value: unknown): QualityParams {
  const parsed = qualityParamsSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  return defaultQualityParams;
}

/** ワーカーの設定の保存の入力のスキーマ */
export const workerSaveSchema = z.object({
  /** 画面に表示する名前。空なら既定の呼び方に戻す。省けば変えない */
  displayName: z.string().max(80).nullable().optional(),
  encodeBackend: z.enum(encodeBackendValues),
  /** 視聴のためのトランスコードに使うエンコーダー。省けば変えない */
  streamBackend: z.enum(encodeBackendValues).optional(),
  concurrency: z.number().int().min(1).max(8),
  /** ソフトウェアへの切り替え。省けば変えない */
  softwareFallback: z.boolean().optional(),
  /** CMの位置を同時に調べる数の上限。省けば変えない */
  cmDetectConcurrency: z.number().int().min(1).max(CM_DETECT_CONCURRENCY_MAX).optional(),
  windowStart: z.number().int().min(0).max(23).nullable(),
  windowEnd: z.number().int().min(0).max(24).nullable(),
});
export type WorkerSave = z.infer<typeof workerSaveSchema>;

/** ワーカーの設定の保存の結果 */
export type WorkerSaveResult =
  | { ok: true; name: string; settings: WorkerSettings }
  | { ok: false; error: 'not_found' | 'not_ready' | 'unavailable' | 'invalid_window' };

/**
 * ワーカーの設定を保存する。準備中のエンコーダーは選べない。
 * そのマシンで使えないと分かっているエンコーダー（capabilitiesのencodersにない）も選べない（docs/design/encoders.md §5.2）
 *
 * @param db - DBの接続
 * @param workerId - ワーカーの番号
 * @param input - 保存する設定
 * @returns 保存した設定。選べないエンコーダー・時間帯の指定の不備・ワーカーがないときは理由
 */
export async function saveWorkerSettings(
  db: Database,
  workerId: number,
  input: WorkerSave,
): Promise<WorkerSaveResult> {
  if (!isReadyBackend(input.encodeBackend)) return { ok: false, error: 'not_ready' };
  if (input.streamBackend !== undefined && !isReadyStreamBackend(input.streamBackend)) {
    return { ok: false, error: 'not_ready' };
  }
  if ((input.windowStart === null) !== (input.windowEnd === null)) {
    return { ok: false, error: 'invalid_window' };
  }
  const [current] = await db
    .select({ capabilities: workers.capabilities })
    .from(workers)
    .where(eq(workers.id, workerId));
  if (current === undefined) return { ok: false, error: 'not_found' };
  const available = parseCapableEncoders(current.capabilities);
  if (isUnavailableBackend(available, input.encodeBackend)) {
    return { ok: false, error: 'unavailable' };
  }
  const updated = await db
    .update(workers)
    .set({
      encodeBackend: input.encodeBackend,
      ...(input.softwareFallback === undefined ? {} : { softwareFallback: input.softwareFallback }),
      ...(input.streamBackend === undefined ? {} : { streamBackend: input.streamBackend }),
      concurrency: input.concurrency,
      ...(input.cmDetectConcurrency === undefined
        ? {}
        : { cmDetectConcurrency: input.cmDetectConcurrency }),
      encodeWindowStart: input.windowStart,
      encodeWindowEnd: input.windowEnd,
      ...(input.displayName === undefined
        ? {}
        : { displayName: normalizeDisplayName(input.displayName) }),
    })
    .where(eq(workers.id, workerId))
    .returning({
      name: workers.name,
      streamBackend: workers.streamBackend,
      softwareFallback: workers.softwareFallback,
      cmDetectConcurrency: workers.cmDetectConcurrency,
    });
  const row = updated[0];
  if (row === undefined) return { ok: false, error: 'not_found' };
  return {
    ok: true,
    name: row.name,
    settings: {
      encodeBackend: input.encodeBackend,
      streamBackend: row.streamBackend,
      softwareFallback: row.softwareFallback,
      concurrency: input.concurrency,
      windowStart: input.windowStart,
      windowEnd: input.windowEnd,
      cmDetectConcurrency: row.cmDetectConcurrency,
    },
  };
}
