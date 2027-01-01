/**
 * 初期設定ウィザード（`/setup`）の手順4「全録する局と残す時間帯」。全録する局と残す時間帯、必要な容量を決める。
 *
 * @see docs/design/setup-wizard.md §1
 * @module
 */
'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_SETUP_DRAFT,
  type QualityTier,
  type StoreMode,
  avoidableEpgGaps,
  estimateCapacity,
  stepBlockers,
} from '@mirune/shared/domain';
import { approxBytes, formatBytes, qualityLabels } from '../../../lib/format';
import {
  CAPACITY_FREE_LABEL,
  CAPACITY_LEGEND,
  CAPACITY_NEED_LABEL,
  CAPACITY_SHORT_TEXT,
  CAPACITY_TIGHT_TEXT,
  CAPACITY_TITLE,
  CAPACITY_VERDICTS,
  CHANNEL_NONE_TEXT,
  CHANNEL_PICK_TITLE,
  CHANNEL_SWAP_NOTE,
  KEEP_HOURS_CHOICES,
  KEEP_HOURS_GROUP_LABEL,
  KEEP_NOTE,
  KEEP_PER_CHANNEL_NOTE,
  KEEP_TEXTS_DR,
  KEEP_TITLE,
  QUALITY_LABEL,
  RECHECK_BUTTON,
  RECOMMEND_LABEL,
  RECORDING_STEP_LEAD,
  REPICK_CHANNELS_BUTTON,
  RETENTION_LABEL,
  RING_DAYS_LABEL,
  RING_ONE_DAY_BUTTON,
  STORAGE_CHANGE_NOTE,
  STORAGE_CHECKING_TEXT,
  STORAGE_DETAILS_SUMMARY,
  STORAGE_FAILED_TEXT,
  STORAGE_NOT_WRITABLE_GUIDE,
  STORAGE_PLACE_LABELS,
  STORAGE_PLACE_UNKNOWN,
  blockerText,
  channelCountText,
  channelOverText,
  diskNotWritableText,
  recommendSuffix,
  recordingDecidedDrText,
  recordingDecidedText,
  storeModeNeedNote,
  remoteKeyLabel,
  ringDaysOptionText,
  tunerLimitText,
  setupFailureText,
} from '../../../lib/setup-messages';
import {
  UNWATCHABLE_LABEL,
  UNWATCHABLE_MARK,
  UNWATCHABLE_SETUP_NOTE,
} from '../../../lib/channel-access-messages';
import {
  STORE_MODE_CHOICES,
  STORE_MODE_TITLE,
  autoLimitText,
  epgGapTexts,
  noReserveTunerText,
  retentionDaysText,
} from '../../../lib/settings-messages';
import {
  RETENTION_DAYS_OPTIONS,
  RING_DAYS_OPTIONS,
  autoPlanOf,
  epgGapsOf,
  noReserveOf,
  planTunersOf,
} from '../../../lib/settings-plan';
import {
  ALL_HOURS_MASK,
  autoStorageReady,
  buildChannelDrafts,
  countBands,
  draftOf,
  judgeCapacity,
  recommendChannels,
  storageSpaceOf,
} from '../../../lib/setup-plan';
import { TYPE_LABELS } from '../../settings/ChannelRecordingTable';
import { KeepHoursGrid } from '../../settings/KeepHoursGrid';
import shared from '../../settings/Settings.module.css';
import styles from '../Setup.module.css';
import type { StepProps } from '../SetupWizard';
import { callApi } from '../api';
import { CheckList, CheckOption, ChoiceCards, Decided, Details, SummaryList } from '../parts';

const RECOMMENDED = DEFAULT_SETUP_DRAFT.defaults;

/**
 * 手順4：全録する局と残す時間帯。局はおすすめ（地デジを番号の若い順に、チューナーで録れる分）を最初から選んでおく。
 * 残し方は全局まとめての値（おすすめを最初から入れる。局ごとの違いは、あとで設定から）。残す時間帯は
 * 「1日中残す／残す時間帯を選ぶ」の2択で、選んだときだけ表を開く。必要な容量と空きをこの手順の下に出す。
 * 入力は「次へ」で下書き（setup.wizard）に保存し、全録を始めるときに局の表へ書く
 */
