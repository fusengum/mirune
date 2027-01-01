/**
 * 検索の画面と、再生画面の「場面を検索する」カードの文言。
 *
 * @see docs/design/ui-wording.md
 * @see docs/design/search-browse.md
 * @module
 */

import type { CaptionLineSource } from '@mirune/shared/db';

export const SEARCH_PLACEHOLDER = '番組名・説明・出演者など';
export const SEARCH_SCOPE_NOTE =
  '番組名、説明、詳しい内容（出演者など）から検索します。これから放送される番組も、録画した番組も対象です。';
/**
 * 字幕・音声・テロップを探せるとき（字幕を取り出すジャンルを選択している、文字起こしを追加している、テロップの読み取りが使える）の案内。
 *
 * @param places 探せる場面の出どころ
 * @returns 検索の対象の案内。探せる出どころがなければ番組情報のみの案内
 */
export function searchScopeNote(places: SceneKinds): string {
  const inside = kindNames(places).join('・');
  if (inside === '') return SEARCH_SCOPE_NOTE;
  return `番組名、説明、詳しい内容（出演者など）と、録画した番組の${inside}から検索します。これから放送される番組も、録画した番組も対象です。`;
}

/** 場面の出どころの組（字幕・音声・テロップのどれがあるか） */
export interface SceneKinds {
  /** 字幕の場面がある */
  captions: boolean;
  /** 音声の場面がある */
  audio: boolean;
  /** テロップの場面がある */
  telop: boolean;
}
/**
 * 場面の出どころの名前の一覧を作る。
 *
 * @param kinds 場面の出どころの組
 * @returns 「字幕」「音声」「テロップ」のうちある出どころの名前
 */
const kindNames = (kinds: SceneKinds): string[] => [
  ...(kinds.captions ? ['字幕'] : []),
  ...(kinds.audio ? ['音声'] : []),
  ...(kinds.telop ? ['テロップ'] : []),
];

/** 探す場所の切り替え（絞り込みの行の先頭） */
export const SEARCH_PLACE_LABEL = '検索する場所';
export const SEARCH_PLACE_INFO = '番組情報';
export const SEARCH_PLACE_CAPTIONS = '字幕';
export const SEARCH_PLACE_AUDIO = '音声';
export const SEARCH_PLACE_TELOP = 'テロップ';
export const SEARCH_PLAYABLE_ONLY = '再生できるもののみ';
export const SEARCH_EMPTY_QUERY =
  '検索したい言葉を入力するか、チャンネル・ジャンルを選択してください。空白で区切ると、すべての言葉を含む番組を検索します。';

/**
 * 結果の件数の行。字幕・音声の場面が見つかったときは、場面の数を添える（出どころは場面のラベルで分かる）。
 *
 * @param total 見つかった番組の数
 * @param scenes 見つかった場面の数
 * @returns 件数の文
 */
export const searchFoundText = (total: number, scenes = 0): string =>
  scenes > 0 ? `${total}件・${scenes}場面が見つかりました` : `${total}本の番組が見つかりました`;

/** 音声の場面が結果にあるときの注意の1文 */
const NOTICE_AUDIO =
  '「音声から」の場面は、番組の音声を文字に起こしたものです。誤りが含まれることがあります。';
/** テロップの場面が結果にあるときの注意の1文 */
const NOTICE_TELOP =
  '「テロップから」の場面は、番組の画面の文字を読み取ったものです。誤りが含まれることがあります。';
/** 音声とテロップの両方の場面が結果にあるときの注意の1文 */
const NOTICE_BOTH =
  '「音声から」「テロップから」の場面は、番組の音声や画面の文字を読み取ったものです。誤りが含まれることがあります。';
/**
 * 音声かテロップの場面が結果にあるときのみ、件数の下に出す1文。結果にあるラベルの名前だけを言う（3通り）。
 *
 * @param has 結果に音声・テロップの場面があるか
 * @returns 注意の文。どちらもなければnull
 */
export function searchNotice(has: { audio: boolean; telop: boolean }): string | null {
  return has.audio && has.telop
    ? NOTICE_BOTH
    : has.audio
      ? NOTICE_AUDIO
      : has.telop
        ? NOTICE_TELOP
        : null;
}

/** 出どころごとの名前。「字幕 3場面」「音声 2場面」のバッジに使用する */
export const SOURCE_NAMES: Record<CaptionLineSource, string> = {
  caption: '字幕',
  audio: '音声',
  telop: 'テロップ',
};
/**
 * 番組のバッジの文字（「字幕 3場面」「音声 2場面」）。
 *
 * @param source 場面の出どころ
 * @param count 場面の数
 * @returns バッジの文字
 */
export const sourceBadgeText = (source: CaptionLineSource, count: number): string =>
  `${SOURCE_NAMES[source]} ${count}場面`;
/**
 * 字幕の場面のバッジの文字。
 *
 * @param count 場面の数
 * @returns バッジの文字
 */
export const sceneBadgeText = (count: number): string => sourceBadgeText('caption', count);

/** 場面の行頭のラベル。字幕の行はラベルなし（放送の字幕そのままの言葉） */
export const SCENE_SOURCE_MARKS: Record<CaptionLineSource, string | null> = {
  caption: null,
  audio: '音声から',
  telop: 'テロップから',
};

/**
 * 残りの場面を開くボタンの文字。
 *
 * @param count 残りの場面の数
 * @returns ボタンの文字
 */
export const moreScenesText = (count: number): string => `ほか${count}場面を表示`;
export const SCENES_LABEL = '見つかった場面';

