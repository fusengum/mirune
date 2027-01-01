/**
 * ユーザーの管理コマンド。
 * - list：番号、名前、PINの有無、最後に見た時刻
 * - pin-off：PINを外す（忘れたとき）。その人を覚えていた端末は選び直しになる
 * - migrate-preview：ユーザーを分けるマイグレーションで消える数を数える（読むだけ）
 *
 * @example
 * ```sh
 * mirune admin viewer list
 * mirune admin viewer pin-off 2
 * mirune admin viewer migrate-preview
 * ```
 * @see docs/design/users.md §12
 * @see docs/design/users.md §14
 * @module
 */
import { and, count, countDistinct, eq, isNull, lt } from 'drizzle-orm';
import { findViewer } from '@mirune/shared/domain';
import {
  type Database,
  captures,
  clearViewerPin,
  keeps,
  listViewers,
  programMedia,
  seriesRules,
  userKeywords,
  watchEvents,
  watchStates,
} from '@mirune/shared/db';

/** `viewer`コマンドの実行に使うもの */
export interface ViewerContext {
  /** DB接続 */
  db: Database;
  /** 1行を標準出力へ出す関数 */
  print: (line: string) => void;
  /** 一覧の整形（commands.tsのtable） */
  table: (rows: string[][]) => string[];
  /** 現在時刻を返す関数。テストで差し替える。既定は現在時刻 */
  now?: () => Date;
}

const JST = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/**
 * ユーザーの一覧を出力する。読むだけ。
 *
 * @param context - 実行に使うもの
 */
export async function viewerList({ db, print, table }: ViewerContext): Promise<void> {
  const viewers = await listViewers(db);
  if (viewers.length === 0) {
    print('ユーザーはいない（画面を開くと、最初の人を作る面が出る）');
    return;
  }
  table([
    ['番号', '名前', '役割', 'PIN', '最後に見た時刻'],
    ...viewers.map((v, i) => [
      String(i + 1),
      v.displayName,
      v.role === 'admin' ? '管理者' : '標準',
      v.pinHash === null ? 'なし' : 'あり',
      v.lastSeenAt === null ? '' : JST.format(v.lastSeenAt).replaceAll('/', '-'),
    ]),
  ]).forEach(print);
}

/**
 * PINを外す。
 *
 * @param ctx - 実行に使うもの
 * @param query - 外す人の番号か名前（`viewer list`の表示）
 * @throws 指した人がいないとき（終了コードで失敗を伝える）
 */
export async function viewerPinOff(ctx: ViewerContext, query: string): Promise<void> {
  const { db, print } = ctx;
  const viewer = findViewer(await listViewers(db), query);
  if (viewer === null)
    throw new Error(`ユーザーが見つからない：${query}（viewer listの番号か名前）`);
  if (viewer.pinHash === null) {
    print(`${viewer.displayName}さんにPINはない（何も変えていない）`);
    return;
  }
  await clearViewerPin(db, viewer.id, ctx.now?.());
  print(`${viewer.displayName}さんのPINを外した。その人を覚えていた端末は、選び直しになる`);
  if (viewer.role === 'admin') {
    print(
      '管理者のPINは必須なので、次にその人を選択するとき、PINの設定を求める（設定するまで設定の変更はできない）',
    );
  }
}

/**
 * ユーザーを分けるマイグレーションの前に、消える数を数えて出力する。読むだけ。
 *
 * @param context - 実行に使うもの
 */
export async function viewerMigratePreview({ db, print, now }: ViewerContext): Promise<void> {
  const at = now?.() ?? new Date();
  const one = async (query: Promise<{ n: number }[]>): Promise<number> => (await query)[0]?.n ?? 0;
  const positions = await one(db.select({ n: count() }).from(watchStates));
  const events = await one(db.select({ n: count() }).from(watchEvents));
  const alwaysKeeps = await one(db.select({ n: count() }).from(seriesRules));
  const keywords = await one(db.select({ n: count() }).from(userKeywords));
  const kept = await one(db.select({ n: count() }).from(keeps));
  // 保持期間を過ぎた番組：実体のどれかが期限（expires_at）を過ぎている。次の自動削除で消える候補
  const keptExpired = await one(
    db
      .select({ n: countDistinct(keeps.programId) })
      .from(keeps)
      .innerJoin(programMedia, eq(programMedia.programId, keeps.programId))
      .where(and(isNull(programMedia.deletedAt), lt(programMedia.expiresAt, at))),
  );
  const shots = await one(db.select({ n: count() }).from(captures));
  print('ユーザーを分けるマイグレーションで消える数（人ごとの記録は引き継がない）');
  print(`  続きの位置：${positions}`);
  print(`  視聴の記録：${events}`);
  print(`  毎回残す：${alwaysKeeps}`);
  print(`  気になるキーワード：${keywords}`);
  print(`  残した番組：${kept}（うち保持期間を過ぎたもの：${keptExpired}。次の自動削除で消える）`);
  print(`  キャプチャ：${shots}`);
}
