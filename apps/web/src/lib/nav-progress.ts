/**
 * 画面の移動中の細い線（NavProgress）の出し入れの決まり。DOMに触らない。
 *
 * 始まりはリンクの押下と戻る・進む、終わりはURL（パスとクエリ）の変化。すぐ終わる移動では出さない。
 *
 * @see docs/design/motion.md §2.1
 * @module
 */

/** 押してからこの時間を過ぎても移動が終わらなければ線を出す（すぐ終わる移動でちらつかせない） */
export const NAV_PROGRESS_DELAY_MS = 150;
/**
 * 移動が始まらなかったとき（押下を中で止めたリンクなど）に、線を出したままにしない上限。
 * shortcut: これより遅い移動は途中で線が消える。遅い画面が出てきたら、移動の終わりを別の手段でも受ける
 */
export const NAV_PROGRESS_GIVE_UP_MS = 20_000;

/** クリックのうち、移動かどうかの判定に使う項目（`MouseEvent`の一部） */
export interface ClickLike {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/** リンクのうち、移動かどうかの判定に使う項目（`HTMLAnchorElement`の一部） */
export interface AnchorLike {
  /** 絶対のURL（HTMLAnchorElement.href） */
  href: string;
  target: string;
  hasAttribute(name: string): boolean;
}

/**
 * 押したリンクが、このアプリの中の別の画面（パスかクエリが違う）への移動か判定する
 *
 * @param click 押下の情報
 * @param anchor 押したリンク
 * @param current いまのURL（絶対）
 * @returns 移動ならtrue。修飾キー付き、新しいタブ、ダウンロード、別のオリジン、APIのURL、同じ画面ならfalse
 */
export function isNavigationClick(click: ClickLike, anchor: AnchorLike, current: string): boolean {
  if (click.button !== 0 || click.metaKey || click.ctrlKey || click.shiftKey || click.altKey) {
    return false;
  }
  if ((anchor.target !== '' && anchor.target !== '_self') || anchor.hasAttribute('download')) {
    return false;
  }
  let to: URL;
  let from: URL;
  try {
    to = new URL(anchor.href);
    from = new URL(current);
  } catch {
    return false;
  }
  // APIのURL（ダウンロードなど）は画面が変わらないので終わりを受けられない
  if (to.origin !== from.origin || to.pathname.startsWith('/api/')) return false;
  return to.pathname !== from.pathname || to.search !== from.search;
}

/**
 * 線の出し入れを作る。startで待ち始め、待ち時間を過ぎたら出す。stopで待ちをやめて隠す
 *
 * @param setVisible 線を出す・隠すときに呼ぶ関数
 * @returns startとstop
 */
export function createNavProgress(setVisible: (visible: boolean) => void): {
  start: () => void;
  stop: () => void;
} {
  let show: ReturnType<typeof setTimeout> | undefined;
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    clearTimeout(show);
    clearTimeout(giveUp);
    setVisible(false);
  };
  const start = () => {
    stop();
    show = setTimeout(() => {
      setVisible(true);
    }, NAV_PROGRESS_DELAY_MS);
    giveUp = setTimeout(stop, NAV_PROGRESS_GIVE_UP_MS);
  };
  return { start, stop };
}
