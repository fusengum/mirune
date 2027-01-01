/**
 * CMスキップ（ロゴを作る画面）の文言。
 *
 * ロゴの一覧、局のページ、ロゴの作成の手順、ロゴのデータの読み込み、録画一覧と番組の詳細の案内を含む。
 * 副作用のない関数と定数にまとめ、ui-wording.test.tsで内部用語と言い回しを見張る。
 * 「一致率」は設計の言葉で、画面では「ロゴが映っていた割合」と書く。
 *
 * @see docs/design/cm-detection.md §4.14
 * @see docs/design/cm-detection.md §4.15
 * @see docs/design/ui-wording.md
 * @module
 */

import {
  CM_LOGO_CHECK_RULES,
  CM_LOGO_VERDICT_THRESHOLDS,
  type CmLogoJudgement,
  type CmLogoVerdict,
  IMPORTED_LOGO_LIMITS,
  type ImportedLogoFitProblem,
  type ImportedLogoProblem,
  LOGO_FILE_MAX_BYTES,
  LOGO_FILE_MAX_LOGOS,
  type LogoFileError,
  type LogoFileKind,
  type LogoRectProblem,
} from '@mirune/shared/domain';

const TIME_ZONE = 'Asia/Tokyo';
/** 数と「%」のあいだは改行しない空白（「82 %」の「%」だけが次の行に送られないように） */
const NBSP = '\u00a0';

export const CM_SKIP_TITLE = 'CMスキップ';
export const CM_SKIP_LEAD =
  '局の透かしロゴ（画面の隅に表示される半透明の局名）を手がかりに、番組の中のCMの位置を解析します。ロゴのデータを作成した局の、残す時間帯の番組のうち、選択したジャンルの番組をCM解析します。ロゴのデータがない局では、CM解析は行いません。';

// ---- CM解析するジャンル（docs/design/cm-detection.md §4.23） ----

export const GENRES_TITLE = 'CM解析するジャンル';
export const GENRES_NOTE =
  '選択したジャンルの番組のみCM解析します。ショッピング・通販の番組は解析しません。ジャンルの情報がない番組は「その他」として扱います。';
export const GENRES_PRESET_COMMON = 'よく視聴するジャンルのみ';
export const GENRES_PRESET_ALL = 'すべて選択';
export const GENRES_SAVE_LABEL = '保存';
export const GENRES_SAVING_LABEL = '保存中';
export const GENRES_NONE_TEXT = 'ジャンルを選択していないため、どの番組もCM解析しません。';
export const GENRES_SAVED_TEXT = '保存しました。';
export const GENRES_SAVED_REMOVED_TEXT =
  '保存しました。解除したジャンルのCM解析の順番待ちは、取り消されます。';

// ---- 局の一覧 ----

export const CHANNELS_TITLE = '局ごとのロゴのデータ';
export const NO_CHANNELS_TEXT =
  'ロゴを作成できる局がありません。「全録の設定」で全録する局を選択するか、予約で番組を録画すると、ここに表示されます。';
/**
 * 「CMのない局」の見出しを作る。
 *
 * @param count 局の数
 * @returns 見出しの文
 */
export const noCmTitle = (count: number): string => `CMのない局（${count}）`;
export const DETECT_LABEL = 'CM解析する';
export const DETECT_OFF_NOTE =
  'オフにすると、この局のCM解析の順番待ちは取り消されます。解析が完了した結果は残ります。';
export const NO_CM_NOTE =
  'NHK・放送大学・通販の局など、CMのない局です。ロゴのデータを作成しなくてもかまいません。';

export const STATUS_NONE = 'ロゴのデータがありません（CM解析の対象外）';
export const STATUS_READY = '解析が完了しました。結果を確認してください。';
export const MISMATCH_TEXT =
  'ロゴのデータが録画と一致していない可能性があります。局がロゴを変更した場合は、作成し直してください。';

/**
 * ロゴを作成中の局の状態の文を作る。
 *
 * @param status 作成の段階（`scanning`は解析中、`checking`はほかの録画で確認中）
 * @returns 状態の文
 */
export function workingStatusText(status: string): string {
  if (status === 'scanning') return '作成中（ロゴの解析中）';
  if (status === 'checking') return '作成中（ほかの録画で確認中）';
  return '作成中';
}

const monthDay = new Intl.DateTimeFormat('ja-JP', {
  timeZone: TIME_ZONE,
  month: 'numeric',
  day: 'numeric',
});

/**
 * 日本時間の月日を作る（`11/9`）。
 *
 * @param date 日時
 * @returns 月日の文字列
 */
export function formatMonthDay(date: Date): string {
  const parts = Object.fromEntries(monthDay.formatToParts(date).map((p) => [p.type, p.value]));
  return `${parts.month}/${parts.day}`;
}

/**
 * ロゴが映っていた割合を作る（`82 %`）。分からなければ`—`にする。
 *
 * @param rate 0〜1の割合。分からなければnull
 * @returns 割合の文字列
 */
export function matchRateText(rate: number | null): string {
  return rate === null ? '—' : `${Math.round(rate * 100)}${NBSP}%`;
}

/**
 * 使用中のロゴの状態を作る（`使用中（11/9から。ロゴが映っていた割合82 %）`）。
 *
 * @param activatedAt 使用を開始した日時（ISO 8601）。分からなければnull
 * @param rate ロゴが映っていた割合（0〜1）。分からなければnull
 * @returns 状態の文
 */
