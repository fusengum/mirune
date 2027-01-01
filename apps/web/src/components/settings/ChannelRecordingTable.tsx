/**
 * 局ごとの全録の設定の表。設定の「全録」と、初期設定の全録の手順で使用する。
 *
 * @see docs/design/settings.md
 * @module
 */
'use client';

import { Fragment, useState } from 'react';
import { type QualityTier, convertedGbPerHour } from '@mirune/shared/domain';
import {
  CHANNEL_TYPE_LABELS,
  type ChannelType,
  availableTypes,
  pickType,
  recordingCountText,
} from '../../lib/channel-type-tabs';
import {
  UNWATCHABLE_LABEL,
  UNWATCHABLE_MARK,
  unwatchableNote,
} from '../../lib/channel-access-messages';
import { formatMonthDay, qualityLabels } from '../../lib/format';
import { retentionDaysText, ringDaysText } from '../../lib/settings-messages';
import { RETENTION_DAYS_OPTIONS, RING_DAYS_OPTIONS } from '../../lib/settings-plan';
import type { SettingsChannel, SettingsStorage } from '../../lib/settings-recording';
import { storageLabels } from '../../lib/storage-label';
import { groupSubChannels, subChannelsLabel, subChannelsOpenLabel } from '../../lib/sub-channels';
import { ChannelTypeTabs } from '../ChannelTypeTabs';
import { CollapsibleRows } from './CollapsibleRows';
import styles from './Settings.module.css';

/** 1つの局の、保存前の全録の設定 */
export interface ChannelDraft {
  /** 全録する */
  timeshiftEnabled: boolean;
  /** DR（放送画質）で視聴できる日数 */
  ringDays: number;
  /** 変換後の画質 */
  quality: QualityTier;
  /** 番組を残す期間（日） */
  retentionDays: number;
  /** 全録の録画先の保存先ID。既定の保存先のときはnull */
  ringStorageId: number | null;
}

/** 放送の種類の表示名 */
export const TYPE_LABELS = CHANNEL_TYPE_LABELS;

/**
 * 変換済みの1時間あたりの目安。実際に変換した番組の大きさ（局×画質）があればそれ（「実測 約2.5 GB/時」）、
 * なければ実測から決めた既定値（標準 約2.6 GB/時）を返す。
 *
 * @param channel 対象の局
 * @param quality 変換後の画質
 * @returns 画面に出す目安の文字列
 */
function qualityHint(channel: SettingsChannel, quality: QualityTier): string {
  const measured = channel.measuredConverted?.[quality];
  const value = convertedGbPerHour(quality, channel.measuredConverted);
  return `${measured === undefined ? '約' : '実測 約'}${value.toFixed(1)} GB/時`;
}

/**
 * 局ごとの全録の設定の表。全録のオン・オフ、DR（放送画質）で視聴できる日数、
 * 変換後の画質、番組を残す期間、全録の録画先を編集する。使用するチューナーはMiruneが決めた結果を表示のみ。
 * 初期設定のウィザードでも使用する（`showStorage`をfalseにすると録画先の列を出さない）。
 */
