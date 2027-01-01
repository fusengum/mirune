/**
 * 「毎回残す」とシリーズの画面（番組の詳細、再生画面、録画一覧、「毎回残すシリーズ」）の文言。
 *
 * APIの`error`のコードと画面の文言の対応もここ1か所に置く。
 * 「残す」は番組を自動削除から外すこと。「毎回残す」はシリーズの新しい回を自動で残すこと。
 *
 * @see docs/design/ui-wording.md
 * @module
 */

export const ALWAYS_KEEP_ON = '毎回残す';
export const ALWAYS_KEEP_OFF = '毎回残すのをやめる';

/** 付けているシリーズのマーカー（録画一覧の行、番組の詳細） */
export const ALWAYS_KEEP_BADGE = '毎回残す';

/** 「毎回残す」のAPIの`error`のコードごとの、画面に出す文言 */
export const alwaysKeepMessages = {
  not_found: 'この番組が見つかりませんでした。ページを再読み込みしてください。',
  no_series: 'この番組は番組名からシリーズを判定できないため、「毎回残す」を設定できません。',
  failed: '操作を完了できませんでした。しばらくしてから、もう一度お試しください。',
} as const;

/**
 * 「毎回残す」のAPIの`error`のコードを、画面に出す文言にする。
 *
 * @param code APIの応答の`error`の値
 * @returns 文言。未知のコードや文字列でない値は`failed`の文言
 */
export const alwaysKeepMessageFor = (code: unknown): string =>
  typeof code === 'string' && code in alwaysKeepMessages
    ? alwaysKeepMessages[code as keyof typeof alwaysKeepMessages]
    : alwaysKeepMessages.failed;

/**
 * 付けている状態の説明（番組の詳細・再生画面）。いまある回は変えず、新しい回だけが対象になることも伝える。
 *
 * @param seriesName シリーズの名前
 * @returns 説明の文
 */
export function alwaysKeepStateNote(seriesName: string): string {
  return `「${seriesName}」は毎回残す設定です。放送が終了して変換が完了した新しい回を、自動で残します。`;
}

/** 付けているシリーズの一覧（画面「毎回残すシリーズ」） */
export const ALWAYS_KEEP_LIST_TITLE = '毎回残すシリーズ';
export const ALWAYS_KEEP_LIST_EMPTY =
  'まだ毎回残すシリーズがありません。番組の詳細や再生画面の「毎回残す」を選択すると、ここに表示されます。';
export const ALWAYS_KEEP_LIST_LEAD =
  '新しい回を自動で残すシリーズです。残した回は、「残すのをやめる」を選択するまで自動で削除されません。';

/** 行のボタン。見終わっていない最も古い回の再生画面を開く（`docs/design/series-playthrough.md §5.3`） */
export const SERIES_RESUME = '続きから視聴';

/**
 * シリーズの再生できる番組の本数の表示（例：`再生できる番組3本`）。
 *
 * @param count 再生できる番組の本数
 * @returns 表示の文
 */
export const playableCountText = (count: number): string => `再生できる番組${count}本`;
