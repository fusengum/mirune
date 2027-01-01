/**
 * 初期設定ウィザード（手順1〜7）の文言。
 *
 * 副作用のない関数と定数にまとめ、単体テストで内部用語と文末を見る。
 * 1画面で聞くのは1〜2個、おすすめを最初から入れて「このままでよければ次へ」。管理の言葉
 * （登録、外す、削除、未設定）を使わず、各手順の終わりに「決まったこと」を1文で出す。
 * 設定画面の部品（マシンとチューナー、変換）が使用する文言も、このファイルの後ろに置いてある。
 *
 * @see docs/design/ui-wording.md
 * @see docs/design/setup-wizard.md
 * @module
 */

import type { SetupFailureReason, SetupTaskProgress, StepBlocker } from '@mirune/shared/domain';
import type { BandCounts, CapacityLevel } from './setup-plan';
import { formatMonthDay } from './format';

export const SETUP_TITLE = '初期設定';

/* ---------- 枠（下部のバー、決まったこと、おすすめ） ---------- */

export const NEXT_LABEL = '次へ';
export const BACK_LABEL = '戻る';
export const START_SETUP_LABEL = '初期設定を開始する';
export const SKIP_NOTIFY_LABEL = '設定せずに次へ';
export const START_BUTTON = '全録を開始する';
/** 下部のバーの案内文（進めない理由がないとき） */
export const NEXT_HINT = 'このままでよければ「次へ」を選択してください。';
export const DECIDED_LABEL = '設定内容';
export const RECOMMEND_LABEL = 'おすすめ';
export const DETAILS_LABEL = '細かく設定する';
export const RECHECK_BUTTON = 'もう一度確認';
export const CHANGE_LABEL = '変更';
export const SAVE_FAILED_TEXT = '操作を完了できませんでした。もう一度お試しください。';
export const SETUP_UNREACHABLE_TEXT =
  '録画サーバーに接続できませんでした。ネットワークと録画サーバーの状態を確認して、もう一度お試しください。';
export const SETUP_ALREADY_DONE_TEXT =
  '初期設定はすでに完了しています。「ホームに移動」を選択してください。';
export const GO_HOME_LABEL = 'ホームに移動';

/**
 * 初期設定の保存に失敗したときの文。
 * 409は、初期設定のAPIが「完了済み」に返す（別の端末で完了したなど）。
 *
 * @param result APIの応答のステータス。録画サーバーに届いていなければnull
 * @returns 文
 */
export function setupFailureText(result: { status: number } | null): string {
  if (result === null) return SETUP_UNREACHABLE_TEXT;
  if (result.status === 409) return SETUP_ALREADY_DONE_TEXT;
  return SAVE_FAILED_TEXT;
}

/**
 * 手順の番号の表示（「手順3 / 7」）。
 *
 * @param step 今の手順の番号
 * @param total 手順の数
 * @returns 表示の文字
 */
export function stepCounterText(step: number, total: number): string {
  return `手順${step} / ${total}`;
}

/**
 * 選択肢に添える「（おすすめ）」。
 *
 * @param recommended おすすめの選択肢か
 * @returns 「（おすすめ）」。おすすめでなければ空文字列
 */
export const recommendSuffix = (recommended: boolean): string =>
  recommended ? `（${RECOMMEND_LABEL}）` : '';

/* ---------- 手順1：ようこそ ---------- */

export const WELCOME_TITLE = 'Miruneへようこそ';
export const WELCOME_LEAD =
  '選択した局を24時間録画し続けて、視聴したい番組をあとから選択できるようにします。いくつかの質問に回答すると、全録が始まります。';
/** 手順1で示す3つの案内 */
export const WELCOME_POINTS = [
  { title: 'およそ15分', text: 'このうち数分は、受信できる局の検出です。' },
  { title: 'おすすめの設定を準備', text: 'そのままでよければ「次へ」を選択して進めます。' },
  { title: 'あとで変更可能', text: '決定した内容は、設定からいつでも変更できます。' },
] as const;
export const READINESS_TITLE = '準備の確認';
/** 準備の確認の行の名前 */
export const READINESS_LABELS = {
  tuner: 'チューナー',
  card: 'カードリーダー',
  disk: '録画用のディスク',
  gpu: '映像の変換に使用するGPU',
} as const;
export const READINESS_FOUND = '見つかりました';
/** 確認の結果が届くまでの間の行（行の場所を取っておく） */
export const READINESS_CHECKING = '確認しています';
export const READINESS_MISSING = '見つかりません';
export const READINESS_NOT_WRITABLE = '書き込めません';
/**
 * 準備の確認の、チューナーの行の値。
 *
 * @param count 使用するチューナーの本数
 * @returns 値の文字
 */
export const readinessTunerText = (count: number): string => `${count}本を使用します`;
/**
 * 準備の確認の、録画用のディスクの行の値。
 *
 * @param free 空き容量の表示
 * @returns 値の文字
 */
export const readinessDiskText = (free: string): string => `空き容量${free}`;
/** カードリーダーの行の右側の値と、困ったときの案内（内部の言葉は出さない）。B-CASカードがないと録画した番組を見られない */
/** カードリーダーの状態ごとの、準備の確認の行の値 */
export const CARD_READER_VALUES = {
  checking: '確認しています',
  ok: '利用できます（カードが入っています）',
  no_reader: '見つかりません',
  no_card: 'カードが入っていません',
  no_response: 'カードの読み取りに失敗しました',
  failed: '確認できませんでした',
  detected: 'インストーラーが見つけました',
  not_detected: '見つかりません',
} as const;
/** カードリーダーの状態ごとの、困ったときの案内 */
export const CARD_READER_HINTS = {
  no_reader:
    'カードリーダーがこのマシンにUSBで接続されているか確認してください。インストーラーで、B-CASのカードリーダーを使用すると回答したかも確認してください。接続したあとに「もう一度確認」を選択してください。手順書の「カードリーダー」の節も参考にしてください。',
  not_detected:
    'インストーラーはカードリーダーを検出できませんでした。USBで接続されているか確認して、「もう一度確認」を選択してください。',
  no_card: 'B-CASカードをカードリーダーに挿入してから、「もう一度確認」を選択してください。',
  no_response: 'カードの向きと汚れを確認して、挿入し直してから「もう一度確認」を選択してください。',
  failed: 'しばらくしてから、「もう一度確認」を選択してください。',
} as const;
/**
 * カードリーダーの困ったときの案内。
 *
 * @param card カードリーダーの状態
 * @returns 案内の文
 */
export const cardReaderHint = (card: keyof typeof CARD_READER_HINTS): string =>
  CARD_READER_HINTS[card];
export const CARD_READER_CONFIRM_TITLE = 'B-CASカードの確認';
/** B-CASカードを確認できないまま進むときの確認の本文 */
export const CARD_READER_CONFIRM_LINES = [
  'B-CASカードを確認できないまま進みます。カードがないと、録画した番組を視聴できません。',
  'このまま進みますか？',
] as const;
export const CARD_READER_CONFIRM_BUTTON = 'このまま進む';
export const CARD_READER_CANCEL_BUTTON = '戻って確認する';
export const WELCOME_NOTE =
  'アンテナ線がチューナーに接続されていることを確認してください。途中で中断しても、次に開いたときに続きから進められます。';

/* ---------- 手順2：チューナー ---------- */

