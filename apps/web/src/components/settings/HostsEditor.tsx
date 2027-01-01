/**
 * 設定「マシンとチューナー」（`/settings/machines`）の編集の部品。
 *
 * @see docs/design/settings-rethink.md §11.4
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import type { RevisionWarning } from '@mirune/shared/mirakc-plan';
import type { ApplyImpact } from '../../lib/apply-impact';
import { formatStart } from '../../lib/format';
import { hostLabel, tunerLabels } from '../../lib/host-label';
import {
  ADD_HOST_BUTTON,
  APPLY_MAINTENANCE_LABEL,
  APPLY_NOW_LABEL,
  APPLY_TIMING_LABEL,
  CHANGES_CONFIRM_TITLE,
  CHANGES_SAVED_TEXT,
  DISCARD_CHANGES_BUTTON,
  HOST_DELETED_TEXT,
  HOST_DELETE_TITLE,
  HOST_NOT_DELETED_PREFIX,
  HOST_RENAME_FAILED_TEXT,
  HOST_STATUS_LABELS,
  REASSIGN_CHANGE_TEXT,
  ROLE_MODE_TITLE,
  SAVE_BAR_LABEL,
  SAVE_CHANGES_BUTTON,
  TUNERS_CONFIRM_TITLE,
  TUNERS_NOT_SAVED_PREFIX,
  applyLine,
  changeCountText,
  changeIssuesText,
  decodeChangeText,
  hostDeleteLines,
  minReserveChangeText,
  roleModeChangeText,
  tunerRoleChangeText,
  tunersConfirmLines,
  yieldChangeText,
} from '../../lib/machines-messages';
import { nextMaintenance } from '../../lib/next-maintenance';
import {
  AUTO_ROLES_NOTE,
  NO_RESERVE_AUTO_NOTE,
  REASSIGN_LABEL,
  REASSIGN_NOTE,
  ROLE_MODE_AUTO_NOTE,
  ROLE_MODE_LABEL,
  ROLE_MODE_MANUAL_NOTE,
  SAVE_FAILED_TEXT,
  applyConfirmText,
  autoChangesTitle,
  configIssueText,
  epgGapTexts,
  roleChangeText,
  savedText,
  singleTunerText,
  saveConfirmContent,
} from '../../lib/settings-messages';
import {
  type HostEdit,
  decideRolesOf,
  epgGapsOf,
  noReserveOf,
  planTunersOf,
  reserveKeepIssue,
  usesSharedTuner,
  withHostEdits,
} from '../../lib/settings-plan';
import type { RecordingSettings } from '../../lib/settings-recording';
import { reservationsStartingAfter } from '../../lib/warning-counts';
import { tuningNotices } from '../../lib/settings-summary';
import { switchesToAutoWithoutDetection } from '@mirune/shared/domain';
import {
  DECODE_SETTING_OPTIONS,
  type DecodeSettingId,
  autoDecodeNeedsDetectionText,
} from '../../lib/setup-messages';
import { callApi } from '../setup/api';
import { ChoiceChips } from './ChoiceChips';
import { ConfirmDialog } from './ConfirmDialog';
import { AddHostForm, HostCard, type Notice, type SaveTunersInput } from './HostEditor';
import styles from './Settings.module.css';
import { TunerPlanSummary } from './TunerPlanSummary';
import { TUNER_ROLE_LABELS, type TunerRole } from './tuner-labels';
import { type ApplyMode, useRecordingPreview } from './useRecordingPreview';

type RoleMode = RecordingSettings['roleMode'];

const MODE_OPTIONS: readonly { value: RoleMode; label: string }[] = [
  { value: 'auto', label: '自動（おすすめ）' },
  { value: 'manual', label: '手動' },
];

/**
 * スクロールしても案内が見えるようにする（保存の結果は、押したボタンから離れた場所に出るため）。
 * PCは上のメニューが貼り付くので、その下に付ける（上のメニューの裏に隠れない）
 */
const STICKY = {
  position: 'sticky',
  top: 'calc(var(--sticky-top) + var(--space-2))',
  zIndex: 5,
} as const;

