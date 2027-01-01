/**
 * 全録する局のチップ（放送の種類のタブと、局のオン・オフ）。
 *
 * @see docs/design/settings-rethink.md §7
 * @module
 */

'use client';

import { useState } from 'react';
import { addsGroup } from '@mirune/shared/domain';
import {
  type ChannelType,
  availableTypes,
  pickType,
  recordingCountText,
} from '../../lib/channel-type-tabs';
import { UNWATCHABLE_LABEL, UNWATCHABLE_MARK } from '../../lib/channel-access-messages';
import type { SettingsChannel } from '../../lib/settings-recording';
import { groupSubChannels, subChannelsLabel, subChannelsOpenLabel } from '../../lib/sub-channels';
import { ChannelTypeTabs } from '../ChannelTypeTabs';
import { ChipGrid, ChipToggle } from './ChoiceChips';
import styles from './Settings.module.css';

/**
 * 全録する局のチップを表示する。放送の種類のタブで切り替え、局を押すとオン・オフ。
 * サブチャンネルはチップの並びの下の1行（「サブチャンネルを表示（n）」）に、放送の種類ごとにまとめて折りたたむ。
 * 全録できる局に上限があるとき（用途を自動で決め、予約録画と視聴のためにチューナーを残すとき）は、
 * 上限に当たっていて、新しい電波になる局のチップを押せなくする（選んである局は外せる）。
 */
export function StationChips({
  channels,
  enabled,
  limitReached,
  note,
  disabled = false,
  onToggle,
}: {
  /** 全局 */
  channels: readonly SettingsChannel[];
  /** 全録する局のID（編集中） */
  enabled: ReadonlySet<number>;
  /** 放送の種類ごとに、これ以上、新しい電波の局は足せないか */
  limitReached?: (type: ChannelType) => boolean;
  /** 選んでいる放送の種類の下に出す、全録する局の数の文 */
  note?: (type: ChannelType | null) => string;
  /** trueなら操作できない（保存中など）。既定はfalse */
  disabled?: boolean;
  /** 局をオン・オフしたときに、局のidと新しい状態を渡して呼ぶ */
  onToggle: (channelId: number, on: boolean) => void;
}) {
  const types = availableTypes(channels);
  const [picked, setPicked] = useState<ChannelType | null>(null);
  const type = pickType(types, picked);
  // サブチャンネルを開いたか（放送の種類ごと。利用者が押すまでは未定）
  const [openSubs, setOpenSubs] = useState<Readonly<Record<string, boolean>>>({});
  if (channels.length === 0) {
    return (
      <p className={styles.cardNote}>
        局が登録されていません。局の取り込みは、初期設定または管理コマンドで行います。
      </p>
    );
  }
  const asPlan = channels.map((c) => ({
    transportGroup: c.transportGroup,
    timeshiftEnabled: enabled.has(c.id),
  }));
  const shown = channels.filter((c) => c.type === type);
  const groups = groupSubChannels(shown);
  // サブチャンネルは局ごとに行を分けず、チップの並びの下の1行にまとめて折りたたむ（名前で主チャンネルが分かる）。
  // 全録しているサブチャンネルがあるときは、最初から開いておく（選んである局が隠れないように）
  const subs = groups.flatMap((group) => group.subs);
  const subsOpen = openSubs[type ?? ''] ?? subs.some((sub) => enabled.has(sub.id));
  const enabledCount = (t: ChannelType) =>
    channels.filter((c) => c.type === t && enabled.has(c.id)).length;
  // 上限のとき新しい電波の局は押せない
  const chip = (channel: SettingsChannel) => {
    const on = enabled.has(channel.id);
    const blocked =
      !on && limitReached?.(channel.type) === true && addsGroup(asPlan, channel.transportGroup);
    return (
      <ChipToggle
        key={channel.id}
        label={channel.name}
        pressed={on}
        {...(channel.unwatchable === true
          ? {
              mark: (
                <span
                  className={styles.unwatchable}
                  role="img"
                  aria-label={UNWATCHABLE_LABEL}
                  title={UNWATCHABLE_LABEL}
                >
                  {UNWATCHABLE_MARK}
                </span>
              ),
            }
          : {})}
        disabled={disabled || blocked}
        onToggle={() => {
          onToggle(channel.id, !on);
        }}
      />
    );
  };
  return (
    <>
      {type === null ? null : (
        <ChannelTypeTabs
          tabs={types.map((t) => ({ type: t, note: recordingCountText(enabledCount(t)) }))}
          selected={type}
          onSelect={setPicked}
          panelId="station-chips-panel"
        />
      )}
      <div
        id="station-chips-panel"
        {...(types.length > 1 && type !== null
          ? { role: 'tabpanel', 'aria-labelledby': `station-chips-panel-tab-${type}` }
          : {})}
      >
        <ChipGrid>{groups.map((group) => chip(group.main))}</ChipGrid>
        {subs.length === 0 ? null : (
          <div className={styles.subChips}>
            <button
              type="button"
              className={styles.subToggle}
              aria-expanded={subsOpen}
              onClick={() => {
                setOpenSubs((prev) => ({ ...prev, [type ?? '']: !subsOpen }));
              }}
            >
              <svg
                viewBox="0 0 24 24"
                width="14"
                height="14"
                aria-hidden="true"
                data-open={subsOpen}
              >
                <path
                  d="M9 6l6 6-6 6"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  fill="none"
                />
              </svg>
              {subsOpen ? subChannelsOpenLabel(subs.length) : subChannelsLabel(subs.length)}
            </button>
            {subsOpen ? <ChipGrid>{subs.map((sub) => chip(sub))}</ChipGrid> : null}
          </div>
        )}
      </div>
      {note === undefined ? null : (
        <p className={styles.cardNote} aria-live="polite">
          {note(type)}
        </p>
      )}
    </>
  );
}