/** 再生画面の「場面を検索する」のカード（`docs/design/transcript-search.md §4`、`docs/design/caption-search.md §7`） */
export const SCENE_CARD_TITLE = '場面を検索する';
export const SCENE_CARD_FAILED = '場面を検索できませんでした。もう一度お試しください。';
/**
 * カードの結果の下の1文。検索の結果と同じ出し分け（結果にあるラベルの名前のみ）。
 *
 * @param has 結果に音声・テロップの場面があるか
 * @returns 注意の文。どちらもなければnull
 */
export function sceneCardNote(has: { audio: boolean; telop: boolean }): string | null {
  const marks = [
    ...(has.audio ? ['「音声から」'] : []),
    ...(has.telop ? ['「テロップから」'] : []),
  ];
  return marks.length === 0 ? null : `${marks.join('')}の行は、誤りが含まれることがあります。`;
}
export const SCENE_CARD_WAITING =
  'この番組は文字起こし待ちです。完了すると、音声から場面を検索できます。';

/**
 * カードの入力欄の見出しと、見つからなかったときの文。番組にあるもの（字幕・音声）に合わせる。
 *
 * @param has 番組にある場面の出どころ
 * @returns 入力欄の見出し`label`と、見つからなかったときの文`notFound`
 */
export function sceneCardTexts(has: SceneKinds): {
  label: string;
  notFound: string;
} {
  const names = kindNames(has);
  const inside = names.length === 2 ? names.join('と') : names.join('・');
  return {
    label: `この番組の${inside}を検索`,
    notFound: `この番組の${inside}には見つかりませんでした。`,
  };
}

/**
 * 検索で見つからなかったときの文。
 *
 * @param raw 入力された検索語
 * @param filtered チャンネルやジャンルなどで絞り込んでいるか
 * @returns 見つからなかったときの文
 */
export function searchNotFoundText(raw: string, filtered: boolean): string {
  if (raw.trim() === '')
    return '選択した条件に一致する番組は見つかりませんでした。条件を変更してみてください。';
  const base = `「${raw.trim()}」に一致する番組は見つかりませんでした。`;
  return filtered ? `${base}絞り込みの条件を解除すると、見つかる場合があります。` : base;
}

/** よく検索する条件（`docs/design/search-browse.md §4.1・§6`）。ユーザーごと */
export const SAVED_SEARCH_LABEL = 'よく検索する条件';
export const SAVED_SEARCH_SAVE = 'よく検索する条件に追加';
export const SAVED_SEARCH_SAVED = 'よく検索する条件に追加済み';
/** 追加のボタンの下（スマホは右）に添える説明の1行 */
export const SAVED_SEARCH_HELP = '自分のみに表示します。選択すると、同じ条件で検索します。';
export const SAVED_SEARCH_EDIT = '編集';
export const SAVED_SEARCH_EDIT_TITLE = 'よく検索する条件の編集';
export const SAVED_SEARCH_DEFAULT_NAME = '検索条件';
export const SAVED_SEARCH_LIMIT = 20;
export const SAVED_SEARCH_NAME_MAX = 40;

/** よく検索する条件のAPIの`error`のコードごとの、画面に出す文言 */
export const savedSearchMessages = {
  empty: '名前を入力してください。',
  too_long: `名前は${SAVED_SEARCH_NAME_MAX}文字以内で入力してください。`,
  duplicate: '同じ条件はすでに追加されています。',
  limit: `よく検索する条件は${SAVED_SEARCH_LIMIT}件までです。`,
  not_found: 'この条件が見つかりませんでした。ページを再読み込みしてください。',
  invalid: 'よく検索する条件に追加できませんでした。ページを再読み込みしてください。',
} as const;
export const CLOSE_SCENES_TEXT = '場面を閉じる';
export const PROCESSING_LABEL = '処理中';
export const RECORDING_OVERLAY_LABEL = '録画中';

/** 結果の上の行：並びと表示（`docs/design/search-browse.md §4.2`） */
export const SEARCH_SORT_LABEL = '並び';
/** 検索結果の並びの選択肢の表示名 */
export const SEARCH_SORT_LABELS = { new: '放送が新しい順', old: '放送が古い順' } as const;
export const SEARCH_VIEW_LABEL = '表示';
/** 検索結果の表示の選択肢の表示名 */
export const SEARCH_VIEW_LABELS = { grid: 'サムネイル', list: 'リスト' } as const;
export const SEARCH_RESULTS_LABEL = '検索結果';

/** よく検索する条件の追加・編集の画面 */
export const SAVED_SEARCH_NAME_LABEL = '名前';
export const SAVED_SEARCH_SUBMIT = '追加する';
export const SAVED_SEARCH_CANCEL = 'キャンセル';
export const SAVED_SEARCH_CLOSE = '閉じる';
export const SAVED_SEARCH_MOVE_UP = '上へ移動';
export const SAVED_SEARCH_MOVE_DOWN = '下へ移動';
export const SAVED_SEARCH_DELETE = '削除';
/**
 * よく検索する条件を削除したあとの通知の文。
 *
 * @param name 削除した条件の名前
 * @returns 通知の文
 */
export const savedSearchDeletedText = (name: string): string => `「${name}」を削除しました。`;
export const SAVED_SEARCH_FAILED =
  'よく検索する条件を変更できませんでした。しばらくしてから、もう一度お試しください。';

/**
 * よく検索する条件のAPIの`error`のコードを、画面に出す文言にする。
 *
 * @param code APIの応答の`error`の値
 * @returns 文言。未知のコードや文字列でない値は失敗の文言
 */
export const savedSearchMessageFor = (code: unknown): string =>
  typeof code === 'string' && code in savedSearchMessages
    ? savedSearchMessages[code as keyof typeof savedSearchMessages]
    : SAVED_SEARCH_FAILED;
