/**
 * CMスキップのロゴの画像のディレクトリと、世代の片づけの決まり。副作用なし。
 *
 * 画像は保存先（storages）の下の `cm-logos/<局のid>/<ロゴのid>/` に置く。
 *
 * @see docs/design/cm-detection.md §4.8
 * @see docs/design/cm-detection.md §4.13
 * @module
 */

/** 保存先の下の、ロゴの画像のディレクトリの名前 */
export const CM_LOGO_DIR = 'cm-logos';

/** 画像の名前（encoderが付ける決まった形のみ）。ディレクトリの中のパスはこれだけから作る */
export const CM_LOGO_FILE_NAME =
  /^(frame-r\d+-\d{2}\.jpg|logo-a\d+\.png|check-a\d+-\d+-\d{2}-(in|out)\.jpg)$/;

const ID_NAME = /^[1-9]\d{0,14}$/;

/**
 * ディレクトリ名（局のid・ロゴのid）から番号を読む。
 *
 * @param name ディレクトリ名
 * @returns 番号。数字のid以外（`..`、`0`、前に0のあるもの、符号）はnull
 */
export function parseCmLogoIdName(name: string): number | null {
  if (!ID_NAME.test(name)) return null;
  const value = Number(name);
  return Number.isSafeInteger(value) ? value : null;
}

/** 使い終わった（retired）ロゴを局ごとに残す数。それより古いものは消す */
export const CM_LOGO_KEEP_RETIRED = 5;
/** 確かめ済み（ready）のまま使われなかったロゴを消すまでの間（ミリ秒） */
export const CM_LOGO_READY_MAX_AGE_MS = 7 * 24 * 3_600_000;
/** 失敗（failed）したロゴを消すまでの間。局のページに失敗の理由を出すので、すぐには消さない（ミリ秒） */
export const CM_LOGO_FAILED_GRACE_MS = 24 * 3_600_000;

/** 世代の片づけが見るロゴの形 */
export interface CmLogoGeneration {
  /** ロゴのid */
  id: number;
  /** 局のid */
  channelId: number;
  /** ロゴの状態（active、retired、failed、readyなど） */
  status: string;
  /** 使い終わった時刻。使い終わっていなければnull */
  retiredAt: Date | null;
  /** 最後に更新した時刻 */
  updatedAt: Date;
}

/**
 * 世代の片づけで消してよいロゴの番号を決める。消すのは次のロゴ：
 * - 使い終わった（retired）ロゴは、局ごとに新しい{@link CM_LOGO_KEEP_RETIRED}つまで残し、それより古いもの
 * - 失敗（failed）して{@link CM_LOGO_FAILED_GRACE_MS}を過ぎたもの
 * - 確かめ済み（ready）のまま{@link CM_LOGO_READY_MAX_AGE_MS}を過ぎたもの
 * 使用中（active）と作業中（draft・scanning・checking）は消さない。
 *
 * @param logos 世代の片づけが見るロゴ
 * @param now 現在時刻
 * @returns 消してよいロゴのid（小さい順）
 */
export function pickLogosToPrune(logos: readonly CmLogoGeneration[], now: Date): number[] {
  const picked: number[] = [];
  const retiredByChannel = new Map<number, CmLogoGeneration[]>();
  for (const logo of logos) {
    const age = now.getTime() - logo.updatedAt.getTime();
    if (logo.status === 'retired') {
      retiredByChannel.set(logo.channelId, [...(retiredByChannel.get(logo.channelId) ?? []), logo]);
    } else if (logo.status === 'failed' && age >= CM_LOGO_FAILED_GRACE_MS) {
      picked.push(logo.id);
    } else if (logo.status === 'ready' && age >= CM_LOGO_READY_MAX_AGE_MS) {
      picked.push(logo.id);
    }
  }
  for (const retired of retiredByChannel.values()) {
    // 使い終わった順（新しい順）。同じ時刻なら番号の大きい（あとに作った）ほうを新しいとする
    retired.sort(
      (a, b) => (b.retiredAt?.getTime() ?? 0) - (a.retiredAt?.getTime() ?? 0) || b.id - a.id,
    );
    for (const logo of retired.slice(CM_LOGO_KEEP_RETIRED)) picked.push(logo.id);
  }
  return picked.sort((a, b) => a - b);
}