export const TUNERS_LEAD = '全録に使用するチューナーを確認します。';
export const TUNER_PLACE_TITLE = 'チューナーの場所';
/** チューナーの場所の選択肢 */
export const TUNER_PLACES = {
  local: { title: 'このマシン', text: '録画サーバーに接続したチューナーを使用します。' },
  remote: {
    title: 'ネットワーク越しのマシン',
    text: 'Mirakurunが動作している別のマシンのチューナーを使用します。',
  },
} as const;
export const TUNER_MODEL_TITLE = 'このマシンのチューナー';
export const TUNER_MODEL_NOTE = '受信できるかどうかは、次の手順で実際に局を検出して確認します。';
/** このマシンのチューナーの確認（開いたら自動で始める。`docs/design/isdb-scanner-ui.md §2.1`） */
export const TUNER_CHECKING_BUTTON = '確認中…';
export const TUNER_CHECKING_VALUE = '確認中';
export const TUNER_USE_REMOTE_BUTTON = 'ネットワーク越しのマシンを使用する';
export const TUNER_MANUAL_SUMMARY = 'チューナーを手動で入力する';
export const LOCAL_NONE_TEXT = 'このマシンにチューナーが見つかりません。';
export const LOCAL_UNVERIFIABLE_TEXT =
  'このマシンのチューナーを確認できませんでした。しばらくしてから、もう一度お試しください。';
/** 見つからないときの確認の一覧（補足は行の2行目） */
/** チューナーが見つからないときの確認の一覧 */
export const LOCAL_NONE_CHECKS = [
  { title: 'チューナーがこのマシンに接続されているか' },
  {
    title: 'チューナーのドライバーがインストールされているか',
    sub: 'インストーラーがインストールします。インストールのあとは、マシンの再起動が必要です。',
  },
  {
    title: 'インストールのあとに接続したチューナーではないか',
    sub: 'あとから接続したチューナーは、インストーラーをもう一度実行すると使用できます。手順書の「チューナー」の節をご覧ください。',
  },
] as const;
export const LOCAL_BUSY_NOTE =
  '使用中のチューナーがあります。ほかの録画ソフトが使用しているチューナーは、全録と競合します。';
export const LOCAL_BUSY_ALL_NOTE = `${LOCAL_BUSY_NOTE}このままでは、次の手順で局を検出できません。`;

/**
 * 見つかったチューナーの行の題（「PT3（地デジ2本、BS・CS 2本）」「PT3、PX-W3U4（…）」）。
 *
 * @param models 機種の短い名前
 * @param total 放送の種類ごとの本数
 * @returns 題
 */
export const localFoundTitle = (models: readonly string[], total: BandCounts): string =>
  `${models.join('、')}（${bandCountText(total)}）`;

/**
 * 見つかったチューナーの行の補足。機種が2つ以上のときは機種ごとの本数、使用中があるときはその本数。
 *
 * @param input 補足の材料
 * @param input.perModel 機種ごとの本数
 * @param input.busy 使用中の本数（放送の種類ごと）
 * @param input.busyCount 使用中の本数の合計
 * @param input.count チューナーの本数の合計
 * @returns 補足の文。なければundefined
 */
export function localFoundSub(input: {
  perModel: readonly { model: string; counts: BandCounts }[];
  busy: BandCounts;
  busyCount: number;
  count: number;
}): string | undefined {
  const parts: string[] = [];
  if (input.perModel.length >= 2) {
    parts.push(input.perModel.map((m) => `${m.model}：${bandCountText(m.counts)}`).join('／'));
  }
  if (input.busyCount > 0) {
    parts.push(
      input.busyCount === input.count
        ? 'すべて、現在使用中です。'
        : `このうち${bandCountText(input.busy)}は、現在使用中です。`,
    );
  }
  return parts.length === 0 ? undefined : parts.join('。');
}

export const TUNER_ALL_TIMESHIFT = 'すべて全録に使用します';
export const TUNER_DETAILS_SUMMARY = '用途を変更する・細かく設定する';
export const TUNER_DETAILS_NOTE =
  'チューナーの名前と受信の設定は、あとで設定の「マシンとチューナー」から変更できます。用途も、あとで同じ画面から変更できます。';
export const TUNER_MANUAL_NOTE =
  '見つからないチューナーは、1本ずつ入力します。受信の設定には、チャンネルを指定する位置に {{{channel}}} を入力してください。';
export const TUNER_MANUAL_INVALID_TEXT =
  'チューナーの名前と受信の設定を確認してください。名前は半角の英数字で、ほかのチューナーと重複しないものにします。受信の設定には {{{channel}}} を含めます。';
export const TUNER_ADD_ROW_BUTTON = 'チューナーを追加';
/** 受信の設定の欄の例（検出したチューナーの形） */
export const TUNER_COMMAND_EXAMPLE =
  'mirune-tune /dev/dvb/adapter0/frontend0 {{{channel_type}}} {{{channel}}}';
/**
 * 手動で入力したチューナーの行を取り除くボタンのラベル。
 *
 * @param name チューナーの名前
 * @returns ラベル
 */
export const tunerRemoveRowLabel = (name: string): string => `${name}を一覧から取り除く`;
export const MANAGE_B_LABEL = '予約録画・視聴の仕組みもMiruneが準備する';
export const MANAGE_B_NOTE =
  '予約・視聴用のチューナーで、全録していない局の番組情報も収集します。すでに使用している予約録画のソフトをそのまま使用するときは、チェックを付けずに進めてください。';
export const SHARED_MIRAKURUN_LABEL =
  '接続先のチューナーを、ほかのソフトの予約録画と共用する（お試し向け）';
export const SHARED_MIRAKURUN_NOTE =
  '全録と予約録画が同じチューナーを使用して競合するため、どちらかが途切れることがあります。導入前のお試しにのみ使用してください。';
export const TUNER_MORE_MACHINES_NOTE =
  'チューナーのあるマシンをもう1台使用するときは、全録を開始したあとに、設定の「マシンとチューナー」から追加できます。';

/** チューナーが受信できる放送の種類ごとの表示名 */
export const BAND_NAMES = { gr: '地デジ', bs_cs: 'BS・CS', any: '地デジ・BS・CS共用' } as const;

/**
 * 放送の種類ごとの本数の表示（「地デジ2本、BS・CS 2本」「地デジ・BS・CS共用8本」）。
 *
 * @param counts 放送の種類ごとの本数
 * @returns 表示の文字。0本なら「0本」
 */
export function bandCountText(counts: BandCounts): string {
  const parts = [
    ...(counts.gr > 0 ? [`地デジ${counts.gr}本`] : []),
    ...(counts.bsCs > 0 ? [`BS・CS ${counts.bsCs}本`] : []),
    ...(counts.any > 0 ? [`地デジ・BS・CS共用${counts.any}本`] : []),
  ];
  return parts.length === 0 ? '0本' : parts.join('、');
}

/**
 * 全録に使用する本数の選択欄のラベル。
 *
 * @param band 放送の種類
 * @returns ラベル
 */
export const timeshiftCountLabel = (band: keyof typeof BAND_NAMES): string =>
  `全録に使用する本数（${BAND_NAMES[band]}）`;
/**
 * 予約録画と視聴に使用する本数の選択欄のラベル。
 *
 * @param band 放送の種類
 * @returns ラベル
 */
export const reserveCountLabel = (band: keyof typeof BAND_NAMES): string =>
  `予約録画と視聴に使用する本数（${BAND_NAMES[band]}）`;
/**
 * 本数の選択肢の表示名。
 *
 * @param count 本数
 * @param all 全部を使用する選択肢か
 * @returns 表示名
 */
