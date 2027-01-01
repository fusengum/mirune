/**
 * ユーザーの選択・作成・変更・削除、ユーザーの管理、個人設定の画面の文言。
 *
 * 「見る人」「プロフィール」「ログイン」とは書かず、「ユーザー」と書く。
 * 全員で共有するものは「共通」「このMiruneで共通」と書く。管理者だけができる操作は「管理者」と書く。
 *
 * @see docs/design/users.md §13
 * @see docs/design/users.md §20
 * @module
 */

import type { ViewerNameProblem } from '@mirune/shared/domain';

export const VIEWER_PICK_TITLE = 'ユーザーを選択してください';
export const VIEWER_SETTINGS_LINK = '個人設定';
export const VIEWER_REQUIRED_TEXT = 'ユーザーを選択し直してください。';
export const VIEWER_CHOOSE_LABEL = 'ユーザーを選択する';
export const VIEWER_SWITCH_LABEL = 'ユーザーを切り替える';
export const VIEWER_SWITCH_IMMERSIVE_LABEL = 'ユーザーを切り替える';
export const VIEWER_ADD_LABEL = 'ユーザーを追加';
/**
 * 今のユーザーを示すボタンのラベル。
 *
 * @param name ユーザーの名前
 * @returns ラベル
 */
export const viewerButtonLabel = (name: string): string => `ユーザー：${name}`;

export const PIN_LABEL = 'PIN（4桁の数字）';
/**
 * PINを入力する画面の見出し。
 *
 * @param name ユーザーの名前
 * @returns 見出し
 */
export const pinFaceTitle = (name: string): string => `${name}さんのPIN`;
export const PIN_LEAD = 'PIN（4桁の数字）を入力してください。';
export const PIN_WRONG_TEXT = 'PINが違います。もう一度入力してください。';
export const PIN_WAIT_TEXT = 'しばらくしてから、もう一度入力してください。';
export const PIN_BACK_LABEL = '戻る';
/**
 * PINの入力を求める理由の文。
 *
 * @param what PINが必要になる操作の名前
 * @param name ユーザーの名前
 * @returns 理由の文
 */
export const pinGateLead = (what: string, name: string): string =>
  `${what}には、${name}さんのPINが必要です。`;

export const VIEWER_FIRST_TITLE = 'ユーザーの作成';
export const VIEWER_FIRST_LEAD =
  '最初のユーザーを作成します。このユーザーは管理者になり、設定の変更とユーザーの管理ができます。名前と色を選択し、PINを設定してください。あとで「個人設定」から変更できます。';
export const VIEWER_FIRST_BUTTON = '作成して開始する';
export const VIEWER_ADD_TITLE = 'ユーザーの追加';
export const VIEWER_EDIT_TITLE = 'ユーザーの変更';
export const VIEWER_SAVE_LABEL = '保存';
export const VIEWER_ADD_BUTTON = '追加';
export const VIEWER_CANCEL_LABEL = 'やめる';
export const VIEWER_PREVIEW_NOTE = '一覧と上のメニューには、色の丸と名前の1文字目が表示されます。';
export const VIEWER_NAME_LABEL = '名前';
export const VIEWER_NAME_PLACEHOLDER = '例：たろう';
export const VIEWER_NAME_HINT = '12文字まで。ほかの人と同じ名前は使用できません。';
export const VIEWER_COLOR_LABEL = '色';
export const VIEWER_ADMIN_CHECK_LABEL = '管理者にする';
export const VIEWER_ADMIN_HINT =
  '管理者は、このMirune共通の設定の変更とユーザーの管理ができます。管理者にはPINが必要です。';
export const VIEWER_PIN_REQUIRED_HINT = '管理者にはPINが必要です。4桁の数字を入力してください。';
export const VIEWER_PIN_RESET_LABEL = 'PINを解除';
export const VIEWER_PIN_RESET_TEXT =
  '保存するとPINが解除されます。本人は次に選択するときにPINの入力が不要になります。';
export const VIEWER_PIN_NEEDS_PIN_TEXT = 'PINは4桁の数字で入力してください。';
export const VIEWER_PIN_HINT_NEW =
  '入力しなくても開始できます。PINを設定すると、この人を選択するときにPINが必要になります。';
