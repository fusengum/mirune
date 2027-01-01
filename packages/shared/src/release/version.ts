/**
 * バージョンの比較（`vMAJOR.MINOR.PATCH`のタグと、表示用のバージョン）。副作用なし。画面からも使用できる。
 *
 * @see docs/design/release-update.md §5.1
 * @module
 */

/** 表示用のバージョンの形。`-dev+…`は、元のバージョンの後ろに付く */
const VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.+-]+)?$/;
/** リリースのタグの形。先行版（`-rc.1`など）は含めない */
const TAG_PATTERN = /^v(\d+)\.(\d+)\.(\d+)$/;

/**
 * リリースのタグが`vX.Y.Z`の形なら、`X.Y.Z`を取り出す。
 *
 * @param tag - タグの名前
 * @returns `X.Y.Z`。形が違えば`null`（先行版などを含む）
 */
export function versionOfTag(tag: string): string | null {
  return TAG_PATTERN.test(tag) ? tag.slice(1) : null;
}

/**
 * バージョンの数の並びを取り出す。
 *
 * @param version - バージョン
 * @returns 数の並び。形が違えば`null`
 */
function parts(version: string): [number, number, number] | null {
  const m = VERSION_PATTERN.exec(version);
  return m === null ? null : [Number(m[1]), Number(m[2]), Number(m[3])];
}

/**
 * 2つのバージョンを比べる。`-dev+…`などの後ろの部分は無視して、元のバージョンとして比べる。
 *
 * @param a - 1つ目
 * @param b - 2つ目
 * @returns `a`が新しければ正、同じなら0、古ければ負。どちらかの形が違って比べられなければ`null`
 */
export function compareVersions(a: string, b: string): number | null {
  const x = parts(a);
  const y = parts(b);
  if (x === null || y === null) return null;
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/**
 * 新しいバージョンがあるか判定する。
 *
 * @param latest - 取得元の最新のバージョン。なければ`null`
 * @param current - 使用しているバージョン
 * @returns 最新のほうが新しければtrue。比べられなければfalse
 */
export function isNewerVersion(latest: string | null | undefined, current: string): boolean {
  if (latest === null || latest === undefined) return false;
  return (compareVersions(latest, current) ?? 0) > 0;
}

/**
 * 画面から更新できる古さかを判定する（目録の`minUpdateFrom`）。
 *
 * @param current - 使用しているバージョン
 * @param manifest - 更新先の目録
 * @param manifest.minUpdateFrom - 画面から更新できる最も古いバージョン
 * @returns `current`が`minUpdateFrom`以上ならtrue。比べられなければfalse
 */
export function isUpdatable(current: string, manifest: { minUpdateFrom: string }): boolean {
  const diff = compareVersions(current, manifest.minUpdateFrom);
  return diff !== null && diff >= 0;
}
