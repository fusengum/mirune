/**
 * 再生の解像度。
 *
 * プレーヤーで選択した解像度のみを変換する。複数の解像度を同時に作る方式や自動の切り替えは使わない。
 * 選択肢は「元の映像の高さ以下」から作る。地デジ・BSは元が1080なので1080p・720p・480pになる。
 * 元の映像と同じ解像度は「元の解像度」で、変換せずに流す（変換済みの番組は`-c copy`）。
 *
 * @see docs/design/playback.md §6.3
 * @module
 */

/** 再生の解像度。高い順で、この順がプレーヤーの選択肢の並びになる */
export const resolutions = ['1080p', '720p', '480p'] as const;
/** 再生の解像度 */
export type Resolution = (typeof resolutions)[number];

/** 利用者が選択していないときの解像度。元の解像度が低ければ、そちらに丸められる */
export const DEFAULT_RESOLUTION: Resolution = '1080p';

/** 元の映像の高さがわからないときに置く値（地デジ・BSは1080） */
export const DEFAULT_SOURCE_HEIGHT = 1080;

/**
 * 値が再生の解像度か判定する。
 *
 * @param value 判定する値
 * @returns 解像度ならtrue
 */
export const isResolution = (value: unknown): value is Resolution =>
  typeof value === 'string' && (resolutions as readonly string[]).includes(value);

const HEIGHTS: Record<Resolution, number> = {
  '1080p': 1080,
  '720p': 720,
  '480p': 480,
};

/**
 * 解像度の映像の高さを返す。
 *
 * @param resolution 解像度
 * @returns 映像の高さ（ピクセル）
 */
export const resolutionHeight = (resolution: Resolution): number => HEIGHTS[resolution];

/**
 * 解像度の見出しを返す。画面にそのまま出す。
 *
 * @param resolution 解像度
 * @returns 見出しの文字列
 */
export const resolutionLabel = (resolution: Resolution): string => resolution;

/**
 * 元の映像の高さ以下の解像度（高い順）を返す。元より低い映像（SDなど）でも、最も低い1つは残す。
 *
 * @param sourceHeight 元の映像の高さ（ピクセル）
 * @returns 選べる解像度
 */
export function availableResolutions(sourceHeight: number): Resolution[] {
  const list = resolutions.filter((r) => HEIGHTS[r] <= sourceHeight);
  const lowest = resolutions[resolutions.length - 1] ?? '480p';
  return list.length > 0 ? list : [lowest];
}

/**
 * 元の解像度（選択肢のうち最も高いもの）を返す。これを選択すると変換せずに流す。
 *
 * @param sourceHeight 元の映像の高さ（ピクセル）
 * @returns 元の解像度
 */
export function nativeResolution(sourceHeight: number): Resolution {
  return availableResolutions(sourceHeight)[0] ?? DEFAULT_RESOLUTION;
}

/**
 * 選びたい解像度を、元の映像で選べるものに丸める。元より高ければ元の解像度、
 * 元の解像度と選択肢の間（480pと720pのあいだなど）なら、その下の最も近いもの。
 *
 * @param wanted 選びたい解像度
 * @param sourceHeight 元の映像の高さ（ピクセル）
 * @returns 選べる解像度
 */
export function clampResolution(wanted: Resolution, sourceHeight: number): Resolution {
  const options = availableResolutions(sourceHeight);
  return (
    options.find((r) => HEIGHTS[r] <= HEIGHTS[wanted]) ?? options[options.length - 1] ?? wanted
  );
}

/**
 * 変換せずに流す解像度か判定する（元の映像の解像度のとき）。
 *
 * @param resolution 解像度
 * @param sourceHeight 元の映像の高さ（ピクセル）
 * @returns 元の解像度ならtrue
 */
export const isNativeResolution = (resolution: Resolution, sourceHeight: number): boolean =>
  resolution === nativeResolution(sourceHeight);

/**
 * `1080i`・`720p`のような放送の映像の解像度から高さを読む。
 *
 * @param videoResolution 放送の映像の解像度
 * @returns 映像の高さ（ピクセル）。読めなければ{@link DEFAULT_SOURCE_HEIGHT}
 */
export function sourceHeightOf(videoResolution: string | null | undefined): number {
  const match = /^(\d{3,4})[ip]$/.exec(videoResolution ?? '');
  const height = match?.[1] === undefined ? Number.NaN : Number(match[1]);
  return Number.isFinite(height) && height >= 240 && height <= 4320
    ? height
    : DEFAULT_SOURCE_HEIGHT;
}

/**
 * 変換後の大きさ（16:9）。元の解像度（変換しない）はnull。
 * 放送は1440×1080（表示は16:9）か1920×1080で、低い解像度は16:9の大きさにする。
 *
 * @param resolution 変換後の解像度
 * @param sourceHeight 元の映像の高さ（ピクセル）
 * @returns 変換後の幅と高さ（ピクセル）。変換しないときはnull
 */
export function scaledSize(
  resolution: Resolution,
  sourceHeight: number = DEFAULT_SOURCE_HEIGHT,
): { width: number; height: number } | null {
  if (isNativeResolution(resolution, sourceHeight)) return null;
  const height = HEIGHTS[resolution];
  return { width: Math.round((height * 16) / 9 / 2) * 2, height };
}

/**
 * 選びたい解像度に最も近い、選べるもの（それ以下で最も高いもの。なければ選べるうち最も低いもの）を返す。
 *
 * @param wanted 選びたい解像度
 * @param selectable 選べる解像度（高い順）
 * @returns 選ぶ解像度
 */
export function pickResolution(wanted: Resolution, selectable: readonly Resolution[]): Resolution {
  return (
    selectable.find((r) => HEIGHTS[r] <= HEIGHTS[wanted]) ??
    selectable[selectable.length - 1] ??
    wanted
  );
}
