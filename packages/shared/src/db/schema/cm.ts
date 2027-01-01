/**
 * CMスキップのテーブル。局の透かしロゴのデータ（`cm_logos`）と、録画ごとのCMの区間（`cm_analyses`）を持つ。
 *
 * 再生の原点（`program_media.play_origin_pts`）と人ごとの「CMを自動でとばす」（`users.auto_skip_cm`）は、それぞれのテーブルにある。
 *
 * @see docs/design/cm-detection.md §4.8
 * @module
 */
import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { bigintColumn, bytea, identityId, oneOf, timestamps, timestamptz } from './columns';
import { channels, storages, users } from './config';
import { programs, recordings } from './media';

/**
 * 局ロゴの状態（`cm_logos.status`）。draft（下書き）、scanning（解析中）、checking（確かめ中）、ready（確かめ済み）、
 * failed（失敗）、active（使用中）、retired（使用をやめた）。
 *
 * 中止すると、scanning・checkingからdraftに戻る。
 *
 * @see docs/design/cm-detection.md §4.10
 */
export const cmLogoStatuses = [
  'draft',
  'scanning',
  'checking',
  'ready',
  'failed',
  'active',
  'retired',
] as const;
/** 局ロゴの状態（`cm_logos.status`）の値 */
export type CmLogoStatus = (typeof cmLogoStatuses)[number];

/** ロゴの確かめの判定。good（問題なし）、caution（注意）、poor（不十分）。docs/design/cm-detection.md §4.19 */
export const cmLogoVerdictValues = ['good', 'caution', 'poor'] as const;

/**
 * 局の透かしロゴのデータ。1行が1局のロゴの1世代を表す。
 *
 * webがロゴを作る画面から下書きを作り、workerのcoordinatorが解析と確かめの結果を書く。局を消すと一緒に消える（cascade）。
 * 使用をやめた世代（retired）は残す。
 */
