/**
 * 設定系のテーブル。ユーザー、共通の設定、チューナーとマシン、保存先、変換のプロファイルとルール、局、ワーカー、
 * mirakcの設定の履歴、初期設定ウィザードの作業を持つ。
 *
 * @see docs/design/skeleton.md §3.2
 * @module
 */
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  smallint,
  text,
  unique,
} from 'drizzle-orm/pg-core';
import { bigintColumn, bytea, identityId, oneOf, timestamps, timestamptz } from './columns';
import {
  applyModes,
  captionFontChoices,
  captionFontKinds,
  channelAccesses,
  channelTypes,
  configTargets,
  deinterlaceModes,
  displayModes,
  encodeBackends,
  fpsModes,
  guideScopes,
  guideWidths,
  hostDecodeDetections,
  hostDecodeSettings,
  hostKinds,
  matchKinds,
  onlineStatuses,
  qualities,
  resolutions,
  revisionStatuses,
  setupTaskKinds,
  setupTaskStatuses,
  storageKinds,
  tunerBands,
  tunerRoles,
  userRoles,
  viewerColors,
  workerFlavors,
} from './enums';

/**
 * ユーザー。1行が1人を表す。
 *
 * ユーザーの追加・変更・削除は、管理者がwebの「ユーザーの管理」から行い、各自の個人設定はそのユーザーがwebから書く。
 * 削除すると、その人の視聴の記録・キーワード・キャプチャなどもあわせて消える。
 *
 * @see docs/design/users.md
 */
export const users = pgTable(
  'users',
  {
    id: identityId(),
    /** 行のキー（画面に出さない）。ユーザーごとに`viewer:<UUID>`の形式（docs/design/users.md §2） */
    login: text('login').notNull(),
    /** ユーザーの名前（1〜12文字、重ならない）。画面に出す名前はこれ */
    displayName: text('display_name').notNull(),
    /** 丸の色（viewerColors）。古いプログラムが行を足すときは既定の青になる */
    color: text('color', { enum: viewerColors }).notNull().default('blue'),
    /** PINのscryptのハッシュ。なければnull（docs/design/users.md §4） */
    pinHash: text('pin_hash'),
    /** PINを付けた・変えた・外した時刻。端末のCookieの世代に使う。PINがなければnull */
    pinChangedAt: timestamptz('pin_changed_at'),
    /** 役割（admin＝管理者、standard＝標準ユーザー）。管理者は必ずPINを持ち、最後の1人は外せない（docs/design/users.md §20） */
    role: text('role', { enum: userRoles }).notNull().default('standard'),
    /** 選ぶ画面の並び順（小さい順） */
    sortOrder: integer('sort_order').notNull().default(0),
    /** 画面の表示（normal・tv）。画面の表示は端末ごとのCookieで決めるため、読まない */
    displayMode: text('display_mode', { enum: displayModes }).notNull().default('normal'),
    /** 再生の最初の解像度（利用者ごとの設定。再生中に選び直しても、この値は「既定にする」で変えたときのみ変わる） */
    defaultResolution: text('default_resolution', { enum: resolutions }).notNull().default('1080p'),
    /** 互換性を優先する：端末がHEVCを再生できても、再生はH.264で送る（HEVCを再生できない端末向けの変換の確認にも使う） */
    preferCompatibility: boolean('prefer_compatibility').notNull().default(false),
    /** 「CMを自動でとばす」（人ごと、既定オフ。docs/design/cm-detection.md §4.11） */
    autoSkipCm: boolean('auto_skip_cm').notNull().default(false),
    /** 字幕を出す（人ごと、どの端末でも同じ。既定オフ） */
    captionsOn: boolean('captions_on').notNull().default(false),
    /**
     * データ放送を自動で表示する（人ごと、既定オフ。docs/design/playback.md §11.10）。オンは再生の開始からデータ放送を
     * 読み、放送側が表示した画面を出す。オフは「d」を押したときのみ開く
     */
    autoOpenDataBroadcast: boolean('auto_open_data_broadcast').notNull().default(false),
    /** 番組表に出す局の範囲（人ごと） */
    guideScope: text('guide_scope', { enum: guideScopes }).notNull().default('timeshift'),
    /** 番組表の局の列の幅（人ごと） */
    guideWidth: text('guide_width', { enum: guideWidths }).notNull().default('normal'),
    /** 「次の回を自動で再生する」（このMiruneでひとつ。既定オン。docs/design/series-playthrough.md §9） */
    autoNextEpisode: boolean('auto_next_episode').notNull().default(true),
    /** 「視聴済みの回をとばす」（次の回を選ぶとき。既定オフ） */
    skipWatchedEpisodes: boolean('skip_watched_episodes').notNull().default(false),
    /** 毎日のニュースと通販の番組を、おすすめと「よく視聴するシリーズ」に表示しない（人ごと。既定オン。docs/design/recommendations.md §14.3） */
    hideRoutinePrograms: boolean('hide_routine_programs').notNull().default(true),
    /** 字幕の字体の選択（人ごと。docs/design/playback.md §11.7）。nullは選んでいない（丸ゴシックが入っていればそれ、なければ同梱の字体） */
    captionFont: text('caption_font', { enum: captionFontChoices }),
    /**
     * イマーシブのホームの「ジャンルから選択する」に出す大分類（content_nibble_level_1）を、並べる順に（人ごと。
     * docs/design/immersive-mode.md §15）。nullは自動（録画の多い順）
     */
    homeGenres: jsonb('home_genres').$type<number[]>(),
    /** ホームの全録の状態のバナーで「確認しました」にした異常のキー（人ごと。docs/design/home.md §3.1）。もう起きていない異常のキーは、次に確認するときとバナーを出すときに取り除く */
    dismissedStatusAlerts: jsonb('dismissed_status_alerts')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** 最後にユーザーとして選ばれた時刻 */
    lastSeenAt: timestamptz('last_seen_at'),
    ...timestamps,
  },
  (t) => [
    unique('users_login_unique').on(t.login),
    check(
      'users_caption_font_check',
      sql`${t.captionFont} is null or ${oneOf(t.captionFont, captionFontChoices)}`,
    ),
    check('users_display_mode_check', oneOf(t.displayMode, displayModes)),
    check('users_default_resolution_check', oneOf(t.defaultResolution, resolutions)),
    check('users_color_check', oneOf(t.color, viewerColors)),
    check('users_role_check', oneOf(t.role, userRoles)),
    check('users_guide_scope_check', oneOf(t.guideScope, guideScopes)),
    check('users_guide_width_check', oneOf(t.guideWidth, guideWidths)),
  ],
);

