/**
 * `/settings/machines` マシンとチューナー。管理者だけが開ける設定の画面。
 *
 * @see docs/design/settings-rethink.md §11.4
 * @module
 */
import type { Metadata } from 'next';
import { SettingsShell } from '../../../components/settings/SettingsShell';
import { CardReaderCard } from '../../../components/settings/CardReaderCard';
import { HostsEditor } from '../../../components/settings/HostsEditor';
import { MachineVersionsCard } from '../../../components/settings/MachineVersionsCard';
import { APP_VERSION } from '../../../lib/app-version';
import { loadWorkerVersions } from '../../../lib/worker-versions';
import { loadLastCardReaderCheck } from '../../../lib/setup';
import { requireSetupDone } from '../../../lib/setup-state';
import { getDb } from '../../../lib/db';
import { MACHINES_LEAD } from '../../../lib/machines-messages';
import { loadRecordingSettings } from '../../../lib/settings-recording';
import { decodedElsewhere } from '../../../lib/setup-plan';
import { paidChannelsView } from '../../../lib/paid-channels';
import { channelAccessSummary } from '../../../lib/signals';

const TITLE = 'マシンとチューナー';

export const metadata: Metadata = { title: TITLE };
export const dynamic = 'force-dynamic';

/**
 * マシンとチューナー。チューナーのあるマシンごとに、状態とチューナーの用途、
 * ネットワーク越しのマシンの項目を表示し、用途などの変更は画面の下部のバーでまとめて保存する。
 * マシンの追加・名前の変更・チューナーの検出と登録・削除と、カードリーダーの確認もここで行う。
 * Miruneを動かしているマシンのバージョンも表示する。
 */
export default async function MachinesPage() {
  await requireSetupDone();
  const settings = await loadRecordingSettings(getDb());
  return (
    <SettingsShell active="machines" title={TITLE} lead={MACHINES_LEAD}>
      <HostsEditor settings={settings} />
      <CardReaderCard
        initialTask={await loadLastCardReaderCheck(getDb())}
        paid={paidChannelsView(settings.channels)}
        accessSummary={await channelAccessSummary()}
        decodedElsewhere={decodedElsewhere(settings)}
      />
      <MachineVersionsCard
        workers={await loadWorkerVersions(getDb())}
        serverVersion={APP_VERSION}
      />
    </SettingsShell>
  );
}
