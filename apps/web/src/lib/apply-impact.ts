/**
 * 設定の保存で、反映が何を途切れさせるかの判定。
 *
 * ブラウザ（保存の前の見積もり）とサーバー（保存）が同じ判定を使う。副作用のない関数。
 * チューナーごとの全録（`mirakc.timeshift_layout = shards`）では、反映で途切れるのは中身が変わったチューナーの局だけ。
 * 途切れる局がなく、予約・視聴の設定も変わらない変更は、反映の時刻を選ばせずにすぐ反映する。
 * 1つのmirakcで全録している環境（single）では、全局が途切れる。
 *
 * @see docs/design/timeshift-hot-change.md
 * @module
 */
import type { ReserveWindow } from '@mirune/shared/domain';

/** 設定の保存で反映が何を途切れさせるか */
export interface ApplyImpact {
  /** 全録がチューナーごとの形か */
  shards: boolean;
  /** 全録（mirakc A）の設定が変わる */
  restartsTimeshift: boolean;
  /** 予約・視聴（mirakc B）の設定が変わる（Bが起動し直し、予約録画が途切れる） */
  restartsReserve: boolean;
  /** チューナーごとの全録で、反映すると全録が途切れる局の名前（全録から外す局は含まない） */
  interrupted: readonly string[];
  /**
   * 全録の反映待ちのリビジョンがある。今の保存はそのリビジョンの変更も含めて置き換えるので、途切れる局はその分も増えうる。
   * すぐ反映には回さない
   */
  pendingTimeshift: boolean;
  /**
   * Bで録るMiruneの予約の時間。予約・視聴の設定が変わるとき、確認の文に重なる予約の時刻を出す（reserve-overlap.ts）。
   * 渡さなければ重なりは見ない
   */
  reserveWindows?: readonly ReserveWindow[];
}

/**
 * 反映の時刻を選ばせずに、すぐ反映する変更か判定する
 *
 * @param impact 反映が何を途切れさせるか
 * @returns すぐ反映してよければtrue
 */
export function appliesImmediately(impact: ApplyImpact): boolean {
  return (
    impact.shards &&
    impact.restartsTimeshift &&
    !impact.restartsReserve &&
    !impact.pendingTimeshift &&
    impact.interrupted.length === 0
  );
}
