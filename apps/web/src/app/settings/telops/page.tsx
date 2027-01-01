/**
 * `/settings/telops` テロップの読み取り。管理者だけが開ける設定の画面。
 *
 * @see docs/design/transcript-search.md §8.6
 * @module
 */
import type { Metadata } from 'next';
import { SettingsShell } from '../../../components/settings/SettingsShell';
import { TelopView } from '../../../components/settings/telops/TelopView';
import { getDb } from '../../../lib/db';
import { cmGenreChoices } from '../../../lib/settings-cm-genres';
import { requireSetupDone } from '../../../lib/setup-state';
import { webRedis } from '../../../lib/signals';
import { TELOP_LEAD, TELOP_TITLE } from '../../../lib/telop-messages';
import { loadTelopStatus } from '../../../lib/telop-status';

export const metadata: Metadata = { title: TELOP_TITLE };
export const dynamic = 'force-dynamic';

/**
 * テロップの読み取りの設定と状態。動いているか、止まっている理由、
 * 失敗した番組と、オン・オフ、読み取るジャンル。最初の表示はここで読んだ状況で描き、そのあとはTelopViewが
 * 数秒おきにAPIから取り直す
 */
export default async function TelopSettingsPage() {
  await requireSetupDone();
  const initial = await loadTelopStatus(getDb(), webRedis());
  return (
    <SettingsShell active="telops" title={TELOP_TITLE} lead={TELOP_LEAD}>
      <TelopView initial={initial} choices={cmGenreChoices()} />
    </SettingsShell>
  );
}
