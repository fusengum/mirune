/**
 * `/status` 全録の状態の画面。誰でも見られる。
 *
 * @module
 */
import type { Metadata } from 'next';
import { SettingsShell } from '../../components/settings/SettingsShell';
import { listConvertFailures } from '../../lib/convert-failures';
import { getDb } from '../../lib/db';
import { STATUS_TITLE } from '../../lib/settings-messages';
import { requireViewer } from '../../lib/current-user';
import { requireSetupDone } from '../../lib/setup-state';
import { loadRecordingStatus } from '../../lib/status';
import { StatusBody } from './StatusBody';

export const metadata: Metadata = { title: STATUS_TITLE };
export const dynamic = 'force-dynamic';

/** 全録の状態。中身は`StatusBody`（見せ方の決まりはそちらと`lib/status-view.ts`） */
export default async function StatusPage({
  searchParams,
}: {
  /** URLのクエリ。`type`は表示する放送の種類 */
  searchParams: Promise<{ type?: string | string[] }>;
}) {
  await requireSetupDone();
  await requireViewer('/status');
  const query = await searchParams;
  const db = getDb();
  const [status, failures] = await Promise.all([loadRecordingStatus(db), listConvertFailures(db)]);
  return (
    <SettingsShell
      active="status"
      title={STATUS_TITLE}
      lead="局ごとの録画の状態です。設定を変更するには「全録の設定」または「残す時間帯」を開いてください。"
    >
      <StatusBody status={status} failures={failures} typeParam={query.type} />
    </SettingsShell>
  );
}
