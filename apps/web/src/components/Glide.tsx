/**
 * 選択の背景が滑る動きと、つながる遷移の部品。通常の表示とイマーシブで共通に使う。
 *
 * 動きは`styles/motion.css`の`*.glide`・`*.morph`で決まる（時間はトークン。動きを減らす設定では0になる）。
 * 名前は画面に同時に1つ（重なるとブラウザが遷移を取り消す）。View Transitionsのないブラウザでは、動かずに切り替わる。
 *
 * @see docs/design/immersive-mode.md §1
 * @see docs/design/motion.md §7.1
 * @module
 */

import { type ReactNode, ViewTransition } from 'react';

/**
 * 画面の移動のとき、遷移元の同じ名前の要素から、位置と大きさを`--motion-glide`で滑らせる
 * （選んでいる項目の下線など）
 */
export function Glide({
  name,
  children,
}: {
  /** 遷移の名前。画面に同時に1つだけ使用する */
  name: string;
  /** 滑らせる要素 */
  children: ReactNode;
}) {
  return (
    <ViewTransition name={name} share="glide" default="none">
      {children}
    </ViewTransition>
  );
}

/**
 * 選んでいる項目の背景。選んでいる項目の中に1つだけ置く。色は親が`--glide-bg`に決める（`styles/motion.css`の`.glide`）
 */
export function GlideBackground({
  name,
}: {
  /** 遷移の名前。画面に同時に1つだけ使用する */
  name: string;
}) {
  return (
    <Glide name={name}>
      <span className="glide" aria-hidden="true" />
    </Glide>
  );
}

/** つながる遷移の共有の要素（同じ`name`の要素が遷移元と遷移先にあると、位置と大きさへ変化する。名前は`lib/morph-names.ts`） */
export function Morph({
  name,
  children,
}: {
  /** 遷移の名前（`lib/morph-names.ts`）。`null`なら名前を付けず、広がらずに切り替わる */
  name: string | null;
  /** 広がって切り替わる要素 */
  children: ReactNode;
}) {
  // nullは名前を付けない（広がらずに切り替わる）
  if (name === null) return children;
  return (
    <ViewTransition name={name} share="morph" default="none">
      {children}
    </ViewTransition>
  );
}
