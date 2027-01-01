/**
 * `/settings/transcripts` 音声の文字起こし。管理者だけが開ける設定の画面。
 *
 * @see docs/design/transcript-search.md §7.12
 * @module
 */
import type { Metadata } from 'next';
import { SettingsShell } from '../../../components/settings/SettingsShell';
import { TranscriptView } from '../../../components/settings/transcripts/TranscriptView';
import { getDb } from '../../../lib/db';
import { cmGenreChoices } from '../../../lib/settings-cm-genres';
import { requireSetupDone } from '../../../lib/setup-state';
import { webRedis } from '../../../lib/signals';
import { TRANSCRIPT_LEAD, TRANSCRIPT_TITLE } from '../../../lib/transcript-messages';
import { loadTranscriptStatus } from '../../../lib/transcript-status';

export const metadata: Metadata = { title: TRANSCRIPT_TITLE };
export const dynamic = 'force-dynamic';

/**
 * 音声の文字起こしの設定と状態。取得の進み、動いているか、止まっている理由、
 * 失敗した番組と、オン・オフ、文字起こしするジャンル。最初の表示はここで読んだ状況で描き、そのあとはTranscriptViewが
 * 数秒おきにAPIから取り直す
 */
export default async function TranscriptSettingsPage() {
  await requireSetupDone();
  const initial = await loadTranscriptStatus(getDb(), webRedis());
  return (
    <SettingsShell active="transcripts" title={TRANSCRIPT_TITLE} lead={TRANSCRIPT_LEAD}>
      <TranscriptView initial={initial} choices={cmGenreChoices()} />
    </SettingsShell>
  );
}
