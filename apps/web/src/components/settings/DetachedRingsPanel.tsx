/**
 * 全録から外した局のDR（放送画質）の一覧と、今すぐ削除するボタン。設定の「保存先と自動削除」で使用する。
 *
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { formatBytes, formatStart } from '../../lib/format';
import {
  PURGE_CONFIRM_ALL_TEXT,
  PURGE_REQUESTED_TEXT,
  SAVE_FAILED_TEXT,
  detachedExpiryText,
  purgeConfirmText,
  purgeWaitingText,
} from '../../lib/settings-messages';
import { ConfirmDialog } from './ConfirmDialog';
import styles from './Settings.module.css';

/** 項目のあいだの全角の空白 */
const GAP = '\u3000';

/** 全録から外した局1つぶんのDR（放送画質） */
export interface DetachedRingItem {
  /** 局のID */
  channelId: number;
  /** 局名 */
  channelName: string;
  /** 放送のサービスID */
  serviceId: number;
  /** 再生できる番組の本数 */
  programs: number;
  /** 残っているDR（放送画質）の合計の大きさ（バイト） */
  bytes: number;
  /** 全録から外した時刻。不明ならnull */
  detachedAt: Date | null;
  /** 自動で削除する時刻。決まっていなければnull */
  expiresAt: Date | null;
  /** 変換・残す処理を待っている番組の数。待っている間は削除できない */
  waiting: { convert: number; copy: number };
}

/**
 * 全録から外した局のDR（放送画質）。残っている分と削除する時期を出し、
 * 今すぐ削除できる（取り消せないので確認を出す）。削除は録画サーバーが行い、ここは依頼のみ。
 * 変換・残す処理を待っている番組がある局は、済むまで削除のボタンを押せない（サーバーも受け付けない）。
 */
export function DetachedRingsPanel({
  rings,
}: {
  /** 全録から外した局ごとの残り */
  rings: readonly DetachedRingItem[];
}) {
  const router = useRouter();
  const [target, setTarget] = useState<{ serviceId: number | null; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);
  const allWaitingText = purgeWaitingText({
    convert: rings.reduce((sum, ring) => sum + ring.waiting.convert, 0),
    copy: rings.reduce((sum, ring) => sum + ring.waiting.copy, 0),
  });

  const purge = async (serviceId: number | null) => {
    setTarget(null);
    setBusy(true);
    setResult(null);
    try {
      const response = await fetch('/api/detached-rings/purge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ serviceId }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: string;
          waiting?: { convert: number; copy: number };
        } | null;
        const waitingText =
          body?.error === 'ring_in_use' && body.waiting !== undefined
            ? purgeWaitingText(body.waiting)
            : null;
        setResult({ tone: 'danger', text: waitingText ?? SAVE_FAILED_TEXT });
        if (waitingText !== null) router.refresh();
        return;
      }
      setResult({ tone: 'ok', text: PURGE_REQUESTED_TEXT });
      router.refresh();
    } catch {
      setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={styles.card} aria-labelledby="detached-heading">
      <h2 id="detached-heading" className={styles.cardTitle}>
        全録を解除した局のDR（放送画質）
      </h2>
      <p className={styles.cardNote}>
        全録を解除した局のDR（放送画質）は、すぐには削除しません。残っている分は、視聴できる日数が過ぎるまで再生でき、そのあと自動で削除されます。
        空き容量が必要なときは、ここから今すぐ削除できます。
      </p>
      {rings.length === 0 ? (
        <p className={styles.muted}>全録を解除した局のDR（放送画質）はありません。</p>
      ) : (
        <ul className={styles.list}>
          {rings.map((ring) => {
            const waitingText = purgeWaitingText(ring.waiting);
            const noteId = `detached-waiting-${ring.channelId}`;
            return (
              <li key={ring.channelId} className={styles.listItem}>
                <div className={styles.listBody}>
                  <span className={styles.strong}>{ring.channelName}</span>
                  <span className={styles.muted}>
                    再生できる番組{ring.programs}本{GAP}
                    {formatBytes(ring.bytes)}
                    {ring.detachedAt === null
                      ? ''
                      : `${GAP}${formatStart(ring.detachedAt)}に全録を解除しました`}
                  </span>
                  <span className={styles.muted}>{detachedExpiryText(ring.expiresAt)}</span>
                  {waitingText === null ? null : (
                    <span id={noteId} className={styles.muted}>
                      {waitingText}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className={`${styles.button} ${styles.dangerButton}`}
                  disabled={busy || waitingText !== null}
                  aria-describedby={waitingText === null ? undefined : noteId}
                  onClick={() => {
                    setTarget({ serviceId: ring.serviceId, name: ring.channelName });
                  }}
                >
                  今すぐ削除
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {rings.length < 2 ? null : (
        <div className={styles.actions}>
          {allWaitingText === null ? null : (
            <span id="detached-waiting-all" className={styles.muted}>
              {allWaitingText}
            </span>
          )}
          <button
            type="button"
            className={`${styles.button} ${styles.dangerButton}`}
            disabled={busy || allWaitingText !== null}
            aria-describedby={allWaitingText === null ? undefined : 'detached-waiting-all'}
            onClick={() => {
              setTarget({ serviceId: null, name: '' });
            }}
          >
            すべて今すぐ削除
          </button>
        </div>
      )}
      {result === null ? null : (
        <p className={styles.notice} data-tone={result.tone} data-toast="" role="status">
          {result.text}
        </p>
      )}
      <ConfirmDialog
        open={target !== null}
        title="DR（放送画質）の削除"
        lines={[
          target?.serviceId === null
            ? PURGE_CONFIRM_ALL_TEXT
            : purgeConfirmText(target?.name ?? ''),
        ]}
        confirmLabel="削除する"
        cancelLabel="やめる"
        danger
        busy={busy}
        onConfirm={() => {
          if (target !== null) void purge(target.serviceId);
        }}
        onCancel={() => {
          setTarget(null);
        }}
      />
    </section>
  );
}