/**
 * 利用者が入れた字幕の字体。1行が1種類の字体（Windows TVの3つ。単体のTTFに組み直したもの）を表す。このMiruneで共通。
 *
 * 管理者がwebの設定から入れ、外すと行を消す。
 *
 * @see docs/design/playback.md §11.7
 */
export const captionFonts = pgTable(
  'caption_fonts',
  {
    kind: text('kind', { enum: captionFontKinds }).primaryKey(),
    data: bytea('data').notNull(),
    ...timestamps,
  },
  (t) => [check('caption_fonts_kind_check', oneOf(t.kind, captionFontKinds))],
);

/**
 * このMirune共通の設定。1行が1つの設定項目を表すkey-value。
 *
 * 管理者がwebの設定画面から書く。行がなければ既定値を使う（値の形と既定値はshared/domain/settings.ts）。
 */
export const settings = pgTable('settings', {
  /** 設定項目の名前（`epg.import_scope`のようなドット区切り） */
  key: text('key').primaryKey(),
  /** 設定の値。形は項目ごとに決まる */
  value: jsonb('value').notNull(),
  ...timestamps,
});

/**
 * チューナーを持つマシン。1行が1台を表す。録画サーバー自身（local）も1行持つ。
 *
 * 初期設定ウィザードと設定の「マシン」でwebが書き、coordinatorが接続の状態と復号の判定の結果を更新する。
 * 削除するときは、webがそのマシンのチューナーを先に消す。
 *
 * @see docs/design/tuner-pc.md
 */
