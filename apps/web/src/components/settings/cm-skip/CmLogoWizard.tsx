/**
 * ロゴを作る手順（録画 → 場面 → 範囲 → 解析 → 結果の確認）と、既存のロゴのデータの読み込み。
 *
 * 画面の状態はロゴの状態から決め（`deriveWizardView`）、場面の用意・解析・確認のあいだは読み直す。
 * 作っているロゴはURLの`?logo=`に持つ。失敗したロゴも開き直せるようにするため。
 * 局のページが、手順を開いたときに読み込む。
 *
 * @see docs/design/cm-detection.md §4.10
 * @see docs/design/cm-detection.md §4.15
 * @see docs/design/cm-detection.md §4.17
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { type LogoRect, checkLogoRect, isUniformBackground } from '@mirune/shared/domain';
import type { CmLogoDetail, CmLogoJobView, CmSkipRecording } from '../../../lib/cm-skip';
import {
  INITIAL_LOCAL,
  type WizardLocal,
  type WizardView,
  actionErrorText,
  defaultRecording,
  deriveWizardView,
  discardNeedsConfirm,
  importFitProblem,
  logoFileUrl,
  methodOf,
  needsPolling,
  pollIntervalMs,
  progressView,
  recordingKey,
  selectedFrameIndex,
  stepOfView,
  stepsOf,
} from '../../../lib/cm-skip-flow';
import {
  ANOTHER_FILE_LABEL,
  ANOTHER_RECORDING_LABEL,
  CHECK_LABEL,
  IMPORT_CHECKING_TITLE,
  IMPORT_FAILED_TITLE,
  IMPORT_RECORDING_NOTE,
  IMPORT_STEPS_ARIA,
  IMPORT_TITLE,
  IMPORT_USE_RECORDING_LABEL,
  METHOD_ARIA,
  METHOD_IMPORT_LABEL,
  METHOD_IMPORT_NOTE,
  METHOD_SCAN_LABEL,
  METHOD_SCAN_NOTE,
  NEXT_LABEL,
  RECHECK_LABEL,
  RESELECT_FILE_LABEL,
  CANCEL_FLOW_LABEL,
  CANCEL_SCAN_LABEL,
  CANNOT_USE_TEXT,
  CHECKING_TITLE,
  CREATE_TITLE,
  DELETE_CONFIRM_LABEL,
  DISCARD_DIALOG_LINES,
  DISCARD_DIALOG_TITLE,
  FAILED_TITLE,
  FRAME_NOTE,
  LOAD_FAILED_TEXT,
  MORE_FRAMES_LABEL,
  NOT_REQUESTED_TEXT,
  RESELECT_FRAME_LABEL,
  RESELECT_RECORDING_LABEL,
  RESELECT_RECT_LABEL,
  RETRY_FRAMES_LABEL,
  RETURN_RESULT_LABEL,
  ROLLBACK_LABEL,
  SCANNING_TITLE,
  SCAN_LABEL,
  STEPS_ARIA,
  USED_TITLE,
  USE_FRAME_LABEL,
  USE_LABEL,
  USE_RECORDING_LABEL,
  REPLACING_NOTE,
  RECT_UNIFORM_HINT,
  failureText,
  fitProblemText,
  rectProblemText,
  stepLine,
  uniformBackgroundText,
  verdictBandText,
  cannotUseText,
} from '../../../lib/cm-skip-messages';
import { rectPercent } from '../../../lib/cm-skip-rect';
import { replaceQuery } from '../../../lib/replace-query';
import { callApi } from '../../setup/api';
import { ConfirmDialog } from '../ConfirmDialog';
import shared from '../Settings.module.css';
import styles from './CmSkip.module.css';
import { type CheckSwap, LogoCheckView } from './LogoCheckView';
import { LogoFileImport, type PickedLogoFile } from './LogoFileImport';
import { LogoFramePicker } from './LogoFramePicker';
import { useLogoData } from './LogoPicture';
import { LogoPlacement } from './LogoPlacement';
import { LogoRecordingPicker } from './LogoRecordingPicker';
import { LogoRectPicker, useRectBorderUniform } from './LogoRectPicker';
import { LogoScanProgress } from './LogoScanProgress';

/** 作っているロゴの解析ジョブの状況。ジョブがなければ`null` */
export type LogoJob = CmLogoJobView | null;

