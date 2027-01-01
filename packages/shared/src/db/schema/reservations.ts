/**
 * 予約録画のテーブル。毎回予約の規則（`reservation_rules`）と、番組ごとの予約（`reservations`）を持つ。
 *
 * @see docs/design/reservation.md §10
 * @module
 */
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  index,
  pgTable,
  smallint,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { bigintColumn, identityId, oneOf, timestamps, timestamptz } from './columns';
import { channels, storages, users } from './config';
import {
  reservationBackends,
  reservationModes,
  reservationRuleKinds,
  reservationStatuses,
} from './enums';
import { programs, series } from './media';

/**
 * 毎回予約の規則。1行が1つの規則を表す（docs/design/reservation.md §4）。
 *
 * シリーズ（series_id）か、キーワード（検索と同じ正規化。局・ジャンルで絞れる）に当たる番組を、番組情報の取り込みのたびに
 * 展開して、番組ごとの予約（reservations.rule_id）を作る。規則はこのMiruneでひとつ（誰が作ったかは持たない）。
 * 作った時刻より前に始まる番組は対象にしない。webが書き、ユーザーが削除する。
 */
export const reservationRules = pgTable(
  'reservation_rules',
  {
    id: identityId(),
    /** 規則の種類（シリーズ・キーワード） */
    kind: text('kind', { enum: reservationRuleKinds }).notNull(),
    /** シリーズの規則のシリーズ。キーワードの規則ではnull */
    seriesId: bigintColumn('series_id').references(() => series.id, { onDelete: 'cascade' }),
    /** 正規化済み（NFKC・小文字）のキーワード。番組名・説明・詳しい内容への部分一致 */
    keyword: text('keyword'),
    /** キーワードの規則の局の絞り込み。nullは全局 */
    channelId: bigintColumn('channel_id').references(() => channels.id, { onDelete: 'cascade' }),
    /** キーワードの規則のジャンル（大分類）の絞り込み。nullは全ジャンル */
    genreLv1: smallint('genre_lv1'),
    /** 作る予約にコピーする：録画の完了時に自動で残す */
    keepAfter: boolean('keep_after').notNull().default(false),
    /** 作った人（録って残すときの持ち主になる。画面には出さない。docs/design/users.md §8）。人を消すとNULL（共通） */
    createdBy: bigintColumn('created_by').references(() => users.id, { onDelete: 'set null' }),
    /** 作る予約にコピーする：優先度（docs/design/reservation.md §5.3） */
    priority: smallint('priority').notNull().default(1),
    /** 有効か。falseなら予約を作らない */
    enabled: boolean('enabled').notNull().default(true),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('reservation_rules_series_unique')
      .on(t.seriesId)
      .where(sql`${t.kind} = 'series'`),
    check('reservation_rules_kind_check', oneOf(t.kind, reservationRuleKinds)),
    check(
      'reservation_rules_series_check',
      sql`(${t.kind} = 'series') = (${t.seriesId} is not null)`,
    ),
    check(
      'reservation_rules_keyword_check',
      sql`(${t.kind} = 'keyword') = (${t.keyword} is not null)`,
    ),
    check('reservation_rules_priority_check', sql`${t.priority} between 1 and 2`),
  ],
);

/**
 * 通常の予約録画。1行が1番組の予約を表す（docs/design/reservation.md §10）。全録とは別に、番組ごとに録画を約束する。
 *
 * Mirune側のこのテーブルが正で、mirakc B（予約・視聴用の録画の仕組み）やEDCBは録画のバックエンドとして扱う。
 * 予約はこのMiruneでひとつ（誰が入れたかは持たない）。webが作り、coordinatorがバックエンドと突き合わせて状態を進める。
 * 取り消し・失敗・期限切れの行も履歴として残す。
 *
 * @see docs/design/plain-server.md
 */