export const VIEWER_PIN_SET_LABEL = 'PINあり';
export const VIEWER_PIN_CHANGE_LABEL = 'PINを変更';
export const VIEWER_PIN_REMOVE_LABEL = 'PINをなくす';
export const VIEWER_PIN_REMOVED_TEXT = '保存するとPINがなくなります。';
export const VIEWER_BUSY_LABEL = '保存中…';
/** 入力を変更したまま追加・変更の画面を閉じるときの確認 */
export const VIEWER_DISCARD_TITLE = '入力を破棄しますか？';
export const VIEWER_DISCARD_TEXT = '入力した内容は保存されません。';
export const VIEWER_DISCARD_CONFIRM_LABEL = '破棄する';
export const VIEWER_DISCARD_KEEP_LABEL = '編集を継続する';

export const VIEWERS_SETTINGS_TITLE = 'ユーザーの管理';
export const VIEWERS_SETTINGS_LEAD =
  'ユーザーの追加と削除、管理者の指定を行います。ログインはなく、ユーザーごとに視聴の記録やおすすめ、残した番組を管理します。';
export const VIEWERS_ADMIN_ONLY_TEXT = 'ユーザーの管理は管理者のみ行えます。';
export const VIEWERS_LIST_TITLE = 'ユーザーの一覧';
export const VIEWER_HERE_LABEL = 'この端末で選択中';
export const VIEWER_CHANGE_LABEL = '変更';
/**
 * 一覧の行の補足。削除する前に何が残っているかを確認できるよう、残した番組とキャプチャの数を示す。
 *
 * @param kept 残した番組の本数
 * @param captures キャプチャの枚数
 * @returns 補足の文
 */
export const viewerRecordsText = (kept: number, captures: number): string =>
  `残した番組${kept}本、キャプチャ${captures}枚`;
export const VIEWERS_SPLIT_TITLE = 'ユーザーごとの記録と、このMiruneで共通の設定';
export const VIEWERS_PER_PERSON_TITLE = 'ユーザーごと';
/** ユーザーごとに分かれる記録の一覧 */
export const VIEWERS_PER_PERSON_ITEMS = [
  '視聴の記録、続きの位置、視聴済み',
  'おすすめ、気になるキーワード、よく検索する条件',
  '再生の設定、ホームのジャンル',
  '残した番組、毎回残すシリーズ',
  'キャプチャ',
] as const;
export const VIEWERS_COMMON_TITLE = 'このMiruneで共通';
/** このMiruneで共通の設定の一覧 */
export const VIEWERS_COMMON_ITEMS = [
  '予約、毎回予約',
  '通知',
  '保存先と自動削除',
  'そのほかの設定（管理者のみ変更できます）',
] as const;
export const VIEWERS_COMMON_NOTE = 'ほかの人が残している番組は、自動削除されません。';
export const VIEWERS_PIN_NOTE =
  'PINは、家族に自分の記録を表示できないようにする程度のものです。強い保護ではありません。忘れたときは、録画サーバーの管理コマンドで解除できます。';
export const VIEWERS_LIMIT_NOTE = 'ユーザーは8人までです。';

export const VIEWER_DELETE_LABEL = 'この人を削除';
export const VIEWER_DELETE_LAST_TEXT = 'ユーザーが1人のときは削除できません。';
export const VIEWER_DELETE_CONFIRM_LABEL = '削除する';
/**
 * ユーザーを削除する確認の見出し。
 *
 * @param name ユーザーの名前
 * @returns 見出し
 */
export const deleteTitle = (name: string): string => `${name}さんを削除しますか？`;
/**
 * ユーザーを削除する確認の本文。
 *
 * @param name ユーザーの名前
 * @returns 本文
 */
export const deleteLead = (name: string): string =>
  `${name}さんの視聴の記録、続きの位置、おすすめ、気になるキーワード、よく検索する条件、再生の設定、毎回残すシリーズを削除します。削除すると取り消しできません。`;
/**
 * 残した番組とキャプチャの数の見出し。ないほうは出さない。
 *
 * @param name ユーザーの名前
 * @param kept 残した番組の本数
 * @param captures キャプチャの枚数
 * @returns 見出し
 */
export function deleteRecordsTitle(name: string, kept: number, captures: number): string {
  const parts = [
    ...(kept > 0 ? [`残した番組（${kept}本）`] : []),
    ...(captures > 0 ? [`キャプチャ（${captures}枚）`] : []),
  ];
  return `${name}さんが${parts.join('と')}`;
}
export const DELETE_MOVE_TITLE = '共通に移動する';
export const DELETE_MOVE_TEXT =
  'このMiruneの全員の一覧に残します。残した番組は「共通の残した番組」として、キャプチャも全員の画面に表示されます。自動削除されません。';
export const DELETE_ALL_TITLE = '一緒に削除する';
export const DELETE_ALL_TEXT =
  'ほかの人が残していない番組は、自動削除の対象に戻ります。キャプチャは削除されます。';
