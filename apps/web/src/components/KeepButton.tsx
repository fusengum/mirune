/**
 * 番組の「残す」「残すのをやめる」ボタン。番組の詳細・再生画面・録画一覧で使う。
 *
 * `PUT`・`DELETE /api/programs/{programId}/keep`を呼ぶ。
 *
 * @see docs/design/immersive-mode.md §3.7
 * @module
 */

'use client';

import { useState, useTransition } from 'react';
import { useRefreshView } from '../lib/refresh-view';
import { type KeepRetention, NO_RETENTION, unkeepConfirm } from '../lib/keep-expiry';
import {
  COMMON_UNKEEP_LABEL,
  broadcastCopyNote,
  isBroadcastCopyProblem,
  keepMessageFor,
} from '../lib/keep-messages';
import { armPop } from '../lib/pop';
import styles from './KeepButton.module.css';
import { useInlineConfirmFocus } from './useRestoreFocus';
import roundStyles from './RoundAction.module.css';
import { usePopKey } from './usePopKey';

/**
 * 「残す」「残すのをやめる」。残した番組は自動で削除されない（残すのは人ごと。共通の残した番組は「共通で残すのをやめる」）。
 * 押すとサーバーに頼み、できたら画面のデータを読み直す（バッジが変わる）。
 * 残すと、放送画質も上書きされる前にコピーして残す。すでに上書きされていた番組は、変換済みの映像のみを残すので、
 * 残したあとにその旨を案内する。
 * 「残すのをやめる」は、DR（放送画質）を残している途中か、保持期間をすでに過ぎている（やめると次の自動削除で消える）
 * ときだけ確認を出す（`lib/keep-expiry.ts`）。
 */
