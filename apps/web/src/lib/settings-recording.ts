/**
 * 全録の設定の読み書き。
 *
 * ブラウザでも使う純粋な部分（台数の判定、選択肢）は`settings-plan.ts`にある（このファイルはDBにつなぐので、
 * クライアントの部品からは型のみを読む）。読み出しは画面とAPIが同じ形を使い、保存は
 * 「検証、行の更新、リビジョン（`config_revisions`）、反映の依頼」を1つのトランザクションにまとめる。
 * 台数が足りない、設定を作れない構成は何も保存しない。
 *
 * @module
 */
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  type Database,
  type Queryable,
  type RevisionSummary,
  channels,
  carryPendingRevisions,
  createRevision,
  listRevisions,
  loadMirakcSnapshot,
  lockTunerSettings,
  loadPinnedTuners,
  loadPreviousRings,
  loadShardPorts,
  pendingRevisions,
  programMedia,
  readSetting,
  readSettings,
  storages,
  tunerHosts,
  tuners,
  writeSetting,
} from '@mirune/shared/db';
import {
  type ConvertedRates,
  type DecideTunerRolesResult,
  type PinnedTuner,
  type TunerPlanIssue,
  type TunerRoleMode,
  TUNER_ROLE_MODES,
  decideTunerRoles,
  hostDecodesUpstream,
  hostLabel,
  planTuners,
  switchesToAutoWithoutDetection,
  qualityTiers,
  channelNumberLabel,
  terrestrialChannelNumber,
  type ReserveWindow,
  type StoreMode,
} from '@mirune/shared/domain';
import { type ApplyImpact, appliesImmediately } from './apply-impact';
import { loadReserveWindows } from './reservations';
import { autoDecodeNeedsDetectionText } from './setup-messages';
import { loadChannelStoreCopyCounts } from './store-copy-status';
import { loadConvertedRates } from './converted-rates';
import { type CustomCommandPolicy, loadCustomCommandPolicy } from './custom-command';
import { reserveKeepIssue, toRoleTuners, withHostEdits } from './settings-plan';
import { loadWarningCounts, withUnconverted } from './detached-unconverted';
import type { WarningCounts } from './warning-counts';
import {
  type MirakcSnapshot,
  type RevisionWarning,
  type PreviousRing,
  type ShardPort,
  applyEdits,
  nextMaintenanceAt,
  planRevisions,
} from '@mirune/shared/mirakc-plan';

/** 全録の設定画面に出すチューナー1台 */
export interface SettingsTuner {
  id: number;
  hostId: number;
  hostName: string;
  name: string;
  band: 'gr' | 'bs_cs' | 'any';
  /** BS・CSのアンテナへ給電する（このマシンのチューナーのみ） */
  lnbPower: boolean;
  role: 'timeshift' | 'reserve' | 'unused';
  sortOrder: number;
  /** 機種プリセットのid（手入力ならnull）。初期設定ウィザードの編集で使う */
  preset: string | null;
  /** 受信コマンド（このマシンのチューナーのみ。画面では「受信の設定」と呼ぶ）。初期設定ウィザードの編集で使う */
  command: string | null;
  /** ネットワーク越しのチューナーの、相手の番号 */
  remoteIndex: number | null;
}

/** 全録の設定画面に出す局1つ */
export interface SettingsChannel {
  id: number;
  mirakcServiceId: number;
  name: string;
  type: 'GR' | 'BS' | 'CS';
  transportGroup: string;
  /** 3桁の番号（地デジはリモコンの番号、BS・CSは放送の番号）。分からなければnull */
  number: string | null;
  /** サブチャンネル（番号の末尾が1でない）。画面では主チャンネルの下に畳む */
  isSub: boolean;
  timeshiftEnabled: boolean;
  /** 残す時間帯（24時間のビットマスク。ビットnが「n時台」） */
  keepHoursMask: number;
  /** DR（放送画質）を視聴できる日数 */
  ringDays: number;
  quality: 'high' | 'standard' | 'long';
  /** 変換済みを保持する日数 */
  retentionDays: number;
  /** 全録の録画先の番号。決めていなければnull */
  ringStorageId: number | null;
  /** 実際に録画した量から求めたGB/時。まだ測っていなければnull */
  measuredGbPerHour: number | null;
  /** 実際に変換した番組から求めた画質ごとのGB/時（直近30日）。なければnullで既定値 */
  measuredConverted: ConvertedRates | null;
  /** 契約していないため見られない有料の局（「￥」。docs/design/paid-channels-remote-card.md §2.4） */
  unwatchable?: boolean;
  /** 見られるかを最後に確かめた日時 */
  accessCheckedAt?: Date | null;
  /** 有料の局か（SDT。nullは読めていない） */
  paid?: boolean | null;
  /** 見られるか（ok・card＝見られる、none＝見られない、null＝まだ確かめていない） */
  access?: 'ok' | 'card' | 'none' | null;
}