export const tunerCountOption = (count: number, all: boolean): string =>
  `${count}本${all ? '（すべて）' : ''}`;

/**
 * リモコンの番号の表示（地デジの3桁の番号「011」の上2桁 → 「1」）。
 *
 * @param number 3桁のリモコン番号
 * @returns 表示の文字。3桁でなければそのまま、なければ空文字列
 */
export function remoteKeyLabel(number: string | null): string {
  if (number === null) return '';
  return /^\d{3}$/.test(number) ? String(Number(number.slice(0, 2))) : number;
}

/**
 * チューナーの使い方の文。
 *
 * @param allTimeshift すべて全録に使用するか
 * @param timeshift 全録に使用する本数（放送の種類ごと）
 * @param auto 用途をMiruneが自動で決定するか
 * @returns 文
 */
export const tunerUseText = (allTimeshift: boolean, timeshift: BandCounts, auto = false): string =>
  auto
    ? TUNER_AUTO_USE
    : allTimeshift
      ? TUNER_ALL_TIMESHIFT
      : `${bandCountText(timeshift)}を全録に使用します`;

/** チューナーの用途をMiruneが自動で決定する（`docs/design/settings-rethink.md §6`） */
export const TUNER_AUTO_USE = '用途はMiruneが決定します';
export const TUNER_ROLE_MODE_LABEL = '用途の決定方法';
/** 用途の決定方法の選択肢 */
export const TUNER_ROLE_MODE_OPTIONS = {
  auto: '自動で決定する（おすすめ）',
  manual: '自分で決定する',
} as const;
export const TUNER_AUTO_NOTE =
  '全録する局に合わせて、Miruneがチューナーの用途を決定します。予約録画と視聴の準備をするときは、全録する放送の種類ごとに、チューナーを1本、予約録画と視聴用に確保します。受信できるチューナーが1本しかない種類は、全録を優先します。';
/** 「自分で決定する」で、予約録画と視聴に使用するチューナーが0本のとき（次へ進める） */
export const NO_RESERVE_MANUAL_TEXT =
  '予約録画と視聴に使用するチューナーが0本です。このまま進めると、予約録画と視聴はできません。';

export const REMOTE_TITLE = '接続先';
export const REMOTE_URL_LABEL = 'チューナーのあるマシンのアドレス';
export const REMOTE_URL_PLACEHOLDER = '例：http://192.0.2.10:40772';
export const REMOTE_CHECK_BUTTON = 'チューナーを確認';
export const REMOTE_CHECKING_LABEL = '確認中…';
export const REMOTE_HELP_NOTE =
  '接続できないときは、アドレスが正しいかと、接続先のマシンの電源が入っているかを確認してください。';
export const REMOTE_FAILED_TEXT = 'チューナーを確認できませんでした。';
/** 接続先のチューナーを確認できなかったときの確認の一覧 */
export const REMOTE_FAILED_CHECKS = [
  'アドレスが正しいか',
  '接続先のマシンの電源が入っているか',
  '接続先のマシンでチューナーのソフトが動作しているか',
] as const;
export const REMOTE_EMPTY_TEXT =
  '接続先のマシンに、使用できるチューナーが見つかりませんでした。接続先のマシンのチューナーの設定を確認してください。';
/**
 * 接続先のチューナーが見つかったときの文。
 *
 * @param count 見つかった本数
 * @param bands 放送の種類ごとの本数の表示
 * @returns 文
 */
export const remoteFoundText = (count: number, bands: string): string =>
  `チューナーが${count}本見つかりました（${bands}）`;

/**
 * 手順2の「決まったこと」の文。
 *
 * @param input 決まった内容
 * @param input.place チューナーの場所
 * @param input.model 機種の短い名前（このマシンのみ）
 * @param input.total 放送の種類ごとの本数
 * @param input.timeshift 全録に使用する本数（放送の種類ごと）
 * @param input.allTimeshift すべて全録に使用するか
 * @param input.auto 用途をMiruneが自動で決定するか
 * @returns 文
 */
export function tunersDecidedText(input: {
  /** チューナーの場所。`local`はこのマシン、`remote`はネットワーク越しのマシン */
  place: 'local' | 'remote';
  /** 機種の短い名前（このマシンのみ） */
  model: string | null;
  /** 放送の種類ごとの本数 */
  total: BandCounts;
  /** 全録に使用する本数（放送の種類ごと） */
  timeshift: BandCounts;
  /** すべて全録に使用する */
  allTimeshift: boolean;
  /** 用途をMiruneが自動で決定する */
  auto?: boolean;
}): string {
  const who =
    input.place === 'remote'
      ? 'ネットワーク越しのマシン'
      : input.model === null
        ? 'このマシン'
        : `このマシンの${input.model}`;
  const tuners = `${who}のチューナー（${bandCountText(input.total)}）`;
  if (input.auto === true) return `${tuners}の用途は、Miruneが決定します。`;
  return input.allTimeshift
    ? `${tuners}を、全録に使用します。`
    : `${tuners}のうち、${bandCountText(input.timeshift)}を全録に使用します。`;
}

/** ほかの録画に譲る（ネットワーク越しのマシン。初期設定と設定画面で共通。`docs/design/tuner-pc.md §5`） */
export const YIELD_LABEL = 'ほかの録画ソフトに譲る';
export const YIELD_NOTE =
  'このマシンのチューナーをほかの録画ソフトと共用しているときに選択します。同時に使用しようとしたときは、ほかの録画ソフトが優先して使用し、その間は全録が途切れます。';
export const YIELD_INEFFECTIVE_NOTE =
  'このマシンで動作しているソフトでは、譲る設定は有効になりません。';
/**
 * チューナーが1本のマシンでの、譲る設定の注意。
 * 譲る設定（優先度-1）では、相手のソフト自身の番組情報の収集などにチューナーを取られて、取り戻せないことがある
 */
export const YIELD_SINGLE_TUNER_NOTE =
  'このマシンのチューナーは1本です。譲る設定にすると、ほかの録画ソフトがそのチューナーを使用している間（番組情報の収集などを含みます）は受信できず、全録が止まることがあります。';
export const YIELD_SAVED_TEXT = 'ほかの録画に譲る設定を保存しました。';
export const YIELD_SAVE_FAILED_TEXT =
  'ほかの録画に譲る設定を保存できませんでした。もう一度お試しください。';

/**
 * 復号する場所（ネットワーク越しのマシン。初期設定と設定画面で共通。`docs/design/ui-wording.md`の「復号する場所」）。
 * 自動の判定は、マシンの検出で無料の放送を数秒受けて決定する。
 */
export const DECODE_SETTING_LABEL = '復号する場所';
/** 復号する場所の選択肢 */
export const DECODE_SETTING_OPTIONS = {
  auto: '自動で判定する（おすすめ）',
  upstream: 'チューナーのあるマシンで復号する',
  server: '録画サーバーで復号する',
} as const;
/** 復号する場所の選択肢のID */
export type DecodeSettingId = keyof typeof DECODE_SETTING_OPTIONS;
/** 復号する場所の選択肢のIDの一覧 */
export const DECODE_SETTING_IDS = Object.keys(DECODE_SETTING_OPTIONS) as DecodeSettingId[];

/**
 * 判定の結果がないまま「自動で判定する」へ変えようとしたときの文（保存を断る理由）。
 * 判定の結果がない自動は録画サーバーで復号するため、チューナーのあるマシンで復号しているマシンでは全録が止まる。
 *
 * @param name マシンの名前。マシンのカードの中に出すときは省略する
 * @returns 文
 */
