/**
 * 大きなコピーで、録画のディスクを使い切らないための速さの抑え方（Transform）。
 *
 * ioniceはioスケジューラによって効かず（none、仮想ディスク）、書き込みはカーネルが後でまとめて書くので届かない。
 * 外部コマンドは呼ばない。
 *
 * @see docs/design/recording-stability.md §10
 * @module
 */
import { Transform } from 'node:stream';

/**
 * CMの位置を調べるためのコピーで休む割合。読み書きにかかった時間と同じだけ休む（ディスクを半分まで使う）。
 * 急がないうえ、同じディスクから読んで書くことが多いため
 */
export const ANALYSIS_COPY_REST = 1;
/** DRのコピー（残す、DRのまま保存）で休む割合。かかった時間の4分の1だけ休む。録画の増える速さに遅れないことを優先する */
export const DR_COPY_REST = 0.25;

/** 1回に休む上限（ミリ秒）。ディスクが長く詰まったあとに、止まりすぎない */
const MAX_REST_MS = 1_000;
/** 休む分がこれだけたまったら休む（ミリ秒） */
const MIN_REST_MS = 10;

/**
 * チャンクごとに、前のチャンクからここに来るまで（＝読み書き）にかかった時間のrest倍だけ休む。速さを数字で決めないので、HDDでもNVMeでも、
 * そのディスクの速さなりに譲る。ほかの読み書きで混むほど1つのチャンクに時間がかかり、長く休む
 *
 * @param rest かかった時間に対して休む割合（{@link ANALYSIS_COPY_REST}、{@link DR_COPY_REST}）
 * @returns 休みを挟んで通すTransform
 */
export function yielding(rest: number): Transform {
  let last = performance.now();
  // 1つのチャンクにかかる時間は1ミリ秒に満たないことが多いので、休む分をためてからまとめて休む
  let owed = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      owed = Math.min(MAX_REST_MS, owed + (performance.now() - last) * rest);
      const pass = () => {
        last = performance.now();
        callback(null, chunk);
      };
      if (owed < MIN_REST_MS) {
        pass();
        return;
      }
      const wait = owed;
      owed = 0;
      setTimeout(pass, wait);
    },
  });
}

/** 止まっていた分を取り戻して先へ進める上限（ミリ秒）。止まったあとに、上限を超える速さで一気に進まない */
const MAX_CATCH_UP_MS = 1_000;

/**
 * 決めた速さより先に進まないよう、チャンクごとに待つ（カードリーダーの応答の速さに合わせるときなど）。
 *
 * 遅れ（読み書きが詰まった、止めていた）を取り戻すのは{@link MAX_CATCH_UP_MS}の分までにする。遅れの全部を取り戻すと、
 * 止まっていた間の分を、上限を超える速さで一気に読み書きして、録画のディスクと取り合う。
 *
 * @param bytesPerSec 通す速さの上限（バイト/秒）
 * @param onBytes 通した累計のバイト数を受ける関数
 * @returns 速さを抑えて通すTransform
 */
export function paced(bytesPerSec: number, onBytes?: (bytes: number) => void): Transform {
  let startedAt = Date.now();
  let sent = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      sent += chunk.length;
      onBytes?.(sent);
      let wait = startedAt + (sent / bytesPerSec) * 1000 - Date.now();
      if (wait < -MAX_CATCH_UP_MS) {
        // 取り戻せる分を超えた遅れは捨てる（起点を今に寄せる）
        startedAt += -MAX_CATCH_UP_MS - wait;
        wait = -MAX_CATCH_UP_MS;
      }
      if (wait > 0)
        setTimeout(() => {
          callback(null, chunk);
        }, wait);
      else callback(null, chunk);
    },
  });
}
