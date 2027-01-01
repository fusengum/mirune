/**
 * 管理コマンド`recommend show`・`recommend eval`。おすすめの点の付け方を、画面なしで確かめる。DBを読むだけ。
 * 評価は数字を出すだけで、方式の採否は決めない。
 *
 * @example
 * ```sh
 * mirune admin recommend show --limit 10 --explain
 * mirune admin recommend eval --at 2026-11-10 --days 7
 * ```
 * @see docs/design/recommendations.md §6
 * @module
 */
import {
  type Database,
  listViewers,
  loadFirstPlays,
  loadRecommendMaterial,
  prepareRecommend,
} from '@mirune/shared/db';
import {
  EVAL_METHODS,
  findViewer,
  type DayMetrics,
  type EvalMethod,
  type RecItem,
  evaluateRanking,
  rankBy,
  recommend,
  summarizeMetrics,
} from '@mirune/shared/domain';
import type { AdminCommand } from './args';
import { jstDateTimeText } from '@mirune/shared/domain';

const DAY_MS = 86_400_000;

/**
 * おすすめの対象のユーザーを決める。指定がなければ、ユーザーが1人のときのみその人。
 *
 * @param db - DB接続
 * @param query - ユーザーの番号か名前（`viewer list`の表示）。指定がなければnull
 * @returns 対象のユーザー
 * @throws ユーザーが見つからない、いない、または2人以上いて指定がないとき
 * @see docs/design/users.md §10
 */
async function pickViewer(db: Database, query: string | null): Promise<{ id: number }> {
  const viewers = await listViewers(db);
  const viewer =
    query === null ? (viewers.length === 1 ? viewers[0] : undefined) : findViewer(viewers, query);
  if (viewer !== undefined && viewer !== null) return viewer;
  if (query !== null)
    throw new Error(`ユーザーが見つからない：${query}（viewer listの番号か名前）`);
  throw new Error(
    viewers.length === 0
      ? 'ユーザーがいない（先に画面で最初の人を作る）'
      : 'ユーザーが2人以上いる。--viewer で番号か名前を付ける（viewer list）',
  );
}

/** `recommend`コマンドの実行に使うもの */
export interface RecommendContext {
  /** DB接続 */
  db: Database;
  /** 1行を標準出力へ出す関数 */
  print: (line: string) => void;
  /** 現在時刻を返す関数。テストで差し替える。既定は現在時刻 */
  now?: () => Date;
}

const jst = jstDateTimeText;
const sign = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;

function describe(item: RecItem): string {
  const c = item.candidate;
  return `${c.name}  ${c.channelName} ${jst(c.startAt)}`;
}

/**
 * おすすめの上位と、点の内訳・理由を出力する。読むだけ。
 *
 * @param command - 解析した引数（件数、内訳の有無、ユーザー）
 * @param ctx - 実行に使うもの
 */
export async function recommendShow(
  command: Extract<AdminCommand, { kind: 'recommend.show' }>,
  ctx: RecommendContext,
): Promise<void> {
  const now = ctx.now?.() ?? new Date();
  const started = performance.now();
  const user = await pickViewer(ctx.db, command.viewer);
  // 画面と同じに、「おすすめに出さない」と「よく視聴するシリーズ」を外す
  const { material, input } = await prepareRecommend(ctx.db, user.id, now);
  const loaded = performance.now();
  const result = recommend(input);
  const done = performance.now();
  ctx.print(
    `見たシリーズ ${result.seenUnits}、候補 ${result.candidateCount}本（録画のあった番組のシリーズ ${material.units.length}）。` +
      (result.personal
        ? 'このMiruneの記録で点を付けた'
        : '見たシリーズが少ないので、このMiruneの記録によらない材料のみで並べた') +
      `。よく視聴するシリーズ ${result.frequent.length}件`,
  );
  if (command.explain) {
    ctx.print(
      `所要：集める ${Math.round(loaded - started)}ms、点を付ける ${Math.round(done - loaded)}ms`,
    );
  }
  result.items.slice(0, command.limit).forEach((item, i) => {
    ctx.print(`${i + 1}. ${item.score.toFixed(2)}  ${describe(item)}`);
    ctx.print(`     理由：${item.reason}`);
    if (command.explain) {
      if (item.explore) ctx.print('     探索の1本（ふだん見ないジャンルから混ぜた）');
      for (const x of item.contributions) {
        ctx.print(`     ${x.kind.padEnd(9)} ${sign(x.value)}  ${x.label}`);
      }
    }
  });
}