export function ChannelRecordingTable({
  channels,
  storages,
  drafts,
  tunerByGroup,
  disabled = false,
  showStorage = true,
  onChange,
}: {
  /** 表示する局 */
  channels: readonly SettingsChannel[];
  /** 選択できる保存先 */
  storages: readonly SettingsStorage[];
  /** 局IDごとの、保存前の設定 */
  drafts: ReadonlyMap<number, ChannelDraft>;
  /** 電波のまとまり → 割り当てたチューナー名（なければ表示しない） */
  tunerByGroup: ReadonlyMap<string, string>;
  /** 編集を止める */
  disabled?: boolean;
  /** 録画先の列を出す */
  showStorage?: boolean;
  /** 設定が変わったときに呼ぶ */
  onChange: (channelId: number, next: ChannelDraft) => void;
}) {
  const ringStorages = storages.filter((s) => s.kind === 'ring' && s.enabled);
  const storageNames = storageLabels(storages);
  const types = availableTypes(channels);
  // 切り替えても保存前の変更（drafts）は親が持っているので消えない。選んでいる種類の局が無くなったら最初の種類に戻す
  const [picked, setPicked] = useState<ChannelType | null>(null);
  const type = pickType(types, picked);
  const shown = channels.filter((c) => c.type === type);
  const groups = groupSubChannels(shown);
  const columns = showStorage ? 7 : 6;
  if (channels.length === 0) {
    return (
      <p className={styles.cardNote}>
        局が登録されていません。局の取り込みは、初期設定または管理コマンドで行います。
      </p>
    );
  }
  const groupCount = new Map<string, number>();
  for (const c of channels) {
    const d = drafts.get(c.id);
    if (d?.timeshiftEnabled === true) {
      groupCount.set(c.transportGroup, (groupCount.get(c.transportGroup) ?? 0) + 1);
    }
  }
  const enabledCount = (t: ChannelType) =>
    channels.filter((c) => c.type === t && drafts.get(c.id)?.timeshiftEnabled === true).length;
  return (
    <>
      {type === null ? null : (
        <ChannelTypeTabs
          tabs={types.map((t) => ({ type: t, note: recordingCountText(enabledCount(t)) }))}
          selected={type}
          onSelect={setPicked}
          panelId="channel-type-panel"
        />
      )}
      <div
        className={styles.tableWrap}
        id="channel-type-panel"
        {...(types.length > 1 && type !== null
          ? { role: 'tabpanel', 'aria-labelledby': `channel-type-panel-tab-${type}` }
          : {})}
      >
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">チャンネル</th>
              <th scope="col">全録</th>
              <th scope="col" className={styles.wrap}>
                DR（放送画質）で視聴できる日数
              </th>
              <th scope="col">変換後の画質</th>
              <th scope="col">変換済みの保持期間</th>
              {showStorage ? <th scope="col">全録の録画先</th> : null}
              <th scope="col">使用するチューナー</th>
            </tr>
          </thead>
          <tbody>
            {groups.map((group) => (
              <Fragment key={group.main.id}>
                {renderRow(group.main, false)}
                {group.subs.length > 0 ? (
                  <CollapsibleRows
                    label={subChannelsLabel(group.subs.length)}
                    openLabel={subChannelsOpenLabel(group.subs.length)}
                    colSpan={columns}
                  >
                    {group.subs.map((channel) => renderRow(channel, true))}
                  </CollapsibleRows>
                ) : null}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );

  /**
   * 1局ぶんの行を描画する
   *
   * @param channel 対象の局
   * @param sub サブチャンネルである（主チャンネルの下に畳んで出す）
   * @returns 表の行
   */
  function renderRow(channel: SettingsChannel, sub: boolean) {
    const draft = drafts.get(channel.id) ?? {
      timeshiftEnabled: channel.timeshiftEnabled,
      ringDays: channel.ringDays,
      quality: channel.quality,
      retentionDays: channel.retentionDays,
      ringStorageId: channel.ringStorageId,
    };
    const set = (patch: Partial<ChannelDraft>) => {
      onChange(channel.id, { ...draft, ...patch });
    };
    const tuner = draft.timeshiftEnabled ? tunerByGroup.get(channel.transportGroup) : undefined;
    const shared = groupCount.get(channel.transportGroup) ?? 0;
    const controlsDisabled = disabled || !draft.timeshiftEnabled;
    const ringOptions = RING_DAYS_OPTIONS.includes(
      draft.ringDays as (typeof RING_DAYS_OPTIONS)[number],
    )
      ? [...RING_DAYS_OPTIONS]
      : [...RING_DAYS_OPTIONS, draft.ringDays].sort((a, b) => a - b);
    const retentionOptions = RETENTION_DAYS_OPTIONS.includes(
      draft.retentionDays as (typeof RETENTION_DAYS_OPTIONS)[number],
    )
      ? [...RETENTION_DAYS_OPTIONS]
      : [...RETENTION_DAYS_OPTIONS, draft.retentionDays].sort((a, b) => a - b);
    return (
      <tr key={channel.id} className={sub ? styles.subRow : undefined}>
        <td>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
            <span className={styles.strong}>{channel.name}</span>
            {channel.number === null ? null : (
              <span className={styles.muted}>{channel.number}</span>
            )}
            {channel.unwatchable === true ? (
              <span
                className={styles.unwatchable}
                role="img"
                aria-label={UNWATCHABLE_LABEL}
                title={UNWATCHABLE_LABEL}
              >
                {UNWATCHABLE_MARK}
              </span>
            ) : null}
          </div>
          {channel.unwatchable === true ? (
            <div className={styles.muted}>
              {unwatchableNote(
                channel.accessCheckedAt == null ? null : formatMonthDay(channel.accessCheckedAt),
              )}
            </div>
          ) : null}
        </td>
        <td>
          <label className={styles.check}>
            <input
              type="checkbox"
              aria-label={`${channel.name}を全録する`}
              checked={draft.timeshiftEnabled}
              disabled={disabled}
              onChange={(event) => {
                set({
                  timeshiftEnabled: event.target.checked,
                  ringStorageId:
                    draft.ringStorageId ??
                    (ringStorages.length === 1 ? (ringStorages[0]?.id ?? null) : null),
                });
              }}
            />
            録画する
          </label>
        </td>
        <td>
          <select
            className={styles.select}
            aria-label={`${channel.name}のDR（放送画質）で視聴できる日数`}
            value={draft.ringDays}
            disabled={controlsDisabled}
            onChange={(event) => {
              set({ ringDays: Number(event.target.value) });
            }}
          >
            {ringOptions.map((days) => (
              <option key={days} value={days}>
                {ringDaysText(days)}
              </option>
            ))}
          </select>
        </td>
        <td>
          <select
            className={styles.select}
            aria-label={`${channel.name}の変換後の画質`}
            value={draft.quality}
            disabled={controlsDisabled}
            onChange={(event) => {
              set({ quality: event.target.value as QualityTier });
            }}
          >
            {(Object.keys(qualityLabels) as QualityTier[]).map((q) => (
              <option key={q} value={q}>
                {qualityLabels[q]}（{qualityHint(channel, q)}）
              </option>
            ))}
          </select>
        </td>
        <td>
          <select
            className={styles.select}
            aria-label={`${channel.name}の変換済みの保持期間`}
            value={draft.retentionDays}
            disabled={controlsDisabled}
            onChange={(event) => {
              set({ retentionDays: Number(event.target.value) });
            }}
          >
            {retentionOptions.map((days) => (
              <option key={days} value={days}>
                {retentionDaysText(days)}
              </option>
            ))}
          </select>
        </td>
        {showStorage ? (
          <td>
            <select
              className={styles.select}
              aria-label={`${channel.name}の全録の録画先`}
              value={draft.ringStorageId ?? ''}
              disabled={controlsDisabled}
              onChange={(event) => {
                set({
                  ringStorageId: event.target.value === '' ? null : Number(event.target.value),
                });
              }}
            >
              <option value="">未設定</option>
              {ringStorages.map((s) => (
                <option key={s.id} value={s.id}>
                  {storageNames.get(s.id) ?? '全録の録画先'}
                </option>
              ))}
            </select>
          </td>
        ) : null}
        <td className={`${styles.muted} ${styles.wrap}`}>
          {tuner === undefined
            ? draft.timeshiftEnabled
              ? '足りません'
              : '—'
            : shared > 1
              ? `${tuner}（${shared}局で共用）`
              : tuner}
        </td>
      </tr>
    );
  }
}
