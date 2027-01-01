/**
 * 「処理の状況」の1つの区画の枠。見出しを選択すると開け閉めできる。閉じている間も中身は残す
 * （再実行の結果の表示などの状態を失わないため、`hidden`で隠す）。
 *
 * @see docs/design/settings.md §12.5
 * @module
 */
import type { ReactNode } from 'react';
import {
  type ProcessingOverviewItem,
  isProblemState,
  sectionAnchor,
} from '../../lib/processing-overview';
import { SECTION_COLLAPSE_LABEL, SECTION_EXPAND_LABEL } from '../../lib/processing-status-messages';
import { StateBadge } from './ProcessingOverview';
import local from './ProcessingStatus.module.css';

/** 区画の枠を表示する（{@link ProcessingStatusView}の中で使う） */
export function ProcessingSectionFrame({
  item,
  open,
  onToggle,
  children,
}: {
  /** 区画の要約（見出しと状態） */
  item: ProcessingOverviewItem;
  /** 開いているか */
  open: boolean;
  /** 見出しを選択したときに呼ぶ */
  onToggle: () => void;
  /** 区画の中身 */
  children: ReactNode;
}) {
  const anchor = sectionAnchor(item.key);
  const bodyId = `${anchor}-body`;
  return (
    <section
      id={anchor}
      className={local.section}
      data-problem={isProblemState(item.state) ? '' : undefined}
      aria-labelledby={`${anchor}-heading`}
    >
      <h2 id={`${anchor}-heading`} className={local.sectionHead}>
        <button
          type="button"
          className={local.sectionToggle}
          aria-expanded={open}
          aria-controls={bodyId}
          title={open ? SECTION_COLLAPSE_LABEL : SECTION_EXPAND_LABEL}
          onClick={onToggle}
        >
          <span className={local.sectionTitle}>{item.title}</span>
          <StateBadge state={item.state} text={item.stateText} />
          <span className={local.chevron} aria-hidden="true" data-open={open ? '' : undefined} />
        </button>
      </h2>
      <div id={bodyId} className={local.sectionBody} hidden={!open}>
        {children}
      </div>
    </section>
  );
}
