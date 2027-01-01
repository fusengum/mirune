/**
 * 残した番組のバッジ「削除対象外」「共通」と、ほかの人が残している案内。
 *
 * @see docs/design/users.md §6
 * @module
 */

import { KEPT_BADGE, KEPT_BADGE_SHORT } from '../lib/keep-messages';
import { KEPT_COMMON_BADGE, KEPT_COMMON_TITLE, keptOthersText } from '../lib/keep-ownership';
import { Badge } from './Badge';
import { PopIn } from './PopIn';

/**
 * 残した番組のバッジ。自分が残していれば「削除対象外」、共通で残しただけなら「共通」。
 * `short`は番組表の狭いセルで、「削除対象外」を「残」の1字に縮める（読み上げには全文を渡す。「共通」は短いのでそのまま）
 */
export function KeptBadge({
  mine,
  common,
  short = false,
  className,
}: {
  /** 自分が残している */
  mine: boolean;
  /** 共通で残している */
  common: boolean;
  /** 「削除対象外」を1字に縮める */
  short?: boolean;
  /** バッジに足すクラス名 */
  className?: string | undefined;
}) {
  // 「残す」を押した直後に現れたときだけ弾む（PopIn）
  if (mine) {
    return (
      <PopIn>
        <Badge tone="keep" className={className}>
          {short ? (
            <>
              <span aria-hidden="true" title={KEPT_BADGE}>
                {KEPT_BADGE_SHORT}
              </span>
              <span className="visually-hidden">{KEPT_BADGE}</span>
            </>
          ) : (
            KEPT_BADGE
          )}
        </Badge>
      </PopIn>
    );
  }
  if (!common) return null;
  return (
    <PopIn>
      <Badge tone="keep" className={className}>
        <span aria-hidden="true" title={KEPT_COMMON_TITLE}>
          {KEPT_COMMON_BADGE}
        </span>
        <span className="visually-hidden">{KEPT_COMMON_TITLE}</span>
      </Badge>
    </PopIn>
  );
}

/** ほかの人が残している番組の一行（自動削除されない理由）。いなければ何も出さない */
export function KeptOthersNote({
  names,
  className,
}: {
  /** 残している人の表示名 */
  names: readonly string[];
  /** 置く場所に合わせた配置の調整 */
  className?: string | undefined;
}) {
  const text = keptOthersText(names);
  return text === null ? null : <p className={className}>{text}</p>;
}