export function autoDecodeNeedsDetectionText(name?: string): string {
  return `${name === undefined ? '' : `${name}：`}復号する場所を判定した結果がないため、「${DECODE_SETTING_OPTIONS.auto}」は選択できません。先に「チューナーを検出」で判定してください（判定の結果がないと、録画サーバーで復号します）。`;
}

/**
 * 自動の判定の結果の文。判定の結果の文は検出の文（detect-messages.tsの「マシン側で復号できます」「マシン側では復号しません」）と同じ。
 * まだ判定していない、または判定できなかったときは、録画サーバーで復号することを伝える。
 *
 * @param detected 判定の結果。`upstream`はチューナーのあるマシンで復号、`server`は録画サーバーで復号。判定できなければnull
 * @param checkedAt 判定した日時。判定していなければnull
 * @returns 文
 */
export function decodeJudgmentText(
  detected: 'upstream' | 'server' | null,
  checkedAt: Date | null,
): string {
  if (detected === null) return '判定できなかったため、録画サーバーで復号します。';
  const result =
    detected === 'upstream'
      ? 'チューナーのあるマシンで復号できます'
      : 'チューナーのあるマシンでは復号しません';
  return checkedAt === null
    ? `判定の結果：${result}`
    : `判定の結果：${result}（${formatMonthDay(checkedAt)}に確認）`;
}

/**
 * 譲る設定が効かないマシンか。相手がMirakurun互換のソフトの一部（mirakc）のときは、優先度の負の値が0として扱われ、
 * ほかの録画ソフトより低くならない。種別（登録時）と、検出で分かったソフトのどちらかで判定する。
 *
 * @param kind マシンの種別（登録時）
 * @param detectedSoftware 検出で分かったソフト。分からなければ省略かnull
 * @returns 譲る設定が効かないマシンならtrue
 */
export function yieldIneffective(kind: string, detectedSoftware?: string | null): boolean {
  return kind === 'mirakc' || detectedSoftware === 'mirakc';
}

/* ---------- 手順3：チャンネルの検出 ---------- */

/** このマシン／ネットワーク越しのマシンで、冒頭の文と見込みが変わる（`docs/design/isdb-scanner-ui.md §1.3`） */
export const CHANNELS_LEAD_LOCAL =
  'アンテナ線をチューナーに接続してから、受信できる局を検出します。';
export const CHANNELS_LEAD_REMOTE = '接続先のマシンが受信できる局を読み込みます。';
export const REGION_TITLE = '受信できる局の検出';
export const SCAN_BSCS_LABEL = 'BS・CSの局も使用する';
export const SCAN_BSCS_NOTE = 'BS・CSの局は、あとからでも検出し直さずに追加できます。';
export const SCAN_LNB_LABEL = 'チューナーからアンテナに給電する';
export const SCAN_LNB_NOTE =
  'テレビやブースターからアンテナに給電していない場合のみ、選択してください。集合住宅の共用アンテナでは、選択しないでください。不明なときは、選択せずに検出してください。';
export const SCAN_LNB_CHANGED_TEXT = '給電の設定を変更しました。もう一度検出してください。';
export const SCAN_BSCS_NONE_TEXT =
  'BS・CSの局が見つかりませんでした。テレビやブースターからアンテナに給電していない場合は、チューナーから給電して検出し直してください。';
export const SCAN_BSCS_NONE_LNB_TEXT =
  'BS・CSの局が見つかりませんでした。アンテナ線の接続と、分配器の「通電」の端子に接続されているかを確認してください。';
export const SCAN_LNB_RETRY_BUTTON = '給電して検出し直す';
export const SCAN_BUTTON = '受信できる局を検出';
export const SCAN_AGAIN_BUTTON = 'もう一度検出する';
/** このマシンの検出は固定でおよそ6分。ネットワーク越しは読み取るのみ */
export const SCAN_ESTIMATE_LOCAL = 'およそ6分かかります。';
export const SCAN_ESTIMATE_REMOTE = 'すぐに完了します。';
export const SCAN_USE_RESULT_BUTTON = 'この結果を使用する';
export const SCAN_REDO_BUTTON = '検出し直す';
export const SCAN_REDO_NOTE = '検出し直すと、およそ6分かかります。';

export const SCAN_RUNNING_NOTE =
  '検出中は、この画面を閉じても構いません。次に開いたときに結果が表示されます。';
export const SCAN_NOT_ALLOWED_TEXT =
  '全録がすでに動作しているため、チャンネルの検出は行えません。局の追加は、設定の「マシンとチューナー」から行ってください。';

/**
 * 秒数の表示（「2分10秒」「45秒」）。
 *
 * @param seconds 秒数。負の値は0にする
 * @returns 表示の文字
 */
export function formatSeconds(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(s / 60);
  const rest = s % 60;
  if (minutes === 0) return `${rest}秒`;
  return rest === 0 ? `${minutes}分` : `${minutes}分${rest}秒`;
}

/**
 * 検出の進捗の文。見つかった局が進捗に入ってくる（`progress.found`）ときは、その数を出す。
 * 入ってこないときは、経過と見込みを出し、結果は終わってから表示すると伝える。
 *
 * @param progress 検出の進捗
 * @returns 文
 */
export function scanProgressText(progress: SetupTaskProgress): string {
  const phase = progress.phase ?? 'waiting';
  if (phase === 'waiting') return '検出の開始待ちです。';
  if (phase === 'importing') return '受信できた局の整理中です。';
  if (progress.found !== undefined) {
    const mains = progress.found.filter((c) => c.isSub !== true).length;
    return `検出中です。見つかった局から順に表示します（${mains}局）。`;
  }
  const elapsed =
    progress.elapsedSeconds === undefined ? '' : `経過${formatSeconds(progress.elapsedSeconds)}`;
  const estimated =
    progress.estimatedSeconds === undefined
      ? ''
      : `およそ${formatSeconds(progress.estimatedSeconds)}`;
  // 見込みを過ぎたあとは、残りを約束しない
  if (
    progress.elapsedSeconds !== undefined &&
    progress.estimatedSeconds !== undefined &&
    progress.elapsedSeconds > progress.estimatedSeconds
  ) {
    return `検出中です（${elapsed}）。完了までもう少しかかります。`;
  }
  const inside = [elapsed, estimated].filter((s) => s !== '').join('、');
  return `検出中です${inside === '' ? '' : `（${inside}）`}。見つかった局は、検出が完了すると表示されます。`;
}

/**
 * 検出の進捗バーの幅（%）。調べ終わったチャンネル数が入ってくればそれ、なければ経過と見込みから求める。
 *
 * @param progress 検出の進捗
 * @returns 幅（%）
 */
export function scanPercent(progress: SetupTaskProgress): number {
  if (
    progress.scannedCount !== undefined &&
    progress.channelCount !== undefined &&
    progress.channelCount > 0
  ) {
    return Math.min(100, Math.round((progress.scannedCount / progress.channelCount) * 100));
  }
  if (progress.elapsedSeconds !== undefined && (progress.estimatedSeconds ?? 0) > 0) {
    return Math.min(
      95,
      Math.max(5, Math.round((progress.elapsedSeconds / (progress.estimatedSeconds ?? 1)) * 100)),
    );
  }
  return 5;
}

/**
 * 検出が完了したときの文。
 *
 * @param count 見つかった局の数
 * @returns 文
 */
