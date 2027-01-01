/**
 * 「Miruneの更新」の画面の中身。一般的なソフトウェアの更新の画面の形にそろえる。
 *
 * - 一番上のカード：今の状態を1つ大きく表示する（`updateHeadline`）。現在のバージョン、最後に確認した時刻、
 *   「今すぐ確認」。新しいバージョンがあれば主のボタン「更新する」と変更の内容を近くに置き、「更新する」で確認
 *   （`UpdateWizard`）を開く。実行中の更新か復元があれば、ここに進み具合（`UpdateProgress`）を表示する。
 *   全録の更新が残っていれば、全録のみを更新する操作もここに表示する。
 * - Windows側のファイルの更新が必要なときの案内。
 * - 「v0.12.9の変更の内容」：インストール済みのバージョンのCHANGELOGの節（長ければ最初の節まで表示し、「すべて表示」）。
 * - 「前回の更新」：1日以内に終わった更新か復元。ふだんは閉じて、見出しに結果の文と終了の時刻のみを表示する。
 *   開くと段と更新の記録を表示する。失敗したときのみ、開いた状態で表示する。
 * - 「元のバージョンへの復元」：復元できる記録があるときのみ。「元のバージョンに復元する」で確認（`UpdateRollback`）を開く。
 *
 * @see docs/design/release-update.md §7.6
 * @module
 */

'use client';

import { useRouter } from 'next/navigation';
import { type ReactNode, useState } from 'react';
import { isUpdatable } from '@mirune/shared/release/version';
import {
  CHECKING_TEXT,
  CHECK_NOW_LABEL,
  CHECK_PENDING_TEXT,
  CHECK_REQUEST_FAILED,
  LAST_RESULT_TITLE,
  NOTES_LABEL,
  NOT_CONFIGURED_GUIDE,
  RECORDING_PENDING_TEXT,
  RECORDING_UPDATE_BUTTON,
  RELEASE_PAGE_LABEL,
  ROLLBACK_BUTTON,
  ROLLBACK_SECTION_NOTE,
  ROLLBACK_SECTION_TITLE,
  UPDATE_BUTTON,
  UPDATE_NOT_ALLOWED_TEXT,
  UP_TO_DATE_NOTE,
  checkFailedHint,
  checkFailedText,
  currentVersionText,
  finishedAtText,
  installedNotesTitle,
  lastCheckedText,
  publishedText,
  rollbackAvailableText,
  updateOutcomeText,
} from '../../lib/release-messages';
import type { ReleaseStatus } from '../../lib/release-status';
import { baseVersion } from '../../lib/update-plan';
import type { UpdateState, UpdateTaskView } from '../../lib/update-requests';
import { type UpdateHeadlineKind, taskOutcome, updateHeadline } from '../../lib/update-screen';
import { ReleaseNotes } from './ReleaseNotes';
import styles from './Settings.module.css';
import own from './UpdatePanel.module.css';
import { UpdateProgress, UpdateProgressView } from './UpdateProgress';
import { UpdateRollback } from './UpdateRollback';
import { UpdateWizard } from './UpdateWizard';
import { WindowsUpdateNotice } from './WindowsUpdateNotice';

/** 結果を読み直す間隔と回数（通信の時間の上限20秒より長く待つ） */
const POLL_MS = 2_000;
const POLL_TIMES = 20;
/** この時間内の確認は、workerが1件にまとめるので、結果は変わらない */
const RECENT_MS = 60_000;

/** 終わった更新の結果を表示し続ける時間 */
const RESULT_SHOWN_MS = 24 * 60 * 60_000;

/**
 * 1日以内に終わった作業か
 *
 * @param task 作業。なければnull
 * @returns 1日以内に終わっていればtrue
 */
function isRecent(task: UpdateState['lastApply']): boolean {
  if (task?.finishedAt == null) return false;
  return Date.now() - Date.parse(task.finishedAt) < RESULT_SHOWN_MS;
}

/** 一番上の状態のアイコンの地の色 */
const HEADLINE_TONE: Record<UpdateHeadlineKind, 'ok' | 'action' | 'warn' | 'neutral'> = {
  running: 'action',
  'not-configured': 'neutral',
  available: 'action',
  'never-checked': 'neutral',
  'check-failed': 'warn',
  latest: 'ok',
};

/** 一番上の状態のアイコンの線（24×24） */
const HEADLINE_ICON: Record<UpdateHeadlineKind, string> = {
  running: 'M20 11a8 8 0 1 0-2.3 6.3M20 4v7h-7',
  'not-configured': 'M12 8v5M12 16.5h.01M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18z',
  available: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  'never-checked': 'M20 11a8 8 0 1 0-2.3 6.3M20 4v7h-7',
  'check-failed':
    'M12 9v4M12 16.5h.01M10.3 4.2 2.6 18a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z',
  latest: 'M5 12.5l4.5 4.5L19 7.5',
};