export function activeStatusText(activatedAt: string | null, rate: number | null): string {
  const parts: string[] = [];
  if (activatedAt !== null) parts.push(`${formatMonthDay(new Date(activatedAt))}から`);
  if (rate !== null) parts.push(`ロゴが映っていた割合${matchRateText(rate)}`);
  return parts.length === 0 ? '使用中' : `使用中（${parts.join('。')}）`;
}

export const CREATE_LABEL = 'ロゴを作成する';
export const RECREATE_LABEL = '作成し直す';
export const RESUME_LABEL = '続きを表示';
export const SEE_RESULT_LABEL = '結果を表示';

/**
 * ロゴの使用を開始したときの知らせを作る。
 *
 * @param name 局名
 * @returns 知らせの文
 */
export const activatedNotice = (name: string): string =>
  `${name}のロゴの使用を開始しました。残す時間帯の番組をCM解析します。`;
/**
 * CM解析をやめたときの知らせを作る。
 *
 * @param name 局名
 * @returns 知らせの文
 */
export const stoppedNotice = (name: string): string =>
  `${name}のCM解析をやめました。ロゴのデータは「前のロゴ」に残っています。`;

// ---- 局のページ ----

/**
 * 局のページの見出しを作る。
 *
 * @param name 局名
 * @returns 見出しの文
 */
export const channelTitle = (name: string): string => `${name}のロゴのデータ`;
export const BACK_TO_LIST_LABEL = 'CMスキップの局の一覧';
export const NOT_FOUND_TEXT =
  'この局のロゴのデータは作成できません。局の一覧から選択し直してください。';

export const ACTIVE_TITLE = '使用中のロゴ';
export const ACTIVATED_AT_LABEL = '使用を開始した日';
export const RATE_LABEL = 'ロゴが映っていた割合';
export const STOP_LABEL = 'CM解析をやめる';
export const STOP_DIALOG_TITLE = 'CM解析の停止';
/**
 * CM解析を停止する確認の文を1行ずつ作る。
 *
 * @param name 局名
 * @returns 確認の文の配列
 */
export const stopDialogLines = (name: string): string[] => [
  `${name}のCM解析を停止します。これから放送される番組では、CMをスキップできなくなります。`,
  'ロゴのデータは「前のロゴ」に残り、あとで復元できます。よろしいですか？',
];

export const PREVIOUS_TITLE = '前のロゴ';
/**
 * 前のロゴの作成日の表示を作る。
 *
 * @param createdAt 作成日時（ISO 8601）
 * @returns `11/9に作成`の形の文
 */
export const previousLine = (createdAt: string): string =>
  `${formatMonthDay(new Date(createdAt))}に作成`;
export const ROLLBACK_LABEL = 'このロゴに戻す';
export const DELETE_LABEL = '削除';
export const DELETE_DIALOG_TITLE = 'ロゴのデータの削除';
/**
 * ロゴのデータを削除する確認の文を1行ずつ作る。
 *
 * @param createdAt 削除するロゴの作成日時（ISO 8601）
 * @returns 確認の文の配列
 */
export const deleteDialogLines = (createdAt: string): string[] => [
  `${formatMonthDay(new Date(createdAt))}に作成したロゴのデータを削除します。この操作は取り消しできません。よろしいですか？`,
];
export const DELETE_CONFIRM_LABEL = '削除する';
/**
 * 前のロゴに戻したときの知らせを作る。
 *
 * @param name 局名
 * @returns 知らせの文
 */
export const rolledBackNotice = (name: string): string => `${name}のロゴを前のロゴに戻しました。`;

export const CREATE_TITLE = 'ロゴの作成';
export const CREATE_NOTE =
  '録画から場面を1つ選択し、透かしロゴの範囲を選択すると、録画全体を解析してロゴのデータを作成します。30分の録画で数分から十数分かかります。ほかのソフトで作成したロゴのデータを読み込むこともできます。';

// ---- 手順 ----

/** ロゴを録画から作成するときの手順。 */
export const WIZARD_STEPS = [
  { id: 'recording', label: '録画を選択する' },
  { id: 'frame', label: '場面を選択する' },
  { id: 'rect', label: '範囲を選択する' },
  { id: 'scan', label: '解析' },
  { id: 'result', label: '結果の確認' },
] as const;
/** ロゴのデータを読み込むときの手順（docs/design/cm-detection.md §4.17）。 */
export const IMPORT_STEPS = [
  { id: 'file', label: 'ファイルを選択する' },
  { id: 'recording', label: '録画を選択する' },
  { id: 'place', label: '位置の確認' },
  { id: 'check', label: '録画で確認' },
  { id: 'result', label: '結果の確認' },
] as const;
/** 手順のID。録画から作成する手順と、読み込む手順の両方を含む。 */
export type WizardStep = (typeof WIZARD_STEPS)[number]['id'] | (typeof IMPORT_STEPS)[number]['id'];
/** 手順の一覧（IDと表示名）。 */
export type WizardSteps = readonly { id: WizardStep; label: string }[];

/**
 * 現在の手順を1行にする（「手順2／5」と見出しを全角の空白でつなぐ。スマホの表示）。
 *
 * @param step 現在の手順
 * @param steps 手順の一覧。省略すると録画から作成する手順
 * @returns 1行の文
 */
export function stepLine(step: WizardStep, steps: WizardSteps = WIZARD_STEPS): string {
  const index = steps.findIndex((s) => s.id === step);
  const label = steps[index]?.label ?? '';
  return `手順${index + 1}／${steps.length}\u3000${label}`;
}

