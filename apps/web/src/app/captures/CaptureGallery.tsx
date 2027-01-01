/**
 * `/captures`（キャプチャ）の一覧と、1枚を開く画面。
 *
 * @module
 */
'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/settings/ConfirmDialog';
import {
  CAPTURE_CAPTIONS_BADGE,
  CAPTURE_CLOSE,
  CAPTURE_DELETE,
  CAPTURE_DELETE_CANCEL,
  CAPTURE_DELETE_CONFIRM,
  CAPTURE_DELETE_CONFIRM_TITLE,
  CAPTURE_DELETE_FAILED,
  CAPTURE_DOWNLOAD,
  CAPTURE_GONE,
  CAPTURE_NEXT,
  CAPTURE_PLAY,
  CAPTURE_PREV,
  CAPTURES_TITLE,
  capturePlayHref,
} from '../../lib/capture-messages';
import styles from './page.module.css';

/** 画面に出す1枚（日付や秒は整形済み） */
export interface CaptureView {
  /** キャプチャのID。画像のAPI（`/api/captures/{id}/image`）のパスに使う */
  id: number;
  title: string;
  /** 局と放送日時 */
  aired: string;
  /** 場面の時刻 */
  scene: string;
  /** 場面の位置（番組の先頭からの秒）。「再生」の開始位置に使う */
  lineSec: number;
  /** 字幕を重ねた画像か */
  withCaptions: boolean;
  /** 「再生」で開く番組のID。録画が削除済みならnull（再生できない） */
  playMediaId: number | null;
}

interface Group {
  key: string;
  label: string;
  items: CaptureView[];
}

const imageUrl = (id: number) => `/api/captures/${id}/image`;

/** 前・次の矢印のアイコン */
function Arrow({ dir }: { dir: 'prev' | 'next' }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={dir === 'prev' ? 'M15 5l-7 7 7 7' : 'M9 5l7 7-7 7'} />
    </svg>
  );
}

/** キャプチャを日付ごとに並べ、押した1枚を拡大して、再生・ダウンロード・削除を行う（キーボードの左右・Escにも対応） */
export function CaptureGallery({ groups }: { groups: Group[] }) {
  const router = useRouter();
  const flat = groups.flatMap((group) => group.items);
  const [openId, setOpenId] = useState<number | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);

  const index = flat.findIndex((item) => item.id === openId);
  const current = index >= 0 ? flat[index] : undefined;
  const prev = index > 0 ? flat[index - 1] : undefined;
  const next = index >= 0 ? flat[index + 1] : undefined;
  const isOpen = current !== undefined;

  function close() {
    setOpenId(null);
    setConfirming(false);
    setError(false);
  }
  function go(item: CaptureView | undefined) {
    if (item === undefined) return;
    setOpenId(item.id);
    setError(false);
  }

  useEffect(() => {
    if (!isOpen) return;
    cardRef.current?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = overflow;
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || confirming) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
      else if (event.key === 'ArrowLeft') go(prev);
      else if (event.key === 'ArrowRight') go(next);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [isOpen, confirming, prev, next]);

  async function remove(id: number) {
    setBusy(true);
    try {
      const res = await fetch(`/api/captures/${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(String(res.status));
      setConfirming(false);
      close();
      router.refresh();
    } catch {
      setConfirming(false);
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {groups.map((group) => (
        <section key={group.key}>
          <h2 className={styles.day}>{group.label}</h2>
          <ul className={styles.grid}>
            {group.items.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  className={styles.tile}
                  onClick={() => {
                    setOpenId(item.id);
                  }}
                >
                  <span className={styles.pic}>
                    {/* eslint-disable-next-line @next/next/no-img-element -- 認証付きの自前のAPIの絵 */}
                    <img src={imageUrl(item.id)} alt="" loading="lazy" />
                    {item.withCaptions && (
                      <span className={styles.badge}>{CAPTURE_CAPTIONS_BADGE}</span>
                    )}
                  </span>
                  <span className={styles.tileTitle}>{item.title}</span>
                  <span className={styles.tileMeta}>
                    {item.aired}
                    <span className={styles.scene}>
                      <span className={styles.sep}>・</span>
                      {item.scene}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}

      {current !== undefined && (
        <div
          className={styles.overlay}
          onClick={(event) => {
            if (event.target === event.currentTarget) close();
          }}
        >
          <div
            ref={cardRef}
            tabIndex={-1}
            className={styles.card}
            role="dialog"
            aria-modal="true"
            aria-label={current.title}
          >
            <div className={styles.head}>
              <b className={styles.headTitle}>{CAPTURES_TITLE}</b>
              <button type="button" className={styles.btn} onClick={close}>
                {CAPTURE_CLOSE}
              </button>
            </div>
            <div className={styles.pic}>
              {/* eslint-disable-next-line @next/next/no-img-element -- 認証付きの自前のAPIの絵 */}
              <img src={imageUrl(current.id)} alt={`${current.title} ${current.scene}`} />
              <button
                type="button"
                className={`${styles.arrow} ${styles.prev}`}
                aria-label={CAPTURE_PREV}
                disabled={prev === undefined}
                onClick={() => {
                  go(prev);
                }}
              >
                <Arrow dir="prev" />
              </button>
              <button
                type="button"
                className={`${styles.arrow} ${styles.next}`}
                aria-label={CAPTURE_NEXT}
                disabled={next === undefined}
                onClick={() => {
                  go(next);
                }}
              >
                <Arrow dir="next" />
              </button>
            </div>
            <div className={styles.info}>
              <h2 className={styles.vtitle}>{current.title}</h2>
              <p className={styles.vmeta}>
                {current.aired}・{current.scene}
                {current.withCaptions && (
                  <span className={styles.badge}>{CAPTURE_CAPTIONS_BADGE}</span>
                )}
              </p>
              {error && (
                <p className={styles.error} role="alert">
                  {CAPTURE_DELETE_FAILED}
                </p>
              )}
              <div className={styles.acts}>
                {current.playMediaId === null ? (
                  <p className={styles.note}>{CAPTURE_GONE}</p>
                ) : (
                  <Link
                    href={capturePlayHref(current.playMediaId, current.lineSec)}
                    className={`${styles.btn} ${styles.btnPrimary}`}
                  >
                    {CAPTURE_PLAY}
                  </Link>
                )}
                <a href={`${imageUrl(current.id)}?download=1`} download className={styles.btn}>
                  {CAPTURE_DOWNLOAD}
                </a>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnDanger}`}
                  onClick={() => {
                    setConfirming(true);
                  }}
                >
                  {CAPTURE_DELETE}
                </button>
                <span className={styles.grow} />
                <button
                  type="button"
                  className={`${styles.btn} ${styles.closeInActs}`}
                  onClick={close}
                >
                  {CAPTURE_CLOSE}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirming && current !== undefined}
        title={CAPTURE_DELETE_CONFIRM_TITLE}
        lines={[]}
        confirmLabel={CAPTURE_DELETE_CONFIRM}
        cancelLabel={CAPTURE_DELETE_CANCEL}
        danger
        busy={busy}
        onConfirm={() => {
          if (current !== undefined) void remove(current.id);
        }}
        onCancel={() => {
          setConfirming(false);
        }}
      />
    </>
  );
}