export const scanDoneText = (count: number): string => `${count}局が見つかりました。`;
export const FOUND_TITLE = '受信できた局';
export const SCAN_MISSING_SUMMARY = '見つからない局があるとき';
/** 見つからない局があるときの案内の一覧 */
export const SCAN_MISSING_NOTES = [
  '深夜や早朝は、放送を休止している局が見つからないことがあります。放送している時間に、もう一度検出してください。',
  'ふだん視聴している局が一覧にないときは、アンテナ線の接続を確認してください。',
  'BS・CSの局が見つからないときは、「チューナーからアンテナに給電する」を選択して、もう一度検出してください。',
] as const;
export const SCAN_NONE_TEXT = '受信できる局が見つかりませんでした。';
/** 受信できる局が見つからなかったときの確認の一覧 */
export const SCAN_NONE_CHECKS = [
  'アンテナ線がチューナーに接続されているか',
  'B-CASカードがカードリーダーに入っているか',
  'チューナーがほかのソフトで使用中ではないか',
] as const;
export const SCAN_NONE_NOTE = '深夜や早朝は、放送を休止している局は見つかりません。';
export const BACK_TO_TUNERS_LABEL = 'チューナーに戻る';

/**
 * 検出の失敗の文。内部の文は出さず、種類で決定する（`docs/design/isdb-scanner-ui.md §2.2`）。
 *
 * @param kind 失敗の種類。不明ならnull
 * @returns 文
 */
export function scanFailureText(kind: SetupFailureReason | null): string {
  switch (kind) {
    case 'timeshift':
      return SCAN_NOT_ALLOWED_TEXT;
    case 'recording':
      return '全録の録画が動作しているため、チャンネルの検出は行えません。';
    case 'reservation':
      return '予約録画の実行中か開始の直前のため、チャンネルの検出は行えません。予約録画が完了してから、もう一度お試しください。';
    case 'tuners_busy':
      return 'チューナーがすべて使用中のため、検出できません。ほかの録画ソフトを停止するか、しばらくしてから、もう一度お試しください。';
    case 'timeout':
      return 'チャンネルの検出に時間がかかりすぎたため、中止しました。チューナーとアンテナ線の接続を確認してから、もう一度お試しください。';
    case 'remote_read':
      return '接続先のマシンから局の一覧を取得できませんでした。接続先のマシンが動作しているか確認してから、もう一度お試しください。';
    case 'no_tuner':
      return 'チューナーが見つかりませんでした。接続を確認してから、もう一度お試しください。';
    default:
      return 'チャンネルの検出を完了できませんでした。しばらくしてから、もう一度お試しください。';
  }
}

/**
 * インストールのときの検出の結果の案内（「12月5日、地デジ9局、BS・CS 34局」）。
 *
 * @param input 検出の結果
 * @param input.at 検出した日時
 * @param input.counts 放送の種類ごとの局の数
 * @returns 案内の文
 */
export function installerResultText(input: {
  at: Date;
  counts: { GR: number; BS: number; CS: number };
}): string {
  const parts = [
    formatMonthDay(input.at),
    ...(input.counts.GR > 0 ? [`地デジ${input.counts.GR}局`] : []),
    ...(input.counts.BS + input.counts.CS > 0
      ? [`BS・CS ${input.counts.BS + input.counts.CS}局`]
      : []),
  ];
  return `インストールのときに検出した結果があります（${parts.join('、')}）。`;
}
/**
 * BS・CSの局を追加したときの文。
 *
 * @param count 追加した局の数
 * @returns 文
 */
export const scanBsCsAddedText = (count: number): string => `BS・CSの${count}局を追加しました。`;

/**
 * 手順3の「決まったこと」の文。
 *
 * @param count 使用する局の数
 * @returns 文
 */
export function channelsDecidedText(count: number): string {
  return `受信できる${count}局を使用します。全録する局は、次の手順で選択します。`;
}

/* ---------- 手順4：全録する局と残す時間帯 ---------- */

export const RECORDING_STEP_LEAD =
  '全録する局と、番組の残し方を決定します。おすすめを選択してあります。';
export const CHANNEL_PICK_TITLE = '全録する局';
export const CHANNEL_SWAP_NOTE = '局を入れ替えるときは、チェックを変更してください。';

/**
 * 同時に録画できる局数の文（「同時に録画できるのは、地デジ2局、BS・CS 2局までです。」）。
 *
 * @param timeshift 全録に使用する本数（放送の種類ごと）
 * @returns 文
 */
export function tunerLimitText(timeshift: BandCounts): string {
  const parts = [
    ...(timeshift.gr > 0 ? [`地デジ${timeshift.gr}局`] : []),
    ...(timeshift.bsCs > 0 ? [`BS・CS ${timeshift.bsCs}局`] : []),
  ];
  if (timeshift.any > 0) {
    parts.push(parts.length === 0 ? `${timeshift.any}局` : `そのほかに${timeshift.any}局`);
  }
  if (parts.length === 0) return '全録に使用するチューナーがありません。';
  return parts.length === 1
    ? `同時に録画できるのは${parts[0]}までです。`
    : `同時に録画できるのは、${parts.join('、')}までです。`;
}

/**
 * 全録する局の数の文。
 *
 * @param count 局の数
 * @returns 文
 */
export const channelCountText = (count: number): string => `${count}局を全録します。`;
export const CHANNEL_NONE_TEXT = '全録する局を1局以上選択してください。';
/**
 * チューナーの本数より多く選択しているときの文。
 *
 * @param limit 同時に録画できる局数の文
 * @returns 文
 */
export const channelOverText = (limit: string): string =>
  `チューナーの本数より多く選択しています。${limit}`;

export const KEEP_TITLE = '番組の残し方';
export const KEEP_NOTE =
  '録画は24時間続きます。DR（放送画質）は短い期間のみ残し、そのあとは容量を抑えて変換した番組を長く残します。';
export const RING_DAYS_LABEL = 'DR（放送画質）で視聴できる日数';
export const QUALITY_LABEL = '変換後の画質';
export const RETENTION_LABEL = '変換済みの保持期間';
export const KEEP_HOURS_GROUP_LABEL = '残す時間帯';
/** 「残す時間帯」の選択肢 */
export const KEEP_HOURS_CHOICES = {
  all: { title: '1日中残す', text: 'すべての時間帯の番組を変換して残します。' },
  pick: { title: '残す時間帯を選択する', text: '深夜の放送休止など、残さない時間帯を指定します。' },
} as const;
/** DR（放送画質）のまま残すときの、手順4の文（docs/design/dr-store.md §8） */
export const KEEP_TEXTS_DR = {
  note: '録画は24時間続きます。放送が終了した番組は、DR（放送画質）のまま、設定した期間が過ぎるまで残します。',
  retentionLabel: '番組の保持期間',
  allText: 'すべての時間帯の番組をDR（放送画質）のまま残します。',
  legendRing: 'さかのぼって視聴するためのDR（放送画質）',
  legendKept: '残す番組',
  tightVerdict: '残す番組が収まりません',
  tightText:
    '残す番組は、空き容量が足りなくなると、設定した期間より前でも古い番組から自動で削除されます。削除されないようにするには、番組の保持期間を短くするか、全録する局を減らしてください。',
  archivePlace: '残す番組の保存先',
} as const;

/**
 * 「番組の残し方」の選択カードに添える、必要な容量の文。
 *
 * @param need 必要な容量の文（「約10.0 TB」）
 * @returns 文
 */
export const storeModeNeedNote = (need: string): string => `必要な容量 ${need}`;