export const STEPS_ARIA = 'ロゴを作成する手順';
export const IMPORT_STEPS_ARIA = 'ロゴのデータを読み込む手順';
export const CANCEL_FLOW_LABEL = 'やめる';
export const DISCARD_DIALOG_TITLE = '作成中のロゴの削除';
/** 作成中のロゴを削除する確認の文。 */
export const DISCARD_DIALOG_LINES = [
  'ここまでの解析の結果を削除して、局の一覧に戻ります。よろしいですか？',
];
export const ANOTHER_RECORDING_LABEL = '別の録画で作成する';
export const RESELECT_RECT_LABEL = '範囲を選択し直す';

// 手順1
export const RECORDING_NOTE =
  '背景の変化が多い番組（アニメ、バラエティなど）が適しています。ロゴが番組の間ずっと表示されている番組を選択してください。';
export const NO_RECORDINGS_TEXT =
  'ロゴの作成に利用できる録画がありません。20分以上の録画が完了すると、全録と予約録画のどちらの番組も、DR（放送画質）が残っているあいだはここに表示されます。';
export const SHORT_RECORDING_TAG = '30分未満';
/**
 * 「ほかの録画を表示」のラベルを作る。
 *
 * @param count ほかの録画の数
 * @returns ラベルの文
 */
export const moreRecordingsLabel = (count: number): string => `ほかの録画を表示（${count}）`;
export const USE_RECORDING_LABEL = 'この録画で作成する';
export const RECORDINGS_ARIA = 'ロゴを作成するのに使用する録画';

// 手順2
export const FRAME_NOTE =
  'この場面で、透かしロゴの範囲を選択します。ロゴが見えにくいときは「別の場面にする」で変更できます。解析は録画全体で行います。';
export const FRAMES_WAIT_TEXT = '場面を準備中です。';
export const NEXT_FRAME_WAIT_TEXT = '別の場面を準備中です。';
export const MORE_FRAMES_LABEL = '別の場面にする';
export const USE_FRAME_LABEL = 'この場面で範囲を選択する';
export const RESELECT_RECORDING_LABEL = '録画を選択し直す';
export const RETRY_FRAMES_LABEL = 'もう一度準備する';

/**
 * 録画の頭からの位置を作る（`12:34`、1時間以上は`1:02:03`）。
 *
 * @param ms 録画の頭からの位置（ミリ秒）。負の値は0
 * @returns 位置の文字列
 */
