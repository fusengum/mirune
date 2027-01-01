/**
 * ロゴを作る手順2の、範囲を選ぶ前の場面の表示。
 *
 * @see docs/design/cm-detection.md §4.15
 * @module
 */
import type { CmLogoDetail } from '../../../lib/cm-skip';
import { logoFileUrl } from '../../../lib/cm-skip-flow';
import {
  FRAMES_WAIT_TEXT,
  NEXT_FRAME_WAIT_TEXT,
  USE_FRAME_LABEL,
  frameAlt,
  frameCaption,
} from '../../../lib/cm-skip-messages';
import styles from './CmSkip.module.css';

type Frames = NonNullable<CmLogoDetail['frames']>;

/**
 * 範囲を選ぶ元の場面（1枚）を大きく表示する。押すと次の手順へ進む（下の「この場面で範囲を選ぶ」と同じ）。
 * 用意しているあいだ（数秒）は、灰色の枠か前の場面を薄くして、短い待ちのマーカーを重ねる。
 */
export function LogoFramePicker({
  logoId,
  frames,
  waiting,
  onPick,
}: {
  /** ロゴのID */
  logoId: number;
  /** 用意した場面の一覧。まだなければ`null` */
  frames: Frames | null;
  /** `true`のあいだは場面を用意している最中で、押せない */
  waiting: boolean;
  /** 場面を選んだときに、その場面の番号で呼ばれる */
  onPick: (index: number) => void;
}) {
  const item = frames?.items[0];
  if (item === undefined) {
    return (
      <div className={styles.frameStage} data-waiting="true">
        <div className={styles.frameView}>
          <span className={styles.framePlaceholder} aria-hidden="true" />
          <WaitBadge text={FRAMES_WAIT_TEXT} />
        </div>
        <span className={styles.frameCaption} aria-hidden="true">
          {' '}
        </span>
      </div>
    );
  }
  return (
    <div className={styles.frameStage} data-waiting={waiting}>
      <div className={styles.frameView}>
        <button
          type="button"
          className={styles.frameButton}
          disabled={waiting}
          // キーボードでは下の「この場面で範囲を選ぶ」を使う（同じ操作が2つ並ばないように）
          tabIndex={-1}
          aria-label={USE_FRAME_LABEL}
          onClick={() => {
            onPick(item.index);
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- 認証つきの口から配る画像 */}
          <img
            key={item.file}
            className={styles.frameImage}
            src={logoFileUrl(logoId, item.file)}
            alt={frameAlt(item.sec)}
          />
        </button>
        {waiting ? <WaitBadge text={NEXT_FRAME_WAIT_TEXT} /> : null}
      </div>
      <span className={styles.frameCaption}>{frameCaption(item.sec)}</span>
    </div>
  );
}

/** 場面の用意を待っているあいだのスピナーと文を表示する */
function WaitBadge({
  text,
}: {
  /** 待っている理由の文 */
  text: string;
}) {
  return (
    <span className={styles.frameWait} role="status">
      <span className={styles.frameSpinner} aria-hidden="true" />
      {text}
    </span>
  );
}
