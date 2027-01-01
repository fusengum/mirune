/**
 * 「番組ごとのルール」と「変換」の画面の、変換の設定の編集の文言。
 *
 * 副作用のない関数と定数にまとめ、単体テストで内部用語と文末を見る。
 * 何も設定しなくても全録と変換は動作するので、案内は「おまかせで変換しています」を基本にする。
 *
 * @see docs/design/ui-wording.md
 * @see docs/design/convert-rules.md
 * @module
 */

import { type FpsMode, genreMajorName } from '@mirune/shared/domain';

/* ---------- 番組ごとのルール ---------- */

export const RULES_TITLE = '番組ごとのルール';
export const RULES_LEAD =
  '番組名やジャンルの条件で、画質、変換の設定、変換済みの保持期間、「自動で残す」かどうかを決定します。上のルールから順に条件を確認し、最初に該当したルールの値を使用します。どのルールにも該当しない番組は、局の設定の画質と、ジャンルに合わせた変換の設定で変換します。';
/** ルールが0件のとき。空の表は見せず、この一言と追加のボタンのみにする */
export const RULES_EMPTY_TEXT =
  '今はすべての番組を、ジャンルに合わせた標準の設定で変換しています。';

export const RULE_ADD = 'ルールを追加';
export const RULE_DELETE = '削除';
export const RULE_MOVE_UP = '上へ';
export const RULE_MOVE_DOWN = '下へ';
export const RULES_SAVE = '保存';
export const RULES_REVERT = '変更を取り消す';

export const RULE_ENABLED_LABEL = '有効';
export const RULE_KIND_LABEL = '条件';
/** ルールの条件の種類ごとの表示名 */
export const RULE_KIND_LABELS = { keyword: 'キーワード', genre: 'ジャンル' } as const;
export const RULE_KEYWORD_LABEL = 'キーワード';
export const RULE_KEYWORD_PLACEHOLDER = '番組名など';
export const RULE_GENRE_LABEL = 'ジャンル';
export const RULE_KEYWORD_NOTE =
  'キーワードは、番組名・説明・詳しい内容に含まれるかで判定します（大文字と小文字、全角と半角は区別しません）。';
export const RULE_CHANNEL_LABEL = '局';
export const RULE_ALL_CHANNELS = 'すべての局';
export const RULE_QUALITY_LABEL = '画質';
export const RULE_QUALITY_KEEP = '局の設定のまま';
export const RULE_PROFILE_LABEL = '変換の設定';
export const RULE_PROFILE_AUTO = 'ジャンルで決定する';
export const RULE_PROFILE_SKIP = '変換しない';
export const RULE_SKIP_NOTE =
  '変換しない番組は、DR（放送画質）のみになります。CM解析もしません。残さない番組は、DRの保持期間が過ぎると削除されます。';
export const RULE_RETENTION_LABEL = '変換済みの保持期間（日）';
export const RULE_RETENTION_PLACEHOLDER = '局の設定のまま';
export const RULE_AUTO_KEEP_LABEL = '自動で残す';
export const RULE_AUTO_KEEP_NOTE =
  '条件に該当する番組を、変換が完了したときに自動で残します。ルールを作成したあとに放送が終了した番組のみが対象です。';
export const RULE_RETENTION_NOTE =
  '変換済みの保持期間の変更は、これから変換が完了する番組に適用されます。すでに変換が完了した番組の期間は変わりません。';

export const RULE_DUPLICATE_TEXT =
  '同じ条件・同じ局のルールが上にもあります。上のルールの値が先に使用されます。';
export const RULE_UNSAVED_MATCH = '保存すると、該当する番組の数が表示されます。';
export const RULE_MATCH_LABEL = '直近7日で該当する番組';
export const RULE_MATCH_LINK = '番組を検索する';

export const RULES_SAVED_TEXT =
  '保存しました。これから変換する番組と、変換待ちの番組に適用されます。変換中と変換済みの番組は変わりません。';
export const RULES_INVALID_TEXT = '入力内容を確認してください。';

export const RULE_RETENTION_INVALID_TEXT =
  '変換済みの保持期間は1〜3650日の整数で入力してください。';
export const RULE_KEYWORD_REQUIRED_TEXT = 'キーワードを入力してください。';
export const RULE_NO_VALUE_TEXT =
  '画質、変換の設定、変換済みの保持期間、「自動で残す」のいずれか1つを選択してください。';

/** 局ごとの変換の設定。ふだんは変更しないので、閉じた状態の欄に置く */
export const CHANNEL_DEFAULTS_SUMMARY = '局ごとの変換の設定';
export const CHANNEL_DEFAULTS_NOTE =
  '番組のジャンルに合う変換の設定がないときに、その局で使用する設定です。ふだんは「ジャンルで決定する」のままで問題ありません。';