export function positionText(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/**
 * 場面の画像の代替テキストを作る。
 *
 * @param sec 録画の頭からの位置（秒）
 * @returns 代替テキスト
 */
export const frameAlt = (sec: number): string => `録画の${positionText(sec * 1000)}の場面`;
/**
 * 場面の下の1行を作る（`録画の先頭から12:34`）。
 *
 * @param sec 録画の頭からの位置（秒）
 * @returns 1行の文
 */
export const frameCaption = (sec: number): string => `録画の先頭から${positionText(sec * 1000)}`;

// 手順3
export const RECT_GUIDE =
  'ロゴの全体が収まり、周りにわずかな余白がある範囲を選択してください。番組名や時刻の表示が入らないようにしてください。';
export const RECT_HOWTO_POINTER =
  'ドラッグで範囲を指定します。範囲の中をドラッグすると移動し、角と辺のつまみで大きさを変更します。矢印キーで少しずつ移動できます（Altを押しながら矢印キーで大きさを変更します）。Ctrlを押しながらホイールを回すと、拡大できます。';
export const RECT_HOWTO_TOUCH =
  'ロゴをタップすると、その場所を拡大して範囲を表示します。範囲の角と辺をドラッグして、ロゴに合わせてください。2本の指を広げるとさらに拡大し、範囲の外をドラッグすると表示する場所が移動します。';
export const ZOOM_LABEL = '拡大';
/**
 * 拡大の倍率の選択肢のラベルを作る。
 *
 * @param scale 倍率
 * @returns `2倍`の形のラベル
 */
export const zoomOptionLabel = (scale: number): string => `${scale}倍`;
export const PREVIEW_TITLE = '選択範囲（拡大）';
export const PREVIEW_EMPTY = '範囲を選択すると、ここに拡大して表示されます。';
export const RECT_ARIA = 'ロゴの範囲';
/** 範囲のつまみの読み上げ（キーボードではTabで合わせ、矢印キーで動かす）。 */
export const RECT_HANDLE_ARIA = {
  nw: '範囲の左上の角',
  n: '範囲の上の辺',
  ne: '範囲の右上の角',
  e: '範囲の右の辺',
  se: '範囲の右下の角',
  s: '範囲の下の辺',
  sw: '範囲の左下の角',
  w: '範囲の左の辺',
} as const;
export const FRAME_IMAGE_ALT = '範囲を選択する場面';
/**
 * 選択した範囲の大きさの表示を作る。
 *
 * @param w 横の大きさ
 * @param h 縦の大きさ
 * @returns 大きさの文
 */
export const rectSizeText = (w: number, h: number): string => `範囲の大きさ：横${w}・縦${h}`;
export const RECT_EMPTY_TEXT = 'ロゴを囲むように、範囲を選択してください。';
export const SCAN_LABEL = 'ロゴを解析する';
export const RESELECT_FRAME_LABEL = '場面を選択し直す';

/**
 * 範囲の問題の文を作る。
 *
 * @param problem 範囲の問題。`empty`は範囲が未選択
 * @returns 問題の文と、直し方
 */
export function rectProblemText(problem: LogoRectProblem | 'empty'): string {
  switch (problem) {
    case 'empty':
      return RECT_EMPTY_TEXT;
    case 'too_small':
      return '範囲が小さすぎます。ロゴの全体が収まるように拡大してください。';
    case 'too_large':
      return '範囲が大きすぎます。ロゴの周りの余白を少なくしてください。';
    case 'outside':
      return '範囲が映像の端にかかっています。端から少し離してください。';
    case 'not_even':
      return 'この範囲では解析できません。範囲を選択し直してください。';
  }
}

// 手順4
export const SCANNING_TITLE = 'ロゴの解析中';
export const CHECKING_TITLE = 'ほかの録画で確認中';
export const SCAN_WAITING_TEXT = '解析の順番待ちです。';

/**
 * 解析・確認が始まらずに待っているときの文を作る。何の後ろで待っているかを書く。
 * CMの位置を調べる処理（番組ごと）は待たない。
 *
 * @see docs/design/cm-detection.md §4.7
 *
 * @param wait 順番待ちの理由。ロゴの解析・確認の後ろで待つ（`logo`。局名と段階を持つ）、急ぎの変換の後ろで待つ（`urgent`）、更新の準備で止まっている（`update`）。待っていなければnull
 * @returns 待っている理由の文
 */
export function scanWaitingText(
  wait:
    | { kind: 'logo'; channelName: string; step: 'logo-scan' | 'logo-check' }
    | { kind: 'urgent' }
    | { kind: 'update' }
    | null,
): string {
  if (wait === null) return SCAN_WAITING_TEXT;
  switch (wait.kind) {
    case 'logo':
      return `順番待ちです。${wait.channelName}のロゴの${wait.step === 'logo-scan' ? '解析' : '確認'}が完了すると、続けて開始されます（ロゴの解析と確認は1つずつ行います）。`;
    case 'urgent':
      return '順番待ちです。急ぎの変換が完了すると、続けて開始されます。';
    case 'update':
      return 'Miruneの更新の準備のため、停止中です。更新が完了すると開始します。';
  }
}
/**
 * 途中で中断して、やり直しを待っているときの文を作る（workerの停止。更新の入れ替えなど）。
 * 更新のときは、更新のコマンドが解析・確認の完了を待たずに中断し、更新のあとで最初からやり直す。
 * ほかのロゴ・視聴のための変換の後ろで待っているときは、その順番待ちの文にする。
 *
 * @see docs/design/cm-detection.md §4.7
 *
 * @param wait 順番待ちの理由。ロゴの解析・確認の後ろで待つ（`logo`。局名と段階を持つ）、急ぎの変換の後ろで待つ（`urgent`）、更新の準備で止まっている（`update`）。待っていなければnull
 * @returns 中断中の文
 */
export function scanInterruptedText(
  wait:
    | { kind: 'logo'; channelName: string; step: 'logo-scan' | 'logo-check' }
    | { kind: 'urgent' }
    | { kind: 'update' }
    | null,
): string {
  if (wait === null) return SCAN_INTERRUPTED_TEXT;
  if (wait.kind === 'update') return SCAN_INTERRUPTED_UPDATE_TEXT;
  return scanWaitingText(wait);
}
export const SCAN_INTERRUPTED_TEXT = '一時停止中です。まもなく最初から再実行します。';
export const SCAN_INTERRUPTED_UPDATE_TEXT =
  '更新のため一時停止中です。更新が完了すると、最初から再実行します。';
export const SCAN_AWAY_NOTE =
  '画面を離れても解析は続きます。この画面に戻ると、続きを確認できます。';
export const CANCEL_SCAN_LABEL = '中止';
export const PROGRESS_ARIA = '解析の進み具合';

/**
 * 進み具合の表示を作る。数と「%」のあいだは改行しない空白で区切る。
 *
 * @param percent 進み具合（%）。小数は切り捨て
 * @returns `35 %`の形の文字列
 */
export const percentText = (percent: number): string => `${Math.floor(percent)}${NBSP}%`;
/**
 * 利用できた場面の数の表示を作る。
 *
 * @param uniform 利用できた場面の数
 * @param scenes 解析した場面の数
 * @returns 数の文
 */
export const scenesText = (uniform: number, scenes: number): string =>
  `利用できた場面：${uniform}枚（解析した場面：${scenes}枚）`;
/**
 * 残り時間の目安を作る。1分に満たなければ「残り1分未満」にする。
 *
 * @param sec 残りの秒数
 * @returns 目安の文
 */
export function etaText(sec: number): string {
  if (sec < 60) return '残り1分未満';
  return `残り約${Math.round(sec / 60)}分`;
}
/**
 * 「ほかの録画で確認中」の進み具合の表示を作る。
 *
 * @param index 確認している録画の番号（1から）
 * @param total 確認する録画の数
 * @returns `録画2本目／5本`の形の文
 */
export const checkProgressText = (index: number, total: number): string =>
  `録画${index}本目／${total}本`;

// 手順5
/** 判定ごとの短いラベル。 */
export const VERDICT_LABELS: Record<CmLogoVerdict, string> = {
  good: '利用できます',
  caution: '確認してください',
  poor: '合っていません',
};
/** 判定ごとの説明の文。 */
export const VERDICT_TEXTS: Record<CmLogoVerdict, string> = {
  good: 'このロゴは利用できます。',
  caution:
    'ロゴが映っていた割合が低めです。見つかったCMの区間が合っているかを確認してから使用してください。',
  poor: 'このロゴは録画と合っていません。範囲を選択し直すか、別の録画で作成し直してください。',
};
export const LOGO_PICTURE_TITLE = 'ロゴの画像';
export const LOGO_PICTURE_NOTE =
  '灰色・黒・白の背景に重ねて表示しています。ロゴの形がはっきり表示されていれば、正しく作成できています。';
export const LOGO_PICTURE_ALT = '作成したロゴの画像（灰色・黒・白の背景）';
export const RESULTS_TITLE = '録画ごとの結果';
export const SOURCE_TAG = '解析に使用した録画';
export const NO_CM_FOUND_TEXT = 'CMは見つかりませんでした。';
export const CM_LEGEND = 'CMの区間';
export const SEGMENTS_LABEL = '見つかったCMの区間';
export const THUMB_IN_CAPTION = 'CMに入った直後';
export const THUMB_OUT_CAPTION = 'CMが終わった直後';
export const USE_LABEL = 'このロゴを使用する';
export const CANNOT_USE_TEXT = 'このロゴは録画と合っていないため、利用できません。';
export const CHECK_FAILED_TEXT =
  'この録画では確認できませんでした（録画が削除された可能性があります）。';

/**
 * 見つかったCMの区間の要約を作る（`CMの区間：6か所（合計11分20秒）`）。
 *
 * @param count CMの区間の数
 * @param totalMs 区間の合計の長さ（ミリ秒）
 * @returns 要約の文
 */
export function segmentSummary(count: number, totalMs: number): string {
  return `CMの区間：${count}か所（合計${lengthText(totalMs)}）`;
}

/**
 * 区間の長さを作る（`15秒`、`1分30秒`、`2分`）。
 *
 * @param ms 長さ（ミリ秒）
 * @returns 長さの文字列
 */
export function lengthText(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m === 0) return `${s}秒`;
  return s === 0 ? `${m}分` : `${m}分${s}秒`;
}

