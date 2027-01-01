/**
 * `/settings/processing` 処理の状況の画面。放送が終わったあとの処理（変換、CMスキップ、DR（放送画質）の保存）の進み具合。誰でも見られる。
 *
 * @see docs/design/settings.md §12
 * @module
 */
import type { Metadata } from 'next';
import { ProcessingStatusView } from '../../../components/settings/ProcessingStatusView';
import { SettingsShell } from '../../../components/settings/SettingsShell';
import { getCurrentUser } from '../../../lib/current-user';
import { getDb } from '../../../lib/db';
import {
  PROCESSING_STATUS_LEAD,
  PROCESSING_STATUS_TITLE,
} from '../../../lib/processing-status-messages';
import { loadProcessingStatus } from '../../../lib/processing-status';
import { requireSetupDone } from '../../../lib/setup-state';
import { loadViewers } from '../../../lib/viewers';

export const metadata: Metadata = { title: PROCESSING_STATUS_TITLE };
export const dynamic = 'force-dynamic';

/**
 * 処理の状況。放送が終わったあとの裏側の処理を区画ごとに並べる：
 * 変換、CMスキップ、残した番組のDR（放送画質）、録画のバックアップ。全録の状態と同じく誰でも見られる
 * （録画のバックアップの失敗の再実行は管理者のみ）。
 * 最初の表示はここで読んだ状況で描き、そのあとはProcessingStatusViewが数秒おきにAPIから取り直して差し替える
 * （画面は読み直さない）。/settings/convertingはnext.config.tsでここへ転送する。
 */
export default async function ProcessingPage() {
  await requireSetupDone();
  const [initial, user, viewers] = await Promise.all([
    loadProcessingStatus(getDb()),
    getCurrentUser(),
    loadViewers(),
  ]);
  // ユーザーが0人（初期設定の直後）は管理者として扱う（SettingsShellと同じ）
  const isAdmin = viewers.length === 0 || user?.isAdmin === true;

  return (
    <SettingsShell
      active="processing"
      title={PROCESSING_STATUS_TITLE}
      lead={PROCESSING_STATUS_LEAD}
    >
      <ProcessingStatusView initial={initial} isAdmin={isAdmin} />
    </SettingsShell>
  );
}
