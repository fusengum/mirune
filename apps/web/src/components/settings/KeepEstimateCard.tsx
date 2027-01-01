/**
 * 設定の見積もりのカード。
 *
 * 1日に残す時間と、DR（放送画質）・残す番組の容量を表示する（変換して残すときは変換済み、DR（放送画質）のまま
 * 残すときは保存先にコピーしたDR）。「全録の設定」と
 * 「残す時間帯」の画面で使う。
 *
 * @module
 */

import type { CapacityEstimate, StoreMode } from '@mirune/shared/domain';
import { approxBytes } from '../../lib/format';
import { KEEP_HOURS_NOTE } from '../../lib/settings-messages';
import styles from './Settings.module.css';

/** この設定の見積もりを表示する。1日に残す時間、DR（放送画質）と残す番組の容量 */
export function KeepEstimateCard({
  estimate,
  summary,
  note,
  storeMode = 'convert',
}: {
  /** 見積もりの値 */
  estimate: CapacityEstimate;
  /** この設定の結果の文（「全録の設定」の結果のバーと同じ文。resultSentence）。未指定なら出さない */
  summary?: string;
  /** 何日分で計算したか（「DR（放送画質）は局ごとの期間、変換済みは局ごとの保持期間で計算」など）。未指定なら既定の文 */
  note?: string;
  /** 番組の残し方。省けば変換して残す */
  storeMode?: StoreMode;
}) {
  const dr = storeMode === 'dr';
  return (
    <section className={styles.card} aria-label="この設定の見積もり">
      {summary === undefined ? null : (
        <>
          <p className={styles.strong}>{summary}</p>
          <div className={styles.divider} />
        </>
      )}
      <div className={styles.fieldLabel}>{dr ? '1日に残す時間' : '1日に変換して残す時間'}</div>
      <div>
        <span className={styles.bigValue}>{estimate.keepHoursPerDay}</span>
        <span className={styles.bigUnit}>時間分</span>
        <span className={styles.muted}>（全録{estimate.channels}局）</span>
      </div>
      <div className={styles.divider} />
      <dl style={{ margin: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div className={styles.kv}>
          <dt>DR（放送画質）に必要な容量（時間帯に関係なく一定）</dt>
          <dd>{approxBytes(estimate.ringBytes)}</dd>
        </div>
        <div className={styles.kv}>
          <dt>
            {dr
              ? '残す番組が保持期間分たまったときの容量'
              : '変換済みの番組が保持期間分たまったときの容量'}
          </dt>
          <dd>{approxBytes(estimate.convertedBytes)}</dd>
        </div>
      </dl>
      <p className={styles.cardNote}>
        {KEEP_HOURS_NOTE}
        {note ??
          (dr
            ? 'DR（放送画質）は局ごとの視聴できる日数、残す番組は局ごとの番組の保持期間で計算しています。1時間あたりの容量は、局ごとの実測があればその値、なければ目安（地デジは約7.5 GB/時、BSは約8.5 GB/時）です。'
            : 'DR（放送画質）は局ごとの視聴できる日数、変換済みは局ごとの画質と変換済みの保持期間で計算しています。変換済みの1時間あたりの容量は、実際に変換した番組があればその平均、なければ実測から決定した目安（標準 約2.6 GB/時）です。')}
      </p>
    </section>
  );
}
