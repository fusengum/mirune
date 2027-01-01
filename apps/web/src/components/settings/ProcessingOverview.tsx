/**
 * 「処理の状況」の上の要約。処理ごとに、状態のラベル、処理中の番組と進み具合、件数（待ち・失敗など）を小さなタイルで横に並べる。
 * タイルを選択すると、その処理の区画を開いて、そこへ移動する。
 *
 * @see docs/design/settings.md §12.5
 * @module
 */
import { etaText } from '../../lib/convert-status-messages';
import type {
  OverviewNow,
  ProcessingOverviewItem,
  ProcessingSectionKey,
  ProcessingSectionState,
} from '../../lib/processing-overview';
import { sectionAnchor } from '../../lib/processing-overview';
import { OVERVIEW_LABEL, overviewProgressLabel } from '../../lib/processing-status-messages';
import local from './ProcessingStatus.module.css';

/** アイコン（回る輪、Zz）だけで伝わる状態。文字は読み上げとヒントにのみ残す */
const ICON_ONLY_STATES: ReadonlySet<ProcessingSectionState> = new Set(['busy', 'idle']);

/** 状態のラベルを表示する（タイルと区画の見出しで使う） */
export function StateBadge({
  state,
  text,
}: {
  /** 区画の状態 */
  state: ProcessingSectionState;
  /** 状態の名前（処理中など） */
  text: string;
}) {
  if (!ICON_ONLY_STATES.has(state)) {
    return (
      <span className={local.badge} data-state={state}>
        {text}
      </span>
    );
  }
  return (
    <span className={local.badge} data-state={state} title={text}>
      <span className="visually-hidden">{text}</span>
    </span>
  );
}

/** 処理中の1本（番組名、分かれば進捗バーと%・残り時間、ほかの数）を表示する */
function TileNow({ now }: { /** 処理中の1本 */ now: OverviewNow }) {
  const percent = now.percent === null ? null : Math.floor(now.percent);
  const eta = etaText(now.etaSec);
  return (
    <span className={local.tileNow}>
      <span className={local.tileNowName} title={now.name}>
        {now.name}
      </span>
      {percent === null ? null : (
        <span
          className={local.track}
          role="progressbar"
          aria-label={overviewProgressLabel(now.name)}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <span className={`${local.fill} ${local.tileNowFill}`} style={{ width: `${percent}%` }} />
        </span>
      )}
      {percent === null && now.othersText === null ? null : (
        <span className={local.tileNowMeta}>
          <span className={local.tileNowStat}>
            {percent === null ? null : <span className={local.tileNowPct}>{percent}%</span>}
            {eta === null ? null : <span>{eta}</span>}
          </span>
          {now.othersText === null ? null : <span>{now.othersText}</span>}
        </span>
      )}
    </span>
  );
}

/** 上の要約を表示する（{@link ProcessingStatusView}の中で使う） */
export function ProcessingOverview({
  items,
  onSelect,
}: {
  /** 処理ごとの要約（並べる順） */
  items: readonly ProcessingOverviewItem[];
  /** タイルを選択したときに呼ぶ（その区画を開く） */
  onSelect: (key: ProcessingSectionKey) => void;
}) {
  return (
    <nav aria-label={OVERVIEW_LABEL}>
      <ul className={local.overview}>
        {items.map((entry) => (
          <li key={entry.key}>
            <a
              href={`#${sectionAnchor(entry.key)}`}
              className={local.tile}
              data-state={entry.state}
              onClick={() => {
                onSelect(entry.key);
              }}
            >
              <span className={local.tileHead}>
                <span className={local.tileTitle}>{entry.title}</span>
                <StateBadge state={entry.state} text={entry.stateText} />
              </span>
              {entry.now === null ? null : <TileNow now={entry.now} />}
              {entry.counts.length === 0 ? null : (
                <span className={local.tileCounts}>
                  {entry.counts.map((c) => (
                    <span key={c.label} className={local.tileCount}>
                      <span className={local.tileCountLabel}>{c.label}</span>
                      <span className={local.tileCountValue} data-tone={c.tone ?? undefined}>
                        {c.text}
                      </span>
                    </span>
                  ))}
                </span>
              )}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
