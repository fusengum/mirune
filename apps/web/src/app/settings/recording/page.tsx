/**
 * `/settings/recording` 全録の設定。管理者だけが開ける設定の画面。
 *
 * @module
 */
import type { Metadata } from 'next';
import { RecordingSettingsForm } from '../../../components/settings/RecordingSettingsForm';
import { SettingsShell } from '../../../components/settings/SettingsShell';
import { requireSetupDone } from '../../../lib/setup-state';
import { getDb } from '../../../lib/db';
import { RECORDING_LEAD } from '../../../lib/settings-messages';
import { loadRecordingSettings } from '../../../lib/settings-recording';
import { channelAccessSummary } from '../../../lib/signals';

export const metadata: Metadata = { title: '全録の設定' };
export const dynamic = 'force-dynamic';

/** 全録の設定 */
export default async function RecordingSettingsPage() {
  await requireSetupDone();
  const [settings, accessSummary] = await Promise.all([
    loadRecordingSettings(getDb()),
    channelAccessSummary(),
  ]);
  return (
    <SettingsShell active="recording" title="全録の設定" lead={RECORDING_LEAD}>
      <RecordingSettingsForm settings={settings} accessSummary={accessSummary} />
    </SettingsShell>
  );
}