/**
 * 区間の範囲と長さを作る（`12:30〜14:00（1分30秒）`）。
 *
 * @param startMs 区間の開始位置（ミリ秒）
 * @param endMs 区間の終了位置（ミリ秒）
 * @returns 範囲と長さの文字列
 */
export function segmentText(startMs: number, endMs: number): string {
  return `${positionText(startMs)}〜${positionText(endMs)}（${lengthText(endMs - startMs)}）`;
}

/**
 * 画像に表示しきれない区間があることを知らせる文を作る。
 *
 * @param count 表示していない区間の数
 * @returns 知らせの文
 */
export const moreSegmentsText = (count: number): string =>
  `ほかに${count}か所あります（画像は最初の10か所のみ表示します）。`;

/**
 * 判定の目安の説明を作る。数は判定の定数から組み、画面に直書きしない。
 *
 * @returns 目安の説明の文
 */
export function thresholdNote(): string {
  const good = Math.round(CM_LOGO_VERDICT_THRESHOLDS.good * 100);
  const caution = Math.round(CM_LOGO_VERDICT_THRESHOLDS.caution * 100);
  const absent = Math.round(CM_LOGO_CHECK_RULES.absentBelowRate * 100);
  return `ロゴが映っていた割合の目安：${good} %以上は「利用できます」、${caution}〜${good} %は「確認してください」、${caution} %未満は「合っていません」（利用できません）。録画ごとの割合のうち、最も低い割合で判定します。ただし、解析に使用した録画以外でロゴがほとんど表示されていない録画（${absent} %未満）は、判定に使用しません。`;
}

// ---- 確認の強さ（docs/design/cm-detection.md §4.19） ----

/** ロゴが表示されていない録画（解析に使った録画以外で、割合がほぼ0 %）。判定から外す */
export const ABSENT_CHECK_TEXT =
  'この録画にはロゴが表示されていないようです。判定には使用していません。';
/** 確認中に、ロゴが表示されていない録画の代わりを確認しているとき */
export const REPLACING_NOTE =
  'ロゴが表示されていない録画があったため、代わりにほかの録画で確認中です。';
/** 判定のバナー：ロゴが表示されていたほかの録画がなく、判断できない */
export const NO_OTHERS_TEXT =
  'ほかの録画でロゴを確認できなかったため、利用できるかを判断できませんでした。「ほかの録画で確認する」で、ロゴが表示されている録画を選択してください。';
/** 判定のバナー：ロゴが表示されていたほかの録画が1本のみ */
export const FEW_OTHERS_TEXT =
  'ロゴが表示されていたほかの録画は1本のみでした。見つかったCMの区間が合っているかを確認してから使用してください。';
/** 判定のバナー：割合は目安を超えたが、解析に使った録画の周りが無地の場面ばかりだった */
export const CAUTION_CHECK_TEXT =
  '見つかったCMの区間が合っているかを確認してから使用してください。';

/**
 * 解析に使用した録画で、ロゴの周りが無地の場面が多かったときの注意を作る。割合を添える。
 * 4:3の番組の左右の黒い帯の上のロゴが典型である。
 *
 * @see docs/design/cm-detection.md §4.19
 *
 * @param share ロゴの周りが無地の場面の割合（0〜1）
 * @returns 注意の文
 */
export const uniformBackgroundText = (share: number): string =>
  `ロゴの周りが無地の場面が多い録画（${Math.round(share * 100)}${NBSP}%）で作成したため、ロゴのデータを正しく作成できていない可能性があります。画面の左右に黒い帯のない、背景の変わる番組の録画で作成し直してください。`;