/**
 * 残した番組のうち、保持期間を過ぎているものの注意の文。
 *
 * @param n 保持期間を過ぎている番組の本数
 * @returns 注意の文
 */
export const deleteExpiredText = (n: number): string =>
  `そのうち保持期間を過ぎている${n}本は、次の自動削除で削除されます。`;
export const VIEWER_DELETE_FAILED_TEXT = '削除できませんでした。もう一度お試しください。';

export const VIEWER_FAILED_TEXT = '操作を完了できませんでした。もう一度お試しください。';

/** ユーザーのページ（`/user`、右上のメニューとスマホの下のタブから開く。`docs/design/users.md §21`） */
export const USER_PAGE_TITLE = '個人設定';
/**
 * 個人設定の見出しの下の一文。
 *
 * @param name ユーザーの名前
 * @returns 一文
 */
export const userPageLead = (name: string): string =>
  `${name}さんの設定です。ほかのユーザーや、このMiruneの共通の設定には影響しません。どの端末でも同じです。`;
export const USER_PROFILE_TITLE = 'ユーザーの情報';
export const USER_PROFILE_NOTE = '名前、色、PINを変更できます。';
export const USER_RECORDS_TITLE = 'ユーザーごとの記録';
/** 「ユーザーごとの記録」のリンクの一覧 */
export const USER_RECORDS_LINKS = [
  { label: '気になるキーワード', href: '/recommendations/keywords' },
  { label: 'おすすめ', href: '/recommendations' },
  { label: 'よく検索する条件', href: '/search' },
  { label: 'キャプチャ', href: '/captures' },
] as const;
export const USER_ADMIN_LINK_LABEL = 'ユーザーの管理';
export const USER_PIN_SETUP_TEXT =
  '管理者にはPINが必要です。PINを設定すると、設定の変更とユーザーの管理ができるようになります。';
export const USER_TAB_LABEL = 'ユーザー';
/**
 * スマホの下のタブの「ユーザー」のラベル（読み上げ用）。
 *
 * @param name ユーザーの名前
 * @returns ラベル
 */
export const userTabAriaLabel = (name: string): string => `ユーザーのメニュー：${name}`;
export const USER_MENU_TITLE = 'ユーザー';
export const ROLE_ADMIN_BADGE = '管理者';
export const ROLE_STANDARD_BADGE = '標準ユーザー';

/** 設定の画面（標準ユーザーには見せない） */
export const SETTINGS_ADMIN_ONLY_TITLE = 'この画面は管理者のみ使用できます。';
export const SETTINGS_ADMIN_ONLY_TEXT =
  'このMiruneの共通の設定は、管理者のみ確認と変更ができます。必要なときは、管理者に依頼してください。';
export const SETTINGS_ADMIN_ONLY_BACK = 'ホームへ戻る';
export const SETTINGS_PIN_SETUP_TITLE = '管理者のPINを設定してください。';
export const SETTINGS_PIN_SETUP_TEXT =
  '管理者にはPINが必要です。「個人設定」でPINを設定すると、設定を変更できます。';
export const SETTINGS_PIN_SETUP_LINK = '個人設定を開く';

/**
 * 名前の入力の問題を、画面に出す文にする。
 *
 * @param problem 名前の問題の種類。`limit`はユーザーの人数の上限
 * @returns 文
 */
export function viewerNameProblemText(problem: ViewerNameProblem | 'limit'): string {
  switch (problem) {
    case 'empty':
      return '名前を入力してください。';
    case 'too_long':
      return '名前は12文字までです。';
    case 'duplicate':
      return 'ほかの人と同じ名前は使用できません。';
    case 'limit':
      return VIEWERS_LIMIT_NOTE;
  }
}

/**
 * 役割の決まりで断られた（400・409）ときの文。
 *
 * @param error APIの応答の`error`の値
 * @returns 文。それ以外はnull
 */
export function roleFailureText(error: string | undefined): string | null {
  if (error === 'pin_required') return '管理者にはPINが必要です。4桁の数字を入力してください。';
  if (error === 'last_admin') return '最後の管理者は、解除と削除ができません。';
  if (error === 'admin_required') return 'この操作は管理者のみ行えます。';
  if (error === 'admin_pin_required') return SETTINGS_PIN_SETUP_TEXT;
  return null;
}

/**
 * PINの確認の失敗（401・429）の文。
 *
 * @param status APIの応答のステータス
 * @returns 文。それ以外はnull
 */
export function pinFailureText(status: number): string | null {
  if (status === 401) return PIN_WRONG_TEXT;
  if (status === 429) return PIN_WAIT_TEXT;
  return null;
}
