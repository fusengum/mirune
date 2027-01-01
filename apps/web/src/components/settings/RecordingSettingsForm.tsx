/**
 * 「全録の設定」の画面のフォーム。
 *
 * 全録する局・DR（放送画質）で視聴できる日数・残す番組を選び、全録の設定のAPIへ保存する。
 * 台数の検証はブラウザでもサーバーと同じ関数で行う（正はサーバー）。
 *
 * @see docs/design/settings-rethink.md §5
 * @module
 */

'use client';

import { tunerLabels } from '../../lib/host-label';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { CHANNEL_TYPE_LABELS, type ChannelType } from '../../lib/channel-type-tabs';
import { formatStart, qualityLabels } from '../../lib/format';
import { nextMaintenance } from '../../lib/next-maintenance';
import {
  AUTO_ASSIGN_NOTE,
  DETAILS_TITLE,
  DETAIL_PER_CHANNEL,
  DETAIL_ROWS,
  HOURS_CHOICE_LABELS,
  HOURS_CUSTOM_LINK,
  HOURS_CUSTOM_NOTE,
  KEEP_HOURS_FIELD,
  KEEP_PERIOD_FIELD,
  KEEP_PERIOD_FIELD_DR,
  KEEP_PRESSED_NOTE,
  KEEP_QUESTION_LEAD,
  KEEP_QUESTION_LEAD_DR,
  KEEP_QUESTION_TITLE,
  QUALITY_FIELD,
  QUALITY_UNUSED_NOTE,
  RING_QUESTION_LEAD,
  RING_QUESTION_TITLE,
  SAVE_BUTTON,
  SAVE_FAILED_TEXT,
  STATIONS_LEAD,
  STATIONS_TITLE,
  TUNERS_ENTRY_TITLE,
  UNDO_BUTTON,
  applyConfirmText,
  applyLeadText,
  applyNowOptionText,
  configIssueText,
  epgGapTexts,
  reserveKeepText,
  singleTunerText,
  revisionStatusText,
  revisionTargetText,
  saveBarNote,
  savedText,
  selectableText,
  stationsCountText,
  tunersEntryText,
  saveConfirmContent,
  maintenanceTimeText,
} from '../../lib/settings-messages';
import {
  decideRolesOf,
  epgGapsOf,
  planTunersOf,
  reserveKeepIssue,
  tuningContextOf,
  usesSharedTuner,
} from '../../lib/settings-plan';
import type { RecordingSettings, SettingsChannel } from '../../lib/settings-recording';
import { reservationsStartingAfter } from '../../lib/warning-counts';
import {
  type Household,
  type HoursChoice,
  RETENTION_DAYS_CHOICES,
  RING_DAYS_CHOICES,
  applyHoursChoice,
  applyHousehold,
  differingChannels,
  differingNoteText,
  enableChannel,
  hoursChoiceOf,
  householdOf,
  maskOfChoice,
} from '../../lib/settings-questions';
import {
  type SummaryChannel,
  buildResultBand,
  reflectionNotices,
} from '../../lib/settings-summary';
import type { ChannelAccessSummary } from '../../lib/signals';
import { ChannelAccessCheck } from './ChannelAccessCheck';
import { type ChannelDraft, ChannelRecordingTable } from './ChannelRecordingTable';
import { ChoiceChips } from './ChoiceChips';
import { ConfirmDialog } from './ConfirmDialog';
import { HowItWorksLink } from './HowItWorks';
import overview from './Overview.module.css';
import { ResultBanner, ResultNotices } from './ResultBanner';
import styles from './Settings.module.css';
import { StationChips } from './StationChips';
import { StoreModeCard } from './StoreModeCard';
import { type ApplyMode, useRecordingPreview } from './useRecordingPreview';

const draftOf = (c: SettingsChannel): ChannelDraft => ({
  timeshiftEnabled: c.timeshiftEnabled,
  ringDays: c.ringDays,
  quality: c.quality,
  retentionDays: c.retentionDays,
  ringStorageId: c.ringStorageId,
});

