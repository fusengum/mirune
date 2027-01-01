/**
 * 番組のシリーズと「毎回残す」の状態の表示。番組の詳細と再生画面のカードで使用する。
 *
 * @module
 */
import type { ProgramSeriesCard } from '../lib/series';
import { alwaysKeepStateNote } from '../lib/series-messages';

/**
 * 番組のシリーズと、判定の根拠、「毎回残す」の状態を1〜2行で。番組の詳細と再生画面のカードで同じものを出す。
 * 置く場所に合わせた大きさは呼び出し側のclassNameで決める。
 */
export function SeriesNote({
  card,
  className,
}: {
  /** 番組のシリーズの情報 */
  card: ProgramSeriesCard;
  /** 文の要素に付けるclass */
  className?: string | undefined;
}) {
  const detail = [card.slotText, card.basisText].filter((part) => part !== null && part !== '');
  return (
    <>
      <p className={className}>
        シリーズ：{card.name}
        {detail.length === 0 ? '' : `（${detail.join('、')}）`}
      </p>
      {card.alwaysKeep ? (
        <p className={className} role="status">
          {alwaysKeepStateNote(card.name)}
        </p>
      ) : null}
    </>
  );
}
