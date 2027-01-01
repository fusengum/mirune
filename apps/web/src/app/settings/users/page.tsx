/**
 * `/settings/users` ユーザーの管理の画面。管理者だけが操作できる（管理者でないユーザーには表示のみの案内）。
 *
 * @see docs/design/users.md §20
 * @module
 */
import type { Metadata } from 'next';
import { countViewerRecords } from '@mirune/shared/db';
import { SettingsShell } from '../../../components/settings/SettingsShell';
import { ViewersSettings } from '../../../components/settings/ViewersSettings';
import { getCurrentUser } from '../../../lib/current-user';
import { getDb } from '../../../lib/db';
import { requireSetupDone } from '../../../lib/setup-state';
import {
  VIEWERS_ADMIN_ONLY_TEXT,
  VIEWERS_SETTINGS_LEAD,
  VIEWERS_SETTINGS_TITLE,
} from '../../../lib/viewer-messages';
import { loadViewers, toViewerInfo } from '../../../lib/viewers';

export const metadata: Metadata = { title: VIEWERS_SETTINGS_TITLE };
export const dynamic = 'force-dynamic';

/**
 * 設定「ユーザーの管理」（管理者のみ）。ユーザーの追加・削除、管理者の指定、PINの解除。
 * 管理者でないユーザーには、表示のみの案内を出す（サーバーのAPIも管理者以外を断る）
 */
export default async function UsersSettingsPage({
  searchParams,
}: {
  /** URLのクエリ。`add=1`でユーザーの追加の欄を開いた状態にする */
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireSetupDone();
  const [rows, current, query] = await Promise.all([loadViewers(), getCurrentUser(), searchParams]);
  if (current !== null && !current.isAdmin) {
    return (
      <SettingsShell active="users" title={VIEWERS_SETTINGS_TITLE}>
        <p>{VIEWERS_ADMIN_ONLY_TEXT}</p>
      </SettingsShell>
    );
  }
  const db = getDb();
  const now = new Date();
  // 行の補足と削除の確認に出す数（人ごと。8人まで）
  const counts = new Map(
    await Promise.all(
      rows.map(async (row) => [row.id, await countViewerRecords(db, row.id, now)] as const),
    ),
  );
  return (
    <SettingsShell active="users" title={VIEWERS_SETTINGS_TITLE} lead={VIEWERS_SETTINGS_LEAD}>
      <ViewersSettings
        viewers={rows.map((row) => ({
          ...toViewerInfo(row),
          keptCount: counts.get(row.id)?.kept ?? 0,
          keptExpired: counts.get(row.id)?.keptExpired ?? 0,
          captureCount: counts.get(row.id)?.captures ?? 0,
        }))}
        currentId={current?.id ?? null}
        openAdd={query.add === '1'}
      />
    </SettingsShell>
  );
}