/** 全録の設定画面に出す保存先1つ */
export interface SettingsStorage {
  id: number;
  /** 内部の名前。画面には出さない（storageLabelsを使う） */
  name: string;
  /** 利用者が付けた名前。nullなら種類とディレクトリから決める */
  displayName: string | null;
  kind: 'ring' | 'archive';
  /** 保存先のディレクトリ */
  path: string;
  totalBytes: number;
  usedBytes: number;
  /** 容量を測った時刻。測っていなければnull */
  measuredAt: Date | null;
  enabled: boolean;
}

/** 全録の設定画面に出すマシン1台 */
export interface SettingsHost {
  id: number;
  /** 内部の名前。画面には出さない（hostLabelを使う） */
  name: string;
  /** 利用者が付けた名前。nullなら種類から決める */
  displayName: string | null;
  kind: 'local' | 'mirakc' | 'mirakurun';
  /** ネットワーク越しのマシンのURL。このマシンならnull */
  baseUrl: string | null;
  /** ほかの録画に譲る（ネットワーク越しのマシンのみ。docs/design/tuner-pc.md §5） */
  yieldToOthers: boolean;
  /** 復号する場所（ネットワーク越しのマシンのみ） */
  decodeSetting: 'auto' | 'upstream' | 'server';
  /** 自動の判定の結果。nullは判定できていない */
  decodeDetected: 'upstream' | 'server' | null;
  /** 復号する場所を最後に判定した時刻 */
  decodeCheckedAt: Date | null;
  /** 設定と判定から決めた「マシン側で復号済み」（mirakcの設定の下書きに使う） */
  upstreamDecoded: boolean;
  status: 'online' | 'offline' | 'unknown';
  /** 最後に応答を確かめた時刻 */
  lastSeenAt: Date | null;
  /** Miruneのインストーラーで用意したチューナーPCの更新が必要（docs/design/release-update.md §10） */
  needsUpdate?: boolean;
}

/** 全録の設定 */
export interface RecordingSettings {
  hosts: SettingsHost[];
  tuners: SettingsTuner[];
  channels: SettingsChannel[];
  storages: SettingsStorage[];
  minReserve: { gr: number; bsCs: number };
  /** チューナーの用途の決め方（自動／手動。docs/design/settings-rethink.md §6） */
  roleMode: TunerRoleMode;
  maintenanceTime: string;
  /** 配置パターンと、予約・視聴（B）をMiruneが管理するか。ブラウザ側の見積もりが使う */
  deployment: { pattern: number | null; manageMirakcB: boolean };
  /** 直近のリビジョン */
  revisions: RevisionSummary[];
  /**
   * 今の全録のチューナーの割り当て。画面の割り当ての表示と保存前の見積もりを、サーバーが設定を作るときと同じにする
   * （docs/design/timeshift-hot-change.md §4.2）
   */
  pinnedTuners: PinnedTuner[];
  /** 全録の形（チューナーごとの全録ならshards）。保存の確認の文を変える */
  timeshiftLayout: 'single' | 'shards';
  /** 今のチューナー別のmirakcのポート。保存前の見積もり（途切れる局）を、サーバーと同じにする */
  shardPorts: ShardPort[];
  /** 今の全録のリング（チャンクの大きさを引き継ぐ）。保存前の見積もり（DRが消える警告）を、サーバーと同じにする */
  previousRings: PreviousRing[];
  /** 受信コマンドの手入力が使えるか（使えない理由）。画面は、使えないとき受信の設定を表示だけにする（docs/design/tuner-command.md） */
  customCommand: CustomCommandPolicy;
  /** Bで録るMiruneの予約の時間。保存の確認の文に、重なる予約の時刻を出す */
  reserveWindows: ReserveWindow[];
  /** 保存の確認の警告に添える数（チューナーで録画する予約、局ごとの未変換の番組） */
  warningCounts: WarningCounts;
  /** 番組の残し方（変換して残す／DR（放送画質）のまま残す。docs/design/dr-store.md） */
  storeMode: StoreMode;
  /** まだ始まっていない変換待ちの番組の数（番組の残し方を変えるときの確認の文に出す） */
  queuedConverts: number;
  /** DR（放送画質）を残す処理を待っている（まだ始まっていない）番組の数。変換して残すに変えると、変換の対象に戻る */
  pendingStoreCopies: number;
}

