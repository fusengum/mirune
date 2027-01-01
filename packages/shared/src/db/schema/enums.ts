/**
 * DBのtext列に入れる値の一覧（CHECK制約の元になる）。値を増やすときは、ここと制約のマイグレーションを足す。
 *
 * @see docs/design/skeleton.md §3.1
 * @module
 */
export { deinterlaceModes, fpsModes, qualityTiers as qualities } from '../../domain/profiles';
export { resolutions } from '../../domain/resolution';
/** 画面の表示。normal（通常）、tv（テレビモード） */
export const displayModes = ['normal', 'tv'] as const;

/** 番組表に出す局の範囲（人ごと）。timeshift（全録の局のみ）、all（すべての局） */
export const guideScopes = ['timeshift', 'all'] as const;
/** 番組表の局の列の幅（人ごと）。normal（通常）、narrow（狭い） */
export const guideWidths = ['normal', 'narrow'] as const;
/** ユーザーの丸の色（青、赤、紫、茶、緑、灰。実際の色の値は画面のスタイルが持つ。docs/design/users.md §2） */
export const viewerColors = ['blue', 'red', 'purple', 'brown', 'green', 'gray'] as const;
/** ユーザーの丸の色 */
export type ViewerColor = (typeof viewerColors)[number];
/** ユーザーの役割（docs/design/users.md §20）。管理者はこのMirune共通の設定とユーザーの管理ができる */
export const userRoles = ['admin', 'standard'] as const;
/** ユーザーの役割 */
export type UserRole = (typeof userRoles)[number];
/** マシンの種類。local（このマシン）、mirakc（ネットワーク越しのmirakc）、mirakurun（ネットワーク越しのMirakurun） */
export const hostKinds = ['local', 'mirakc', 'mirakurun'] as const;
/** 接続・稼働の状態。online、offline、unknown（まだ確かめていない） */
export const onlineStatuses = ['online', 'offline', 'unknown'] as const;
/** チューナーが受けられる放送の種類。gr（地デジ）、bs_cs（BS・CS）、any（どれでも） */
export const tunerBands = ['gr', 'bs_cs', 'any'] as const;
/** チューナーの役割。timeshift（全録）、reserve（予約・視聴用）、unused（使わない） */
export const tunerRoles = ['timeshift', 'reserve', 'unused'] as const;
/** 保存先の種類。ring（全録のリング）、archive（残した番組・予約録画の保存先） */
export const storageKinds = ['ring', 'archive'] as const;
/** 放送の種類。GR（地デジ）、BS、CS */
export const channelTypes = ['GR', 'BS', 'CS'] as const;
/**
 * 有料の局を見られるか（docs/design/paid-channels-remote-card.md §2.2）。ok：届いた時点で暗号がない、
 * card：録画サーバーのカードを通せば見られる（マシン側で復号するマシンの、契約のない有料の局）、none：契約していないため見られない
 */
export const channelAccesses = ['ok', 'card', 'none'] as const;
/**
 * ネットワーク越しのマシンの「復号する場所」。auto（自動で判定する）、upstream（マシン側で復号する）、
 * server（録画サーバーで復号する）
 */
export const hostDecodeSettings = ['auto', 'upstream', 'server'] as const;
/** 復号する場所の設定 */
export type HostDecodeSetting = (typeof hostDecodeSettings)[number];
/** 自動の判定の結果。upstream（マシン側で復号できる）、server（マシン側では復号しない） */
export const hostDecodeDetections = ['upstream', 'server'] as const;
/** 復号する場所の自動の判定の結果 */
export type HostDecodeDetection = (typeof hostDecodeDetections)[number];
export { matchKinds } from '../../domain/quality-rules';
/** ワーカーのGPUの種類。nvidia、intel、amd、cpu（GPUなし） */
export const workerFlavors = ['nvidia', 'intel', 'amd', 'cpu'] as const;
/** エンコーダーの選択。auto（自動）、nvenc、qsv、amf（AMD）、software */
export const encodeBackends = ['auto', 'nvenc', 'qsv', 'amf', 'software'] as const;
/** 設定を反映する先のmirakc。mirakc_a（全録）、mirakc_b（予約・視聴用） */
export const configTargets = ['mirakc_a', 'mirakc_b'] as const;
/** 設定の反映の方法。now（今すぐ）、maintenance（メンテナンスの時刻） */
export const applyModes = ['now', 'maintenance'] as const;
/** 設定の反映の状態。pending（待ち）、applied（反映済み）、failed（失敗）、superseded（あとの設定に置き換わった） */
export const revisionStatuses = ['pending', 'applied', 'failed', 'superseded'] as const;
/** シリーズの判定の方法。eit_series（放送の番組情報のシリーズ）、title_slot（同じ局・曜日・時刻の同じ番組名） */
export const seriesBases = ['eit_series', 'title_slot'] as const;
/** 録画の実体の種類。broadcast（DR）、converted（変換済み） */
export const mediaKinds = ['broadcast', 'converted'] as const;
/**
 * 放送画質の状態。recording（録画中）、available（リングに残っている）、overwritten（上書きされた、または削除された）、
 * copied（archiveにコピー済み）、detached（全録から外した局のリングに残っている。外した局の期間が過ぎるまで再生できる）、
 * recorded（予約で録ったDRのファイル。archiveの保存先にあり、ringにもmirakcの記録にも対応しない。docs/design/reservation.md §3.3）。
 * recording_file（録画中の予約のファイル。録画の開始で作り、取り込みで同じ行をrecordedにする。docs/design/reservation.md §16）。
 * expired・deletedは、予約で録ったDRを自動削除で消したあと（deleted_atつき。変換済みと同じ理由の分け方）
 */