export const tunerHosts = pgTable(
  'tuner_hosts',
  {
    id: identityId(),
    /** 内部の名前（mirakcのチューナー名の先頭になる）。画面には出さない */
    name: text('name').notNull(),
    /** 利用者が付けた名前。nullなら種類から決める（「このマシン（録画サーバー）」など。webのhost-label.ts） */
    displayName: text('display_name'),
    kind: text('kind', { enum: hostKinds }).notNull(),
    baseUrl: text('base_url'),
    /**
     * ほかの録画に譲る（ネットワーク越しのマシンへの受信の優先度を、ほかの録画ソフトより低くする）。
     * ほかの録画ソフトと同じチューナーを共用するときに選ぶ。docs/design/tuner-pc.md §5
     */
    yieldToOthers: boolean('yield_to_others').notNull().default(false),
    /**
     * 復号する場所。auto（自動で判定する。既定）、upstream（マシン側で復号する）、
     * server（録画サーバーで復号する）。localでは使わない。配置パターン4は、これによらずマシン側で復号する
     */
    decodeSetting: text('decode_setting', { enum: hostDecodeSettings }).notNull().default('auto'),
    /** 自動の判定の結果（マシンの検出で、無料の放送を数秒受けて決める）。nullは判定できていない（録画サーバーで復号する） */
    decodeDetected: text('decode_detected', { enum: hostDecodeDetections }),
    /** 自動の判定を行った時刻 */
    decodeCheckedAt: timestamptz('decode_checked_at'),
    /** 接続の状態。coordinatorが死活監視で更新する */
    status: text('status', { enum: onlineStatuses }).notNull().default('unknown'),
    /** 最後に接続できた時刻 */
    lastSeenAt: timestamptz('last_seen_at'),
    ...timestamps,
  },
  (t) => [
    unique('tuner_hosts_name_unique').on(t.name),
    check('tuner_hosts_kind_check', oneOf(t.kind, hostKinds)),
    check('tuner_hosts_status_check', oneOf(t.status, onlineStatuses)),
    check('tuner_hosts_decode_setting_check', oneOf(t.decodeSetting, hostDecodeSettings)),
    check(
      'tuner_hosts_decode_detected_check',
      sql`${t.decodeDetected} is null or ${oneOf(t.decodeDetected, hostDecodeDetections)}`,
    ),
    // このマシン（local）だけが接続先を持たない
    check('tuner_hosts_base_url_check', sql`(${t.kind} = 'local') = (${t.baseUrl} is null)`),
  ],
);

/**
 * チューナー。1行が1台を表す。
 *
 * 初期設定ウィザードと設定の「録画」「マシン」でwebが書く。役割（role）の変更もwebが行う。
 * マシンを消すときに、webが先にそのマシンのチューナーを消す（外部キーはrestrict）。
 *
 * @see docs/design/tuner-pc.md
 */
export const tuners = pgTable(
  'tuners',
  {
    id: identityId(),
    hostId: bigintColumn('host_id')
      .notNull()
      .references(() => tunerHosts.id, { onDelete: 'restrict' }),
    /** マシンの中での名前 */
    name: text('name').notNull(),
    /** 検出した機種名。nullなら手入力 */
    preset: text('preset'),
    band: text('band', { enum: tunerBands }).notNull(),
    /** BS・CSを受けるとき、このチューナーからアンテナへ給電する（このマシンのチューナーのみ） */
    lnbPower: boolean('lnb_power').notNull().default(false),
    /** 役割（全録・予約と視聴・使わない） */
    role: text('role', { enum: tunerRoles }).notNull().default('unused'),
    /** 受信コマンド（Mustache）。このマシンのチューナーのみ。それ以外はnull */
    command: text('command'),
    /** 接続先の`/api/tuners`の番号。ネットワーク越しのマシンのみ。それ以外はnull */
    remoteIndex: integer('remote_index'),
    /** 画面の並び順（小さい順） */
    sortOrder: integer('sort_order').notNull().default(0),
    ...timestamps,
  },
  (t) => [
    unique('tuners_host_id_name_unique').on(t.hostId, t.name),
    check('tuners_band_check', oneOf(t.band, tunerBands)),
    check('tuners_role_check', oneOf(t.role, tunerRoles)),
  ],
);

/**
 * 保存先。1行が1つのディレクトリを表す（全録のリングか、残した番組のarchive）。
 *
 * 初期設定ウィザードと設定の「保存先」でwebが書き、coordinatorが使用量を`statfs`で更新する。
 * 使用中の保存先は消せない（外部キーはrestrict）。
 */