/**
 * 選択肢（チップ）に出す日数の文字列にする。
 *
 * @param days 日数
 * @returns 「7日」のような文字列
 */
const dayLabel = (days: number): string => `${days}日`;

const QUALITY_OPTIONS = (['high', 'standard', 'long'] as const).map((value) => ({
  value,
  label: qualityLabels[value],
}));
const HOURS_OPTIONS = (['all', 'night', 'custom'] as const).map((value) => ({
  value,
  label: HOURS_CHOICE_LABELS[value],
}));

/**
 * 「全録の設定」の画面を表示する。
 * 3つの問い（全録する局、DR（放送画質）で視聴できる日数、そのあとも残す番組）に、結果のバーを重ねる。局ごとの値と、反映のタイミングなどは
 * 「詳しい設定」に下げる。保存の前に、台数の検証（ブラウザでも同じ関数で確かめ、サーバーが正）と、反映で全録が途切れること、
 * DR（放送画質）で視聴できる日数を変えると未変換の番組が消えることを、1つの確認にまとめて出す。
 */
export function RecordingSettingsForm({
  settings,
  accessSummary = null,
}: {
  /** 全録の設定（局ごとの値、配置、台数の条件など） */
  settings: RecordingSettings;
  /** 有料の局の最後の確かめの結果（「契約を確認する」。BS・CSの局があるときのみ出す） */
  accessSummary?: ChannelAccessSummary | null;
}) {
  const router = useRouter();
  const [drafts, setDrafts] = useState<Map<number, ChannelDraft>>(
    () => new Map(settings.channels.map((c) => [c.id, draftOf(c)])),
  );
  const [masks, setMasks] = useState<Map<number, number>>(
    () => new Map(settings.channels.map((c) => [c.id, c.keepHoursMask])),
  );
  /** 「自分で選ぶ」を押した（残す時間帯は変えず、「残す時間帯」の画面へ案内する） */
  const [hoursCustom, setHoursCustom] = useState(false);
  /** 全体の値で最後に押したチップ（同数に割れたとき、押したチップを選ぶ） */
  const [pickedHousehold, setPickedHousehold] = useState<Partial<Household>>({});
  const [perChannelOpen, setPerChannelOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { minReserve } = settings;
  const [applyMode, setApplyMode] = useState<ApplyMode>('maintenance');
  const applySelect = useRef<HTMLSelectElement>(null);
  // 再読み込み（更新の直後など）でブラウザが前の選択を戻すと、見えている選択と状態が食い違うので、見えているほうに合わせる
  useEffect(() => {
    const value = applySelect.current?.value;
    if (value === 'now' || value === 'maintenance') setApplyMode(value);
  }, []);
  const [confirm, setConfirm] = useState<{
    title: string;
    items: string[];
    lines: string[];
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger' | 'warn'; text: string } | null>(
    null,
  );

  const auto = settings.roleMode === 'auto';
  const channels = useMemo(
    () =>
      settings.channels.map((c) => ({
        ...c,
        ...(drafts.get(c.id) ?? {}),
        keepHoursMask: masks.get(c.id) ?? c.keepHoursMask,
      })),
    [settings.channels, drafts, masks],
  );
  const household = householdOf(channels, pickedHousehold);
  const differing = differingChannels(channels, household);
  const enabledIds = new Set(channels.filter((c) => c.timeshiftEnabled).map((c) => c.id));
  const hoursChoice: HoursChoice = hoursCustom
    ? 'custom'
    : hoursChoiceOf(channels.filter((c) => c.timeshiftEnabled).map((c) => c.keepHoursMask));

  const edited = useMemo(() => {
    // 用途が自動なら、サーバーと同じ関数で決める（手元で選んだ用途は使わない）
    const decided = auto
      ? decideRolesOf({
          tuners: settings.tuners,
          hosts: settings.hosts,
          channels,
          minReserve,
          deployment: settings.deployment,
          pinnedTuners: settings.pinnedTuners,
        })
      : null;
    const decidedRole = new Map(decided?.roles.map((r) => [r.id, r.role]));
    return {
      decided,
      tuners: settings.tuners.map((t) => ({ ...t, role: decidedRole.get(t.id) ?? t.role })),
      channels,
      minReserve,
      pinnedTuners: settings.pinnedTuners,
    };
  }, [settings, channels, minReserve, auto]);
  const plan = useMemo(() => planTunersOf(edited), [edited]);
  const epgTexts = useMemo(
    () => epgGapTexts(epgGapsOf({ hosts: settings.hosts, ...edited }, plan)),
    [settings.hosts, edited, plan],
  );
  // 画面での呼び方（「チューナー1」「このマシンのチューナー1」）。内部の名前は出さない
  const tunerName = new Map(
    [...tunerLabels(settings.tuners, settings.hosts)].map(([id, label]) => [id, label.full]),
  );
  const tunerByGroup = new Map(
    plan.assignment.assignments.map((a) => [a.transportGroup, tunerName.get(a.tunerId) ?? '']),
  );

  const { warnings, changes, impact, immediate, effectiveMode, configIssues, shards } =
    useRecordingPreview(settings, edited, false, applyMode);
  const canSave =
    plan.ok && configIssues.length === 0 && edited.decided?.overKeep !== true && !busy;

  // 全録できる局の数（用途を自動で決めるとき。予約録画と視聴のために、チューナーを残す）。
  // 放送の種類（地デジ、BS・CS）ごとに数える
  const decided = edited.decided;
  const remainingOf = (type: ChannelType): number | null =>
    decided === null
      ? null
      : type === 'GR'
        ? decided.remainingByBand.gr
        : decided.remainingByBand.bsCs;
  const limitReached = (type: ChannelType): boolean => remainingOf(type) === 0;
  const countNote = (type: ChannelType | null): string => {
    const remaining = type === null ? null : remainingOf(type);
    return [
      stationsCountText(
        type === null ? '' : CHANNEL_TYPE_LABELS[type],
        // チップに並ぶ局の数。サブチャンネルは折りたたんであるので、全録しているもののみ数える
        channels.filter((c) => c.type === type && (!c.isSub || c.timeshiftEnabled)).length,
        channels.filter((c) => c.type === type && c.timeshiftEnabled).length,
      ),
      auto ? AUTO_ASSIGN_NOTE : '',
      remaining === null ? '' : selectableText(remaining),
      // 予約・視聴用が足りないとき（赤い枠が出る）は、「残しています」と言わない（足りているように読める）
      decided !== null &&
      remaining === 0 &&
      !decided.overKeep &&
      decided.keep > 0 &&
      settings.deployment.manageMirakcB
        ? reserveKeepText(decided.keep)
        : '',
      // 受信できるチューナーが1台しかない種類は、予約・視聴用を残さずに全録する
      type !== null &&
      decided !== null &&
      settings.deployment.manageMirakcB &&
      decided.singleTunerBands.includes(type === 'GR' ? 'gr' : 'bsCs')
        ? singleTunerText(type === 'GR' ? '地デジ' : 'BS・CS')
        : '',
    ]
      .filter((text) => text !== '')
      .join('');
  };

  // 結果のバー（docs/design/settings-rethink.md §3）。全録の台数の判定は、全録用の不足を台数の文（plan.issues）が言うので、
  // 電波のまとまりごとの行は重ねて出さない
  const keepIssue =
    edited.decided?.overKeep === true ? [configIssueText(reserveKeepIssue(edited.decided))] : [];
  const configIssueTexts = configIssues
    .filter(
      (issue) =>
        !(
          issue.includes('全録用のチューナーが足りない') &&
          plan.issues.some((i) => i.kind === 'timeshift_shortage')
        ),
    )
    .map(configIssueText)
    .concat(keepIssue);
  const toSummary = (c: SettingsChannel): SummaryChannel => ({
    type: c.type,
    timeshiftEnabled: c.timeshiftEnabled,
    keepHoursMask: c.keepHoursMask,
    ringDays: c.ringDays,
    retentionDays: c.retentionDays,
    quality: c.quality,
    measuredGbPerHour: c.measuredGbPerHour,
    measuredConverted: c.measuredConverted,
  });
  const band = buildResultBand({
    channels: channels.map(toSummary),
    before: settings.channels.map(toSummary),
    storages: settings.storages,
    plan,
    configIssues: configIssueTexts,
    reflection: reflectionNotices({ changes, shards, immediate, impact, warnings }),
    storeMode: settings.storeMode,
    tuning: {
      ...tuningContextOf({ ...settings, channels, minReserve }),
      releasable: edited.decided?.releasable.length ?? 0,
      usesShared: usesSharedTuner(edited.decided, settings),
    },
  });

  /**
   * 全録をオンにした局に使う録画先を決める。全録する局で最も多い録画先、なければ最初の録画先。
   *
   * @returns 録画先のid。録画先がなければnull
   */
  const defaultRing = (): number | null => {
    const counts = new Map<number, number>();
    for (const c of channels) {
      if (c.timeshiftEnabled && c.ringStorageId !== null) {
        counts.set(c.ringStorageId, (counts.get(c.ringStorageId) ?? 0) + 1);
      }
    }
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    return top ?? settings.storages.find((s) => s.kind === 'ring' && s.enabled)?.id ?? null;
  };

  const toggleStation = (id: number, on: boolean) => {
    const channel = settings.channels.find((c) => c.id === id);
    if (channel === undefined) return;
    const current = drafts.get(id) ?? draftOf(channel);
    setDrafts((prev) =>
      new Map(prev).set(
        id,
        on
          ? enableChannel(current, household, defaultRing())
          : { ...current, timeshiftEnabled: false },
      ),
    );
    if (on && (hoursChoice === 'all' || hoursChoice === 'night')) {
      setMasks((prev) => new Map(prev).set(id, maskOfChoice(hoursChoice)));
    }
  };

  const chooseHours = (choice: HoursChoice) => {
    if (choice === 'custom') {
      setHoursCustom(true);
      return;
    }
    setHoursCustom(false);
    // 全録する局にのみ書く（外した局の値を変えると、外した局の録画を変換するかどうかが変わる）
    setMasks((prev) => applyHoursChoice(prev, enabledIds, choice));
  };

  const resetAll = () => {
    setDrafts(new Map(settings.channels.map((c) => [c.id, draftOf(c)])));
    setMasks(new Map(settings.channels.map((c) => [c.id, c.keepHoursMask])));
    setHoursCustom(false);
    setPickedHousehold({});
    setResult(null);
  };

  const askToSave = () => {
    const now = new Date();
    const later =
      changes && effectiveMode !== 'now' ? nextMaintenance(settings.maintenanceTime, now) : null;
    setConfirm(
      saveConfirmContent(
        warnings,
        changes
          ? applyConfirmText(impact, effectiveMode, later)
          : applyConfirmText(
              { ...impact, restartsTimeshift: false, restartsReserve: false },
              'now',
              null,
            ),
        '設定の保存',
        reservationsStartingAfter(settings.warningCounts.reservationStarts, later ?? now),
      ),
    );
  };

  const save = async () => {
    setConfirm(null);
    setBusy(true);
    setResult(null);
    try {
      const response = await fetch('/api/settings/recording', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          // 用途は「マシンとチューナー」の画面で決める。ここからは送らない（開いた時点の用途で上書きしないため）。
          // 自動のときは、サーバーが全録する局から決める
          tuners: [],
          channels: channels.map((c) => ({
            id: c.id,
            timeshiftEnabled: c.timeshiftEnabled,
            ringDays: c.ringDays,
            quality: c.quality,
            retentionDays: c.retentionDays,
            ringStorageId: c.ringStorageId,
          })),
          applyMode: effectiveMode,
          minReserve,
        }),
      });
      const body = (await response.json().catch(() => null)) as {
        error?: string;
        issues?: string[];
        scheduledAt?: string | null;
        restartsTimeshift?: boolean;
        revisions?: unknown[];
        enqueueFailed?: boolean;
      } | null;
      if (!response.ok) {
        const issues = body?.issues ?? [];
        setResult({
          tone: 'danger',
          text:
            issues.length > 0
              ? `この設定は保存できません。${issues.map(configIssueText).join('')}`
              : SAVE_FAILED_TEXT,
        });
        return;
      }
      // 残す時間帯の変更は、反映（mirakcの設定）に関わらないので、別に保存する
      const changedMasks = settings.channels
        .filter((c) => (masks.get(c.id) ?? c.keepHoursMask) !== c.keepHoursMask)
        .map((c) => ({ id: c.id, keepHoursMask: masks.get(c.id) ?? c.keepHoursMask }));
      if (changedMasks.length > 0) {
        const hours = await fetch('/api/settings/keep-hours', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ channels: changedMasks }),
        });
        if (!hours.ok) {
          setResult({
            tone: 'warn',
            text: '設定は保存しましたが、残す時間帯を保存できませんでした。もう一度お試しください。',
          });
          router.refresh();
          return;
        }
      }
      const scheduledAt =
        body?.scheduledAt === null || body?.scheduledAt === undefined
          ? null
          : new Date(body.scheduledAt);
      const hasRevisions = (body?.revisions?.length ?? 0) > 0;
      setResult({
        tone: body?.enqueueFailed === true ? 'warn' : 'ok',
        text:
          body?.enqueueFailed === true
            ? '設定を保存しましたが、反映を開始できませんでした。しばらくしてから、もう一度保存してください。'
            : savedText({
                scheduledAt: hasRevisions && effectiveMode === 'maintenance' ? scheduledAt : null,
                restarts: hasRevisions && (body?.restartsTimeshift ?? false),
              }),
      });
      router.refresh();
    } catch {
      setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
    } finally {
      setBusy(false);
    }
  };

  const ringValue = RING_DAYS_CHOICES.some((d) => d === household.ringDays)
    ? household.ringDays
    : null;
  const keepValue = RETENTION_DAYS_CHOICES.some((d) => d === household.retentionDays)
    ? household.retentionDays
    : null;
  const differingNote = differingNoteText(differing.map((c) => c.name));
  const dr = settings.storeMode === 'dr';
  const periodField = dr ? KEEP_PERIOD_FIELD_DR : KEEP_PERIOD_FIELD;

  return (
    <>
      <ResultBanner band={band} />
      {epgTexts.map((text) => (
        <p key={text} className={styles.notice} data-tone="warn" role="status">
          {text}
        </p>
      ))}
      <div className={styles.main}>
        <section className={styles.card} aria-labelledby="stations-heading">
          <h2 id="stations-heading" className={styles.cardTitle}>
            {STATIONS_TITLE}
          </h2>
          <p className={styles.cardNote}>
            {STATIONS_LEAD}
            <HowItWorksLink />
          </p>
          <StationChips
            channels={settings.channels}
            enabled={enabledIds}
            limitReached={limitReached}
            note={countNote}
            disabled={busy}
            onToggle={toggleStation}
          />
          {settings.channels.some((c) => c.type === 'BS' || c.type === 'CS') ? (
            <ChannelAccessCheck initial={accessSummary} />
          ) : null}
        </section>

        <section className={styles.card} aria-labelledby="ring-heading">
          <h2 id="ring-heading" className={styles.cardTitle}>
            {RING_QUESTION_TITLE}
          </h2>
          <p className={styles.cardNote}>{RING_QUESTION_LEAD}</p>
          <ChoiceChips
            label={RING_QUESTION_TITLE}
            options={RING_DAYS_CHOICES.map((value) => ({ value, label: dayLabel(value) }))}
            value={ringValue}
            disabled={busy}
            onChange={(value) => {
              setDrafts((prev) => applyHousehold(prev, household, { ringDays: value }));
              setPickedHousehold((prev) => ({ ...prev, ringDays: value }));
            }}
          />
        </section>

        <section className={styles.card} aria-labelledby="keep-heading">
          <h2 id="keep-heading" className={styles.cardTitle}>
            {KEEP_QUESTION_TITLE}
          </h2>
          <p className={styles.cardNote}>{dr ? KEEP_QUESTION_LEAD_DR : KEEP_QUESTION_LEAD}</p>
          <div className={styles.questionField}>
            <span className={styles.fieldLabel}>{KEEP_HOURS_FIELD}</span>
            <ChoiceChips
              label={KEEP_HOURS_FIELD}
              options={HOURS_OPTIONS}
              value={hoursChoice}
              disabled={busy}
              onChange={chooseHours}
            />
            {hoursChoice === 'custom' ? (
              <p className={styles.cardNote}>
                {HOURS_CUSTOM_NOTE}
                <Link href="/settings/keep-hours">{HOURS_CUSTOM_LINK}</Link>
              </p>
            ) : null}
          </div>
          <div className={styles.questionField}>
            <span className={styles.fieldLabel}>{periodField}</span>
            <ChoiceChips
              label={periodField}
              options={RETENTION_DAYS_CHOICES.map((value) => ({
                value,
                label: dayLabel(value),
              }))}
              value={keepValue}
              disabled={busy}
              onChange={(value) => {
                setDrafts((prev) => applyHousehold(prev, household, { retentionDays: value }));
                setPickedHousehold((prev) => ({ ...prev, retentionDays: value }));
              }}
            />
          </div>
          <div className={styles.questionField}>
            <span className={styles.fieldLabel}>{QUALITY_FIELD}</span>
            <ChoiceChips
              label={QUALITY_FIELD}
              options={QUALITY_OPTIONS}
              value={household.quality}
              disabled={busy || dr}
              onChange={(value) => {
                setDrafts((prev) => applyHousehold(prev, household, { quality: value }));
                setPickedHousehold((prev) => ({ ...prev, quality: value }));
              }}
            />
            {dr ? <p className={styles.cardNote}>{QUALITY_UNUSED_NOTE}</p> : null}
          </div>
          <p className={styles.cardNote}>{KEEP_PRESSED_NOTE}</p>
          {differingNote === null ? null : (
            <p className={styles.notice} data-tone="warn">
              {differingNote}
              <button
                type="button"
                className={styles.linkButton}
                onClick={() => {
                  setDetailsOpen(true);
                  setPerChannelOpen(true);
                }}
              >
                局ごとに変更する
              </button>
            </p>
          )}
        </section>

        <StoreModeCard
          mode={settings.storeMode}
          channels={channels.map(toSummary)}
          storages={settings.storages}
          queuedConverts={settings.queuedConverts}
          pendingStoreCopies={settings.pendingStoreCopies}
          disabled={busy}
        />

        <section className={styles.card} aria-labelledby="details-heading">
          <details
            className={styles.details}
            open={detailsOpen}
            onToggle={(event) => {
              setDetailsOpen(event.currentTarget.open);
            }}
          >
            <summary id="details-heading" className={styles.summary}>
              {DETAILS_TITLE}
            </summary>
            <div className={styles.detailsBody}>
              <details
                className={styles.details}
                open={perChannelOpen}
                onToggle={(event) => {
                  setPerChannelOpen(event.currentTarget.open);
                }}
              >
                <summary className={styles.summary}>{DETAIL_PER_CHANNEL}</summary>
                <div className={styles.detailsBody}>
                  <ChannelRecordingTable
                    channels={settings.channels}
                    storages={settings.storages}
                    drafts={drafts}
                    tunerByGroup={tunerByGroup}
                    disabled={busy}
                    onChange={(id, next) => {
                      setDrafts((prev) => new Map(prev).set(id, next));
                    }}
                  />
                </div>
              </details>
              <div className={overview.rows}>
                <Link href="/settings/machines" className={overview.row}>
                  <span className={overview.rowBody}>
                    <span className={overview.rowTitle}>{TUNERS_ENTRY_TITLE}</span>
                    <span className={overview.rowSub}>{tunersEntryText(settings.roleMode)}</span>
                  </span>
                </Link>
                <Link href="/settings/storage" className={overview.row}>
                  <span className={overview.rowBody}>
                    <span className={overview.rowTitle}>{DETAIL_ROWS.storages.title}</span>
                    <span className={overview.rowSub}>{DETAIL_ROWS.storages.sub}</span>
                  </span>
                </Link>
                <Link href="/settings/encoding" className={overview.row}>
                  <span className={overview.rowBody}>
                    <span className={overview.rowTitle}>{DETAIL_ROWS.encoding.title}</span>
                    <span className={overview.rowSub}>{DETAIL_ROWS.encoding.sub}</span>
                  </span>
                </Link>
              </div>
              <p className={styles.cardNote}>{applyLeadText(shards, settings.maintenanceTime)}</p>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>反映のタイミング</span>
                <select
                  ref={applySelect}
                  className={styles.select}
                  autoComplete="off"
                  value={applyMode}
                  disabled={busy || immediate}
                  onChange={(event) => {
                    setApplyMode(event.target.value as ApplyMode);
                  }}
                >
                  <option value="maintenance">
                    メンテナンス時刻（{maintenanceTimeText(settings.maintenanceTime)}
                    。録画が途切れにくい）
                  </option>
                  <option value="now">{applyNowOptionText(shards)}</option>
                </select>
              </label>
              {settings.revisions.length > 0 ? (
                <>
                  <h3 className={styles.fieldLabel}>反映の記録</h3>
                  <ul className={styles.list}>
                    {settings.revisions.map((r) => (
                      <li key={r.id} className={styles.listItem}>
                        <div className={styles.listBody}>
                          <span>
                            {revisionTargetText(r.target)}の設定：{revisionStatusText(r.status)}
                          </span>
                          <span className={styles.muted}>
                            {formatStart(new Date(r.createdAt))}に保存
                            {r.status === 'pending' && r.scheduledAt !== null && r.error === null
                              ? `、${formatStart(new Date(r.scheduledAt))}に反映`
                              : ''}
                            {r.status === 'applied' && r.appliedAt !== null
                              ? `、${formatStart(new Date(r.appliedAt))}に反映`
                              : ''}
                            {r.error === null
                              ? ''
                              : r.status === 'pending'
                                ? `。${r.error}`
                                : `（${r.error}）`}
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
            </div>
          </details>
        </section>

        <ResultNotices notices={band.notices} />

        <div className={styles.saveBar}>
          <div className={styles.actions}>
            <button
              type="button"
              className={`${styles.button} ${styles.primary}`}
              disabled={!canSave}
              aria-busy={busy}
              onClick={askToSave}
            >
              {SAVE_BUTTON}
            </button>
            <button type="button" className={styles.button} disabled={busy} onClick={resetAll}>
              {UNDO_BUTTON}
            </button>
          </div>
          <span className={styles.cardNote}>
            {saveBarNote(settings.maintenanceTime, effectiveMode === 'now')}
          </span>
        </div>
        {result === null ? null : (
          <p className={styles.notice} data-tone={result.tone} data-toast="" role="status">
            {result.text}
          </p>
        )}
      </div>
      <ConfirmDialog
        open={confirm !== null}
        title={confirm?.title ?? ''}
        items={confirm?.items ?? []}
        lines={confirm?.lines ?? []}
        confirmLabel="保存する"
        cancelLabel="やめる"
        busy={busy}
        onConfirm={() => {
          void save();
        }}
        onCancel={() => {
          setConfirm(null);
        }}
      />
    </>
  );
}