export function RecordingStep({ data, setControl, setSave, refresh, storage }: StepProps) {
  const { recording, state } = data;
  const mains = useMemo(() => recording.channels.filter((c) => !c.isSub), [recording.channels]);
  // 使い方をMiruneが自動で決めるときは、設定画面の保存と同じ関数で用途を決めて数える
  // （下のuseStateの初期化で使うので、その前に置く。後ろに置くと初回の描画でReferenceErrorになる）
  const auto = recording.roleMode === 'auto';
  const [selected, setSelected] = useState<Set<number>>(() => {
    // まだ1度も選んでいなければ、おすすめを選んでおく
    if (Object.keys(state.draft.channels).length === 0) {
      return recommendChannels({
        tuners: recording.tuners,
        channels: recording.channels,
        minReserve: recording.minReserve,
        ...(auto
          ? {
              // 全録していない局の番組情報を集めるチューナーを1本残せるときは、残す
              decide: (trial: ReadonlySet<number>) => {
                const result = autoPlanOf(
                  recording,
                  recording.channels.map((c) => ({ ...c, timeshiftEnabled: trial.has(c.id) })),
                );
                return result.ok && avoidableEpgGaps(result.epgGaps).length === 0;
              },
            }
          : {}),
      });
    }
    return new Set(
      recording.channels.filter((c) => draftOf(state, c).timeshiftEnabled).map((c) => c.id),
    );
  });
  const [defaults, setDefaults] = useState(state.draft.defaults);
  const [keepMode, setKeepMode] = useState(state.draft.keepHoursMode);
  // 番組の残し方。既定は決めず、選択するまで進めない（docs/design/dr-store.md）
  const [storeMode, setStoreMode] = useState<StoreMode | null>(state.draft.storeMode);
  const dr = storeMode === 'dr';
  const [masks, setMasks] = useState<Map<number, number>>(
    () => new Map(recording.channels.map((c) => [c.id, draftOf(state, c).keepHoursMask])),
  );
  const pickHeading = useRef<HTMLHeadingElement | null>(null);

  const picked = useMemo(
    () => recording.channels.map((c) => ({ ...c, timeshiftEnabled: selected.has(c.id) })),
    [recording.channels, selected],
  );
  const autoPlan = useMemo(
    () => (auto ? autoPlanOf(recording, picked) : null),
    [auto, recording, picked],
  );
  const plan = useMemo(
    () =>
      autoPlan?.plan ??
      planTunersOf({
        tuners: recording.tuners,
        channels: picked,
        minReserve: recording.minReserve,
      }),
    [autoPlan, recording, picked],
  );
  const limit =
    autoPlan === null
      ? tunerLimitText(countBands(recording.tuners, 'timeshift'))
      : autoLimitText(autoPlan.decided);
  const over = selected.size > 0 && !(autoPlan?.ok ?? plan.ok);
  // 用途が自動で、選択の結果、予約・視聴用が0台になるとき
  const noReserve =
    autoPlan === null || selected.size === 0
      ? null
      : noReserveOf({
          ...recording,
          channels: picked,
          tuners: recording.tuners.map((t) => ({
            ...t,
            role: autoPlan.decided.roles.find((r) => r.id === t.id)?.role ?? t.role,
          })),
        });
  const epgTexts = useMemo(
    () =>
      epgGapTexts(
        autoPlan?.epgGaps ??
          epgGapsOf({ hosts: recording.hosts, tuners: recording.tuners, channels: picked }, plan),
      ),
    [autoPlan, recording.hosts, recording.tuners, picked, plan],
  );

  // 両方の方式の見積もりを出し、選択カードに並べる（docs/design/dr-store.md §7.3）。判定は選択した方式の値で行う（未選択なら変換して残す）
  const estimates = useMemo(() => {
    const input = recording.channels.map((c) => ({
      timeshiftEnabled: selected.has(c.id),
      keepHoursMask: keepMode === 'all' ? ALL_HOURS_MASK : (masks.get(c.id) ?? ALL_HOURS_MASK),
      ringDays: defaults.ringDays,
      retentionDays: defaults.retentionDays,
      quality: defaults.quality,
      measuredGbPerHour: c.measuredGbPerHour,
      measuredConverted: c.measuredConverted,
    }));
    return {
      convert: estimateCapacity(input, 'convert'),
      dr: estimateCapacity(input, 'dr'),
    };
  }, [recording.channels, selected, keepMode, masks, defaults]);
  const estimate = dr ? estimates.dr : estimates.convert;
  const ringSpace = storageSpaceOf(recording.storages, 'ring');
  const archiveSpace = storageSpaceOf(recording.storages, 'archive');
  const capacity = judgeCapacity({
    ringBytes: estimate.ringBytes,
    convertedBytes: estimate.convertedBytes,
    ring: ringSpace,
    archive: archiveSpace,
  });
  // 登録済みの保存先がそろっていれば、確認の結果を待たずに進める
  const storageReady =
    (ringSpace !== null && archiveSpace !== null) || autoStorageReady(storage.view);
  const failedItem =
    storage.view === null || storageReady
      ? null
      : storage.view.ring.status !== 'ready' && storage.view.ring.status !== 'checking'
        ? storage.view.ring
        : storage.view.archive.status !== 'ready' && storage.view.archive.status !== 'checking'
          ? storage.view.archive
          : null;

  const blockers = stepBlockers(4, {
    timeshiftCount: selected.size,
    tunerPlanOk: plan.ok,
    storeModeChosen: storeMode !== null,
    storageReady,
    ringShort: capacity.level === 'ring_short',
  });
  const first = blockers[0];
  useEffect(() => {
    setControl({ blocker: first === undefined ? null : blockerText(first) });
  }, [first, setControl]);

  const save = async (): Promise<true | false | string> => {
    const rings = recording.storages.filter((s) => s.kind === 'ring' && s.enabled);
    const result = await callApi('PUT', '/api/setup/draft', {
      defaults,
      keepHoursMode: keepMode,
      ...(storeMode === null ? {} : { storeMode }),
      channels: buildChannelDrafts({
        channels: recording.channels,
        selected,
        defaults,
        keepHoursMode: keepMode,
        masks,
        ringStorageId: rings.length === 1 ? (rings[0]?.id ?? null) : null,
      }),
    }).catch(() => null);
    if (result?.ok !== true) return setupFailureText(result);
    refresh();
    return true;
  };
  useEffect(() => {
    setSave(save);
    return () => {
      setSave(null);
    };
  });

  const enabled = mains.filter((c) => selected.has(c.id));
  const ringPercent =
    capacity.freeBytes > 0 ? Math.min(100, (estimate.ringBytes / capacity.freeBytes) * 100) : 0;
  const convertedPercent =
    capacity.freeBytes > 0
      ? Math.max(
          0,
          Math.min(100 - ringPercent, (estimate.convertedBytes / capacity.freeBytes) * 100),
        )
      : 0;

  return (
    <>
      <p className={styles.lead}>{RECORDING_STEP_LEAD}</p>
      <section className={shared.card} aria-labelledby="pick-heading">
        <h2 id="pick-heading" ref={pickHeading} tabIndex={-1} className={shared.cardTitle}>
          {CHANNEL_PICK_TITLE}
        </h2>
        <p className={shared.cardNote}>
          {limit}
          {mains.length > selected.size && !over ? CHANNEL_SWAP_NOTE : ''}
        </p>
        {noReserve?.reserveNone === true && !over ? (
          <p className={shared.notice} data-tone="warn" role="status">
            {noReserveTunerText(noReserve.guide)}
          </p>
        ) : null}
        <CheckList label={CHANNEL_PICK_TITLE}>
          {mains.map((c) => (
            <CheckOption
              key={c.id}
              checked={selected.has(c.id)}
              number={remoteKeyLabel(c.number)}
              title={c.name}
              right={
                c.unwatchable === true ? (
                  <>
                    <span
                      className={shared.unwatchable}
                      role="img"
                      aria-label={UNWATCHABLE_LABEL}
                      title={UNWATCHABLE_LABEL}
                    >
                      {UNWATCHABLE_MARK}
                    </span>{' '}
                    {TYPE_LABELS[c.type]}
                  </>
                ) : (
                  TYPE_LABELS[c.type]
                )
              }
              onChange={(checked) => {
                setSelected((prev) => {
                  const next = new Set(prev);
                  if (checked) next.add(c.id);
                  else next.delete(c.id);
                  return next;
                });
              }}
            />
          ))}
        </CheckList>
        {mains.some((c) => c.unwatchable === true) ? (
          <p className={shared.cardNote}>{UNWATCHABLE_SETUP_NOTE}</p>
        ) : null}
        {over ? (
          <p className={shared.notice} data-tone="danger" role="alert">
            {channelOverText(limit)}
          </p>
        ) : (
          <p className={shared.notice} data-tone={selected.size > 0 ? 'ok' : 'warn'} role="status">
            {selected.size > 0 ? channelCountText(enabled.length) : CHANNEL_NONE_TEXT}
          </p>
        )}
        {selected.size > 0
          ? epgTexts.map((text) => (
              <p key={text} className={shared.notice} data-tone="warn" role="status">
                {text}
              </p>
            ))
          : null}
      </section>

      <section className={shared.card} aria-labelledby="keep-heading">
        <h2 id="keep-heading" className={shared.cardTitle}>
          {KEEP_TITLE}
        </h2>
        <ChoiceCards
          label={STORE_MODE_TITLE}
          value={storeMode}
          options={(['convert', 'dr'] as const).map((mode) => ({
            value: mode,
            title: STORE_MODE_CHOICES[mode].label,
            text: STORE_MODE_CHOICES[mode].lead,
            ...(selected.size > 0
              ? {
                  note: storeModeNeedNote(
                    approxBytes(estimates[mode].ringBytes + estimates[mode].convertedBytes),
                  ),
                }
              : {}),
          }))}
          onChange={setStoreMode}
        />
        <p className={shared.cardNote}>{dr ? KEEP_TEXTS_DR.note : KEEP_NOTE}</p>
        <div className={shared.fieldRow}>
          <label className={shared.field}>
            <span className={shared.fieldLabel}>{RING_DAYS_LABEL}</span>
            <select
              className={shared.select}
              value={defaults.ringDays}
              onChange={(event) => {
                setDefaults((prev) => ({ ...prev, ringDays: Number(event.target.value) }));
              }}
            >
              {RING_DAYS_OPTIONS.map((d) => (
                <option key={d} value={d}>
                  {ringDaysOptionText(d)}
                  {recommendSuffix(d === RECOMMENDED.ringDays)}
                </option>
              ))}
            </select>
          </label>
          {dr ? null : (
            <label className={shared.field}>
              <span className={shared.fieldLabel}>{QUALITY_LABEL}</span>
              <select
                className={shared.select}
                value={defaults.quality}
                onChange={(event) => {
                  setDefaults((prev) => ({ ...prev, quality: event.target.value as QualityTier }));
                }}
              >
                {(Object.keys(qualityLabels) as QualityTier[]).map((q) => (
                  <option key={q} value={q}>
                    {qualityLabels[q]}
                    {recommendSuffix(q === RECOMMENDED.quality)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className={shared.field}>
            <span className={shared.fieldLabel}>
              {dr ? KEEP_TEXTS_DR.retentionLabel : RETENTION_LABEL}
            </span>
            <select
              className={shared.select}
              value={defaults.retentionDays}
              onChange={(event) => {
                setDefaults((prev) => ({ ...prev, retentionDays: Number(event.target.value) }));
              }}
            >
              {RETENTION_DAYS_OPTIONS.map((d) => (
                <option key={d} value={d}>
                  {retentionDaysText(d)}
                  {recommendSuffix(d === RECOMMENDED.retentionDays)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <ChoiceCards
          label={KEEP_HOURS_GROUP_LABEL}
          value={keepMode}
          options={[
            {
              value: 'all',
              ...KEEP_HOURS_CHOICES.all,
              ...(dr ? { text: KEEP_TEXTS_DR.allText } : {}),
              badge: RECOMMEND_LABEL,
            },
            { value: 'pick', ...KEEP_HOURS_CHOICES.pick },
          ]}
          onChange={setKeepMode}
        />
        {keepMode === 'pick' && enabled.length > 0 ? (
          <KeepHoursGrid
            channels={enabled.map((c) => ({ id: c.id, name: c.name }))}
            masks={new Map(enabled.map((c) => [c.id, masks.get(c.id) ?? ALL_HOURS_MASK]))}
            onChange={(next) => {
              setMasks((prev) => {
                const copy = new Map(prev);
                for (const [id, mask] of next) copy.set(id, mask);
                return copy;
              });
            }}
          />
        ) : null}
        <p className={shared.cardNote}>{KEEP_PER_CHANNEL_NOTE}</p>
      </section>

      {selected.size > 0 ? (
        <section className={shared.card} aria-labelledby="capacity-heading">
          <h2 id="capacity-heading" className={shared.cardTitle}>
            {CAPACITY_TITLE}
          </h2>
          <p className={styles.capacityLine} role="status">
            <span>{CAPACITY_NEED_LABEL}</span>
            <b>{approxBytes(capacity.needBytes)}</b>
            {capacity.level === 'unknown' ? null : (
              <>
                <span className={styles.capacitySlash}>／</span>
                <span>{CAPACITY_FREE_LABEL}</span>
                <b>{formatBytes(capacity.freeBytes)}</b>
              </>
            )}
            <span className={styles.verdict} data-level={capacity.level}>
              {dr && capacity.level === 'converted_tight'
                ? KEEP_TEXTS_DR.tightVerdict
                : CAPACITY_VERDICTS[capacity.level]}
            </span>
          </p>
          {capacity.level === 'unknown' ? null : (
            <>
              <div className={styles.meter} aria-hidden="true">
                <span className={styles.meterRing} style={{ width: `${ringPercent}%` }} />
                <span className={styles.meterConverted} style={{ width: `${convertedPercent}%` }} />
              </div>
              <ul className={styles.legend}>
                <li>
                  <span
                    className={styles.legendMark}
                    style={{ background: 'var(--color-bar-cm)' }}
                  />
                  {dr ? KEEP_TEXTS_DR.legendRing : CAPACITY_LEGEND.ring}
                  {approxBytes(estimate.ringBytes)}
                </li>
                <li>
                  <span
                    className={styles.legendMark}
                    style={{ background: 'var(--color-action)' }}
                  />
                  {dr ? KEEP_TEXTS_DR.legendKept : CAPACITY_LEGEND.converted}
                  {approxBytes(estimate.convertedBytes)}
                </li>
                <li>
                  {CAPACITY_LEGEND.free}
                  {formatBytes(capacity.freeBytes)}
                </li>
              </ul>
            </>
          )}
          {capacity.level === 'ring_short' ? (
            <>
              <p className={shared.notice} data-tone="danger" role="alert">
                {CAPACITY_SHORT_TEXT}
              </p>
              <div className={styles.row}>
                {defaults.ringDays > 1 ? (
                  <button
                    type="button"
                    className={`${shared.button} ${shared.primary}`}
                    onClick={() => {
                      setDefaults((prev) => ({ ...prev, ringDays: 1 }));
                    }}
                  >
                    {RING_ONE_DAY_BUTTON}
                  </button>
                ) : null}
                <button
                  type="button"
                  className={shared.button}
                  onClick={() => {
                    pickHeading.current?.scrollIntoView({ block: 'start' });
                    pickHeading.current?.focus({ preventScroll: true });
                  }}
                >
                  {REPICK_CHANNELS_BUTTON}
                </button>
              </div>
            </>
          ) : null}
          {capacity.level === 'converted_tight' ? (
            <p className={shared.notice} data-tone="warn">
              {dr ? KEEP_TEXTS_DR.tightText : CAPACITY_TIGHT_TEXT}
            </p>
          ) : null}
          {capacity.level === 'unknown' && failedItem === null ? (
            <p className={shared.notice} role="status">
              {STORAGE_CHECKING_TEXT}
            </p>
          ) : null}
          {failedItem === null ? null : (
            <>
              <p className={shared.notice} data-tone="danger" role="alert">
                {failedItem.status === 'not_writable'
                  ? diskNotWritableText(failedItem.reason)
                  : STORAGE_FAILED_TEXT}
              </p>
              {failedItem.status === 'not_writable' ? (
                <p className={shared.cardNote}>{STORAGE_NOT_WRITABLE_GUIDE}</p>
              ) : null}
              <div className={styles.row}>
                <button
                  type="button"
                  className={`${shared.button} ${shared.primary}`}
                  onClick={storage.recheck}
                >
                  {RECHECK_BUTTON}
                </button>
              </div>
            </>
          )}
          <Details summary={STORAGE_DETAILS_SUMMARY}>
            <SummaryList
              rows={[
                {
                  label: STORAGE_PLACE_LABELS.ring,
                  value: data.hostPaths.ring ?? STORAGE_PLACE_UNKNOWN,
                },
                {
                  label: dr ? KEEP_TEXTS_DR.archivePlace : STORAGE_PLACE_LABELS.archive,
                  value: data.hostPaths.archive ?? STORAGE_PLACE_UNKNOWN,
                },
              ]}
            />
            <p className={shared.cardNote}>{STORAGE_CHANGE_NOTE}</p>
          </Details>
        </section>
      ) : null}

      {first === undefined ? (
        <Decided>
          {dr
            ? recordingDecidedDrText({
                count: enabled.length,
                ringDays: ringDaysOptionText(defaults.ringDays),
                retention: retentionDaysText(defaults.retentionDays),
              })
            : recordingDecidedText({
                count: enabled.length,
                ringDays: ringDaysOptionText(defaults.ringDays),
                quality: qualityLabels[defaults.quality],
                retention: retentionDaysText(defaults.retentionDays),
              })}
        </Decided>
      ) : null}
    </>
  );
}
