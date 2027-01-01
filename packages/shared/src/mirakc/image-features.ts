/**
 * mirakcのイメージが使える受信のツールのマーカー。
 *
 * entrypoint（deploy/mirakc/lib.shのwrite_image_features）が、起動のたびに状態ディレクトリのimage-featuresへ1行1つで書く。
 * 反映は動いているコンテナの中で設定を読み直すだけで、イメージは入れ替わらない。更新で全録の作り直しを断ったとき、
 * 古いイメージ（mirune-tuneとrecisdbがない）のコンテナに、mirune-tuneを使う設定を反映すると、受信できなくなる。
 * そこで、設定を作る側と反映する側は、このマーカーにないのにmirune-tuneを使う設定を、作らない・反映しない。
 * マーカーのファイルがない（古いイメージ）ときは、使えないものとみなす。
 *
 * @see docs/design/isdb-scanner.md §6
 * @module
 */

/** イメージの機能を書くファイルの名前（状態ディレクトリの中） */
export const IMAGE_FEATURES_FILE = 'image-features';
/** mirune-tuneとrecisdbが使えることを示す機能の名前 */
export const IMAGE_FEATURE_MIRUNE_TUNE = 'mirune-tune';

/** 画面と更新コマンドに出す文。全録を作り直すと切り替わる */
export const MIRUNE_TUNE_IMAGE_NOTICE =
  '現在の全録は、新しい受信の方法にまだ対応していません。全録を作成し直すと、新しい受信の方法に切り替わります（更新コマンドで--include-recordingを指定します）。';

/**
 * image-featuresファイルの中身を、機能の名前の集合にする
 *
 * @param text ファイルの中身（1行1つ）。ファイルがなければnull
 * @returns 機能の名前の集合（空行は除く）。nullなら空
 */
export function parseImageFeatures(text: string | null): ReadonlySet<string> {
  return new Set(
    (text ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== ''),
  );
}

/**
 * 設定（yaml）の受信コマンドがmirune-tuneを使うか
 *
 * @param yaml mirakcの設定の文字列
 * @returns mirune-tuneを使うならtrue
 */
export const usesMiruneTune = (yaml: string): boolean => /(^|[\s"'])mirune-tune\s/m.test(yaml);