/**
 * 全録の設定を読む。
 *
 * @param db - DBの接続
 * @returns 全録の設定
 */
export async function loadRecordingSettings(db: Database): Promise<RecordingSettings> {
  const [
    hostRows,
    tunerRows,
    channelRows,
    storageRows,
    [minGr, minBs, roleMode, maintenanceTime, pattern, manageMirakcB, timeshiftLayout, storeMode],
    revisions,
    convertedRates,
    pinnedTuners,
    shardPorts,
    previousRings,
    customCommand,
    reserveWindows,
    warningCounts,
    [queued],
    storeCounts,
    tunerPc,
  ] = await Promise.all([
    db.select().from(tunerHosts).orderBy(asc(tunerHosts.id)),
    db
      .select({ t: tuners, hostName: tunerHosts.name })
      .from(tuners)
      .innerJoin(tunerHosts, eq(tuners.hostId, tunerHosts.id))
      .orderBy(asc(tuners.sortOrder), asc(tuners.id)),
    db.select().from(channels).orderBy(asc(channels.sortOrder), asc(channels.id)),
    db.select().from(storages).orderBy(asc(storages.id)),
    readSettings(db, [
      'tuners.min_reserve_gr',
      'tuners.min_reserve_bs_cs',
      'tuners.role_mode',
      'maintenance.time',
      'deployment.pattern',
      'deployment.manage_mirakc_b',
      'mirakc.timeshift_layout',
      'store.mode',
    ]),
    listRevisions(db, 5),
    loadConvertedRates(db),
    loadPinnedTuners(db),
    loadShardPorts(db),
    loadPreviousRings(db),
    loadCustomCommandPolicy(db),
    loadReserveWindows(db, new Date()),
    loadWarningCounts(db),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(programMedia)
      .where(
        and(
          eq(programMedia.kind, 'converted'),
          eq(programMedia.status, 'queued'),
          isNull(programMedia.deletedAt),
        ),
      ),
    loadChannelStoreCopyCounts(db),
    readSetting(db, 'machines.tuner_pc'),
  ]);
  return {
    hosts: hostRows.map((h) => ({
      id: h.id,
      name: h.name,
      displayName: h.displayName,
      kind: h.kind,
      baseUrl: h.baseUrl,
      yieldToOthers: h.yieldToOthers,
      decodeSetting: h.decodeSetting,
      decodeDetected: h.decodeDetected,
      decodeCheckedAt: h.decodeCheckedAt,
      upstreamDecoded: hostDecodesUpstream(h),
      status: h.status,
      lastSeenAt: h.lastSeenAt,
      needsUpdate: tunerPc[String(h.id)]?.needsUpdate === true,
    })),
    tuners: tunerRows.map(({ t, hostName }) => ({
      id: t.id,
      hostId: t.hostId,
      hostName,
      name: t.name,
      band: t.band,
      lnbPower: t.lnbPower,
      role: t.role,
      sortOrder: t.sortOrder,
      preset: t.preset,
      command: t.command,
      remoteIndex: t.remoteIndex,
    })),
    channels: channelRows.map((c) => {
      const number =
        c.type === 'GR' ? terrestrialChannelNumber(c.remoteControlKeyId, c.serviceId) : null;
      return {
        id: c.id,
        mirakcServiceId: c.mirakcServiceId,
        name: c.name,
        type: c.type,
        transportGroup: c.transportGroup,
        number: channelNumberLabel(c.type, c.remoteControlKeyId, c.serviceId),
        isSub: number?.isSub ?? false,
        timeshiftEnabled: c.timeshiftEnabled,
        keepHoursMask: c.keepHoursMask,
        ringDays: Number(c.ringDays),
        quality: c.quality,
        retentionDays: c.retentionDays,
        ringStorageId: c.ringStorageId,
        measuredGbPerHour: c.measuredGbPerHour === null ? null : Number(c.measuredGbPerHour),
        measuredConverted: convertedRates.get(c.id) ?? null,
        unwatchable: c.access === 'none',
        accessCheckedAt: c.accessCheckedAt,
        paid: c.paid,
        access: c.access,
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
      enabled: s.enabled,
    })),
    minReserve: { gr: minGr, bsCs: minBs },
    roleMode,
    maintenanceTime,
    deployment: { pattern, manageMirakcB },
    revisions,
    pinnedTuners,
    timeshiftLayout,
    shardPorts,
    previousRings,
    customCommand,
    reserveWindows,
    warningCounts,
    storeMode,
    queuedConverts: queued?.count ?? 0,
    pendingStoreCopies: [...storeCounts.values()].reduce((sum, c) => sum + c.pending, 0),
  };
}