/**
 * 手順4の「決まったこと」の文（DR（放送画質）のまま残すとき）。
 *
 * @param input 決まった内容
 * @param input.count 全録する局の数
 * @param input.ringDays DR（放送画質）で視聴できる日数の表示
 * @param input.retention 番組の保持期間の表示
 * @returns 文
 */
export function recordingDecidedDrText(input: {
  count: number;
  ringDays: string;
  retention: string;
}): string {
  return `${input.count}局を全録し、DR（放送画質）を${input.ringDays}さかのぼって視聴できます。番組は、DR（放送画質）のまま${input.retention}残します。`;
}

export const KEEP_PER_CHANNEL_NOTE =
  '局ごとに異なる残し方にするときは、あとで設定の「全録の設定」から変更できます。';

export const CAPACITY_TITLE = '必要な容量';
export const CAPACITY_NEED_LABEL = '必要な容量';
export const CAPACITY_FREE_LABEL = '空き';
/** 容量の見積もりの判定ごとの表示名 */
export const CAPACITY_VERDICTS: Record<CapacityLevel, string> = {
  ok: '収まります',
  converted_tight: '変換済みの番組が収まりません',
  ring_short: '収まりません',
  unknown: '確認中',
};
/** 容量の見積もりの凡例 */
export const CAPACITY_LEGEND = {
  ring: 'DR（放送画質）',
  converted: '変換済みの番組',
  free: '録画用のディスクの空き容量',
} as const;
export const CAPACITY_TIGHT_TEXT =
  '変換済みの番組は、空き容量が足りなくなると、設定した期間より前でも古い番組から自動で削除されます。削除されないようにするには、変換済みの保持期間を短くするか、全録する局を減らしてください。';
export const CAPACITY_SHORT_TEXT =
  'DR（放送画質）の容量が足りません。DR（放送画質）で視聴できる日数を短くするか、全録する局を減らしてください。';
export const RING_ONE_DAY_BUTTON = 'DR（放送画質）で視聴できる日数を1日にする';
export const REPICK_CHANNELS_BUTTON = '全録する局を選択し直す';

export const STORAGE_CHECKING_TEXT = '録画用のディスクの確認中です。';
export const STORAGE_FAILED_TEXT =
  '録画用のディスクを確認できませんでした。ディスクが接続されていて、電源が入っているかを確認してから、「もう一度確認」を選択してください。';
export const STORAGE_NOT_WRITABLE_GUIDE =
  '修正方法は、インストールの手順書の8「置き場所に書き込めない」にあります。修正したあとで、「もう一度確認」を選択してください。';
export const STORAGE_DETAILS_SUMMARY = '別のディスクを使用する・置き場所を確認';
/** 保存先の種類ごとの表示名 */
export const STORAGE_PLACE_LABELS = {
  ring: 'DR（放送画質）の録画先',
  archive: '変換済みの番組の保存先',
} as const;
export const STORAGE_PLACE_UNKNOWN = 'インストールのときに選択したディスク';
export const STORAGE_CHANGE_NOTE =
  '別のディスクに変更するときは、インストーラーを--reconfigureの指定で実行し直してください。ディスクの追加は、全録を開始したあとに、設定の「マシンとチューナー」から行えます。';

/**
 * 書き込めないときの文（録画用のディスク。初期設定の自動の確認）。
 *
 * @param reason 書き込めない理由。`permission`は権限がない、`read_only`は読み取り専用。分からなければ省略
 * @returns 文
 */
export function diskNotWritableText(reason?: 'permission' | 'read_only'): string {
  if (reason === 'permission') {
    return '録画用のディスクに書き込めません。Miruneを動作させるユーザーに、書き込む権限がありません。';
  }
  if (reason === 'read_only') {
    return '録画用のディスクに書き込めません。ディスクが読み取り専用で接続されています。';
  }
  return '録画用のディスクに書き込めません。ディスクの権限を確認してください。';
}

/**
 * 手順4の「決まったこと」の文。
 *
 * @param input 決まった内容
 * @param input.count 全録する局の数
 * @param input.ringDays DR（放送画質）で視聴できる日数の表示
 * @param input.quality 変換後の画質の表示
 * @param input.retention 変換済みの保持期間の表示
 * @returns 文
 */
export function recordingDecidedText(input: {
  count: number;
  ringDays: string;
  quality: string;
  retention: string;
}): string {
  return `${input.count}局を全録し、DR（放送画質）を${input.ringDays}、${input.quality}の画質に変換した番組を${input.retention}残します。`;
}

/**
 * DR（放送画質）で視聴できる日数の選択肢の表示名（「1日」「1.5日」）。
 *
 * @param days 日数
 * @returns 表示名
 */
export const ringDaysOptionText = (days: number): string => `${days}日`;

/* ---------- 手順5：変換 ---------- */

export const ENCODING_LEAD =
  '番組は、放送が終了するごとに、自動で容量を抑えて変換します。このままでよければ「次へ」を選択してください。';
export const ENCODING_LEAD_NO_GPU = '番組は、放送が終了するごとに、自動で容量を抑えて変換します。';
export const GPU_TITLE = '変換に使用するGPU';
/** GPUが見つからないときの行の名前（見つかったときはNVIDIA・Intel・AMDのどれかを出す） */
export const GPU_NAME = 'GPU';
export const GPU_READY = '使用できます';
export const GPU_MISSING = '見つかりません';
export const ENCODE_MACHINE_NAME = '変換するマシン';
export const ENCODE_MACHINE_DOWN = '動作していません';
export const GPU_MISSING_TEXT =
  '変換に使用できるGPUが見つかりませんでした。このまま進めると、全録は開始されますが、番組は変換されず、DR（放送画質）で視聴できる日数を過ぎると削除されます。';
/** GPUがないときの道筋（「自動」はソフトウェアにしない。ソフトウェアは設定で選択したときのみ。`docs/design/encoders.md §5`） */
export const GPU_MISSING_NOTE =
  'GPUを取り付けたあとは、インストーラーをもう一度実行すると使用できるようになります。GPUを使用せずに変換するときは、初期設定のあとで、設定の「変換」のエンコーダーに「ソフトウェア（GPUを使用しない）」を選択してください。時間がかかるため、全録する局が多いと1日分の変換を完了できない場合があります。';
export const ENCODE_MACHINE_DOWN_TEXT =
  '変換するマシンが動作していません。このまま進めると、全録は開始されますが、番組は変換されません。録画サーバーが起動してから、「もう一度確認」を選択してください。';
export const ENCODE_BACKEND_LABEL = '番組の変換に使用するエンコーダー';
export const ENCODE_CONCURRENCY_LABEL = '同時に変換する数';
export const ENCODE_WINDOW_LABEL = '変換を行う時間帯';
/** 変換を行う時間帯の選択肢 */
export const ENCODE_WINDOW_OPTIONS = { all: '1日中', pick: '時間帯を指定する' } as const;
export const ENCODE_WINDOW_START_LABEL = '開始';
export const ENCODE_WINDOW_END_LABEL = '終了';
export const ENCODING_DETAILS_NOTE =
  'ジャンルごとの変換の設定と番組ごとのルールは、何も設定しなくても標準の設定で動作します。あとで設定の「変換」から変更できます。';
