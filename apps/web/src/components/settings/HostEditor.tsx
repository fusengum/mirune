/**
 * チューナーのあるマシンの追加（AddHostForm）と、マシン1台の編集（HostCard）。
 *
 * マシン1台の編集は、名前、機種プリセットまたは検出からのチューナーの登録、用途、削除の依頼を扱う。
 * 設定の「マシンとチューナー」で使用する（初期設定のウィザードは、自分の画面で同じAPIを呼ぶ）。
 * 保存と削除の先（初期設定は各テーブルにそのまま、設定の画面は台数の検証と反映の確認を通す）は呼び出し側が決める。
 * マシンの追加と検出のAPIの先は、どちらの画面かを表す`api`で決める（初期設定のAPIは完了後に受け付けない）。
 * ネットワーク越しのマシンは、検出の結果（ソフトとバージョン、チューナー、復号）と注意（本数、ほかのソフトとの共用、復号）を出す。
 *
 * @see docs/design/tuner-command.md
 * @see docs/design/settings.md
 * @module
 */
'use client';

import { SERVER_DECODE_WARNING } from '@mirune/shared/mirakc-remote';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import {
  type DetectedTuner,
  type SetupTaskView,
  type TunerBand,
  isValidTunerCommand,
  isValidTunerName,
  localTunerCommand,
  switchesToAutoWithoutDetection,
} from '@mirune/shared/domain';
import type { CustomCommandPolicy } from '../../lib/custom-command';
import { CUSTOM_COMMAND_NOTE } from '../../lib/custom-command-messages';
import {
  type DetectFact,
  type DetectResult,
  detectNotices,
  hasBlockingNotice,
  localDetectFacts,
} from '../../lib/detect-messages';
import {
  CHANGED_TAG,
  CHANNELS_CHECK_BUTTON,
  LNB_CHECK_LABEL,
  LNB_COLUMN_LABEL,
  LNB_TABLE_NOTE,
  NO_TUNERS_TEXT,
  RENAME_BUTTON,
  SAVE_BAR_FIRST_NOTE,
  TUNER_PC_UPDATE_COMMAND,
  TUNER_PC_UPDATE_GUIDE,
  TUNER_PC_UPDATE_TEXT,
  TUNERS_EDIT_CANCEL,
  TUNERS_EDIT_LEAD,
  TUNERS_EDIT_TITLE,
  YIELD_CARD_NOTE,
} from '../../lib/machines-messages';
import { hostLabel, tunerLabels } from '../../lib/host-label';
import {
  type LocalSummary,
  localRowsFrom,
  mergeDetected,
  modelFieldOf,
  summarizeLocal,
} from '../../lib/local-tuners';
import type { SettingsHost, SettingsTuner } from '../../lib/settings-recording';
import {
  DETECT_EMPTY_TEXT,
  DETECT_FAILED_TEXT,
  HOST_ADDED_TEXT,
  HOST_NAME_LABEL,
  HOST_NAME_NOTE,
  LOCAL_DETECT_ADDED_TEXT,
  LOCAL_DETECT_NONE_NOTE,
  LOCAL_DETECT_NONE_TEXT,
  LOCAL_DETECT_SAME_TEXT,
  LOCAL_UNVERIFIABLE_TEXT,
  MANUAL_ADD_BUTTON,
  SAVE_FAILED_TEXT,
  TUNERS_SAVED_TEXT,
  DECODE_SETTING_IDS,
  DECODE_SETTING_LABEL,
  DECODE_SETTING_OPTIONS,
  type DecodeSettingId,
  YIELD_INEFFECTIVE_NOTE,
  YIELD_LABEL,
  YIELD_SINGLE_TUNER_NOTE,
  autoDecodeNeedsDetectionText,
  decodeJudgmentText,
  localMissingText,
  yieldIneffective,
} from '../../lib/setup-messages';
import { callApi, isTaskActive, useSetupTask } from '../setup/api';
import { ChannelImport } from './ChannelImport';
import { ChoiceChips } from './ChoiceChips';
import { DetectionFactList, DetectionFacts, HostNotices } from './DetectionResult';
import { type MachineApi, machineApiPaths } from './machine-api';
import shared from './Settings.module.css';
import { BAND_LABELS, type TunerRole, TUNER_ROLE_LABELS } from './tuner-labels';

