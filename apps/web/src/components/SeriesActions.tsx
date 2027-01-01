/**
 * 番組のシリーズの操作（「毎回残す」・「毎回予約」・同じシリーズの番組へのリンク）。
 *
 * @see docs/design/reservation.md §4.2
 * @module
 */
import { programsHref, defaultProgramFilter } from '../lib/program-filter';
import type { ProgramSeriesCard } from '../lib/series';
import { AlwaysKeepButton } from './AlwaysKeepButton';
import { AlwaysReserveButton } from './AlwaysReserveButton';
import { LinkButton } from './LinkButton';

/** 「毎回残す」と、同じシリーズの番組を見るリンク（2本以上あるとき）。番組の詳細と再生画面で同じものを出す */
export function SeriesActions({
  programId,
  card,
  alwaysReserve = null,
}: {
  /** 開いている番組のid */
  programId: number;
  /** 番組のシリーズの情報 */
  card: ProgramSeriesCard;
  /**
   * 全録していない局のシリーズでは「毎回残す」の代わりに「毎回予約」を出す（docs/design/reservation.md §4.2）。
   * 付いている規則の番号（なければnull）。全録している局（「毎回残す」を出す）ではundefined
   */
  alwaysReserve?: { ruleId: number | null } | null;
}) {
  return (
    <>
      {alwaysReserve === null ? (
        <AlwaysKeepButton target={{ programId }} enabled={card.alwaysKeep} />
      ) : (
        <AlwaysReserveButton
          target={{ programId }}
          enabled={alwaysReserve.ruleId !== null}
          ruleId={alwaysReserve.ruleId}
        />
      )}
      {card.playableCount >= 2 ? (
        <LinkButton href={programsHref(defaultProgramFilter({ seriesId: card.seriesId }))}>
          同じシリーズの番組
        </LinkButton>
      ) : null}
    </>
  );
}