export const cmLogos = pgTable(
  'cm_logos',
  {
    id: identityId(),
    channelId: bigintColumn('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    /** 局ごとに1, 2, … */
    version: integer('version').notNull(),
    status: text('status', { enum: cmLogoStatuses }).notNull(),
    /** 確かめの判定（docs/design/cm-detection.md §4.19） */
    verdict: text('verdict', { enum: cmLogoVerdictValues }),
    /**
     * 符号化の大きさ（1440×1080など）。候補の場面を出したときに決まる（作ったばかりの下書きではまだnull。
     * webは録画の大きさを知らないので、encoderが場面を返すまで空にする。docs/design/cm-detection.md §4.8）
     */
    frameWidth: integer('frame_width'),
    frameHeight: integer('frame_height'),
    rectX: integer('rect_x'),
    rectY: integer('rect_y'),
    rectW: integer('rect_w'),
    rectH: integer('rect_h'),
    /**
     * ロゴを作った録画（recordings.id）。ロゴの元の録画が消えても、ロゴは残す（set null）ので、null可のまま残す
     * （docs/design/program-identity.md §6.2）
     */
    sourceRecordingId: bigintColumn('source_recording_id').references(() => recordings.id, {
      onDelete: 'set null',
    }),
    sourceProgramId: bigintColumn('source_program_id').references(() => programs.id, {
      onDelete: 'set null',
    }),
    /** 画像（候補の場面、ロゴの絵、確かめのサムネイル）のディレクトリ。<保存先>/cm-logos/<局のid>/<ロゴのid>/ */
    storageId: bigintColumn('storage_id').references(() => storages.id, { onDelete: 'set null' }),
    /** 候補の場面 {round, items: [{index, sec, file}], selected} */
    frames: jsonb('frames'),
    /** しきい値など。attemptは依頼のたびに1つ進め、古い依頼の結果を登録しない */
    params: jsonb('params')
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** 解析の数（読んだ・単一色・重なった場面、有効な画素、平均の不透明度、CPU時間）とロゴの絵 */
    scan: jsonb('scan'),
    /** 録画ごとの確かめ [{recordingId, recorder?, recordId?, programId, matchRate, durationMs, segments, thumbs, source}]（古い項目はrecordingIdがない） */
    checks: jsonb('checks'),
    lgd: bytea('lgd'),
    lgdSha256: text('lgd_sha256'),
    /** 失敗の理由（決まった名前。画面が言い換える）と詳細 */
    error: text('error'),
    /** 合わなくなった疑い（docs/design/cm-detection.md §4.10の7） */
    mismatchSince: timestamptz('mismatch_since'),
    createdBy: bigintColumn('created_by').references(() => users.id, { onDelete: 'set null' }),
    ...timestamps,
    activatedAt: timestamptz('activated_at'),
    retiredAt: timestamptz('retired_at'),
  },
  (t) => [
    unique('cm_logos_channel_version_unique').on(t.channelId, t.version),
    // 使用中は局 × 符号化の大きさで1つ
    uniqueIndex('cm_logos_active_unique')
      .on(t.channelId, t.frameWidth, t.frameHeight)
      .where(sql`${t.status} = 'active'`),
    // 作業中（draft〜checking）は局ごとに1つ
    uniqueIndex('cm_logos_working_unique')
      .on(t.channelId)
      .where(sql`${t.status} in ('draft', 'scanning', 'checking')`),
    index('cm_logos_status_idx').on(t.status),
    check('cm_logos_status_check', oneOf(t.status, cmLogoStatuses)),
    check(
      'cm_logos_verdict_check',
      sql`${t.verdict} is null or ${oneOf(t.verdict, cmLogoVerdictValues)}`,
    ),
    check(
      'cm_logos_active_frame_check',
      sql`${t.status} <> 'active' or (${t.frameWidth} is not null and ${t.frameHeight} is not null and ${t.lgd} is not null)`,
    ),
  ],
);

/** 録画ごとの検出の状態（docs/design/cm-detection.md §4.8）。runningは使わない（encoderはDBに書かず、始めた時刻は結果と一緒に届く） */
export const cmAnalysisStatuses = ['queued', 'running', 'done', 'skipped', 'failed'] as const;
/** 録画ごとの検出の状態（`cm_analyses.status`）の値 */
export type CmAnalysisStatus = (typeof cmAnalysisStatuses)[number];

/**
 * 結果を使わない・調べなかった理由（docs/design/cm-detection.md §4.5）。overwritten：DRが上書きされた（されそう）、size_mismatch：録画の大きさが
 * ロゴと違う、logo_absent：一致率が50 %未満、implausible：CMの合計が録画の4割を超えた、logo_retired：調べる前に
 * 局がそのロゴを使うのをやめた
 */
export const cmAnalysisSkipReasons = [
  'overwritten',
  'size_mismatch',
  'logo_absent',
  'implausible',
  'logo_retired',
] as const;
/** 結果を使わない・調べなかった理由（`cm_analyses.skip_reason`）の値 */
export type CmAnalysisSkipReason = (typeof cmAnalysisSkipReasons)[number];

/** どの実体に検出を当てたか。broadcast（DR）、converted（変換済み。いまは使わない） */
export const cmAnalysisSources = ['broadcast', 'converted'] as const;

/**
 * 録画ごとのCMの区間。1行が1つの録画と1つのロゴの組の検出結果を表す。DRと変換済みで共通。
 *
 * workerのcoordinatorが検出の依頼ごとに作り、結果を書く。録画かロゴを消すと一緒に消える（cascade）。
 */
export const cmAnalyses = pgTable(
  'cm_analyses',
  {
    id: identityId(),
    /** 録画の1回分 */
    recordingId: bigintColumn('recording_id')
      .notNull()
      .references(() => recordings.id, {
        onDelete: 'cascade',
      }),
    logoId: bigintColumn('logo_id')
      .notNull()
      .references(() => cmLogos.id, { onDelete: 'cascade' }),
    status: text('status', { enum: cmAnalysisStatuses }).notNull(),
    skipReason: text('skip_reason', { enum: cmAnalysisSkipReasons }),
    source: text('source', { enum: cmAnalysisSources }).notNull().default('broadcast'),
    /** 手順・ツール・JLのスクリプトを改めたら上げる（cm-segments.tsのCM_METHOD_VERSION） */
    methodVersion: integer('method_version').notNull(),
    /** 依頼の番号。探し直すたびに1つ進め、古い依頼の結果を登録しない */
    attempt: integer('attempt').notNull().default(0),
    /** 解析した実体の区間の原点のPTS（90kHz、33 bit）。DRではffmpegの0秒（format.start_time） */
    originPts: bigintColumn('origin_pts'),
    /** [{startMs, endMs, label}] origin_ptsからのミリ秒 */
    segments: jsonb('segments'),
    /** 一致率（0〜1） */
    matchRate: real('match_rate'),
    /** CPU時間、ツールごとの時間、区間の数 */
    metrics: jsonb('metrics'),
    error: text('error'),
    startedAt: timestamptz('started_at'),
    finishedAt: timestamptz('finished_at'),
    ...timestamps,
  },
  (t) => [
    unique('cm_analyses_recording_logo_unique').on(t.recordingId, t.logoId),
    index('cm_analyses_logo_status_idx').on(t.logoId, t.status),
    check('cm_analyses_status_check', oneOf(t.status, cmAnalysisStatuses)),
    check(
      'cm_analyses_skip_reason_check',
      sql`${t.skipReason} is null or ${oneOf(t.skipReason, cmAnalysisSkipReasons)}`,
    ),
    check('cm_analyses_source_check', oneOf(t.source, cmAnalysisSources)),
  ],
);
