/**
 * 設定の概要の画面（`/settings`）に要るものを、サーバーで読んで組み立てる。
 *
 * @module
 */
import { type Database, readSetting } from '@mirune/shared/db';
import { loadHomeStatus } from './home';
import { planTunersOf, tuningContextOf } from './settings-plan';
import { loadRecordingSettings } from './settings-recording';
import {
  type CurrentRow,
  type Overview,
  buildOverview,
  countFailedRevisions,
  currentSettingsRows,
} from './settings-overview';
import { type ResultBand, type SummaryChannel, buildResultBand } from './settings-summary';

/**
 * 設定の概要の画面に要るものを読む。確認が必要な項目と近道、「現在の設定」の行と容量の目盛り。
 *
 * @param db - DBの接続
 * @returns 概要、「現在の設定」の行、容量の目盛り
 */
export async function loadSettingsOverview(
  db: Database,
): Promise<{ overview: Overview; rows: CurrentRow[]; band: ResultBand }> {
  const [settings, home, webhook] = await Promise.all([
    loadRecordingSettings(db),
    loadHomeStatus(db),
    readSetting(db, 'notify.discord_webhook_url'),
  ]);
  const channels: SummaryChannel[] = settings.channels.map((c) => ({
    type: c.type,
    timeshiftEnabled: c.timeshiftEnabled,
    keepHoursMask: c.keepHoursMask,
    ringDays: c.ringDays,
    retentionDays: c.retentionDays,
    quality: c.quality,
    measuredGbPerHour: c.measuredGbPerHour,
    measuredConverted: c.measuredConverted,
  }));
  const storages = settings.storages.filter((s) => s.enabled);
  const overview = buildOverview({
    home,
    channels,
    failedRevisions: countFailedRevisions(settings.revisions),
    storages,
    notifyConfigured: webhook !== null,
    storeMode: settings.storeMode,
  });
  const plan = planTunersOf(settings);
  const rows = currentSettingsRows({
    channels,
    plan,
    reserveManaged: settings.deployment.manageMirakcB,
    storeMode: settings.storeMode,
  });
  const band = buildResultBand({
    channels,
    before: channels,
    storages: settings.storages,
    plan,
    configIssues: [],
    reflection: [],
    tuning: tuningContextOf(settings),
    storeMode: settings.storeMode,
  });
  return { overview, rows, band };
}
