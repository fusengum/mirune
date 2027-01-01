/**
 * 番組表に出す局の範囲（全録の局だけ／登録されている全部の局）と、局の列の幅。
 *
 * 選んだ値はユーザーごとに覚える（users。どの端末でも同じ）。副作用のない定数だけを置く。
 *
 * @see docs/design/guide.md §10.4
 * @module
 */

/** 番組表に出す局の範囲 */
export type GuideScope = 'timeshift' | 'all';

/** 局の範囲の名前（画面に出す言葉） */
export const guideScopeLabels: Record<GuideScope, string> = {
  timeshift: '全録の局のみ',
  all: 'すべての局',
};

/**
 * 押せない種別のボタンに添える理由（ボタンの`title`と読み上げ）。全録の局のみのときは、その種別に全録の局がない。
 * すべての局のときは、その種別の局が登録されていない。
 */
export const guideTypeOffReasons: Record<GuideScope, string> = {
  timeshift: '全録の局がありません',
  all: '登録されている局がありません',
};

/** 局の範囲の切り替えの名前（読み上げと、スマホのシートの中の見出し） */
export const GUIDE_SCOPE_LABEL = '表に表示する局';
/** スマホで、局の範囲とジャンルの色を入れるシートの題と、開くボタン「…」の読み上げ */
export const GUIDE_OPTIONS_LABEL = '表示の設定';
/** 上のシートを閉じるボタンの名前 */
export const GUIDE_OPTIONS_CLOSE = '閉じる';
/** ジャンルの色の凡例の最後に添える、斜線の意味 */
export const GUIDE_NOT_RECORDED_LEGEND = '録画していません';
/** 凡例の最後に添える、予約の枠の意味 */
export const GUIDE_RESERVED_LEGEND = '予約';

/**
 * 局の列の幅（標準／狭く）。局の範囲と同じく、ユーザーごとに覚える。
 * 狭くは、多くの局を一度に見るため（PC 96px、スマホ80px。見た目はGuide.module.css）。
 *
 * @see docs/design/guide.md §10.4
 */
export type GuideWidth = 'normal' | 'narrow';

/** 局の列の幅の名前（画面に出す言葉） */
export const guideWidthLabels: Record<GuideWidth, string> = {
  normal: '標準',
  narrow: '狭く',
};

/** 列の幅の切り替えの名前（読み上げと、スマホのシートの中の見出し） */
export const GUIDE_WIDTH_LABEL = '局の列の幅';
