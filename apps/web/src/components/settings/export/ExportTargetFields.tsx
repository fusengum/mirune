/**
 * バックアップ先の設定の欄（名前、対象、中身、ある方で代えるか、フォルダーの形）。追加の枠と、カードの「設定を変更」で使う。
 *
 * @see docs/design/export.md §8.1
 * @module
 */
'use client';

import { useId } from 'react';
import {
  type ExportContent,
  type ExportLayout,
  type ExportScope,
  EXPORT_TARGET_NAME_MAX,
  exportContents,
  exportLayouts,
  exportScopes,
} from '@mirune/shared/domain';
import {
  ALL_SCOPE_DR_NOTE,
  ALL_SCOPE_NOTICE,
  CONTENT_LABELS,
  FALLBACK_LABEL,
  FIELD_LABELS,
  LAYOUT_EXAMPLES,
  LAYOUT_LABELS,
  NAME_HINT,
  NAME_REQUIRED_TEXT,
  SCOPE_LABELS,
} from '../../../lib/export-messages';
import { ChoiceChips } from '../ChoiceChips';
import shared from '../Settings.module.css';

/** 欄の値 */
export interface ExportTargetFieldValues {
  name: string;
  scope: ExportScope;
  content: ExportContent;
  fallback: boolean;
  layout: ExportLayout;
}

/**
 * 名前の入力に問題があれば、その文
 *
 * @param name 入力した名前
 * @returns 問題の文。なければnull
 */
export const nameProblem = (name: string): string | null =>
  name.trim() === '' ? NAME_REQUIRED_TEXT : null;

/** バックアップ先の設定の欄を表示する */
export function ExportTargetFields({
  values,
  storeMode,
  disabled = false,
  onChange,
}: {
  /** 欄の値 */
  values: ExportTargetFieldValues;
  /** 番組の残し方（変換して残す方式で「すべての録画」とDRを選択したときの注意に使う） */
  storeMode: 'convert' | 'dr';
  /** 入力を止める */
  disabled?: boolean;
  /** 値が変わったときに呼ぶ */
  onChange: (next: ExportTargetFieldValues) => void;
}) {
  const nameId = useId();
  const nameHintId = useId();
  const problem = nameProblem(values.name);
  const set = <K extends keyof ExportTargetFieldValues>(
    key: K,
    value: ExportTargetFieldValues[K],
  ) => {
    onChange({ ...values, [key]: value });
  };
  const drLimited =
    storeMode === 'convert' && values.scope === 'all' && values.content !== 'converted';
  return (
    <>
      <div className={shared.field}>
        <label htmlFor={nameId} className={shared.fieldLabel}>
          {FIELD_LABELS.name}
        </label>
        <input
          id={nameId}
          className={shared.input}
          value={values.name}
          maxLength={EXPORT_TARGET_NAME_MAX}
          disabled={disabled}
          aria-describedby={nameHintId}
          aria-invalid={problem !== null}
          onChange={(event) => {
            set('name', event.target.value);
          }}
        />
        <span id={nameHintId} className={shared.switchNote}>
          {problem ?? NAME_HINT}
        </span>
      </div>

      <div className={shared.field}>
        <span className={shared.fieldLabel}>{FIELD_LABELS.scope}</span>
        <ChoiceChips
          label={FIELD_LABELS.scope}
          options={exportScopes.map((value) => ({ value, label: SCOPE_LABELS[value] }))}
          value={values.scope}
          disabled={disabled}
          onChange={(value) => {
            set('scope', value);
          }}
        />
      </div>
      {values.scope === 'all' ? (
        <p className={shared.notice} data-tone="warn">
          {ALL_SCOPE_NOTICE}
        </p>
      ) : null}

      <div className={shared.field}>
        <span className={shared.fieldLabel}>{FIELD_LABELS.content}</span>
        <ChoiceChips
          label={FIELD_LABELS.content}
          options={exportContents.map((value) => ({ value, label: CONTENT_LABELS[value] }))}
          value={values.content}
          disabled={disabled}
          onChange={(value) => {
            set('content', value);
          }}
        />
      </div>
      {drLimited ? <p className={shared.cardNote}>{ALL_SCOPE_DR_NOTE}</p> : null}
      {values.content === 'both' ? null : (
        // 文が長いので、折り返せるチェックの形にする（.checkは折り返さない）
        <label className={shared.optionCheck}>
          <input
            type="checkbox"
            checked={values.fallback}
            disabled={disabled}
            onChange={(event) => {
              set('fallback', event.target.checked);
            }}
          />
          <span>{FALLBACK_LABEL}</span>
        </label>
      )}

      <div className={shared.field}>
        <span className={shared.fieldLabel}>{FIELD_LABELS.layout}</span>
        <ChoiceChips
          label={FIELD_LABELS.layout}
          options={exportLayouts.map((value) => ({ value, label: LAYOUT_LABELS[value] }))}
          value={values.layout}
          disabled={disabled}
          onChange={(value) => {
            set('layout', value);
          }}
        />
        <span className={shared.switchNote}>{LAYOUT_EXAMPLES[values.layout]}</span>
      </div>
    </>
  );
}