/** 全録の設定の保存の入力のスキーマ */
export const recordingSaveSchema = z.object({
  tuners: z.array(
    z.object({ id: z.number().int().positive(), role: z.enum(['timeshift', 'reserve', 'unused']) }),
  ),
  channels: z.array(
    z.object({
      id: z.number().int().positive(),
      timeshiftEnabled: z.boolean(),
      ringDays: z.number().positive().max(30),
      quality: z.enum(qualityTiers),
      retentionDays: z.number().int().positive().max(3650),
      ringStorageId: z.number().int().positive().nullable(),
    }),
  ),
  applyMode: z.enum(['now', 'maintenance']),
  /**
   * 全録のチューナーの割り当てを、今の割り当てを使わずにチューナーの順番どおりに決め直す（「割り当てを順番どおりに
   * やり直す」）。省けばfalse：録っている局のチューナーは変えない
   */
  reassign: z.boolean().optional(),
  /**
   * チューナーの用途の決め方。省けば今のまま。自動のときはサーバーが用途を決め直し、tunersの値は使わない
   * （手動から自動に変える保存では、使っていない全録用のチューナーも予約・視聴用に直す）
   */
  roleMode: z.enum(TUNER_ROLE_MODES).optional(),
  /** 予約・視聴用に最低限残す台数。省けば今の設定のまま */
  minReserve: z
    .object({ gr: z.number().int().min(0).max(16), bsCs: z.number().int().min(0).max(16) })
    .optional(),
  /**
   * ネットワーク越しのマシンの「ほかの録画に譲る」と「復号する場所」。用途と一緒に1つのリビジョンにまとめて保存する
   * （設定「マシンとチューナー」の「変更を保存」）。省けば変えない
   */
  hosts: z
    .array(
      z.object({
        id: z.number().int().positive(),
        yieldToOthers: z.boolean().optional(),
        decodeSetting: z.enum(['auto', 'upstream', 'server']).optional(),
      }),
    )
    .optional(),
});
export type RecordingSave = z.infer<typeof recordingSaveSchema>;

/** 全録の設定の保存の結果 */
export type RecordingSaveResult =
  | {
      ok: true;
      /** 作ったリビジョン。空ならmirakcの設定は変わらない（反映なし） */
      revisions: { id: number; target: 'mirakc_a' | 'mirakc_b'; scheduledAt: Date }[];
      supersededIds: number[];
      warnings: RevisionWarning[];
      restartsTimeshift: boolean;
      scheduledAt: Date | null;
      /** チューナーごとの全録で、途切れる局がないので時刻を選ばせずにすぐ反映した */
      immediate: boolean;
      /** チューナーごとの全録で、反映すると全録が途切れる局の名前 */
      interruptedTimeshift: string[];
    }
  | { ok: false; error: 'invalid'; issues: string[] };

/**
 * 保存の反映が何を途切れさせるかを求める（`apply-impact.ts`）。反映待ちの全録のリビジョンは今のpendingから決める。
 * 設定のマシンの保存（`settings-machines.ts`）も使う。
 *
 * @param shards - チューナーごとの全録か（全録の形の設定`mirakc.timeshift_layout`が`shards`）
 * @param plan - 作るリビジョンの計画
 * @param pending - 反映待ちのリビジョン
 * @param reserveWindows - 予約・視聴用のmirakc（mirakc B）で録る予約の時間
 * @returns 反映が途切れさせるもの
 */