export const broadcastStatuses = [
  'recording',
  'available',
  'overwritten',
  'copied',
  'detached',
  'recorded',
  'recording_file',
  'expired',
  'deleted',
] as const;
/** 放送画質をどの仕組みで録ったか。timeshift（全録）、reservation（予約・視聴用の録画の仕組みでの予約録画）、edcb（EDCBに送った予約） */
export const mediaOrigins = ['timeshift', 'reservation', 'edcb'] as const;
/** 放送画質を録った仕組み */
export type MediaOrigin = (typeof mediaOrigins)[number];
/** 予約の種類。tunerは予約・視聴用チューナーで録る、timeshiftは全録の録画を放送後に残す（docs/design/reservation.md §3.5） */
export const reservationModes = ['tuner', 'timeshift'] as const;
/** 予約の種類 */
export type ReservationMode = (typeof reservationModes)[number];
/** 予約を録るバックエンド。mirakc（Miruneが用意する予約・視聴用の録画の仕組み）、edcb、none（全録から残すのでチューナーを使わない） */
export const reservationBackends = ['mirakc', 'edcb', 'none'] as const;
/** 予約を録るバックエンド */
export type ReservationBackend = (typeof reservationBackends)[number];
/**
 * 予約の状態（docs/design/reservation.md §10）。pending（録画の仕組みにまだ登録していない）→ waiting_epg（番組情報の反映待ち）／
 * scheduled（登録済み）→ rescheduling（開始時刻の確定待ち）→ recording → finished／failed。cancelled（取り消し）、
 * expired（番組が終わっても録画の仕組みから結果を読めなかった）
 */
export const reservationStatuses = [
  'pending',
  'waiting_epg',
  'scheduled',
  'rescheduling',
  'recording',
  'finished',
  'failed',
  'cancelled',
  'expired',
] as const;
/** 予約の状態 */
export type ReservationStatus = (typeof reservationStatuses)[number];
/** 毎回予約の規則の種類（docs/design/reservation.md §4.1）。series（シリーズ）、keyword（キーワード＋局＋ジャンル） */
export const reservationRuleKinds = ['series', 'keyword'] as const;
/** 毎回予約の規則の種類 */
export type ReservationRuleKind = (typeof reservationRuleKinds)[number];
/** 有効な予約（同じ番組にもう1つ入れられない、一覧の「これからの予約」に出る） */
export const activeReservationStatuses = [
  'pending',
  'waiting_epg',
  'scheduled',
  'rescheduling',
  'recording',
] as const satisfies readonly ReservationStatus[];
export { keepCopyStates, storeCopyStates } from '../../domain/keep-copy';
export {
  exportContents,
  exportFileStates,
  exportLayouts,
  exportScopes,
  exportTargetStates,
  exportVerifyModes,
} from '../../domain/export';
/**
 * 変換済みの状態。queued（待ち）、extracting（録画の切り出し中）、encoding（変換中）、verifying（検証中）、ready（完了）、
 * expired（保持期間が過ぎた）、deleted（削除した）、failed（失敗）、cancelled（利用者が取り消した）
 */
export const convertedStatuses = [
  'queued',
  'extracting',
  'encoding',
  'verifying',
  'ready',
  'expired',
  'deleted',
  'failed',
  // 利用者が変換を取り消した。キューに積み直さない（「変換を始める」で待ちに戻す）。数えるのも失敗とは別
  'cancelled',
] as const;
/** ジョブの種類。convert（変換）、keep_copy（「残す」のコピー）、export（書き出し）、thumbnail（サムネイル） */
export const jobKinds = ['convert', 'keep_copy', 'export', 'thumbnail'] as const;
/** ジョブの状態 */
export const jobStates = ['queued', 'active', 'completed', 'failed', 'cancelled'] as const;
/** 通知の重大度 */
export const severities = ['info', 'warning', 'error'] as const;
/** 受信の記録の計測の方法。extract（切り出しの計測）、probe（ffprobeでの確認） */
export const healthSources = ['extract', 'probe'] as const;
/**
 * 初期設定ウィザードの作業の種類。detect-tuners（チューナーの検出）、scan-channels（チャンネルの検出）、
 * probe-storage（保存先の確認）、read-channels・import-channels（局の読み込みと取り込み）、
 * check-card-reader（カードリーダーの確認）、probe-export・add-export（録画の書き出し先の確認と追加）、
 * disk-*（画面からのディスクの追加。guardが実行する）、update-*（画面からの更新の見込み・実行・復元。guardが実行する）
 */
export const setupTaskKinds = [
  'detect-tuners',
  'scan-channels',
  'probe-storage',
  'read-channels',
  'import-channels',
  'check-card-reader',
  'probe-export',
  'add-export',
  'disk-list',
  'disk-format',
  'disk-mount',
  'update-plan',
  'update-apply',
  'update-rollback',
] as const;
/** 初期設定ウィザードの作業の状態 */
export const setupTaskStatuses = ['queued', 'running', 'done', 'failed'] as const;
export { convertSkipReasons, recordingEventKinds } from '../../domain/recording-report';

/** 再生の終わり方（watch_events）。最後まで／途中まで／「視聴済みにする」。docs/design/recommendations.md §3.3 */
export const watchEndings = ['completed', 'partial', 'marked_watched'] as const;
/** 再生を開いた入口（watch_events）。再生画面のURLの`via`と、戻るリンクの`from`から決める */
export const watchEntries = [
  'guide',
  'search',
  'home',
  'programs',
  'recommend',
  'next',
  'series',
  'reservations',
  'captures',
  'other',
] as const;
/** 再生を開いた入口 */
export type WatchEntry = (typeof watchEntries)[number];
export { captionFontChoices, captionFontKinds } from '../../domain/caption-font';
