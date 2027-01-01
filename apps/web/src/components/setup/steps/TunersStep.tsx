/**
 * 初期設定ウィザード（`/setup`）の手順2「チューナー」。チューナーのあるマシンと、チューナーの用途を決める。
 *
 * @see docs/design/setup-wizard.md §1
 * @module
 */
'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  type DetectedTuner,
  type SetupTaskView,
  epgCollectionGaps,
  isValidTunerCommand,
  isValidTunerName,
  stepBlockers,
} from '@mirune/shared/domain';
import { CUSTOM_COMMAND_NOTE } from '../../../lib/custom-command-messages';
import { type DetectResult, detectNotices, hasBlockingNotice } from '../../../lib/detect-messages';
import { epgGapTexts } from '../../../lib/settings-messages';
import {
  type LocalRow,
  deviceOfCommand,
  localRowsFrom,
  modelFieldOf,
  summarizeLocal,
} from '../../../lib/local-tuners';
import {
  BAND_NAMES,
  LOCAL_BUSY_ALL_NOTE,
  LOCAL_BUSY_NOTE,
  LOCAL_NONE_CHECKS,
  LOCAL_NONE_TEXT,
  LOCAL_UNVERIFIABLE_TEXT,
  MANAGE_B_LABEL,
  MANAGE_B_NOTE,
  REMOTE_CHECKING_LABEL,
  REMOTE_CHECK_BUTTON,
  REMOTE_EMPTY_TEXT,
  REMOTE_FAILED_CHECKS,
  REMOTE_FAILED_TEXT,
  REMOTE_HELP_NOTE,
  REMOTE_TITLE,
  REMOTE_URL_LABEL,
  REMOTE_URL_PLACEHOLDER,
  SHARED_MIRAKURUN_LABEL,
  SHARED_MIRAKURUN_NOTE,
  TUNERS_LEAD,
  RECHECK_BUTTON,
  TUNER_ADD_ROW_BUTTON,
  TUNER_CHECKING_BUTTON,
  TUNER_CHECKING_VALUE,
  TUNER_COMMAND_EXAMPLE,
  TUNER_DETAILS_NOTE,
  TUNER_DETAILS_SUMMARY,
  TUNER_MANUAL_INVALID_TEXT,
  TUNER_MANUAL_NOTE,
  TUNER_MANUAL_SUMMARY,
  TUNER_MODEL_NOTE,
  TUNER_MODEL_TITLE,
  TUNER_MORE_MACHINES_NOTE,
  TUNER_PLACES,
  TUNER_PLACE_TITLE,
  TUNER_USE_REMOTE_BUTTON,
  YIELD_INEFFECTIVE_NOTE,
  YIELD_LABEL,
  YIELD_NOTE,
  YIELD_SINGLE_TUNER_NOTE,
  DECODE_SETTING_IDS,
  DECODE_SETTING_LABEL,
  DECODE_SETTING_OPTIONS,
  type DecodeSettingId,
  decodeJudgmentText,
  bandCountText,
  blockerText,
  localFoundSub,
  localFoundTitle,
  remoteFoundText,
  reserveCountLabel,
  timeshiftCountLabel,
  tunerCountOption,
  tunerRemoveRowLabel,
  tunerUseText,
  TUNER_AUTO_NOTE,
  NO_RESERVE_MANUAL_TEXT,
  TUNER_ROLE_MODE_LABEL,
  TUNER_ROLE_MODE_OPTIONS,
  tunersDecidedText,
  yieldIneffective,
  setupFailureText,
} from '../../../lib/setup-messages';
import {
  type TunerBandId,
  assignRolesByCount,
  countBands,
  decideDeploymentPattern,
  roleCountsOf,
} from '../../../lib/setup-plan';
import { ChoiceChips } from '../../settings/ChoiceChips';
import { HostNotices } from '../../settings/DetectionResult';
import shared from '../../settings/Settings.module.css';
import styles from '../Setup.module.css';
import type { StepProps } from '../SetupWizard';
import { callApi, isTaskActive, useSetupTask } from '../api';
import { CheckList, CheckRow, ChoiceCards, Decided, Details } from '../parts';

type Place = 'local' | 'remote';

/**
 * 補足があるときだけ`sub`を渡す（exactOptionalPropertyTypes）
 *
 * @param sub - 補足（なければundefined）
 * @returns `sub`を持つオブジェクト、補足がなければ空のオブジェクト
 */
const optionalSub = (sub: string | undefined): { sub?: string } =>
  sub === undefined ? {} : { sub };

interface EditTuner {
  name: string;
  band: TunerBandId;
  command: string;
  remoteIndex: number | null;
}

type RoleCounts = Record<TunerBandId, { timeshift: number; reserve: number }>;

const BANDS: readonly TunerBandId[] = ['gr', 'bs_cs', 'any'];