/** ロゴ関連のAPIの基点のパス */
const API = '/api/settings/cm-skip';

/** ロゴを作る手順（録画 → 場面 → 範囲 → 解析 → 結果の確認）を表示する。局のページで使用する。 */
export function CmLogoWizard({
  channelId,
  initialLogo,
  initialJob,
  recordings,
}: {
  /** 対象の局のID */
  channelId: number;
  /** 作っているロゴ。なければ`null` */
  initialLogo: CmLogoDetail | null;
  /** 作っているロゴの解析ジョブ。なければ`null` */
  initialJob: LogoJob;
  /** ロゴを作る録画の候補 */
  recordings: readonly CmSkipRecording[];
}) {
  const router = useRouter();
  const [logo, setLogo] = useState(initialLogo);
  const [job, setJob] = useState<LogoJob>(initialJob);
  const [local, setLocal] = useState<WizardLocal>(INITIAL_LOCAL);
  const [pickedFrame, setPickedFrame] = useState<number | null>(null);
  const [rect, setRect] = useState<LogoRect | null>(initialLogo?.rect ?? null);
  const [recording, setRecording] = useState<string | null>(() => {
    const first = defaultRecording(recordings);
    return first === null ? null : recordingKey(first);
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [tick, setTick] = useState(0);
  // ロゴのデータを読み込むとき（cm-detection.md §4.17）：最初の選択、選んだファイルとロゴ
  const [methodChoice, setMethodChoice] = useState<'scan' | 'import'>('scan');
  const [importFile, setImportFile] = useState<PickedLogoFile | null>(null);
  const [importIndex, setImportIndex] = useState<number | null>(null);

  const view = deriveWizardView(logo, local, pickedFrame);
  const method = methodOf(logo, local);
  const steps = stepsOf(method);
  const step = stepOfView(view, method);
  const stepIndex = step === null ? -1 : steps.findIndex((s) => s.id === step);
  const logoId = logo?.id ?? null;
  const polling = logoId !== null && needsPolling(view);
  const viewKind = view.kind;
  const imported = method === 'import';
  const importData = useLogoData(imported && logo !== null ? logo.id : null);
  const fit = logo === null || !imported ? null : importFitProblem(logo);

  const reload = useCallback(async (id: number): Promise<CmLogoDetail | null> => {
    const result = await callApi<{ logo: CmLogoDetail; job: LogoJob }>(
      'GET',
      `${API}/logos/${id}`,
    ).catch(() => null);
    if (result?.ok === true && result.body !== null) {
      const next = result.body.logo;
      setLogo(next);
      setJob(result.body.job);
      setRect((prev) => prev ?? next.rect);
      setLoadFailed(false);
      return next;
    }
    if (result?.status === 404) {
      setLogo(null);
      return null;
    }
    setLoadFailed(true);
    return null;
  }, []);

  // 場面の用意・解析・確認のあいだは読み直す（画面が隠れているときは間を空ける）
  useEffect(() => {
    if (!polling) return;
    const timer = setTimeout(
      () => {
        void reload(logoId).finally(() => {
          setTick((n) => n + 1);
        });
      },
      pollIntervalMs(document.hidden, viewKind),
    );
    return () => {
      clearTimeout(timer);
    };
  }, [polling, logoId, tick, reload, viewKind]);

  const remember = (id: number | null) => {
    replaceQuery(id === null ? '?new=1' : `?logo=${id}`);
  };

  /**
   * 操作を1つ行う。失敗の文は手順の下に1つだけ出す。
   *
   * @param action 実行する操作
   */
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch {
      setError(actionErrorText(0, undefined));
    } finally {
      setBusy(false);
    }
  };

  const fail = (status: number, body: { error?: string } | null) => {
    setError(actionErrorText(status, body?.error));
  };

  const create = () =>
    run(async () => {
      const chosen = recordings.find((r) => recordingKey(r) === recording);
      if (chosen === undefined) return;
      const result = await callApi<{ id: number; requested: boolean }>('POST', `${API}/logos`, {
        channelId,
        recordingId: chosen.recordingId,
      });
      if (!result.ok || result.body === null) {
        fail(result.status, result.body);
        return;
      }
      remember(result.body.id);
      setLocal(INITIAL_LOCAL);
      setPickedFrame(null);
      setRect(null);
      if (!result.body.requested) setError(NOT_REQUESTED_TEXT);
      await reload(result.body.id);
    });

  /**
   * 選んだファイルのロゴを読み込み、下書きを作る（候補の場面を頼む）。ファイルは送るだけで保存されない。
   *
   * @returns 操作の完了で解決するPromise
   */
  const createImport = () =>
    run(async () => {
      const chosen = recordings.find((r) => recordingKey(r) === recording);
      if (chosen === undefined || importFile === null || importIndex === null) return;
      const form = new FormData();
      form.append('file', importFile.file);
      form.append('channelId', String(channelId));
      form.append('recordingId', String(chosen.recordingId));
      form.append('index', String(importIndex));
      const response = await fetch(`${API}/logos/import`, { method: 'POST', body: form });
      const body = (await response.json().catch(() => null)) as {
        id?: number;
        requested?: boolean;
        error?: string;
        reason?: string;
      } | null;
      if (!response.ok || typeof body?.id !== 'number') {
        setError(actionErrorText(response.status, body?.error, body?.reason));
        return;
      }
      remember(body.id);
      setLocal(INITIAL_LOCAL);
      if (body.requested !== true) setError(NOT_REQUESTED_TEXT);
      await reload(body.id);
    });

  /**
   * 読み込んだロゴのデータを録画に当てて確かめる（「もう一度確認する」も同じ）。
   *
   * @returns 操作の完了で解決するPromise
   */
  const check = () =>
    run(async () => {
      if (logo === null || fit !== null) return;
      const result = await callApi<{ problem?: string }>('POST', `${API}/logos/${logo.id}/check`);
      if (!result.ok) {
        fail(result.status, result.body);
        await reload(logo.id);
        return;
      }
      setLocal(INITIAL_LOCAL);
      await reload(logo.id);
    });

  const requestFrames = () =>
    run(async () => {
      if (logo === null) return;
      const round = (logo.frames?.round ?? -1) + 1;
      const result = await callApi('POST', `${API}/logos/${logo.id}/frames`, { round });
      if (!result.ok) {
        fail(result.status, result.body);
        return;
      }
      setLocal({ pick: null, requestedRound: round });
      setPickedFrame(null);
      await reload(logo.id);
    });

  const pickFrame = (index: number) => {
    setError(null);
    setPickedFrame(index);
    setLocal((prev) => ({ ...prev, pick: 'rect' }));
  };

  const problem =
    logo?.frame === null || logo?.frame === undefined
      ? null
      : rect === null
        ? 'empty'
        : checkLogoRect(rect, logo.frame);

  const scan = () =>
    run(async () => {
      if (logo === null || rect === null || problem !== null) return;
      const frameIndex = selectedFrameIndex(logo, pickedFrame);
      if (frameIndex === null) return;
      const result = await callApi<{ problem?: string }>('POST', `${API}/logos/${logo.id}/scan`, {
        frameIndex,
        rect,
      });
      if (!result.ok) {
        if (result.body?.error === 'bad_rect') {
          setError(rectProblemText((result.body.problem ?? 'not_even') as 'not_even'));
        } else fail(result.status, result.body);
        return;
      }
      setLocal(INITIAL_LOCAL);
      await reload(logo.id);
    });

  const cancel = () =>
    run(async () => {
      if (logo === null) return;
      const result = await callApi('POST', `${API}/logos/${logo.id}/cancel`);
      if (!result.ok) {
        fail(result.status, result.body);
        await reload(logo.id);
        return;
      }
      // 1本を入れ替えた確かめの中止は、結果の確認に戻る（cm-detection.md §4.19）
      setLocal(logo.recheck ? INITIAL_LOCAL : { pick: 'rect', requestedRound: null });
      await reload(logo.id);
    });

  /**
   * 確かめの1本を、選んだ録画に入れ替えて確かめ直す（「ほかの録画で確かめる」）。
   *
   * @see docs/design/cm-detection.md §4.19
   * @param from 入れ替える前の確かめの録画のID
   * @param to 入れ替え先の録画
   * @returns 操作の完了で解決するPromise
   */
  const swapCheck: CheckSwap['onSwap'] = (from, to) =>
    void run(async () => {
      if (logo === null) return;
      const result = await callApi('POST', `${API}/logos/${logo.id}/recheck`, {
        from: { recordingId: from },
        to: { recordingId: to.recordingId },
      });
      if (!result.ok) {
        fail(result.status, result.body);
        await reload(logo.id);
        return;
      }
      setLocal(INITIAL_LOCAL);
      await reload(logo.id);
    });

  const activate = () =>
    run(async () => {
      if (logo === null) return;
      const result = await callApi('POST', `${API}/logos/${logo.id}/activate`);
      if (!result.ok) {
        fail(result.status, result.body);
        return;
      }
      router.push(`/settings/cm-skip?activated=${channelId}`);
    });

  /**
   * ロゴを削除して、手順1（別の録画）か局の一覧へ。読み込むとき：file＝別のファイルを選ぶ、recording＝録画を選び直す
   * （選んだファイルがこの画面に残っていれば。なければファイルから）。
   *
   * @param then 削除したあとの行き先
   * @returns 操作の完了で解決するPromise
   */
  const discard = (then: 'recording' | 'list' | 'file') =>
    run(async () => {
      setConfirmDiscard(false);
      if (logo !== null) {
        const result = await callApi('DELETE', `${API}/logos/${logo.id}`);
        if (!result.ok && result.status !== 404) {
          fail(result.status, result.body);
          return;
        }
      }
      if (then === 'list') {
        router.push('/settings/cm-skip');
        return;
      }
      setLogo(null);
      setJob(null);
      setPickedFrame(null);
      setRect(null);
      remember(null);
      if (then === 'file' || (imported && importFile === null)) {
        setImportFile(null);
        setImportIndex(null);
        setLocal({ ...INITIAL_LOCAL, method: 'import' });
      } else if (imported) {
        setLocal({ ...INITIAL_LOCAL, method: 'import', pick: 'recording' });
      } else {
        setLocal({ ...INITIAL_LOCAL, method: 'scan' });
      }
    });

  const quit = () => {
    if (discardNeedsConfirm(logo)) setConfirmDiscard(true);
    else void discard('list');
  };

  const frameIndex = logo === null ? null : selectedFrameIndex(logo, pickedFrame);
  const frameItem =
    frameIndex === null ? undefined : logo?.frames?.items.find((i) => i.index === frameIndex);
  const settled = logo?.status === 'ready' || logo?.status === 'failed';
  /** 手順2で出している場面（1枚） */
  const shownFrame = logo?.frames?.items[0];
  const backToResult = () => {
    setLocal(INITIAL_LOCAL);
    setPickedFrame(null);
    setRect(logo?.rect ?? null);
    setError(null);
  };

  // 確かめた録画の名前（代わり・入れ替えの録画は、ロゴを作る録画の一覧にないことがある）
  const checkRecordings = logo === null ? recordings : [...logo.checkRecordings, ...recordings];
  const uniformShare = logo?.uniformShare ?? null;
  const uniformNotice =
    uniformShare !== null && isUniformBackground(uniformShare) ? (
      <p className={shared.notice} data-tone="warn">
        {uniformBackgroundText(uniformShare)}
      </p>
    ) : null;
  const swap: CheckSwap | null =
    logo?.status === 'ready'
      ? { candidates: logo.recheckCandidates, disabled: busy, onSwap: swapCheck }
      : null;
  const rectFrameUrl =
    view.kind === 'rect' && logo !== null && frameItem !== undefined
      ? logoFileUrl(logo.id, frameItem.file)
      : null;
  const rectUniform = useRectBorderUniform(rectFrameUrl, logo?.frame ?? null, rect);

  const usableImport =
    importFile !== null &&
    importIndex !== null &&
    importFile.info.logos.some((l) => l.index === importIndex && l.problem === null);

  const content = (() => {
    switch (view.kind) {
      case 'method':
        return (
          <fieldset className={styles.recordings} aria-label={METHOD_ARIA}>
            {(
              [
                ['scan', METHOD_SCAN_LABEL, METHOD_SCAN_NOTE],
                ['import', METHOD_IMPORT_LABEL, METHOD_IMPORT_NOTE],
              ] as const
            ).map(([value, label, note]) => (
              <label key={value} className={styles.recording}>
                <input
                  type="radio"
                  name="cm-logo-method"
                  value={value}
                  checked={methodChoice === value}
                  disabled={busy}
                  onChange={() => {
                    setMethodChoice(value);
                  }}
                />
                <span className={styles.methodBody}>
                  <span className={styles.recordingName}>{label}</span>
                  <span className={styles.methodNote}>{note}</span>
                </span>
              </label>
            ))}
          </fieldset>
        );
      case 'import-file':
        return (
          <LogoFileImport
            picked={importFile}
            selectedIndex={importIndex}
            onPicked={(next) => {
              setImportFile(next);
              setImportIndex(null);
              setError(null);
            }}
            onSelect={setImportIndex}
            disabled={busy}
          />
        );
      case 'import-recording':
        return (
          <LogoRecordingPicker
            recordings={recordings}
            selected={recording}
            onSelect={setRecording}
            disabled={busy}
            note={IMPORT_RECORDING_NOTE}
          />
        );
      case 'place':
        return logo === null ? null : (
          <>
            {view.reason === null ? null : (
              <p className={shared.notice} data-tone="danger">
                {failureText(view.reason, 'frames')}
              </p>
            )}
            <LogoPlacement
              logo={logo}
              data={importData}
              problem={
                fit === null || logo.frame === null
                  ? null
                  : fitProblemText(fit, logo.imported?.sourceFrame ?? null, logo.frame)
              }
            />
          </>
        );
      case 'recording':
        return (
          <LogoRecordingPicker
            recordings={recordings}
            selected={recording}
            onSelect={setRecording}
            disabled={busy}
          />
        );
      case 'frames-wait':
        // 「別の場面にする」のあいだは、前の場面を薄くして出しておく（枠の大きさが変わらないように）
        return (
          <>
            <p className={styles.note}>{FRAME_NOTE}</p>
            <LogoFramePicker
              logoId={logo?.id ?? 0}
              frames={logo?.frames ?? null}
              waiting
              onPick={pickFrame}
            />
          </>
        );
      case 'frames-failed':
        return (
          <p className={shared.notice} data-tone="danger">
            {failureText(view.reason, 'frames')}
          </p>
        );
      case 'frame':
        return (
          <>
            <p className={styles.note}>{FRAME_NOTE}</p>
            {view.reason === null ? null : (
              <p className={shared.notice} data-tone="danger">
                {failureText(view.reason, 'frames')}
              </p>
            )}
            <LogoFramePicker
              logoId={logo?.id ?? 0}
              frames={logo?.frames ?? null}
              waiting={false}
              onPick={pickFrame}
            />
          </>
        );
      case 'rect':
        return logo?.frame == null || logo.display === null || frameItem === undefined ? null : (
          <>
            <LogoRectPicker
              imageUrl={logoFileUrl(logo.id, frameItem.file)}
              frame={logo.frame}
              display={logo.display}
              rect={rect}
              onChange={(next) => {
                setRect(next);
                setError(null);
              }}
              problem={
                problem !== null
                  ? { text: rectProblemText(problem), tone: problem === 'empty' ? 'plain' : 'warn' }
                  : rectUniform
                    ? { text: RECT_UNIFORM_HINT, tone: 'plain' }
                    : null
              }
              disabled={busy}
            />
          </>
        );
      case 'scanning':
        return (
          <>
            <ScanFrame logo={logo} />
            <LogoScanProgress title={SCANNING_TITLE} progress={progressView(job)} />
          </>
        );
      case 'checking':
        return (
          <>
            <LogoScanProgress
              title={imported ? IMPORT_CHECKING_TITLE : CHECKING_TITLE}
              progress={progressView(job)}
            />
            {logo !== null && logo.checkReplacements > 0 ? (
              <p className={shared.cardNote}>{REPLACING_NOTE}</p>
            ) : null}
            {uniformNotice}
            {logo === null ? null : (
              <LogoCheckView logo={logo} recordings={checkRecordings} showThreshold={false} />
            )}
          </>
        );
      case 'result':
        return logo === null ? null : (
          <>
            {logo.verdict === null ? null : (
              <p
                className={shared.notice}
                data-tone={
                  logo.verdict === 'good' ? 'ok' : logo.verdict === 'caution' ? 'warn' : 'danger'
                }
                role="status"
              >
                {verdictBandText(logo.verdict, logo.judgement, imported)}
              </p>
            )}
            {uniformNotice}
            <LogoCheckView logo={logo} recordings={checkRecordings} swap={swap} />
          </>
        );
      case 'failed':
        return (
          <div className={shared.notice} data-tone="danger" role="status">
            <p className={shared.strong}>{imported ? IMPORT_FAILED_TITLE : FAILED_TITLE}</p>
            <p>{failureText(view.reason, imported ? 'check' : 'scan')}</p>
          </div>
        );
      case 'used':
        return logo === null ? null : <LogoCheckView logo={logo} recordings={checkRecordings} />;
    }
  })();

  const buttons = footerButtons(view);

  function footerButtons(
    v: WizardView,
  ): { label: string; onClick: () => void; primary?: boolean; disabled?: boolean }[] {
    const another = imported
      ? { label: ANOTHER_FILE_LABEL, onClick: () => void discard('file') }
      : { label: ANOTHER_RECORDING_LABEL, onClick: () => void discard('recording') };
    const quitButton = { label: CANCEL_FLOW_LABEL, onClick: quit };
    const result = settled ? [{ label: RETURN_RESULT_LABEL, onClick: backToResult }] : [];
    switch (v.kind) {
      case 'method':
        return [
          {
            label: NEXT_LABEL,
            onClick: () => {
              setError(null);
              setLocal({ ...INITIAL_LOCAL, method: methodChoice });
            },
            primary: true,
          },
          quitButton,
        ];
      case 'import-file':
        return [
          {
            label: NEXT_LABEL,
            onClick: () => {
              setError(null);
              setLocal({ ...INITIAL_LOCAL, method: 'import', pick: 'recording' });
            },
            primary: true,
            disabled: !usableImport,
          },
          {
            label: METHOD_SCAN_LABEL,
            onClick: () => {
              setError(null);
              setMethodChoice('scan');
              setLocal({ ...INITIAL_LOCAL, method: 'scan' });
            },
          },
          quitButton,
        ];
      case 'import-recording':
        return [
          {
            label: IMPORT_USE_RECORDING_LABEL,
            onClick: () => void createImport(),
            primary: true,
            disabled: recording === null || !usableImport,
          },
          {
            label: RESELECT_FILE_LABEL,
            onClick: () => {
              setError(null);
              setLocal({ ...INITIAL_LOCAL, method: 'import' });
            },
          },
          quitButton,
        ];
      case 'place':
        return [
          {
            label: CHECK_LABEL,
            onClick: () => void check(),
            primary: true,
            disabled: fit !== null || importData === null,
          },
          // 場面が1枚のときは、別の場面を頼む（複数あれば、場面の上の「別の場面」で切り替える）
          ...((logo?.frames?.items.length ?? 0) <= 1
            ? [{ label: MORE_FRAMES_LABEL, onClick: () => void requestFrames() }]
            : []),
          { label: RESELECT_RECORDING_LABEL, onClick: () => void discard('recording') },
          another,
          quitButton,
        ];
      case 'recording':
        return [
          {
            label: USE_RECORDING_LABEL,
            onClick: () => void create(),
            primary: true,
            disabled: recording === null,
          },
          quitButton,
        ];
      case 'frames-wait':
        // 数秒の待ちなので、ボタンの並びは場面を選ぶときと同じにして、押せないようにしておく
        return [
          ...(error === null
            ? [
                { label: USE_FRAME_LABEL, onClick: () => undefined, primary: true, disabled: true },
                { label: MORE_FRAMES_LABEL, onClick: () => undefined, disabled: true },
              ]
            : [{ label: RETRY_FRAMES_LABEL, onClick: () => void requestFrames(), primary: true }]),
          { label: RESELECT_RECORDING_LABEL, onClick: () => void discard('recording') },
          ...(imported ? [another] : []),
          quitButton,
        ];
      case 'frames-failed':
        return [
          { label: RETRY_FRAMES_LABEL, onClick: () => void requestFrames(), primary: true },
          another,
          quitButton,
        ];
      case 'frame':
        return [
          ...(shownFrame === undefined
            ? []
            : [
                {
                  label: USE_FRAME_LABEL,
                  onClick: () => {
                    pickFrame(shownFrame.index);
                  },
                  primary: true,
                },
              ]),
          ...(v.canRequestMore
            ? [{ label: MORE_FRAMES_LABEL, onClick: () => void requestFrames() }]
            : []),
          ...result,
          ...(settled
            ? []
            : [{ label: RESELECT_RECORDING_LABEL, onClick: () => void discard('recording') }]),
          quitButton,
        ];
      case 'rect':
        return [
          {
            label: SCAN_LABEL,
            onClick: () => void scan(),
            primary: true,
            disabled: problem !== null,
          },
          {
            label: RESELECT_FRAME_LABEL,
            onClick: () => {
              setError(null);
              setLocal((prev) => ({ ...prev, pick: 'frame' }));
            },
          },
          ...result,
          quitButton,
        ];
      case 'scanning':
      case 'checking':
        return [{ label: CANCEL_SCAN_LABEL, onClick: () => void cancel() }];
      case 'result':
        if (imported) {
          return [
            {
              label: USE_LABEL,
              onClick: () => void activate(),
              primary: true,
              disabled: logo?.canActivate !== true,
            },
            another,
            quitButton,
          ];
        }
        return [
          {
            label: USE_LABEL,
            onClick: () => void activate(),
            primary: true,
            disabled: logo?.canActivate !== true,
          },
          {
            label: RESELECT_RECT_LABEL,
            onClick: () => {
              setLocal((prev) => ({ ...prev, pick: 'rect' }));
            },
          },
          another,
          quitButton,
        ];
      case 'failed':
        if (imported) {
          return [
            ...((logo?.frames?.items.length ?? 0) > 0 && fit === null
              ? [{ label: RECHECK_LABEL, onClick: () => void check(), primary: true }]
              : []),
            another,
            quitButton,
          ];
        }
        return [
          ...(frameIndex === null
            ? []
            : [
                {
                  label: RESELECT_RECT_LABEL,
                  onClick: () => {
                    setLocal((prev) => ({ ...prev, pick: 'rect' }));
                  },
                  primary: true,
                },
              ]),
          another,
          quitButton,
        ];
      case 'used':
        return logo?.status === 'retired' && logo.canActivate
          ? [{ label: ROLLBACK_LABEL, onClick: () => void activate(), primary: true }]
          : [];
    }
  }

  return (
    <section className={shared.card} aria-labelledby="cm-logo-create">
      <h2 id="cm-logo-create" className={shared.cardTitle}>
        {view.kind === 'used' ? USED_TITLE : imported ? IMPORT_TITLE : CREATE_TITLE}
      </h2>
      {view.kind === 'used' || step === null ? null : (
        <>
          <ol className={styles.steps} aria-label={imported ? IMPORT_STEPS_ARIA : STEPS_ARIA}>
            {steps.map((s, index) => (
              <li
                key={s.id}
                className={styles.step}
                data-state={index < stepIndex ? 'done' : undefined}
                {...(index === stepIndex ? { 'aria-current': 'step' as const } : {})}
              >
                <span className={styles.stepNumber}>{index + 1}</span>
                {s.label}
              </li>
            ))}
          </ol>
          <p className={styles.stepLine}>{stepLine(step, steps)}</p>
        </>
      )}
      {/* 場面の用意と場面を選ぶは同じ中身（場面を替えるたびに出し直さない） */}
      <div key={view.kind === 'frames-wait' ? 'frame' : view.kind} className={styles.stepBody}>
        {content}
      </div>
      {loadFailed ? (
        <p className={shared.notice} data-tone="warn" role="status">
          {LOAD_FAILED_TEXT}
        </p>
      ) : null}
      {error === null ? null : (
        <p className={shared.notice} data-tone="danger" role="status">
          {error}
        </p>
      )}
      {view.kind === 'result' && logo?.canActivate !== true ? (
        <p className={shared.cardNote}>
          {logo === null ? CANNOT_USE_TEXT : cannotUseText(logo.judgement)}
        </p>
      ) : null}
      {buttons.length === 0 ? null : (
        <div className={styles.footer}>
          {buttons.map((button) => (
            <button
              key={button.label}
              type="button"
              className={`${shared.button} ${button.primary === true ? shared.primary : ''}`}
              disabled={busy || button.disabled === true}
              aria-busy={busy}
              onClick={button.onClick}
            >
              {button.label}
            </button>
          ))}
        </div>
      )}
      <ConfirmDialog
        open={confirmDiscard}
        title={DISCARD_DIALOG_TITLE}
        lines={DISCARD_DIALOG_LINES}
        confirmLabel={DELETE_CONFIRM_LABEL}
        danger
        busy={busy}
        onConfirm={() => void discard('list')}
        onCancel={() => {
          setConfirmDiscard(false);
        }}
      />
    </section>
  );
}

/** 解析中に、選んだ場面と範囲を小さく表示する。ロゴの場面と範囲が決まっていなければ何も表示しない */
function ScanFrame({
  logo,
}: {
  /** 作っているロゴ */
  logo: CmLogoDetail | null;
}) {
  if (logo?.frame == null || logo.rect === null) return null;
  const index = selectedFrameIndex(logo, null);
  const item = index === null ? undefined : logo.frames?.items.find((i) => i.index === index);
  if (item === undefined) return null;
  const percent = rectPercent(logo.rect, logo.frame);
  return (
    <div className={styles.scanFrame}>
      {/* eslint-disable-next-line @next/next/no-img-element -- 認証つきの口から配る画像 */}
      <img className={styles.frameImage} src={logoFileUrl(logo.id, item.file)} alt="" />
      <span
        className={styles.rect}
        aria-hidden="true"
        style={{
          left: `${percent.left}%`,
          top: `${percent.top}%`,
          width: `${percent.width}%`,
          height: `${percent.height}%`,
        }}
      />
    </div>
  );
}
