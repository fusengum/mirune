/**
 * ホームの知らせ（新しいバージョン、終わった更新か復元の結果。管理者のみ）。異常の赤い1行とは別の扱いで、中立の色と
 * `role="status"`で表示する。更新か復元の失敗のみ、赤の地と`role="alert"`にする。
 *
 * @see docs/design/release-update.md §5.4・§7.6
 * @module
 */
import Link from 'next/link';
import type { HomeNotice as Notice } from '../lib/home-messages';
import { noticeDismissAria } from '../lib/release-messages';
import { riseStyle } from '../lib/rise';
import { DismissAlertButton } from './DismissAlertButton';

/** 知らせの1行。リンクと「確認しました」を置く */
export function HomeNotice({
  notice,
}: {
  /** 表示する知らせ */
  notice: Notice;
}) {
  const danger = notice.tone === 'danger';
  return (
    <div
      role={danger ? 'alert' : 'status'}
      className={`rise flex flex-wrap items-center gap-x-4 gap-y-2 rounded-control px-4 py-3 text-small ${
        danger ? 'bg-danger-bg text-danger' : 'border border-border-soft bg-surface text-text'
      }`}
      style={riseStyle(0)}
    >
      <span className="min-w-0 flex-1 basis-60 font-bold">{notice.text}</span>
      <Link
        href={notice.href}
        className={`flex-none font-bold underline ${danger ? 'text-danger' : 'text-link'}`}
      >
        {notice.linkLabel}
      </Link>
      <DismissAlertButton keys={[notice.key]} ariaLabel={noticeDismissAria(notice.key)} />
    </div>
  );
}