const METHOD_NAMES: Record<EvalMethod, string> = {
  recommend: "a'（今の方式）",
  random: 'でたらめな順',
  newest: '新しい順',
  baselineA: 'a（決めた重みの足し算）',
};
const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

/** 正解の分け方：見る前に自分が「残す」・予約をしていた番組（印あり）と、そうでない番組（印なし） */
const GROUPS = ['all', 'marked', 'unmarked'] as const;
type Group = (typeof GROUPS)[number];
const GROUP_NAMES: Record<Group, string> = {
  all: 'すべて',
  marked: '印あり（見る前に自分が残す・予約をした番組）',
  unmarked: '印なし',
};

/**
 * おすすめの方式を、再生の記録からオフラインで評価して出力する。読むだけ。
 *
 * @param command - 解析した引数（開始日時、日数、ユーザー）
 * @param ctx - 実行に使うもの
 */
export async function recommendEval(
  command: Extract<AdminCommand, { kind: 'recommend.eval' }>,
  ctx: RecommendContext,
): Promise<void> {
  const user = await pickViewer(ctx.db, command.viewer);
  const perGroup = new Map<Group, Map<EvalMethod, DayMetrics[]>>(
    GROUPS.map((g) => [g, new Map(EVAL_METHODS.map((m) => [m, []]))]),
  );
  const to = new Date(command.at.getTime() + command.days * DAY_MS);
  const plays = await loadFirstPlays(ctx.db, user.id, command.at, to);
  let skipped = 0;
  for (const play of plays) {
    // 再生の直前の記録のみで順を作る
    const at = new Date(play.startedAt.getTime() - 1);
    const material = await loadRecommendMaterial(ctx.db, { userId: user.id, at, live: false });
    // 正解は、見た番組の同じ番組のまとめのキー（まとめに入っていなければ、再生の記録から決めたキー）
    const truth = new Set([material.groupOf.get(play.programId) ?? play.key]);
    // 印のある番組は、印の点（keptBonus）で上に出やすいので分けて数える
    const marked = material.candidates.some(
      (c) => c.programId === play.programId && (c.kept || c.reserved),
    );
    let measured = false;
    for (const method of EVAL_METHODS) {
      const metrics = evaluateRanking(rankBy(method, { ...material, now: at }), truth);
      if (metrics !== null) {
        for (const g of ['all', marked ? 'marked' : 'unmarked'] as const) {
          perGroup.get(g)?.get(method)?.push(metrics);
        }
        measured = true;
      }
    }
    if (!measured) skipped += 1;
  }
  ctx.print(
    `評価：${jst(command.at)}から${command.days}日間に、おすすめ以外の入口から初めて見たシリーズの再生 ${plays.length}件。` +
      'それぞれの再生の直前の記録で順を作り、見たシリーズの順位を測る',
  );
  const summary = summarizeMetrics(perGroup.get('all')?.get('recommend') ?? []);
  if (summary === null) {
    ctx.print(`測れた再生がない（候補の中に正解がない）。測れなかった再生 ${skipped}`);
    return;
  }
  ctx.print(`測れた再生 ${summary.cases}、測れなかった再生 ${skipped}`);
  for (const group of GROUPS) {
    const perMethod = perGroup.get(group);
    const cases = perMethod?.get('recommend')?.length ?? 0;
    ctx.print(`${GROUP_NAMES[group]}：${cases}件`);
    if (cases === 0) continue;
    ctx.print('方式                      ヒット率@5  再現率@20  順位の逆数の平均');
    for (const method of EVAL_METHODS) {
      const s = summarizeMetrics(perMethod?.get(method) ?? []);
      if (s === null) continue;
      ctx.print(
        `${METHOD_NAMES[method].padEnd(14, '　')}  ${pct(s.hit5).padStart(8)}  ${pct(s.recall20).padStart(8)}  ${s.mrr.toFixed(3).padStart(8)}`,
      );
    }
  }
}