/**
 * 「直近7日で該当する番組：12本」の値。
 *
 * @param count 該当する番組の数
 * @returns 値の文字
 */
export function matchCountText(count: number): string {
  return count === 0 ? '該当する番組はありません' : `${count}本`;
}

/**
 * ルールに該当する番組を検索する画面へのリンクを作る。キーワードは検索語に、ジャンルは大分類の絞り込みにする。
 *
 * @param rule ルールの条件の種類（`matchKind`）と値（`pattern`）
 * @returns 検索の画面のURL。条件の値が空ならnull
 */
export function ruleSearchHref(rule: {
  matchKind: 'keyword' | 'genre';
  pattern: string;
}): string | null {
  const pattern = rule.pattern.trim();
  if (pattern === '') return null;
  const params = new URLSearchParams();
  params.set(rule.matchKind === 'keyword' ? 'q' : 'genre', pattern);
  return `/search?${params.toString()}`;
}

/**
 * ジャンルの選択肢（大分類）の名前。
 *
 * @param lv1 ジャンルの大分類の番号
 * @returns 名前。画面に出さない分類は「ジャンル<番号>」
 */
export function genreOptionName(lv1: number): string {
  return genreMajorName(lv1) ?? `ジャンル${lv1}`;
}

/* ---------- 変換の設定（「変換」の画面） ---------- */

export const PROFILES_TITLE = 'ジャンル別の変換の設定';
export const PROFILES_LEAD =
  '番組のジャンルに合わせた標準の設定で変換しています。ふだんは変更する必要はありません。';
export const PROFILES_DETAILS_SUMMARY = '細かく設定する';
export const PROFILES_DETAILS_NOTE =
  'ジャンルごとのコマ数の扱いとインターレース解除、画質の値、解像度を変更できます。同梱の設定は、変更したあとでも「既定に戻す」で最初の値に復元できます。';
export const PROFILES_ORDER_NOTE =
  '同じジャンルを複数の設定が対象にしているときは、一覧の上にある設定を使用します。';

export const PROFILE_BUILTIN_TAG = '既定';
export const PROFILE_CHANGED_TAG = '変更済み';
export const PROFILE_EXTRA_TAG = '追加の指定あり';
export const PROFILE_NAME_LABEL = '名前';
export const PROFILE_GENRES_LABEL = '対象のジャンル';
export const PROFILE_ALL_OTHERS = 'ほかに該当しない番組すべて';
export const PROFILE_GENRES_NOTE =
  'ジャンルを1つも選択していない設定は、どの設定にも該当しなかった番組すべてに使用します。この設定は1つ以上必要です。';
export const PROFILE_FPS_LABEL = 'コマ数の扱い';
export const PROFILE_FPS_NOTE = '「準備中」のコマ数を選択しても、現在は59.94コマ/秒で変換します。';
export const PROFILE_DEINTERLACE_LABEL = 'インターレース解除';
export const PROFILE_QUALITY_LABEL = '画質の値';
export const PROFILE_QUALITY_NOTE =
  '値が小さいほど高画質になり、ファイルが大きくなります。目安は28〜42です。標準の値は実測で決定したもの、高画質と長時間は仮の値です。';
export const PROFILE_SCALE_LABEL = '解像度';
export const PROFILE_SCALE_ORIGINAL = '元のまま';
export const PROFILE_SCALE_NOTE =
  '変換済みの番組の解像度です。ふだんは「元のまま」にします。再生時に選択する解像度とは別の設定です。';

export const PROFILE_SAVE = '保存';
export const PROFILE_ADD = '設定を追加';
export const PROFILE_RESET = '既定に戻す';
export const PROFILE_DELETE = '削除';
export const PROFILE_CANCEL_ADD = '追加をやめる';
export const PROFILE_NEW_NAME = '新しい設定';

export const PROFILE_NAME_REQUIRED_TEXT = '名前を入力してください。';
export const PROFILE_QVBR_INVALID_TEXT = '画質の値は0〜51の整数で入力してください。';
/** 変換の設定の保存の知らせ。ルールの保存と同じ文 */
export const PROFILE_SAVED_TEXT = RULES_SAVED_TEXT;
export const PROFILE_RESET_DONE_TEXT =
  '最初の値に戻しました。これから変換する番組と、変換待ちの番組に適用されます。';
export const PROFILE_DELETED_TEXT = '削除しました。';
export const PROFILE_NO_CATCH_ALL_TEXT =
  'ほかに該当しない番組すべてを対象にする設定（対象のジャンルが空の設定）が1つは必要です。';