/** 一番上の状態の表示（アイコン、大きな文、添え書き） */
function Headline({
  kind,
  title,
  children,
}: {
  kind: UpdateHeadlineKind;
  title: string;
  children?: ReactNode;
}) {
  const tone = HEADLINE_TONE[kind];
  return (
    <div className={own.hero}>
      <div className={own.heroIcon} data-tone={tone} aria-hidden="true">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d={HEADLINE_ICON[kind]} />
        </svg>
      </div>
      <div className={own.heroBody}>
        <p className={own.heroTitle} role="status">
          {title}
        </p>
        {children}
      </div>
    </div>
  );
}

/** 「Miruneの更新」の画面の中身。「今すぐ確認」で確かめ直す */
export function UpdatePanel({
  status,
  update,
  installedNotes = null,
  windowsUpdate = false,
}: {
  /** サーバーで読んだ確認の結果 */
  status: ReleaseStatus;
  /** サーバーで読んだ画面からの更新の状態 */
  update: UpdateState;
  /** インストール済みのバージョンの変更の内容（CHANGELOGの節）。読めなければnull */
  installedNotes?: string | null;
  /** Windows側のファイルの更新が必要か */
  windowsUpdate?: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  /** 開いている確認。recordingOnlyは全録のみの更新 */
  const [wizard, setWizard] = useState<{ version: string; recordingOnly: boolean } | null>(null);
  /** 元のバージョンへの復元の確認を開いている */
  const [rollbackOpen, setRollbackOpen] = useState(false);
  /** 実行中の作業（開始したもの、または開いたときに実行中だったもの） */
  const [running, setRunning] = useState<{ id: number; kind: UpdateTaskView['kind'] } | null>(
    update.active === null ? null : { id: update.active.id, kind: update.active.kind },
  );
  /** この画面で見届けた、終わった作業 */
  const [finished, setFinished] = useState<UpdateTaskView | null>(null);
  const { latest, newVersion, provider } = status;
  const current = baseVersion(status.currentVersion);
  const manifest = latest?.manifest;
  const updatable =
    newVersion !== null &&
    current !== null &&
    (manifest === undefined || isUpdatable(current, manifest));
  const idle = wizard === null && !rollbackOpen && running === null;
  // 前回の結果：この画面で見届けたもの、なければ1日以内に終わったもの（実行中は表示しない）
  const lastResult =
    running !== null
      ? null
      : (finished ??
        (update.active === null && isRecent(update.lastApply) ? update.lastApply : null));

  const headline = updateHeadline({
    running:
      running === null
        ? null
        : running.kind === 'update-rollback'
          ? 'update-rollback'
          : 'update-apply',
    configured: provider !== null,
    checked: latest !== null,
    checkOk: latest?.ok === true,
    newVersion: newVersion?.version ?? null,
  });

  const check = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const before = latest?.checkedAt;
      const response = await fetch('/api/settings/update/check', { method: 'POST' });
      if (!response.ok) {
        setMessage(CHECK_REQUEST_FAILED);
        return;
      }
      if (before !== undefined && Date.now() - Date.parse(before) < RECENT_MS) {
        router.refresh();
        return;
      }
      for (let i = 0; i < POLL_TIMES; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        const read = await fetch('/api/settings/update', { cache: 'no-store' });
        if (!read.ok) continue;
        const next = (await read.json()) as ReleaseStatus;
        if (next.latest !== null && next.latest.checkedAt !== before) {
          router.refresh();
          return;
        }
      }
      setMessage(CHECK_PENDING_TEXT);
    } catch {
      setMessage(CHECK_REQUEST_FAILED);
    } finally {
      setBusy(false);
    }
  };

  const started = (taskId: number, kind: UpdateTaskView['kind']) => {
    setWizard(null);
    setRollbackOpen(false);
    setFinished(null);
    setRunning({ id: taskId, kind });
  };

  const published = newVersion === null ? null : publishedText(newVersion.publishedAt);
  const lastOutcome = lastResult === null ? null : taskOutcome(lastResult);
  const lastFinishedAt = lastResult === null ? null : finishedAtText(lastResult.finishedAt);
  const checkFailed = latest !== null && !latest.ok && latest.error !== null ? latest.error : null;

  return (
    <>
      <section className={styles.card} aria-label={headline.title}>
        <Headline kind={headline.kind} title={headline.title}>
          <p className={own.heroMeta}>
            <span>{currentVersionText(status.currentVersion)}</span>
            {provider === null || latest === null ? null : (
              <span>{lastCheckedText(latest.checkedAt)}</span>
            )}
            {headline.kind === 'available' && published !== null ? <span>{published}</span> : null}
          </p>
          {headline.kind === 'latest' ? <p className={styles.cardNote}>{UP_TO_DATE_NOTE}</p> : null}
          {headline.kind === 'not-configured' ? (
            <p className={styles.cardNote}>{NOT_CONFIGURED_GUIDE}</p>
          ) : null}
          {headline.kind === 'check-failed' && checkFailed !== null ? (
            <p className={styles.cardNote}>{checkFailedHint(checkFailed)}</p>
          ) : null}
        </Headline>

        {/* 新しいバージョンがあるときの確認の失敗は、前回の結果を表示したまま添える */}
        {headline.kind !== 'check-failed' && checkFailed !== null && provider !== null ? (
          <p className={styles.notice} data-tone="warn" role="status">
            {checkFailedText(checkFailed)}
          </p>
        ) : null}

        {running === null ? null : (
          <UpdateProgress
            key={running.id}
            taskId={running.id}
            initial={update.active}
            hideTitle
            onFinished={(task) => {
              setFinished(task);
              setRunning(null);
              router.refresh();
            }}
          />
        )}

        {wizard === null ? null : (
          <UpdateWizard
            key={`${wizard.version}-${String(wizard.recordingOnly)}`}
            version={wizard.version}
            recordingOnly={wizard.recordingOnly}
            onStarted={(taskId) => {
              started(taskId, 'update-apply');
            }}
            onCancel={() => {
              setWizard(null);
            }}
          />
        )}

        {provider === null || !idle ? null : (
          <div className={styles.actions}>
            {newVersion !== null && updatable ? (
              <button
                type="button"
                className={`${styles.button} ${styles.primary}`}
                onClick={() => {
                  setWizard({ version: newVersion.version, recordingOnly: false });
                }}
              >
                {UPDATE_BUTTON}
              </button>
            ) : null}
            <button
              type="button"
              className={styles.button}
              disabled={busy}
              aria-busy={busy}
              onClick={() => {
                void check();
              }}
            >
              {CHECK_NOW_LABEL}
            </button>
          </div>
        )}
        {newVersion !== null && !updatable && idle ? (
          <p className={styles.cardNote}>{UPDATE_NOT_ALLOWED_TEXT}</p>
        ) : null}
        {busy ? (
          <p className={styles.muted} role="status">
            {CHECKING_TEXT}
          </p>
        ) : null}
        {message === null ? null : (
          <p className={styles.notice} data-tone="danger" role="alert">
            {message}
          </p>
        )}

        {update.recordingPending && idle && current !== null ? (
          <div className={styles.notice} data-tone="warn">
            <p>{RECORDING_PENDING_TEXT}</p>
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.button}
                onClick={() => {
                  setWizard({ version: current, recordingOnly: true });
                }}
              >
                {RECORDING_UPDATE_BUTTON}
              </button>
            </div>
          </div>
        ) : null}

        {newVersion === null || (newVersion.notes === '' && newVersion.pageUrl === null) ? null : (
          <div className={own.notes}>
            <h2 className={own.notesTitle}>{NOTES_LABEL}</h2>
            {newVersion.notes === '' ? null : (
              <ReleaseNotes key={newVersion.version} notes={newVersion.notes} />
            )}
            {newVersion.pageUrl === null ? null : (
              <p className="text-sm">
                <a
                  href={newVersion.pageUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="font-bold text-link underline"
                >
                  {RELEASE_PAGE_LABEL}
                </a>
              </p>
            )}
          </div>
        )}
      </section>

      {windowsUpdate ? <WindowsUpdateNotice /> : null}

      {installedNotes === null || current === null ? null : (
        <section className={styles.card}>
          <h2 className={styles.cardTitle}>{installedNotesTitle(current)}</h2>
          <ReleaseNotes key={current} notes={installedNotes} />
        </section>
      )}

      {lastResult === null || lastOutcome === null ? null : (
        <section className={styles.card} aria-label={LAST_RESULT_TITLE}>
          <details
            key={lastResult.id}
            className={styles.details}
            open={lastOutcome.outcome === 'failed'}
          >
            <summary className={own.lastSummary}>
              <span className={styles.cardTitle}>{LAST_RESULT_TITLE}</span>
              <span className={own.lastOutcome}>
                {updateOutcomeText(lastOutcome)}
                {lastFinishedAt === null ? null : (
                  <span className={styles.muted}>{lastFinishedAt}</span>
                )}
              </span>
            </summary>
            <div className={styles.detailsBody}>
              <UpdateProgressView task={lastResult} restarting={false} unreachable={false} />
            </div>
          </details>
        </section>
      )}

      {update.rollback === null || provider === null || (!idle && !rollbackOpen) ? null : (
        <section className={styles.card}>
          <h2 className={styles.cardTitle}>{ROLLBACK_SECTION_TITLE}</h2>
          <p className={styles.cardNote}>{ROLLBACK_SECTION_NOTE}</p>
          {rollbackOpen ? (
            <UpdateRollback
              state={update.rollback}
              onStarted={(taskId) => {
                started(taskId, 'update-rollback');
              }}
              onCancel={() => {
                setRollbackOpen(false);
              }}
            />
          ) : (
            <>
              <p>{rollbackAvailableText(update.rollback.version)}</p>
              <div className={styles.actions}>
                <button
                  type="button"
                  className={styles.button}
                  onClick={() => {
                    setRollbackOpen(true);
                  }}
                >
                  {ROLLBACK_BUTTON}
                </button>
              </div>
            </>
          )}
        </section>
      )}
    </>
  );
}
