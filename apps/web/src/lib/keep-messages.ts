/**
 * 「残す」「残すのをやめる」の失敗の文言と、残した番組のDR（放送画質）の案内。
 *
 * APIの`error`のコードと画面の文言の対応はここ1か所に置く。
 * 残した番組は、変換済みの番組に加えて、DR（放送画質）も上書きされる前に残す。
 * 画面では「コピー」と言わず「残す」と言い、放送のまま残した映像は、文中では「DR（放送画質）」、バッジのように短く出すところでは「DR」と呼ぶ（レコーダーのDRモードと同じ）。
 * 状態ごとの案内は、残すボタンのあと・番組の詳細・再生画面のカードで同じ文を使用する。
 *
 * @see docs/design/users.md §6
 * @see docs/design/ui-wording.md
 * @module
 */

import type { KeepCopyState } from '@mirune/shared/domain';

/** APIの`error`のコードごとの、「残す」の失敗の文。 */
export const keepMessages = {
  not_found: 'この番組が見つかりませんでした。ページを再読み込みしてください。',
  gone: 'この番組はすでに削除されたため、残すことができませんでした。',
  failed: '操作を完了できませんでした。しばらくしてから、もう一度お試しください。',
} as const;

/**
 * APIのコードを、「残す」の失敗の文にする。
 *
 * @param code APIの`error`のコード。知らないコードは失敗の文にする
 * @returns 失敗の文
 */
export const keepMessageFor = (code: unknown): string =>
  typeof code === 'string' && code in keepMessages
    ? keepMessages[code as keyof typeof keepMessages]
    : keepMessages.failed;

/*
 * 残した番組のDR（放送画質）。残した番組は、変換済みの番組に加えて、DR（放送画質）も上書きされる前に残す。
 * 画面では「コピー」と言わず「残す」と言い、放送のまま残した映像は、文中では「DR（放送画質）」、バッジのように短く出す
 * ところでは「DR」と呼ぶ（レコーダーのDRモードと同じ）。状態ごとの案内は、残すボタンのあと・
 * 番組の詳細・再生画面のカードで同じ文を使う。
 */

/**
 * DR（放送画質）を残している途中の案内。進み具合が分からなければ（まだ届かない）数字を出さない。
 *
 * @param percent 進み具合（0〜100）。分からなければnullかundefined
 * @returns 案内の文
 */
const copyingNote = (percent: number | null | undefined): string =>
  typeof percent === 'number'
    ? `DR（放送画質）を残す処理中です（${Math.round(percent)} %）。`
    : 'DR（放送画質）を残す処理中です。';

/** 残した番組のDR（放送画質）の状態ごとの案内（進行中の`copying`を除く）。 */
export const broadcastCopyNotes: Record<Exclude<KeepCopyState, 'copying'>, string> = {
  pending: 'DR（放送画質）を残す準備中です。',
  copied: 'DR（放送画質）も残しました。',
  missed: 'DR（放送画質）はすでに上書きされていたため、変換済みの番組のみを残しました。',
  failed: 'DR（放送画質）を残すことができませんでした。変換済みの番組は残っています。',
};

/**
 * 変換済みのない番組（DR（放送画質）のまま残した番組など）の、DRの状態ごとの案内。DRそのものが番組なので、
 * 残し終えたとき（copied）は案内を出さず、変換済みには触れない（docs/design/dr-store.md §3の「残す」）。
 */
export const drOnlyCopyNotes: Record<Exclude<KeepCopyState, 'copying'>, string | null> = {
  pending: 'DR（放送画質）を残す準備中です。',
  copied: null,
  missed: 'DR（放送画質）は上書きされたため、残すことができませんでした。',
  failed: 'DR（放送画質）を残すことができませんでした。',
};

/**
 * 残した番組のDR（放送画質）の案内を作る。
 *
 * @param state DR（放送画質）を残す状態。知らない値はnull扱いにする
 * @param percent 進み具合（%）。`copying`のときのみ使用する
 * @param drOnly 変換済みのない番組か（DRのまま残した番組など。{@link drOnlyCopyNotes}の文にする）
 * @returns 案内の文。放送画質を残さない番組（null）や、知らない値はnull
 */
export function broadcastCopyNote(
  state: unknown,
  percent?: number | null,
  drOnly = false,
): string | null {
  if (state === 'copying') return copyingNote(percent);
  const notes = drOnly ? drOnlyCopyNotes : broadcastCopyNotes;
  return typeof state === 'string' && state in notes ? notes[state as keyof typeof notes] : null;
}