export const ENCODING_DECIDED = 'このマシンのGPUで、番組の放送が終了するごとに変換します。';
/** DR（放送画質）のまま残すときの、手順5の文（docs/design/dr-store.md §8。手順は飛ばさない：視聴に使用するGPUの確認を兼ねる） */
export const ENCODING_LEAD_DR =
  'DR（放送画質）のまま残すため、番組の変換は行いません。視聴するときに、このGPUで変換して配信します。このままでよければ「次へ」を選択してください。';
export const ENCODING_LEAD_DR_NO_GPU = 'DR（放送画質）のまま残すため、番組の変換は行いません。';
export const ENCODING_DECIDED_DR = 'このマシンのGPUで、視聴するときに変換して配信します。';
export const ENCODING_DECIDED_NONE =
  '変換はまだ行いません。全録を開始したあとで、設定の「変換」から設定できます。';

/**
 * 手順5の、1日分の番組を変換できる見込みの文。
 *
 * @param input 見込み
 * @param input.ok 1日分を1日以内に変換できるか
 * @param input.contentHoursPerDay 1日に変換する番組の長さ（時間）
 * @param input.capacityHoursPerDay 1日に変換できる長さ（時間）
 * @returns 文
 */
export function encodeOutlookText(input: {
  ok: boolean;
  contentHoursPerDay: number;
  capacityHoursPerDay: number;
}): string {
  const amounts = `1日に変換する番組は約${Math.round(input.contentHoursPerDay)}時間分、1日に変換できるのは約${Math.round(input.capacityHoursPerDay)}時間分です。`;
  return input.ok
    ? `1日分の番組を、1日以内に変換できる見込みです。${amounts}`
    : `1日分の番組を、1日以内に変換を完了できない見込みです。${amounts}「細かく設定する」で同時に変換する数を増やすか、前の手順で全録する局を減らしてください。`;
}

/* ---------- 手順6：通知 ---------- */

export const NOTIFY_LEAD =
  '録画が止まったときや、空き容量が足りなくなったときに、Discordでお知らせできます。設定しなくても全録は開始できます。';
export const NOTIFY_TITLE = 'Discordへの通知';
/** Discordへの通知の選択肢 */
export const NOTIFY_CHOICES = {
  later: { title: 'あとで設定する', text: '通知は送信せず、Miruneの中に記録のみを残します。' },
  now: { title: 'いま設定する', text: 'DiscordのWebhookのURLが必要です。' },
} as const;
export const WEBHOOK_LABEL = 'WebhookのURL';
export const WEBHOOK_PLACEHOLDER = 'https://discord.com/api/webhooks/…';
export const NOTIFY_TEST_BUTTON = 'テスト通知を送信する';
export const NOTIFY_TESTED_TEXT =
  'テスト通知を送信しました。Discordで受信できていることを確認してください。';
export const NOTIFY_TEST_FAILED_TEXT =
  'テスト通知を送信できませんでした。URLを確認して、もう一度お試しください。';
export const NOTIFY_URL_NOTE =
  'URLは、Discordのチャンネルの設定の「連携サービス」で作成できます。「テスト通知を送信する」を選択すると、URLを保存して通知を1件送信します。';
export const NOTIFY_CONFIGURED_NOTE =
  '通知先は設定済みです。変更するときのみ、新しいURLを入力してください。';
export const NOTIFY_DECIDED_ON = '全録の停止や空き容量の不足を、Discordに通知します。';
export const NOTIFY_DECIDED_OFF = '通知はまだ送信しません。あとで設定の「通知」から設定できます。';

/* ---------- 手順7：確認と開始 ---------- */

export const CONFIRM_LEAD =
  'この内容で全録を開始します。修正する箇所があれば「変更」を選択してください。';
export const SUMMARY_TITLE = '設定の内容';
/** 設定の内容の項目名 */
export const SUMMARY_LABELS = {
  tuners: 'チューナー',
  reserve: '予約録画と視聴',
  channels: '全録する局',
  keep: '番組の残し方',
  storage: '録画先',
  encoding: '変換',
  notify: '通知',
} as const;
/** 予約・視聴用のチューナーが0台のとき（設定の概要と同じ文） */
export const SUMMARY_RESERVE_NONE = 'できません（予約・視聴用のチューナーがありません）';
export const CONFIRM_NOTE =
  '「全録を開始する」を選択すると、数十秒で選択した局の録画が始まります。開始したあとも、設定はいつでも変更できます。';
export const START_CONFIRM_TITLE = '全録の開始';
/**
 * 全録の開始の確認の文。
 *
 * @param count 全録する局の数
 * @returns 文
 */
export const startConfirmText = (count: number): string =>
  `${count}局の全録を開始します。よろしいですか？`;
export const START_CONFIRM_BUTTON = '開始する';
export const START_CANCEL_BUTTON = 'やめる';
export const STARTING_TITLE = '全録の開始中';
export const STARTED_TITLE = '全録を開始しました';
export const STARTED_SAVED = '設定を保存しました';
export const STARTED_PREPARING = '録画の準備中です（数十秒かかります）';
/**
 * 録画が始まったときの文。
 *
 * @param count 録画が始まった局の数
 * @returns 文
 */
export const startedRecordingText = (count: number): string => `${count}局の録画が始まりました`;
export const STARTED_GUIDE = '番組表の準備中です';
export const STARTED_GUIDE_NOTE =
  '番組情報を受信しだい、番組表に番組が表示されます。数分かかります。';
export const STARTED_TEXT = '初期設定が完了しました。これからの変更は、設定から行えます。';
export const HOME_BUTTON = 'ホームへ';
export const STATUS_BUTTON = '全録の状態を開く';
export const START_FAILED_TEXT =
  'この設定では全録を開始できません。表示されている項目を修正してから、もう一度お試しください。';
export const START_NOT_QUEUED_TEXT =
  '設定を保存しましたが、録画を開始できませんでした。しばらくしてから、設定の「全録の設定」で設定を保存し直してください。';
export const START_APPLY_FAILED_TEXT =
  '録画を開始できませんでした。「全録の状態を開く」で状態を確認してください。';

/**
 * 設定の内容の、チューナーの行の値。
 *
 * @param input チューナーの内容
 * @param input.place チューナーの場所
 * @param input.model 機種の短い名前
 * @param input.timeshift 全録に使用する本数（放送の種類ごと）
 * @returns 値の文字
 */
export function summaryTunersText(input: {
  place: 'local' | 'remote';
  model: string | null;
  timeshift: BandCounts;
}): string {
  const who =
    input.place === 'local'
      ? `このマシン${input.model === null ? '' : `の${input.model}`}`
      : 'ネットワーク越しのマシン';
  return `${who}（${bandCountText(input.timeshift)}）`;
}
/**
 * 設定の内容の、全録する局の行の値。
 *
 * @param names 局の名前
 * @returns 値の文字
 */
export const summaryChannelsText = (names: readonly string[]): string =>
  `${names.length}局：${names.join('、')}`;
/**
 * 設定の内容の、番組の残し方の行の値。
 *
 * @param input 残し方の内容
 * @param input.ringDays DR（放送画質）で視聴できる日数の表示
 * @param input.quality 変換後の画質の表示
 * @param input.retention 変換済みの保持期間の表示
 * @param input.allHours 1日中残すか
 * @returns 値の文字
 */
export function summaryKeepText(input: {
  ringDays: string;
  quality: string;
  retention: string;
  allHours: boolean;
}): string {
  return `DR（放送画質）${input.ringDays}、${input.quality}の画質で${input.retention}、${input.allHours ? '1日中' : '選択した時間帯'}`;
}
/**
 * 設定の内容の、番組の残し方の行の値（DR（放送画質）のまま残すとき）。
 *
 * @param input 残し方の内容
 * @param input.ringDays DR（放送画質）で視聴できる日数の表示
 * @param input.retention 番組の保持期間の表示
 * @param input.allHours すべての時間帯を残すか
 * @returns 値の文字
 */
