/**
 * おすすめの計算結果の保存先。
 *
 * coordinatorの定期の処理が{@link computeRecommendations}で作り、webは{@link readRecommendationSnapshot}で読む。
 * webが書くのは、画面を開いたとき実際に並べた番組の記録（{@link recordShownRecommendations}）のみ。
 * 点の付け方は`domain/recommend.ts`、材料の集め方は`./recommend`にある。
 *
 * @see docs/design/recommendations.md §5.8
 * @module
 */
import { eq, max } from 'drizzle-orm';
import {
  RECOMMEND_PARAMS,
  type RecReasonKind,
  type RecommendInput,
  jstDay,
  recommend,
} from '../domain';
import type { Database } from './client';
import { type RecommendMaterial, loadRecommendMaterial } from './recommend';
import { hiddenKeys, listHiddenRecommendations } from './recommend-hidden';
import { recommendationLogs, recommendationSnapshots, watchEvents, watchStates } from './schema';

/** 結果に残す番組の数。画面は30本まで出すが、再生できなくなった番組を外すぶんの余りを持つ */
export const SNAPSHOT_ITEM_LIMIT = 40;
/** 結果を作り直す間隔の上限（ミリ秒）。30分 */
export const SNAPSHOT_MAX_AGE_MS = 30 * 60_000;
/** 視聴の記録が変わったあとに、結果を作り直すまでの待ち（ミリ秒）。5分。続けて来る変更をまとめる */
export const SNAPSHOT_MIN_AGE_MS = 5 * 60_000;

/** おすすめの結果に残す番組1つ分 */
export interface SnapshotItem {
  /** 番組のid */
  programId: number;
  /** 点 */
  score: number;
  /** 理由の1行（「。」なし） */
  reason: string;
  /** 理由の種類 */
  reasonKind: RecReasonKind;
  /** 探索（ふだん視聴しないジャンルを混ぜたもの）か */
  explore: boolean;
}

/** 「よく視聴するシリーズ」の1行 */
export interface SnapshotFrequentSeries {
  /** まとめた同じ番組のシリーズ（最初が視聴した回の最も多いもの） */
  seriesIds: number[];
  /** 大分類のコード */
  major: number;
  /** 視聴した回の数と、最後に視聴した日時（ISO）。この項目を持たない形で保存した結果では省かれる */
  count?: number;
  /** 最後に視聴した日時（ISO）。`count`と同じく、持たない結果では省かれる */
  lastAt?: string;
}

/** おすすめの計算結果 */
export interface RecommendationSnapshot {
  /** 計算した時刻 */
  computedAt: Date;
  /** 計算したときの点の付け方のバージョン（RECOMMEND_PARAMS.version）。この列より前の結果はnull */
  paramsVersion: number | null;
  /** 視聴の記録からの個人向けの結果か。記録が足りなければfalse（使い始めの並び） */
  personal: boolean;
  /** 番組。点の高い順 */
  items: SnapshotItem[];
  /** 段の大分類（出すシリーズの大分類。先頭のシリーズの順）と、視聴した回の多い順のシリーズ */
  frequent: { majors: number[]; series: SnapshotFrequentSeries[] };
}

/**
 * 計算結果を読む。壊れた中身は空として扱う。
 *
 * @param db 問い合わせ先のDB
 * @param userId ユーザーのid
 * @returns 計算結果。まだ作っていなければnull
 */
export async function readRecommendationSnapshot(
  db: Database,
  userId: number,
): Promise<RecommendationSnapshot | null> {
  const [row] = await db
    .select()
    .from(recommendationSnapshots)
    .where(eq(recommendationSnapshots.userId, userId));
  if (row === undefined) return null;
  const frequent = row.frequent as { majors?: unknown; series?: unknown } | null;
  return {
    computedAt: row.computedAt,
    paramsVersion: row.paramsVersion,
    personal: row.personal,
    items: Array.isArray(row.items) ? (row.items as SnapshotItem[]) : [],
    frequent: {
      majors: Array.isArray(frequent?.majors) ? (frequent.majors as number[]) : [],
      series: Array.isArray(frequent?.series) ? (frequent.series as SnapshotFrequentSeries[]) : [],
    },
  };
}

/** {@link prepareRecommend}の結果 */
export interface PreparedRecommend {
  /** 材料 */
  material: RecommendMaterial;
  /** recommendに渡すもの。外す番組は「おすすめに出さない」（「よく視聴するシリーズ」のまとめはrecommendが外す） */
  input: RecommendInput;
}

/**
 * 画面と同じ材料と外す番組を作る。{@link computeRecommendations}と管理コマンドrecommend showが使う。
 *
 * @param db 問い合わせ先のDB
 * @param userId ユーザーのid
 * @param now 今の時刻
 * @returns 材料と、`recommend`に渡す入力
 */
export async function prepareRecommend(
  db: Database,
  userId: number,
  now: Date,
): Promise<PreparedRecommend> {
  const material = await loadRecommendMaterial(db, { userId, at: now, live: true });
  const hidden = hiddenKeys(await listHiddenRecommendations(db, userId), material.candidates);
  return { material, input: { ...material, now, excludeKeys: hidden } };
}

/**
 * 「よく視聴するシリーズ」の行に入れるシリーズのidを集める。同じ番組のまとめのシリーズで、視聴していない回のシリーズも後ろに足す。
 *
 * @param material 材料
 * @param groupKey 同じ番組のまとめのキー
 * @param viewed 視聴したシリーズのid
 * @returns シリーズのid
 */
