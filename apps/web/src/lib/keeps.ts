/**
 * 番組を残す・残すのをやめる処理と、残している状態の読み取り。
 *
 * 残した番組は自動で削除しない。`keeps`は番組ごとの1行（自動削除から守る状態とDR（放送画質）のコピーの状態）で、
 * 持ち主は`keep_owners`（人ごと。NULLは共通）。残す＝自分の持ち主の行を足す、やめる＝自分の行を消し、
 * 持ち主がいなくなったら`keeps`の行も消す。
 *
 * @see docs/design/users.md §6
 * @module
 */

import { eq } from 'drizzle-orm';
import {
  type Database,
  insertKeep,
  keeps,
  programMedia,
  programs,
  readSetting,
  removeKeepOwner,
} from '@mirune/shared/db';
import type { KeepCopyState } from '@mirune/shared/domain';
import { isLiveBroadcast, isLiveConverted } from './media-states';

/**
 * 自動削除の時刻（`maintenance.time`、日本時間のHH:MM）を読む。
 *
 * 保持期間を過ぎた番組で「残すのをやめる」を押したときの確認（「次の自動削除（明日の4:00）で削除されます」）に使う。
 *
 * @param db DBの接続
 * @returns 自動削除の時刻（`HH:MM`）。読めなければ既定の04:00
 */
export async function getMaintenanceTime(db: Database): Promise<string> {
  return readSetting(db, 'maintenance.time').catch(() => '04:00');
}

/** 残す処理の結果 */
export type KeepResult =
  | {
      status: 'kept';
      /** 自分がすでに残していた */
      alreadyKept: boolean;
      /** DR（放送画質）のコピーの状態（残した番組はDRも残す）。すでに上書き済みならmissed */
      broadcastCopy: KeepCopyState | null;
      /** 変換済みのない番組（DR（放送画質）のまま残した番組など）。案内の文を変える */
      drOnly: boolean;
    }
  /** 番組がない */
  | { status: 'not_found' }
  /** 番組の実体がすべて消えている（自動削除のあとなど）。保存しても残るものがない */
  | { status: 'gone' };

/**
 * 番組を残す（自分の持ち主の行を足す）。
 *
 * 自動削除は、判定のあとに残された番組を消さない：削除は変換版の行をFOR UPDATEで押さえてから`keeps`を
 * 読み直すので、ここも同じ行を先に押さえてから`keeps`に入れる。どちらかが先に終わり、削除が先なら、
 * 「すでに消えている」（`gone`）と答える。
 *
 * @param db DBの接続
 * @param programId 番組のID
 * @param user 残すユーザー（持ち主になる）
 * @returns 残した結果。番組がなければ`not_found`、実体がすべて消えていれば`gone`
 */
export async function keepProgram(
  db: Database,
  programId: number,
  user: { id: number },
): Promise<KeepResult> {
  return db.transaction(async (tx): Promise<KeepResult> => {
    const [program] = await tx
      .select({ id: programs.id })
      .from(programs)
      .where(eq(programs.id, programId));
    if (program === undefined) return { status: 'not_found' };

    const media = await tx
      .select({ kind: programMedia.kind, status: programMedia.status })
      .from(programMedia)
      .where(eq(programMedia.programId, programId))
      .for('update');
    // 残せるのは、まだ消えていない変換版か、残っているDR（放送画質）がある番組
    const alive = media.some((m) =>
      m.kind === 'converted' ? isLiveConverted(m.status) : isLiveBroadcast(m.status),
    );
    if (!alive) return { status: 'gone' };

    // 残した番組はDR（放送画質）も残す。コピーの状態は、いまのDRの実体から決める（すでに上書き済みならmissed）
    const inserted = await insertKeep(tx, { programId, userId: user.id });
    const [keep] = await tx
      .select({ broadcastCopy: keeps.broadcastCopy })
      .from(keeps)
      .where(eq(keeps.programId, programId));
    return {
      status: 'kept',
      alreadyKept: !inserted.ownerAdded,
      broadcastCopy: keep?.broadcastCopy ?? null,
      drOnly: !media.some((m) => m.kind === 'converted' && m.status === 'ready'),
    };
  });
}

/**
 * 残すのをやめる。持ち主の行を消し、持ち主がいなくなったら自動削除から守る状態も外れる。
 *
 * @param db DBの接続
 * @param programId 番組のID
 * @param userId 持ち主のユーザーのID。nullは「共通で残すのをやめる」
 * @returns 消した。その持ち主の行がなければfalse
 */
export async function unkeepProgram(
  db: Database,
  programId: number,
  userId: number | null,
): Promise<boolean> {
  return (await removeKeepOwner(db, { programId, userId })).owned;
}

/**
 * URLの番組番号（15桁前後の数字）を読む。
 *
 * @param value URLの番組番号の文字列
 * @returns 番組のID。範囲外・数字以外ならnull
 */
export function parseProgramId(value: string): number | null {
  if (!/^\d{1,16}$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** 番組を残している状態 */
export interface KeepStatus {
  /** 誰かが残している */
  kept: boolean;
  /** DR（放送画質）を残す状態。残していなければnull */
  broadcastCopy: KeepCopyState | null;
  /** 進行中（copying）の進み具合（0〜100）。進行中でなければnull */
  broadcastCopyPercent: number | null;
}

/**
 * 番組を残しているかと、DR（放送画質）を残す状態・進み具合を読む。画面が進み具合を取り直すのに使う。
 *
 * @param db DBの接続
 * @param programId 番組のID
 * @returns 残している状態
 */
export async function getKeepStatus(db: Database, programId: number): Promise<KeepStatus> {
  const [row] = await db
    .select({ copy: keeps.broadcastCopy, percent: keeps.broadcastCopyPercent })
    .from(keeps)
    .where(eq(keeps.programId, programId));
  return {
    kept: row !== undefined,
    broadcastCopy: row?.copy ?? null,
    broadcastCopyPercent: row?.percent ?? null,
  };
}
