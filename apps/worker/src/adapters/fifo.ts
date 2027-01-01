/**
 * 名前付きパイプ（FIFO）の作成と解放。
 *
 * Nodeにはmkfifoの関数がないので、外部コマンドのmkfifo（POSIXの標準のツール）を呼ぶ。
 * tsreplace 0.22は`-i -`（標準入力）だと、置き換えた映像をPAT（0x0000）と同じPIDへ書いてしまうため、
 * 直接読みの入力はFIFOのファイル名で渡す。
 *
 * @see docs/design/convert-direct.md §3.2
 * @module
 */
import { constants } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { runChecked } from './process/run';

/**
 * FIFOを作る。同じパスに何かあれば先に消す
 *
 * @param path 作るFIFOのパス
 * @throws mkfifoが失敗したとき（{@link runChecked}の例外）
 */
export async function makeFifo(path: string): Promise<void> {
  await rm(path, { force: true });
  await runChecked({ command: 'mkfifo', args: [path] });
}

/**
 * FIFOの書き込み側のopenは、読む側が開くまで待つ。読む側（tsreplace）が開く前に落ちると、書く側が待ち続けるので、
 * こちらから読み専用で一瞬だけ開いて閉じ、書く側を先へ進める（書く側は、続くwriteがEPIPEで失敗して抜ける）
 *
 * @param path 解放するFIFOのパス
 */
export async function releaseFifoWriter(path: string): Promise<void> {
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    await handle.close();
  } catch {
    // FIFOがもうない（片づけ済み）なら、待つ書き手もいない
  }
}
