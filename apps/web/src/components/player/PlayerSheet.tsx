/**
 * 狭い画面の再生画面の「その他」のシート（`PlayerSheet`）。
 *
 * 操作部に並べきれない選択（再生する映像、解像度、音声、再生速度、CMを自動でとばす）をまとめて出す。
 *
 * @see docs/design/immersive-mode.md §19
 * @see docs/design/capture.md §7.1
 * @module
 */

'use client';

import { type ReactNode, useEffect, useRef, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { CM_AUTO_SKIP_LABEL } from '../../lib/watch-messages';
import { CheckBoxIcon } from '../PlayerIcons';
import { useImmersiveWatch } from '../immersive/ImmersiveWatch';
import styles from './PlayerSheet.module.css';

/**
 * シートを描く場所：body（全画面の対象は文書の根なので、全画面の間もbodyの中に描ける）。
 *
 * @returns body。サーバーでの描画では使わない
 */
const getSheetHost = (): Element | null => document.body;
const getNoHost = (): Element | null => null;
const subscribeNothing = (): (() => void) => () => undefined;

/** シートの1行の選択肢 */
export interface SheetChoice {
  /** 選択肢の値。`SheetChoices.selected`と比べる */
  value: string;
  /** ボタンに出す名前 */
  label: string;
  /** ボタンの下に添える文（DRの期限など）。なければ省く */
  hint?: string | null | undefined;
}

/** 1行ぶんの選択（操作部のPlayerMenuと同じ形） */
export interface SheetChoices {
  /** 並べる選択肢 */
  items: SheetChoice[];
  /** 選んでいる選択肢の値 */
  selected: string;
  /** 選択肢を押したとき（選んでいるものを押したときは呼ばない） */
  onSelect: (value: string) => void;
  /** 行の下に出す操作（「この解像度を既定にする」）。disabledのときは説明の文として出す */
  footer?: { label: string; disabled?: boolean; onClick: () => void } | undefined;
}

interface Props {
  /** シートを開いているか */
  open: boolean;
  /** 再生する映像（DR／変換済み）。1つしかなければ、その1つを選んでいるボタンとして出す */
  source: SheetChoices;
  /** 解像度。選択肢が1つならnull */
  resolution: SheetChoices | null;
  /** 音声。選べなければnull */
  audio: SheetChoices | null;
  /** 再生速度 */
  speed: SheetChoices;
  /** 「CMを自動でとばす」。区間のない番組ではnull。押してもシートは閉じない（すぐ切り替わり、チェックで分かる） */
  autoSkipCm: { enabled: boolean; onToggle: () => void } | null;
  /**
   * 列に置かない「30秒戻る」（CMの区間のある番組では「前のチャプター」）。スマホの列はキャプチャのボタンに使うため。
   * 押してもシートは閉じない（続けて押せる）
   */
  back: { label: string; icon: ReactNode; onClick: () => void };
  /** シートを閉じる（Esc、背景、「閉じる」、選択肢を押したとき） */
  onClose: () => void;
}

interface Section extends SheetChoices {
  key: string;
  /** 行の見出し（「解像度」「音声」） */
  title: string;
}

/**
 * 狭い画面の「その他」。操作部に並べきれない選択（再生する映像、解像度、音声、再生速度、CMを自動でとばす）を、
 * 下から出るシートに1行ずつ並べる。各行は選択肢のボタンで、押すと切り替わってシートが閉じる。
 * 映像の上ではなく画面の下に出す（スマホの縦の映像は低く、上に開く一覧が収まらないため）。
 * 描く場所はbody（下のタブバーやカードより手前に出すため）。全画面の対象は文書の根なので、
 * 全画面の間もbodyの中に描ける。
 * イマーシブの再生画面では、PCは下の列のボタンの上に開くシート、スマホの縦は下から、
 * 横は右から出る。30秒戻るは中央のボタン・下の列にあるので、行には入れない
 */
export function PlayerSheet({
  open,
  source,
  resolution,
  audio,
  speed,
  autoSkipCm,
  back,
  onClose,
}: Props) {
  const sections: Section[] = [{ key: 'source', title: '再生する映像', ...source }];
  if (resolution !== null) sections.push({ key: 'resolution', title: '解像度', ...resolution });
  if (audio !== null) sections.push({ key: 'audio', title: '音声', ...audio });
  sections.push({ key: 'speed', title: '再生速度', ...speed });

  const closeRef = useRef<HTMLButtonElement>(null);
  const host = useSyncExternalStore(subscribeNothing, getSheetHost, getNoHost);
  const watch = useImmersiveWatch();
  const immersive = watch !== null;

  useEffect(() => {
    if (!open || host === null) return;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open, host, onClose]);

  if (!open || host === null) return null;
  return createPortal(
    <>
      <div
        className={`${styles.backdrop} ${immersive ? styles.immBackdrop : ''}`}
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        className={`${styles.sheet} ${immersive ? styles.immSheet : ''} ${watch?.panel.open === true ? styles.immPanelOpen : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label="その他"
      >
        <div className={styles.handle} />
        <div className={styles.head}>
          <h2 className={styles.title}>その他</h2>
          <button ref={closeRef} type="button" className={styles.close} onClick={onClose}>
            閉じる
          </button>
        </div>
        {sections.map((section) => (
          <div key={section.key} className={styles.row} role="group" aria-label={section.title}>
            <div className={styles.rowTitle}>{section.title}</div>
            <div className={styles.choices}>
              {section.items.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  className={styles.choice}
                  aria-pressed={item.value === section.selected}
                  onClick={() => {
                    onClose();
                    if (item.value !== section.selected) section.onSelect(item.value);
                  }}
                >
                  {item.label}
                  {item.hint === undefined || item.hint === null ? null : (
                    <span className={styles.choiceHint}>{item.hint}</span>
                  )}
                </button>
              ))}
            </div>
            {section.footer === undefined ? null : section.footer.disabled === true ? (
              <p className={styles.note}>{section.footer.label}</p>
            ) : (
              <button
                type="button"
                className={styles.footer}
                onClick={() => {
                  section.footer?.onClick();
                }}
              >
                {section.footer.label}
              </button>
            )}
          </div>
        ))}
        {autoSkipCm === null ? null : (
          <div className={styles.row}>
            <button
              type="button"
              className={styles.check}
              aria-pressed={autoSkipCm.enabled}
              onClick={autoSkipCm.onToggle}
            >
              <CheckBoxIcon checked={autoSkipCm.enabled} />
              {CM_AUTO_SKIP_LABEL}
            </button>
          </div>
        )}
        {immersive ? null : (
          <div className={styles.row}>
            <button type="button" className={styles.check} onClick={back.onClick}>
              {back.icon}
              {back.label}
            </button>
          </div>
        )}
      </div>
    </>,
    host,
  );
}