/** 編集中のチューナー1台 */
export interface EditTuner {
  /** チューナーの名前 */
  name: string;
  /** 受信する放送の種類 */
  band: TunerBand;
  /** 用途 */
  role: TunerRole;
  /** 受信コマンド（画面では「受信の設定」と呼ぶ）。ないときは空文字 */
  command: string;
  /** ネットワーク越しのマシンでの番号。ないときはnull */
  remoteIndex: number | null;
  /** BS・CSのアンテナへ給電する（このマシンのチューナーのみ） */
  lnbPower: boolean;
}

/** 保存や検出の結果を知らせるバナー。`null`は何も出さない */
export type Notice = { tone: 'ok' | 'danger' | 'warn'; text: string } | null;

/** このマシンのチューナーの検出の結果（設定画面の「チューナーの検出」に出す） */
type LocalOutcome =
  | { kind: 'none' }
  | { kind: 'unverifiable' }
  | { kind: 'found'; summary: LocalSummary; added: number; missing: string[] };

const ROLE_OPTIONS = Object.keys(TUNER_ROLE_LABELS) as TunerRole[];
const ROLE_CHOICES = ROLE_OPTIONS.map((value) => ({ value, label: TUNER_ROLE_LABELS[value] }));
const BAND_OPTIONS = Object.keys(BAND_LABELS) as TunerBand[];

/* ---------- マシンの追加 ---------- */

/** マシンを追加するフォーム。このマシン（録画サーバー自身）かネットワーク越しのマシンを選択して登録する */
export function AddHostForm({
  api,
  hasLocal,
  disabled = false,
  onDone,
  setNotice,
}: {
  /** APIの先（どちらの画面か） */
  api: MachineApi;
  /** 操作を止める */
  disabled?: boolean;
  /** このマシン（録画サーバー自身）がすでに登録されているか。登録済みなら選択肢に出さない */
  hasLocal: boolean;
  /** 追加が済んだときに呼ぶ */
  onDone: () => void;
  /** 結果のバナーを出す */
  setNotice: (n: Notice) => void;
}) {
  const [kind, setKind] = useState<'local' | 'mirakurun'>(hasLocal ? 'mirakurun' : 'local');
  const [displayName, setDisplayName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const locked = busy || disabled;
  const submit = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await callApi('POST', machineApiPaths(api).hosts, {
        kind,
        displayName: displayName.trim() === '' ? null : displayName.trim(),
        baseUrl: kind === 'local' ? null : baseUrl.trim(),
      });
      if (!result.ok) {
        setNotice({ tone: 'danger', text: SAVE_FAILED_TEXT });
        return;
      }
      setNotice({ tone: 'ok', text: HOST_ADDED_TEXT });
      onDone();
    } catch {
      setNotice({ tone: 'danger', text: SAVE_FAILED_TEXT });
    } finally {
      setBusy(false);
    }
  };
  const urlOk = kind === 'local' || /^https?:\/\/[^\s/]+/.test(baseUrl.trim());
  return (
    <>
      <div className={shared.fieldRow}>
        <label className={shared.field}>
          <span className={shared.fieldLabel}>チューナーの場所</span>
          <select
            className={shared.select}
            value={kind}
            disabled={locked}
            onChange={(event) => {
              setKind(event.target.value as typeof kind);
            }}
          >
            {hasLocal ? null : (
              <option value="local">このマシン（録画サーバーに接続したチューナー）</option>
            )}
            <option value="mirakurun">
              ネットワーク越しのマシン（Mirakurunまたは互換のソフト）
            </option>
          </select>
        </label>
        <label className={shared.field}>
          <span className={shared.fieldLabel}>{HOST_NAME_LABEL}</span>
          <input
            className={shared.input}
            type="text"
            maxLength={40}
            value={displayName}
            disabled={locked}
            placeholder={kind === 'local' ? 'このマシン（録画サーバー）' : 'チューナーPC'}
            onChange={(event) => {
              setDisplayName(event.target.value);
            }}
          />
        </label>
        {kind === 'local' ? null : (
          <label className={shared.field}>
            <span className={shared.fieldLabel}>接続先のURL</span>
            <input
              className={shared.input}
              type="url"
              value={baseUrl}
              disabled={locked}
              placeholder="http://192.0.2.10:40772"
              style={{ minWidth: '18em' }}
              onChange={(event) => {
                setBaseUrl(event.target.value);
              }}
            />
          </label>
        )}
      </div>
      <p className={shared.cardNote}>{HOST_NAME_NOTE}</p>
      <div className={shared.actions}>
        <button
          type="button"
          className={`${shared.button} ${shared.primary}`}
          disabled={locked || !urlOk}
          aria-busy={busy}
          onClick={() => {
            void submit();
          }}
        >
          マシンを登録
        </button>
      </div>
    </>
  );
}

