/**
 * 本体とは別に置くファイル（チューナーPC、Windows側）の更新の要否の判定。副作用なし。
 *
 * @see docs/design/release-update.md §10、§11
 * @module
 */
import { compareVersions } from './version';

/** 指紋と、そのファイルのバージョン */
export interface ComponentState {
  /** ファイルの指紋（`paths_fingerprint`のSHA-256）。分からなければ空 */
  hash: string;
  /** バージョン（`0.12.0`、`0.12.0-dev+…`）。分からなければ空 */
  version: string;
}

/**
 * 別に置くファイルの更新が必要かを判定する。指紋が違い、置いてある側が本体より新しくないときに必要とする
 * （チューナーPCやWindowsを先に更新した環境で、古くする更新を案内しないため）。
 *
 * @param installed - 置いてあるファイルの指紋とバージョン
 * @param current - 本体（録画サーバー）の指紋とバージョン
 * @returns 更新が必要ならtrue。どちらかの指紋が分からなければfalse
 */
export function componentNeedsUpdate(installed: ComponentState, current: ComponentState): boolean {
  if (installed.hash === '' || current.hash === '' || installed.hash === current.hash) return false;
  return (compareVersions(installed.version, current.version) ?? 0) <= 0;
}