/**
 * 既定：全部を全録用にする
 *
 * @param list - チューナーの一覧
 * @returns 放送ごとの、全録に使う本数と予約録画・視聴に使う本数
 */
function allTimeshift(list: readonly { band: TunerBandId }[]): RoleCounts {
  const counts: RoleCounts = {
    gr: { timeshift: 0, reserve: 0 },
    bs_cs: { timeshift: 0, reserve: 0 },
    any: { timeshift: 0, reserve: 0 },
  };
  for (const t of list) counts[t.band].timeshift += 1;
  return counts;
}

function countsFromServer(
  list: readonly { band: TunerBandId; role: 'timeshift' | 'reserve' | 'unused' }[],
): RoleCounts {
  const c = roleCountsOf(list);
  return {
    gr: { timeshift: c.gr.timeshift, reserve: c.gr.reserve },
    bs_cs: { timeshift: c.bs_cs.timeshift, reserve: c.bs_cs.reserve },
    any: { timeshift: c.any.timeshift, reserve: c.any.reserve },
  };
}

/**
 * 検出したチューナーの名前を、使える形にそろえる（同じ名前が複数あれば、相手での番号を添えて分ける）
 *
 * @param detected - 検出したチューナー
 * @returns 編集用のチューナーの一覧
 */
function fromDetected(detected: readonly DetectedTuner[]): EditTuner[] {
  const names = detected.map(
    (t, i) => t.name.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '') || `t${i + 1}`,
  );
  return detected.map((t, i) => {
    const name = names[i] ?? `t${i + 1}`;
    return {
      name: names.filter((n) => n === name).length > 1 ? `${name}-${t.index}` : name,
      band: t.band ?? 'gr',
      command: '',
      remoteIndex: t.index,
    };
  });
}

/** 受信できる放送ごとの、全録に使う本数と予約録画・視聴に使う本数 */
function RoleCountFields({
  list,
  counts,
  onChange,
}: {
  list: readonly { band: TunerBandId }[];
  counts: RoleCounts;
  onChange: (next: RoleCounts) => void;
}) {
  return (
    <div className={shared.fieldRow}>
      {BANDS.map((band) => {
        const total = list.filter((t) => t.band === band).length;
        if (total === 0) return null;
        const current = counts[band];
        const reserveMax = total - current.timeshift;
        return (
          <div key={band} className={styles.row}>
            <label className={shared.field}>
              <span className={shared.fieldLabel}>{timeshiftCountLabel(band)}</span>
              <select
                className={shared.select}
                value={current.timeshift}
                onChange={(event) => {
                  const timeshift = Number(event.target.value);
                  onChange({
                    ...counts,
                    [band]: { timeshift, reserve: Math.min(current.reserve, total - timeshift) },
                  });
                }}
              >
                {Array.from({ length: total + 1 }, (_, i) => total - i).map((n) => (
                  <option key={n} value={n}>
                    {tunerCountOption(n, n === total)}
                  </option>
                ))}
              </select>
            </label>
            <label className={shared.field}>
              <span className={shared.fieldLabel}>{reserveCountLabel(band)}</span>
              <select
                className={shared.select}
                value={Math.min(current.reserve, reserveMax)}
                onChange={(event) => {
                  onChange({
                    ...counts,
                    [band]: { timeshift: current.timeshift, reserve: Number(event.target.value) },
                  });
                }}
              >
                {Array.from({ length: reserveMax + 1 }, (_, i) => i).map((n) => (
                  <option key={n} value={n}>
                    {tunerCountOption(n, false)}
                  </option>
                ))}
              </select>
            </label>
          </div>
        );
      })}
    </div>
  );
}

/**
 * 手順2：チューナー。場所（このマシン／ネットワーク越しのマシン）を選ぶ。このマシンは、開くと自動でチューナーを確認し
 * （録画サーバーに一覧を頼む。全録が動作していてもよい）、見つかったものをそのまま使う。既定で全部を全録に使い、
 * 用途の割り当てや予約録画・視聴の仕組みは「使い方を変える・細かく設定する」にたたむ。
 * 「次へ」でマシンとチューナーを書く（手順の中に保存のボタンはない）。台数の検証は手順「全録する局」で行う
 */
