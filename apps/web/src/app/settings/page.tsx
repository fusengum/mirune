/**
 * `/settings` 設定の入口。管理者だけが開ける設定の画面。
 *
 * @see docs/design/settings-rethink.md §4
 * @module
 */
import type { Metadata } from 'next';
import { SettingsOverview } from '../../components/settings/SettingsOverview';
import { SettingsShell } from '../../components/settings/SettingsShell';
import { getCurrentUser } from '../../lib/current-user';
import { getDb } from '../../lib/db';
import { OVERVIEW_PAGE_TITLE } from '../../lib/settings-overview';
import { loadSettingsOverview } from '../../lib/settings-overview-server';
import { requireSetupDone } from '../../lib/setup-state';

export const metadata: Metadata = { title: OVERVIEW_PAGE_TITLE };
export const dynamic = 'force-dynamic';

/** 設定の入口。今の設定の要約、確認が必要な項目、よく行う変更 */
export default async function SettingsIndexPage() {
  await requireSetupDone();
  const user = await getCurrentUser();
  const { overview, rows, band } = await loadSettingsOverview(getDb());
  return (
    <SettingsShell active="overview" title={OVERVIEW_PAGE_TITLE}>
      <SettingsOverview overview={overview} rows={rows} band={band} admin={user?.isAdmin ?? true} />
    </SettingsShell>
  );
}
