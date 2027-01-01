/**
 * ホームのデータの読み込み。
 *
 * 入口に出す番組は、録画一覧と同じ行の形（`ProgramListItem`）で、再生できる番組のみ。
 * 「続きから視聴」は自分が途中まで視聴した番組（ユーザーごと）、「新しく録画された番組」は再生できる番組の新しい順の先頭
 * （全録の番組を含む）。「残した番組」は録画一覧で見るので、ホームには行を設けない。
 * 全録の状態の要約を読むほか、異常の「確認しました」の記録を、ユーザーの行に書き込む。
 *
 * @see docs/design/home.md
 * @module
 */
import { and, desc, eq, sql } from 'drizzle-orm';
import { type Database, programs, tunerHosts, users, watchStates } from '@mirune/shared/db';
import { hostLabel } from './host-label';
import {
  HOME_LIST_LIMIT,
  type HomeStatus,
  activeDismissibleKeys,
  applyDismissals,
  dismissibleKeys,
  summarizeHomeStatus,
} from './home-messages';
import {
  type ProgramListItem,
  loadProgramItems,
  playableProgram,
  recordingListProgram,
} from './programs';
import { sharedLoad } from './shared-load';
import { loadReleaseStatus } from './release-status';
import { loadRecordingStatus } from './status';
import { loadActiveUpdateTask, loadLastUpdateOutcome } from './update-requests';
import { MIN_RESUME_SEC } from './watch-resume';

/** ホームに出す、全録の状態と番組の入口 */
export interface HomeData {
  /** 全録の状態の要約（確認済みの異常を除く） */
  status: HomeStatus;
  /** 続きから視聴する番組（自分が途中まで視聴した番組。最近視聴した順） */
  continueWatching: ProgramListItem[];
  /** 新しく録画された番組（新しい順） */
  recent: ProgramListItem[];
  /** 録画一覧に並ぶ番組の数（録画一覧への入口に添える） */
  recordingTotal: number;
}

/**
 * 知らせの鍵を取り出す。
 *
 * @param status 全録の状態の要約
 * @returns 鍵の配列
 */
const noticeKeys = (status: HomeStatus): string[] => status.notices.map((n) => n.key);

/**
 * 全録の状態の要約（ホームのバナー）を読む
 *
 * @param db DB接続
 * @returns 全録の状態の要約
 */
export async function loadHomeStatus(db: Database): Promise<HomeStatus> {
  const [recording, release, update, outcome, hosts] = await Promise.all([
    loadRecordingStatus(db),
    loadReleaseStatus(db),
    loadActiveUpdateTask(db),
    loadLastUpdateOutcome(db),
    db
      .select({
        displayName: tunerHosts.displayName,
        kind: tunerHosts.kind,
        baseUrl: tunerHosts.baseUrl,
        status: tunerHosts.status,
      })
      .from(tunerHosts),
  ]);
  return summarizeHomeStatus({
    channels: recording.channels,
    ...(recording.storeMode === undefined ? {} : { storeMode: recording.storeMode }),
    archive: recording.storages.filter((s) => s.kind === 'archive'),
    hosts: hosts.map((h) => ({ label: hostLabel(h), status: h.status })),
    storageMarkerMissing: recording.storageMarkerMissing,
    newVersion: release.newVersion?.version ?? null,
    updating: update !== null,
    updateOutcome: outcome,
  });
}

/** 要約をまとめて使う時間（ミリ秒）。ヘッダーのアイコンはタブごとに定期的に引くので、同じ頃の呼び出しは1回の集計で済ませる */
const SHARED_STATUS_MS = 10_000;

/** 全録の状態の要約（`loadHomeStatus`）を、`SHARED_STATUS_MS`の間まとめて使う */
export const sharedHomeStatus = sharedLoad(loadHomeStatus, SHARED_STATUS_MS);

/**
 * ユーザーが「確認しました」にした異常を除いた、全録の状態の要約（ホームのバナー。ユーザーごと）を読む。
 *
 * 管理者でなければ、知らせ（`notices`。新しいバージョン、終わった更新の結果）も除く。更新中（`updating`）は、すべてのユーザーに残す。
 *
 * もう起きていない異常のキーは、ここで記録から取り除く（同じキーの異常がまた起きたら出し直すため。
 * 消えたことを見られるのは要約を作るときだけなので、ここで書く。キーが残っていなければ書かない）。
 * 全録の状態の画面と通知は、確認済みでも出すので、`loadHomeStatus`を使う。
 *
 * @param db DB接続
 * @param userId 確認の記録を読むユーザー。なければnull（確認の記録を使わない）
 * @param loadStatus 要約の読み方（定期的に引く所は`sharedHomeStatus`）
 * @returns 確認済みの異常を除いた要約
 */