/** 変更のAPIの応答を、画面で使う形にしたもの */
interface ChangeResult {
  /** 保存できた（確認のみの呼び出しでは、保存できる状態） */
  ok: boolean;
  /** HTTPのステータス */
  status: number;
  /** 保存できない理由 */
  issues: string[];
  /** 全録の設定に変わるものがある */
  changes: boolean;
  /** 反映で全録を再起動する */
  restartsTimeshift: boolean;
  /** 保存の前に知らせる警告 */
  warnings: RevisionWarning[];
  /** 反映の予定の時刻。すぐに反映するときはnull */
  scheduledAt: Date | null;
  /** 反映のジョブを積めなかった */
  enqueueFailed: boolean;
  /** 反映が何を途切れさせるか（サーバーが決める。apply-impact.ts） */
  impact: ApplyImpact | null;
  /** 途切れる局がないので、時刻を選ばせずにすぐ反映する */
  immediate: boolean;
}

/** 確認のダイアログに出している内容 */
interface Pending {
  /** 見出し */
  title: string;
  /** 見出しの結果を並べる項目 */
  items?: string[];
  /** 確認の文（1行ずつ） */
  lines: string[];
  /** 確定のボタンの文言 */
  confirmLabel: string;
  /** 取り消せない操作 */
  danger: boolean;
  /** 「はい」を押したときに実行する */
  run: () => Promise<void>;
  /** 閉じたときに呼ぶ */
  cancel: () => void;
}

/** マシンの変更の種類（変更のAPIへ送る） */
type Change =
  | ({ type: 'replace_tuners'; hostId: number } & SaveTunersInput)
  | { type: 'delete_host'; hostId: number };

/** ネットワーク越しのマシンの、保存前の設定 */
interface HostDraft {
  /** ほかの録画ソフトに譲る */
  yieldToOthers: boolean;
  /** 復号する場所 */
  decodeSetting: DecodeSettingId;
}

/**
 * マシンの変更を録画サーバーへ送る
 *
 * @param change 変更の内容
 * @param applyMode 反映のタイミング
 * @param dryRun trueなら保存せずに、保存したときの影響のみを返す
 * @returns 応答を画面で使う形にしたもの
 */
async function post(change: Change, applyMode: ApplyMode, dryRun: boolean): Promise<ChangeResult> {
  const response = await callApi<{
    warnings?: RevisionWarning[];
    changes?: boolean;
    restartsTimeshift?: boolean;
    scheduledAt?: string | null;
    enqueueFailed?: boolean;
    impact?: ApplyImpact;
    immediate?: boolean;
  }>('POST', '/api/settings/machines/change', { change, applyMode, dryRun });
  const body = response.body;
  return {
    ok: response.ok,
    status: response.status,
    issues: body?.issues ?? [],
    changes: body?.changes ?? false,
    restartsTimeshift: body?.restartsTimeshift ?? false,
    warnings: body?.warnings ?? [],
    scheduledAt:
      body?.scheduledAt === null || body?.scheduledAt === undefined
        ? null
        : new Date(body.scheduledAt),
    enqueueFailed: body?.enqueueFailed ?? false,
    impact: body?.impact ?? null,
    immediate: body?.immediate ?? false,
  };
}

/**
 * 保存してある設定のシグネチャ。変わったら（保存のあとの読み直し）、バーの下書きを捨てて合わせる
 *
 * @param settings 保存してある設定
 * @returns 下書きに関わる値をまとめた文字列
 */
function savedSignature(settings: RecordingSettings): string {
  return JSON.stringify([
    settings.roleMode,
    settings.minReserve,
    settings.hosts.map((h) => [h.id, h.yieldToOthers, h.decodeSetting]),
    settings.tuners.map((t) => [t.id, t.role]),
  ]);
}