export const storages = pgTable(
  'storages',
  {
    id: identityId(),
    /** 内部の名前（ring-server1など）。画面には出さない */
    name: text('name').notNull(),
    /** 利用者が付けた名前。nullなら種類と場所から決める（webのstorage-label.ts） */
    displayName: text('display_name'),
    kind: text('kind', { enum: storageKinds }).notNull(),
    /** コンテナの中の絶対パス */
    path: text('path').notNull(),
    /** 容量（バイト） */
    totalBytes: bigintColumn('total_bytes').notNull().default(0),
    /** 使用量（バイト）。coordinatorが定期的に測る */
    usedBytes: bigintColumn('used_bytes').notNull().default(0),
    /** 容量と使用量を測った時刻 */
    measuredAt: timestamptz('measured_at'),
    /** 使用するか。falseなら新しい録画や変換の保存先に選ばない */
    enabled: boolean('enabled').notNull().default(true),
    ...timestamps,
  },
  (t) => [
    unique('storages_path_unique').on(t.path),
    check('storages_kind_check', oneOf(t.kind, storageKinds)),
  ],
);

/**
 * 変換のプロファイル。1行が1つの変換の設定（ジャンル別のフレームレート、インターレース解除、画質）を表す。
 *
 * 初期値の5件（`is_builtin`）はseedが作る。利用者の追加・変更・削除は、管理者がwebの設定から行う。
 *
 * @see docs/design/convert-rules.md
 */
export const encodeProfiles = pgTable(
  'encode_profiles',
  {
    id: identityId(),
    name: text('name').notNull(),
    /** 対象のジャンル（大分類の番号）。空なら特定のジャンルに限らない */
    genreLv1: integer('genre_lv1')
      .array()
      .notNull()
      .default(sql`'{}'::integer[]`),
    fpsMode: text('fps_mode', { enum: fpsModes }).notNull(),
    deinterlace: text('deinterlace', { enum: deinterlaceModes }).notNull(),
    /** 画質ごとのエンコーダーの値（`{high:{qvbr:32}, ...}`）。解像度などもここ */
    qualityParams: jsonb('quality_params').notNull(),
    /** エンコーダーに追加で渡す引数 */
    extraArgs: text('extra_args')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** 初期値として同梱したものか（消せない） */
    isBuiltin: boolean('is_builtin').notNull().default(false),
    /** 画面の並び順（小さい順） */
    sortOrder: integer('sort_order').notNull().default(0),
    ...timestamps,
  },
  (t) => [
    check('encode_profiles_fps_mode_check', oneOf(t.fpsMode, fpsModes)),
    check('encode_profiles_deinterlace_check', oneOf(t.deinterlace, deinterlaceModes)),
  ],
);

/**
 * 局。1行が1つのサービス（放送局のチャンネル）を表す。
 *
 * coordinatorが番組情報の取り込み（mirakcのサービス一覧）で作り、更新する。全録の有無・保持期間・画質などの設定は、
 * 管理者がwebの設定から書く。録画や番組が残っている局は消さない（外部キーはrestrict）。
 */