export function applyImpactOf(
  shards: boolean,
  plan: Extract<ReturnType<typeof planRevisions>, { ok: true }>,
  pending: readonly { target: 'mirakc_a' | 'mirakc_b' }[],
  reserveWindows?: readonly ReserveWindow[],
): ApplyImpact {
  return {
    shards,
    restartsTimeshift: plan.revisions.some((r) => r.target === 'mirakc_a'),
    restartsReserve: plan.revisions.some((r) => r.target === 'mirakc_b'),
    interrupted: plan.interruptedTimeshift,
    pendingTimeshift: pending.some((r) => r.target === 'mirakc_a'),
    ...(reserveWindows === undefined ? {} : { reserveWindows }),
  };
}

/** 保存が外に頼むこと */
export interface RecordingSaveDeps {
  /** 反映の依頼を積む。積めなければ例外（保存はできている） */
  enqueue: (revisionId: number, scheduledAt: Date) => Promise<void>;
  /** 取り消したリビジョンの依頼を取り下げる */
  cancel: (revisionIds: readonly number[]) => Promise<void>;
  /** 現在の時刻を返す。省けばシステムの時刻（テストで差し替える） */
  now?: () => Date;
  /** 前と同じ設定でも、管理するすべての対象のリビジョンを作る（初期設定の開始。まだ何も反映していないため） */
  forceAllTargets?: boolean;
}

/**
 * 保存の前の検証だけを行う（画面の「チューナーの台数」の答え合わせ）。
 *
 * @param db - DBの接続
 * @param input - 保存する設定
 * @returns 検証に通ったときは警告と、全録が途切れるか、mirakcの設定が変わるか。通らなければ理由
 */
export async function checkRecordingSave(
  db: Database,
  input: RecordingSave,
): Promise<
  | { ok: true; warnings: RevisionWarning[]; restartsTimeshift: boolean; changes: boolean }
  | { ok: false; issues: string[] }
> {
  const { before, after, deployment, decision } = await snapshotsFor(db, input);
  const plan = planRevisions(before, after, deployment, { reassign: input.reassign === true });
  if (!plan.ok) return { ok: false, issues: plan.issues };
  if (decision?.overKeep === true) return { ok: false, issues: [reserveKeepIssue(decision)] };
  const { revisions } = carryPendingRevisions(
    plan.revisions,
    input.applyMode === 'now' ? await pendingRevisions(db) : [],
    input.applyMode,
  );
  return {
    ok: true,
    // 全録から外す局には、まだ変換していない番組の数を添える（保存の前の確認に出す）
    warnings: await withUnconverted(db, plan.warnings),
    restartsTimeshift: revisions.some((r) => r.target === 'mirakc_a'),
    changes: revisions.length > 0,
  };
}

/**
 * 保存の入力を当てる前と後のmirakcの設定の元データを作る。
 *
 * 用途が自動なら、全録する局（この保存のあと）からサーバーが用途を決め直す。
 *
 * @param db - DBの接続、またはトランザクション
 * @param input - 保存する設定
 * @returns 前と後のスナップショット、配置、用途の決め方、決め直した結果
 */
