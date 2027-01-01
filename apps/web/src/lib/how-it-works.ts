/**
 * 「全録のしくみ」の図の文言と、日数を入れた文の組み立て。
 *
 * 図の日数は、今の設定の値を入れる。局ごとに違うときは「局によって1日から3日」の形で言う。
 * 副作用のない関数と定数にまとめ、単体テストで文と内部用語を見る。
 *
 * @see docs/design/settings-rethink.md §2
 * @module
 */
import { formatDays } from './settings-messages';

/** 図のダイアログの見出し */
export const HOW_IT_WORKS_TITLE = '全録のしくみ';
/** 図のダイアログを閉じるボタンの文言 */
export const HOW_IT_WORKS_CLOSE = '閉じる';

/** 図の流れ（全録、DR（放送画質）、変換済み、残した番組）の、日数に関係のない文。全録の欄の説明 */
export const FLOW_TIMESHIFT_NOTE = '選択した局を24時間録画します。';
/** 図の流れの、残した番組の欄の説明 */
export const FLOW_KEEP_NOTE = '自動では削除されません。';
/** 全録からDR（放送画質）への矢印の文言 */
export const FLOW_ARROW_AS_RECORDED = 'すべての番組';
/** DR（放送画質）から変換済みへの矢印の文言 */
export const FLOW_ARROW_CONVERT = '残す時間帯の番組のみ変換';
/** 変換済みから残した番組への矢印の文言 */
export const FLOW_ARROW_KEEP = '「残す」を選択する';

/** 期間の図の見出し */
export const TIMELINE_TITLE = '番組を視聴できる期間';
/** 期間の図の、行の名前 */
export const TIMELINE_ROWS = {
  normal: '通常の番組',
  kept: '「残す」にした番組',
} as const;
/** 残した番組のバーに添える文言 */
export const TIMELINE_KEPT_BAR = '削除されません';
/** 期間のバーの区間ごとに、視聴できる映像 */
export const TIMELINE_CELLS = {
  both: 'DR・変換済み',
  convertedOnly: '変換済みのみ',
  gone: '視聴期間終了',
} as const;
/** バーの下に添える文。通常の番組のバーは残す時間帯の番組のため、外の番組のことと、バーの幅が目安であることを言う */
export const TIMELINE_NOTE =
  '残す時間帯以外の番組は変換されず、DR（放送画質）の期間を過ぎると削除されます。帯の長さは日数に比例しません。';

/** 設定の一覧の見出し */
export const SETTING_MAP_TITLE = '図の番号ごとに変更できる設定';
/** 図の番号ごとに、設定で変更できる項目。名前は設定の画面のとおり（docs/design/ui-wording.md §4） */
export const SETTING_MAP: readonly { label: string }[] = [
  { label: '全録する局' },
  { label: 'DR（放送画質）で視聴できる日数' },
  { label: '残す時間帯' },
  { label: '変換後の画質と変換済みの保持期間' },
];

/** DR（放送画質）のまま残す間の、DR（放送画質）から残す番組への矢印の文言（docs/design/dr-store.md §16.6） */
export const FLOW_ARROW_STORE = '残す時間帯の番組のみ残す';
/** DR（放送画質）のまま残す間の、4番目の箱の題 */
export const FLOW_STORE_TITLE = '残す番組';
/** DR（放送画質）のまま残す間の、期間のバーの文 */
export const TIMELINE_CELL_STORE = 'DR（放送画質）';
/** DR（放送画質）のまま残す間の、バーの下に添える文 */
export const TIMELINE_NOTE_STORE =
  '残す時間帯以外の番組は残さず、DR（放送画質）で視聴できる日数を過ぎると削除されます。帯の長さは日数に比例しません。';
/** DR（放送画質）のまま残す間の、図の番号ごとに変更できる設定 */
export const SETTING_MAP_STORE: readonly { label: string }[] = [
  { label: '全録する局' },
  { label: 'DR（放送画質）で視聴できる日数' },
  { label: '残す時間帯' },
  { label: '番組の保持期間' },
];

/** 図に入れる日数の元（全録する局の、DR（放送画質）を残す期間と、変換済みを残す期間） */
export interface FigureChannel {
  ringDays: number;
  retentionDays: number;
}

/**
 * 日数の並びを文にする。同じなら「2日」、違えば「1日から3日」
 *
 * @param days 全録する局ごとの日数
 * @returns 日数の文。`days`が空ならnull
 */
export function daysRangeText(days: readonly number[]): string | null {
  if (days.length === 0) return null;
  const min = Math.min(...days);
  const max = Math.max(...days);
  return min === max ? formatDays(min) : `${formatDays(min)}から${formatDays(max)}`;
}

/** 図に入れる日数の文。`howItWorksFigure`が組み立てる */
export interface HowItWorksFigure {
  /** DR（放送画質）のボックスの説明 */
  drNote: string;
  /** 変換済みのボックスの説明 */
  convertedNote: string;
  /** DR（放送画質）の期間バーの目盛り（「2日後」。局によって違うときは「1日から3日後」） */
  drAxis: string;
  /** 変換済みの期間バーの目盛り。形は`drAxis`と同じ */
  convertedAxis: string;
  /** 局によって日数が違うか（違うときは、図の下に添える文を出す） */
  varies: boolean;
  /** DR（放送画質）のまま残す間か。図の4番目の箱・矢印・期間のバー・設定の一覧を替える。省けば変換して残す */
  drStore?: boolean;
}

/**
 * 日数の文に「局によって」を付ける（範囲のときのみ）
 *
 * @param days `daysRangeText`の結果
 * @returns 図に入れる日数の文。`days`がnullなら「設定した日数」
 */
function byStation(days: string | null): string {
  if (days === null) return '設定した日数';
  return days.includes('から') ? `局によって${days}` : days;
}

/**
 * 図の日数の文を組み立てる。全録する局がなければ、日数を入れずに「設定した日数」と言う
 * （数を決めつけず、局を選ぶと日数が入ると分かるようにする）
 *
 * @param channels 全録する局ごとの日数
 * @param storeMode 番組の残し方。DR（放送画質）のまま残す間は、4番目の箱を「残す番組」の文にする
 * @returns 図に入れる文と目盛り
 */
export function howItWorksFigure(
  channels: readonly FigureChannel[],
  storeMode: 'convert' | 'dr' = 'convert',
): HowItWorksFigure {
  const dr = daysRangeText(channels.map((c) => c.ringDays));
  const converted = daysRangeText(channels.map((c) => c.retentionDays));
  const varies =
    new Set(channels.map((c) => c.ringDays)).size > 1 ||
    new Set(channels.map((c) => c.retentionDays)).size > 1;
  return {
    drNote: `放送と同じ画質の番組です。容量が大きいため、${byStation(dr)}を過ぎると古い順に削除されます。`,
    convertedNote:
      storeMode === 'dr'
        ? `変換せずに、DR（放送画質）のまま残した番組です。${byStation(converted)}を過ぎると削除されます。`
        : `容量を抑えて変換した番組です。${byStation(converted)}を過ぎると削除されます。`,
    drAxis: dr === null ? '設定した日数後' : `${dr}後`,
    convertedAxis: converted === null ? '設定した日数後' : `${converted}後`,
    varies,
    ...(storeMode === 'dr' ? { drStore: true } : {}),
  };
}

/** 局によって日数が違うときに、図の下に添える文（局ごとの表で変更できることを言う） */
export const FIGURE_VARIES_NOTE =
  '局によって日数が異なります。局ごとの日数は、「全録の設定」の表で変更できます。';
