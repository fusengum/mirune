/**
 * 初期設定ウィザード（`/setup`）の部品。
 *
 * 選択カード、「おすすめ」のバッジ、チェックの一覧、「決まったこと」のバナー、要約の一覧。
 * どれも押せる要素は<button>か<input>で、テレビモードでは十字キーのフォーカスの単位になる
 * （選択カードは1枚、チェックの一覧は1行が単位。docs/design/tv-mode.md §2.2のグループをdata-tv-groupで付ける）。
 *
 * @see docs/design/setup-wizard.md §2.1
 * @module
 */
'use client';

import type { ReactNode } from 'react';
import { CHANGE_LABEL, DECIDED_LABEL, RECOMMEND_LABEL } from '../../lib/setup-messages';
import styles from './Setup.module.css';

/** 「おすすめ」のバッジ（選択カードの題の横）。文字は変えられる（「見つかりました」など） */
export function RecommendBadge({
  children = RECOMMEND_LABEL,
}: {
  /** バッジの文字（既定は「おすすめ」） */
  children?: ReactNode;
}) {
  return <span className={styles.rec}>{children}</span>;
}

/** 選択カードの1つの選択肢 */
export interface ChoiceOption<T extends string> {
  /** 選んだときにonChangeへ渡す値 */
  value: T;
  /** カードの題 */
  title: string;
  /** カードの説明 */
  text: string;
  /** 題の横のバッジ（「おすすめ」など）。なければ出さない */
  badge?: string;
  /** 説明の下の補足（「必要な容量 約10.0 TB」など）。なければ出さない */
  note?: string;
}

/**
 * 選択カード。2〜3個の選択肢から1つを選ぶ（ラジオボタンの代わり）。1枚がフォーカスの単位で、
 * EnterかSpace（テレビのリモコンは決定）で選ぶ。左右・上下はフォーカスの移動のみで、選択は変えない
 */
export function ChoiceCards<T extends string>({
  label,
  value,
  options,
  disabled = false,
  onChange,
}: {
  /** グループの名前（読み上げ用） */
  label: string;
  /** 選んでいる値。まだ選んでいなければnull（どのカードも選択していない状態） */
  value: T | null;
  /** 選択肢（2〜3個） */
  options: readonly ChoiceOption<T>[];
  /** 全部を選べなくする */
  disabled?: boolean;
  /** 選んだときに呼ぶ */
  onChange: (value: T) => void;
}) {
  return (
    <div className={styles.choices} role="radiogroup" aria-label={label} data-tv-group="choices">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          className={styles.choice}
          disabled={disabled}
          onClick={() => {
            onChange(option.value);
          }}
        >
          <span className={styles.choiceTitle}>
            {option.title}
            {option.badge === undefined ? null : <RecommendBadge>{option.badge}</RecommendBadge>}
          </span>
          <span className={styles.choiceText}>{option.text}</span>
          {option.note === undefined ? null : (
            <span className={styles.choiceNote}>{option.note}</span>
          )}
        </button>
      ))}
    </div>
  );
}

/** 「決まったこと」のバナー。手順の終わりに、この手順で決まったことを1文で出す */
export function Decided({
  children,
}: {
  /** 決まったことの文 */
  children: ReactNode;
}) {
  return (
    <p className={styles.decided}>
      <span className={styles.decidedLabel}>{DECIDED_LABEL}</span>
      <span>{children}</span>
    </p>
  );
}

/** チェックの行の状態。ok：確認済み、ng：確認が必要、wait：準備中、none：マークなし */
export type CheckState = 'ok' | 'ng' | 'wait' | 'none';

/** 状態ごとのマークと読み上げ名 */
const CHECK_MARKS: Record<Exclude<CheckState, 'none'>, { mark: string; label: string }> = {
  ok: { mark: '✓', label: '確認済み' },
  ng: { mark: '!', label: '確認が必要' },
  wait: { mark: '…', label: '準備中' },
};

/** チェックの一覧（準備の確認、検出の結果、進み具合、失敗したときの確認項目） */
export function CheckList({
  children,
  label,
}: {
  /** チェックの行 */
  children: ReactNode;
  /** 一覧の読み上げ名（`aria-label`） */
  label?: string;
}) {
  return (
    <ul className={styles.list} {...(label === undefined ? {} : { 'aria-label': label })}>
      {children}
    </ul>
  );
}

