/**
 * 番組のジャンル（ARIBの大分類）のチェックボックスの並び。CM解析するジャンルと、字幕を取り出すジャンルの設定で共通に使用する。
 *
 * @module
 */
import { CM_GENRE_CHOICES } from '@mirune/shared/domain';
import type { CmGenreChoice } from '../../lib/settings-cm-genres';
import styles from './GenreChecklist.module.css';
import shared from './Settings.module.css';

/**
 * 番組のジャンル（ARIBの大分類）のチェックボックスの並び。
 * 選べない大分類（予備・拡張）は並べない。広い画面は複数列、スマホは1列（幅に合わせて折り返す）。
 */
export function GenreChecklist({
  choices,
  selected,
  disabled,
  labelledBy,
  lockedLv1 = [],
  lockedBadge = '',
  onToggle,
}: {
  /** 並べる大分類 */
  choices: readonly CmGenreChoice[];
  /** 選択している大分類の番号 */
  selected: readonly number[];
  /** 操作を止める */
  disabled: boolean;
  /** 見出しのid（fieldsetの名前になる） */
  labelledBy: string;
  /** 選べない大分類。行は残し、灰色にしてラベル（`lockedBadge`）を添える（テロップの読み取りのニュース・報道） */
  lockedLv1?: readonly number[];
  /** 選べない大分類に添えるラベル */
  lockedBadge?: string;
  /** チェックを切り替えたときに呼ぶ */
  onToggle: (lv1: number, on: boolean) => void;
}) {
  const selectable = CM_GENRE_CHOICES as readonly number[];
  return (
    <fieldset className={styles.genreSet} disabled={disabled} aria-labelledby={labelledBy}>
      <div className={styles.genreGrid}>
        {choices
          .filter((choice) => selectable.includes(choice.lv1))
          .map((choice) => {
            const locked = lockedLv1.includes(choice.lv1);
            return (
              <label
                key={choice.lv1}
                className={locked ? `${shared.check} ${styles.locked}` : shared.check}
              >
                <input
                  type="checkbox"
                  checked={!locked && selected.includes(choice.lv1)}
                  disabled={locked}
                  onChange={(event) => {
                    onToggle(choice.lv1, event.target.checked);
                  }}
                />
                {choice.name}
                {locked ? <span className={styles.lockedBadge}>{lockedBadge}</span> : null}
              </label>
            );
          })}
      </div>
    </fieldset>
  );
}