function frequentSeriesIds(
  material: RecommendMaterial,
  groupKey: string,
  viewed: readonly number[],
): number[] {
  const ids = new Set(viewed);
  const keys = [
    ...material.units.filter((u) => u.groupKey === groupKey).map((u) => u.key),
    ...material.candidates.filter((c) => c.groupKey === groupKey).map((c) => c.unitKey),
  ];
  for (const key of keys) {
    if (key.startsWith('series:')) ids.add(Number(key.slice('series:'.length)));
  }
  return [...ids];
}

/**
 * おすすめを計算して結果の表に書く。recommendation_logsは画面を開いたときに書く（{@link recordShownRecommendations}）。
 *
 * @param db 書き込み先のDB
 * @param userId ユーザーのid
 * @param now 今の時刻
 * @returns 書いた番組の数
 */
export async function computeRecommendations(
  db: Database,
  userId: number,
  now: Date,
): Promise<{ items: number }> {
  const { material, input } = await prepareRecommend(db, userId, now);
  const result = recommend(input);

  const items: SnapshotItem[] = result.items.slice(0, SNAPSHOT_ITEM_LIMIT).map((i) => ({
    programId: i.candidate.programId,
    score: i.score,
    reason: i.reason,
    reasonKind: i.reasonKind,
    explore: i.explore,
  }));
  const frequentSeries: SnapshotFrequentSeries[] = result.frequent.map((s) => ({
    seriesIds: frequentSeriesIds(material, s.groupKey, s.seriesIds),
    major: s.major,
    count: s.count,
    lastAt: s.lastAt.toISOString(),
  }));
  const values = {
    computedAt: now,
    paramsVersion: RECOMMEND_PARAMS.version,
    personal: result.personal,
    items,
    frequent: { majors: [...new Set(frequentSeries.map((s) => s.major))], series: frequentSeries },
  };
  await db
    .insert(recommendationSnapshots)
    .values({ userId, ...values })
    .onConflictDoUpdate({ target: recommendationSnapshots.userId, set: values });

  return { items: items.length };
}

/** おすすめの画面の段。pickはおすすめ、frequentはよく視聴するシリーズ、keywordはキーワードに一致 */
export type ShownSection = 'pick' | 'frequent' | 'keyword';

/** 画面を開いたとき実際に並べた番組1つ分 */
export interface ShownRecommendation {
  /** 番組のid */
  programId: number;
  /** 並べた段 */
  section: ShownSection;
  /** 段の中の順位（1から。おすすめは上の大きな1本が1） */
  rank: number;
  /** 点 */
  score: number;
  /** 理由の種類 */
  reasonKind: string;
  /** 探索か */
  explore: boolean;
  /** 並べた結果を計算したときの点の付け方のバージョン（おすすめの段のみ。ほかはnull） */
  paramsVersion?: number | null;
}

/**
 * 「おすすめ」の画面を開いたとき、実際に並べた番組を残す（1日・番組ごとに1行。その日の最初の順位が残り、開き直しでは足さない）。
 * 出ても開かれない番組を下げる材料（loadRecommendMaterialのignoredDays）と、おすすめから開いた割合の分母になる。
 * 同じ番組が複数の段に並ぶときは、先に渡したもの（おすすめ）を残す。
 *
 * @param db 書き込み先のDB
 * @param userId ユーザーのid
 * @param now 今の時刻（日付はJSTで決める）
 * @param entries 並べた番組
 */
export async function recordShownRecommendations(
  db: Database,
  userId: number,
  now: Date,
  entries: readonly ShownRecommendation[],
): Promise<void> {
  if (entries.length === 0) return;
  const day = jstDay(now);
  await db
    .insert(recommendationLogs)
    .values(entries.map((e) => ({ userId, day, ...e })))
    .onConflictDoNothing({
      target: [recommendationLogs.userId, recommendationLogs.day, recommendationLogs.programId],
    });
}

/**
 * 結果を作り直すか。結果がない、30分たった、または視聴の記録が変わって5分たったときに作り直す。
 *
 * @param computedAt 結果を計算した時刻。結果がなければnull
 * @param lastWatchChange 視聴の記録が最後に変わった時刻。記録がなければnull
 * @param now 今の時刻
 * @returns 作り直すならtrue
 */
export function snapshotIsStale(
  computedAt: Date | null,
  lastWatchChange: Date | null,
  now: Date,
): boolean {
  if (computedAt === null) return true;
  const age = now.getTime() - computedAt.getTime();
  if (age >= SNAPSHOT_MAX_AGE_MS) return true;
  return age >= SNAPSHOT_MIN_AGE_MS && lastWatchChange !== null && lastWatchChange > computedAt;
}

/**
 * 必要なときだけ計算する。healthの定期の処理から呼ぶ。
 *
 * @param db 書き込み先のDB
 * @param userId ユーザーのid
 * @param now 今の時刻
 * @returns 計算したらtrue
 */
export async function refreshRecommendationsIfStale(
  db: Database,
  userId: number,
  now: Date,
): Promise<boolean> {
  const [snap] = await db
    .select({ at: recommendationSnapshots.computedAt })
    .from(recommendationSnapshots)
    .where(eq(recommendationSnapshots.userId, userId));
  const [events] = await db
    .select({ at: max(watchEvents.updatedAt) })
    .from(watchEvents)
    .where(eq(watchEvents.userId, userId));
  const [states] = await db
    .select({ at: max(watchStates.updatedAt) })
    .from(watchStates)
    .where(eq(watchStates.userId, userId));
  const times = [events?.at, states?.at].filter((t): t is Date => t != null);
  const lastWatch =
    times.length === 0 ? null : new Date(Math.max(...times.map((t) => t.getTime())));
  if (!snapshotIsStale(snap?.at ?? null, lastWatch, now)) return false;
  await computeRecommendations(db, userId, now);
  return true;
}
