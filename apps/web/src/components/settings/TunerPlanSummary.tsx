/**
 * 「マシンとチューナー」の、チューナーの用途の要約。
 *
 * @module
 */

import type { ReactNode } from 'react';
import type { TunerPlan } from '@mirune/shared/domain';
import {
  MIN_RESERVE_NOTE,
  MIN_RESERVE_SUMMARY,
  MIN_RESERVE_TITLE,
  planReserveLines,
  planSpareText,
  planTimeshiftLines,
  planUnusedText,
} from '../../lib/settings-messages';
import styles from './Settings.module.css';

/**
 * チューナーの用途の要約を表示する（見出しは名詞にする）。
 * 余りは橙。全録できているか、足りない構成の赤い案内は、この設定の結果のバー（ResultBanner）に出す（同じ文を重ねない）。
 * 用途ごとの台数や「必要N台」は並べず、利用者が知りたい「全録できているか」「予約録画と視聴が同時に何番組までできるか」を
 * 文で出す（文はsettings-messages.ts）。
 * 予約・視聴用に最低限残す台数は、説明つきの「詳しい設定」の中に置く。
 */
export function TunerPlanSummary({
  plan,
  epgTexts = [],
  auto = false,
  minReserve,
  onMinReserveChange,
  disabled = false,
  children,
}: {
  /** チューナーの用途の割り当て */
  plan: TunerPlan;
  /** 全録していない局の番組表が更新されない構成への警告 */
  epgTexts?: readonly string[];
  /** 用途をMiruneが自動で決めている（余りは結果のバーで案内するので、ここでは言わない） */
  auto?: boolean;
  /** 予約・視聴用に最低限残す台数（地デジ`gr`、BS・CS`bsCs`） */
  minReserve: { gr: number; bsCs: number };
  /** 台数を変えたときに、変更後の値を渡して呼ぶ。未指定なら変更の欄を出さない */
  onMinReserveChange?: (next: { gr: number; bsCs: number }) => void;
  /** trueなら操作できない。既定はfalse */
  disabled?: boolean;
  /** 「詳しい設定」の中に添える項目（割り当て直しなど） */
  children?: ReactNode;
}) {
  const spare = auto ? null : planSpareText(plan.timeshiftSpare);
  const unused = planUnusedText(plan.unused);
  return (
    <section className={styles.card} aria-labelledby="tuner-plan-heading">
      <h2 id="tuner-plan-heading" className={styles.cardTitle}>
        チューナー
      </h2>
      {spare === null ? null : (
        <p className={styles.notice} data-tone="warn">
          {spare}
        </p>
      )}
      {epgTexts.map((text) => (
        <p key={text} className={styles.notice} data-tone="warn">
          {text}
        </p>
      ))}
      <div className={styles.divider} />
      <dl className={styles.facts}>
        <div className={styles.fact}>
          <dt>全録</dt>
          <dd>
            {planTimeshiftLines(plan).map((line) => (
              <span key={line} className={styles.factLine}>
                {line}
              </span>
            ))}
          </dd>
        </div>
        <div className={styles.fact}>
          <dt>予約録画と視聴</dt>
          <dd>
            {planReserveLines(plan).map((line) => (
              <span key={line} className={styles.factLine}>
                {line}
              </span>
            ))}
          </dd>
        </div>
      </dl>
      {unused === null ? null : <p className={styles.cardNote}>{unused}</p>}
      {onMinReserveChange === undefined ? null : (
        <>
          <div className={styles.divider} />
          <details className={styles.details}>
            <summary className={styles.summary}>{MIN_RESERVE_SUMMARY}</summary>
            <div className={styles.detailsBody}>
              <h3 className={styles.fieldLabel}>{MIN_RESERVE_TITLE}</h3>
              <p className={styles.cardNote}>{MIN_RESERVE_NOTE}</p>
              <div className={styles.fieldRow}>
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>地デジ</span>
                  <select
                    className={styles.select}
                    value={minReserve.gr}
                    disabled={disabled}
                    onChange={(event) => {
                      onMinReserveChange({ ...minReserve, gr: Number(event.target.value) });
                    }}
                  >
                    {[0, 1, 2, 3, 4].map((n) => (
                      <option key={n} value={n}>
                        {n}台
                      </option>
                    ))}
                  </select>
                </label>
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>BS・CS</span>
                  <select
                    className={styles.select}
                    value={minReserve.bsCs}
                    disabled={disabled}
                    onChange={(event) => {
                      onMinReserveChange({ ...minReserve, bsCs: Number(event.target.value) });
                    }}
                  >
                    {[0, 1, 2, 3].map((n) => (
                      <option key={n} value={n}>
                        {n}台
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {children}
            </div>
          </details>
        </>
      )}
    </section>
  );
}