/** 範囲を選ぶ場面で、範囲の周りが無地のときの短い注意（解析は止めない。docs/design/cm-detection.md §4.19） */
export const RECT_UNIFORM_HINT =
  '範囲の周りが無地です。左右の黒い帯の上などでは、ロゴを正しく作成できないことがあります。';

/**
 * 判定のバナーの文を、判定と、判定を下げた理由から決める。
 *
 * @param verdict 判定
 * @param judgement 判定の理由（`notes`）と、録画ごとの最も低い割合（`lowest`）
 * @param imported 読み込んだロゴのデータか
 * @returns バナーの文
 */
export function verdictBandText(
  verdict: CmLogoVerdict,
  judgement: Pick<CmLogoJudgement, 'notes' | 'lowest'>,
  imported: boolean,
): string {
  const lowEnough =
    judgement.lowest !== null && judgement.lowest >= CM_LOGO_VERDICT_THRESHOLDS.caution;
  if (verdict === 'poor') {
    if (judgement.notes.includes('no_others') && lowEnough) return NO_OTHERS_TEXT;
    return imported ? IMPORT_POOR_TEXT : VERDICT_TEXTS.poor;
  }
  if (verdict === 'caution') {
    const good = judgement.lowest !== null && judgement.lowest >= CM_LOGO_VERDICT_THRESHOLDS.good;
    if (!good) return VERDICT_TEXTS.caution;
    if (judgement.notes.includes('few_others')) return FEW_OTHERS_TEXT;
    return CAUTION_CHECK_TEXT;
  }
  return VERDICT_TEXTS.good;
}

/** ほかの録画で確認できず判断できないときの、「このロゴを使う」を押せない理由 */
export const CANNOT_JUDGE_TEXT = 'ほかの録画でロゴを確認できるまで、このロゴは利用できません。';

/**
 * 「このロゴを使用する」を押せない理由（判断できないときと、合っていないとき）を決める。
 *
 * @param judgement 判定の理由（`notes`）と、録画ごとの最も低い割合（`lowest`）
 * @returns 理由の文
 */
export function cannotUseText(judgement: Pick<CmLogoJudgement, 'notes' | 'lowest'>): string {
  const lowEnough =
    judgement.lowest !== null && judgement.lowest >= CM_LOGO_VERDICT_THRESHOLDS.caution;
  return judgement.notes.includes('no_others') && lowEnough ? CANNOT_JUDGE_TEXT : CANNOT_USE_TEXT;
}

/** 確認する録画の1本の入れ替え（docs/design/cm-detection.md §4.19） */
export const SWAP_CHECK_LABEL = 'ほかの録画で確認する';
export const SWAP_CHECK_NOTE =
  'この録画の代わりに確認する録画を選択してください。ロゴが番組の間ずっと表示されている番組が適しています。';
export const SWAP_CHECK_USE_LABEL = 'この録画で確認する';
export const SWAP_CHECK_CLOSE_LABEL = '閉じる';
export const SWAP_CHECK_ARIA = '代わりに確認する録画';
export const NO_SWAP_CANDIDATES_TEXT = '確認に利用できるほかの録画がありません。';

// 失敗
export const FAILED_TITLE = '解析を完了できませんでした';

/**
 * 解析・場面の準備の失敗の理由（cm_logos.error）を、利用者の言葉にする。
 *
 * @param reason 失敗の理由のコード。記録がなければnull
 * @param step 失敗した段階（場面の準備、解析、確認）
 * @returns 失敗の文
 */
export function failureText(reason: string | null, step: 'frames' | 'scan' | 'check'): string {
  if (step === 'check') return importCheckFailureText(reason);
  switch (reason) {
    case 'few_uniform_scenes':
      return 'ロゴの周りが無地に近い場面が少なかったため、解析できませんでした。範囲をロゴの近くまで縮小するか、背景の変化が多い番組の録画で作成し直してください。';
    case 'logo_unreadable':
      return '選択した範囲にロゴを検出できませんでした。ロゴの全体が収まるように、範囲を選択し直してください。';
    case 'record_gone':
      return step === 'frames'
        ? '録画が削除されたため、場面を準備できませんでした。別の録画で作成し直してください。'
        : '録画が削除されたため、解析できませんでした。別の録画で作成し直してください。';
    case 'size_mismatch':
      return '録画の映像の解像度が途中で変わったため、解析できませんでした。別の録画で作成し直してください。';
    default:
      return step === 'frames'
        ? '場面を準備できませんでした。もう一度実行するか、別の録画で作成し直してください。'
        : '解析を完了できませんでした。もう一度実行するか、別の録画で作成し直してください。';
  }
}

// 操作のエラー
export const CONFLICT_TEXT = 'ほかの画面で状態が変わりました。画面を再読み込みしてください。';
export const WORKING_EXISTS_TEXT =
  'この局のロゴはほかの画面で作成中です。画面を再読み込みしてください。';
export const NO_RECORDING_TEXT =
  '選択した録画を利用できなくなりました。別の録画を選択してください。';
export const NOT_REQUESTED_TEXT =
  '処理を開始できませんでした。しばらくしてから、もう一度お試しください。';
export const FAILED_ACTION_TEXT = '操作を完了できませんでした。もう一度お試しください。';
export const LOAD_FAILED_TEXT = 'ロゴの状態の読み込みに失敗しました。接続を確認してください。';
export const RETURN_RESULT_LABEL = '結果に戻る';
export const DELETED_NOTICE = 'ロゴのデータを削除しました。';
export const USED_TITLE = 'ロゴの確認の結果';