export const channels = pgTable(
  'channels',
  {
    id: identityId(),
    /** ネットワークID */
    networkId: integer('network_id').notNull(),
    /** サービスID */
    serviceId: integer('service_id').notNull(),
    /** mirakcのサービスID（network_id × 100000 + service_id） */
    mirakcServiceId: bigintColumn('mirakc_service_id').notNull(),
    /** 局名 */
    name: text('name').notNull(),
    /** 放送の種類（GR・BS・CS） */
    type: text('type', { enum: channelTypes }).notNull(),
    /** 物理チャンネル */
    channel: text('channel').notNull(),
    /** 同じ電波のまとまり（type + channel）。1台のチューナーで録る単位 */
    transportGroup: text('transport_group').notNull(),
    /** mirakcのserviceのremoteControlKeyId（リモコンのキー）。地デジの3桁の番号の元。取り込みで埋める */
    remoteControlKeyId: integer('remote_control_key_id'),
    /**
     * mirakcのserviceのlogoId（放送のSDTのlogo_id）。station_logosと (network_id, logo_id) で結びつく。
     * nullは「分からない」、0はNHKの正しいID。取り込みで埋める
     */
    logoId: smallint('logo_id'),
    /** 画面の並び順（小さい順） */
    sortOrder: integer('sort_order').notNull().default(0),
    /** 全録するか */
    timeshiftEnabled: boolean('timeshift_enabled').notNull().default(false),
    /** 変換して残す時間帯。24ビットでbit0 = 0時台。既定はすべての時間帯 */
    keepHoursMask: integer('keep_hours_mask').notNull().default(16_777_215),
    /** 変換の画質 */
    quality: text('quality', { enum: qualities }).notNull().default('standard'),
    /** 全録のリングに残す日数 */
    ringDays: numeric('ring_days', { precision: 4, scale: 1 }).notNull().default('2'),
    /** リングを置く保存先。nullなら未割り当て */
    ringStorageId: bigintColumn('ring_storage_id').references(() => storages.id, {
      onDelete: 'restrict',
    }),
    /** 変換済みを残す日数 */
    retentionDays: integer('retention_days').notNull().default(14),
    /** 既定の変換プロファイル。nullならジャンルから決める */
    defaultProfileId: bigintColumn('default_profile_id').references(() => encodeProfiles.id, {
      onDelete: 'restrict',
    }),
    /** この局のCMの位置を調べるか（docs/design/cm-detection.md §4.23）。オフでもロゴは消さない */
    cmDetection: boolean('cm_detection').notNull().default(true),
    /** 実測。nullなら7.5GB/時で換算する */
    measuredGbPerHour: numeric('measured_gb_per_hour', { precision: 6, scale: 2 }),
    /** 有料の局（SDTのfree_CA_mode）。nullはまだ読んでいない（docs/design/paid-channels-remote-card.md §2.2） */
    paid: boolean('paid'),
    /** 有料の局を見られるか。nullはまだ確かめていない（無料の局もnull）。noneの局に「￥」を出す */
    access: text('access', { enum: channelAccesses }),
    /** accessを最後に確かめた日時 */
    accessCheckedAt: timestamptz('access_checked_at'),
    ...timestamps,
  },
  (t) => [
    unique('channels_network_id_service_id_unique').on(t.networkId, t.serviceId),
    check('channels_access_check', oneOf(t.access, channelAccesses)),
    unique('channels_mirakc_service_id_unique').on(t.mirakcServiceId),
    check('channels_type_check', oneOf(t.type, channelTypes)),
    check('channels_quality_check', oneOf(t.quality, qualities)),
    check('channels_keep_hours_mask_check', sql`${t.keepHoursMask} between 0 and 16777215`),
    check(
      'channels_mirakc_service_id_check',
      sql`${t.mirakcServiceId} = ${t.networkId}::bigint * 100000 + ${t.serviceId}`,
    ),
    check('channels_ring_days_check', sql`${t.ringDays} > 0`),
    check('channels_retention_days_check', sql`${t.retentionDays} > 0`),
  ],
);

/**
 * 放送で送られている局ロゴ（CDTのPNG）。1行が1つのロゴ（種類と版ごと）を表す。
 *
 * workerが放送から集めて書く。局とは (network_id, logo_id) で結びつける（logo_idは放送網ごとの番号なので、
 * network_idと組にする）。種類（logo_type）はARIB STD-B21の0〜5。
 *
 * @see docs/design/guide.md §8
 */
export const stationLogos = pgTable(
  'station_logos',
  {
    id: identityId(),
    networkId: integer('network_id').notNull(),
    logoId: smallint('logo_id').notNull(),
    /** ロゴの種類（ARIB STD-B21の0〜5） */
    logoType: smallint('logo_type').notNull(),
    /** ロゴの版 */
    logoVersion: smallint('logo_version').notNull(),
    /** 8ビットのパレットPNG（1 KB前後）。そのままブラウザで描ける */
    png: bytea('png').notNull(),
    /** 放送から集めた時刻 */
    collectedAt: timestamptz('collected_at').notNull().defaultNow(),
  },
  (t) => [
    unique('station_logos_network_logo_type_unique').on(t.networkId, t.logoId, t.logoType),
    check('station_logos_logo_type_check', sql`${t.logoType} between 0 and 5`),
  ],
);

/**
 * 画質のルール。1行が1つの条件（キーワードかジャンル）と、当てはまる番組に適用する変換の設定を表す。
 *
 * 管理者がwebの設定から書く。priorityの小さい順に評価し、nullの項目は「変えない」。
 *
 * @see docs/design/convert-rules.md
 */
