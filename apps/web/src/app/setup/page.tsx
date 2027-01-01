/**
 * `/setup` 初期設定ウィザードの画面。初期設定が終わるまで、ほかの画面から移してくる。
 *
 * @module
 */
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { SetupWizard } from '../../components/setup/SetupWizard';
import { getDb } from '../../lib/db';
import { readDetectedDevices } from '../../lib/detected-devices';
import { getEnv } from '../../lib/env';
import { AFTER_SETUP_PATH, loadSetupData } from '../../lib/setup';
import { SETUP_INTRO_COOKIE, shouldOfferIntro } from '../../lib/setup-intro';
import { decideSetupView, loadSetupGate } from '../../lib/setup-state';

export const metadata: Metadata = { title: '初期設定' };
export const dynamic = 'force-dynamic';

/**
 * 初期設定ウィザード。初期設定が終わるまで、ほかの画面はここへ移してくる。
 * 完了済みなら全録の状態へ
 */
export default async function SetupPage() {
  const db = getDb();
  const view = decideSetupView({ gate: await loadSetupGate(db) });
  if (view === 'redirect_settings') redirect(AFTER_SETUP_PATH);
  const env = getEnv();
  const data = await loadSetupData(
    db,
    { ring: env.MIRUNE_RING_ROOT, archive: env.MIRUNE_ARCHIVE_ROOT },
    // このマシンの上での場所（表示のみ。インストーラーが選んだディレクトリをcomposeが渡す）
    {
      ring: env.MIRUNE_RING_HOST_PATH ?? null,
      archive: env.MIRUNE_ARCHIVE_HOST_PATH ?? null,
    },
    // インストーラーが検出したチューナーとカードリーダー（最初の値と準備の確認に使う）
    readDetectedDevices(env),
  );
  // 始まりの演出（docs/design/motion.md §6）は、最初の手順を初めて開いたときのみ。最初から演出ごと描いて送る
  const intro = shouldOfferIntro({
    step: data.state.step,
    reached: data.state.reached,
    seen: (await cookies()).has(SETUP_INTRO_COOKIE),
  });
  return <SetupWizard data={data} intro={intro} />;
}