export const PROFILE_NAME_TAKEN_TEXT = '同じ名前の設定があります。別の名前にしてください。';
export const PROFILE_BUILTIN_NAME_TEXT = '同梱の設定の名前は変更できません。';
export const PROFILE_BUILTIN_DELETE_TEXT =
  '同梱の設定は削除できません。「既定に戻す」で最初の値に復元できます。';

/**
 * 変換の設定を最初の値に戻すときの確認の文。
 *
 * @param name 設定の名前
 * @returns 確認の文
 */
export function profileResetConfirm(name: string): string {
  return `「${name}」を最初の値に戻します。よろしいですか？`;
}

/**
 * 変換の設定を削除するときの確認の文。
 *
 * @param name 設定の名前
 * @returns 確認の文
 */
export function profileDeleteConfirm(name: string): string {
  return `「${name}」を削除します。この操作は取り消しできません。よろしいですか？`;
}

/**
 * 使用されているため削除できない理由の文。0のものは書かない。
 *
 * @param usage 使用しているルールの件数と局の数
 * @returns 理由の文
 */
export function profileInUseText(usage: { rules: number; channels: number }): string {
  const parts: string[] = [];
  if (usage.rules > 0) parts.push(`ルール${usage.rules}件`);
  if (usage.channels > 0) parts.push(`局${usage.channels}局`);
  return `この設定は${parts.join('と')}で使用されているため、削除できません。`;
}

/**
 * 同じジャンルを複数の設定が対象にしているときの案内。
 *
 * @param lv1 ジャンルの大分類の番号
 * @param names 対象にしている設定の名前（使用される順）
 * @returns 案内の文
 */
export function genreOverlapText(lv1: number, names: readonly string[]): string {
  return `${genreOptionName(lv1)}は「${names.join('」「')}」が対象にしています。一覧の上にある設定を使用します。`;
}

/**
 * 使用している件数の添え書き。
 *
 * @param usage 使用しているルールの件数と局の数
 * @returns 添え書き。どちらも0ならnull
 */
export function profileUsageText(usage: { rules: number; channels: number }): string | null {
  if (usage.rules === 0 && usage.channels === 0) return null;
  const parts: string[] = [];
  if (usage.rules > 0) parts.push(`ルール${usage.rules}件`);
  if (usage.channels > 0) parts.push(`局${usage.channels}局`);
  return `${parts.join('、')}で使用中`;
}

/** コマ数の扱いごとの表示名 */
export const FPS_LABELS: Record<FpsMode, string> = {
  cfr60: '59.94コマ/秒（テロップがなめらか）',
  film24: '24コマ/秒（映画向け。準備中）',
  vfr: '可変（アニメ向け。準備中）',
};

/** インターレース解除の方式ごとの表示名 */
export const DEINTERLACE_LABELS = {
  bwdif: 'あり（なめらか）',
  bob: 'あり（処理が軽い）',
  none: 'なし',
} as const;

/** 解像度の選択肢（幅×高さ）。選択肢の値は`幅x高さ`、元のままは空文字列 */
export const SCALE_PRESETS = [
  { width: 1920, height: 1080 },
  { width: 1440, height: 1080 },
  { width: 1280, height: 720 },
  { width: 960, height: 540 },
  { width: 854, height: 480 },
] as const;

/**
 * 解像度の選択肢の値を作る。
 *
 * @param scale 解像度。元のままならundefined
 * @returns `幅x高さ`。元のままなら空文字列
 */
export const scaleValue = (scale: { width: number; height: number } | undefined): string =>
  scale === undefined ? '' : `${scale.width}x${scale.height}`;

/**
 * 解像度の表示名を作る。
 *
 * @param scale 解像度。元のままならundefined
 * @returns `幅×高さ`。元のままなら「元のまま」
 */
export const scaleLabel = (scale: { width: number; height: number } | undefined): string =>
  scale === undefined ? PROFILE_SCALE_ORIGINAL : `${scale.width}×${scale.height}`;

/**
 * 一覧の「対象のジャンル」の文。
 *
 * @param genreLv1 対象のジャンルの大分類の番号。空なら、ほかに該当しない番組すべて
 * @returns 表示の文字
 */
export function profileGenresText(genreLv1: readonly number[]): string {
  return genreLv1.length === 0
    ? PROFILE_ALL_OTHERS
    : genreLv1.map((lv1) => genreOptionName(lv1)).join('、');
}

/**
 * 一覧の画質の値。高画質／標準／長時間の順に並べる。
 *
 * @param params 高画質・標準・長時間それぞれの画質の値（`qvbr`）
 * @returns 表示の文字
 */
export function qualityValuesText(params: {
  high: { qvbr: number };
  standard: { qvbr: number };
  long: { qvbr: number };
}): string {
  return `${params.high.qvbr}／${params.standard.qvbr}／${params.long.qvbr}`;
}
