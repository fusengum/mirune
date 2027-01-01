/**
 * `/settings/update` Miruneの更新。管理者だけが開ける設定の画面。
 *
 * @see docs/design/release-update.md §3.4・§7.6
 * @module
 */
import type { Metadata } from 'next';
import { SettingsShell } from '../../../components/settings/SettingsShell';
import { UpdatePanel } from '../../../components/settings/UpdatePanel';
import { getDb } from '../../../lib/db';
import { loadInstalledNotes } from '../../../lib/installed-notes';
import { UPDATE_LEAD, UPDATE_TITLE } from '../../../lib/release-messages';
import { loadReleaseStatus } from '../../../lib/release-status';
import { requireSetupDone } from '../../../lib/setup-state';
import { baseVersion } from '../../../lib/update-plan';
import { loadUpdateState } from '../../../lib/update-requests';
import { windowsHostNeedsUpdate } from '../../../lib/windows-host';

export const metadata: Metadata = { title: UPDATE_TITLE };
export const dynamic = 'force-dynamic';

/** 使用しているMiruneのバージョンとその変更の内容、新しいバージョンの確認、画面からの更新と復元 */
export default async function UpdatePage() {
  await requireSetupDone();
  const db = getDb();
  const [status, update] = await Promise.all([loadReleaseStatus(db), loadUpdateState(db)]);
  const installedNotes = await loadInstalledNotes(baseVersion(status.currentVersion));
  return (
    <SettingsShell active="update" title={UPDATE_TITLE} lead={UPDATE_LEAD}>
      <UpdatePanel
        status={status}
        update={update}
        installedNotes={installedNotes}
        windowsUpdate={await windowsHostNeedsUpdate()}
      />
    </SettingsShell>
  );
}
