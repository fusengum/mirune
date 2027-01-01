/**
 * 状態の変化で弾む動きをやり直すためのフック。
 *
 * @module
 */
import { useState } from 'react';

/**
 * 値が変わるたびに増える番号（最初は0）。マーカーの`key`に渡して作り直し、弾む動きをやり直す。
 * 最初の描画では0のままなので、ページを開いたときに状態が付いていても弾まない
 *
 * @param value - 変化を見る値
 * @returns 値が変わるたびに増える番号
 */
export function usePopKey(value: boolean): number {
  const [previous, setPrevious] = useState(value);
  const [key, setKey] = useState(0);
  if (previous !== value) {
    setPrevious(value);
    setKey(key + 1);
  }
  return key;
}