/** チェックの一覧の1行。左にマーク、中に題（と補足）、右に値か操作 */
export function CheckRow({
  state = 'none',
  title,
  sub,
  right,
  action,
}: {
  /** 左のマークの状態（省けばマークなし） */
  state?: CheckState;
  /** 行の題 */
  title: ReactNode;
  /** 題の下の補足 */
  sub?: ReactNode;
  /** 右に出す値 */
  right?: ReactNode;
  /** 右端の操作（リンクの形のボタンなど） */
  action?: ReactNode;
}) {
  return (
    <li className={`${styles.listRow} ${styles.listRowStack}`} data-check={state !== 'none'}>
      {state === 'none' ? null : (
        <span className={styles.check} data-state={state}>
          <span aria-hidden="true">{CHECK_MARKS[state].mark}</span>
          <span className="visually-hidden">{CHECK_MARKS[state].label}</span>
        </span>
      )}
      <span className={styles.listMain}>
        {title}
        {sub === undefined ? null : <span className={styles.listSub}>{sub}</span>}
      </span>
      {right === undefined ? null : <span className={styles.listRight}>{right}</span>}
      {action}
    </li>
  );
}

/** チェックの一覧の、選べる行（全録する局）。行全体がラベルで、チェックボックスがフォーカスの単位 */
export function CheckOption({
  checked,
  number,
  title,
  right,
  onChange,
}: {
  /** 選んでいるか */
  checked: boolean;
  /** リモコンの番号（なければ空ける） */
  number: string;
  /** 局の名前 */
  title: string;
  /** 右に出す値 */
  right?: ReactNode;
  /** 選びなおしたときに呼ぶ */
  onChange: (checked: boolean) => void;
}) {
  return (
    <li className={styles.listRow}>
      <label className={styles.listLabel}>
        <input
          type="checkbox"
          checked={checked}
          onChange={(event) => {
            onChange(event.target.checked);
          }}
        />
        <span className={styles.chno}>{number}</span>
        <span className={styles.listMain}>{title}</span>
      </label>
      {right === undefined ? null : <span className={styles.listRight}>{right}</span>}
    </li>
  );
}

/** 局の番号つきの行（選べない。受信できた局） */
export function ChannelRow({
  number,
  title,
  right,
}: {
  /** リモコンの番号 */
  number: string;
  /** 局の名前 */
  title: string;
  /** 右に出す値 */
  right?: ReactNode;
}) {
  return (
    <li className={`${styles.listRow} ${styles.listRowEnter}`}>
      <span className={styles.chno}>{number}</span>
      <span className={styles.listMain}>{title}</span>
      {right === undefined ? null : <span className={styles.listRight}>{right}</span>}
    </li>
  );
}

/** リンクの形のボタン（「変更」「チューナーに戻る」） */
export function LinkButton({
  children,
  onClick,
}: {
  /** ボタンの文字 */
  children: ReactNode;
  /** 押したときに呼ぶ */
  onClick: () => void;
}) {
  return (
    <button type="button" className={styles.link} onClick={onClick}>
      {children}
    </button>
  );
}

/** 要約の一覧の1行 */
export interface SummaryRow {
  /** 項目の名前 */
  label: string;
  /** 項目の値 */
  value: ReactNode;
  /** 「変更」で開く手順。なければ出さない */
  onChange?: () => void;
}

/** 要約の一覧（項目、値、「変更」）。スマホでは項目を値の上に置く */
export function SummaryList({
  rows,
}: {
  /** 表示する行 */
  rows: readonly SummaryRow[];
}) {
  return (
    <dl className={styles.kv}>
      {rows.map((row) => (
        <div key={row.label} className={styles.kvRow}>
          <dt>{row.label}</dt>
          <dd>{row.value}</dd>
          <dd className={styles.kvAction}>
            {row.onChange === undefined ? null : (
              <button
                type="button"
                className={styles.link}
                aria-label={`${row.label}を${CHANGE_LABEL}`}
                onClick={row.onChange}
              >
                {CHANGE_LABEL}
              </button>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** たたんだ領域（「細かく設定する」）。見出しがフォーカスの単位 */
export function Details({
  summary,
  children,
}: {
  /** 見出し（開閉の操作を受ける） */
  summary: string;
  /** 開いたときに表示する中身 */
  children: ReactNode;
}) {
  return (
    <details className={styles.details}>
      <summary className={styles.detailsSummary}>{summary}</summary>
      <div className={styles.detailsInner}>{children}</div>
    </details>
  );
}
