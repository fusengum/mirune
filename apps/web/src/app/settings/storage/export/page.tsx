/**
 * `/settings/storage/export` 録画のバックアップ。管理者だけが開ける設定の画面（「保存先と自動削除」の下のページ）。
 *
 * 録画をNASなどのバックアップ先へ自動でコピーする設定。バックアップ先の追加の枠（フォルダーの選択と確認、名前、
 * 対象、中身、フォルダーの形、すでにある番組）と、バックアップ先ごとのカードが大きいため、「保存先と自動削除」には
 * 要約と「設定する」のみを置き、このページに分ける。
 *
 * @see docs/design/export.md §8.1
 * @module
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { ExportSettingsPanel } from '../../../../components/settings/export/ExportSettingsPanel';
import local from '../../../../components/settings/export/Export.module.css';
import { SettingsShell } from '../../../../components/settings/SettingsShell';
import { getDb } from '../../../../lib/db';
import { getEnv } from '../../../../lib/env';
import { EXPORT_BACK_LABEL, EXPORT_LEAD, EXPORT_TITLE } from '../../../../lib/export-messages';
import { loadExportSettings } from '../../../../lib/export-settings';
import { requireSetupDone } from '../../../../lib/setup-state';

export const metadata: Metadata = { title: EXPORT_TITLE };
export const dynamic = 'force-dynamic';

/** 録画のバックアップ。バックアップ先のカードと追加の枠 */
export default async function ExportSettingsPage() {
  await requireSetupDone();
  const settings = await loadExportSettings(getDb(), new Date());
  return (
    <SettingsShell
      active="storage"
      title={EXPORT_TITLE}
      lead={EXPORT_LEAD}
      back={{ href: '/settings/storage', label: EXPORT_BACK_LABEL }}
    >
      <Link href="/settings/storage" className={local.backLink}>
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
        {EXPORT_BACK_LABEL}
      </Link>
      <ExportSettingsPanel
        settings={settings}
        rootPath={getEnv().MIRUNE_EXPORT_HOST_PATH ?? null}
      />
    </SettingsShell>
  );
}
