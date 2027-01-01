/**
 * 状態ディレクトリ越しに要求を受ける作り物のentrypoint（scan.sh、カードリーダーの確認）のための道具。
 * 本物のentrypointは1本のループで、要求を読む→消す→結果を書く、を1つずつ行う。作り物も同じ順で動かす。
 *
 * @module
 */
import { rename, writeFile } from 'node:fs/promises';

/**
 * 前の回が終わってから次の回を始める繰り返し。`setInterval`に非同期の処理を渡すと、遅い計算機では前の回が
 * 終わる前に次の回が始まり、同じ要求を2回受けたり、遅れた回の「要求を消す」が次の要求を消したりする。
 *
 * @param intervalMs 1回が終わってから次を始めるまでの間隔（ミリ秒）
 * @param tick 1回の処理
 * @returns 繰り返しを止める関数。走っている回は最後まで走る
 */
export function pollSerially(intervalMs: number, tick: () => Promise<void>): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const schedule = () => {
    timer = setTimeout(() => {
      void tick()
        .catch(() => undefined)
        .finally(() => {
          if (!stopped) schedule();
        });
    }, intervalMs);
  };
  schedule();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/**
 * 別名で書いてから名前を変える（本物のentrypointと同じく、読む側に書きかけを見せない）。
 *
 * @param path 書くファイル
 * @param text 中身
 * @returns 名前を変え終わったときに解決する
 */
export async function writeAtomically(path: string, text: string): Promise<void> {
  await writeFile(`${path}.tmp`, text);
  await rename(`${path}.tmp`, path);
}
