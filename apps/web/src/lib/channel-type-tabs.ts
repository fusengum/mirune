/**
 * 局の一覧を「地デジ」「BS」「CS」のタブで切り替えるときの決まり（設定「録画」、初期設定の手順4、全録の状態）。
 * 副作用なし。表示する言葉もここにまとめる。
 *
 * @module
 */

/** 放送の種類。`GR`は地デジ */
export type ChannelType = 'GR' | 'BS' | 'CS';

/** タブの並び。局がある種類だけ出す */
export const CHANNEL_TYPES: readonly ChannelType[] = ['GR', 'BS', 'CS'];

/** 種類ごとのタブの名前 */
export const CHANNEL_TYPE_LABELS: Record<ChannelType, string> = {
  GR: '地デジ',
  BS: 'BS',
  CS: 'CS',
};

/** 全角の空白（ラベルと数の間） */
const SPACE = String.fromCharCode(0x3000);

/** タブ全体の`aria-label` */
export const CHANNEL_TYPE_TABS_LABEL = '放送の種類';

/** タブのマーカー。`danger`は録画が止まっている局がある、`warn`はドロップかエラーがある局がある */
export type ChannelTypeMark = 'danger' | 'warn';

/** 読み上げに足す文（タブのaria-label） */
export const MARK_ANNOUNCE: Record<ChannelTypeMark, string> = {
  danger: '（録画が止まっている局があります）',
  warn: '（ドロップかエラーがある局があります）',
};

/** 画面に出すマーカーの記号。色だけに頼らないための形（`danger`は「!」、`warn`は三角） */
export const MARK_GLYPH: Record<ChannelTypeMark, string> = {
  danger: '!',
  warn: '▲',
};

/** マーカーを決めるための局の状態 */
interface MarkInput {
  /** 全録する設定か */
  timeshiftEnabled: boolean;
  /** いま録画しているか */
  recording: boolean;
  /** 今日のドロップ・エラーの情報。なければnull */
  signalToday: unknown;
}

/**
 * クエリの値を放送の種類として読む
 *
 * @param value クエリの値
 * @returns 放送の種類。読めなければnull
 */
export function parseChannelType(value: string | string[] | undefined): ChannelType | null {
  return typeof value === 'string' && (CHANNEL_TYPES as readonly string[]).includes(value)
    ? (value as ChannelType)
    : null;
}

/**
 * 局がある種類を返す（地デジ→BS→CSの順）
 *
 * @param channels 局の一覧
 * @returns 局がある種類
 */
export function availableTypes(channels: readonly { type: ChannelType }[]): ChannelType[] {
  return CHANNEL_TYPES.filter((t) => channels.some((c) => c.type === t));
}

/**
 * 最初に開く種類を決める。指定（`wanted`）が局のある種類ならそれ。なければ、異常（マーカー）がある種類の最初のもの、
 * それもなければ局がある最初の種類
 *
 * @param available 局がある種類
 * @param wanted 指定された種類
 * @param marks 種類ごとのマーカー
 * @returns 開く種類。局が1つもなければnull
 */
export function pickType(
  available: readonly ChannelType[],
  wanted: ChannelType | null,
  marks?: ReadonlyMap<ChannelType, ChannelTypeMark | null>,
): ChannelType | null {
  if (wanted !== null && available.includes(wanted)) return wanted;
  const flagged = available.find((t) => (marks?.get(t) ?? null) !== null);
  return flagged ?? available[0] ?? null;
}

/**
 * 1つの種類のマーカーを決める。赤（全録する設定なのに録画していない局）を黄（ドロップかエラー）より優先する
 *
 * @param channels その種類の局
 * @returns マーカー。異常がなければnull
 */
export function typeMark(channels: readonly MarkInput[]): ChannelTypeMark | null {
  if (channels.some((c) => c.timeshiftEnabled && !c.recording)) return 'danger';
  if (channels.some((c) => c.signalToday !== null)) return 'warn';
  return null;
}

/**
 * 種類ごとのマーカーを決める
 *
 * @param channels 局の一覧
 * @returns 種類からマーカーへの対応
 */
export function typeMarks(
  channels: readonly (MarkInput & { type: ChannelType })[],
): Map<ChannelType, ChannelTypeMark | null> {
  return new Map(
    CHANNEL_TYPES.map((t) => [t, typeMark(channels.filter((c) => c.type === t))] as const),
  );
}

/**
 * 異常のある種類のうち、並びで最初のものを返す（ホームのバナーから全録の状態へ移る先）
 *
 * @param channels 局の一覧
 * @returns 種類。異常がなければnull
 */
export function firstAlertType(
  channels: readonly (MarkInput & { type: ChannelType })[],
): ChannelType | null {
  const marks = typeMarks(channels);
  return CHANNEL_TYPES.find((t) => marks.get(t) !== null) ?? null;
}

/**
 * タブに添える文字を作る。その種類で全録している局の数
 *
 * @param count 全録している局の数
 * @returns 「全録2局」。0なら「全録なし」
 */
export function recordingCountText(count: number): string {
  return count > 0 ? `全録${count}局` : '全録なし';
}

/**
 * タブの読み上げを作る。ラベル、数、マーカーの文を並べる。ラベルと数の間は全角の空白
 *
 * @param label タブのラベル
 * @param note ラベルに添える数の文。なければnull
 * @param mark マーカー。なければnull
 * @returns `aria-label`の値
 */
export function tabAriaLabel(
  label: string,
  note: string | null,
  mark: ChannelTypeMark | null,
): string {
  const noteText = note === null ? '' : SPACE + note;
  return label + noteText + (mark === null ? '' : MARK_ANNOUNCE[mark]);
}

/**
 * 全録の状態の、種類を選ぶ移動先を作る
 *
 * @param type 種類。選ばないときはnull
 * @returns `/status`か`/status?type=<種類>`
 */
export function statusHref(type: ChannelType | null): string {
  return type === null ? '/status' : `/status?type=${type}`;
}
