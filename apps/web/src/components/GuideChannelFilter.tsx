/**
 * 番組表の絞り込みの切り替え（局の範囲と、局の列の幅）。
 *
 * `PUT /api/me/guide-view`で、ユーザーごとに選択を保存する。
 *
 * @see docs/design/guide.md §10.4
 * @module
 */

'use client';

import { useRouter } from 'next/navigation';
import { useTransition } from 'react';
import {
  GUIDE_SCOPE_LABEL,
  GUIDE_WIDTH_LABEL,
  type GuideScope,
  type GuideWidth,
  guideScopeLabels,
  guideWidthLabels,
} from '../lib/guide-scope';
import { GlideBackground } from './Glide';
import styles from './GuideChannelFilter.module.css';

function putGuideView(body: { scope?: GuideScope; width?: GuideWidth }): Promise<Response> {
  return fetch('/api/me/guide-view', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** 2つの値の切り替え。選んだほうをユーザーごとに保存し、画面のデータを読み直す */
function Toggle<T extends string>({
  label,
  glide,
  value,
  labels,
  save,
}: {
  /** グループのaria-label */
  label: string;
  /** 選んでいるほうの背景が滑るときの名前（画面に同時に1つ） */
  glide: string;
  /** いま選んでいる値 */
  value: T;
  /** 値ごとのボタンの文言 */
  labels: Record<T, string>;
  /** 保存する（失敗したら例外か偽を返す） */
  save: (next: T) => Promise<Response>;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <div className={styles.group} role="group" aria-label={label} aria-busy={pending}>
      {(Object.keys(labels) as T[]).map((option) => (
        <button
          key={option}
          type="button"
          className={styles.button}
          aria-pressed={option === value}
          onClick={() => {
            if (option === value) return;
            startTransition(async () => {
              const saved = await save(option).catch(() => null);
              if (saved?.ok === true) router.refresh();
            });
          }}
        >
          {option === value ? <GlideBackground name={glide} /> : null}
          {labels[option]}
        </button>
      ))}
    </div>
  );
}

/** 表に出す局の切り替え（全録の局だけ／登録されている全部の局） */
export function GuideChannelFilter({
  scope,
}: {
  /** いま選んでいる局の範囲 */
  scope: GuideScope;
}) {
  return (
    <Toggle
      label={GUIDE_SCOPE_LABEL}
      glide="guide-scope-glide"
      value={scope}
      labels={guideScopeLabels}
      save={(scope) => putGuideView({ scope })}
    />
  );
}

/** 局の列の幅の切り替え（標準／狭く） */
export function GuideWidthFilter({
  width,
}: {
  /** いま選んでいる局の列の幅 */
  width: GuideWidth;
}) {
  return (
    <Toggle
      label={GUIDE_WIDTH_LABEL}
      glide="guide-width-glide"
      value={width}
      labels={guideWidthLabels}
      save={(width) => putGuideView({ width })}
    />
  );
}