// ---- ロゴのデータの読み込み（docs/design/cm-detection.md §4.17） ----

export const METHOD_ARIA = 'ロゴのデータの準備方法';
export const METHOD_SCAN_LABEL = '録画から作成する';
export const METHOD_SCAN_NOTE =
  '録画の場面で透かしロゴの範囲を選択し、録画全体を解析してロゴのデータを作成します。';
export const METHOD_IMPORT_LABEL = 'ロゴのデータを読み込む';
export const METHOD_IMPORT_NOTE =
  'AviUtlのロゴ解析やAmatsukazeなど、ほかのソフトで作成したロゴのデータのファイルを読み込みます。読み込んだあと、この局の録画で利用できるかを確認します。';
export const NEXT_LABEL = '次へ';

export const IMPORT_TITLE = 'ロゴのデータの読み込み';

// 手順1
export const FILE_NOTE =
  'この局のロゴのデータのファイルを選択してください。読み込んだファイルからは、変換したロゴのデータのみを保存します（ファイルそのものは保存しません）。';
export const FILE_DROP_TEXT = 'ここにファイルをドラッグ＆ドロップするか、';
export const FILE_PICK_LABEL = 'ファイルを選択する';
export const FILE_REPICK_LABEL = 'ほかのファイルを選択する';
export const FILE_INPUT_ARIA = 'ロゴのデータのファイル';
export const SUPPORTED_TITLE = '対応している形式';
/** 読み込める形式の一覧。 */
export const SUPPORTED_FORMATS: readonly string[] = [
  'AviUtlのロゴ解析のデータ（.lgd）',
  '透過性ロゴのSIMD版のデータ（.lgd2）',
  'ロゴデータパック（.ldp、.ldp2。入っているロゴから1つを選択します）',
  'Amatsukazeのロゴのデータ（.lgd）',
];
const MB = 1024 * 1024;
/**
 * ロゴのデータのファイルの大きさの上限を知らせる文を作る。
 *
 * @returns 上限の文
 */
export const fileLimitText = (): string =>
  `ファイルの大きさは${Math.round(LOGO_FILE_MAX_BYTES / MB)} MBまでです。`;

const KIND_LABELS: Record<LogoFileKind, string> = {
  lgd: 'AviUtlのロゴ解析のデータ（.lgd）',
  lgd2: '透過性ロゴのSIMD版のデータ（.lgd2）',
  ldp: 'ロゴデータパック（.ldp）',
  ldp2: 'ロゴデータパック（.ldp2）',
  amatsukaze: 'Amatsukazeのロゴのデータ（.lgd）',
};
/**
 * ファイルの種類の表示名を返す。
 *
 * @param kind ファイルの種類
 * @returns 表示名
 */
export const fileKindLabel = (kind: LogoFileKind): string => KIND_LABELS[kind];

/**
 * ファイルを読めなかった理由（LogoFileError・ImportedLogoProblem）の文を作る。
 *
 * @param reason APIのreasonのコード。知らないコードや未指定は汎用の文にする
 * @returns 失敗の文
 */
export function fileErrorText(reason: string | undefined): string {
  const known = reason as LogoFileError | ImportedLogoProblem | undefined;
  switch (known) {
    case 'file_too_large':
      return `ファイルが大きすぎるため、読み込みに失敗しました。${fileLimitText()}`;
    case 'not_logo_file':
      return 'ロゴのデータのファイルではないため、読み込みに失敗しました。対応している形式のファイルを選択してください。';
    case 'empty':
      return 'ファイルにロゴが含まれていないため、読み込みに失敗しました。別のファイルを選択してください。';
    case 'too_many_logos':
      return `ファイルに含まれているロゴが多すぎるため、読み込みに失敗しました。ロゴが${LOGO_FILE_MAX_LOGOS}個以下のファイルを選択してください。`;
    case 'broken':
      return 'ファイルが壊れているため、読み込みに失敗しました。ロゴのデータを作成したソフトで、もう一度エクスポートしてください。';
    case 'too_large':
    case 'no_logo':
      return logoProblemText(known);
    default:
      return 'ファイルの読み込みに失敗しました。もう一度お試しください。';
  }
}

/**
 * 読み込んだロゴが利用できない理由の文を作る。
 *
 * @param problem ロゴの問題
 * @returns 理由の文
 */
export function logoProblemText(problem: ImportedLogoProblem): string {
  return problem === 'too_large'
    ? `ロゴが大きすぎるため利用できません（横${IMPORTED_LOGO_LIMITS.maxWidth}・縦${IMPORTED_LOGO_LIMITS.maxHeight}まで）。`
    : '透かしロゴの形が記録されていないため利用できません。';
}

export const TRUNCATED_TEXT =
  'ファイルの一部が欠損しているため、読み込んだロゴのみを表示しています。';
export const LOGOS_TITLE = 'ファイルに入っているロゴ';
export const LOGOS_ARIA = '読み込むロゴ';
export const NO_NAME_TEXT = '名前なし';
export const FILE_FACT_LABEL = 'ファイル';
export const KIND_FACT_LABEL = '形式';
export const SIZE_FACT_LABEL = 'ロゴの大きさ';
export const POSITION_FACT_LABEL = 'ロゴの位置';
export const SOURCE_FRAME_FACT_LABEL = '作成に使用した映像の解像度';
/**
 * ロゴの大きさの表示を作る。
 *
 * @param w 横の大きさ
 * @param h 縦の大きさ
 * @returns `横200・縦80`の形の文
 */
