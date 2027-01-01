/**
 * 初期設定ウィザード（`/setup`）の手順3「チャンネルの検出」。録画サーバーに受信できる局を検出させ、進み具合と見つかった局を出す。
 *
 * @see docs/design/setup-wizard.md §1
 * @module
 */
'use client';

import { useEffect, useRef, useState } from 'react';
import { type ScanSummary, type SetupTaskView, stepBlockers } from '@mirune/shared/domain';
import {
  BACK_TO_TUNERS_LABEL,
  CHANNELS_LEAD_LOCAL,
  CHANNELS_LEAD_REMOTE,
  FOUND_TITLE,
  REGION_TITLE,
  SAVE_FAILED_TEXT,
  SCAN_AGAIN_BUTTON,
  SCAN_BSCS_LABEL,
  SCAN_BSCS_NONE_LNB_TEXT,
  SCAN_BSCS_NONE_TEXT,
  SCAN_BSCS_NOTE,
  SCAN_BUTTON,
  SCAN_ESTIMATE_LOCAL,
  SCAN_ESTIMATE_REMOTE,
  SCAN_LNB_CHANGED_TEXT,
  SCAN_LNB_LABEL,
  SCAN_LNB_NOTE,
  SCAN_LNB_RETRY_BUTTON,
  SCAN_MISSING_NOTES,
  SCAN_MISSING_SUMMARY,
  SCAN_NONE_CHECKS,
  SCAN_NONE_NOTE,
  SCAN_NONE_TEXT,
  SCAN_REDO_BUTTON,
  SCAN_REDO_NOTE,
  SCAN_RUNNING_NOTE,
  SCAN_USE_RESULT_BUTTON,
  blockerText,
  channelsDecidedText,
  installerResultText,
  remoteKeyLabel,
  scanBsCsAddedText,
  scanDoneText,
  scanFailureText,
  scanPercent,
  scanProgressText,
} from '../../../lib/setup-messages';
import { foundRows, nextRevealCount } from '../../../lib/setup-plan';
import { TYPE_LABELS } from '../../settings/ChannelRecordingTable';
import shared from '../../settings/Settings.module.css';
import styles from '../Setup.module.css';
import type { StepProps } from '../SetupWizard';
import { callApi, isTaskActive, useSetupTask } from '../api';
import { ChannelRow, CheckList, CheckRow, Decided, Details, LinkButton } from '../parts';

/** 見つかった局を1行ずつ足す間隔 */
const REVEAL_MS = 120;

/**
 * 一覧の行を、届いた順に1行ずつ見せる。検出の途中で届いた分（進み具合のfound）も、終わってからまとめて届いた分も、
 * 同じように順に足す。動きを減らす設定の端末と、開いたときにすでにあった行は、待たずにすべて見せる
 *
 * @param total - 届いた行の数
 * @param animate - 順に足すか（falseなら全部を見せる）
 * @returns 見せる行の数
 */
function useRevealed(total: number, animate: boolean): number {
  const [shown, setShown] = useState(0);
  useEffect(() => {
    if (!animate || shown === total) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // 一覧が短くなった（検出し直し）ときと、動きを減らす設定のときは、待たずに合わせる
    const jump = reduced || shown > total;
    const timer = setTimeout(
      () => {
        setShown((prev) => (jump ? total : nextRevealCount(prev, total)));
      },
      jump ? 0 : REVEAL_MS,
    );
    return () => {
      clearTimeout(timer);
    };
  }, [shown, total, animate]);
  return animate ? Math.min(shown, total) : total;
}

/**
 * 手順3：チャンネルの検出。「受信できる局を検出」を押すと、録画サーバーが検出する（このマシンのチューナーはおよそ6分、
 * ネットワーク越しのマシンは相手の局の一覧を読むだけ）。進み具合をここで数秒ごとに読み、見つかった局は、終わってから
 * 1行ずつ足す。BS・CSは調べられれば常に調べ、「BS・CSの局も使う」を付けたときだけ取り込む（付けたのが検出のあとなら、
 * 調べ直さずに前の結果から取り込む）。インストールのときの結果があれば、調べずに使える
 */