/**
 * 案内に注意を促す色（警告）を付けるか判定する。残せなかった・失敗したときに付ける。
 *
 * @param state DR（放送画質）を残す状態
 * @returns 警告にするときtrue
 */
export const isBroadcastCopyProblem = (state: unknown): boolean =>
  state === 'missed' || state === 'failed';

/*
 * 残している番組のバッジ。ボタン「残す」「残すのをやめる」（動作）と同じ語にしない
 * （バッジが押せるように見えないようにする）。「残しています」は残す処理の途中とも読めるため、効き目を言う
 * 名詞の形の「削除対象外」にした（状態のバッジは名詞の形。docs/design/ui-wording.md §1）。番組表の狭いセルでは「残」の1字に縮め、
 * 読み上げと`title`に「削除対象外」を付ける。
 */
export const KEPT_BADGE = '削除対象外';

/** 共通の残した番組（誰でもやめられる。docs/design/users.md §6） */
export const COMMON_UNKEEP_LABEL = '共通で残すのをやめる';
export const KEPT_BADGE_SHORT = '残';

/** 「削除対象外」のバッジの隣に出す短いバッジ（「DRも」）。DRを残している（進行中を含む）ときのみ */
export const BROADCAST_COPY_BADGE = 'DRも';
/**
 * 「削除対象外」のバッジの隣に出す短いバッジ（「DRも」）を決める。DRを残している（進行中を含む）ときのみ出す。
 * 変換済みのない番組（DRのまま残した番組など）は、DRそのものが番組なので出さない。
 *
 * @param state DR（放送画質）を残す状態
 * @param drOnly 変換済みのない番組か
 * @returns バッジの文字列。出さないときはnull
 */
export const broadcastCopyBadge = (state: unknown, drOnly = false): string | null =>
  !drOnly && (state === 'copying' || state === 'copied') ? BROADCAST_COPY_BADGE : null;

/**
 * 録画一覧の行で「残す」のボタンの下に出す、残している状態の短い文を作る（バッジ「削除対象外」「DRも」の代わり）。
 * 自分も共通でも残していなければnull。DR（放送画質）を残す途中や残せなかったときはそれを優先する。
 * 残し終えたとき（copied）は、サムネイルのバッジ「DR」で分かるので、持ち主の文だけにする。
 *
 * @param o 自分が残している（`mine`）、共通で残している（`common`）、DR（放送画質）を残す状態（`copy`）、シリーズを毎回残している（`alwaysKeep`）
 * @returns 文と、警告にするか（`problem`）。表示するものがなければnull
 */
export function keptRowStatus(o: {
  mine: boolean;
  common: boolean;
  copy: unknown;
  /** 番組のシリーズを毎回残している */
  alwaysKeep: boolean;
  /** 変換済みのない番組か（DRのまま残した番組など。上書きされたときに変換済みに触れない） */
  drOnly?: boolean;
}): { text: string; problem: boolean } | null {
  if (!o.mine && !o.common) {
    return o.alwaysKeep ? { text: '毎回残すシリーズです', problem: false } : null;
  }
  const owner = o.alwaysKeep ? '毎回残すシリーズ' : o.mine ? KEPT_BADGE : '削除対象外（共通）';
  switch (o.copy) {
    case 'pending':
      return { text: 'DRを残す準備中です', problem: false };
    case 'copying':
      return { text: 'DRを残す処理中です', problem: false };
    case 'failed':
      return { text: 'DRを残すことができませんでした', problem: true };
    case 'missed':
      return o.drOnly === true
        ? { text: 'DRを残すことができませんでした', problem: true }
        : { text: '変換済みのみ残しています', problem: true };
    default:
      return { text: owner, problem: false };
  }
}

/**
 * DR（放送画質）を残す処理がまだ終わっていない（準備中または進行中）か判定する。この間に「残すのをやめる」を押すと、中止の確認を出す。
 *
 * @param state DR（放送画質）を残す状態
 * @returns 終わっていないときtrue
 */
export const isBroadcastCopyInProgress = (state: unknown): boolean =>
  state === 'pending' || state === 'copying';

export const BROADCAST_STOP_CONFIRM = 'DR（放送画質）を残すのを中止します。よろしいですか？';

/** 録画一覧の絞り込み「残した番組」（ホームの「残した番組」の入口と、選択している条件のラベル）。 */
export const KEPT_FILTER_LABEL = '残した番組';
