/**
 * `/settings/cm-skip/{channelId}` 局のCMスキップ。管理者だけが開ける設定の画面。
 *
 * @see docs/design/cm-detection.md §4.15
 * @module
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { CmSkipChannelPanel } from '../../../../components/settings/cm-skip/CmSkipChannelPanel';
import styles from '../../../../components/settings/cm-skip/CmSkip.module.css';
import { SettingsShell } from '../../../../components/settings/SettingsShell';
import shared from '../../../../components/settings/Settings.module.css';
import {
  currentJobKind,
  getLogo,
  listCmSkipChannels,
  listLogoRecordings,
  toLogoJobView,
} from '../../../../lib/cm-skip';
import {
  BACK_TO_LIST_LABEL,
  CM_SKIP_TITLE,
  NOT_FOUND_TEXT,
  channelTitle,
} from '../../../../lib/cm-skip-messages';
import { getDb } from '../../../../lib/db';
import { requireSetupDone } from '../../../../lib/setup-state';
import { cmLogoProgress } from '../../../../lib/signals';

export const metadata: Metadata = { title: CM_SKIP_TITLE };
export const dynamic = 'force-dynamic';

const parseId = (raw: string | string[] | undefined): number | null =>
  typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? Number(raw) : null;

/**
 * 局のCMスキップ：使用中のロゴ、前のロゴ、ロゴを作る手順。
 * ?logo=<id> で作っているロゴ（失敗したものを含む）や前のロゴを開き、?new=1 で手順1から始める
 */
export default async function CmSkipChannelPage({
  params,
  searchParams,
}: {
  /** ルートの`[channelId]`（局のID） */
  params: Promise<{ channelId: string }>;
  /** URLのクエリ。`logo`は開くロゴのID、`new`は手順1から始めるか */
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireSetupDone();
  const db = getDb();
  const channelId = parseId((await params).channelId);
  const query = await searchParams;
  const channel =
    channelId === null
      ? undefined
      : (await listCmSkipChannels(db)).find((c) => c.channelId === channelId);
  const back = (
    <Link href="/settings/cm-skip" className={styles.backLink}>
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M15 18l-6-6 6-6" />
      </svg>
      {BACK_TO_LIST_LABEL}
    </Link>
  );
  // スマホの上部のバーも、設定ではなくCMスキップの一覧へ戻す（本文の戻るリンクはPCのみ）
  const backBand = { href: '/settings/cm-skip', label: CM_SKIP_TITLE };
  if (channel === undefined) {
    return (
      <SettingsShell active="cm-skip" title={CM_SKIP_TITLE} back={backBand}>
        {back}
        <p className={shared.notice}>{NOT_FOUND_TEXT}</p>
      </SettingsShell>
    );
  }

  const targetId = parseId(query.logo) ?? channel.working?.id ?? channel.ready?.id ?? null;
  const fetched = targetId === null ? null : await getLogo(db, targetId);
  const logo = fetched?.channelId === channel.channelId ? fetched : null;
  const kind = logo === null ? null : currentJobKind(logo.status);
  const job = await toLogoJobView(
    db,
    logo === null || kind === null
      ? null
      : await cmLogoProgress(logo.id, kind, logo.attempt).catch(() => null),
  );
  const activeLogo = channel.active === null ? null : await getLogo(db, channel.active.id);
  const recordings = await listLogoRecordings(db, channel.channelId, new Date());

  return (
    <SettingsShell
      active="cm-skip"
      title={channelTitle(channel.name)}
      path={`/settings/cm-skip/${String(channel.channelId)}`}
      back={backBand}
    >
      {back}
      <CmSkipChannelPanel
        channel={channel}
        activeLogo={activeLogo}
        initialLogo={logo}
        initialJob={job}
        recordings={recordings}
        startNew={query.new === '1'}
      />
    </SettingsShell>
  );
}
