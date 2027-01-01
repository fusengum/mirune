/**
 * `/settings/access` アクセス。管理者だけが開ける設定の画面。
 *
 * @see docs/design/tuner-command.md
 * @module
 */
import type { Metadata } from 'next';
import { CustomCommandCard } from '../../../components/settings/CustomCommandCard';
import { SettingsShell } from '../../../components/settings/SettingsShell';
import { ACCESS_LEAD, ACCESS_TITLE } from '../../../lib/access-messages';
import { loadCustomCommandPolicy } from '../../../lib/custom-command';
import { getDb } from '../../../lib/db';
import { requireSetupDone } from '../../../lib/setup-state';

export const metadata: Metadata = { title: ACCESS_TITLE };
export const dynamic = 'force-dynamic';

/** アクセス：受信コマンドの手入力 */
export default async function AccessPage() {
  await requireSetupDone();
  const policy = await loadCustomCommandPolicy(getDb());
  return (
    <SettingsShell active="access" title={ACCESS_TITLE} lead={ACCESS_LEAD}>
      <CustomCommandCard allowed={policy.allowed} />
    </SettingsShell>
  );
}