async function snapshotsFor(db: Queryable, input: RecordingSave) {
  const hostEdits = input.hosts ?? [];
  const [before, [pattern, manageMirakcB, minGr, minBs, storedMode], hostRows] = await Promise.all([
    loadMirakcSnapshot(db, { remoteTunerPriority: 0, upstreamDecoded: false }),
    readSettings(db, [
      'deployment.pattern',
      'deployment.manage_mirakc_b',
      'tuners.min_reserve_gr',
      'tuners.min_reserve_bs_cs',
      'tuners.role_mode',
    ]),
    hostEdits.length === 0 ? Promise.resolve([]) : db.select().from(tunerHosts),
  ]);
  // マシンの変更は、用途を決める前に当てる（ほかの録画に譲るマシンのチューナーは、全録に後回しで使う）
  const edited = new Map(withHostEdits(hostRows, hostEdits).map((h) => [h.id, h]));
  const base: MirakcSnapshot =
    hostEdits.length === 0
      ? before
      : {
          ...before,
          hosts: before.hosts.map((h) => {
            const e = edited.get(h.id);
            return e === undefined
              ? h
              : { ...h, yieldToOthers: e.yieldToOthers, upstreamDecoded: e.upstreamDecoded };
          }),
        };
  const minReserve = input.minReserve ?? { gr: minGr, bsCs: minBs };
  const roleMode = input.roleMode ?? storedMode;
  let tunerEdits: RecordingSave['tuners'] = input.tuners;
  let decision: DecideTunerRolesResult | null = null;
  if (roleMode === 'auto') {
    // 自動：画面から来た用途は使わず、全録する局（この保存のあと）からサーバーが決め直す
    const withChannels = applyEdits(base, { tuners: [], channels: input.channels });
    decision = decideTunerRoles({
      tuners: toRoleTuners(base.tuners, base.hosts, pattern),
      channels: withChannels.channels.map((c) => ({
        id: c.id,
        name: c.name,
        mirakcServiceId: c.mirakcServiceId,
        type: c.type,
        transportGroup: c.transportGroup,
        timeshiftEnabled: c.timeshiftEnabled,
      })),
      pinned: input.reassign === true ? [] : (before.pinnedTuners ?? []),
      reserveManaged: manageMirakcB,
      minReserve,
      settle: storedMode === 'manual',
    });
    tunerEdits = decision.roles;
  }
  const after = applyEdits(base, { tuners: tunerEdits, channels: input.channels });
  return {
    before,
    after,
    deployment: { pattern, manageMirakcB, upstreamDecoded: pattern === 4 },
    minReserve,
    roleMode,
    storedMode,
    tunerEdits,
    decision,
  };
}

/**
 * 台数の検証の結果を、画面が解釈する文（`configIssueText`）にする。
 *
 * @param issues - 台数の検証の結果
 * @returns 文
 */
export function tunerIssueTexts(issues: readonly TunerPlanIssue[]): string[] {
  return issues.map((issue) =>
    issue.kind === 'timeshift_shortage'
      ? `全録用のチューナーが${issue.shortage}台足りない（${issue.channelNames.join('、')}）`
      : `予約・視聴用のチューナーが${issue.shortage}台足りない`,
  );
}

/**
 * 判定の結果がないまま「自動で判定する」へ変える保存を弾く。判定の結果がない自動は録画サーバーで復号するので、
 * チューナーのあるマシンで復号しているマシンでは、録画サーバーにカードがないと全録が止まる。
 *
 * @param tx - トランザクション
 * @param input - 保存する設定
 * @returns 理由。通るなら空
 */
async function autoDecodeIssues(tx: Queryable, input: RecordingSave): Promise<string[]> {
  const ids = (input.hosts ?? []).filter((h) => h.decodeSetting === 'auto').map((h) => h.id);
  if (ids.length === 0) return [];
  const rows = await tx.select().from(tunerHosts).where(inArray(tunerHosts.id, ids));
  return rows
    .filter((row) => switchesToAutoWithoutDetection(row, 'auto'))
    .map((row) => autoDecodeNeedsDetectionText(hostLabel(row)));
}

/**
 * 検証に通らない入力（存在しないID、選択肢にない値）を弾く。
 *
 * @param input - 保存する設定
 * @param snapshot - 今のmirakcの設定の元データ
 * @returns 理由。通るなら空
 */
function validateInput(input: RecordingSave, snapshot: MirakcSnapshot): string[] {
  const issues: string[] = [];
  const tunerIds = new Set(snapshot.tuners.map((t) => t.id));
  const channelIds = new Set(snapshot.channels.map((c) => c.id));
  const ringStorageIds = new Set(
    snapshot.storages.filter((s) => s.kind === 'ring' && s.enabled).map((s) => s.id),
  );
  for (const t of input.tuners) if (!tunerIds.has(t.id)) issues.push(`チューナー${t.id}がない`);
  for (const h of input.hosts ?? []) {
    const host = snapshot.hosts.find((row) => row.id === h.id);
    if (host === undefined) issues.push(`マシン${h.id}がない`);
    else if (host.kind === 'local' && h.yieldToOthers === true) {
      issues.push('このマシン（録画サーバー）には、ほかの録画に譲る設定は利用できない');
    } else if (host.kind === 'local' && h.decodeSetting !== undefined) {
      issues.push('このマシン（録画サーバー）では、復号する場所を選択できない');
    }
  }
  for (const c of input.channels) {
    if (!channelIds.has(c.id)) issues.push(`局${c.id}がない`);
    if (c.timeshiftEnabled && (c.ringStorageId === null || !ringStorageIds.has(c.ringStorageId))) {
      const name = snapshot.channels.find((row) => row.id === c.id)?.name ?? String(c.id);
      issues.push(`${name}：全録の録画先が決定していない、または使用できない`);
    }
  }
  return issues;
}

