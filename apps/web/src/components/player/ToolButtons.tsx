/**
 * 再生画面のキャプチャ・字幕・データ放送の3つのボタン（`ToolButtons`）。
 *
 * @see docs/design/capture.md §7.1
 * @module
 */

import styles from '../Player.module.css';
import { CameraIcon } from '../PlayerIcons';

/** `ToolButtons`のprops */
export interface ToolButtonsProps {
  /** この場面のキャプチャ。busyの間は押せない */
  capture: { busy: boolean; onCapture: () => void };
  /** 字幕の表示の切り替え。この番組に字幕がなければnull */
  captions: { enabled: boolean; onToggle: () => void } | null;
  /** データ放送（d）。この番組にデータ放送がなければnull */
  dataBroadcast: { open: boolean; onToggle: () => void } | null;
  /** 操作部が出ているか（隠れている間はキーボードの順に入れない） */
  visible: boolean;
}

/**
 * キャプチャ・字幕・データ放送の3つのボタン。操作部の列（PC）と、イマーシブの再生画面の上の右（スマホ）で同じものを使う。
 * 呼び出し側の列の中に並ぶよう、自身は枠を持たない
 */
export function ToolButtons({ capture, captions, dataBroadcast, visible }: ToolButtonsProps) {
  return (
    <>
      <button
        type="button"
        className={`${styles.iconButton} ${styles.toolButton}`}
        onClick={capture.busy ? undefined : capture.onCapture}
        aria-label={capture.busy ? 'キャプチャ中です' : 'この場面をキャプチャ'}
        aria-disabled={capture.busy}
        title="この場面をキャプチャ"
        tabIndex={visible ? 0 : -1}
      >
        <CameraIcon />
      </button>
      {captions === null ? null : (
        <button
          type="button"
          className={`${styles.iconButton} ${styles.textButton} ${styles.toolButton}`}
          onClick={captions.onToggle}
          aria-label={captions.enabled ? '字幕を非表示にする' : '字幕を表示する'}
          aria-pressed={captions.enabled}
          title={captions.enabled ? '字幕を非表示にする（C）' : '字幕を表示する（C）'}
          tabIndex={visible ? 0 : -1}
        >
          字幕
        </button>
      )}
      {dataBroadcast === null ? null : (
        <button
          type="button"
          className={`${styles.iconButton} ${styles.textButton} ${styles.toolButton}`}
          onClick={dataBroadcast.onToggle}
          aria-label={dataBroadcast.open ? 'データ放送を閉じる' : 'データ放送を開く'}
          aria-pressed={dataBroadcast.open}
          title={dataBroadcast.open ? 'データ放送を閉じる（D）' : 'データ放送を開く（D）'}
          tabIndex={visible ? 0 : -1}
        >
          d
        </button>
      )}
    </>
  );
}
