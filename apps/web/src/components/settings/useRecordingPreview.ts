/**
 * 録画の設定を保存する前に、何が変わるかをブラウザで見積もるフック。
 *
 * @module
 */
'use client';

import { useMemo } from 'react';
import { applyEdits, planRevisions } from '@mirune/shared/mirakc-plan';
import type { RevisionWarning } from '@mirune/shared/mirakc-plan';
import { type ApplyImpact, appliesImmediately } from '../../lib/apply-impact';
import { type HostEdit, withHostEdits } from '../../lib/settings-plan';
import type {
  RecordingSettings,
  SettingsChannel,
  SettingsTuner,
} from '../../lib/settings-recording';
import { withWarningCounts } from '../../lib/warning-counts';

/** 反映の時機。`now`はすぐ、`maintenance`はメンテナンスの時刻 */
export type ApplyMode = 'now' | 'maintenance';

/** マシンの変更がないことを示す、毎回同じ空の配列（再計算を避ける） */
const NO_HOST_EDITS: readonly HostEdit[] = [];

/** 編集中の値（用途は自動のときは決めた結果）を当てた設定 */
export interface EditedRecording {
  /** 編集中のチューナー */
  tuners: readonly SettingsTuner[];
  /** 編集中の局 */
  channels: readonly SettingsChannel[];
}

/**
 * 保存の前に、何が変わるか（mirakcの設定が変わるか、警告、途切れる局）をブラウザでも見積もる。正はサーバー。
 * 全録の設定の画面と「マシンとチューナー」の画面が同じ見積もりを使う（サーバーのsaveRecordingSettingsと同じ判定）。
 *
 * @param settings 保存されている録画の設定
 * @param edited 編集中のチューナーと局
 * @param reassign 局を割り当て直すか
 * @param applyMode 選んでいる反映の時機
 * @param hostEdits マシンの「ほかの録画に譲る」「復号する場所」の変更（既定は変更なし）
 * @returns 見積もり（`preview`）、警告、変更の有無、途切れる影響、すぐ反映できるか、実際に使う反映の時機、設定を作れない理由、全録の区画分けの有無
 */
export function useRecordingPreview(
  settings: RecordingSettings,
  edited: EditedRecording,
  reassign: boolean,
  applyMode: ApplyMode,
  hostEdits: readonly HostEdit[] = NO_HOST_EDITS,
) {
  const preview = useMemo(() => {
    const snapshot = {
      hosts: settings.hosts.map((h) => ({
        id: h.id,
        name: h.name,
        kind: h.kind,
        baseUrl: h.baseUrl,
        yieldToOthers: h.yieldToOthers,
        upstreamDecoded: h.upstreamDecoded,
      })),
      tuners: settings.tuners.map((t) => ({
        id: t.id,
        hostId: t.hostId,
        name: t.name,
        band: t.band,
        role: t.role,
        // 受信コマンドは画面に持ってこない。変わるかどうかの比較には影響しない（前後で同じ値）
        command: 'x',
        sortOrder: t.sortOrder,
      })),
      channels: settings.channels.map((c) => ({
        id: c.id,
        networkId: Math.floor(c.mirakcServiceId / 100000),
        serviceId: c.mirakcServiceId % 100000,
        mirakcServiceId: c.mirakcServiceId,
        name: c.name,
        type: c.type,
        channel: c.transportGroup.slice(c.type.length),
        transportGroup: c.transportGroup,
        sortOrder: 0,
        timeshiftEnabled: c.timeshiftEnabled,
        ringDays: c.ringDays,
        ringStorageId: c.ringStorageId,
        measuredGbPerHour: c.measuredGbPerHour,
      })),
      storages: settings.storages.map((s) => ({
        id: s.id,
        name: s.name,
        kind: s.kind,
        path: s.path,
        enabled: s.enabled,
      })),
      options: { remoteTunerPriority: 0, upstreamDecoded: false },
      pinnedTuners: settings.pinnedTuners,
      shardPorts: settings.shardPorts,
      previousRings: settings.previousRings,
    };
    const applied = applyEdits(snapshot, {
      tuners: edited.tuners.map((t) => ({ id: t.id, role: t.role })),
      channels: edited.channels.map((c) => ({
        id: c.id,
        timeshiftEnabled: c.timeshiftEnabled,
        ringDays: c.ringDays,
        quality: c.quality,
        retentionDays: c.retentionDays,
        ringStorageId: c.ringStorageId,
      })),
    });
    const after =
      hostEdits.length === 0
        ? applied
        : {
            ...applied,
            hosts: withHostEdits(settings.hosts, hostEdits).map((h) => ({
              id: h.id,
              name: h.name,
              kind: h.kind,
              baseUrl: h.baseUrl,
              yieldToOthers: h.yieldToOthers,
              upstreamDecoded: h.upstreamDecoded,
            })),
          };
    try {
      return planRevisions(snapshot, after, settings.deployment, { reassign });
    } catch {
      return null;
    }
  }, [settings, edited, reassign, hostEdits]);

  const warnings: RevisionWarning[] =
    preview?.ok === true ? withWarningCounts(preview.warnings, settings.warningCounts) : [];
  // 「今すぐ」なら、変わらなかった対象の反映待ちも今すぐ反映する（サーバーのcarryPendingRevisionsと同じ）
  const carried =
    preview?.ok === true && applyMode === 'now'
      ? settings.revisions
          .filter((r) => r.status === 'pending' && r.applyMode === 'maintenance')
          .map((r) => r.target)
          .filter((target) => !preview.revisions.some((r) => r.target === target))
      : [];
  const restarts =
    preview?.ok === true ? preview.restartsTimeshift || carried.includes('mirakc_a') : true;
  const changes = preview?.ok === true ? preview.revisions.length + carried.length > 0 : true;
  // 反映が何を途切れさせるか（apply-impact.ts。サーバーのsaveRecordingSettingsと同じ判定）
  const shards = settings.timeshiftLayout === 'shards';
  const impact: ApplyImpact = {
    shards,
    restartsTimeshift: restarts,
    restartsReserve:
      preview?.ok === true
        ? preview.revisions.some((r) => r.target === 'mirakc_b') || carried.includes('mirakc_b')
        : true,
    interrupted: preview?.ok === true ? preview.interruptedTimeshift : [],
    pendingTimeshift: settings.revisions.some(
      (r) => r.status === 'pending' && r.target === 'mirakc_a',
    ),
    reserveWindows: settings.reserveWindows,
  };
  // 途切れる局がない変更は、時刻を選ばせずにすぐ反映する
  const immediate = preview?.ok === true && appliesImmediately(impact);
  const effectiveMode: ApplyMode = immediate ? 'now' : applyMode;
  // 設定を作れない理由（台数以外。予約・視聴用がない、録画先がない、など）。サーバーも同じ判定で拒む */
  const configIssues = preview?.ok === false ? preview.issues : [];
  return { preview, warnings, changes, impact, immediate, effectiveMode, configIssues, shards };
}
