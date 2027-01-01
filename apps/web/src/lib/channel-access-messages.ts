/**
 * 視聴できない有料チャンネルのマーカーと、契約の確認の文言。
 *
 * 「ECM」「free_CA_mode」「スクランブル」は画面に出さない。
 * 設定の「マシンとチューナー」のカードリーダーの欄の「視聴できる有料の局」の文言も含む。
 *
 * @see docs/design/paid-channels-remote-card.md §2.6
 * @see docs/design/ui-wording.md
 * @module
 */

/** 視聴できない局のマーカー（全角の円記号）。 */
export const UNWATCHABLE_MARK = '￥';
/** マーカーの読み上げとtitleの文。 */
export const UNWATCHABLE_LABEL = '契約していないため視聴できません';

/**
 * 局の一覧の行の説明を作る。確認した日があれば添える。
 *
 * @param checkedOn 確認した日の表示。確認していなければnull
 * @returns 説明の文
 */
export function unwatchableNote(checkedOn: string | null): string {
  return checkedOn === null ? UNWATCHABLE_LABEL : `${UNWATCHABLE_LABEL}（${checkedOn}に確認）`;
}

export const ACCESS_CHECK_BUTTON = '契約を確認する';
export const ACCESS_CHECK_RUNNING = '確認中…';
export const ACCESS_CHECK_LEAD = '有料の局が視聴できるかを、空いているチューナーで確認します。';

/**
 * 契約の確認の最後の結果の文を作る。
 *
 * @param summary 確認した局の数、視聴できなかった局の数、チューナーが空いておらず確認できなかった局の数
 * @returns 結果の文。確認する局がなければその旨の文
 */
export function accessCheckResult(summary: {
  checked: number;
  none: number;
  unavailable: number;
}): string {
  const parts: string[] = [];
  if (summary.checked > 0) {
    parts.push(
      summary.none > 0
        ? `${summary.checked}局を確認しました。視聴できない局は${summary.none}局です。`
        : `${summary.checked}局を確認しました。すべて視聴できます。`,
    );
  }
  if (summary.unavailable > 0) {
    parts.push(
      `${summary.unavailable}局は、チューナーが空いていないため確認できませんでした。次回、改めて確認します。`,
    );
  }
  return parts.length === 0 ? '確認する有料の局はありませんでした。' : parts.join('');
}

/** 初期設定の局の選択で、確認を開始できなかったときの注意。 */
export const ACCESS_CHECK_FAILED =
  '確認を開始できませんでした。しばらくしてから、もう一度お試しください。';

export const UNWATCHABLE_SETUP_NOTE =
  '「￥」の局は、契約していないため視聴できません。全録しても視聴できないため、全録する局のおすすめに含めていません。';

/* ---------- 設定「マシンとチューナー」のカードリーダーの欄の「視聴できる有料の局」 ---------- */

export const PAID_TITLE = '視聴できる有料の局';
export const PAID_LIST_TOGGLE = '局ごとの一覧を表示';
/** 有料の局の視聴の可否ごとの表示。 */
export const PAID_STATE_LABELS = {
  ok: '視聴できます',
  none: UNWATCHABLE_LABEL,
  unknown: 'まだ確認していません',
} as const;
/** 局ごとの一覧の見出し。 */
export const PAID_TABLE_HEADS = { type: '種類', name: '局', state: '視聴の可否' } as const;
export const PAID_NOT_CHECKED =
  'まだ確認していません。BS・CSの局を取り込んだあと、および毎週1回、自動で確認します。';
export const PAID_NO_CARD = 'カードが入っていないため、確認できません。';
export const PAID_NONE_FOUND = '取り込んだBS・CSの局に、有料の局はありません。';
/**
 * 「視聴できる有料の局」の要約を、状態ごとの部分に分けて作る。
 *
 * @param c 視聴できる局、視聴できない局、まだ確認していない局の数
 * @returns 状態ごとの文の断片
 */
export const paidCountParts = (c: { ok: number; none: number; unknown: number }) => ({
  ok: `視聴できる${c.ok}局・`,
  none: `視聴できない${c.none}局・`,
  unknown: `まだ確認していない${c.unknown}局`,
});
/**
 * 放送の種類ごとに、有料かどうかをまだ確認していない局があることを知らせる文を作る。
 *
 * @param type 放送の種類の表示名（BS、CSなど）
 * @param n 確認していない局の数
 * @returns 知らせの文
 */
export const paidUnreadText = (type: string, n: number): string =>
  `${type}の${n}局は、有料かどうかをまだ確認していません。`;