export const qualityRules = pgTable(
  'quality_rules',
  {
    id: identityId(),
    /** 評価の順（小さい順） */
    priority: integer('priority').notNull(),
    /** 条件の種類（キーワード・ジャンル） */
    matchKind: text('match_kind', { enum: matchKinds }).notNull(),
    /** 条件の値（キーワードの文字列、またはジャンルの指定） */
    pattern: text('pattern').notNull(),
    /** 対象の局。nullなら全局 */
    channelId: bigintColumn('channel_id').references(() => channels.id, { onDelete: 'restrict' }),
    /** 適用する画質。nullなら変えない */
    quality: text('quality', { enum: qualities }),
    profileId: bigintColumn('profile_id').references(() => encodeProfiles.id, {
      onDelete: 'restrict',
    }),
    /** 適用する保持日数。nullなら変えない */
    retentionDays: integer('retention_days'),
    /** 当たった番組を自動で「残す」か */
    autoKeep: boolean('auto_keep').notNull().default(false),
    /** 当たった番組を変換しない（DRのみ）。trueのとき、qualityとprofile_idは使わない（docs/design/convert-rules.md） */
    skipConvert: boolean('skip_convert').notNull().default(false),
    /** 有効か */
    enabled: boolean('enabled').notNull().default(true),
    ...timestamps,
  },
  (t) => [
    index('quality_rules_priority_idx').on(t.priority),
    check('quality_rules_match_kind_check', oneOf(t.matchKind, matchKinds)),
    check(
      'quality_rules_quality_check',
      sql`${t.quality} is null or ${oneOf(t.quality, qualities)}`,
    ),
  ],
);

/**
 * ワーカー。1行が1つのワーカープロセス（変換・配信・coordinatorなどのマシン）を表す。
 *
 * 各ワーカーが起動時にRedisへ心拍を書き、coordinatorがこのテーブルへ転記する。設定の「エンコード」の値はwebが書く。
 * 作り直しで増えた古い行は、coordinatorが新しい行にまとめて消す。
 */
export const workers = pgTable(
  'workers',
  {
    id: identityId(),
    /** 内部の名前（MIRUNE_WORKER_NAME。作り直しても変わらない値にする）。画面には出さない */
    name: text('name').notNull(),
    /** 利用者が付けた名前。nullなら役割から決める（「このマシン（録画サーバー）」など。webのhost-label.ts） */
    displayName: text('display_name'),
    /** 担当する役割（coordinator・encoder・streamerなど） */
    roles: text('roles').array().notNull(),
    /** GPUの種類 */
    flavor: text('flavor', { enum: workerFlavors }).notNull(),
    /** ワーカーのMiruneのバージョン（起動のたびに書く）。nullは、バージョンを書かない古いワーカー */
    version: text('version'),
    /** 変換に使うエンコーダー */
    encodeBackend: text('encode_backend', { enum: encodeBackends }).notNull().default('auto'),
    /** 視聴のためのトランスコードに使うエンコーダー */
    streamBackend: text('stream_backend', { enum: encodeBackends }).notNull().default('auto'),
    /** ハードウェアエンコーダーが失敗したとき、ソフトウェアで再試行するか */
    softwareFallback: boolean('software_fallback').notNull().default(false),
    /** 変換の同時実行数 */
    concurrency: integer('concurrency').notNull().default(1),
    /**
     * 番組ごとにCMの位置を同時に調べる数の上限（docs/design/cm-detection.md §4.22）。変換の順番待ちがなく、視聴のための
     * 変換が動いていないときだけこの数まで並べ、ほかのときは1本
     */
    cmDetectConcurrency: integer('cm_detect_concurrency').notNull().default(1),
    /** 変換する時間帯（時）。両方nullなら常時 */
    encodeWindowStart: integer('encode_window_start'),
    encodeWindowEnd: integer('encode_window_end'),
    /** 検出したエンコーダーとツールのバージョン */
    capabilities: jsonb('capabilities')
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** プロファイルごとの実測の変換速度 */
    measuredFps: jsonb('measured_fps')
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** 最後に心拍を受けた時刻 */
    lastHeartbeatAt: timestamptz('last_heartbeat_at'),
    /** 稼働の状態 */
    status: text('status', { enum: onlineStatuses }).notNull().default('unknown'),
    ...timestamps,
  },
  (t) => [
    unique('workers_name_unique').on(t.name),
    check('workers_flavor_check', oneOf(t.flavor, workerFlavors)),
    check('workers_encode_backend_check', oneOf(t.encodeBackend, encodeBackends)),
    check('workers_stream_backend_check', oneOf(t.streamBackend, encodeBackends)),
    check('workers_status_check', oneOf(t.status, onlineStatuses)),
    check('workers_concurrency_check', sql`${t.concurrency} >= 1`),
    check('workers_cm_detect_concurrency_check', sql`${t.cmDetectConcurrency} between 1 and 4`),
    check(
      'workers_encode_window_check',
      sql`(${t.encodeWindowStart} is null and ${t.encodeWindowEnd} is null) or (${t.encodeWindowStart} between 0 and 23 and ${t.encodeWindowEnd} between 0 and 24)`,
    ),
  ],
);