export async function loadViewerStatus(
  db: Database,
  userId: number | null,
  loadStatus: (db: Database) => Promise<HomeStatus> = loadHomeStatus,
): Promise<HomeStatus> {
  const loaded = await loadStatus(db);
  if (userId === null) return { ...loaded, notices: [] };
  const [row] = await db
    .select({ dismissed: users.dismissedStatusAlerts, role: users.role })
    .from(users)
    .where(eq(users.id, userId));
  const status = row?.role === 'admin' ? loaded : { ...loaded, notices: [] };
  const dismissed = row?.dismissed ?? [];
  const active = new Set([...activeDismissibleKeys(status), ...noticeKeys(loaded)]);
  const kept = dismissed.filter((key) => active.has(key));
  if (kept.length !== dismissed.length) {
    await db.update(users).set({ dismissedStatusAlerts: kept }).where(eq(users.id, userId));
  }
  return applyDismissals(status, kept);
}

/**
 * バナーと知らせの「確認しました」を記録する。今ある、消せる異常と知らせのキーのみ受ける（古い画面や作り物のキーで記録を増やさない）。
 * 消せない異常があるときは、異常のキーは受けない（バナーごと消せない）。覚えたキーのうち、もう起きていないものは取り除く
 *
 * @param db DB接続
 * @param userId 確認したユーザー
 * @param keys 画面が送ってきた、確認した異常のキー
 */
export async function dismissStatusAlerts(
  db: Database,
  userId: number,
  keys: readonly string[],
): Promise<void> {
  // 今の要約で確かめ、まとめて使う要約もこれに入れ替える（古い要約で、覚えたばかりのキーを取り除かないように）
  sharedHomeStatus.clear(db);
  const status = await sharedHomeStatus(db);
  const active = new Set([...activeDismissibleKeys(status), ...noticeKeys(status)]);
  const allowed = new Set([...dismissibleKeys(status), ...noticeKeys(status)]);
  const [row] = await db
    .select({ dismissed: users.dismissedStatusAlerts })
    .from(users)
    .where(eq(users.id, userId));
  const next = new Set([
    ...(row?.dismissed ?? []).filter((key) => active.has(key)),
    ...keys.filter((key) => allowed.has(key)),
  ]);
  await db
    .update(users)
    .set({ dismissedStatusAlerts: [...next] })
    .where(eq(users.id, userId));
}

/**
 * ホームのデータを読む
 *
 * @param db DB接続
 * @param userId 続きの位置と確認の記録を読むユーザー
 * @returns ホームに出す状態と番組
 */
export async function loadHomeData(db: Database, userId: number): Promise<HomeData> {
  const [status, continueIds, recentIds, totalRow] = await Promise.all([
    loadViewerStatus(db, userId, sharedHomeStatus),
    db
      .select({ id: watchStates.programId })
      .from(watchStates)
      .innerJoin(programs, eq(programs.id, watchStates.programId))
      .where(
        and(
          eq(watchStates.userId, userId),
          eq(watchStates.finished, false),
          sql`${watchStates.positionMs} >= ${MIN_RESUME_SEC * 1000}`,
          playableProgram,
        ),
      )
      .orderBy(desc(watchStates.updatedAt), desc(watchStates.programId))
      .limit(HOME_LIST_LIMIT),
    db
      .select({ id: programs.id })
      .from(programs)
      .where(playableProgram)
      .orderBy(desc(programs.startAt), desc(programs.id))
      .limit(HOME_LIST_LIMIT),
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(programs)
      .where(recordingListProgram(userId))
      .then((rows) => rows[0]),
  ]);

  // 2つの入口の番組をまとめて1回で引き、それぞれの並びに戻す
  const ids = [...new Set([...continueIds, ...recentIds].map((row) => row.id))];
  const items = new Map((await loadProgramItems(db, ids, userId)).map((item) => [item.id, item]));
  const pick = (rows: { id: number }[]): ProgramListItem[] =>
    rows.flatMap((row) => {
      const item = items.get(row.id);
      return item === undefined ? [] : [item];
    });

  return {
    status,
    continueWatching: pick(continueIds),
    recent: pick(recentIds),
    recordingTotal: totalRow?.total ?? 0,
  };
}
