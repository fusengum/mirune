/**
 * `/settings/keep-hours` 残す時間帯。管理者だけが開ける設定の画面。
 *
 * @module
 */
import type { Metadata } from 'next';
import { KeepHoursForm } from '../../../components/settings/KeepHoursForm';
import { SettingsShell } from '../../../components/settings/SettingsShell';
import { requireSetupDone } from '../../../lib/setup-state';
import { getDb } from '../../../lib/db';
import { KEEP_HOURS_LEAD } from '../../../lib/settings-messages';
import { loadRecordingSettings } from '../../../lib/settings-recording';

export const metadata: Metadata = { title: '残す時間帯' };
export const dynamic = 'force-dynamic';

/** 残す時間帯 */
export default async function KeepHoursPage() {
  await requireSetupDone();
  const settings = await loadRecordingSettings(getDb());
  return (
    <SettingsShell active="keep-hours" title="残す時間帯" lead={KEEP_HOURS_LEAD} leadHowItWorks>
      <KeepHoursForm channels={settings.channels} storeMode={settings.storeMode} />
    </SettingsShell>
  );
}
