/**
 * 「保存先と自動削除」の欄「録画のバックアップ」。バックアップ先ごとの状態と本数の要約と、設定のページへのリンク。
 *
 * @see docs/design/export.md §8.1
 * @module
 */
import Link from 'next/link';
import {
  EXPORT_NONE_TEXT,
  EXPORT_PAGE_PATH,
  EXPORT_SETUP_LINK,
  EXPORT_TITLE,
  STATE_SHORT,
  countsText,
  missedText,
  stateKey,
} from '../../../lib/export-messages';
import type { ExportTargetView } from '../../../lib/export-settings';
import shared from '../Settings.module.css';
import local from './Export.module.css';

/** 欄の説明（ページの冒頭の説明を短くしたもの） */
const NOTE =
  '録画を、NASなどのバックアップ先へ自動でコピーします。コピーしたファイルは、Miruneで自動削除されても残ります。';

/** 「録画のバックアップ」の欄を表示する */
export function ExportSummaryCard({
  targets,
}: {
  /** バックアップ先 */
  targets: readonly ExportTargetView[];
}) {
  return (
    <section className={shared.card} aria-labelledby="export-summary-heading">
      <h2 id="export-summary-heading" className={shared.cardTitle}>
        {EXPORT_TITLE}
      </h2>
      <p className={shared.cardNote}>{NOTE}</p>
      {targets.length === 0 ? (
        <p className={shared.muted}>{EXPORT_NONE_TEXT}</p>
      ) : (
        <ul className={shared.list}>
          {targets.map((target) => {
            const key = stateKey(target);
            return (
              <li key={target.id} className={shared.listItem}>
                <div className={shared.listBody}>
                  <span className={local.summaryLine}>
                    <span className={shared.strong}>{target.name}</span>
                    <span className={local.state} data-state={key}>
                      {STATE_SHORT[key]}
                    </span>
                  </span>
                  <span className={shared.muted}>
                    {countsText({
                      done: target.done,
                      waiting: target.waiting,
                      failed: target.failed,
                    })}
                  </span>
                  {target.missedRecent > 0 ? (
                    <span className={shared.danger}>{missedText(target.missedRecent)}</span>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <div className={shared.actions}>
        <Link href={EXPORT_PAGE_PATH} className={shared.button}>
          {EXPORT_SETUP_LINK}
        </Link>
      </div>
    </section>
  );
}