/* ---------- マシン1台（名前、チューナーの登録） ---------- */

/** チューナーの一覧の保存の入力 */
export interface SaveTunersInput {
  /** 選択した機種プリセット。ないときはnull */
  preset: string | null;
  /** 保存するチューナー */
  tuners: {
    name: string;
    band: TunerBand;
    role: TunerRole;
    /** 受信コマンド。ないときはnull */
    command: string | null;
    remoteIndex: number | null;
    lnbPower: boolean;
  }[];
}

/** マシン1台のカード。名前、チューナーの登録、用途、削除の依頼を扱う */
export function HostCard({
  api,
  host,
  tuners,
  newTunerRole,
  pattern = null,
  channelImport = false,
  timeshiftActive = false,
  disabled = false,
  customCommand,
  statusText,
  statusTone = 'muted',
  roles,
  rolesLocked,
  changedTunerIds,
  onRoleChange,
  tunerNotes,
  yieldOn,
  yieldChanged,
  onYieldChange,
  decodeSetting,
  decodeChanged,
  onDecodeChange,
  onDecodeDetected,
  saveBlocked,
  applyControl,
  onRename,
  onSaveTuners,
  onRequestDelete,
}: {
  /** APIの先（どちらの画面か） */
  api: MachineApi;
  /** 対象のマシン */
  host: SettingsHost;
  /** マシンのチューナー */
  tuners: readonly SettingsTuner[];
  /** 新しく追加するチューナーの用途の初期値（初期設定は全録用、設定画面は使わない） */
  newTunerRole: TunerRole;
  /** 配置パターン（deployment.pattern）。4（既存のMirakurunの共用）のときは、相手が復号できるかを注意に使う */
  pattern?: number | null;
  /** 局の取り込みを出すか（設定画面のみ。初期設定は「チャンネルを調べる」で取り込む） */
  channelImport?: boolean;
  /** 全録している局がある（局の取り込みの説明を出し分ける。このマシンでは、全録中は新しい局を検出できない） */
  timeshiftActive?: boolean;
  /** 操作を止める */
  disabled?: boolean;
  /** 受信の設定の手入力が使えるか。使えないときは、受信の設定を表示のみにする */
  customCommand: CustomCommandPolicy;
  /** 見出しの横に出す状態（「動作中（前回の確認…）」） */
  statusText?: string;
  /** 状態の色 */
  statusTone?: 'ok' | 'danger' | 'muted';
  /** チューナーID → 用途（画面の下のバーで保存する下書き。自動のときはMiruneが決めた値） */
  roles: ReadonlyMap<number, TunerRole>;
  /** 用途を選択できない（自動、保存中） */
  rolesLocked: boolean;
  /** 用途を変更して、まだ保存していないチューナーのID */
  changedTunerIds: ReadonlySet<number>;
  /** 用途を変更したときに呼ぶ */
  onRoleChange: (tunerId: number, role: TunerRole) => void;
  /** 表の下に出す文（その種類のチューナーが1台しかないときなど） */
  tunerNotes: readonly string[];
  /** ほかの録画に譲る・復号する場所の下書き（ネットワーク越しのマシンのみ） */
  yieldOn: boolean;
  /** 譲る設定を変更して、まだ保存していない */
  yieldChanged: boolean;
  /** 譲る設定を変更したときに呼ぶ */
  onYieldChange: (next: boolean) => void;
  /** 復号する場所の下書き */
  decodeSetting: DecodeSettingId;
  /** 復号する場所を変更して、まだ保存していない */
  decodeChanged: boolean;
  /** 復号する場所を変更したときに呼ぶ */
  onDecodeChange: (next: DecodeSettingId) => void;
  /** 検出で復号する場所を判定できたときに呼ぶ（検出は判定の結果をマシンの行にも書くが、画面の設定は読み直すまで古い） */
  onDecodeDetected?: (result: 'upstream' | 'server') => void;
  /** バーに保存していない変更がある（一覧の保存で画面を読み直すと、バーの変更が消えるので保存させない） */
  saveBlocked: boolean;
  /** 一覧の編集の中に置く、反映のタイミングの選択 */
  applyControl: ReactNode;
  /** 名前の保存。保存できたらtrue */
  onRename: (displayName: string | null) => Promise<boolean>;
  /** チューナーの一覧の保存。保存できなければ理由を返す */
  onSaveTuners: (
    input: SaveTunersInput,
  ) => Promise<{ ok: boolean; issues: string[]; cancelled?: boolean; message?: string }>;
  /** 削除の確認を出す依頼 */
  onRequestDelete: () => void;
}) {
  const [notice, setNotice] = useState<Notice>(null);
  const [displayName, setDisplayName] = useState(host.displayName ?? '');
  const [renaming, setRenaming] = useState(false);
  const [importing, setImporting] = useState(false);
  const [list, setList] = useState<EditTuner[]>(() => fromServer(tuners));
  /** チューナーの一覧を編集している（検出の結果、手動の追加）。ふだんは用途の表のみを出す */
  const [editing, setEditing] = useState(false);
  // このマシン：機種の欄（検出した機種名。保存のときに書く）と、検出の結果
  const [model, setModel] = useState<string | null>(tuners[0]?.preset ?? null);
  const [localOutcome, setLocalOutcome] = useState<LocalOutcome | null>(null);
  const listRef = useRef(list);
  useEffect(() => {
    listRef.current = list;
  });
  const [busy, setBusy] = useState(false);
  const locked = busy || disabled;
  const [detectTaskId, setDetectTaskId] = useState<number | null>(null);
  const [detection, setDetection] = useState<DetectResult | null>(null);
  const [issues, setIssues] = useState<string[]>([]);
  // マシンの見出しの下に並べるので、マシンの中での呼び方（「チューナー1」）。内部の名前は出さない
  const labels = tunerLabels(tuners, [host]);

  const detectTask = useSetupTask(detectTaskId, null, {
    onFinished: (task: SetupTaskView) => {
      if (host.kind === 'local') {
        const result = task.status === 'done' ? task.result : null;
        if (result?.kind !== 'detect-tuners') {
          setLocalOutcome({ kind: 'unverifiable' });
        } else if (result.tuners.length === 0) {
          setLocalOutcome({ kind: result.failure === 'unverifiable' ? 'unverifiable' : 'none' });
        } else {
          // 登録済みの行は用途などをそのまま保ち、新しく見つかったチューナーを「使わない」で足す。見つからなかった行は残す
          const merged = mergeDetected(listRef.current, result.tuners);
          setList((prev) => [
            ...prev,
            ...merged.added.map((r) => ({
              name: r.name,
              band: r.band,
              role: 'unused' as const,
              command: r.command,
              remoteIndex: null,
              lnbPower: false,
            })),
          ]);
          const summary = summarizeLocal(localRowsFrom(result.tuners, listRef.current));
          setModel(modelFieldOf(summary.models));
          setLocalOutcome({
            kind: 'found',
            summary,
            added: merged.added.length,
            missing: merged.missing,
          });
          if (merged.added.length > 0) setEditing(true);
        }
        return;
      }
      if (task.status === 'done' && task.result?.kind === 'detect-tuners') {
        const detected = task.result.tuners;
        setDetection(task.result);
        const probed = task.result.decodeProbe?.result;
        if (probed !== undefined && probed !== 'unknown') onDecodeDetected?.(probed);
        if (detected.length === 0) {
          setNotice({ tone: 'warn', text: DETECT_EMPTY_TEXT });
          return;
        }
        const names = detected.map(
          (t: DetectedTuner, i) =>
            t.name.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '') || `t${i + 1}`,
        );
        setList(
          detected.map((t: DetectedTuner, i) => {
            const name = names[i] ?? `t${i + 1}`;
            return {
              // 同じ名前のチューナーが複数あるとき（同じ機種の複数台）は、相手での番号を添えて分ける
              name: names.filter((n) => n === name).length > 1 ? `${name}-${t.index}` : name,
              band: t.band ?? 'gr',
              role: newTunerRole,
              command: '',
              remoteIndex: t.index,
              lnbPower: false,
            };
          }),
        );
        setEditing(true);
      } else if (task.status === 'failed') {
        setNotice({ tone: 'danger', text: DETECT_FAILED_TEXT });
      }
    },
  });

  const saveName = async () => {
    const next = displayName.trim() === '' ? null : displayName.trim();
    if ((next ?? '') !== (host.displayName?.trim() ?? '') && !(await onRename(next))) return;
    setRenaming(false);
  };

  // 判定の結果：いま検出した結果があればそれ、なければ保存してある結果（検出はマシンの行にも書く）
  const probe = detection?.decodeProbe;
  const judgment =
    probe !== undefined && probe.result !== 'unknown'
      ? decodeJudgmentText(probe.result, new Date(probe.checkedAt))
      : decodeJudgmentText(host.decodeDetected, host.decodeCheckedAt);

  // 録画サーバーで復号するネットワーク越しのマシン：動かし続け、チューナーのあるマシンで復号するよう警告する
  // （docs/design/tuner-pc-decode.md §2、§3.5）
  const detectedNow =
    probe !== undefined && probe.result !== 'unknown' ? probe.result : host.decodeDetected;
  // 判定の結果がないまま「自動で判定する」へ変えると録画サーバーで復号するので、先に検出してもらう（保存はバーで断る）
  const needsDetection =
    detectedNow === null &&
    switchesToAutoWithoutDetection(
      { kind: host.kind, decodeSetting: host.decodeSetting, decodeDetected: null },
      decodeSetting,
    );
  const decodesOnServer =
    host.kind !== 'local' &&
    (decodeSetting === 'server' || (decodeSetting === 'auto' && detectedNow === 'server'));

  const saveTuners = async () => {
    setBusy(true);
    setIssues([]);
    setNotice(null);
    try {
      const result = await onSaveTuners({
        preset: host.kind === 'local' ? model : null,
        tuners: list.map((t) => ({
          name: t.name,
          band: t.band,
          role: t.role,
          command: host.kind === 'local' ? t.command : null,
          remoteIndex: host.kind === 'local' ? null : t.remoteIndex,
          lnbPower: host.kind === 'local' && t.band !== 'gr' && t.lnbPower,
        })),
      });
      if (result.cancelled === true) return;
      if (!result.ok) {
        setIssues(result.issues);
        if (result.issues.length === 0) setNotice({ tone: 'danger', text: SAVE_FAILED_TEXT });
        return;
      }
      setNotice({ tone: 'ok', text: result.message ?? TUNERS_SAVED_TEXT });
    } finally {
      setBusy(false);
    }
  };

  const cancelEdit = () => {
    setList(fromServer(tuners));
    setEditing(false);
    setIssues([]);
    setLocalOutcome(null);
    setDetection(null);
  };

  const detect = async () => {
    setNotice(null);
    setDetection(null);
    const result = await callApi<{ taskId: number }>(
      'POST',
      machineApiPaths(api).detect(host.id),
    ).catch(() => null);
    if (result?.body?.taskId !== undefined && result.ok) setDetectTaskId(result.body.taskId);
    else setNotice({ tone: 'danger', text: DETECT_FAILED_TEXT });
  };

  // 検出の結果への注意。Miruneが使う本数は、表の用途を変えるたびに変わる。errorがあるあいだは保存できない
  const hostNotices =
    detection === null
      ? []
      : detectNotices(detection, {
          forMirune: list.filter((t) => t.role !== 'unused').length,
          pattern,
        });
  const noticeBlocks = hasBlockingNotice(hostNotices);

  const listValid =
    list.length > 0 &&
    list.every(
      (t) => isValidTunerName(t.name) && (host.kind !== 'local' || isValidTunerCommand(t.command)),
    );

  return (
    <section className={shared.card} aria-label={hostLabel(host)}>
      <div className={shared.hostHead}>
        <div>
          <h2 className={`${shared.cardTitle} ${shared.hostName}`}>{hostLabel(host)}</h2>
          <span className={shared.hostPlace}>
            {host.kind === 'local' ? 'このマシン（録画サーバー）' : 'ネットワーク越し'}
            {host.baseUrl === null ? '' : `・${hostOf(host.baseUrl)}`}
          </span>
        </div>
        {statusText === undefined ? null : (
          <span className={statusTone === 'muted' ? shared.muted : shared[statusTone]}>
            {statusText}
          </span>
        )}
      </div>
      {host.needsUpdate === true ? (
        <div>
          <p className={shared.notice} data-tone="warn">
            {TUNER_PC_UPDATE_TEXT}
          </p>
          <p>{TUNER_PC_UPDATE_GUIDE}</p>
          <p>
            <code className="break-all">{TUNER_PC_UPDATE_COMMAND}</code>
          </p>
        </div>
      ) : null}
      {renaming ? (
        <div className={shared.fieldRow}>
          <label className={shared.field}>
            <span className={shared.fieldLabel}>{HOST_NAME_LABEL}</span>
            <input
              className={shared.input}
              type="text"
              maxLength={40}
              value={displayName}
              disabled={disabled}
              placeholder={hostLabel({ ...host, displayName: null })}
              onChange={(event) => {
                setDisplayName(event.target.value);
              }}
            />
          </label>
          <div className={shared.actions}>
            <button
              type="button"
              className={shared.button}
              disabled={disabled}
              onClick={() => {
                void saveName();
              }}
            >
              名前を保存
            </button>
          </div>
        </div>
      ) : null}

      {editing ? null : tuners.length === 0 ? (
        <p className={shared.muted}>{NO_TUNERS_TEXT}</p>
      ) : (
        <div className={shared.tableWrap}>
          <table className={`${shared.table} ${shared.roleTable}`}>
            <thead>
              <tr>
                <th scope="col">チューナー</th>
                <th scope="col">受信できる放送</th>
                <th scope="col">用途</th>
              </tr>
            </thead>
            <tbody>
              {tuners.map((tuner) => {
                const label = labels.get(tuner.id)?.short ?? '';
                return (
                  <tr key={tuner.id}>
                    <th scope="row">{label}</th>
                    <td data-label="受信できる放送">{BAND_LABELS[tuner.band]}</td>
                    <td data-label="用途">
                      <span className={shared.roleCell}>
                        <ChoiceChips
                          label={`${hostLabel(host)}の${label}の用途`}
                          options={ROLE_CHOICES}
                          value={roles.get(tuner.id) ?? tuner.role}
                          disabled={rolesLocked || locked}
                          onChange={(role) => {
                            onRoleChange(tuner.id, role);
                          }}
                        />
                        {changedTunerIds.has(tuner.id) ? (
                          <span className={shared.changedTag}>{CHANGED_TAG}</span>
                        ) : null}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {editing
        ? null
        : tunerNotes.map((text) => (
            <p key={text} className={shared.cardNote}>
              {text}
            </p>
          ))}

      {host.kind === 'local' ? null : (
        <div className={shared.hostOptions}>
          <label className={shared.optionCheck}>
            <input
              type="checkbox"
              checked={yieldOn}
              disabled={locked}
              onChange={(event) => {
                onYieldChange(event.target.checked);
              }}
            />
            <span>
              <span className={shared.strong}>
                {YIELD_LABEL}
                {yieldChanged ? <span className={shared.changedTag}>{CHANGED_TAG}</span> : null}
              </span>
              <span className={shared.cardNote}>
                {yieldIneffective(host.kind, detection?.software)
                  ? YIELD_INEFFECTIVE_NOTE
                  : YIELD_CARD_NOTE}
              </span>
              {tuners.length === 1 && yieldOn ? (
                <span className={shared.notice} data-tone="warn">
                  {YIELD_SINGLE_TUNER_NOTE}
                </span>
              ) : null}
            </span>
          </label>
          <label className={shared.field}>
            <span className={shared.strong}>
              {DECODE_SETTING_LABEL}
              {decodeChanged ? <span className={shared.changedTag}>{CHANGED_TAG}</span> : null}
            </span>
            <select
              className={shared.select}
              value={decodeSetting}
              disabled={locked}
              onChange={(event) => {
                onDecodeChange(event.target.value as DecodeSettingId);
              }}
            >
              {DECODE_SETTING_IDS.map((id) => (
                <option key={id} value={id}>
                  {DECODE_SETTING_OPTIONS[id]}
                </option>
              ))}
            </select>
            {needsDetection ? (
              <span className={shared.notice} data-tone="danger" role="alert">
                {autoDecodeNeedsDetectionText()}
              </span>
            ) : decodeSetting === 'auto' ? (
              <span className={shared.cardNote}>{judgment}</span>
            ) : null}
            {decodesOnServer ? (
              <span className={shared.notice} data-tone="warn">
                {SERVER_DECODE_WARNING}
              </span>
            ) : null}
          </label>
        </div>
      )}

      {host.kind === 'local' && localOutcome !== null ? (
        <LocalOutcomeView outcome={localOutcome} />
      ) : null}
      {host.kind !== 'local' && detection !== null ? <DetectionFacts result={detection} /> : null}

      {editing ? (
        <>
          <div className={shared.divider} />
          <h3 className={shared.fieldLabel}>{TUNERS_EDIT_TITLE}</h3>
          <p className={shared.cardNote}>{TUNERS_EDIT_LEAD}</p>
          {customCommand.allowed || host.kind !== 'local' ? null : (
            <p className={shared.cardNote}>{CUSTOM_COMMAND_NOTE}</p>
          )}
          {list.length > 0 ? (
            <div className={shared.tableWrap}>
              <table className={`${shared.table} ${shared.formTable}`}>
                <thead>
                  <tr>
                    <th scope="col">名前</th>
                    <th scope="col">受信できる放送</th>
                    <th scope="col">用途</th>
                    {host.kind === 'local' ? <th scope="col">{LNB_COLUMN_LABEL}</th> : null}
                    {host.kind === 'local' ? (
                      <th scope="col">受信の設定</th>
                    ) : (
                      <th scope="col">接続先での番号</th>
                    )}
                    <th scope="col"></th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((t, index) => {
                    const update = (patch: Partial<EditTuner>) => {
                      setList((prev) =>
                        prev.map((row, i) => (i === index ? { ...row, ...patch } : row)),
                      );
                    };
                    return (
                      <tr key={index}>
                        <td data-label="名前">
                          <input
                            className={shared.input}
                            style={{ minWidth: '6em', width: '7em' }}
                            value={t.name}
                            aria-label={`${index + 1}台目の名前`}
                            aria-invalid={!isValidTunerName(t.name)}
                            disabled={locked}
                            onChange={(event) => {
                              update({ name: event.target.value });
                            }}
                          />
                        </td>
                        <td data-label="受信できる放送">
                          <select
                            className={shared.select}
                            value={t.band}
                            aria-label={`${t.name}の受信できる放送`}
                            disabled={locked}
                            onChange={(event) => {
                              update({ band: event.target.value as TunerBand });
                            }}
                          >
                            {BAND_OPTIONS.map((b) => (
                              <option key={b} value={b}>
                                {BAND_LABELS[b]}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td data-label="用途">
                          <select
                            className={shared.select}
                            value={t.role}
                            aria-label={`${t.name}の用途`}
                            disabled={locked}
                            onChange={(event) => {
                              update({ role: event.target.value as TunerRole });
                            }}
                          >
                            {ROLE_OPTIONS.map((r) => (
                              <option key={r} value={r}>
                                {TUNER_ROLE_LABELS[r]}
                              </option>
                            ))}
                          </select>
                        </td>
                        {host.kind === 'local' ? (
                          <td data-label={LNB_COLUMN_LABEL}>
                            {t.band === 'gr' ? (
                              <span className={shared.muted}>—</span>
                            ) : (
                              <label className={shared.check}>
                                <input
                                  type="checkbox"
                                  checked={t.lnbPower}
                                  aria-label={`${t.name}の${LNB_COLUMN_LABEL}`}
                                  disabled={locked}
                                  onChange={(event) => {
                                    update({ lnbPower: event.target.checked });
                                  }}
                                />
                                {LNB_CHECK_LABEL}
                              </label>
                            )}
                          </td>
                        ) : null}
                        <td data-label={host.kind === 'local' ? '受信の設定' : '接続先での番号'}>
                          {host.kind === 'local' ? (
                            customCommand.allowed ? (
                              <input
                                className={shared.input}
                                style={{ minWidth: '22em', width: '100%' }}
                                value={t.command}
                                aria-label={`${t.name}の受信の設定`}
                                aria-invalid={!isValidTunerCommand(t.command)}
                                disabled={locked}
                                onChange={(event) => {
                                  update({ command: event.target.value });
                                }}
                              />
                            ) : (
                              <code aria-label={`${t.name}の受信の設定`}>{t.command}</code>
                            )
                          ) : (
                            <span className={shared.muted}>{t.remoteIndex ?? '—'}</span>
                          )}
                        </td>
                        <td>
                          <button
                            type="button"
                            className={shared.button}
                            disabled={locked}
                            onClick={() => {
                              setList((prev) => prev.filter((_, i) => i !== index));
                            }}
                          >
                            削除
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className={shared.muted}>チューナーはまだ登録されていません。</p>
          )}
          {host.kind === 'local' && list.some((t) => t.band !== 'gr') ? (
            <p className={shared.cardNote}>{LNB_TABLE_NOTE}</p>
          ) : null}
          <HostNotices notices={hostNotices} />
          {issues.map((issue) => (
            <p key={issue} className={shared.notice} data-tone="danger">
              {issue}
            </p>
          ))}
          {saveBlocked ? <p className={shared.cardNote}>{SAVE_BAR_FIRST_NOTE}</p> : null}
          <div className={shared.fieldRow}>
            {applyControl}
            <div className={shared.actions}>
              <button
                type="button"
                className={`${shared.button} ${shared.primary}`}
                disabled={locked || saveBlocked || (!listValid && list.length > 0) || noticeBlocks}
                aria-busy={busy}
                onClick={() => {
                  void saveTuners();
                }}
              >
                チューナーを保存
              </button>
              <button
                type="button"
                className={shared.button}
                disabled={locked}
                onClick={cancelEdit}
              >
                {TUNERS_EDIT_CANCEL}
              </button>
            </div>
          </div>
        </>
      ) : null}

      {channelImport && importing ? (
        <>
          <div className={shared.divider} />
          <ChannelImport
            hostId={host.id}
            isLocal={host.kind === 'local'}
            hasBsCs={tuners.some((t) => t.band !== 'gr')}
            lnbPower={tuners.some((t) => t.band !== 'gr' && t.lnbPower)}
            timeshiftActive={timeshiftActive}
            disabled={disabled}
          />
        </>
      ) : null}
      {notice === null ? null : (
        <p className={shared.notice} data-tone={notice.tone} data-toast="" role="status">
          {notice.text}
        </p>
      )}
      <div className={`${shared.actions} ${shared.hostActions}`}>
        <button
          type="button"
          className={shared.button}
          disabled={locked || isTaskActive(detectTask)}
          aria-busy={isTaskActive(detectTask)}
          onClick={() => {
            void detect();
          }}
        >
          {isTaskActive(detectTask) ? '検出中…' : 'チューナーを検出'}
        </button>
        {host.kind === 'local' && customCommand.allowed ? (
          <button
            type="button"
            className={shared.button}
            disabled={locked}
            onClick={() => {
              setList((prev) => [
                ...prev,
                {
                  name: `x${prev.length + 1}`,
                  band: 'gr',
                  role: 'unused',
                  command: localTunerCommand('/dev/dvb/adapter0/frontend0'),
                  remoteIndex: null,
                  lnbPower: false,
                },
              ]);
              setEditing(true);
            }}
          >
            {MANUAL_ADD_BUTTON}
          </button>
        ) : null}
        {channelImport ? (
          <button
            type="button"
            className={shared.button}
            aria-expanded={importing}
            onClick={() => {
              setImporting((open) => !open);
            }}
          >
            {CHANNELS_CHECK_BUTTON}
          </button>
        ) : null}
        <button
          type="button"
          className={shared.button}
          aria-expanded={renaming}
          disabled={disabled}
          onClick={() => {
            setRenaming((open) => !open);
          }}
        >
          {RENAME_BUTTON}
        </button>
        <button
          type="button"
          // ほかのボタンから行の右の端へ離す（押し間違えないように）
          className={`${shared.button} ${shared.dangerButton} ${shared.actionsEnd}`}
          disabled={locked}
          onClick={onRequestDelete}
        >
          このマシンを削除
        </button>
      </div>
    </section>
  );
}

/**
 * 接続先のアドレスから、見出しに添えるホストの部分を取り出す
 *
 * @param baseUrl 接続先のアドレス
 * @returns ホストの部分。URLとして読めないときは引数のまま
 */
function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

/**
 * 保存してあるチューナーを編集用の形にする
 *
 * @param tuners 保存してあるチューナー
 * @returns 編集用のチューナーの一覧
 */
function fromServer(tuners: readonly SettingsTuner[]): EditTuner[] {
  return tuners.map((t) => ({
    name: t.name,
    band: t.band,
    role: t.role,
    command: t.command ?? '',
    remoteIndex: t.remoteIndex ?? null,
    lnbPower: t.lnbPower,
  }));
}

/** このマシンのチューナーの検出の結果（検出の結果の枠と、次にすることの案内）を出す */
function LocalOutcomeView({
  outcome,
}: {
  /** 検出の結果 */
  outcome: LocalOutcome;
}) {
  if (outcome.kind === 'unverifiable') {
    return (
      <p className={shared.notice} data-tone="danger" role="alert">
        {LOCAL_UNVERIFIABLE_TEXT}
      </p>
    );
  }
  if (outcome.kind === 'none') {
    return (
      <>
        <p className={shared.notice} data-tone="danger" role="alert">
          {LOCAL_DETECT_NONE_TEXT}
        </p>
        <p className={shared.cardNote}>{LOCAL_DETECT_NONE_NOTE}</p>
      </>
    );
  }
  const facts: DetectFact[] = localDetectFacts(outcome);
  return (
    <>
      <DetectionFactList facts={facts} />
      {outcome.missing.length > 0 ? (
        <p className={shared.notice} data-tone="warn" role="status">
          {localMissingText(outcome.missing.length)}
        </p>
      ) : null}
      <p className={shared.cardNote}>
        {outcome.added > 0 ? LOCAL_DETECT_ADDED_TEXT : LOCAL_DETECT_SAME_TEXT}
      </p>
    </>
  );
}