export function ChannelsStep({ data, setControl, refresh, goTo }: StepProps) {
  const { recording, state } = data;
  const localHost = recording.hosts.find((h) => h.kind === 'local');
  const isLocal = localHost !== undefined;
  const [includeBsCs, setIncludeBsCs] = useState(state.draft.scanBsCs);
  // アンテナへの給電。検出が見るのはDBの値なので、検出を始める前に書く（検出のAPIと一緒に送る）
  const localHasLnb = recording.tuners.some(
    (t) => t.hostId === localHost?.id && t.band !== 'gr' && t.lnbPower,
  );
  const [lnbPower, setLnbPower] = useState(state.draft.scanLnbPower || localHasLnb);
  // 最後に検出したときの給電の設定（いまの選択と違うなら、検出し直しを案内する）
  const [scannedLnb, setScannedLnb] = useState(lnbPower);
  const [taskId, setTaskId] = useState<number | null>(state.draft.scanTaskId);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  // この画面で検出を動かした（結果の行を順に足す。開いたときにすでにあった行は、待たずに見せる）
  const [scanned, setScanned] = useState(false);
  // 検出のあとにBS・CSの局を足した（その数）
  const [addedBsCs, setAddedBsCs] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  // インストールのときの検出の結果（局の表がまだないとき、調べずに使える）
  const [installer, setInstaller] = useState<ScanSummary | null>(null);
  const [lastTaskId, setLastTaskId] = useState<number | null>(null);
  const lastRequested = useRef(false);

  const task = useSetupTask(taskId, data.scanTask, {
    onFinished: (finished: SetupTaskView) => {
      if (finished.status === 'done') {
        if (adding && finished.result?.kind === 'scan-channels') {
          setAddedBsCs(finished.result.found.BS + finished.result.found.CS);
        }
        refresh();
      }
      setAdding(false);
    },
  });
  useSetupTask(lastTaskId, null, {
    onFinished: (finished: SetupTaskView) => {
      const result = finished.status === 'done' ? finished.result : null;
      if (result?.kind === 'read-channels' && result.lastScan?.by === 'installer') {
        setInstaller(result.lastScan);
      }
    },
  });

  const bands = recording.tuners.filter((t) => t.role !== 'unused').map((t) => t.band);
  const canBsCs = bands.some((b) => b !== 'gr');
  const running = starting || isTaskActive(task);
  const failed = !running && task?.status === 'failed';
  const rows = foundRows({
    running,
    progressFound: task?.progress.found,
    channels: recording.channels,
  });
  const shown = useRevealed(rows.length, scanned);
  const done = !running && !failed && recording.channels.length > 0;
  // 1局も見つからなかった（検出は終わったが局がない、または「局が見つからない」で失敗した）
  const none =
    !running &&
    recording.channels.length === 0 &&
    task !== null &&
    (task.status === 'done' || (failed && task.errorKind === 'no_channels'));
  const showInstaller =
    installer !== null && !running && !failed && !none && recording.channels.length === 0;

  // 開いたとき、局の表がまだなければ、前の検出の結果（インストールのとき）があるか読む（調べない。数秒で済む）
  useEffect(() => {
    if (lastRequested.current || localHost === undefined || recording.channels.length > 0) return;
    lastRequested.current = true;
    void callApi<{ taskId: number }>('POST', `/api/setup/hosts/${localHost.id}/channels/read`, {
      source: 'last',
    }).then((result) => {
      if (result.ok && result.body?.taskId !== undefined) setLastTaskId(result.body.taskId);
    });
  }, [localHost, recording.channels.length]);

  const blockers = stepBlockers(3, {
    scanRunning: running,
    channelCount: recording.channels.length,
  });
  const first = blockers[0];
  useEffect(() => {
    setControl({ blocker: first === undefined ? null : blockerText(first), nextDisabled: running });
  }, [first, running, setControl]);

  const start = async (target: { includeBsCs: boolean; reuse: boolean; lnbPower?: boolean }) => {
    if (!target.reuse && target.lnbPower !== undefined) setScannedLnb(target.lnbPower);
    setStarting(true);
    setError(null);
    setScanned(true);
    setInstaller(null);
    try {
      const result = await callApi<{ taskId: number }>('POST', '/api/setup/scan', target);
      if (!result.ok || result.body?.taskId === undefined) {
        setError(result.status === 409 ? SCAN_RUNNING_NOTE : SAVE_FAILED_TEXT);
        setAdding(false);
        return;
      }
      setTaskId(result.body.taskId);
    } catch {
      setError(SAVE_FAILED_TEXT);
      setAdding(false);
    } finally {
      setStarting(false);
    }
  };
  const lnbShown = isLocal && canBsCs && includeBsCs;
  const lnbTarget = lnbShown ? { lnbPower } : {};
  const startScan = () => {
    setAddedBsCs(null);
    void start({ includeBsCs: includeBsCs && canBsCs, reuse: false, ...lnbTarget });
  };
  // 給電を選択して検出し直す（BS・CSが見つからなかったときの案内）
  const startWithLnb = () => {
    setLnbPower(true);
    setAddedBsCs(null);
    void start({ includeBsCs: true, reuse: false, lnbPower: true });
  };
  // 検出のあとにチェックを付けたら、調べ直さずに、前の結果からBS・CSを取り込む（付けたあとは外せない）
  const toggleBsCs = (checked: boolean) => {
    setIncludeBsCs(checked);
    if (checked && done) {
      setAdding(true);
      void start({ includeBsCs: true, reuse: true, ...lnbTarget });
    }
  };

  // 検出のあとに給電の選択を変えた
  const lnbChanged = lnbShown && lnbPower !== scannedLnb;
  // BS・CSを含めて検出したのに、BS・CSの局が1つもない
  const noBsCs =
    isLocal &&
    canBsCs &&
    includeBsCs &&
    done &&
    !lnbChanged &&
    !rows.some((row) => row.type === 'BS' || row.type === 'CS');

  // 検出のボタンを出すとき：まだ検出していない
  const showScanButton = !running && !none && !done && !showInstaller && !failed;

  return (
    <>
      <p className={styles.lead}>{isLocal ? CHANNELS_LEAD_LOCAL : CHANNELS_LEAD_REMOTE}</p>
      <section className={shared.card} aria-labelledby="region-heading">
        <h2 id="region-heading" className={shared.cardTitle}>
          {REGION_TITLE}
        </h2>
        {canBsCs ? (
          <div>
            <label className={shared.check}>
              <input
                type="checkbox"
                checked={includeBsCs}
                disabled={running || (done && includeBsCs)}
                onChange={(event) => {
                  toggleBsCs(event.target.checked);
                }}
              />
              {SCAN_BSCS_LABEL}
            </label>
            <p className={shared.cardNote}>{SCAN_BSCS_NOTE}</p>
          </div>
        ) : null}
        {lnbShown ? (
          <div>
            <label className={shared.check}>
              <input
                type="checkbox"
                checked={lnbPower}
                disabled={running}
                onChange={(event) => {
                  setLnbPower(event.target.checked);
                }}
              />
              {SCAN_LNB_LABEL}
            </label>
            <p className={shared.cardNote}>{SCAN_LNB_NOTE}</p>
          </div>
        ) : null}
        {showScanButton ? (
          <div className={`${styles.row} ${styles.stackOnNarrow}`}>
            <button
              type="button"
              className={`${shared.button} ${shared.primary} ${styles.big}`}
              onClick={startScan}
            >
              {SCAN_BUTTON}
            </button>
            <span className={shared.cardNote}>
              {isLocal ? SCAN_ESTIMATE_LOCAL : SCAN_ESTIMATE_REMOTE}
            </span>
          </div>
        ) : null}
        {showInstaller ? (
          <>
            <p className={shared.notice} role="status">
              {installerResultText({ at: new Date(installer.at), counts: installer.counts })}
            </p>
            <div className={`${styles.row} ${styles.stackOnNarrow}`}>
              <button
                type="button"
                className={`${shared.button} ${lnbChanged ? '' : `${shared.primary} ${styles.big}`}`}
                onClick={() => {
                  setAddedBsCs(null);
                  void start({ includeBsCs: includeBsCs && canBsCs, reuse: true, ...lnbTarget });
                }}
              >
                {SCAN_USE_RESULT_BUTTON}
              </button>
              <button
                type="button"
                className={`${shared.button} ${lnbChanged ? `${shared.primary} ${styles.big}` : ''}`}
                onClick={startScan}
              >
                {SCAN_REDO_BUTTON}
              </button>
            </div>
            <p className={shared.cardNote}>{SCAN_REDO_NOTE}</p>
          </>
        ) : null}
        {running ? (
          <div className={styles.status} role="status">
            <p className={shared.notice}>{scanProgressText(task?.progress ?? {})}</p>
            <div className={styles.progressTrack} aria-hidden="true">
              <div
                className={styles.progressFill}
                style={{ width: `${scanPercent(task?.progress ?? {})}%` }}
              />
            </div>
            <p className={shared.cardNote}>{SCAN_RUNNING_NOTE}</p>
          </div>
        ) : null}
        {done ? (
          <p className={shared.notice} data-tone="ok" role="status">
            {scanDoneText(rows.length)}
            {addedBsCs === null ? '' : scanBsCsAddedText(addedBsCs)}
          </p>
        ) : null}
        {noBsCs ? (
          <>
            <p className={shared.notice} data-tone="warn" role="status">
              {scannedLnb ? SCAN_BSCS_NONE_LNB_TEXT : SCAN_BSCS_NONE_TEXT}
            </p>
            {scannedLnb ? null : (
              <div className={styles.row}>
                <button type="button" className={shared.button} onClick={startWithLnb}>
                  {SCAN_LNB_RETRY_BUTTON}
                </button>
              </div>
            )}
          </>
        ) : null}
        {lnbChanged && !running && (done || none || showInstaller) ? (
          <>
            <p className={shared.notice} data-tone="warn" role="status">
              {SCAN_LNB_CHANGED_TEXT}
            </p>
            {showInstaller || none ? null : (
              <div className={styles.row}>
                <button
                  type="button"
                  className={`${shared.button} ${shared.primary}`}
                  onClick={startScan}
                >
                  {SCAN_AGAIN_BUTTON}
                </button>
              </div>
            )}
          </>
        ) : null}
        {failed && !none ? (
          <>
            <p className={shared.notice} data-tone="danger" role="alert">
              {scanFailureText(task.errorKind ?? null)}
            </p>
            <div className={styles.row}>
              <button
                type="button"
                className={`${shared.button} ${shared.primary}`}
                onClick={startScan}
              >
                {SCAN_AGAIN_BUTTON}
              </button>
            </div>
          </>
        ) : null}
        {error === null ? null : (
          <p className={shared.notice} data-tone="danger" role="alert">
            {error}
          </p>
        )}
      </section>

      {rows.length > 0 ? (
        <section className={shared.card} aria-labelledby="found-heading">
          <h2 id="found-heading" className={shared.cardTitle}>
            {FOUND_TITLE}
          </h2>
          <CheckList>
            {rows.slice(0, shown).map((row) => (
              <ChannelRow
                key={row.key}
                number={remoteKeyLabel(row.number)}
                title={row.name}
                right={TYPE_LABELS[row.type]}
              />
            ))}
          </CheckList>
          {done ? (
            <Details summary={SCAN_MISSING_SUMMARY}>
              {SCAN_MISSING_NOTES.map((note) => (
                <p key={note} className={shared.cardNote}>
                  {note}
                </p>
              ))}
              <div className={styles.row}>
                <button type="button" className={shared.button} onClick={startScan}>
                  {SCAN_AGAIN_BUTTON}
                </button>
              </div>
            </Details>
          ) : null}
        </section>
      ) : null}

      {none ? (
        <section className={shared.card} aria-label={SCAN_NONE_TEXT}>
          <p className={shared.notice} data-tone="danger" role="alert">
            {SCAN_NONE_TEXT}
          </p>
          <CheckList>
            {SCAN_NONE_CHECKS.map((item, index) => (
              <CheckRow
                key={item}
                title={item}
                {...(index === SCAN_NONE_CHECKS.length - 1
                  ? {
                      action: (
                        <LinkButton
                          onClick={() => {
                            goTo(2);
                          }}
                        >
                          {BACK_TO_TUNERS_LABEL}
                        </LinkButton>
                      ),
                    }
                  : {})}
              />
            ))}
          </CheckList>
          <p className={shared.cardNote}>{SCAN_NONE_NOTE}</p>
          <div className={styles.row}>
            <button
              type="button"
              className={`${shared.button} ${shared.primary}`}
              onClick={startScan}
            >
              {SCAN_AGAIN_BUTTON}
            </button>
          </div>
        </section>
      ) : null}

      {done ? <Decided>{channelsDecidedText(rows.length)}</Decided> : null}
    </>
  );
}
