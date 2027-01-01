/**
 * 設定「マシンとチューナー」のカードリーダーの欄の「見られる有料の局」をまとめる。
 *
 * 「￥」と同じ確認の結果（channels.paid・access）を使う。録画サーバーのカードで解けた局（card）と、機器の側で
 * 解けて届いた局（ok）は見分けられないので、どちらも「見られる」にする（予約・視聴の受信から確かめた局は、
 * カードで解けても ok になるため）。
 *
 * @see docs/design/paid-channels-remote-card.md §2.7
 * @module
 */

/** 有料の局の状態。見られる（ok）、契約がなく見られない（none）、まだ分からない（unknown） */
export type PaidState = 'ok' | 'none' | 'unknown';
/** 有料の局がある放送の種類 */
export type PaidType = 'BS' | 'CS';

/** 一覧の1行（有料の局1つ） */
export interface PaidChannelRow {
  /** 局の番号（channels.id） */
  id: number;
  type: PaidType;
  /** 画面に出す局の名前 */
  name: string;
  state: PaidState;
}

/** カードリーダーの欄に出す、有料の局のまとめ */
export interface PaidChannelsView {
  /** BS・CSの局を取り込んでいるか（なければ枠を出さない） */
  hasBsCs: boolean;
  /** 種類ごと・状態ごとの有料の局の数 */
  counts: Record<PaidType, Record<PaidState, number>>;
  /** 有料かどうかを読めていない局の数（種類ごと） */
  unread: Record<PaidType, number>;
  /** 有料の局の一覧（入力の順） */
  rows: PaidChannelRow[];
}

/** 集計に使う、局の項目 */
interface ChannelLike {
  id: number;
  /** 放送の種類。BS・CS以外（地上波など）は数えない */
  type: string;
  name: string;
  /** 有料の局か。null・undefinedは、まだ読めていない */
  paid?: boolean | null;
  /** 見られるかの確認の結果（ok・cardは見られる、noneは契約なし）。null・undefinedは未確認 */
  access?: 'ok' | 'card' | 'none' | null;
}

/**
 * 状態ごとの数を0にそろえた集計の枠を作る
 *
 * @returns 全状態が0の集計
 */
const zero = (): Record<PaidState, number> => ({ ok: 0, none: 0, unknown: 0 });

/**
 * 局の一覧から、BS・CSの有料の局のまとめを作る
 *
 * @param channels 局の一覧
 * @returns 数と一覧のまとめ。有料かどうかを読めていない局は、一覧に入れず`unread`に数える
 */
export function paidChannelsView(channels: readonly ChannelLike[]): PaidChannelsView {
  const view: PaidChannelsView = {
    hasBsCs: false,
    counts: { BS: zero(), CS: zero() },
    unread: { BS: 0, CS: 0 },
    rows: [],
  };
  for (const c of channels) {
    if (c.type !== 'BS' && c.type !== 'CS') continue;
    view.hasBsCs = true;
    if (c.paid === null || c.paid === undefined) {
      view.unread[c.type] += 1;
      continue;
    }
    if (!c.paid) continue;
    const state: PaidState =
      c.access === 'ok' || c.access === 'card' ? 'ok' : c.access === 'none' ? 'none' : 'unknown';
    view.counts[c.type][state] += 1;
    view.rows.push({ id: c.id, type: c.type, name: c.name, state });
  }
  return view;
}
