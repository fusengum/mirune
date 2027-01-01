/**
 * キーを受けた要素の読み取り（`keyTargetOf`）。DOMに触る部分のみで、判定は`lib/player-keys.ts`。
 *
 * @see docs/design/playback.md
 * @module
 */

import { type KeyTargetInfo, type KeyTargetKind, classifyKeyTarget } from '../../lib/player-keys';

/** メニュー・ダイアログ・リストの中（矢印はその中の移動に使うので、プレーヤーは奪わない） */
const POPUP_SELECTOR = '[role="menu"], [role="dialog"], [role="alertdialog"], [role="listbox"]';

/**
 * キーを受けた要素を読み取り、プレーヤーのキー操作の対象の種類を返す。
 *
 * @param target キーを受けたイベントの対象
 * @param root プレーヤーの根の要素。まだなければnull
 * @returns キー操作の対象の種類
 */
export function keyTargetOf(target: EventTarget | null, root: Element | null): KeyTargetKind {
  if (!(target instanceof Element)) return classifyKeyTarget(null);
  const info: KeyTargetInfo = {
    tag: target.tagName.toUpperCase(),
    type: target instanceof HTMLInputElement ? target.type : null,
    editable: target instanceof HTMLElement && target.isContentEditable,
    inPopup: target.closest(POPUP_SELECTOR) !== null,
    inPlayer: root?.contains(target) === true,
    isVolume: target instanceof HTMLElement && target.hasAttribute('data-volume'),
  };
  return classifyKeyTarget(info);
}