export function summaryKeepDrText(input: {
  ringDays: string;
  retention: string;
  allHours: boolean;
}): string {
  return `DR（放送画質）のまま残す、さかのぼって視聴できる日数${input.ringDays}、番組を${input.retention}、${input.allHours ? '1日中' : '選択した時間帯'}`;
}
/**
 * 設定の内容の、録画先の行の値。
 *
 * @param input 録画先の内容
 * @param input.place 録画先の表示。分からなければnull
 * @param input.need 必要な容量の表示
 * @param input.free 空き容量の表示。分からなければnull
 * @returns 値の文字
 */
export function summaryStorageText(input: {
  place: string | null;
  need: string;
  free: string | null;
}): string {
  const numbers =
    input.free === null
      ? `必要な容量${input.need}`
      : `必要な容量${input.need}、空き容量${input.free}`;
  return `${input.place ?? STORAGE_PLACE_UNKNOWN}（${numbers}）`;
}
export const SUMMARY_ENCODING_ON = 'このマシンのGPU';
/** DR（放送画質）のまま残すときの、変換の行の値 */
export const SUMMARY_ENCODING_DR = '行わない（視聴するときに変換して配信します）';
export const SUMMARY_ENCODING_OFF = 'まだ行わない';
export const SUMMARY_NOTIFY_ON = 'Discordに通知する';
export const SUMMARY_NOTIFY_OFF = 'あとで設定する';

/* ---------- 進めない理由（「次へ」を選択したときに出す） ---------- */

/**
 * 次の手順へ進めない理由の文。
 *
 * @param blocker 進めない理由
 * @returns 文
 */
export function blockerText(blocker: StepBlocker): string {
  switch (blocker) {
    case 'tuner_checking':
      return 'チューナーの確認が完了するまでお待ちください。';
    case 'remote_not_checked':
      return '接続先を入力して、チューナーを確認してください。';
    case 'no_tuner':
      return 'チューナーが見つかっていません。接続を確認して「もう一度確認」を選択するか、接続先を確認してください。';
    case 'no_timeshift_tuner':
      return '全録に使用するチューナーを1本以上にしてください。';
    case 'scan_running':
      return '検出が完了するまでお待ちください。';
    case 'no_channel':
      return '「受信できる局を検出」を選択して、局を検出してください。';
    case 'no_timeshift_channel':
      return CHANNEL_NONE_TEXT;
    case 'tuner_plan':
      return 'チューナーの本数より多く選択しています。局を減らしてください。';
    case 'store_mode_unset':
      return '番組の残し方を選択してください。';
    case 'storage_not_ready':
      return '録画用のディスクを確認できると、次へ進めます。';
    case 'ring_short':
      return 'DR（放送画質）の容量が足りません。「必要な容量」の案内から修正してください。';
    case 'webhook_invalid':
      return 'DiscordのWebhookのURLを入力してください。https://discord.com/api/webhooks/ で始まるURLです。';
  }
}

/* ---------- 設定画面の部品（マシンとチューナー、変換）が使う文言 ---------- */

export const HOST_NAME_LABEL = 'マシンの名前';
export const HOST_NAME_NOTE =
  '画面に表示する名前です。空のままなら「このマシン（録画サーバー）」などと表示します。';
/** 設定画面「マシンとチューナー」のこのマシンのチューナーの検出（`docs/design/isdb-scanner-ui.md §1.4`） */
export const LOCAL_DETECT_LEAD =
  'このマシンに接続されているチューナーを検出します。全録は途切れません。';
export const LOCAL_DETECT_SAME_TEXT = '見つかったチューナーは、登録済みのチューナーと同じです。';
export const LOCAL_DETECT_ADDED_TEXT =
  '新しく見つかったチューナーを一覧に追加しました。用途を選択してから、「チューナーを保存」を選択してください。';
/**
 * 一覧のチューナーが見つからなかったときの文。
 *
 * @param count 見つからなかった本数
 * @returns 文
 */
export const localMissingText = (count: number): string =>
  `一覧のうち${count}本が見つかりませんでした。接続していないチューナーは、一覧から削除してください。`;
export const LOCAL_DETECT_NONE_TEXT =
  'このマシンにチューナーが見つかりません。チューナーの接続とドライバーを確認してください。';
export const LOCAL_DETECT_NONE_NOTE =
  'インストールのあとに接続したチューナーは、インストーラーをもう一度実行すると使用できます。手順書の「チューナー」の節をご覧ください。';
export const MANUAL_ADD_BUTTON = '手動で1台追加';
export const DETECT_LEAD =
  'ネットワーク越しのマシンからチューナーの一覧を読み取ります。そのマシンでMirakurun（または互換のソフト）が動作している必要があります。';
export const WORKER_NAME_LABEL = 'マシンの名前';
export const WORKER_NAME_NOTE =
  '画面に表示する名前です。空のままなら「このマシン（録画サーバー）」と表示します。';

export const STORAGE_ADDED_TEXT = '保存先を登録しました。';
export const STORAGE_DUPLICATE_TEXT =
  'この置き場所はすでに登録されています。別の置き場所を入力してください。';
/**
 * 保存先のディレクトリが許可された範囲の外にあるときの文。
 *
 * @param root 許可されたルートのパス
 * @returns 文
 */
export function storagePathOutsideText(root: string): string {
  return `置き場所は${root}の下を指定してください。`;
}
export const STORAGE_PROBE_FAILED_TEXT =
  '置き場所を確認できませんでした。パスと、ディスクが接続されているかを確認してください。';
export const STORAGE_NOT_WRITABLE_TEXT =
  'この置き場所には書き込めません。ディスクの権限を確認してください。';

/**
 * 書き込めないときの文。理由（録画サーバーの確認の結果）が分かれば、直し方まで書く。
 *
 * @param reason 書き込めない理由。`permission`は権限がない、`read_only`は読み取り専用。分からなければ省略
 * @returns 文
 */
export function storageNotWritableText(reason?: 'permission' | 'read_only'): string {
  if (reason === 'permission') {
    return 'この置き場所には書き込めません。Miruneを動作させるユーザーに、書き込む権限がありません。録画サーバーで、置き場所のディレクトリ（ディスクのマウント先など）の所有者を、Miruneを動作させるユーザーにしてください（インストールの手順書の8「置き場所に書き込めない」）。';
  }
  if (reason === 'read_only') {
    return 'この置き場所には書き込めません。ディスクが読み取り専用でマウントされています。ディスクの接続とマウントの設定を確認してください。';
  }
  return STORAGE_NOT_WRITABLE_TEXT;
}

export const HOST_ADDED_TEXT = 'マシンを登録しました。';
export const TUNERS_SAVED_TEXT = 'チューナーを保存しました。';
export const DETECT_FAILED_TEXT =
  'チューナーの一覧の読み取りに失敗しました。接続先のURLと、マシンが動作しているかを確認してください。';
export const DETECT_EMPTY_TEXT = 'このマシンにチューナーが見つかりませんでした。';

/**
 * マシンを削除するときの確認の文。
 *
 * @param name マシンの名前
 * @returns 確認の文
 */
export function hostDeleteConfirmText(name: string): string {
  return `${name}と、そのチューナーの登録を削除します。よろしいですか？`;
}