/**
 * mirakcの設定の履歴。1行が1回の設定の保存（反映の依頼）を表す。
 *
 * 設定の保存でwebが`pending`で追加し、coordinatorが反映して状態と結果を更新する。
 * 期限を過ぎた古い履歴は、coordinatorのhousekeepingが消す（各targetの最新の反映済みなどは残す）。
 *
 * @see docs/design/skeleton.md §6
 */
export const configRevisions = pgTable(
  'config_revisions',
  {
    id: identityId(),
    /** 対象のmirakc（全録のmirakc_a、予約・視聴用のmirakc_b） */
    target: text('target', { enum: configTargets }).notNull(),
    /** 生成した設定ファイル（YAML）の全文 */
    yaml: text('yaml').notNull(),
    /** リングの計画（mirakc_aのみ。それ以外はnull） */
    ringPlan: jsonb('ring_plan'),
    /**
     * 全録（A）のチューナー別のmirakcの一覧（docs/design/timeshift-hot-change.md §4.6。shared/mirakcのTimeshiftLayout）。
     * チューナー別のmirakcごとのconfig.ymlとリングの計画、ポート。Bと、チューナー別のmirakcの形より前の版はnull
     */
    shards: jsonb('shards'),
    /** 設定の内容のハッシュ。変更の有無の判定に使う */
    hash: text('hash').notNull(),
    /** 保存したユーザー */
    createdBy: bigintColumn('created_by').references(() => users.id, { onDelete: 'set null' }),
    /** 反映の方法（今すぐ・メンテナンスの時刻） */
    applyMode: text('apply_mode', { enum: applyModes }).notNull(),
    /** 反映の予定時刻（メンテナンスの反映のみ） */
    scheduledAt: timestamptz('scheduled_at'),
    /** 反映した時刻 */
    appliedAt: timestamptz('applied_at'),
    /** 反映の状態 */
    status: text('status', { enum: revisionStatuses }).notNull().default('pending'),
    /** 失敗したときの理由 */
    error: text('error'),
    /** 未変換の番組が消える局など、保存の前に利用者へ見せた警告 */
    warnings: jsonb('warnings')
      .notNull()
      .default(sql`'[]'::jsonb`),
    ...timestamps,
  },
  (t) => [
    index('config_revisions_target_status_idx').on(t.target, t.status),
    check('config_revisions_target_check', oneOf(t.target, configTargets)),
    check('config_revisions_apply_mode_check', oneOf(t.applyMode, applyModes)),
    check('config_revisions_status_check', oneOf(t.status, revisionStatuses)),
  ],
);

/**
 * 初期設定ウィザードの作業。1行が1回の作業（チューナーの検出、チャンネルの検出、保存先の確認など）を表す。
 *
 * webが行を作ってsetupキューに積み、coordinatorが進み具合と結果を書く。画面は行を読んで進み具合を出す。
 * 結果（jsonb）の形はshared/domain/setup-task.tsにある。
 *
 * @see docs/design/setup-wizard.md
 */
export const setupTasks = pgTable(
  'setup_tasks',
  {
    id: identityId(),
    /** 作業の種類 */
    kind: text('kind', { enum: setupTaskKinds }).notNull(),
    /** 作業の入力（対象のマシンなど） */
    params: jsonb('params')
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** 作業の状態 */
    status: text('status', { enum: setupTaskStatuses }).notNull().default('queued'),
    /** 進み具合。画面が読んで表示する */
    progress: jsonb('progress')
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** 作業の結果。終わるまでnull */
    result: jsonb('result'),
    /** 失敗したときの理由 */
    error: text('error'),
    /** 依頼したユーザー */
    createdBy: bigintColumn('created_by').references(() => users.id, { onDelete: 'set null' }),
    /** 終わった時刻 */
    finishedAt: timestamptz('finished_at'),
    ...timestamps,
  },
  (t) => [
    index('setup_tasks_kind_status_idx').on(t.kind, t.status),
    check('setup_tasks_kind_check', oneOf(t.kind, setupTaskKinds)),
    check('setup_tasks_status_check', oneOf(t.status, setupTaskStatuses)),
  ],
);