export const reservations = pgTable(
  'reservations',
  {
    id: identityId(),
    programId: bigintColumn('program_id')
      .notNull()
      .references(() => programs.id, { onDelete: 'restrict' }),
    channelId: bigintColumn('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'restrict' }),
    /** 毎回予約の規則から作った予約なら、その規則。規則を消しても予約の履歴は残す */
    ruleId: bigintColumn('rule_id').references(() => reservationRules.id, {
      onDelete: 'set null',
    }),
    /** tuner：予約・視聴用チューナーで録る。timeshift：全録している局なので、全録の録画を放送後に残す（docs/design/reservation.md §3.5） */
    mode: text('mode', { enum: reservationModes }).notNull(),
    /** 録画のバックエンド（mirakc・edcb・none）。modeがtimeshiftならnone */
    backend: text('backend', { enum: reservationBackends }).notNull(),
    /** 予約の状態 */
    status: text('status', { enum: reservationStatuses }).notNull().default('pending'),
    /** 同じ時間帯の予約が多く、チューナーが足りない見込み（docs/design/reservation.md §5）。画面のバッジ「チューナー不足」 */
    conflict: boolean('conflict').notNull().default(false),
    /** 録画の仕組みでのチューナーの取り合いの優先度（docs/design/reservation.md §5.3）。ふつうの予約は1、「優先」は2 */
    priority: smallint('priority').notNull().default(1),
    /** 録画が完了したら自動で「残す」 */
    keepAfter: boolean('keep_after').notNull().default(false),
    /** 作った人（毎回予約から作った予約は規則の作った人）。録って残すときの持ち主。画面には出さない。人を消すとNULL（共通） */
    createdBy: bigintColumn('created_by').references(() => users.id, { onDelete: 'set null' }),
    /** 予約した時点と、追従したあとの番組の時刻のコピー。一覧と重なりの計算に使う（programsの値はEPGの取り込みが別に更新する） */
    /** 録画の開始時刻 */
    startAt: timestamptz('start_at').notNull(),
    /** 録画の終了時刻 */
    endAt: timestamptz('end_at').notNull(),
    /** 録るDRのファイルを置く保存先（archive）。timeshiftとEDCBはnull */
    storageId: bigintColumn('storage_id').references(() => storages.id, { onDelete: 'set null' }),
    /** 録画の仕組みのbasedir（archiveのルート）からの相対パス（docs/design/reservation.md §6.1） */
    contentPath: text('content_path'),
    /** 放送中に途切れた録画の続きとして作った予約の、元の予約（鎖の1つ前）。ふつうの予約はnull（docs/design/reservation.md §3.2の7） */
    continuesId: bigintColumn('continues_id').references((): AnyPgColumn => reservations.id, {
      onDelete: 'set null',
    }),
    /** 録画の仕組み側の予約のキー。mirakcは番組ID、EDCBは予約ID */
    externalId: text('external_id'),
    /** 失敗の理由（録画の仕組みの値をそのまま。画面の文はdomain/reservation-state.tsが決める） */
    failedReason: text('failed_reason'),
    /** 録画が始まった時刻（録画の仕組みのrecordersのstartedAt）。取り込みで記録の始まりに使う */
    recordingStartedAt: timestamptz('recording_started_at'),
    /** 取り込んだDRの実体（program_media.id）。取り込む前はnull。参照はprogram_media側（reservation_id）に持つ */
    mediaId: bigintColumn('media_id'),
    /** 録画の仕組みと最後に突き合わせた時刻 */
    syncedAt: timestamptz('synced_at'),
    ...timestamps,
  },
  (t) => [
    // 同じ番組の有効な予約は1つ（取り消し・失敗・期限切れのあとは入れ直せる）
    uniqueIndex('reservations_program_active_unique')
      .on(t.programId)
      .where(sql`${t.status} not in ('cancelled', 'failed', 'expired')`),
    index('reservations_start_at_idx').on(t.startAt),
    index('reservations_status_idx').on(t.status),
    index('reservations_program_id_idx').on(t.programId),
    index('reservations_rule_id_idx').on(t.ruleId),
    index('reservations_continues_id_idx').on(t.continuesId),
    check('reservations_mode_check', oneOf(t.mode, reservationModes)),
    check('reservations_backend_check', oneOf(t.backend, reservationBackends)),
    check('reservations_status_check', oneOf(t.status, reservationStatuses)),
    check('reservations_priority_check', sql`${t.priority} between 1 and 2`),
    check('reservations_time_check', sql`${t.endAt} > ${t.startAt}`),
  ],
);
