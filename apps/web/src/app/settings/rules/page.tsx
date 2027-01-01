/**
 * `/settings/rules` 番組ごとのルール。管理者だけが開ける設定の画面。
 *
 * @module
 */
import type { Metadata } from 'next';
import { QualityRulesForm } from '../../../components/settings/QualityRulesForm';
import { SettingsShell } from '../../../components/settings/SettingsShell';
import { getDb } from '../../../lib/db';
import { RULES_LEAD, RULES_TITLE } from '../../../lib/rules-messages';
import { loadRulesSettings } from '../../../lib/settings-rules';
import { requireSetupDone } from '../../../lib/setup-state';
import { loadStoreMode } from '../../../lib/store-mode';

export const metadata: Metadata = { title: RULES_TITLE };
export const dynamic = 'force-dynamic';

/** 番組ごとのルール。ふだんは使わない設定なので、ルールが0件のときは一言と追加のボタンのみ */
export default async function RulesPage() {
  await requireSetupDone();
  const [settings, storeMode] = await Promise.all([
    loadRulesSettings(getDb()),
    loadStoreMode(getDb()),
  ]);
  return (
    <SettingsShell active="rules" title={RULES_TITLE} lead={RULES_LEAD}>
      <QualityRulesForm initial={settings} storeMode={storeMode} />
    </SettingsShell>
  );
}