/**
 * 全録の設定を保存する。検証に通れば、tuners・channelsの行を更新し、変わる対象ごとにリビジョンを作って反映を頼む。
 * mirakcの設定が変わらない変更（画質・保持期間のみ）は行の更新だけで終わる。
 *
 * @param db - DBの接続
 * @param userId - 保存したユーザーの番号。記録しないときはnull
 * @param input - 保存する設定
 * @param deps - 反映の依頼を積む・取り下げる関数と、現在の時刻
 * @returns 保存の結果。検証に通らなければ`invalid`と理由
 */
export async function saveRecordingSettings(
  db: Database,
  userId: number | null,
  input: RecordingSave,
  deps: RecordingSaveDeps,
): Promise<RecordingSaveResult> {
  const now = deps.now ?? (() => new Date());

  // 読みから書きまでを1つのトランザクションで行う。別の保存や、午前4時の戻す処理と重なっても、
  // あとの処理は先の処理の結果を読み直してからリビジョンを作る（ロックで1つずつ通す）
  const out = await db.transaction(async (tx) => {
    await lockTunerSettings(tx);
    const { before, after, deployment, minReserve, roleMode, storedMode, tunerEdits, decision } =
      await snapshotsFor(tx, input);

    const inputIssues = validateInput(input, before);
    if (inputIssues.length > 0) {
      return { ok: false as const, issues: inputIssues };
    }
    const decodeIssues = await autoDecodeIssues(tx, input);
    if (decodeIssues.length > 0) {
      return { ok: false as const, issues: decodeIssues };
    }

    // 台数の検証（予約・視聴用に最低限残す台数も含む）。足りなければ保存しない
    const tunerPlan = planTuners({
      tuners: after.tuners.map((t) => ({
        id: t.id,
        band: t.band,
        sortOrder: t.sortOrder,
        role: t.role,
      })),
      channels: after.channels.map((c) => ({
        id: c.id,
        name: c.name,
        mirakcServiceId: c.mirakcServiceId,
        type: c.type,
        transportGroup: c.transportGroup,
        timeshiftEnabled: c.timeshiftEnabled,
      })),
      minReserve,
      pinned: input.reassign === true ? [] : (after.pinnedTuners ?? []),
    });
    const plan = planRevisions(before, after, deployment, {
      forceAll: deps.forceAllTargets === true,
      reassign: input.reassign === true,
    });
    if (!plan.ok || !tunerPlan.ok || decision?.overKeep === true) {
      const issues = plan.ok ? [] : plan.issues;
      issues.push(...tunerIssueTexts(tunerPlan.ok ? [] : tunerPlan.issues));
      if (decision?.overKeep === true) issues.push(reserveKeepIssue(decision));
      return { ok: false as const, issues: [...new Set(issues)] };
    }

    // チューナーごとの全録で、途切れる局がなく予約・視聴も変わらない変更は、時刻を選ばせずにすぐ反映する。
    // そのときは、ほかの反映待ちのリビジョンを前倒ししない（前倒しすると途切れることがあるため）
    const pending = await pendingRevisions(tx);
    const impact = applyImpactOf(
      (await readSetting(tx, 'mirakc.timeshift_layout')) === 'shards',
      plan,
      pending,
      await loadReserveWindows(tx, now()),
    );
    const immediate = appliesImmediately(impact);
    const applyMode: 'now' | 'maintenance' = immediate ? 'now' : input.applyMode;
    // 「今すぐ」を選んだなら、この保存で変わらなかった対象の反映待ちも今すぐ反映する
    const { revisions: planned } = carryPendingRevisions(
      plan.revisions,
      input.applyMode === 'now' && !immediate ? pending : [],
      applyMode,
    );
    const restartsTimeshift = planned.some((r) => r.target === 'mirakc_a');
    const maintenanceTime = await readSetting(tx, 'maintenance.time');
    const scheduledAt =
      planned.length === 0
        ? null
        : applyMode === 'now'
          ? now()
          : nextMaintenanceAt(maintenanceTime, now());

    if (input.minReserve !== undefined) {
      await writeSetting(tx, 'tuners.min_reserve_gr', input.minReserve.gr);
      await writeSetting(tx, 'tuners.min_reserve_bs_cs', input.minReserve.bsCs);
    }
    if (roleMode !== storedMode) await writeSetting(tx, 'tuners.role_mode', roleMode);
    for (const h of input.hosts ?? []) {
      if (h.yieldToOthers === undefined && h.decodeSetting === undefined) continue;
      await tx
        .update(tunerHosts)
        .set({
          ...(h.yieldToOthers === undefined ? {} : { yieldToOthers: h.yieldToOthers }),
          ...(h.decodeSetting === undefined ? {} : { decodeSetting: h.decodeSetting }),
        })
        .where(eq(tunerHosts.id, h.id));
    }
    for (const t of tunerEdits) {
      await tx.update(tuners).set({ role: t.role }).where(eq(tuners.id, t.id));
    }
    for (const c of input.channels) {
      await tx
        .update(channels)
        .set({
          timeshiftEnabled: c.timeshiftEnabled,
          ringDays: String(c.ringDays),
          quality: c.quality,
          retentionDays: c.retentionDays,
          ringStorageId: c.ringStorageId,
        })
        .where(eq(channels.id, c.id));
    }
    const warnings = plan.warnings.map((w) => JSON.stringify(w));
    const results = [];
    for (const revision of planned) {
      results.push(
        await createRevision(tx, {
          target: revision.target,
          yaml: revision.yaml,
          ringPlan: revision.ringPlan,
          shards: revision.shards,
          createdBy: userId,
          applyMode,
          scheduledAt: scheduledAt ?? now(),
          warnings,
        }),
      );
    }
    return {
      ok: true as const,
      created: results,
      plan,
      impact,
      immediate,
      restartsTimeshift,
      scheduledAt,
    };
  });
  if (!out.ok) return { ok: false, error: 'invalid', issues: out.issues };

  const { created, plan, impact, immediate, restartsTimeshift, scheduledAt } = out;
  const supersededIds = created.flatMap((r) => r.supersededIds);
  if (supersededIds.length > 0) await deps.cancel(supersededIds).catch(() => undefined);
  for (const revision of created) await deps.enqueue(revision.id, revision.scheduledAt);

  return {
    ok: true,
    revisions: created.map((r) => ({ id: r.id, target: r.target, scheduledAt: r.scheduledAt })),
    supersededIds,
    warnings: plan.warnings,
    restartsTimeshift,
    scheduledAt,
    immediate,
    interruptedTimeshift: impact.shards ? [...impact.interrupted] : [],
  };
}

