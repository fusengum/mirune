/**
 * 番組と録画のテーブル。シリーズ、番組、録画（`recordings`）、実体（`program_media`）、「残す」、視聴の記録とおすすめ、
 * 変換のジョブ、通知、全録の出来事、キャプチャ、字幕・文字起こし・テロップを持つ。
 *
 * @see docs/design/skeleton.md §3.2
 * @see docs/design/program-identity.md
 * @module
 */
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { KANA_FOLD_FROM, KANA_FOLD_TO } from '../../domain/kana-fold';
import { bigintColumn, identityId, oneOf, timestamps, timestamptz } from './columns';
import { channels, encodeProfiles, storages, tunerHosts, users, workers } from './config';
import {
  broadcastStatuses,
  convertSkipReasons,
  convertedStatuses,
  exportContents,
  exportFileStates,
  exportLayouts,
  exportScopes,
  exportTargetStates,
  exportVerifyModes,
  healthSources,
  jobKinds,
  jobStates,
  keepCopyStates,
  storeCopyStates,
  mediaKinds,
  mediaOrigins,
  qualities,
  recordingEventKinds,
  seriesBases,
  severities,
  watchEndings,
  watchEntries,
} from './enums';

/**
 * シリーズ。1行が1つの番組シリーズ（放送の番組情報のシリーズ、または同じ局・曜日・時刻の同じ番組名）を表す。
 *
 * coordinatorが番組情報の取り込みで作る。番組が指している間は消さない（外部キーはrestrict）。
 *
 * @see docs/design/search-browse.md
 */
