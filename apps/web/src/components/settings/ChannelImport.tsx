/**
 * マシンのカードの「局の取り込み」。設定の「マシンとチューナー」で使用する。
 *
 * 「受信できる局を調べる」で、そのマシンが受けられる局を放送の種類（地デジ・BS・CS）ごとに数え、取り込む種類を選んで取り込む。
 * 読むのも取り込むのも録画サーバー（coordinator）が行い、画面はタスク（tasks）の結果を数秒ごとに読む。
 * 取り込みは全録の設定を変えない。予約・視聴の番組情報は、局が増えるときのみメンテナンス時刻に反映する。
 *
 * @see docs/design/settings.md §11
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { ScanSummary, SetupTaskResult, SetupTaskView } from '@mirune/shared/domain';
import { scanFailureText, scanProgressText, SCAN_RUNNING_NOTE } from '../../lib/setup-messages';
import {
  CHANNELS_IMPORTING_LABEL,
  CHANNELS_IMPORT_FAILED_TEXT,
  CHANNELS_IMPORT_LABEL,
  CHANNELS_IMPORT_LEAD,
  CHANNELS_IMPORT_LEAD_LOCAL,
  CHANNELS_IMPORT_LEAD_LOCAL_BUSY,
  CHANNELS_LAST_LABEL,
  CHANNELS_NO_PREVIOUS_TEXT,
  CHANNELS_SCANNING_LABEL,
  CHANNELS_SCAN_NONE_NOTE,
  CHANNELS_IMPORT_NOTE,
  CHANNELS_IMPORT_TITLE,
  CHANNELS_NONE_TEXT,
  CHANNELS_NO_BSCS_NOTE,
  LNB_DETECT_NOTE,
  CHANNELS_PICK_HINT,
  CHANNELS_READING_LABEL,
  CHANNELS_READ_FAILED_TEXT,
  CHANNELS_READ_LABEL,
  CHANNELS_RESULT_TITLE,
  type ChannelKind,
  channelChoices,
  channelsDetectedText,
  importedText,
} from '../../lib/machines-messages';
import { callApi, isTaskActive, useSetupTask } from '../setup/api';
import { channelImportPaths } from './machine-api';
import shared from './Settings.module.css';

type Counts = Extract<SetupTaskResult, { kind: 'read-channels' }>;

type Notice = { tone: 'ok' | 'danger' | 'warn'; text: string } | null;

/** マシンが受けられる局を調べ、放送の種類を選んで取り込む欄 */
export function ChannelImport({
  hostId,
  isLocal,
  hasBsCs = false,
  lnbPower = false,
  timeshiftActive = false,
  disabled = false,
}: {
  /** 対象のマシンのID */
  hostId: number;
  /** 録画サーバー自身のマシンである */
  isLocal: boolean;
  /** このマシンにBS・CSのチューナーがある（保存してある登録から） */
  hasBsCs?: boolean;
  /** BS・CSのチューナーのどれかが、アンテナへ給電する設定になっている（保存してある登録から） */
  lnbPower?: boolean;
  /** 全録している局がある（このマシンでは、全録が動作している間は新しい局を検出できない） */
  timeshiftActive?: boolean;
  /** 操作を止める */
  disabled?: boolean;
}) {
  const router = useRouter();
  const paths = channelImportPaths(hostId);
  const [readTaskId, setReadTaskId] = useState<number | null>(null);
  const [importTaskId, setImportTaskId] = useState<number | null>(null);
  const [counts, setCounts] = useState<Counts | null>(null);
  // 取り込みの読み方：調べたあと（または前の結果）は調べ直さずに前の結果から取り込む。録画サーバーの一覧から読んだときは、同じ一覧
  const [importSource, setImportSource] = useState<'auto' | 'last'>('auto');
  const [lastScan, setLastScan] = useState<ScanSummary | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<ChannelKind>>(new Set());
  const [notice, setNotice] = useState<Notice>(null);

  const readTask = useSetupTask(readTaskId, null, {
    onFinished: (task: SetupTaskView) => {
      if (task.status === 'done' && task.result?.kind === 'read-channels') {
        setCounts(task.result);
        setSelected(new Set());
        setImportSource(task.result.source === 'scan' ? 'last' : 'auto');
        setLastScan(task.result.source === 'scan' ? (task.result.lastScan ?? null) : null);
      } else if (task.errorKind === 'no_previous_result') {
        setNotice({ tone: 'warn', text: CHANNELS_NO_PREVIOUS_TEXT });
      } else {
        setNotice({
          tone: 'danger',
          text:
            task.errorKind === null || task.errorKind === undefined
              ? CHANNELS_READ_FAILED_TEXT
              : scanFailureText(task.errorKind),
        });
      }
    },
  });
  const importTask = useSetupTask(importTaskId, null, {
    onFinished: (task: SetupTaskView) => {
      if (task.status === 'done' && task.result?.kind === 'import-channels') {
        setNotice({
          tone: task.result.reserve.status === 'not_queued' ? 'warn' : 'ok',
          text: importedText(task.result),
        });
        // 取り込んだ局を数え直す（取り込み済みになる）。局の表は読み直す
        setCounts(null);
        setSelected(new Set());
        router.refresh();
      } else {
        setNotice({ tone: 'danger', text: CHANNELS_IMPORT_FAILED_TEXT });
      }
    },
  });
  const reading = isTaskActive(readTask);
  // 検出が走っている（このマシンで、全録がないとき。経過と見込みを文で出す）
  const scanning = reading && readTask?.progress.phase === 'scanning';
  const importing = isTaskActive(importTask);
  const locked = disabled || reading || importing;

  const start = async (
    path: string,
    body: unknown,
    setTask: (id: number) => void,
    failed: string,
  ) => {
    setNotice(null);
    const result = await callApi<{ taskId: number }>('POST', path, body).catch(() => null);
    if (result?.ok === true && result.body?.taskId !== undefined) setTask(result.body.taskId);
    else setNotice({ tone: 'danger', text: failed });
  };

  const choices = counts === null ? [] : channelChoices(counts);
  const nothing = counts !== null && counts.total.GR + counts.total.BS + counts.total.CS === 0;
  const readScan = (source: 'auto' | 'last') => {
    setCounts(null);
    void start(paths.read, { source }, setReadTaskId, CHANNELS_READ_FAILED_TEXT);
  };

  return (
    <>
      <h3 className={shared.fieldLabel}>{CHANNELS_IMPORT_TITLE}</h3>
      <p className={shared.cardNote}>
        {isLocal
          ? timeshiftActive
            ? CHANNELS_IMPORT_LEAD_LOCAL_BUSY
            : CHANNELS_IMPORT_LEAD_LOCAL
          : CHANNELS_IMPORT_LEAD}
      </p>
      <p className={shared.cardNote}>{CHANNELS_IMPORT_NOTE}</p>
      {isLocal && lnbPower ? <p className={shared.cardNote}>{LNB_DETECT_NOTE}</p> : null}
      <div className={shared.actions}>
        <button
          type="button"
          className={shared.button}
          disabled={locked}
          aria-busy={reading}
          onClick={() => {
            readScan('auto');
          }}
        >
          {scanning
            ? CHANNELS_SCANNING_LABEL
            : reading
              ? CHANNELS_READING_LABEL
              : CHANNELS_READ_LABEL}
        </button>
        {isLocal ? (
          <button
            type="button"
            className={shared.button}
            disabled={locked}
            onClick={() => {
              readScan('last');
            }}
          >
            {CHANNELS_LAST_LABEL}
          </button>
        ) : null}
      </div>
      {scanning ? (
        <div role="status">
          <p className={shared.notice}>{scanProgressText(readTask.progress)}</p>
          <p className={shared.cardNote}>{SCAN_RUNNING_NOTE}</p>
        </div>
      ) : null}
      {counts === null ? null : (
        <div className={shared.detection}>
          <h4 className={shared.fieldLabel}>
            {CHANNELS_RESULT_TITLE}
            {lastScan === null ? null : (
              <span className={shared.muted}> {channelsDetectedText(new Date(lastScan.at))}</span>
            )}
          </h4>
          {isLocal && hasBsCs && !lnbPower && counts.total.BS + counts.total.CS === 0 ? (
            <p className={shared.cardNote}>{CHANNELS_NO_BSCS_NOTE}</p>
          ) : null}
          {nothing ? (
            <>
              <p className={shared.cardNote}>{CHANNELS_NONE_TEXT}</p>
              {counts.source === 'scan' ? (
                <p className={shared.cardNote}>{CHANNELS_SCAN_NONE_NOTE}</p>
              ) : null}
            </>
          ) : (
            <>
              <div className={shared.fieldRow}>
                {choices.map((choice) => (
                  <label key={choice.kind} className={shared.check}>
                    <input
                      type="checkbox"
                      checked={selected.has(choice.kind)}
                      disabled={locked || !choice.selectable}
                      onChange={(event) => {
                        setSelected((prev) => {
                          const next = new Set(prev);
                          if (event.target.checked) next.add(choice.kind);
                          else next.delete(choice.kind);
                          return next;
                        });
                      }}
                    />
                    <span>
                      {choice.label} <span className={shared.muted}>{choice.detail}</span>
                    </span>
                  </label>
                ))}
              </div>
              {selected.size === 0 ? <p className={shared.cardNote}>{CHANNELS_PICK_HINT}</p> : null}
              <div className={shared.actions}>
                <button
                  type="button"
                  className={`${shared.button} ${shared.primary}`}
                  disabled={locked || selected.size === 0}
                  aria-busy={importing}
                  onClick={() => {
                    void start(
                      paths.import,
                      { types: [...selected], source: importSource },
                      setImportTaskId,
                      CHANNELS_IMPORT_FAILED_TEXT,
                    );
                  }}
                >
                  {importing ? CHANNELS_IMPORTING_LABEL : CHANNELS_IMPORT_LABEL}
                </button>
              </div>
            </>
          )}
        </div>
      )}
      {notice === null ? null : (
        <p className={shared.notice} data-tone={notice.tone} data-toast="" role="status">
          {notice.text}
        </p>
      )}
    </>
  );
}