export function KeepButton({
  programId,
  kept,
  common = false,
  othersKept = false,
  copyState = null,
  retention = NO_RETENTION,
  maintenanceTime = '04:00',
  compact = false,
  rowIcon = false,
  pill = false,
  round = false,
  subject,
}: {
  /** 対象の番組のid */
  programId: number;
  /** 自分が残している */
  kept: boolean;
  /** 共通で残している（誰でも「共通で残すのをやめる」を押せる） */
  common?: boolean;
  /** ほかの人が残している（自分がやめても番組は守られるので、保持期間を過ぎていても確認を出さない） */
  othersKept?: boolean;
  /** DR（放送画質）を残す状態。準備中・進行中に「残すのをやめる」を押すと、中止の確認を出す */
  copyState?: string | null;
  /** 変換済みとDR（放送画質）のコピーの自動削除の期限。過ぎていれば「残すのをやめる」で削除の確認を出す */
  retention?: KeepRetention;
  /** 自動削除の時刻（日本時間のHH:MM）。確認の「次の自動削除（明日の4:00）」に使う */
  maintenanceTime?: string;
  /** 録画一覧の行の中に置く、少し低い形 */
  compact?: boolean;
  /** 録画一覧の行：スマホの幅ではアイコンのみのボタンにする（文字のボタンはPCの幅） */
  rowIcon?: boolean;
  /** イマーシブの録画一覧の行：チェック付きの丸いボタン。残している間は緑の「削除対象外」 */
  pill?: boolean;
  /** イマーシブの番組の詳細：丸いアイコンのボタン（名前は丸の下）。残している間は緑のチェック */
  round?: boolean;
  /** 番組名。同じ名前のボタンが並ぶ一覧で、読み上げの名前に添える（見た目は変えない） */
  subject?: string;
}) {
  const refreshView = useRefreshView();
  const [busy, setBusy] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState<string | null>(null);
  /** 残したあとの案内（放送画質のコピーの状態）。残すのをやめたら消す */
  const [notice, setNotice] = useState<{ text: string; problem: boolean } | null>(null);
  /** 「残すのをやめる」の確認の文を出している（nullなら出していない） */
  const [confirming, setConfirming] = useState<{ text: string; owner: 'mine' | 'common' } | null>(
    null,
  );
  const working = busy || refreshing;
  const { decline: declineRef, main: mainRef } = useInlineConfirmFocus(confirming !== null);
  /** 残す／やめるで変わるたびに増え、しおりのアイコンが弾む */
  const popKey = usePopKey(kept);

  const toggle = async (owner: 'mine' | 'common' = 'mine') => {
    const removing = owner === 'common' || kept;
    // アイコンが現れたときに弾ませる（lib/pop.ts）
    armPop();
    setConfirming(null);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(
        `/api/programs/${programId}/keep${owner === 'common' ? '?owner=common' : ''}`,
        { method: removing ? 'DELETE' : 'PUT' },
      );
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        setError(keepMessageFor(body?.error));
        return;
      }
      if (!removing) {
        const body = (await response.json().catch(() => null)) as {
          broadcastCopy?: unknown;
          drOnly?: unknown;
        } | null;
        const text = broadcastCopyNote(body?.broadcastCopy, null, body?.drOnly === true);
        if (text !== null) {
          setNotice({ text, problem: isBroadcastCopyProblem(body?.broadcastCopy) });
        }
      }
      startRefresh(() => {
        refreshView();
      });
    } catch {
      setError(keepMessageFor(undefined));
    } finally {
      setBusy(false);
    }
  };

  if (confirming !== null) {
    return (
      <span className={styles.wrap} role="alertdialog" aria-label="残すのをやめる確認">
        <span className={styles.confirmText}>{confirming.text}</span>
        <span className={styles.confirmButtons}>
          <button
            type="button"
            className={`${styles.button} ${compact ? styles.compact : ''}`}
            onClick={() => {
              void toggle(confirming.owner);
            }}
          >
            はい
          </button>
          <button
            ref={declineRef}
            type="button"
            className={`${styles.button} ${compact ? styles.compact : ''}`}
            onClick={() => {
              setConfirming(null);
            }}
          >
            いいえ
          </button>
        </span>
      </span>
    );
  }

  const label = kept ? '残すのをやめる' : '残す';
  /**
   * 「残すのをやめる」の確認の文を決める。やめても、ほかに持ち主が残るなら、番組は消えないので確認は出さない。
   *
   * @param owner やめる対象（自分か、共通）
   * @returns 確認の文。確認が要らなければnull
   */
  const askBeforeUnkeep = (owner: 'mine' | 'common'): string | null => {
    const stays = owner === 'mine' ? common || othersKept : kept || othersKept;
    return stays ? null : unkeepConfirm({ copyState, retention, maintenanceTime, now: new Date() });
  };
  return (
    <span className={`${styles.wrap} ${rowIcon ? styles.rowIcon : ''}`}>
      <button
        ref={mainRef}
        type="button"
        className={
          round
            ? `${roundStyles.round} ${kept ? roundStyles.keepOn : ''}`
            : `${styles.button} ${compact ? styles.compact : ''} ${rowIcon ? `${styles.iconButton} ${styles.keepIcon}` : ''} ${pill ? `${styles.pill} ${kept ? styles.pillKept : ''}` : ''}`
        }
        {...(rowIcon || round
          ? {
              'aria-label': subject === undefined ? label : `${subject}を${label}`,
              title: label,
              'aria-pressed': kept,
            }
          : {})}
        disabled={working}
        aria-busy={working}
        onClick={() => {
          // 準備中・進行中に「やめる」とDR（放送画質）を残すのも中止になる。保持期間を過ぎていれば次の自動削除で消える。
          // どちらでもなければ確認なし。「今日の／明日の4:00」は押した時刻で決める
          const confirm = kept ? askBeforeUnkeep('mine') : null;
          if (confirm !== null) setConfirming({ text: confirm, owner: 'mine' });
          else void toggle('mine');
        }}
      >
        <span className={styles.text}>{label}</span>
        {rowIcon ? (
          <svg
            key={popKey}
            className={`${styles.icon} ${popKey > 0 ? styles.popIcon : ''}`}
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <path d="M6 3h12v18l-6-4.5L6 21z" />
          </svg>
        ) : null}
        {round ? (
          <svg
            key={popKey}
            className={`${roundStyles.circle} ${popKey > 0 ? styles.popIcon : ''}`}
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <path d={kept ? 'M5 12.5l4.5 4.5L19 7.5' : 'M6 3h12v18l-6-4.5L6 21z'} />
          </svg>
        ) : null}
      </button>
      {/* 録画一覧の行には出さない（詳細のカードで押す） */}
      {common && !rowIcon ? (
        <button
          type="button"
          className={`${styles.button} ${compact ? styles.compact : ''}`}
          disabled={working}
          aria-busy={working}
          onClick={() => {
            const confirm = askBeforeUnkeep('common');
            if (confirm !== null) setConfirming({ text: confirm, owner: 'common' });
            else void toggle('common');
          }}
        >
          <span className={styles.text}>{COMMON_UNKEEP_LABEL}</span>
        </button>
      ) : null}
      {error === null ? null : (
        <span role="alert" className={styles.error}>
          {error}
        </span>
      )}
      {notice === null || !kept ? null : (
        <span role="status" className={styles.notice} data-problem={notice.problem}>
          {notice.text}
        </span>
      )}
    </span>
  );
}