export const series = pgTable(
  'series',
  {
    id: identityId(),
    /** 判定キー。EITなら`eit:<id>`、番組名なら`slot:<channel>:<weekday>:<minute>:<正規化名>` */
    key: text('key').notNull(),
    /** シリーズの名前（画面に出す） */
    name: text('name').notNull(),
    channelId: bigintColumn('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'restrict' }),
    /** 判定の方法（eit_series・title_slot） */
    basis: text('basis', { enum: seriesBases }).notNull(),
    /** 番組名で判定したシリーズ（title_slot）のみ。番組名から話数と記号を取り除いた突き合わせ用の名前 */
    normName: text('norm_name'),
    /** title_slotのみ。最初に判定した番組の放送日の曜日（0 = 日曜 … 6 = 土曜。午前5時前は前の日）。判定キーに入る */
    weekday: smallint('weekday'),
    /** title_slotのみ。そのシリーズで放送を見た曜日（曜日ごとに1ビット、日曜が最下位）。帯番組は複数になる */
    weekdays: smallint('weekdays'),
    /** title_slotのみ。放送日の始まり（午前5時）からの分（0〜1439）。判定の最初の番組の時刻 */
    slotMinute: smallint('slot_minute'),
    ...timestamps,
  },
  (t) => [
    unique('series_key_unique').on(t.key),
    index('series_channel_id_norm_name_idx').on(t.channelId, t.normName),
    check('series_basis_check', oneOf(t.basis, seriesBases)),
  ],
);

/**
 * 番組。1行が1回の放送（局×イベント×開始時刻）を表す。
 *
 * coordinatorが番組情報（EPG）の取り込みで作り、延長などの変更で更新する。番組情報から消えた番組は、
 * 録画や「残す」がなければ片づけで消す（`missing_since`）。録画のある番組は消さない（外部キーはrestrict）。
 *
 * @see docs/design/program-identity.md
 */
export const programs = pgTable(
  'programs',
  {
    /**
     * 番組の番号（Miruneが振る連番）。今ある行は、mirakcの番組IDだった値のまま（docs/design/program-identity.md §6.1）。
     * 番組の番号は挿入のたびに振る（明示して入れるには`OVERRIDING SYSTEM VALUE`が要る。docs/design/program-identity.md §6.2）
     */
    id: bigintColumn('id').primaryKey().generatedAlwaysAsIdentity(),
    /**
     * 放送の番号（mirakcの番組ID：network_id × 10^10 + service_id × 10^5 + event_id）。行ができたあとは変えない。
     */
    mirakcProgramId: bigintColumn('mirakc_program_id').notNull(),
    channelId: bigintColumn('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'restrict' }),
    /** 放送のイベントID */
    eventId: integer('event_id').notNull(),
    /** 放送の開始時刻 */
    startAt: timestamptz('start_at').notNull(),
    /** 放送の終了時刻。延長で変わる */
    endAt: timestamptz('end_at').notNull(),
    /** 放送の長さ（ミリ秒） */
    durationMs: integer('duration_ms').notNull(),
    /** 番組名 */
    name: text('name').notNull(),
    /** 番組の説明。なければnull */
    description: text('description'),
    /** 拡張形式の番組情報。`[{ heading, body }]`（見出しの順を保つため配列。jsonbの連想配列は順を保てない） */
    extended: jsonb('extended'),
    /** ジャンル（`[{ lv1, lv2 }]`の大分類・中分類の番号） */
    genres: jsonb('genres')
      .notNull()
      .default(sql`'[]'::jsonb`),
    /**
     * 検索用の文字列：番組名・説明・詳しい内容をNFKCにして小文字にしたもの。トリガー（programs_search_text）が
     * name・description・extendedの変更のたびに作り直す。アプリは書かない
     */
    searchText: text('search_text').notNull().default(''),
    /** 字幕があるか。放送の番組情報には字幕の項目がないので、変換版の検証で見つけた字幕から埋める。nullは不明 */
    hasCaption: boolean('has_caption'),
    /** 映像（解像度・component_type）。mirakcの`video`をそのまま */
    video: jsonb('video'),
    /** 音声の一覧（mirakcの`audios`） */
    audios: jsonb('audios')
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** 所属するシリーズ。なければnull */
    seriesId: bigintColumn('series_id').references(() => series.id, { onDelete: 'restrict' }),
    /** シリーズの判定の方法（`none`はシリーズなし）。まだ判定していなければnull */
    seriesBasis: text('series_basis', { enum: [...seriesBases, 'none'] }),
    /** 放送の番組情報のシリーズ（Mirakurun互換のスキーマ） */
    eitSeries: jsonb('eit_series'),
    /**
     * イベント共有で指している番組のID（サブチャンネルが本チャンネルと同じ放送をしている時間の番組。docs/design/epg-sources.md §2.5）。
     * 放送はこの番組に番組名を付けず、本チャンネルの番組を指すのみなので、取り込みのときに本チャンネルの番組の名前と内容をコピーする。
     * nullでない番組は、検索と毎回予約では本チャンネルの番組として扱い、出さない
     */
    sharedWithProgramId: bigintColumn('shared_with_program_id'),
    /**
     * 番組情報から消えた時刻。番組情報に載っている番組はnull。消えたままの、始まっていない番組は片づけで消す
     * （docs/design/retention.md §9）。ほとんどの行で変わらないので、取り込みのたびの書き込みが要らない
     */
    missingSince: timestamptz('missing_since'),
    ...timestamps,
  },
  (t) => [
    index('programs_channel_id_start_at_idx').on(t.channelId, t.startAt),
    index('programs_start_at_idx').on(t.startAt),
    index('programs_search_text_trgm_idx').using('gin', t.searchText.op('gin_trgm_ops')),
    index('programs_series_id_start_at_idx').on(t.seriesId, t.startAt),
    // 同じ放送を2行にしないための最後の守り（docs/design/program-identity.md §3.1）
    unique('programs_mirakc_program_id_start_at_unique').on(t.mirakcProgramId, t.startAt),
    check(
      'programs_series_basis_check',
      sql`${t.seriesBasis} is null or ${oneOf(t.seriesBasis, [...seriesBases, 'none'])}`,
    ),
  ],
);

/**
 * 録画の1回分（docs/design/program-identity.md §4）。DR（放送画質）と変換済みの片方または両方（program_media）を持つ。
 *
 * 全録は、mirakc Aの記録1つが1行（全録から外した局の録画、残してコピーしたDRも元の記録の行のまま）。予約で録ったものは
 * 予約1件が1行。どちらもない実体は実体ごとに1行。同じ番組に複数の行が付くことがある（分かれた録画）。
 * coordinatorが突き合わせと予約の取り込みで作る。番組の行を消さない限り、行も消さない（外部キーはrestrict）。
 */
export const recordings = pgTable(
  'recordings',
  {
    id: identityId(),
    programId: bigintColumn('program_id')
      .notNull()
      .references(() => programs.id, { onDelete: 'restrict' }),
    /** どの仕組みで録ったか */
    origin: text('origin', { enum: mediaOrigins }).notNull().default('timeshift'),
    /** 全録の記録の番号。全録の録画のみ */
    mirakcRecorder: text('mirakc_recorder'),
    mirakcRecordId: bigintColumn('mirakc_record_id'),
    /**
     * 予約で録った録画のみ（reservations.id）。外部キーは付けない（reservationsの定義がmedia.tsを読むので、
     * 外部キーを付けると読み込みが循環する。予約の行は消さない）
     */
    reservationId: bigintColumn('reservation_id'),
    /** 録画の頭。最初に見た値のまま変えない（リングが削れても動かさない） */
    recordedFrom: timestamptz('recorded_from'),
    ...timestamps,
  },
  (t) => [
    unique('recordings_mirakc_record_unique').on(t.mirakcRecorder, t.mirakcRecordId),
    unique('recordings_reservation_id_unique').on(t.reservationId),
    index('recordings_program_id_recorded_from_idx').on(t.programId, t.recordedFrom),
    check('recordings_origin_check', oneOf(t.origin, mediaOrigins)),
  ],
);

/**
 * 録画の実体。1行が1つのファイル（DR=`broadcast`、または変換済み=`converted`）を表す。1つの録画に、種類ごとに1行まで。
 *
 * 突き合わせ（coordinator）が全録の記録からDRの行を、変換を決めたときに変換済みの行を作る。変換済みの行はcoordinatorの
 * 登録処理が進め、encoderは書かない。ファイルを削除してから`deleted_at`を入れる論理削除で、行は残す。
 *
 * @see docs/design/skeleton.md §3.2
 */
export const programMedia = pgTable(
  'program_media',
  {
    id: identityId(),
    programId: bigintColumn('program_id')
      .notNull()
      .references(() => programs.id, { onDelete: 'restrict' }),
    /** 録画の1回分（recordings）。DRと変換済みは同じ録画を指す */
    recordingId: bigintColumn('recording_id')
      .notNull()
      .references(() => recordings.id, {
        onDelete: 'restrict',
      }),
    kind: text('kind', { enum: mediaKinds }).notNull(),
    status: text('status', { enum: [...broadcastStatuses, ...convertedStatuses] }).notNull(),
    /** 変換の画質。変換済みのみ。それ以外はnull */
    quality: text('quality', { enum: qualities }),
    /** 変換に使ったプロファイル。変換済みのみ */
    profileId: bigintColumn('profile_id').references(() => encodeProfiles.id, {
      onDelete: 'restrict',
    }),
    /** 変換に使ったプロファイルの値そのもの。あとでプロファイルを直しても履歴は変わらない */
    profileSnapshot: jsonb('profile_snapshot'),
    /** ファイルのある保存先 */
    storageId: bigintColumn('storage_id').references(() => storages.id, { onDelete: 'restrict' }),
    /** ファイルのパス。ファイルがなければnull */
    path: text('path'),
    /** ファイルの大きさ（バイト） */
    sizeBytes: bigintColumn('size_bytes'),
    /** 映像の長さ（ミリ秒） */
    durationMs: integer('duration_ms'),
    /** 録画の始まりの時刻 */
    recordedFrom: timestamptz('recorded_from'),
    /** 録画の終わりの時刻 */
    recordedTo: timestamptz('recorded_to'),
    /** 録画の開始が番組の開始より後、または途中で切れた */
    isPartial: boolean('is_partial').notNull().default(false),
    /** 元の録画で、トランスポートエラー（TEI）が立ったパケットの数。nullは数えていない */
    sourceTei: integer('source_tei'),
    /** 元の録画の、連続性カウンターのエラーの数。nullは数えていない */
    sourceCcErrors: integer('source_cc_errors'),
    /** 暗号が解けていないパケットの数（スクランブル）。nullは数えていない。通知の判定には入れない */
    sourceScrambled: integer('source_scrambled'),
    /** ffprobeの結果の要約 */
    probe: jsonb('probe'),
    /** ファイルのSHA-256 */
    sha256: text('sha256'),
    /** 放送画質のみ。リングで上書きされる見込みの時刻 */
    estimatedOverwriteAt: timestamptz('estimated_overwrite_at'),
    /**
     * 変換版：保持期間の終わり。コピー済みの放送画質（copied）：残すのをやめたあとに削除される時期（変換版と同じ保持期間）。
     * 全録から外した局の放送画質（detached）：リングを削除する時期（外した時刻 + 放送画質の期間）
     */
    expiresAt: timestamptz('expires_at'),
    /** 全録から外した局の放送画質（detached）のみ。外してリングを移した時刻 */
    detachedAt: timestamptz('detached_at'),
    /** 全録から外した局の放送画質（detached）のみ。移した先のdata-fileの絶対パス（pathはts-file） */
    dataPath: text('data_path'),
    /** 削除した時刻（論理削除）。削除していなければnull */
    deletedAt: timestamptz('deleted_at'),
    /** サムネイルのパス。なければnull */
    thumbnailPath: text('thumbnail_path'),
    /**
     * 放送画質のみ。変換しないと決めた理由（突き合わせが書く）。変換の行ができたらnullに戻す。
     * 「変換が間に合わずに消えた番組」が、変換の対象だったかを後から判定するために残す（docs/design/recording-report.md §3.3）
     */
    convertSkipReason: text('convert_skip_reason', { enum: convertSkipReasons }),
    /** 放送画質のみ。DRのまま残す設定で、番組の終わりにコピーする状態（コピー済みは行の状態copied）。docs/design/dr-store.md §2.2 */
    storeCopy: text('store_copy', { enum: storeCopyStates }),
    /**
     * 放送画質のみ。変換が最後まで失敗したため、変換の代わりにDRを保存先へ残すと決めた時刻（突き合わせが書く）。
     * コピーのあとも残す（画面の文と、変換が済んだときの扱いが読む）。docs/design/convert-failed-dr.md §2.2
     */
    fallbackCopyAt: timestamptz('fallback_copy_at'),
    /**
     * 再生の原点のPTS（90kHz、33 bit）。プレーヤーがこの実体の0秒とする時刻。CMの区間を実体の秒に直すのに使う
     * （docs/design/cm-detection.md §4.6）。放送画質は記録の頭の最初の映像PTS（CMの位置を調べたときに埋める）、
     * 変換版はffprobeのformat.start_time（変換の登録か、CMの位置を調べたときに埋める）。分からなければnull
     */
    playOriginPts: bigintColumn('play_origin_pts'),
    ...timestamps,
  },
  (t) => [
    index('program_media_program_id_kind_idx').on(t.programId, t.kind),
    index('program_media_status_idx').on(t.status),
    index('program_media_expires_at_idx')
      .on(t.expiresAt)
      .where(sql`${t.kind} = 'converted' and ${t.deletedAt} is null`),
    index('program_media_estimated_overwrite_at_idx')
      .on(t.estimatedOverwriteAt)
      .where(sql`${t.kind} = 'broadcast'`),
    // 録画1つにDRと変換済みが1つずつ
    unique('program_media_recording_id_kind_unique').on(t.recordingId, t.kind),
    check('program_media_kind_check', oneOf(t.kind, mediaKinds)),
    check(
      'program_media_status_check',
      sql`(${t.kind} = 'broadcast' and ${oneOf(t.status, broadcastStatuses)}) or (${t.kind} = 'converted' and ${oneOf(t.status, convertedStatuses)})`,
    ),
    check(
      'program_media_quality_check',
      sql`${t.quality} is null or ${oneOf(t.quality, qualities)}`,
    ),
    check(
      'program_media_convert_skip_reason_check',
      sql`${t.convertSkipReason} is null or ${oneOf(t.convertSkipReason, convertSkipReasons)}`,
    ),
    check(
      'program_media_store_copy_check',
      sql`${t.storeCopy} is null or ${oneOf(t.storeCopy, storeCopyStates)}`,
    ),
  ],
);

/**
 * 録画の書き出し先（NASなど）。1行が書き出し用の置き場所の直下のフォルダー1つ。
 *
 * @see docs/design/export.md §2
 */
export const exportTargets = pgTable(
  'export_targets',
  {
    id: identityId(),
    /** 目印に書くUUID */
    uuid: uuid('uuid').notNull().defaultRandom(),
    /** 利用者が付けた名前 */
    name: text('name').notNull(),
    /** 書き出し用の置き場所の直下のフォルダー名 */
    dir: text('dir').notNull(),
    scope: text('scope', { enum: exportScopes }).notNull().default('kept'),
    content: text('content', { enum: exportContents }).notNull().default('converted'),
    /** 選択した映像がない番組は、ある方を書き出す */
    fallback: boolean('fallback').notNull().default(true),
    layout: text('layout', { enum: exportLayouts }).notNull().default('series'),
    /** この時刻より後の番組のみ対象。NULLはすべて */
    startFrom: timestamptz('start_from'),
    /** 一時停止（偽の間は積まない） */
    enabled: boolean('enabled').notNull().default(true),
    state: text('state', { enum: exportTargetStates }).notNull().default('ok'),
    stateSince: timestamptz('state_since'),
    freeBytes: bigintColumn('free_bytes'),
    totalBytes: bigintColumn('total_bytes'),
    measuredAt: timestamptz('measured_at'),
    /** 書き出し済みのファイルを最後に確かめた時刻 */
    checkedAt: timestamptz('checked_at'),
    /** 取り違えを疑って行を変えなかったときの、見つからなかった数。疑いがなければnull */
    suspectCount: integer('suspect_count'),
    /** 見つからないことを通知した時刻。戻ったことを通知すると消す（docs/design/export.md §6.4） */
    missingNotifiedAt: timestamptz('missing_notified_at'),
    /** 空きの不足を最後に通知した時刻 */
    fullNotifiedAt: timestamptz('full_notified_at'),
    /** 失敗を最後に通知した時刻 */
    failedNotifiedAt: timestamptz('failed_notified_at'),
    ...timestamps,
  },
  (t) => [
    unique('export_targets_uuid_unique').on(t.uuid),
    unique('export_targets_dir_unique').on(t.dir),
    check('export_targets_scope_check', oneOf(t.scope, exportScopes)),
    check('export_targets_content_check', oneOf(t.content, exportContents)),
    check('export_targets_layout_check', oneOf(t.layout, exportLayouts)),
    check('export_targets_state_check', oneOf(t.state, exportTargetStates)),
  ],
);

/**
 * 書き出し先と実体の組に1行。`done`の行がある実体は、二度と書かない。
 *
 * @see docs/design/export.md §7
 */
export const exportFiles = pgTable(
  'export_files',
  {
    id: identityId(),
    targetId: bigintColumn('target_id')
      .notNull()
      .references(() => exportTargets.id, { onDelete: 'cascade' }),
    mediaId: bigintColumn('media_id')
      .notNull()
      .references(() => programMedia.id, { onDelete: 'restrict' }),
    programId: bigintColumn('program_id')
      .notNull()
      .references(() => programs.id, { onDelete: 'restrict' }),
    state: text('state', { enum: exportFileStates }).notNull().default('pending'),
    /** 書き出し先からの相対パス。コピーが済んだときに書く */
    relPath: text('rel_path'),
    sizeBytes: bigintColumn('size_bytes'),
    sha256: text('sha256'),
    attempts: integer('attempts').notNull().default(0),
    /** 最後の失敗（内部の記録） */
    error: text('error'),
    exportedAt: timestamptz('exported_at'),
    /** 読み直しで一致を確かめた時刻と、読み方 */
    verifiedAt: timestamptz('verified_at'),
    verifyMode: text('verify_mode', { enum: exportVerifyModes }),
    /** 定期の確認で、書き出し先にあることを最後に確かめた時刻 */
    checkedAt: timestamptz('checked_at'),
    /** 定期の確認で見つからず、コピーし直すことにした最後の時刻 */
    recopiedAt: timestamptz('recopied_at'),
    ...timestamps,
  },
  (t) => [
    unique('export_files_target_media_unique').on(t.targetId, t.mediaId),
    unique('export_files_target_rel_path_unique').on(t.targetId, t.relPath),
    index('export_files_media_id_idx').on(t.mediaId),
    index('export_files_program_id_idx').on(t.programId),
    check('export_files_state_check', oneOf(t.state, exportFileStates)),
    check('export_files_verify_mode_check', oneOf(t.verifyMode, exportVerifyModes)),
  ],
);

/**
 * 「残す」にした番組。1行が1番組を表す（このMirune全体で1番組1行）。持ち主は`keep_owners`に持つ。
 *
 * 「残す」の操作でwebが作り、coordinatorがDRのコピーの進み具合を更新する。残すのをやめて持ち主がいなくなったら、
 * 行も消す。番組を消すと一緒に消える（cascade）。
 *
 * @see docs/design/retention.md §6
 */
export const keeps = pgTable(
  'keeps',
  {
    programId: bigintColumn('program_id')
      .primaryKey()
      .references(() => programs.id, { onDelete: 'cascade' }),
    /** 放送画質も残す（上書きされる前にarchiveへコピーする）。残した番組の既定はtrue */
    keepBroadcast: boolean('keep_broadcast').notNull().default(true),
    /** 放送画質のコピーの状態。keep_broadcastがfalseならnull */
    broadcastCopy: text('broadcast_copy', { enum: keepCopyStates }),
    /** 進行中（copying）のときの進み具合（0〜100）。それ以外はnull */
    broadcastCopyPercent: smallint('broadcast_copy_percent'),
    ...timestamps,
  },
  (t) => [
    check(
      'keeps_broadcast_copy_percent_check',
      sql`${t.broadcastCopyPercent} is null or ${t.broadcastCopyPercent} between 0 and 100`,
    ),
    check(
      'keeps_broadcast_copy_check',
      sql`${t.broadcastCopy} is null or ${oneOf(t.broadcastCopy, keepCopyStates)}`,
    ),
  ],
);

/**
 * シリーズごとのルール。1行が1人のユーザーの1シリーズへの設定（番組を自動で「残す」か）を表す。
 *
 * ユーザーが設定から書く。ユーザーかシリーズを消すと一緒に消える（cascade）。
 */
export const seriesRules = pgTable(
  'series_rules',
  {
    seriesId: bigintColumn('series_id')
      .notNull()
      .references(() => series.id, { onDelete: 'cascade' }),
    userId: bigintColumn('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** このシリーズの番組を毎回自動で「残す」か */
    alwaysKeep: boolean('always_keep').notNull().default(true),
    ...timestamps,
  },
  (t) => [
    primaryKey({ name: 'series_rules_pk', columns: [t.seriesId, t.userId] }),
    index('series_rules_user_id_idx').on(t.userId),
  ],
);

/**
 * ユーザーのキーワード。1行が1人のユーザーの1つのキーワード（おすすめや検索に使う）を表す。
 *
 * ユーザーがwebから追加・削除する。ユーザーを消すと一緒に消える（cascade）。
 */
export const userKeywords = pgTable(
  'user_keywords',
  {
    id: identityId(),
    userId: bigintColumn('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** キーワードの文字列 */
    keyword: text('keyword').notNull(),
    ...timestamps,
  },
  (t) => [unique('user_keywords_user_id_keyword_unique').on(t.userId, t.keyword)],
);

/** 検索の保存した条件（ユーザーごと。docs/design/search-browse.md §6）。`query`は検索のURLの問い合わせ（条件のみ） */
export const userSavedSearches = pgTable(
  'user_saved_searches',
  {
    id: identityId(),
    userId: bigintColumn('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    query: text('query').notNull(),
    sortOrder: integer('sort_order').notNull(),
    ...timestamps,
  },
  (t) => [
    unique('user_saved_searches_user_id_query_unique').on(t.userId, t.query),
    index('user_saved_searches_user_id_idx').on(t.userId),
  ],
);

/**
 * 続きの位置。1行が1人のユーザーの1番組の再生の位置を表す。
 *
 * 再生画面が位置を保存するたびにwebが書く。ユーザーか番組を消すと一緒に消える（cascade）。
 */
export const watchStates = pgTable(
  'watch_states',
  {
    userId: bigintColumn('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    programId: bigintColumn('program_id')
      .notNull()
      .references(() => programs.id, { onDelete: 'cascade' }),
    /** 再生の位置（ミリ秒） */
    positionMs: integer('position_ms').notNull().default(0),
    /** 最後まで視聴したか */
    finished: boolean('finished').notNull().default(false),
    ...timestamps,
  },
  (t) => [
    primaryKey({ name: 'watch_states_pk', columns: [t.userId, t.programId] }),
    index('watch_states_program_id_idx').on(t.programId),
  ],
);

/**
 * 再生の記録（追記。docs/design/recommendations.md §3.3）。再生画面を開くたびに1行で、同じ再生の位置の保存
 * （`play_id`は再生画面が作る）は同じ行を更新する。「視聴済みにする」は終わり方marked_watchedの1行。
 * 続きの位置（watch_states）の動きとは別。保つのは1年（維持の時刻の片づけで消す）
 */
export const watchEvents = pgTable(
  'watch_events',
  {
    id: identityId(),
    userId: bigintColumn('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** 番組の番号。外部キーは付けない（番組の行が消えても記録を残す。特徴は`programSnapshot`が持つ） */
    programId: bigintColumn('program_id').notNull(),
    /** 再生した時点の番組の特徴のコピー（`ProgramSnapshot`）。トリガーが挿入のときに埋める。番組の行が消えたあとの学習に使う */
    programSnapshot: jsonb('program_snapshot'),
    playId: uuid('play_id').notNull().defaultRandom(),
    entry: text('entry', { enum: watchEntries }).notNull(),
    ending: text('ending', { enum: watchEndings }).notNull(),
    /** 最後に報せた位置（番組の線の上のミリ秒） */
    lastPositionMs: integer('last_position_ms').notNull().default(0),
    /** 見た長さ（報せた位置が進んだぶんの合計。ミリ秒） */
    watchedMs: integer('watched_ms').notNull().default(0),
    /**
     * おすすめから開いた再生の、もとの見せた記録（recommendation_logs）。entryがrecommendのときのみ。webが行を作るときに、
     * その番組（なければ同じシリーズの番組）の最も新しい見せた記録を結ぶ。記録が消えたらNULL
     */
    recommendationLogId: bigintColumn('recommendation_log_id').references(
      (): AnyPgColumn => recommendationLogs.id,
      { onDelete: 'set null' },
    ),
    startedAt: timestamptz('started_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('watch_events_play_unique').on(t.userId, t.playId),
    index('watch_events_started_idx').on(t.startedAt),
    index('watch_events_program_idx').on(t.programId),
    // おすすめの記録を消すときのON DELETE SET NULLが、表をすべて読まないため
    index('watch_events_recommendation_log_id_idx')
      .on(t.recommendationLogId)
      .where(sql`${t.recommendationLogId} is not null`),
    check('watch_events_entry_check', oneOf(t.entry, watchEntries)),
    check('watch_events_ending_check', oneOf(t.ending, watchEndings)),
  ],
);

/**
 * 画面に並べたおすすめ（1日・番組ごとに1行。docs/design/recommendations.md §3.3、§5.8）。「おすすめ」の画面を開いたとき、
 * 実際に並べた番組を残す（その日の最初に並べた順位・理由。同じ日に開き直しても足さない）。保つのは1年
 */
export const recommendationLogs = pgTable(
  'recommendation_logs',
  {
    id: identityId(),
    userId: bigintColumn('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    programId: bigintColumn('program_id')
      .notNull()
      .references(() => programs.id, { onDelete: 'cascade' }),
    day: date('day').notNull(),
    rank: integer('rank').notNull(),
    score: doublePrecision('score').notNull(),
    /** 理由の種類（ジャンル、局、出演者など） */
    reasonKind: text('reason_kind').notNull(),
    /** 並べた段：pick（おすすめ。上の大きな1本を含む）、frequent（よく見る）、keyword（キーワードに一致） */
    section: text('section').notNull().default('pick'),
    /** 探索の1本として混ぜたか */
    explore: boolean('explore').notNull().default(false),
    /** 点の付け方のバージョン（RECOMMEND_PARAMS.version。おすすめの段のみ）。この列より前の行とほかの段はNULL */
    paramsVersion: smallint('params_version'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('recommendation_logs_day_unique').on(t.userId, t.day, t.programId),
    index('recommendation_logs_day_idx').on(t.day),
    index('recommendation_logs_program_id_idx').on(t.programId),
  ],
);

/**
 * おすすめの計算結果（利用者ごとに1行。docs/design/recommendations.md §5.8）。coordinatorの定期の処理が作り、webは読むだけ。
 * itemsは点の順の上位（番組、点数、理由）、frequentは「よく見る」の段（選んだ大分類と、そのシリーズ）。
 * 「よく見る」の入れ替えを週1回までにするため、前回の選びもここに残す
 */
export const recommendationSnapshots = pgTable('recommendation_snapshots', {
  userId: bigintColumn('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  computedAt: timestamptz('computed_at').notNull(),
  /** 点の付け方のバージョン（RECOMMEND_PARAMS.version）。この列より前の結果はNULL */
  paramsVersion: smallint('params_version'),
  /** このMiruneの記録で点を付けたか（falseは、記録が少ない間の並び） */
  personal: boolean('personal').notNull(),
  items: jsonb('items').notNull(),
  frequent: jsonb('frequent').notNull(),
});

/**
 * 「おすすめに出さない」にした番組（利用者ごと。docs/design/recommendations.md §9.2）。シリーズごと（シリーズのない番組は
 * その番組のみ）で、同じ局・同じ正規化名のシリーズ（show_key）もまとめて外す。番組表・録画一覧・検索・「キーワードに一致」には影響しない
 */
export const recommendationHidden = pgTable(
  'recommendation_hidden',
  {
    id: identityId(),
    userId: bigintColumn('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** `series:<id>`か`program:<id>`（おすすめの単位のキー） */
    unitKey: text('unit_key').notNull(),
    /** 局と正規化名のキー（showKeyOf）。名前が空ならnull */
    showKey: text('show_key'),
    /** 一覧に出す名前と局名（外したときの値。あとで番組が消えても一覧に残す） */
    name: text('name').notNull(),
    channelName: text('channel_name').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [unique('recommendation_hidden_user_unit_unique').on(t.userId, t.unitKey)],
);

/**
 * 「スキ」を付けた番組（人ごと。docs/design/recommendations.md §13）。外したらremoved_atを入れて行は残す（評価で、いつ付けて
 * いつ外したかを読むため）。有効な行（removed_atがNULL）は人×番組で1つ
 */
export const programLikes = pgTable(
  'program_likes',
  {
    id: identityId(),
    userId: bigintColumn('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** 番組の番号。外部キーは付けない（番組の行が消えても記録を残す。特徴は`programSnapshot`が持つ） */
    programId: bigintColumn('program_id').notNull(),
    /** スキを付けた時点の番組の特徴のコピー（`ProgramSnapshot`）。トリガーが挿入のときに埋める */
    programSnapshot: jsonb('program_snapshot'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    removedAt: timestamptz('removed_at'),
  },
  (t) => [
    uniqueIndex('program_likes_active_unique')
      .on(t.userId, t.programId)
      .where(sql`${t.removedAt} is null`),
  ],
);

/**
 * ジョブの履歴。1行が1つのジョブ（変換・コピー・書き出し・サムネイル）を表す。
 *
 * キュー本体はBullMQで、この行は履歴と画面（「処理の状況」）の表示のために、coordinatorがBullMQの状態をコピーして書く。
 * 完了・失敗・取り消しから一定期間が過ぎた行は、housekeepingが消す。
 *
 * @see docs/design/skeleton.md §4
 */
export const jobs = pgTable(
  'jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** ジョブの種類 */
    kind: text('kind', { enum: jobKinds }).notNull(),
    programId: bigintColumn('program_id').references(() => programs.id, { onDelete: 'restrict' }),
    mediaId: bigintColumn('media_id').references(() => programMedia.id, { onDelete: 'restrict' }),
    /** BullMQのキューの名前 */
    queue: text('queue').notNull(),
    /** BullMQのジョブID */
    bullmqJobId: text('bullmq_job_id').notNull(),
    /** 実行したワーカー。まだ割り当てていなければnull */
    workerId: bigintColumn('worker_id').references(() => workers.id, { onDelete: 'restrict' }),
    /** ジョブの状態 */
    state: text('state', { enum: jobStates }).notNull().default('queued'),
    /** 何回目の試行か */
    attempt: integer('attempt').notNull().default(0),
    /** 優先度（BullMQのpriority） */
    priority: integer('priority').notNull().default(0),
    /** 実行を始めた時刻 */
    startedAt: timestamptz('started_at'),
    /** 終わった時刻 */
    finishedAt: timestamptz('finished_at'),
    /** 失敗したときの理由 */
    error: text('error'),
    /**
     * 完了したらfps、入出力サイズ、各段階の秒数。変換中は進み具合（`{ progress: { percent, etaSec, at } }`）。
     * coordinatorがencoderの進み具合をコピーし、完了の登録で置き換わる（画面「処理の状況」が読む）
     */
    metrics: jsonb('metrics'),
    ...timestamps,
  },
  (t) => [
    index('jobs_state_idx').on(t.state),
    index('jobs_media_id_idx').on(t.mediaId),
    index('jobs_program_id_idx').on(t.programId),
    check('jobs_kind_check', oneOf(t.kind, jobKinds)),
    check('jobs_state_check', oneOf(t.state, jobStates)),
  ],
);

/**
 * 通知。1行が1件の通知（画面の通知欄とDiscordへの送信の記録）を表す。
 *
 * coordinatorが異常を検知したときに書き、Discordへ送ったら`sent_at`を入れる。期限を過ぎた行はhousekeepingが消す。
 */
export const notifications = pgTable(
  'notifications',
  {
    id: identityId(),
    /** 通知の種類 */
    kind: text('kind').notNull(),
    /** 重大度 */
    severity: text('severity', { enum: severities }).notNull(),
    /** 通知の文 */
    message: text('message').notNull(),
    /** 通知の詳細 */
    payload: jsonb('payload')
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** 同じ通知を重ねて送らないためのキー */
    dedupeKey: text('dedupe_key').notNull(),
    /** Discordへ送った時刻。送っていなければnull */
    sentAt: timestamptz('sent_at'),
    ...timestamps,
  },
  (t) => [
    index('notifications_dedupe_key_idx').on(t.dedupeKey),
    check('notifications_severity_check', oneOf(t.severity, severities)),
  ],
);

/**
 * 局ごとの受信の記録。1行が1回の切り出しの計測を表す。
 *
 * coordinatorが録画の登録で書く。全録の状態画面の受信状態には使わず、録りこぼしの報告で使う。期限を過ぎた行はhousekeepingが消す。
 *
 * @see docs/design/recording-report.md
 */
export const channelHealth = pgTable(
  'channel_health',
  {
    id: identityId(),
    channelId: bigintColumn('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'restrict' }),
    /** 計測した時刻 */
    at: timestamptz('at').notNull(),
    /** 欠けたパケットの数 */
    drops: integer('drops').notNull().default(0),
    /** トランスポートエラー（TEI）が立ったパケットの数 */
    tei: integer('tei').notNull().default(0),
    /** 連続性カウンターのエラーの数 */
    ccErrors: integer('cc_errors').notNull().default(0),
    /** 暗号が解けていないパケットの数 */
    scrambled: integer('scrambled').notNull().default(0),
    /** 計測の方法（extract・probe） */
    source: text('source', { enum: healthSources }).notNull(),
    ...timestamps,
  },
  (t) => [
    index('channel_health_channel_id_at_idx').on(t.channelId, t.at),
    check('channel_health_source_check', oneOf(t.source, healthSources)),
  ],
);

/**
 * 全録に関わる出来事を1行ずつ残す（書くのはcoordinatorのみ。保持は60日）。
 * 録りこぼしの切れ目の原因を、あとから突き合わせて決めるための記録（docs/design/recording-report.md §3.1）
 */
export const recordingEvents = pgTable(
  'recording_events',
  {
    id: identityId(),
    at: timestamptz('at').notNull(),
    kind: text('kind', { enum: recordingEventKinds }).notNull(),
    /** `ch_<サービスID>`。局に関わらない出来事はnull */
    recorder: text('recorder'),
    /** マシンに関わる出来事のみ */
    hostId: bigintColumn('host_id').references(() => tunerHosts.id, { onDelete: 'set null' }),
    payload: jsonb('payload')
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('recording_events_at_idx').on(t.at),
    index('recording_events_recorder_at_idx').on(t.recorder, t.at),
    check('recording_events_kind_check', oneOf(t.kind, recordingEventKinds)),
  ],
);

/**
 * キャプチャ（再生画面で撮った場面の静止画。docs/design/capture.md §5）。このMiruneでひとつの記録。自動削除の対象にしない。
 * 番組名・局名・放送の開始時刻は撮ったときのコピー（番組の行が消えても一覧に出せるように）。ファイルはarchiveの
 * captures/<file_name>（書くのも消すのもstreamer）
 */
export const captures = pgTable(
  'captures',
  {
    id: identityId(),
    /** 撮った人。NULLはこのMiruneで共通（人を消すときに移したもの。docs/design/users.md §9） */
    userId: bigintColumn('user_id').references(() => users.id, { onDelete: 'set null' }),
    programId: bigintColumn('program_id').references(() => programs.id, { onDelete: 'set null' }),
    mediaId: bigintColumn('media_id').references(() => programMedia.id, { onDelete: 'set null' }),
    /** 線の秒（docs/design/split-recordings.md）。「この場面から再生」と場面の時刻に使う */
    lineSec: doublePrecision('line_sec').notNull(),
    /** 撮った実体の、記録の頭からの秒（記録用） */
    recordSec: doublePrecision('record_sec').notNull(),
    /** DRか変換済みか（記録用。一覧には出さない） */
    variant: text('variant', { enum: ['broadcast', 'converted'] }).notNull(),
    withCaptions: boolean('with_captions').notNull().default(false),
    fileName: text('file_name').notNull().unique(),
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    sizeBytes: bigintColumn('size_bytes').notNull(),
    title: text('title').notNull(),
    channelName: text('channel_name').notNull(),
    programStartAt: timestamptz('program_start_at').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('captures_created_at_idx').on(t.createdAt),
    index('captures_program_id_idx').on(t.programId),
    index('captures_media_id_idx').on(t.mediaId),
    check('captures_variant_check', oneOf(t.variant, ['broadcast', 'converted'])),
  ],
);

/**
 * 残した番組の持ち主（docs/design/users.md §6）。番組×人で1行。user_idがNULLは「共通」（番組ごとのルールが自動で残した番組、
 * 人を消すときに共通へ移した番組）。持ち主が1つもなくなったら、keepsの行も消す（コードの側で同じトランザクションで）
 */
export const keepOwners = pgTable(
  'keep_owners',
  {
    id: identityId(),
    programId: bigintColumn('program_id')
      .notNull()
      .references(() => keeps.programId, { onDelete: 'cascade' }),
    userId: bigintColumn('user_id').references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [unique('keep_owners_program_user_unique').on(t.programId, t.userId).nullsNotDistinct()],
);

/** 字幕の抽出の状態。queued（待ち・実行中）、done、none（字幕のESがない）、failed */
export const captionStatuses = ['queued', 'done', 'none', 'failed'] as const;
/** 字幕の抽出の状態 */
export type CaptionStatus = (typeof captionStatuses)[number];

/**
 * 録画ごとの字幕の抽出の状態（docs/design/caption-search.md §3）。1録画1行。
 * 行の時刻は、読んだファイルの最初の映像PTS（origin_pts）からのミリ秒
 */
export const recordingCaptions = pgTable(
  'recording_captions',
  {
    recordingId: bigintColumn('recording_id')
      .primaryKey()
      .references(() => recordings.id, { onDelete: 'cascade' }),
    status: text('status', { enum: captionStatuses }).notNull(),
    /** 積み直すたびに進める。古い番号の結果は登録しない */
    attempt: integer('attempt').notNull().default(0),
    /** 抽出の手順のバージョン（CAPTION_METHOD_VERSION） */
    methodVersion: integer('method_version').notNull(),
    /** 読んだ実体 */
    sourceMediaId: bigintColumn('source_media_id').references(() => programMedia.id, {
      onDelete: 'set null',
    }),
    originPts: bigintColumn('origin_pts'),
    lineCount: integer('line_count').notNull().default(0),
    error: text('error'),
    ...timestamps,
  },
  (t) => [
    check('recording_captions_status_check', oneOf(t.status, captionStatuses)),
    index('recording_captions_source_media_id_idx').on(t.sourceMediaId),
    index('recording_captions_pending_idx')
      .on(t.status)
      .where(sql`${t.status} <> 'done'`),
  ],
);

/** 行の出どころ。caption（放送の字幕）、audio（音声の文字起こし）、telop（テロップ）。docs/design/transcript-search.md §7.4 */
export const captionLineSources = ['caption', 'audio', 'telop'] as const;
/** 行の出どころ */
export type CaptionLineSource = (typeof captionLineSources)[number];

/** 文字起こしの状態。queued（待ち・実行中）、done、none（音声のESがない）、failed */
export const transcriptStatuses = ['queued', 'done', 'none', 'failed'] as const;
/** 文字起こしの状態 */
export type TranscriptStatus = (typeof transcriptStatuses)[number];

/**
 * 録画ごとの音声の文字起こしの状態（docs/design/transcript-search.md §7.4）。1録画1行。書くのはcoordinatorのみ。
 * 行の時刻は、読んだファイルの最初の映像PTS（origin_pts）からのミリ秒（字幕の行と同じ決め方）
 */
export const recordingTranscripts = pgTable(
  'recording_transcripts',
  {
    recordingId: bigintColumn('recording_id')
      .primaryKey()
      .references(() => recordings.id, { onDelete: 'cascade' }),
    status: text('status', { enum: transcriptStatuses }).notNull(),
    /** 積み直すたびに進める。古い番号の結果は登録しない */
    attempt: integer('attempt').notNull().default(0),
    /** 手順のバージョン（TRANSCRIPT_METHOD_VERSION） */
    methodVersion: integer('method_version').notNull(),
    /** 使ったモデルの名前（large-v3-turbo） */
    model: text('model'),
    /** 読んだ実体 */
    sourceMediaId: bigintColumn('source_media_id').references(() => programMedia.id, {
      onDelete: 'set null',
    }),
    originPts: bigintColumn('origin_pts'),
    /** 重なりの決まりに使った字幕のattempt（字幕なしで起こしたらnull）。今の字幕と違えば積み直す */
    captionsAttempt: integer('captions_attempt'),
    /** どこまで起こしたか（ミリ秒） */
    progressMs: integer('progress_ms').notNull().default(0),
    durationMs: integer('duration_ms'),
    lineCount: integer('line_count').notNull().default(0),
    /** 重なりで捨てた区間の数 */
    droppedCount: integer('dropped_count').notNull().default(0),
    error: text('error'),
    ...timestamps,
  },
  (t) => [
    check('recording_transcripts_status_check', oneOf(t.status, transcriptStatuses)),
    index('recording_transcripts_source_media_id_idx').on(t.sourceMediaId),
    index('recording_transcripts_pending_idx')
      .on(t.status)
      .where(sql`${t.status} <> 'done'`),
  ],
);

/** テロップの読み取りの状態。queued（待ち・実行中）、done、none（映像がない）、failed */
export const telopStatuses = ['queued', 'done', 'none', 'failed'] as const;
/** テロップの読み取りの状態 */
export type TelopStatus = (typeof telopStatuses)[number];

/**
 * 録画ごとのテロップの読み取りの状態（docs/design/transcript-search.md §8.5）。1録画1行。書くのはcoordinatorのみ。
 * 行（caption_linesのsource = 'telop'）の時刻は、読んだファイルの最初の映像PTS（origin_pts）からのミリ秒
 */
export const recordingTelops = pgTable(
  'recording_telops',
  {
    recordingId: bigintColumn('recording_id')
      .primaryKey()
      .references(() => recordings.id, { onDelete: 'cascade' }),
    status: text('status', { enum: telopStatuses }).notNull(),
    /** 積み直すたびに進める。古い番号の結果は登録しない */
    attempt: integer('attempt').notNull().default(0),
    /** 手順のバージョン（TELOP_METHOD_VERSION） */
    methodVersion: integer('method_version').notNull(),
    /** 読んだ実体 */
    sourceMediaId: bigintColumn('source_media_id').references(() => programMedia.id, {
      onDelete: 'set null',
    }),
    originPts: bigintColumn('origin_pts'),
    /** どこまで読んだか（ミリ秒） */
    progressMs: integer('progress_ms').notNull().default(0),
    durationMs: integer('duration_ms'),
    lineCount: integer('line_count').notNull().default(0),
    error: text('error'),
    ...timestamps,
  },
  (t) => [
    check('recording_telops_status_check', oneOf(t.status, telopStatuses)),
    index('recording_telops_source_media_id_idx').on(t.sourceMediaId),
    index('recording_telops_pending_idx')
      .on(t.status)
      .where(sql`${t.status} <> 'done'`),
  ],
);

/** 字幕文・音声の区間・テロップ1つが1行（docs/design/caption-search.md §3、transcript-search.md §7.4） */
export const captionLines = pgTable(
  'caption_lines',
  {
    id: identityId(),
    recordingId: bigintColumn('recording_id')
      .notNull()
      .references(() => recordings.id, { onDelete: 'cascade' }),
    /** 出どころ。行の原点は出どころごと（caption：recording_captions、audio：recording_transcripts） */
    source: text('source', { enum: captionLineSources }).notNull().default('caption'),
    /** origin_ptsからのミリ秒 */
    startMs: integer('start_ms').notNull(),
    /** 字幕の文（放送の文字のまま） */
    text: text('text').notNull(),
    /** 検索用にそろえた文（NFKC・小文字）。生成列なので書かない。2文字の語で全件を読むとき、行ごとに正規化しないための列 */
    norm: text('norm').generatedAlwaysAs(sql`lower(normalize(text, NFKC))`),
  },
  (t) => [
    index('caption_lines_recording_id_start_ms_idx').on(t.recordingId, t.startMs),
    // 検索語は今の検索と同じnormalizeForSearch（NFKC・小文字）にそろえて、norm LIKE で比べる
    index('caption_lines_norm_trgm_idx').using('gin', t.norm.op('gin_trgm_ops')),
    // テロップの行のみ、小さいかなを大きいかなにそろえた文で探す（docs/design/transcript-search.md §8.12）。式は検索のSQLと同じ
    index('caption_lines_telop_fold_trgm_idx')
      .using(
        'gin',
        sql`(translate(${t.norm}, ${sql.raw(`'${KANA_FOLD_FROM}'`)}, ${sql.raw(`'${KANA_FOLD_TO}'`)})) gin_trgm_ops`,
      )
      .where(sql`${t.source} = 'telop'`),
    check('caption_lines_source_check', oneOf(t.source, captionLineSources)),
  ],
);
