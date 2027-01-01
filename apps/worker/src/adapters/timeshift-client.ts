/**
 * 全録（mirakc A）を読むクライアントの組み立て。
 *
 * 読むのはmirakc AのHTTP API（外部コマンドは呼ばない）。
 *
 * @see docs/design/timeshift-hot-change.md §4.8
 * @module
 */
import { type MirakcAClient, createMirakcAClient } from '@mirune/shared/mirakc';

/**
 * 全録（mirakc A）を読むクライアントを作る。
 *
 * チューナー別のmirakcの形なら、mirakc Aの状態ディレクトリ（MIRUNE_MIRAKC_A_DIR）のlayout.tsvからチューナー別のmirakcのURLを引き、録画器のあるチューナー別のmirakcへ送る。
 * 状態ディレクトリがない（渡されていない）か、layout.tsvがなければ、baseUrl（MIRAKC_A_URL）だけを読む。
 * 変換・CM検出・放送画質のコピーのジョブは、ペイロードのmirakcABaseUrlと録画器の名前を渡し、実行するときにチューナー別のmirakcを引く
 * （積んでから実行までに局がほかのチューナー別のmirakcへ移っても、読み先を誤らない）。
 *
 * @param baseUrl mirakc AのベースURL（MIRAKC_A_URL）
 * @param stateDir mirakc Aの状態ディレクトリ。省略時は環境変数MIRUNE_MIRAKC_A_DIR。空文字列は指定なしとして扱う
 * @returns 全録を読むクライアント
 */
export function timeshiftClient(
  baseUrl: string,
  stateDir: string | undefined = process.env.MIRUNE_MIRAKC_A_DIR,
): MirakcAClient {
  return createMirakcAClient({
    baseUrl,
    ...(stateDir === undefined || stateDir === '' ? {} : { stateDir }),
  });
}
