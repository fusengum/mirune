/**
 * 全録から外した局の放送画質。
 *
 * mirakc Aのentrypointは、全録の計画から外れた局のリングを、同じ場所の`orphan/`に
 * `<サービス ID>.ts.<UNIX 秒>`、`<サービス ID>.json.<UNIX 秒>`（と`.json.bak.1.<UNIX 秒>`、`.json.bak.2.<UNIX 秒>`）の名前で移す。
 * 末尾のUNIX秒は、移した（＝全録から外した）時刻。ここはそのファイル名と、削除する時期の決め方。副作用なし。
 *
 * @module
 */
import { isUndecodedFailure } from './convert-failure';
import type { KeepCopyState, StoreCopyState } from './keep-copy';

/** 全録から外した局のリングを移すディレクトリの名前 */
export const ORPHAN_DIR = 'orphan';

const DAY_MS = 86_400_000;

/** orphan/のファイルの種類。ts：録画、data：データのファイル、backup：データのバックアップ */
export type OrphanFileKind = 'ts' | 'data' | 'backup';

/** orphan/のファイル名から読んだ情報 */
export interface OrphanFileName {
  /** mirakcのサービスID（network_id × 100000 + service_id） */
  serviceId: number;
  /** 外した時刻（UNIX秒）。同じ局の同じ回に移した1組は同じ値 */
  stampSec: number;
  /** ファイルの種類 */
  kind: OrphanFileKind;
}

const ORPHAN_NAME = /^(\d{1,12})\.(ts|json|json\.bak\.1|json\.bak\.2)\.(\d{9,12})$/;

/**
 * orphan/のファイル名を読む。
 *
 * @param name ファイル名
 * @returns 読んだ情報。リングの名前でないもの（有効なリングの`<ID>.ts`を含む）はnull
 */
export function parseOrphanName(name: string): OrphanFileName | null {
  const match = ORPHAN_NAME.exec(name);
  if (match === null) return null;
  const [, id, suffix, stamp] = match;
  if (id === undefined || suffix === undefined || stamp === undefined) return null;
  return {
    serviceId: Number(id),
    stampSec: Number(stamp),
    kind: suffix === 'ts' ? 'ts' : suffix === 'json' ? 'data' : 'backup',
  };
}

/**
 * 外した局のリング1組のファイル名を作る。`orphan/`の下に置く。
 *
 * @param serviceId mirakcのサービスID
 * @param stampSec 外した時刻（UNIX秒）
 * @returns 録画、データ、データのバックアップのファイル名
 */
export function orphanFileNames(
  serviceId: number,
  stampSec: number,
): { ts: string; data: string; backups: string[] } {
  return {
    ts: `${serviceId}.ts.${stampSec}`,
    data: `${serviceId}.json.${stampSec}`,
    backups: [`${serviceId}.json.bak.1.${stampSec}`, `${serviceId}.json.bak.2.${stampSec}`],
  };
}

/**
 * 外した局の放送画質を削除する時期を求める。外した時刻 + その局の放送画質の期間にする。
 *
 * @param detachedAt 外した時刻
 * @param ringDays その局の放送画質の期間（日）
 * @returns 削除する時期
 */
export function detachedExpiresAt(detachedAt: Date, ringDays: number): Date {
  return new Date(detachedAt.getTime() + ringDays * DAY_MS);
}

/**
 * 期間を過ぎたか。ちょうどの時刻はまだ過ぎていないとする。
 *
 * @param expiresAt 削除する時期
 * @param now 現在時刻
 * @returns 過ぎていればtrue
 */
export function isDetachedExpired(expiresAt: Date, now: Date): boolean {
  return expiresAt.getTime() < now.getTime();
}

/** 外した局のリングを元にした、まだ済んでいない処理。両方に当たることもある */
export interface RingWait {
  /** 変換を待っている */
  convert: boolean;
  /** DRを保存先へコピーする処理を待っている */
  copy: boolean;
}

/** 外した局のリングにある放送画質（detached）1件と、それを元にする処理の状態 */
export interface RingWaitFacts {
  /** 同じ録画の変換の行（削除されていないもの）の状態。行がなければnull */
  convertStatus: string | null;
  /** その変換の、いちばん新しい変換ジョブのエラー */
  convertError: string | null;
  /** 変換しない理由。変換する場合や、行がなければnull */
  convertSkipReason: string | null;
  /** DRを保存先へ残すコピーの状態。対象でなければnull */
  storeCopy: StoreCopyState | null;
  /** 変換の代わりにDRを保存先へ残すマーカーがあるか */
  fallbackCopy: boolean;
  /** DRのまま残す設定（store.mode = dr）か */
  storeModeDr: boolean;
  /** 残した番組の行。なければnull */
  keep: {
    /** 放送画質（DR）を残すか */
    keepBroadcast: boolean;
    /** 放送画質のコピーの状態 */
    broadcastCopy: KeepCopyState | null;
  } | null;
}

const CONVERT_OPEN: readonly string[] = ['queued', 'extracting', 'encoding', 'verifying'];
const COPY_OPEN: readonly (string | null)[] = [null, 'pending'];

/**
 * このDRがリングを元にした処理を待っているか。待っている間はリングを削除しない（削除すると変換も、代わりに残すコピーも失敗する）。
 * 条件はコピーと変換を拾う側（keep-copy.ts、reconcile.ts、jobs-mirror.ts）と同じ。
 * 最後まで失敗したもの・取り消したものは待たない。
 *
 * @param f 放送画質1件と、それを元にする処理の状態
 * @returns 待っている処理
 */
export function ringWaitOf(f: RingWaitFacts): RingWait {
  // 変換の行がなく、変換しない理由もない：次の突き合わせが変換するか決める。再試行を待つ変換は待ち（queued）に戻っている
  const convert =
    f.convertStatus === null
      ? f.convertSkipReason === null
      : CONVERT_OPEN.includes(f.convertStatus);
  return { convert, copy: waitsForCopy(f) };
}

function waitsForCopy(f: RingWaitFacts): boolean {
  const keptBroadcast = f.keep?.keepBroadcast === true;
  if (keptBroadcast && (f.keep?.broadcastCopy === 'pending' || f.keep?.broadcastCopy === 'copying'))
    return true;
  // 最後まで失敗した変換：次の突き合わせが、DRを代わりに残すマーカーを付ける（暗号を解けていない録画は付けない）
  if (f.convertStatus === 'failed' && !f.fallbackCopy && !isUndecodedFailure(f.convertError))
    return true;
  // 進行中のコピーは、拾う条件から外れても（設定を変えた、など）最後までリングを読む
  if (f.storeCopy === 'copying') return true;
  if (!COPY_OPEN.includes(f.storeCopy)) return false;
  if (f.fallbackCopy && !keptBroadcast) return true;
  return (
    f.convertSkipReason === 'dr_store' &&
    f.storeModeDr &&
    f.keep === null &&
    f.convertStatus === null
  );
}
