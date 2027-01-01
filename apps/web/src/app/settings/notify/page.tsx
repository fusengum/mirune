/**
 * `/settings/notify` 通知。管理者だけが開ける設定の画面。
 *
 * @module
 */
import type { Metadata } from 'next';
import { NotifyForm } from '../../../components/settings/NotifyForm';
import { SettingsShell } from '../../../components/settings/SettingsShell';
import { requireSetupDone } from '../../../lib/setup-state';
import { getDb } from '../../../lib/db';
import { loadNotifySettings } from '../../../lib/settings-notify';

export const metadata: Metadata = { title: '通知' };
export const dynamic = 'force-dynamic';

/** 通知（DiscordのWebhookとテスト通知）。値は表示しない */
export default async function NotifyPage() {
  await requireSetupDone();
  const settings = await loadNotifySettings(getDb());
  return (
    <SettingsShell active="notify" title="通知">
      <NotifyForm settings={settings} />
    </SettingsShell>
  );
}