/** 残す時間帯（局×24時間）の保存の入力のスキーマ。mirakcの設定には関わらないので、反映も途切れもない */
export const keepHoursSaveSchema = z.object({
  channels: z.array(
    z.object({
      id: z.number().int().positive(),
      keepHoursMask: z.number().int().min(0).max(16_777_215),
    }),
  ),
});
export type KeepHoursSave = z.infer<typeof keepHoursSaveSchema>;

/**
 * 残す時間帯を保存する。存在しない局は読み飛ばす。
 *
 * @param db - DBの接続
 * @param input - 保存する残す時間帯
 * @returns 更新した局の数
 */
export async function saveKeepHours(db: Database, input: KeepHoursSave): Promise<number> {
  if (input.channels.length === 0) return 0;
  const ids = input.channels.map((c) => c.id);
  const existing = await db
    .select({ id: channels.id })
    .from(channels)
    .where(inArray(channels.id, ids));
  const known = new Set(existing.map((row) => row.id));
  let updated = 0;
  await db.transaction(async (tx) => {
    for (const c of input.channels) {
      if (!known.has(c.id)) continue;
      await tx
        .update(channels)
        .set({ keepHoursMask: c.keepHoursMask })
        .where(eq(channels.id, c.id));
      updated += 1;
    }
  });
  return updated;
}