export function TunersStep({ data, setControl, setSave, refresh }: StepProps) {
  const { recording } = data;
  // 受信の設定の手入力が使えるか（使えないときは、検出したチューナーの設定だけ。docs/design/tuner-command.md）
  const { customCommand } = recording;
  const localHost = recording.hosts.find((h) => h.kind === 'local');
  const remoteHost = recording.hosts.find((h) => h.kind !== 'local');
  const serverLocal = recording.tuners.filter((t) => t.hostId === localHost?.id);
  const serverRemote = recording.tuners.filter((t) => t.hostId === remoteHost?.id);
  const initialPlace: Place =
    serverLocal.length === 0 &&
    (serverRemote.length > 0 || (remoteHost !== undefined && !localHost))
      ? 'remote'
      : 'local';
  // 最後に保存したときの場所（場所を切り替えて保存したら、もう一方のマシンを片づける）
  const savedPlace = useRef<Place>(initialPlace);

  const [place, setPlace] = useState<Place>(initialPlace);
  const [issues, setIssues] = useState<string[]>([]);

  /* ---------- このマシン ---------- */
  // 登録済みの行のうち、検出した形のものは検出の結果に合わせ直す。ほかの行（手入力）は手入力の欄に残す
  const serverDetected = serverLocal.filter((t) => deviceOfCommand(t.command) !== null);
  const [manualList, setManualList] = useState<EditTuner[]>(() =>
    serverLocal
      .filter((t) => deviceOfCommand(t.command) === null)
      .map((t) => ({
        name: t.name,
        band: t.band,
        command: t.command ?? '',
        remoteIndex: null,
      })),
  );
  const [localId, setLocalId] = useState<number | null>(localHost?.id ?? null);
  const [localTaskId, setLocalTaskId] = useState<number | null>(null);
  // idle：まだ確認していない、checking：確認中、found：見つかった、none：見つからない、unverifiable：確認できなかった
  const [localState, setLocalState] = useState<
    'idle' | 'checking' | 'found' | 'none' | 'unverifiable'
  >('idle');
  const [localDetected, setLocalDetected] = useState<DetectedTuner[]>([]);
  const autoChecked = useRef(false);
  const [localCounts, setLocalCounts] = useState<RoleCounts>(() =>
    serverLocal.length > 0 ? countsFromServer(serverLocal) : allTimeshift([]),
  );
  // 確認が済むまでは、登録済みの行を見せる（確認のあとは、検出の結果）
  const localRows = useMemo<LocalRow[]>(
    () =>
      localState === 'found'
        ? localRowsFrom(
            localDetected,
            serverDetected.map((t) => ({ name: t.name, command: t.command })),
            new Set(manualList.map((m) => m.name)),
          )
        : localState === 'idle' || localState === 'checking'
          ? serverDetected.map((t) => ({
              name: t.name,
              band: t.band,
              command: t.command ?? '',
              device: deviceOfCommand(t.command) ?? '',
              busy: false,
              model: t.preset ?? '',
            }))
          : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [localState, localDetected, manualList],
  );
  const localList: EditTuner[] = useMemo(
    () => [
      ...localRows.map((r) => ({
        name: r.name,
        band: r.band,
        command: r.command,
        remoteIndex: null,
      })),
      ...manualList,
    ],
    [localRows, manualList],
  );
  const localSummary = summarizeLocal(localRows);

  useSetupTask(localTaskId, null, {
    onFinished: (task: SetupTaskView) => {
      const result = task.status === 'done' ? task.result : null;
      if (result?.kind === 'detect-tuners' && result.tuners.length > 0) {
        setLocalDetected(result.tuners);
        // 台数が前に登録したときと同じなら、手動で決めた本数を保つ。変わったときは、全部を全録に使う
        setLocalCounts((prev) =>
          result.tuners.length === serverLocal.length
            ? prev
            : allTimeshift(result.tuners.map((t) => ({ band: t.band ?? 'gr' }))),
        );
        setLocalState('found');
        return;
      }
      setLocalDetected([]);
      setLocalState(
        result?.kind === 'detect-tuners' && result.failure !== 'unverifiable'
          ? 'none'
          : 'unverifiable',
      );
    },
  });

  /** このマシンのチューナーを確認する（なければ、このマシンを先に作る） */
  const checkLocal = async () => {
    setLocalState('checking');
    try {
      let id = localId;
      if (id === null) {
        const created = await callApi<{ id: number }>('POST', '/api/setup/hosts', {
          kind: 'local',
          displayName: null,
          baseUrl: null,
        });
        if (!created.ok || created.body?.id === undefined) {
          setLocalState('unverifiable');
          return;
        }
        id = created.body.id;
        setLocalId(id);
      }
      const result = await callApi<{ taskId: number }>('POST', `/api/setup/hosts/${id}/detect`);
      if (!result.ok || result.body?.taskId === undefined) {
        setLocalState('unverifiable');
        return;
      }
      setLocalTaskId(result.body.taskId);
    } catch {
      setLocalState('unverifiable');
    }
  };
  // 「このマシン」を開いたとき・選んだときに、確認を自動で始める（フォーカスは動かさない）
  useEffect(() => {
    if (place !== 'local' || autoChecked.current) return;
    autoChecked.current = true;
    void checkLocal();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [place]);
  const localChecking = localState === 'checking';

  /* ---------- ネットワーク越しのマシン ---------- */
  const [remoteId, setRemoteId] = useState<number | null>(remoteHost?.id ?? null);
  const [url, setUrl] = useState(remoteHost?.baseUrl ?? '');
  const [checkedUrl, setCheckedUrl] = useState<string | null>(
    serverRemote.length > 0 ? (remoteHost?.baseUrl ?? null) : null,
  );
  const [remoteList, setRemoteList] = useState<EditTuner[]>(() =>
    serverRemote.map((t) => ({
      name: t.name,
      band: t.band,
      command: '',
      remoteIndex: t.remoteIndex,
    })),
  );
  const [remoteCounts, setRemoteCounts] = useState<RoleCounts>(() =>
    serverRemote.length > 0 ? countsFromServer(serverRemote) : allTimeshift([]),
  );
  const [detectTaskId, setDetectTaskId] = useState<number | null>(null);
  const [detection, setDetection] = useState<DetectResult | null>(null);
  const [detectError, setDetectError] = useState<'failed' | 'empty' | null>(null);
  const [starting, setStarting] = useState(false);
  const [yieldOn, setYieldOn] = useState(remoteHost?.yieldToOthers ?? false);
  const [decodeSetting, setDecodeSetting] = useState<DecodeSettingId>(
    remoteHost?.decodeSetting ?? 'auto',
  );
  const [sharedMirakurun, setSharedMirakurun] = useState(recording.deployment.pattern === 4);
  // 予約録画と視聴の仕組みを準備するか（既定はオフ。初期設定で配置を決めたあとは、決めた値）
  const [manageB, setManageB] = useState(
    recording.deployment.manageMirakcB && recording.deployment.pattern !== null,
  );
  // 使い方（用途）の決め方。既定はMiruneが自動で決める
  const [autoRoles, setAutoRoles] = useState(recording.roleMode === 'auto');

  const detectTask = useSetupTask(detectTaskId, null, {
    onFinished: (task: SetupTaskView) => {
      if (task.status === 'done' && task.result?.kind === 'detect-tuners') {
        setDetection(task.result);
        if (task.result.tuners.length === 0) {
          setDetectError('empty');
          return;
        }
        const list = fromDetected(task.result.tuners);
        setRemoteList(list);
        setRemoteCounts(allTimeshift(list));
        setCheckedUrl(url.trim());
      } else {
        setDetectError('failed');
      }
    },
  });
  const checking = starting || isTaskActive(detectTask);
  const urlOk = /^https?:\/\/[^\s/]+/.test(url.trim());
  const remoteChecked = checkedUrl !== null && checkedUrl === url.trim() && remoteList.length > 0;

  const check = async () => {
    setStarting(true);
    setDetectError(null);
    setDetection(null);
    try {
      const baseUrl = url.trim();
      let id = remoteId;
      if (id === null) {
        const created = await callApi<{ id: number }>('POST', '/api/setup/hosts', {
          kind: 'mirakurun',
          displayName: null,
          baseUrl,
        });
        if (!created.ok || created.body?.id === undefined) {
          setDetectError('failed');
          return;
        }
        id = created.body.id;
        setRemoteId(id);
      } else {
        const updated = await callApi('PUT', `/api/setup/hosts/${id}`, { baseUrl });
        if (!updated.ok) {
          setDetectError('failed');
          return;
        }
      }
      const result = await callApi<{ taskId: number }>('POST', `/api/setup/hosts/${id}/detect`);
      if (!result.ok || result.body?.taskId === undefined) {
        setDetectError('failed');
        return;
      }
      setDetectTaskId(result.body.taskId);
    } catch {
      setDetectError('failed');
    } finally {
      setStarting(false);
    }
  };

  /* ---------- いまの選択から決まること ---------- */
  const list = place === 'local' ? localList : remoteList;
  const counts = place === 'local' ? localCounts : remoteCounts;
  const shared4Early = place === 'remote' && sharedMirakurun;
  const withRoles = useMemo(
    () =>
      autoRoles
        ? // 自動：予約録画と視聴も準備するなら、全部を予約・視聴用で始め（全録する局を選ぶと、必要な分を全録用に上げる）、
          // 準備しないなら、全部を全録用のまま空けておく（docs/design/settings-rethink.md §6.3の3）
          list.map((t) => ({
            ...t,
            role: manageB && !shared4Early ? ('reserve' as const) : ('timeshift' as const),
          }))
        : assignRolesByCount(list, counts),
    [autoRoles, list, counts, manageB, shared4Early],
  );
  // 自分で決定するとき：全録に使用しないチューナーがない放送の種類は、全録していない局の番組表が更新されない
  // （この手順ではまだ局を選んでいないので、地デジ・BS・CSの全録していない局がある前提で見る）
  const epgTexts = useMemo(
    () =>
      autoRoles
        ? []
        : epgGapTexts(
            epgCollectionGaps({
              hosts: [{ id: 0, kind: place === 'local' ? 'local' : 'mirakurun' }],
              tuners: withRoles.map((t, i) => ({ id: i, hostId: 0, band: t.band, role: t.role })),
              channels: [
                { type: 'GR', timeshiftEnabled: false },
                { type: 'BS', timeshiftEnabled: false },
                { type: 'CS', timeshiftEnabled: false },
              ],
              assignedTunerIds: new Set(
                withRoles.flatMap((t, i) => (t.role === 'timeshift' ? [i] : [])),
              ),
            }),
          ),
    [autoRoles, place, withRoles],
  );
  const total = countBands(list);
  const timeshift = countBands(withRoles, 'timeshift');
  const timeshiftCount = withRoles.filter((t) => t.role === 'timeshift').length;
  const reserveCount = withRoles.filter((t) => t.role === 'reserve').length;
  const everyTimeshift = list.length > 0 && timeshiftCount === list.length;
  const shared4 = place === 'remote' && sharedMirakurun;
  const manualInvalid =
    place === 'local' &&
    (new Set(localList.map((t) => t.name)).size !== localList.length ||
      manualList.some((t) => !isValidTunerName(t.name) || !isValidTunerCommand(t.command)));

  // 検出の結果への注意（本数、ほかのソフトとの共用、復号）。errorがあるあいだは進めない
  const pattern = decideDeploymentPattern({
    hostKinds: [place === 'local' ? 'local' : 'mirakurun'],
    manageMirakcB: manageB,
    sharedMirakurun: shared4,
  });
  const notices =
    place === 'remote' && detection !== null && remoteChecked
      ? detectNotices(detection, { forMirune: timeshiftCount + reserveCount, pattern })
      : [];
  const blockingNotice = hasBlockingNotice(notices)
    ? (notices.find((n) => n.level === 'error')?.message ?? null)
    : null;

  const blockers = stepBlockers(2, {
    tunerPlace: place,
    tunerChecking: place === 'local' && localChecking,
    remoteChecked,
    tunerCount: list.length,
    // 自動のときは、全録する局を選んだあとに、サーバーと同じ関数で用途を決める
    timeshiftTunerCount: autoRoles ? list.length : timeshiftCount,
  });
  // 予約・視聴用が0本でも進める（予約録画と視聴はできないと知らせる）
  const noReserveManual = !autoRoles && manageB && !shared4 && reserveCount === 0;
  const first = blockers[0];
  const blocker =
    first !== undefined
      ? blockerText(first)
      : manualInvalid
        ? TUNER_MANUAL_INVALID_TEXT
        : blockingNotice;
  const ready = blocker === null;

  useEffect(() => {
    setControl({ blocker });
  }, [blocker, setControl]);

  /**
   * 「次へ」で、マシンとチューナー、用途、構成を書く。決まっていないまま戻るときは何も書かない
   *
   * @returns 進めるならtrue、手順の中で理由を出し済みならfalse、下のボタンの上に出す文があればその文
   */
  const save = async (): Promise<true | false | string> => {
    if (!ready) return true;
    setIssues([]);
    // 入力の誤り（issues）は手順の中に、それ以外の失敗は下の段に出す
    const fail = (result: { status: number } | null, list2?: string[]) => {
      if (list2 === undefined || list2.length === 0) return setupFailureText(result);
      setIssues(list2.map((issue) => `${issue}。`));
      return false;
    };
    try {
      // このマシンは、確認のために先に作ってあることがある（画面のデータにはまだ入っていない）
      let hostId: number | null = place === 'local' ? localId : remoteId;
      if (hostId === null) {
        const created = await callApi<{ id: number }>('POST', '/api/setup/hosts', {
          kind: 'local',
          displayName: null,
          baseUrl: null,
        });
        if (!created.ok || created.body?.id === undefined) return fail(created);
        hostId = created.body.id;
      }
      const saved = await callApi('PUT', `/api/setup/hosts/${hostId}/tuners`, {
        preset: place === 'local' ? modelFieldOf(localSummary.models) : null,
        tuners: withRoles.map((t) => ({
          name: t.name,
          band: t.band,
          role: t.role,
          command: place === 'local' ? t.command : null,
          remoteIndex: place === 'local' ? null : t.remoteIndex,
        })),
      });
      if (!saved.ok) return fail(saved, saved.body?.issues);
      if (place === 'remote') {
        const yielded = await callApi('PUT', `/api/setup/hosts/${hostId}`, {
          yieldToOthers: yieldOn,
          decodeSetting,
        });
        if (!yielded.ok) return fail(yielded);
      }
      // 場所を切り替えたときは、もう一方の場所のマシン（前に選んだもの）を片づける
      if (savedPlace.current !== place) {
        const otherIds = new Set(
          recording.hosts
            .filter((h) => (place === 'local' ? h.kind !== 'local' : h.kind === 'local'))
            .map((h) => h.id),
        );
        if (place === 'remote' && localId !== null) otherIds.add(localId);
        for (const otherId of otherIds) {
          const removed = await callApi('DELETE', `/api/setup/hosts/${otherId}`);
          if (!removed.ok) return fail(removed);
        }
        if (place === 'remote') setLocalId(null);
        if (place === 'local') {
          setRemoteId(null);
          setCheckedUrl(null);
          setRemoteList([]);
        }
      }
      const roles = await callApi('PUT', '/api/setup/tuners', {
        tuners: [],
        roleMode: autoRoles ? 'auto' : 'manual',
        deployment: { manageMirakcB: manageB, sharedMirakurun: shared4 },
      });
      if (!roles.ok) return fail(roles);
      savedPlace.current = place;
      refresh();
      return true;
    } catch {
      return fail(null);
    }
  };
  useEffect(() => {
    setSave(save);
    return () => {
      setSave(null);
    };
  });

  const rolesField = (
    <div className={shared.questionField}>
      <span className={shared.fieldLabel}>{TUNER_ROLE_MODE_LABEL}</span>
      <ChoiceChips
        label={TUNER_ROLE_MODE_LABEL}
        options={[
          { value: 'auto' as const, label: TUNER_ROLE_MODE_OPTIONS.auto },
          { value: 'manual' as const, label: TUNER_ROLE_MODE_OPTIONS.manual },
        ]}
        value={autoRoles ? 'auto' : 'manual'}
        onChange={(value) => {
          setAutoRoles(value === 'auto');
        }}
      />
      {autoRoles ? (
        <p className={shared.cardNote}>{TUNER_AUTO_NOTE}</p>
      ) : (
        <>
          <RoleCountFields
            list={place === 'local' ? localList : remoteList}
            counts={place === 'local' ? localCounts : remoteCounts}
            onChange={place === 'local' ? setLocalCounts : setRemoteCounts}
          />
          {noReserveManual ? (
            <p className={shared.notice} data-tone="warn" role="status">
              {NO_RESERVE_MANUAL_TEXT}
            </p>
          ) : null}
        </>
      )}
      {epgTexts.map((text) => (
        <p key={text} className={shared.notice} data-tone="warn" role="status">
          {text}
        </p>
      ))}
    </div>
  );

  const manageBField = (
    <div>
      <label className={shared.check}>
        <input
          type="checkbox"
          checked={manageB}
          onChange={(event) => {
            setManageB(event.target.checked);
          }}
        />
        {MANAGE_B_LABEL}
      </label>
      <p className={shared.cardNote}>{MANAGE_B_NOTE}</p>
    </div>
  );

  /** 見つからないチューナーの手入力（許可されているときのみ出す） */
  const manualEditor = (
    <>
      <p className={shared.cardNote}>{TUNER_MANUAL_NOTE}</p>
      {manualList.map((t, index) => (
        <div key={index} className={shared.fieldRow}>
          <label className={shared.field}>
            <span className={shared.fieldLabel}>名前</span>
            <input
              className={shared.input}
              type="text"
              maxLength={32}
              value={t.name}
              style={{ width: '8em' }}
              onChange={(event) => {
                const name = event.target.value;
                setManualList((prev) => prev.map((p, i) => (i === index ? { ...p, name } : p)));
              }}
            />
          </label>
          <label className={shared.field}>
            <span className={shared.fieldLabel}>受信できる放送</span>
            <select
              className={shared.select}
              value={t.band}
              onChange={(event) => {
                const band = event.target.value as TunerBandId;
                setManualList((prev) => prev.map((p, i) => (i === index ? { ...p, band } : p)));
                setLocalCounts((prev) => prev);
              }}
            >
              {BANDS.map((band) => (
                <option key={band} value={band}>
                  {BAND_NAMES[band]}
                </option>
              ))}
            </select>
          </label>
          <label className={`${shared.field} ${styles.grow}`}>
            <span className={shared.fieldLabel}>受信の設定</span>
            <input
              className={shared.input}
              type="text"
              maxLength={500}
              value={t.command}
              placeholder={TUNER_COMMAND_EXAMPLE}
              onChange={(event) => {
                const command = event.target.value;
                setManualList((prev) => prev.map((p, i) => (i === index ? { ...p, command } : p)));
              }}
            />
          </label>
          <button
            type="button"
            className={`${shared.button} ${styles.rowEnd}`}
            aria-label={tunerRemoveRowLabel(t.name)}
            onClick={() => {
              setManualList((prev) => prev.filter((_, i) => i !== index));
            }}
          >
            取り除く
          </button>
        </div>
      ))}
      <div className={shared.actions}>
        <button
          type="button"
          className={shared.button}
          onClick={() => {
            setManualList((prev) => [
              ...prev,
              {
                name: `x${prev.length + 1}`,
                band: 'gr',
                command: '',
                remoteIndex: null,
              },
            ]);
          }}
        >
          {TUNER_ADD_ROW_BUTTON}
        </button>
      </div>
    </>
  );

  return (
    <>
      <p className={styles.lead}>{TUNERS_LEAD}</p>
      <section className={shared.card} aria-labelledby="place-heading">
        <h2 id="place-heading" className={shared.cardTitle}>
          {TUNER_PLACE_TITLE}
        </h2>
        <ChoiceCards
          label={TUNER_PLACE_TITLE}
          value={place}
          options={[
            { value: 'local', ...TUNER_PLACES.local },
            { value: 'remote', ...TUNER_PLACES.remote },
          ]}
          onChange={setPlace}
        />
      </section>

      {place === 'local' ? (
        <section className={shared.card} aria-labelledby="model-heading">
          <h2 id="model-heading" className={shared.cardTitle}>
            {TUNER_MODEL_TITLE}
          </h2>
          <div role="status">
            {localChecking || localState === 'found' ? (
              <CheckList>
                {localChecking ? (
                  <CheckRow state="wait" title={TUNER_MODEL_TITLE} right={TUNER_CHECKING_VALUE} />
                ) : (
                  <CheckRow
                    state="ok"
                    title={localFoundTitle(localSummary.models, localSummary.total)}
                    {...optionalSub(
                      localFoundSub({
                        perModel: localSummary.perModel,
                        busy: localSummary.busy,
                        busyCount: localSummary.busyCount,
                        count: localRows.length,
                      }),
                    )}
                    right={tunerUseText(everyTimeshift, timeshift, autoRoles)}
                  />
                )}
              </CheckList>
            ) : null}
            {localState === 'none' || localState === 'unverifiable' ? (
              <>
                <p className={shared.notice} data-tone="danger" role="alert">
                  {localState === 'none' ? LOCAL_NONE_TEXT : LOCAL_UNVERIFIABLE_TEXT}
                </p>
                {localState === 'none' ? (
                  <CheckList>
                    {LOCAL_NONE_CHECKS.map((item) => (
                      <CheckRow
                        key={item.title}
                        title={item.title}
                        {...optionalSub('sub' in item ? item.sub : undefined)}
                      />
                    ))}
                  </CheckList>
                ) : null}
              </>
            ) : null}
            {localState === 'found' && localSummary.busyCount > 0 ? (
              <p className={shared.notice} data-tone="warn">
                {localSummary.busyCount === localRows.length
                  ? LOCAL_BUSY_ALL_NOTE
                  : LOCAL_BUSY_NOTE}
              </p>
            ) : null}
          </div>
          <div className={`${styles.row} ${styles.stackOnNarrow}`}>
            <button
              type="button"
              className={`${shared.button} ${
                localState === 'none' || localState === 'unverifiable' ? shared.primary : ''
              }`}
              disabled={localChecking}
              aria-busy={localChecking}
              onClick={() => {
                void checkLocal();
              }}
            >
              {localChecking ? TUNER_CHECKING_BUTTON : RECHECK_BUTTON}
            </button>
            {localState === 'none' || localState === 'unverifiable' ? (
              <button
                type="button"
                className={shared.button}
                onClick={() => {
                  setPlace('remote');
                }}
              >
                {TUNER_USE_REMOTE_BUTTON}
              </button>
            ) : null}
          </div>
          {localState === 'found' ? <p className={shared.cardNote}>{TUNER_MODEL_NOTE}</p> : null}
          {localState === 'none' || localState === 'unverifiable' ? (
            <>
              {customCommand.allowed ? null : (
                <p className={shared.cardNote}>{CUSTOM_COMMAND_NOTE}</p>
              )}
              {customCommand.allowed ? (
                <Details summary={TUNER_MANUAL_SUMMARY}>{manualEditor}</Details>
              ) : null}
            </>
          ) : null}
          {localList.length > 0 && !localChecking ? (
            <Details summary={TUNER_DETAILS_SUMMARY}>
              {manageBField}
              {rolesField}
              <p className={shared.cardNote}>{TUNER_DETAILS_NOTE}</p>
              <p className={shared.cardNote}>{TUNER_MORE_MACHINES_NOTE}</p>
              {localState === 'found' && customCommand.allowed ? manualEditor : null}
            </Details>
          ) : null}
        </section>
      ) : (
        <section className={shared.card} aria-labelledby="remote-heading">
          <h2 id="remote-heading" className={shared.cardTitle}>
            {REMOTE_TITLE}
          </h2>
          <div className={styles.row}>
            <label className={`${shared.field} ${styles.grow}`}>
              <span className={shared.fieldLabel}>{REMOTE_URL_LABEL}</span>
              <input
                className={shared.input}
                type="url"
                value={url}
                disabled={checking}
                placeholder={REMOTE_URL_PLACEHOLDER}
                onChange={(event) => {
                  setUrl(event.target.value);
                }}
              />
            </label>
            <button
              type="button"
              className={`${shared.button} ${styles.rowEnd}`}
              disabled={checking || !urlOk}
              aria-busy={checking}
              onClick={() => {
                void check();
              }}
            >
              {checking ? REMOTE_CHECKING_LABEL : REMOTE_CHECK_BUTTON}
            </button>
          </div>
          {remoteChecked ? (
            <>
              <CheckList>
                <CheckRow
                  state="ok"
                  title={remoteFoundText(remoteList.length, bandCountText(total))}
                  right={tunerUseText(everyTimeshift, timeshift, autoRoles)}
                />
              </CheckList>
              <HostNotices notices={notices} />
              <Details summary={TUNER_DETAILS_SUMMARY}>
                <div>
                  <label className={shared.check}>
                    <input
                      type="checkbox"
                      checked={yieldOn}
                      onChange={(event) => {
                        setYieldOn(event.target.checked);
                      }}
                    />
                    {YIELD_LABEL}
                  </label>
                  <p className={shared.cardNote}>{YIELD_NOTE}</p>
                  {yieldIneffective(remoteHost?.kind ?? 'mirakurun', detection?.software) ? (
                    <p className={shared.cardNote}>{YIELD_INEFFECTIVE_NOTE}</p>
                  ) : remoteList.length === 1 && yieldOn ? (
                    <p className={shared.notice} data-tone="warn">
                      {YIELD_SINGLE_TUNER_NOTE}
                    </p>
                  ) : null}
                </div>
                <div>
                  <label className={shared.field}>
                    <span className={shared.fieldLabel}>{DECODE_SETTING_LABEL}</span>
                    <select
                      className={shared.select}
                      value={decodeSetting}
                      onChange={(event) => {
                        setDecodeSetting(event.target.value as DecodeSettingId);
                      }}
                    >
                      {DECODE_SETTING_IDS.map((id) => (
                        <option key={id} value={id}>
                          {DECODE_SETTING_OPTIONS[id]}
                        </option>
                      ))}
                    </select>
                  </label>
                  {decodeSetting === 'auto' ? (
                    <p className={shared.cardNote}>
                      {detection?.decodeProbe !== undefined &&
                      detection.decodeProbe.result !== 'unknown'
                        ? decodeJudgmentText(
                            detection.decodeProbe.result,
                            new Date(detection.decodeProbe.checkedAt),
                          )
                        : decodeJudgmentText(
                            remoteHost?.decodeDetected ?? null,
                            remoteHost?.decodeCheckedAt ?? null,
                          )}
                    </p>
                  ) : null}
                </div>
                {manageBField}
                {rolesField}
                <div>
                  <label className={shared.check}>
                    <input
                      type="checkbox"
                      checked={sharedMirakurun}
                      onChange={(event) => {
                        setSharedMirakurun(event.target.checked);
                      }}
                    />
                    {SHARED_MIRAKURUN_LABEL}
                  </label>
                  <p className={shared.cardNote}>{SHARED_MIRAKURUN_NOTE}</p>
                </div>
                <p className={shared.cardNote}>{TUNER_MORE_MACHINES_NOTE}</p>
              </Details>
            </>
          ) : detectError !== null ? (
            <>
              <p className={shared.notice} data-tone="danger" role="alert">
                {detectError === 'empty' ? REMOTE_EMPTY_TEXT : REMOTE_FAILED_TEXT}
              </p>
              {detectError === 'failed' ? (
                <CheckList>
                  {REMOTE_FAILED_CHECKS.map((item) => (
                    <CheckRow key={item} title={item} />
                  ))}
                </CheckList>
              ) : null}
            </>
          ) : (
            <p className={shared.cardNote}>{REMOTE_HELP_NOTE}</p>
          )}
        </section>
      )}

      {issues.map((issue) => (
        <p key={issue} className={shared.notice} data-tone="danger" role="alert">
          {issue}
        </p>
      ))}
      {ready ? (
        <Decided>
          {tunersDecidedText({
            place,
            model:
              place === 'local' && localSummary.models.length === 1
                ? (localSummary.models[0] ?? null)
                : null,
            total,
            timeshift,
            allTimeshift: everyTimeshift,
            auto: autoRoles,
          })}
        </Decided>
      ) : null}
    </>
  );
}