/**
 * 設定「マシンとチューナー」の編集。
 * 用途の決定方法、チューナーの用途、ネットワーク越しのマシンの「ほかの録画ソフトに譲る」「復号する場所」は、
 * すぐには保存せず、画面の下のバーでまとめて保存する（全録の設定の保存と同じ検証・同じ反映）。
 * マシンの追加・名前の変更・チューナーの一覧の保存・マシンの削除は、カードの中でそれぞれ保存する
 * （一覧の保存と削除は、台数の検証と反映の確認を通す）。
 */
export function HostsEditor({
  settings,
  disabled = false,
}: {
  /** 保存してある録画の設定 */
  settings: RecordingSettings;
  /** 操作を止める */
  disabled?: boolean;
}) {
  const router = useRouter();
  const [mode, setMode] = useState<RoleMode>(settings.roleMode);
  const [roles, setRoles] = useState<ReadonlyMap<number, TunerRole>>(() => new Map());
  const [hostDrafts, setHostDrafts] = useState<ReadonlyMap<number, HostDraft>>(() => new Map());
  /** この画面で検出して得た、復号する場所の判定の結果（保存してある設定は読み直すまで古い） */
  const [decodeDetectedNow, setDecodeDetectedNow] = useState<
    ReadonlyMap<number, 'upstream' | 'server'>
  >(() => new Map());
  const [minReserve, setMinReserve] = useState(settings.minReserve);
  const [reassign, setReassign] = useState(false);
  const [applyMode, setApplyMode] = useState<ApplyMode>('maintenance');
  const [notice, setNotice] = useState<Notice>(null);
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);

  const discard = () => {
    setMode(settings.roleMode);
    setRoles(new Map());
    setHostDrafts(new Map());
    setMinReserve(settings.minReserve);
    setReassign(false);
  };
  const signature = savedSignature(settings);
  const [seen, setSeen] = useState(signature);
  if (seen !== signature) {
    setSeen(signature);
    discard();
  }

  const auto = mode === 'auto';
  const hostEdits = useMemo<HostEdit[]>(
    () =>
      settings.hosts.flatMap((h) => {
        const draft = hostDrafts.get(h.id);
        if (draft === undefined) return [];
        const edit: HostEdit = { id: h.id };
        if (draft.yieldToOthers !== h.yieldToOthers) edit.yieldToOthers = draft.yieldToOthers;
        if (draft.decodeSetting !== h.decodeSetting) edit.decodeSetting = draft.decodeSetting;
        return edit.yieldToOthers === undefined && edit.decodeSetting === undefined ? [] : [edit];
      }),
    [settings.hosts, hostDrafts],
  );
  const hosts = useMemo(() => withHostEdits(settings.hosts, hostEdits), [settings, hostEdits]);

  // 手動から自動へ切り替える保存は、使っていない全録用も予約・視聴用に直す（サーバーのsaveRecordingSettingsと同じ）
  const switching = auto && settings.roleMode === 'manual';
  const decided = useMemo(
    () =>
      auto
        ? decideRolesOf(
            {
              tuners: settings.tuners,
              hosts,
              channels: settings.channels,
              minReserve,
              deployment: settings.deployment,
              pinnedTuners: settings.pinnedTuners,
            },
            { reassign, settle: switching },
          )
        : null,
    [auto, settings, hosts, minReserve, reassign, switching],
  );
  const edited = useMemo(() => {
    const decidedRole = new Map(decided?.roles.map((r) => [r.id, r.role]));
    return {
      tuners: settings.tuners.map((t) => ({
        ...t,
        role: decidedRole.get(t.id) ?? (auto ? undefined : roles.get(t.id)) ?? t.role,
      })),
      channels: settings.channels,
    };
  }, [decided, auto, roles, settings]);
  const plan = useMemo(
    () =>
      planTunersOf({
        tuners: edited.tuners,
        channels: settings.channels,
        minReserve,
        pinnedTuners: reassign ? [] : settings.pinnedTuners,
      }),
    [edited, settings, minReserve, reassign],
  );
  const { warnings, changes, impact, immediate, effectiveMode, configIssues, shards } =
    useRecordingPreview(settings, edited, reassign, applyMode, hostEdits);

  const tunerName = new Map(
    [...tunerLabels(settings.tuners, settings.hosts)].map(([id, label]) => [id, label]),
  );
  const keepIssue = decided?.overKeep === true ? [configIssueText(reserveKeepIssue(decided))] : [];
  const issueTexts = [
    ...configIssues.filter((i) => !i.includes('全録用のチューナーが足りない')).map(configIssueText),
    ...plan.issues.map((i) =>
      i.kind === 'timeshift_shortage'
        ? '全録する局の数に対して、全録用のチューナーが足りません。全録する局を減らすか、チューナーを追加してください。'
        : '予約録画と視聴に使用できるチューナーが、「予約録画と視聴のために確保する台数」を下回っています。チューナーを予約・視聴用に変更するか、確保する台数を減らしてください。',
    ),
    ...keepIssue,
    // 判定の結果がないまま「自動で判定する」へ変える保存は断る（サーバーも同じ検証をする）
    ...hostEdits.flatMap((e) => {
      const host = settings.hosts.find((h) => h.id === e.id);
      if (host === undefined || e.decodeSetting === undefined) return [];
      const decodeDetected = decodeDetectedNow.get(host.id) ?? host.decodeDetected;
      return switchesToAutoWithoutDetection({ ...host, decodeDetected }, e.decodeSetting)
        ? [autoDecodeNeedsDetectionText(hostLabel(host))]
        : [];
    }),
  ];
  const noReserve = noReserveOf({ ...settings, hosts, tuners: edited.tuners });
  const epgTexts = epgGapTexts(epgGapsOf({ hosts, ...edited }, plan));
  const notices = tuningNotices({
    roleMode: mode,
    reserveManaged: settings.deployment.manageMirakcB,
    shards,
    pattern: settings.deployment.pattern,
    maintenanceTime: settings.maintenanceTime,
    releasable: decided?.releasable.length ?? 0,
    usesShared: usesSharedTuner(decided, { ...settings, hosts }),
    ...noReserve,
  });

  /** 手動で選んだ用途のうち、保存してある値と違うもの */
  const changedRoles = auto
    ? []
    : settings.tuners.filter((t) => (roles.get(t.id) ?? t.role) !== t.role);
  const changeLines = [
    ...(mode === settings.roleMode ? [] : [roleModeChangeText(auto)]),
    ...changedRoles.map((t) => {
      const label = tunerName.get(t.id);
      const host = settings.hosts.find((h) => h.id === t.hostId);
      return tunerRoleChangeText(
        host === undefined ? '' : hostLabel(host),
        label?.short ?? '',
        TUNER_ROLE_LABELS[roles.get(t.id) ?? t.role],
      );
    }),
    ...hostEdits.flatMap((e) => {
      const host = settings.hosts.find((h) => h.id === e.id);
      const name = host === undefined ? '' : hostLabel(host);
      return [
        ...(e.yieldToOthers === undefined ? [] : [yieldChangeText(name, e.yieldToOthers)]),
        ...(e.decodeSetting === undefined
          ? []
          : [decodeChangeText(name, DECODE_SETTING_OPTIONS[e.decodeSetting])]),
      ];
    }),
    ...(minReserve.gr === settings.minReserve.gr && minReserve.bsCs === settings.minReserve.bsCs
      ? []
      : [minReserveChangeText(minReserve.gr, minReserve.bsCs)]),
    ...(reassign ? [REASSIGN_CHANGE_TEXT] : []),
  ];
  const dirty = changeLines.length > 0;
  const canSave = dirty && issueTexts.length === 0 && !busy && !disabled;

  /** 自動に切り替える前に見せる、変わる用途 */
  const switchLines = switching
    ? edited.tuners
        .filter((t) => t.role !== settings.tuners.find((s) => s.id === t.id)?.role)
        .map((t) => roleChangeText(tunerName.get(t.id)?.full ?? '', t.role))
    : [];

  /**
   * その種類のチューナーが1台しかないときの文は、そのチューナーのあるマシンのカードに出す
   *
   * @param hostId 対象のマシンのID
   * @returns カードに出す文
   */
  const singleNotes = (hostId: number): string[] =>
    decided === null || !settings.deployment.manageMirakcB
      ? []
      : decided.singleTunerBands
          .filter((band) =>
            settings.tuners.some(
              (t) =>
                t.hostId === hostId &&
                t.role !== 'unused' &&
                (band === 'gr' ? t.band !== 'bs_cs' : t.band !== 'gr'),
            ),
          )
          .map((band) => singleTunerText(band === 'gr' ? '地デジ' : 'BS・CS'));

  const saveChanges = async () => {
    setPending(null);
    setBusy(true);
    setNotice(null);
    try {
      const response = await callApi<{
        issues?: string[];
        scheduledAt?: string | null;
        restartsTimeshift?: boolean;
        revisions?: unknown[];
        enqueueFailed?: boolean;
      }>('PUT', '/api/settings/recording', {
        tuners: edited.tuners.map((t) => ({ id: t.id, role: t.role })),
        // 局の値は「全録の設定」の画面で決める。ここからは送らない（開いた時点の値で上書きしないため）
        channels: [],
        applyMode: effectiveMode,
        roleMode: mode,
        minReserve,
        reassign,
        hosts: hostEdits,
      });
      const body = response.body;
      if (!response.ok) {
        const issues = body?.issues ?? [];
        setNotice({
          tone: 'danger',
          text:
            issues.length > 0
              ? `この設定は保存できません。${issues.map(configIssueText).join('')}`
              : SAVE_FAILED_TEXT,
        });
        return;
      }
      const scheduledAt =
        body?.scheduledAt === null || body?.scheduledAt === undefined
          ? null
          : new Date(body.scheduledAt);
      const hasRevisions = (body?.revisions?.length ?? 0) > 0;
      setNotice({
        tone: body?.enqueueFailed === true ? 'warn' : 'ok',
        text:
          body?.enqueueFailed === true
            ? '設定を保存しましたが、反映を開始できませんでした。しばらくしてから、もう一度保存してください。'
            : hasRevisions
              ? savedText({
                  scheduledAt: effectiveMode === 'maintenance' ? scheduledAt : null,
                  restarts: body?.restartsTimeshift ?? false,
                })
              : CHANGES_SAVED_TEXT,
      });
      router.refresh();
    } catch {
      setNotice({ tone: 'danger', text: SAVE_FAILED_TEXT });
    } finally {
      setBusy(false);
    }
  };

  const askToSave = () => {
    const lines: string[] = [];
    if (switching) {
      lines.push(autoChangesTitle(switchLines.length));
      lines.push(...switchLines);
    }
    // 全録の設定が変わらず、警告もなければ、確認なしで保存する
    if (lines.length === 0 && warnings.length === 0 && !changes) {
      void saveChanges();
      return;
    }
    const now = new Date();
    const later = effectiveMode === 'now' ? null : nextMaintenance(settings.maintenanceTime, now);
    const content = saveConfirmContent(
      warnings,
      applyConfirmText(impact, effectiveMode, later),
      CHANGES_CONFIRM_TITLE,
      reservationsStartingAfter(settings.warningCounts.reservationStarts, later ?? now),
    );
    setPending({
      title: content.title,
      items: content.items,
      lines: [...lines, ...content.lines],
      confirmLabel: '保存する',
      danger: false,
      run: saveChanges,
      cancel: () => {
        setPending(null);
      },
    });
  };

  /**
   * チューナーの一覧の保存とマシンの削除。保存の前に確かめ、確認を出し、承諾されたら保存する
   *
   * @param change 変更の内容
   * @param options 確認と結果の文言、確認の文を組み立てる関数
   * @returns 保存の結果。確認で取り消されたときは`cancelled`が真
   */
  const submit = (
    change: Change,
    options: {
      title: string;
      confirmLabel: string;
      danger: boolean;
      /** 確認の文。nullなら確認を出さずに保存する */
      lines: (dry: ChangeResult) => string[] | null;
      failedPrefix: string;
      /** 保存できない理由を、押したカードに出す */
      reportToCard?: boolean;
      doneText: (done: ChangeResult) => string;
    },
  ) =>
    new Promise<{ ok: boolean; issues: string[]; cancelled?: boolean; message?: string }>(
      (resolve) => {
        const submitMode = applyMode;
        const fail = (result: ChangeResult) => {
          if (options.reportToCard === true && result.issues.length > 0) {
            resolve({ ok: false, issues: [changeIssuesText(options.failedPrefix, result.issues)] });
            return;
          }
          setNotice({
            tone: 'danger',
            text:
              result.issues.length > 0
                ? changeIssuesText(options.failedPrefix, result.issues)
                : SAVE_FAILED_TEXT,
          });
          resolve({ ok: false, issues: [], cancelled: true });
        };
        const save = async () => {
          setBusy(true);
          try {
            const done = await post(change, submitMode, false);
            if (!done.ok) {
              fail(done);
              return;
            }
            const text = options.doneText(done);
            setNotice({ tone: done.enqueueFailed ? 'warn' : 'ok', text });
            router.refresh();
            resolve({ ok: true, issues: [], message: text });
          } catch {
            setNotice({ tone: 'danger', text: SAVE_FAILED_TEXT });
            resolve({ ok: false, issues: [], cancelled: true });
          } finally {
            setBusy(false);
          }
        };
        void (async () => {
          setNotice(null);
          try {
            const dry = await post(change, submitMode, true);
            if (!dry.ok) {
              fail(dry);
              return;
            }
            const lines = options.lines(dry);
            if (lines === null) {
              await save();
              return;
            }
            setPending({
              title: options.title,
              lines,
              confirmLabel: options.confirmLabel,
              danger: options.danger,
              run: async () => {
                setPending(null);
                await save();
              },
              cancel: () => {
                setPending(null);
                resolve({ ok: false, issues: [], cancelled: true });
              },
            });
          } catch {
            setNotice({ tone: 'danger', text: SAVE_FAILED_TEXT });
            resolve({ ok: false, issues: [], cancelled: true });
          }
        })();
      },
    );

  const applyOf = (dry: ChangeResult) =>
    applyLine({
      changes: dry.changes,
      restartsTimeshift: dry.restartsTimeshift,
      applyMode,
      scheduledAt: dry.scheduledAt,
      impact: dry.impact,
    });

  const savedOf = (done: ChangeResult, base: string) =>
    !done.changes
      ? base
      : done.enqueueFailed
        ? '保存しましたが、反映を開始できませんでした。しばらくしてから、もう一度保存してください。'
        : savedText({
            scheduledAt: applyMode === 'maintenance' && !done.immediate ? done.scheduledAt : null,
            restarts: done.restartsTimeshift,
          });

  const saveTuners = (hostId: number, input: SaveTunersInput) =>
    submit(
      { type: 'replace_tuners', hostId, ...input },
      {
        title: TUNERS_CONFIRM_TITLE,
        confirmLabel: '保存する',
        danger: false,
        lines: (dry) =>
          !dry.changes && dry.warnings.length === 0
            ? null
            : tunersConfirmLines({ warnings: dry.warnings, apply: applyOf(dry) }),
        failedPrefix: TUNERS_NOT_SAVED_PREFIX,
        reportToCard: true,
        doneText: (done) => savedOf(done, 'チューナーを保存しました。'),
      },
    );

  const deleteHost = async (hostId: number) => {
    const host = settings.hosts.find((h) => h.id === hostId);
    if (host === undefined) return;
    const inUse = settings.tuners.some((t) => t.hostId === hostId && t.role !== 'unused');
    await submit(
      { type: 'delete_host', hostId },
      {
        title: HOST_DELETE_TITLE,
        confirmLabel: '削除する',
        danger: true,
        lines: (dry) =>
          hostDeleteLines({
            label: hostLabel(host),
            inUse,
            warnings: dry.warnings,
            apply: applyOf(dry),
          }),
        failedPrefix: HOST_NOT_DELETED_PREFIX,
        doneText: (done) => savedOf(done, HOST_DELETED_TEXT),
      },
    );
  };

  const rename = async (hostId: number, displayName: string | null) => {
    const result = await callApi('PUT', `/api/settings/machines/hosts/${hostId}`, { displayName });
    if (!result.ok) {
      setNotice({ tone: 'danger', text: HOST_RENAME_FAILED_TEXT });
      return false;
    }
    router.refresh();
    return true;
  };

  const applySelect = (
    <label className={styles.inlineField}>
      <span>{APPLY_TIMING_LABEL}</span>
      <select
        className={styles.select}
        autoComplete="off"
        value={immediate && dirty ? 'now' : applyMode}
        disabled={disabled || busy || (immediate && dirty)}
        onChange={(event) => {
          setApplyMode(event.target.value as ApplyMode);
        }}
      >
        <option value="maintenance">{APPLY_MAINTENANCE_LABEL(settings.maintenanceTime)}</option>
        <option value="now">{APPLY_NOW_LABEL}</option>
      </select>
    </label>
  );

  const draftOf = (host: RecordingSettings['hosts'][number]): HostDraft =>
    hostDrafts.get(host.id) ?? {
      yieldToOthers: host.yieldToOthers,
      decodeSetting: host.decodeSetting,
    };
  const setDraft = (host: RecordingSettings['hosts'][number], patch: Partial<HostDraft>) => {
    setHostDrafts((prev) => new Map(prev).set(host.id, { ...draftOf(host), ...patch }));
  };
  const shownRoles = new Map(edited.tuners.map((t) => [t.id, t.role]));
  const changedTunerIds = new Set(changedRoles.map((t) => t.id));

  return (
    <>
      <section className={styles.card} aria-labelledby="role-mode-heading">
        <div className={styles.roleModeRow}>
          <div>
            <h2 id="role-mode-heading" className={styles.cardTitle}>
              {ROLE_MODE_TITLE}
            </h2>
            <p className={styles.cardNote}>
              {auto ? ROLE_MODE_AUTO_NOTE : ROLE_MODE_MANUAL_NOTE}
              {auto && noReserve.reserveNone ? NO_RESERVE_AUTO_NOTE : ''}
            </p>
          </div>
          <ChoiceChips
            label={ROLE_MODE_LABEL}
            options={MODE_OPTIONS}
            value={mode}
            disabled={disabled || busy}
            onChange={setMode}
          />
        </div>
        {/* 保存できない理由（赤い枠）が出ているときは、「変わりません」と言わない（足りているように読める） */}
        {switching && (switchLines.length > 0 || issueTexts.length === 0) ? (
          <div className={styles.notice} data-tone="warn" role="status">
            <strong>{autoChangesTitle(switchLines.length)}</strong>
            {switchLines.length > 0 ? (
              <ul className={styles.list}>
                {switchLines.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
        {notices.map((n) => (
          <p key={n.text} className={styles.notice} data-tone={n.tone} role="status">
            {n.text}
          </p>
        ))}
        {issueTexts.map((text) => (
          <p key={text} className={styles.notice} data-tone="danger" role="alert">
            {text}
          </p>
        ))}
      </section>

      {notice === null ? null : (
        <p
          className={styles.notice}
          style={STICKY}
          data-tone={notice.tone}
          data-toast=""
          role="status"
        >
          {notice.text}
        </p>
      )}

      {settings.hosts.map((host) => {
        const draft = draftOf(host);
        return (
          <HostCard
            api="settings"
            pattern={settings.deployment.pattern}
            channelImport
            timeshiftActive={settings.channels.some((c) => c.timeshiftEnabled)}
            // サーバーのチューナーが変わったら（保存・削除）作り直して、編集中の一覧を合わせる
            key={`${host.id}:${settings.tuners
              .filter((t) => t.hostId === host.id)
              .map((t) => `${t.id}-${t.role}-${t.band}-${t.name}`)
              .join(',')}`}
            host={host}
            tuners={settings.tuners.filter((t) => t.hostId === host.id)}
            newTunerRole="unused"
            disabled={disabled || busy}
            customCommand={settings.customCommand}
            statusText={`● ${HOST_STATUS_LABELS[host.status]}${
              host.lastSeenAt === null
                ? ''
                : `（前回の確認${formatStart(new Date(host.lastSeenAt))}）`
            }`}
            statusTone={
              host.status === 'online' ? 'ok' : host.status === 'offline' ? 'danger' : 'muted'
            }
            roles={shownRoles}
            rolesLocked={auto}
            changedTunerIds={changedTunerIds}
            onRoleChange={(id, role) => {
              setRoles((prev) => new Map(prev).set(id, role));
            }}
            tunerNotes={singleNotes(host.id)}
            yieldOn={draft.yieldToOthers}
            yieldChanged={draft.yieldToOthers !== host.yieldToOthers}
            onYieldChange={(next) => {
              setDraft(host, { yieldToOthers: next });
            }}
            decodeSetting={draft.decodeSetting}
            decodeChanged={draft.decodeSetting !== host.decodeSetting}
            onDecodeChange={(next) => {
              setDraft(host, { decodeSetting: next });
            }}
            onDecodeDetected={(result) => {
              setDecodeDetectedNow((prev) => new Map(prev).set(host.id, result));
            }}
            saveBlocked={dirty}
            applyControl={applySelect}
            onRename={(displayName) => rename(host.id, displayName)}
            onSaveTuners={(input) => saveTuners(host.id, input)}
            onRequestDelete={() => {
              void deleteHost(host.id);
            }}
          />
        );
      })}

      {adding ? (
        <section className={styles.card} aria-labelledby="add-host-heading">
          <h2 id="add-host-heading" className={styles.cardTitle}>
            マシンの追加
          </h2>
          <AddHostForm
            api="settings"
            hasLocal={settings.hosts.some((h) => h.kind === 'local')}
            disabled={disabled || busy}
            onDone={() => {
              setAdding(false);
              router.refresh();
            }}
            setNotice={setNotice}
          />
        </section>
      ) : (
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.button}
            disabled={disabled || busy}
            onClick={() => {
              setAdding(true);
            }}
          >
            {ADD_HOST_BUTTON}
          </button>
        </div>
      )}

      <TunerPlanSummary
        plan={plan}
        epgTexts={epgTexts}
        auto={auto}
        minReserve={minReserve}
        disabled={disabled || busy}
        onMinReserveChange={setMinReserve}
      >
        {auto ? <p className={styles.cardNote}>{AUTO_ROLES_NOTE}</p> : null}
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={reassign}
            disabled={disabled || busy}
            onChange={(event) => {
              setReassign(event.target.checked);
            }}
          />
          {REASSIGN_LABEL}
        </label>
        <p className={styles.cardNote}>{REASSIGN_NOTE}</p>
      </TunerPlanSummary>

      {dirty ? (
        <div role="region" aria-label={SAVE_BAR_LABEL} className={styles.stickySaveBar}>
          <div className={styles.stickySaveBarCard}>
            <div className={styles.stickySaveBarBody}>
              <span className={styles.strong}>{changeCountText(changeLines.length)}</span>
              {changeLines.map((line) => (
                <span key={line} className={styles.cardNote}>
                  {line}
                </span>
              ))}
            </div>
            {applySelect}
            <button
              type="button"
              className={styles.button}
              disabled={busy}
              onClick={() => {
                discard();
                setNotice(null);
              }}
            >
              {DISCARD_CHANGES_BUTTON}
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.primary}`}
              disabled={!canSave}
              aria-busy={busy}
              onClick={askToSave}
            >
              {SAVE_CHANGES_BUTTON}
            </button>
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={pending !== null}
        title={pending?.title ?? ''}
        items={pending?.items ?? []}
        lines={pending?.lines ?? []}
        confirmLabel={pending?.confirmLabel ?? ''}
        cancelLabel="やめる"
        danger={pending?.danger ?? false}
        busy={busy}
        onConfirm={() => {
          void pending?.run();
        }}
        onCancel={() => {
          pending?.cancel();
        }}
      />
    </>
  );
}
