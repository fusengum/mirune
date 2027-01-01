/**
 * データ放送が開いている間の、画面上のリモコン（`DataBroadcastRemote`）。
 *
 * 再生画面で使う。キーの一覧は`lib/player-bml.ts`。
 *
 * @see docs/design/playback.md
 * @module
 */

'use client';

import { REMOTE_BUTTONS } from '../../lib/player-bml';
import styles from './DataBroadcastRemote.module.css';

type RemoteButton = (typeof REMOTE_BUTTONS)[number];

interface Props {
  /** キーをBMLに渡す */
  onKey: (key: string) => void;
  /** データ放送を閉じる（dボタンと同じ） */
  onClose: () => void;
  /**
   * 形。`handset`は縦長のリモコン（PCの再生画面の右の列）、`bar`は横一列
   * （1列の幅の映像の下、全画面とイマーシブで映像に重ねる）
   */
  shape?: 'handset' | 'bar';
  /** 置く場所のclass（全画面では映像に重ねる。`Player.module.css`の`.remoteOverlay`） */
  className?: string | undefined;
}

/**
 * データ放送が開いている間に出すリモコン。スマホなど、キーボードのない端末のため
 * （PCではキーボードの矢印・Enter・Backspace・色の頭文字でも操作できる）。
 * 全画面では面の下が見えないので、操作部が出ている間だけ操作部の上に重ねる
 *
 * @param props リモコンの設定
 * @param props.onKey キーをBMLに渡す
 * @param props.onClose データ放送を閉じる
 * @param props.shape 形
 * @param props.className 置く場所のclass
 * @returns リモコン
 */
export function DataBroadcastRemote({ onKey, onClose, shape = 'bar', className }: Props) {
  const keyButton = (button: RemoteButton, extra?: string) => (
    <button
      key={button.key}
      type="button"
      className={`${styles.key} ${button.tone === undefined ? '' : styles[button.tone]} ${extra ?? ''}`}
      aria-label={button.aria}
      onClick={() => {
        onKey(button.key);
      }}
    >
      {button.label}
    </button>
  );
  const closeButton = (
    <button type="button" className={`${styles.key} ${styles.close}`} onClick={onClose}>
      閉じる
    </button>
  );

  if (shape === 'bar') {
    return (
      <div
        className={`${styles.remote} ${className ?? ''}`}
        role="group"
        aria-label="データ放送の操作"
      >
        {REMOTE_BUTTONS.map((button) => keyButton(button))}
        {closeButton}
      </div>
    );
  }

  // テレビのリモコンと同じ並び：上の端に閉じる（電源ボタンの位置）、色ボタン、十字キー（中央が決定）、戻る
  const colors = REMOTE_BUTTONS.filter((button) => button.tone !== undefined);
  const pad = (key: string, area?: string) => {
    const button = REMOTE_BUTTONS.find((b) => b.key === key);
    return button === undefined ? null : keyButton(button, `${styles.padKey} ${area ?? ''}`);
  };
  return (
    <div
      className={`${styles.handset} ${className ?? ''}`}
      role="group"
      aria-label="データ放送の操作"
    >
      <div className={styles.top}>{closeButton}</div>
      <div className={styles.colors}>{colors.map((button) => keyButton(button))}</div>
      <div className={styles.pad}>
        {pad('ArrowUp', styles.up)}
        {pad('ArrowLeft', styles.left)}
        {pad('Enter', styles.enter)}
        {pad('ArrowRight', styles.right)}
        {pad('ArrowDown', styles.down)}
      </div>
      <div className={styles.row}>{pad('Backspace')}</div>
    </div>
  );
}