export const logoSizeText = (w: number, h: number): string => `横${w}・縦${h}`;
/**
 * ロゴの位置の表示を作る。
 *
 * @param x 左からの位置
 * @param y 上からの位置
 * @returns `左から10・上から20`の形の文
 */
export const logoPositionText = (x: number, y: number): string => `左から${x}・上から${y}`;
/**
 * 映像の解像度の表示を作る。
 *
 * @param width 横の画素数
 * @param height 縦の画素数
 * @returns `1920×1080`の形の文字列
 */
export const frameSizeText = (width: number, height: number): string => `${width}×${height}`;
/**
 * ファイルに入っているロゴの数と、選択を促す文を作る。
 *
 * @param count ロゴの数
 * @returns 案内の文
 */
export const logoCountText = (count: number): string =>
  `${count}個のロゴが入っています。使用するロゴを1つ選択してください。`;
export const IMPORT_PICTURE_ALT = '読み込んだロゴの画像（灰色・黒・白の背景）';
export const NO_USABLE_LOGO_TEXT =
  'このファイルには利用できるロゴがありません。別のファイルを選択してください。';

// 手順2
export const IMPORT_RECORDING_NOTE =
  'ロゴのデータを重ねて表示し、利用できるかを確認する録画を選択してください。ロゴが番組の間ずっと表示されている番組が適しています。';
export const IMPORT_USE_RECORDING_LABEL = 'この録画で確認する';
export const RESELECT_FILE_LABEL = 'ファイルを選択し直す';

// 手順3
export const PLACE_NOTE =
  'ロゴのデータを録画の場面に重ねて表示しています。位置が合っていれば、映っている透かしロゴにぴったり重なってロゴが濃く表示されます。ずれていれば、ロゴが二重に表示されます。';
export const PLACE_IMAGE_ALT = 'ロゴのデータを重ねた録画の場面';
export const OVERLAY_LABEL = 'ロゴのデータを重ねる';
export const NEXT_FRAME_LABEL = '別の場面';
/**
 * 位置の確認の場面の番号の表示を作る。
 *
 * @param index 表示している場面の番号（1から）
 * @param total 場面の数
 * @returns `場面2／3`の形の文
 */
export const frameCountText = (index: number, total: number): string => `場面${index}／${total}`;
export const PLACE_ZOOM_TITLE = 'ロゴの周辺（拡大）';
export const PLACE_LOADING_TEXT = 'ロゴのデータの読み込み中です。';
export const CHECK_LABEL = '録画で確認する';

/**
 * 読み込んだロゴが、この局の録画に合わない理由の文を作る。
 *
 * @param problem 合わない理由
 * @param source ロゴのデータを作成した映像の解像度。分からなければnull
 * @param frame この局の録画の映像の解像度
 * @returns 理由の文
 */
export function fitProblemText(
  problem: ImportedLogoFitProblem,
  source: { width: number; height: number } | null,
  frame: { width: number; height: number },
): string {
  if (problem === 'other_resolution' && source !== null) {
    return `このロゴのデータは${frameSizeText(source.width, source.height)}の映像で作成されているため、${frameSizeText(frame.width, frame.height)}のこの局の録画では利用できません。この局の録画で作成したデータを選択するか、録画から作成してください。`;
  }
  return `ロゴの位置が、この局の録画の映像（${frameSizeText(frame.width, frame.height)}）からはみ出しているため利用できません。別の解像度の映像（SDの放送など）で作成したデータの可能性があります。`;
}

// 手順4・5
export const IMPORT_CHECKING_TITLE = '録画で確認中';
export const IMPORT_SOURCE_TAG = '選択した録画';
export const IMPORT_FAILED_TITLE = '確認を完了できませんでした';
export const IMPORT_POOR_TEXT =
  'このロゴのデータは録画と合っていません。この局の録画で作成したデータを選択するか、録画からロゴを作成してください。';
export const ANOTHER_FILE_LABEL = '別のファイルを選択する';
export const RECHECK_LABEL = 'もう一度確認する';
export const IMPORTED_FROM_LABEL = '読み込んだファイル';
/**
 * 読み込んだファイルの表示を作る。ファイル名が空なら「名前なし」にする。
 *
 * @param fileName ファイル名
 * @param kind ファイルの種類
 * @returns `ファイル名（種類）`の形の文
 */
export const importedFromText = (fileName: string, kind: LogoFileKind): string =>
  `${fileName === '' ? NO_NAME_TEXT : fileName}（${fileKindLabel(kind)}）`;

function importCheckFailureText(reason: string | null): string {
  switch (reason) {
    case 'record_gone':
      return '確認に利用できる録画がなかったため、確認できませんでした。録画が完了してから、もう一度確認してください。';
    case 'size_mismatch':
      return '録画の映像の解像度がロゴのデータと違うため、確認できませんでした。別の録画を選択するか、この局の録画で作成したデータを選択してください。';
    default:
      return '確認を完了できませんでした。もう一度確認するか、別のファイルを選択してください。';
  }
}

// ---- 録画一覧と番組の詳細（docs/design/cm-detection.md §4.18） ----

/** CM解析が終わり、再生でCMをスキップできる番組のバッジ */
export const CM_SKIP_BADGE = 'CM解析済み';
/** 番組の詳細の案内：CMの位置を調べている途中 */
export const CM_DETECTING_NOTE = 'CM解析中です。';
/** 番組の詳細の案内：CMの位置を調べる順番を待っている */
export const CM_WAITING_NOTE = 'CM解析の順番待ちです。';
