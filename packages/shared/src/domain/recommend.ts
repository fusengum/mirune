/**
 * おすすめの点の付け方。副作用なしの関数のみ。
 *
 * 値（ジャンル・局・時間帯）ごとに「見た量÷期待した量（見られた量×全体の割合）」を出し、その対数（下限あり）を足す
 * （記録の少ない値は、両方に擬似の数を足して1倍に寄せる）。キーワード（スキ・視聴した番組の言葉との一致）と新しさが主で、
 * ジャンル・局・時間帯は補助。多様さ、探索、理由の1行も、ここで決める。
 * DBから材料を集めるのは`db/recommend.ts`。
 *
 * @see docs/design/recommendations.md §4.1
 * @see docs/design/recommendations.md §5
 * @see docs/design/recommendations.md §14
 * @module
 */
import { inJst, jstDateKey } from './jst';
import { genreLabel } from './program-info';
import {
  type ProgramWords,
  type WordIndex,
  type WordKind,
  WORD_STRENGTH,
  displayName,
  wordIdf,
  wordLabel,
  wordUsable,
} from './recommend-keywords';

/**
 * おすすめのたたき台の値。どれも測っていない。recommend evalで評価する。
 * 値を替えるのはここだけ。
 *
 * @see docs/design/recommendations.md §10
 */
export const RECOMMEND_PARAMS = {
  /** 点の付け方のバージョン。値か式を替えたら1つ上げる（見せた記録に残し、評価で前後を分ける）。記録のNULLは1 */
  version: 5,
  /** 古さの半減期（日）。30日前の記録は半分 */
  halfLifeDays: 30,
  /** 寄せの強さ：「見た量」と「期待した量」の両方に足す擬似の数a。大きいほど、記録の少ない値が1倍に寄る */
  pseudo: 1.5,
  /** 1つの材料の項（対数）の下限。見ないジャンルが沈みすぎて、新番組などのこのMiruneの記録によらない材料を消さないように */
  termFloor: -1.5,
  /** 理由に「よく視聴する」と書く、見たシリーズの数の下限。足りなければ「最近視聴した」か次の理由 */
  reasonMinUnits: 2,
  /** 1つのシリーズの手応えの合計の上限（回ぶん）。毎日の帯番組が効きすぎないように。回数がこれより少なければ回数 */
  unitCap: 3,
  /** シリーズのない番組（単発）の上限。1回見れば1.0で、連続ものの3回ぶんと釣り合う */
  singleCap: 1,
  /** 材料の重み（ジャンル・局・時間帯は補助。好みはキーワードで測る） */
  weights: { genre: 0.3, channel: 0.1, timeband: 0.1 },
  /** このMiruneの記録によらない材料（使い始めの並び）。新しさは、放送から半減期（日）ごとに半分 */
  priors: {
    newSeries: 1.0,
    special: 0.5,
    movie: 0.5,
    rerun: -0.3,
    fresh: 2.0,
    freshHalfLifeDays: 3,
  },
  /** キーワード：好みの元の重み（スキ、視聴した番組）、点にする一致の数と割る数 */
  keyword: { likedSource: 1.0, watchedSource: 0.7, topHits: 3, divisor: 10 },
  /** 「視聴した」回：この長さ以上、番組の長さのこの割合以上、または最後まで到達して番組の長さのこの割合以上 */
  viewed: { minMs: 10 * 60_000, share: 0.5, completedShare: 0.3 },
  /**
   * 再生のあとに「視聴済みにする」を押した番組を最後まで視聴したとみなす条件：最後の位置から終わりまでが
   * 番組の長さのrestShareとrestMaxMsの小さいほう以内で、番組の長さのwatchedShare以上を視聴した（終わりの番宣・CMを飛ばした）
   */
  markedFinish: { restShare: 0.2, restMaxMs: 10 * 60_000, watchedShare: 0.5 },
  /** 予約で録った番組・残した番組（まだ見ていない）に足す点 */
  keptBonus: 0.5,
  /** 見ているシリーズ（手応え0〜1）の新しい回に、手応えにかけて足す点 */
  seriesNext: 1.5,
  /** おすすめに出ても開かれなかった日数がafterDays以上なら、1日ごとにperDay下げる（最大max） */
  ignored: { afterDays: 3, perDay: 0.25, max: 1.5 },
  /** 見たシリーズがこれ未満の間は、画面に「見た番組が増えると…」の注記を出す（点の付け方は変えない） */
  minSeenUnits: 5,
  /** 上位の枠の本数（探索を5本目に入れる位置）。点の合計が負の番組は、一覧の全体で、正の番組が尽きてから並べる */
  topSize: 5,
  /** 多様さ：直前のtopSize本の中に、同じ大分類・同じ局が1本あるごとに、点（正）にかける割合 */
  repeatFactorSameMajor: 0.85,
  repeatFactorSameChannel: 0.85,
  /** 多様さを0点にも効かせる引き算（割合が1から離れたぶん×この値） */
  diversityFloor: 0.1,
  /** 多様さの選び直しをする上位の本数（これより下は点の順のまま。計算量を抑える） */
  diversifyTop: 40,
  /** 探索の対象：「記録が少なく不確かな大分類」（見られた量が全体のこの割合未満）で、重みつきの手応えの合計がこれ未満 */
  exploreMaxShare: 0.05,
  exploreMaxWatched: 0.5,
  /** 候補から外す短い番組（ミリ秒） */
  minDurationMs: 5 * 60_000,
  /** 「よく視聴するシリーズ」：集計の期間（週）、出す視聴した回の数の下限 */
  frequentWeeks: 8,
  frequentMinEpisodes: 2,
  /** 比べる相手a（決めた重みの足し算）の重み */
  baselineA: { genre: 2, newSeries: 1, channel: 0.5, timeband: 0.5 },
} as const;
/** おすすめのたたき台の値の型 */
export type RecommendParams = typeof RECOMMEND_PARAMS;

const DAY_MS = 86_400_000;
const MOVIE_LV1 = 6;

/* ---------- 入力 ---------- */

/** 番組のジャンル */
export interface RecGenre {
  /** 大分類 */
  lv1: number;
  /** 中分類 */
  lv2: number;
}

/** 番組の中身（好みの材料になる値の元） */
export interface RecFeatures {
  /** 局 */
  channelId: number;
  /** 放送の開始の時刻 */
  startAt: Date;
  /** ジャンル（先頭が主なジャンル） */
  genres: readonly RecGenre[];
}

/** 好みの記録の単位（シリーズ。シリーズのない番組は1本で1単位） */
export interface RecUnit extends RecFeatures {
  /** `series:<id>`か`program:<id>` */
  key: string;
  /** 同じ番組のまとめのキー（groupShows）。時刻が離れて別のシリーズになった同じ番組を1つにする */
  groupKey: string;
  /** 録画があった最も新しい回の放送の開始（古さの基準） */
  offeredAt: Date;
  /** 単位の回数（放送の済んだ回。単発は1）。手応えの上限はmin(unitCap, 回数)。省くと、シリーズはunitCap、単発は1 */
  episodes?: number;
  /** 手応え（回ごとの値はdocs/design/recommendations.md §3.1）。valueは0〜1（スキと毎回の規則は単位の上限）。likedはスキによる手応え */
  responses: readonly { at: Date; value: number; programId?: number; liked?: boolean }[];
}

/** 好みの元の番組：スキした番組と、しっかり視聴した番組（「よく視聴するシリーズ」と同じ「視聴」） */
export interface RecView {
  /** 番組の番号 */
  programId: number;
  /** 同じ番組のまとめのキー */
  groupKey: string;
  /** シリーズ。なければnull */
  seriesId: number | null;
  /** 局 */
  channelId: number;
  /** 主なジャンル（大分類）。なければ-1 */
  lv1: number;
  /** 理由に書く元の番組の名前（`showCore`） */
  name: string;
  /** スキを付けた日時、または視聴した日時（最後） */
  at: Date;
  /** スキした番組か */
  liked: boolean;
  /** 10分以上か半分以上の視聴、または最後まで到達して3割以上の視聴（`isViewed`）をした */
  watched: boolean;
  /** 毎日のニュース・通販の番組（`isRoutineProgram`）。好みの元には数え、「よく視聴するシリーズ」からは外せる */
  routine: boolean;
  /** 番組情報の言葉 */
  words: ProgramWords;
}

/** おすすめの候補の番組 */
export interface RecCandidate extends RecFeatures {
  /** 番組の番号 */
  programId: number;
  /** 好みの記録の単位のキー（`series:<id>`か`program:<id>`） */
  unitKey: string;
  /** 同じ番組のまとめのキー（groupShows） */
  groupKey: string;
  /** シリーズの正規化名（`series.norm_name`。なければ番組名から`normalizeSeriesName`）。空なら使わない */
  normName: string;
  /** 番組名 */
  name: string;
  /** 局の名前 */
  channelName: string;
  /** 番組の長さ（ミリ秒） */
  durationMs: number;
  /** シリーズがあるか */
  hasSeries: boolean;
  /** 番組情報の言葉（キーワードの照らし合わせに使う） */
  words: ProgramWords;
  /** 同じ番組のまとめの番組の数（番組表の全体から）。1なら単発として扱う（特別番組のマーカー）。省くと、シリーズは多い、単発は1 */
  episodes?: number;
  /** 同じ番組のまとめで、最後に視聴した回の放送の開始。視聴した回があれば、それより新しい回から選ぶ */
  watchedThrough?: Date;
  /** 見終わった・「視聴済みにする」を押した・途中まで見た（続きからのある）番組 */
  watched: boolean;
  /** 残した番組か */
  kept: boolean;
  /** 予約して録画した番組か */
  reserved: boolean;
  /** おすすめに出たのに開かれなかった日数（`recommendation_logs`。開かれた番組は数えない） */
  ignoredDays?: number;
}

/**
 * 同じ局・同じ正規化名の番組をまとめるキー（同じ番組のまとめ・「おすすめに出さない」・開かれない日数のキー）。
 *
 * @param channelId 局
 * @param normName 正規化した番組名
 * @returns キー。正規化名が空ならnull
 */
export function showKeyOf(channelId: number, normName: string): string | null {
  return normName === '' ? null : `${channelId}:${normName}`;
}

/* ---------- 小さな部品 ---------- */

/**
 * 番組名の記号。[新]・🈟、[再]・🈞
 *
 * @param name 番組名
 * @returns 新番組か、再放送か
 */
export function recommendMarks(name: string): { isNew: boolean; isRerun: boolean } {
  const text = name.normalize('NFC');
  return {
    isNew: text.includes('[新]') || text.includes('\u{1F21F}'),
    isRerun: text.includes('[再]') || text.includes('\u{1F21E}'),
  };
}

/** 日本時間の日付（`2026-11-20`）を返す関数。探索の選び方を日ごとに決めるのに使う */
export const jstDay = jstDateKey;

/**
 * 平日・土日 × 朝・昼・夕方・ゴールデン・深夜。午前5時前は前の日に数える
 *
 * @param date 時刻
 * @returns 時間帯のキー（`wd:prime`など）
 */
export function timeBandKey(date: Date): string {
  const jst = inJst(date);
  const hour = jst.getHours();
  const dow = hour < 5 ? (jst.getDay() + 6) % 7 : jst.getDay();
  const band =
    hour < 5
      ? 'late'
      : hour < 10
        ? 'morning'
        : hour < 16
          ? 'day'
          : hour < 19
            ? 'evening'
            : hour < 23
              ? 'prime'
              : 'late';
  return `${dow === 0 || dow === 6 ? 'we' : 'wd'}:${band}`;
}

/**
 * 古さの重み。半減期で半分になる
 *
 * @param ageMs 経過した時間（ミリ秒）
 * @param halfLifeDays 半減期（日）
 * @returns 重み（0〜1）
 */
export function decay(ageMs: number, halfLifeDays: number): number {
  return 0.5 ** (Math.max(0, ageMs) / (halfLifeDays * DAY_MS));
}

/**
 * 文字列のハッシュ（FNV-1a）
 *
 * @param text 文字列
 * @returns 32ビットの符号なし整数
 */
function hashString(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  }
  return h;
}

/**
 * 手応えの値（再生の長さから）。最後まで見たかは呼ぶ側が決める
 *
 * @see docs/design/recommendations.md §3.1
 * @param watchedMs 視聴した長さ（ミリ秒）
 * @param durationMs 番組の長さ（ミリ秒）
 * @returns 手応え（0〜0.7）
 */
export function playResponse(watchedMs: number, durationMs: number): number {
  if (durationMs <= 0) return 0;
  const ratio = watchedMs / durationMs;
  if (ratio >= 0.5) return 0.7;
  if (ratio >= 0.1 || watchedMs >= 5 * 60_000) return 0.4;
  return 0;
}

/**
 * 再生のあとに「視聴済みにする」を押した番組が、本編を最後まで視聴したか。
 * 真なら、その再生の手応えを最後まで再生したのと同じ1.0にする
 *
 * @see docs/design/recommendations.md §3.1
 * @param lastPositionMs その再生の最後の位置（ミリ秒）
 * @param watchedMs 「視聴済みにする」より前の再生の視聴の合計（ミリ秒）
 * @param durationMs 番組の長さ（ミリ秒）
 * @param p たたき台の値
 * @returns 最後まで視聴したとみなせればtrue
 */
export function finishedBeforeMark(
  lastPositionMs: number,
  watchedMs: number,
  durationMs: number,
  p: RecommendParams = RECOMMEND_PARAMS,
): boolean {
  if (durationMs <= 0) return false;
  const { restShare, restMaxMs, watchedShare } = p.markedFinish;
  return (
    durationMs - lastPositionMs <= Math.min(durationMs * restShare, restMaxMs) &&
    watchedMs >= durationMs * watchedShare
  );
}

/* ---------- 統計 ---------- */

/** 値（ジャンル・局・時間帯）ごとの統計 */
interface Stat {
  /** 見られた量（古さの重みつきのシリーズ数） */
  n: number;
  /** 見た量（手応えの合計） */
  w: number;
  /** 少しでも見たシリーズの数（古さの重みなし） */
  units: number;
  /** スキしたシリーズの数（理由の「スキした〇〇と同じジャンル」に使う） */
  liked: number;
}

/**
 * スキした回があるか
 *
 * @param unit 好みの記録の単位
 * @returns あればtrue
 */
const isLiked = (unit: RecUnit): boolean => unit.responses.some((r) => r.liked === true);

/** 好みの言葉：その言葉の元の番組の中で最も重いもの */
interface ProfileWord {
  weight: number;
  kind: WordKind;
  /** 元の番組の名前と主なジャンル（大分類） */
  source: string;
  lv1: number;
  liked: boolean;
}

/** 好みの記録から作る統計のモデル */
export interface RecModel {
  /** 値のキー（`ch:`、`tb:`、`g1:`、`g2:`）ごとの統計 */
  stats: Pick<ReadonlyMap<string, Stat>, 'get'>;
  /** 単位のキーから単位（候補自身のマーカーを統計から抜くのに使う） */
  units: ReadonlyMap<string, RecUnit>;
  /** 手応えのあったシリーズ。キーは同じ番組のまとめのキー。新しい回に点を足すのに使う */
  seriesUnits: Map<string, RecUnit[]>;
  /** キーワード：好みの言葉と、番組表の文書頻度。元の番組がなければnull */
  keywords: { profile: ReadonlyMap<string, ProfileWord>; index: WordIndex } | null;
  /** モデルを作った時刻 */
  now: Date;
  /** 全体の割合（見た量の合計 ÷ 見られた量の合計） */
  p0: number;
  /** 見られた量の合計 */
  totalN: number;
  /** 見た量の合計 */
  totalW: number;
  /** 少しでも見たシリーズの数 */
  seenUnits: number;
}

/**
 * 主なジャンルの大分類
 *
 * @param genres ジャンル
 * @returns 大分類。なければ-1
 */
const primaryLv1 = (genres: readonly RecGenre[]): number => genres[0]?.lv1 ?? -1;

/**
 * 統計のキー（局・時間帯・ジャンル）を並べる
 *
 * @param f 番組の中身
 * @returns キーの並び
 */
function valueKeys(f: RecFeatures): string[] {
  const keys = [`ch:${f.channelId}`, `tb:${timeBandKey(f.startAt)}`];
  for (const lv1 of new Set(f.genres.map((g) => g.lv1))) keys.push(`g1:${lv1}`);
  for (const g of f.genres) keys.push(`g2:${g.lv1}:${g.lv2}`);
  return keys;
}

/**
 * シリーズごとの手応え（0〜1）。古さの重みをかけた合計を上限で頭打ちにして割る（単発は1回ぶんが上限）
 *
 * @param unit 好みの記録の単位
 * @param now いまの時刻
 * @param p たたき台の値
 * @returns 手応え（0〜1）
 */
export function unitResponse(
  unit: RecUnit,
  now: Date,
  p: RecommendParams = RECOMMEND_PARAMS,
): number {
  let sum = 0;
  for (const r of unit.responses) {
    sum += r.value * decay(now.getTime() - r.at.getTime(), p.halfLifeDays);
  }
  // 名前のある番組は1回目からシリーズになるので、回数で上限を決める（1回だけのシリーズは単発と同じ）
  const cap = unit.key.startsWith('series:')
    ? Math.max(1, Math.min(p.unitCap, unit.episodes ?? p.unitCap))
    : p.singleCap;
  return Math.min(sum, cap) / cap;
}

/**
 * 好みの言葉：スキした番組（重み1.0）と視聴した番組（重み0.7）の言葉のうち、足切りを通るもの。重みはidf×種類の強さ×元の重み
 *
 * @param views スキした番組と視聴した番組
 * @param index 番組表の文書頻度
 * @param p たたき台の値
 * @returns 言葉ごとの好み
 */
function buildProfile(
  views: readonly RecView[],
  index: WordIndex,
  p: RecommendParams,
): Map<string, ProfileWord> {
  const profile = new Map<string, ProfileWord>();
  for (const v of views) {
    const sources = [
      ...(v.liked ? [{ weight: p.keyword.likedSource, liked: true }] : []),
      ...(v.watched ? [{ weight: p.keyword.watchedSource, liked: false }] : []),
    ];
    for (const [word, kind] of v.words) {
      if (!wordUsable(index, word, v.channelId)) continue;
      for (const s of sources) {
        const weight = wordIdf(index, word) * WORD_STRENGTH[kind] * s.weight;
        if (weight > (profile.get(word)?.weight ?? 0)) {
          profile.set(word, { weight, kind, source: v.name, lv1: v.lv1, liked: s.liked });
        }
      }
    }
  }
  return profile;
}

/**
 * 好みの記録から統計のモデルを作る
 *
 * @param units 好みの記録の単位
 * @param now いまの時刻
 * @param p たたき台の値
 * @param keywords スキした番組と視聴した番組、番組表の文書頻度。省くとキーワードなし
 * @returns モデル
 */
export function buildModel(
  units: readonly RecUnit[],
  now: Date,
  p: RecommendParams = RECOMMEND_PARAMS,
  keywords?: { views: readonly RecView[]; index: WordIndex },
): RecModel {
  const stats = new Map<string, Stat>();
  const seriesUnits = new Map<string, RecUnit[]>();
  let totalN = 0;
  let totalW = 0;
  let seenUnits = 0;
  for (const unit of units) {
    const n = decay(now.getTime() - unit.offeredAt.getTime(), p.halfLifeDays);
    const y = unitResponse(unit, now, p);
    const liked = isLiked(unit);
    totalN += n;
    totalW += y;
    if (y > 0) {
      seenUnits += 1;
      if (unit.key.startsWith('series:')) {
        seriesUnits.set(unit.groupKey, [...(seriesUnits.get(unit.groupKey) ?? []), unit]);
      }
    }
    for (const key of valueKeys(unit)) {
      const s = stats.get(key) ?? { n: 0, w: 0, units: 0, liked: 0 };
      s.n += n;
      s.w += y;
      if (y > 0) s.units += 1;
      if (liked) s.liked += 1;
      stats.set(key, s);
    }
  }
  const profile = keywords === undefined ? null : buildProfile(keywords.views, keywords.index, p);
  return {
    stats,
    units: new Map(units.map((u) => [u.key, u])),
    seriesUnits,
    keywords:
      keywords === undefined || profile === null || profile.size === 0
        ? null
        : { profile, index: keywords.index },
    now,
    p0: totalN > 0 ? totalW / totalN : 0,
    totalN,
    totalW,
    seenUnits,
  };
}

/**
 * 値の「見た量÷期待した量」（期待した量＝見られた量×全体の割合）。両方に擬似の数aを足すので、記録が少ないと1倍に寄る。
 * 1回の視聴で跳ねず、見ない値が深く沈まない
 *
 * @param model モデル
 * @param key 値のキー
 * @param a 擬似の数
 * @param priorLift 寄せる先の倍率（中分類は、大分類の倍率に寄せる）
 * @returns 倍率
 */
function lift(model: RecModel, key: string, a: number, priorLift = 1): number {
  const s = model.stats.get(key);
  return ((s?.w ?? 0) + a * priorLift) / ((s?.n ?? 0) * model.p0 + a);
}

/**
 * 項（倍率の対数）。負の側には下限を付ける
 *
 * @param l 倍率
 * @param p たたき台の値
 * @returns 項
 */
const termOf = (l: number, p: RecommendParams): number => Math.max(Math.log(l), p.termFloor);

/* ---------- 点の付け方 ---------- */

/** 理由の種類 */
export type RecReasonKind =
  | 'genre'
  | 'keyword'
  | 'channel'
  | 'timeband'
  | 'series'
  | 'new'
  | 'special'
  | 'movie'
  | 'kept'
  | 'liked'
  | 'explore'
  | 'other';

/** 点の内訳の1項 */
export interface Contribution {
  /** 材料の種類 */
  kind:
    | 'genre'
    | 'keyword'
    | 'channel'
    | 'timeband'
    | 'series'
    | 'new'
    | 'fresh'
    | 'special'
    | 'movie'
    | 'rerun'
    | 'kept'
    | 'ignored';
  /** 内訳に出す語（ジャンル名、一致した言葉など） */
  label: string;
  /** 重みをかけたあとの点 */
  value: number;
  /** 理由の1行にするときの文。なければ（証拠が足りない・理由にしない材料）理由に選ばない */
  reasonText?: string;
  /** 理由にしたときの種類。省くとkind（スキによる理由はliked） */
  reasonKind?: RecReasonKind;
}

/** 点を付けた候補 */
export interface RecItem {
  /** 候補 */
  candidate: RecCandidate;
  /** 点の合計 */
  score: number;
  /** このMiruneの記録によらない材料のみの点（探索の選び方に使う） */
  prior: number;
  contributions: Contribution[];
  /** 理由の1行（「。」なし） */
  reason: string;
  /** 理由の種類 */
  reasonKind: RecReasonKind;
  /** 探索で選んだ番組か */
  explore: boolean;
}

/**
 * ジャンルの名前（理由に書く形）
 *
 * @param g ジャンル
 * @returns 大分類と中分類の名前。名前がなければnull
 */
function genreWords(g: RecGenre): { major: string; minor: string | null } | null {
  const label = genreLabel(g);
  if (label === null) return null;
  return { major: label.major, minor: label.minor === 'その他' ? null : label.minor };
}

/** 名前の回の記号（第N話・#N・（N）・予習復習・セレクション・全N話）。つくと、特別番組ではなく連続ものの1回 */
const EPISODE_MARK =
  /第[0-9０-９一二三四五六七八九十]+[話回夜]|#[0-9]|＃[0-9]|\([0-9]+\)|（[0-9０-９]+）|予習復習|セレクション|全[0-9]+話/u;
const MOVIE_MARK = /\[映\]|\u{1F219}/u;

/**
 * このMiruneの記録によらない材料（新番組・新しさ・特別番組・映画・再放送）の項
 *
 * @param c 候補
 * @param now いまの時刻
 * @param p たたき台の値
 * @returns 項の並び
 */
function priorContributions(c: RecCandidate, now: Date, p: RecommendParams): Contribution[] {
  const out: Contribution[] = [];
  const marks = recommendMarks(c.name);
  if (marks.isNew) {
    out.push({ kind: 'new', label: '新番組', value: p.priors.newSeries, reasonText: '新番組' });
  }
  // 新しさ：放送から日が浅いほど大きい（理由には書かない。ほかに理由がなければ「新しく録画された番組」）
  const ageDays = Math.max(0, now.getTime() - c.startAt.getTime()) / DAY_MS;
  out.push({
    kind: 'fresh',
    label: '新しさ',
    value: p.priors.fresh * 0.5 ** (ageDays / p.priors.freshHalfLifeDays),
  });
  // 特別番組：同じ番組のまとめで回が1つのみ（名前のある番組も1回目からシリーズになるので、シリーズの有無では分けない）。
  // 初回の連続ものは[新]と回の記号で分ける
  const episodes = c.episodes ?? (c.hasSeries ? Number.POSITIVE_INFINITY : 1);
  if (
    episodes <= 1 &&
    c.durationMs >= 60 * 60_000 &&
    !marks.isNew &&
    !EPISODE_MARK.test(displayName(c.name))
  ) {
    out.push({
      kind: 'special',
      label: '特別番組',
      value: p.priors.special,
      reasonText: '特別番組',
    });
  }
  if (c.genres.some((g) => g.lv1 === MOVIE_LV1) || MOVIE_MARK.test(c.name.normalize('NFC'))) {
    out.push({ kind: 'movie', label: '映画', value: p.priors.movie, reasonText: '映画' });
  }
  if (marks.isRerun) out.push({ kind: 'rerun', label: '再放送', value: p.priors.rerun });
  return out;
}

/**
 * ジャンルの理由の文。スキしたシリーズがあれば「スキした」、証拠（見たシリーズの数）が足りなければ「最近視聴した」、
 * まったくなければなし
 *
 * @param model モデル
 * @param g ジャンル
 * @param p たたき台の値
 * @returns 理由の文とスキによるか。なければundefined
 */
function genreReason(
  model: RecModel,
  g: RecGenre,
  p: RecommendParams,
): { text: string; liked: boolean } | undefined {
  const words = genreWords(g);
  if (words === null) return undefined;
  const s2 = model.stats.get(`g2:${g.lv1}:${g.lv2}`);
  const s1 = model.stats.get(`g1:${g.lv1}`);
  const u2 = s2?.units ?? 0;
  const u1 = s1?.units ?? 0;
  const min = p.reasonMinUnits;
  const plain = (text: string) => ({ text, liked: false });
  if (words.minor !== null && (s2?.liked ?? 0) >= 1) {
    return { text: `スキした${words.minor}と同じジャンル`, liked: true };
  }
  if ((s1?.liked ?? 0) >= 1) return { text: `スキした${words.major}と同じジャンル`, liked: true };
  if (words.minor !== null && u2 >= min) return plain(`よく視聴する${words.minor}と同じジャンル`);
  if (u1 >= min) return plain(`よく視聴する${words.major}と同じジャンル`);
  if (words.minor !== null && u2 >= 1) return plain(`最近視聴した${words.minor}と同じジャンル`);
  if (u1 >= 1) return plain(`最近視聴した${words.major}と同じジャンル`);
  return undefined;
}

/**
 * 候補自身のマーカー（残す・予約。まだ見ていない候補の手応えはマーカーのみ）を、その単位の統計から抜いたモデル。
 * マーカーはkeptの項で数えるので、自分のジャンル・局・時間帯・出演者の見た割合で二重に数えない
 *
 * @param model モデル
 * @param c 候補
 * @param p たたき台の値
 * @returns 抜いたモデル。抜くものがなければmodelそのもの
 */
export function withoutOwnMarks(
  model: RecModel,
  c: RecCandidate,
  p: RecommendParams = RECOMMEND_PARAMS,
): RecModel {
  const unit = model.units.get(c.unitKey);
  if (!unit?.responses.some((r) => r.programId === c.programId)) return model;
  const restUnit = {
    ...unit,
    responses: unit.responses.filter((r) => r.programId !== c.programId),
  };
  const rest = unitResponse(restUnit, model.now, p);
  const dy = unitResponse(unit, model.now, p) - rest;
  if (dy <= 0) return model;
  const gone = rest > 0 ? 0 : 1;
  const goneLiked = isLiked(unit) && !isLiked(restUnit) ? 1 : 0;
  const changed = new Map<string, Stat>();
  for (const key of valueKeys(unit)) {
    const s = model.stats.get(key);
    if (s !== undefined) {
      changed.set(key, { n: s.n, w: s.w - dy, units: s.units - gone, liked: s.liked - goneLiked });
    }
  }
  const totalW = model.totalW - dy;
  return {
    ...model,
    stats: { get: (key) => changed.get(key) ?? model.stats.get(key) },
    totalW,
    p0: model.totalN > 0 ? totalW / model.totalN : 0,
    seenUnits: model.seenUnits - gone,
  };
}

/**
 * 好みによる項（視聴中のシリーズ・ジャンル・局・時間帯）
 *
 * @param full モデル
 * @param c 候補
 * @param p たたき台の値
 * @returns 項の並び
 */
function personalContributions(
  full: RecModel,
  c: RecCandidate,
  p: RecommendParams,
): Contribution[] {
  const out: Contribution[] = [];
  const model = withoutOwnMarks(full, c, p);
  const { p0 } = model;
  if (p0 <= 0) return out;
  const a = p.pseudo;

  // 見ているシリーズの新しい回（シリーズの手応えが大きいほど）。その番組自身の残す・予約は数えない（keptの項で数える）
  // シリーズのない単位には付けない。スキした回のあるシリーズは、理由をスキにする
  const others = c.hasSeries
    ? (model.seriesUnits.get(c.groupKey) ?? []).map((u) => ({
        ...u,
        responses: u.responses.filter((r) => r.programId !== c.programId),
      }))
    : [];
  const y = Math.max(0, ...others.map((u) => unitResponse(u, model.now, p)));
  if (y > 0) {
    const liked = others.some(isLiked);
    out.push({
      kind: 'series',
      label: '視聴中のシリーズ',
      value: p.seriesNext * y,
      ...(liked
        ? { reasonText: 'スキした番組と同じシリーズ', reasonKind: 'liked' as const }
        : { reasonText: '視聴中のシリーズの新しい回' }),
    });
  }

  if (c.genres.length > 0) {
    let sum = 0;
    // 理由に使うのは、1番目のジャンルを先にして、点の正のもの
    let reason: { text: string; liked: boolean; label: string } | null = null;
    for (const g of c.genres) {
      // 中分類は、大分類の倍率に寄せる
      const t = termOf(lift(model, `g2:${g.lv1}:${g.lv2}`, a, lift(model, `g1:${g.lv1}`, a)), p);
      sum += t;
      const found = t > 0 ? genreReason(model, g, p) : undefined;
      if (reason === null && found !== undefined) {
        const words = genreWords(g);
        reason = { ...found, label: words?.minor ?? words?.major ?? '' };
      }
    }
    const head = c.genres[0];
    const first = head === undefined ? null : genreWords(head);
    out.push({
      kind: 'genre',
      label: reason?.label ?? first?.minor ?? first?.major ?? '',
      value: (p.weights.genre * sum) / c.genres.length,
      ...(reason === null
        ? {}
        : { reasonText: reason.text, ...(reason.liked ? { reasonKind: 'liked' as const } : {}) }),
    });
  }

  const evidence = (key: string, text: string): { reasonText?: string } =>
    (model.stats.get(key)?.units ?? 0) >= p.reasonMinUnits ? { reasonText: text } : {};
  const tb = `tb:${timeBandKey(c.startAt)}`;
  out.push({
    kind: 'channel',
    label: c.channelName,
    value: p.weights.channel * termOf(lift(model, `ch:${c.channelId}`, a), p),
    ...evidence(`ch:${c.channelId}`, 'よく視聴する局の番組'),
  });
  out.push({
    kind: 'timeband',
    label: timeBandKey(c.startAt),
    value: p.weights.timeband * termOf(lift(model, tb, a), p),
    ...evidence(tb, 'よく視聴する時間帯の番組'),
  });
  return out;
}

/**
 * キーワードの項：候補の言葉のうち、好みの言葉と一致したもの。題名の言葉は候補の題名に、出演者は候補の出演者に、説明の言葉は
 * 候補の説明か題名に（元の番組と同じ大分類のときのみ）照らす。点は、重みの上位3つの合計 ÷ 10。
 * 説明の言葉が1つだけ当たったときは点にしない（題名か出演者なら1つでよい）。理由は、いちばん重い一致から作る
 *
 * @param model モデル
 * @param c 候補
 * @param p たたき台の値
 * @returns 項。一致がなければnull
 */
function keywordContribution(
  model: RecModel,
  c: RecCandidate,
  p: RecommendParams,
): Contribution | null {
  const kw = model.keywords;
  if (kw === null) return null;
  const lv1 = primaryLv1(c.genres);
  const hits: (ProfileWord & { word: string })[] = [];
  for (const [word, kind] of c.words) {
    const src = kw.profile.get(word);
    if (src === undefined || !wordUsable(kw.index, word, c.channelId)) continue;
    if (src.kind === 'title' && kind !== 'title') continue;
    if (src.kind === 'person' && kind !== 'person') continue;
    if (src.kind === 'body' && (kind === 'person' || src.lv1 !== lv1)) continue;
    hits.push({ ...src, word });
  }
  hits.sort((a, b) => b.weight - a.weight || a.word.localeCompare(b.word));
  const top = hits[0];
  if (top === undefined || (hits.length < 2 && top.kind === 'body')) return null;
  const verb = top.liked ? 'スキした' : '視聴した';
  const label = wordLabel(top.word);
  return {
    kind: 'keyword',
    label,
    value: hits.slice(0, p.keyword.topHits).reduce((a, h) => a + h.weight, 0) / p.keyword.divisor,
    reasonText:
      top.kind === 'person'
        ? `${verb}『${top.source}』と同じ出演者：${label}`
        : `${verb}『${top.source}』と同じ言葉：${label}`,
    reasonKind: top.liked ? 'liked' : 'keyword',
  };
}

/** 理由に書く項の最小の値 */
const REASON_MIN_VALUE = 0.05;

/**
 * 理由の1行。点にいちばん効いた材料から作る（文のあるもののみ）。局・時間帯は、ほかに理由がないときのみ
 *
 * @param contributions 点の内訳
 * @returns 理由の文と種類
 */
export function pickReason(contributions: readonly Contribution[]): {
  text: string;
  kind: RecReasonKind;
} {
  const other = { text: '新しく録画された番組', kind: 'other' } as const;
  // 合計が正でない番組には、効いた材料があっても理由を付けない
  if (contributions.reduce((a, x) => a + x.value, 0) <= 0) return other;
  // ごく小さい項（局・時間帯の数％など）は選ばれた理由と言えないので、理由にしない
  const usable = contributions.filter(
    (x) => x.value >= REASON_MIN_VALUE && x.reasonText !== undefined,
  );
  const strong = usable.filter((x) => x.kind !== 'channel' && x.kind !== 'timeband');
  const pool = strong.length > 0 ? strong : usable;
  const top = pool.reduce<Contribution | null>(
    (a, b) => (a === null || b.value > a.value ? b : a),
    null,
  );
  if (top?.reasonText === undefined) return other;
  return { text: top.reasonText, kind: top.reasonKind ?? (top.kind as RecReasonKind) };
}

/**
 * 候補に点を付ける
 *
 * @param model モデル
 * @param c 候補
 * @param personal 好みによる項を足すか
 * @param p たたき台の値
 * @returns 点を付けた候補
 */
export function scoreCandidate(
  model: RecModel,
  c: RecCandidate,
  personal: boolean,
  p: RecommendParams = RECOMMEND_PARAMS,
): RecItem {
  const priors = priorContributions(c, model.now, p);
  const contributions = [...priors];
  if (personal) contributions.push(...personalContributions(model, c, p));
  const keyword = keywordContribution(model, c, p);
  if (keyword !== null) contributions.push(keyword);
  if (c.kept || c.reserved) {
    const label = c.reserved ? '予約して録画した番組' : '残した番組';
    contributions.push({ kind: 'kept', label, value: p.keptBonus, reasonText: label });
  }
  // 見せても開かれない番組は下げる（予約・残した番組も含む）
  const shown = c.ignoredDays ?? 0;
  if (shown >= p.ignored.afterDays) {
    contributions.push({
      kind: 'ignored',
      label: `${shown}日出て開かれなかった`,
      value: -Math.min(p.ignored.max, p.ignored.perDay * (shown - p.ignored.afterDays + 1)),
    });
  }
  const reason = pickReason(contributions);
  return {
    candidate: c,
    score: contributions.reduce((a, x) => a + x.value, 0),
    prior: priors.reduce((a, x) => a + x.value, 0),
    contributions,
    reason: reason.text,
    reasonKind: reason.kind,
    explore: false,
  };
}

/**
 * 同点のときの並び：ゴールデンの時間帯、長い番組、新しい番組の順
 *
 * @param a 候補
 * @param b 比べる候補
 * @returns 比較の結果（負ならaが先）
 */
function tieBreak(a: RecItem, b: RecItem): number {
  const prime = (i: RecItem) => (timeBandKey(i.candidate.startAt).endsWith(':prime') ? 1 : 0);
  return (
    prime(b) - prime(a) ||
    b.candidate.durationMs - a.candidate.durationMs ||
    b.candidate.startAt.getTime() - a.candidate.startAt.getTime() ||
    a.candidate.programId - b.candidate.programId
  );
}

/**
 * 点の高い順（同点は{@link tieBreak}）
 *
 * @param a 候補
 * @param b 比べる候補
 * @returns 比較の結果（負ならaが先）
 */
const byScore = (a: RecItem, b: RecItem): number =>
  Math.abs(a.score - b.score) > 1e-9 ? b.score - a.score : tieBreak(a, b);

/**
 * おすすめに出たのに開かれなかった日数を、まとめのキー（局と正規化名、なければ単位のキー）ごとに数える。おすすめから開いた
 * 再生があれば、その日までの日は数えない。回ごとではなく番組ごとなので、毎日の帯番組にも積もり、週1の番組も回が替わって戻らない
 *
 * @param shown おすすめに出した記録（キーと日付）
 * @param opened おすすめから開いた記録（キーと日付）
 * @returns キーごとの、開かれなかった日数
 */
export function countIgnoredDays(
  shown: readonly { key: string; day: string }[],
  opened: readonly { key: string; day: string }[],
): Map<string, number> {
  const lastOpened = new Map<string, string>();
  for (const o of opened) {
    const cur = lastOpened.get(o.key);
    if (cur === undefined || o.day > cur) lastOpened.set(o.key, o.day);
  }
  const days = new Map<string, Set<string>>();
  for (const s of shown) {
    const after = lastOpened.get(s.key);
    if (after !== undefined && s.day <= after) continue;
    days.set(s.key, (days.get(s.key) ?? new Set()).add(s.day));
  }
  return new Map([...days].map(([key, set]) => [key, set.size]));
}

/* ---------- 候補 ---------- */

/**
 * 候補にする番組を選ぶ。名前のない番組、短い番組、外す番組（「よく視聴するシリーズ」に出るもの、「おすすめに出さない」。
 * 単位のキーか同じ番組のまとめのキーで渡す）を外し、同じ番組のまとめごとに1本にする。
 * まだ視聴していない番組は、再生できる最も新しい回。視聴した回のある番組は、最後に視聴した回より新しい、
 * まだ視聴していない最も古い回（連続ものの続き）。なければその番組は出さない
 *
 * @param candidates 候補
 * @param excludeKeys 外す番組のキー
 * @param p たたき台の値
 * @returns 選んだ候補
 */
export function selectCandidates(
  candidates: readonly RecCandidate[],
  excludeKeys: ReadonlySet<string> = new Set(),
  p: RecommendParams = RECOMMEND_PARAMS,
): RecCandidate[] {
  const byShow = new Map<string, RecCandidate>();
  for (const c of candidates) {
    if (c.watched || c.durationMs < p.minDurationMs) continue;
    if (excludeKeys.has(c.unitKey) || excludeKeys.has(c.groupKey) || displayName(c.name) === '') {
      continue;
    }
    const after = c.watchedThrough;
    if (after !== undefined && c.startAt.getTime() <= after.getTime()) continue;
    const cur = byShow.get(c.groupKey);
    const better =
      cur === undefined ||
      (after === undefined
        ? c.startAt.getTime() > cur.startAt.getTime() ||
          (c.startAt.getTime() === cur.startAt.getTime() && c.programId > cur.programId)
        : c.startAt.getTime() < cur.startAt.getTime() ||
          (c.startAt.getTime() === cur.startAt.getTime() && c.programId < cur.programId));
    if (better) byShow.set(c.groupKey, c);
  }
  return [...byShow.values()];
}

/* ---------- 多様さと探索 ---------- */

/**
 * 貪欲に1本ずつ選ぶ（上位diversifyTop本まで。それより下は点の順のまま）。すでに選んだ（直前のtopSize本の）番組と
 * 同じ大分類・同じ局が重なるたびに、点（正）に割合をかけて弱め、0点にも効くよう引き算も足す
 * （点の差が大きければ順は逆転しない）。点の合計が負の番組は、正の番組を出し尽くしてから並べる
 * （負の番組は重なりの割合で割り、重なるほど後ろへ）
 *
 * @param sorted 点の順に並べた候補
 * @param p たたき台の値
 * @returns 選び直した並び
 */
export function diversify(
  sorted: readonly RecItem[],
  p: RecommendParams = RECOMMEND_PARAMS,
): RecItem[] {
  const rest = [...sorted];
  const out: RecItem[] = [];
  const adjusted = (item: RecItem): number => {
    const lv1 = primaryLv1(item.candidate.genres);
    let factor = 1;
    for (const o of out.slice(-p.topSize)) {
      if (lv1 >= 0 && primaryLv1(o.candidate.genres) === lv1) factor *= p.repeatFactorSameMajor;
      if (o.candidate.channelId === item.candidate.channelId) factor *= p.repeatFactorSameChannel;
    }
    const base = item.score >= 0 ? item.score * factor : item.score / factor;
    return base - (1 - factor) * p.diversityFloor;
  };
  while (rest.length > 0 && out.length < p.diversifyTop) {
    const hasPositive = rest.some((i) => i.score >= 0);
    let best = -1;
    let bestScore = -Infinity;
    rest.forEach((item, i) => {
      if (hasPositive && item.score < 0) return;
      const score = adjusted(item);
      if (score > bestScore) {
        best = i;
        bestScore = score;
      }
    });
    const [pick] = rest.splice(best, 1);
    if (pick !== undefined) out.push(pick);
  }
  return [...out, ...rest];
}

/**
 * 探索の1本を選ぶ（上位5本の5本目に入れる）。「記録が少なく不確かな」大分類（見られた量が全体のexploreMaxShare未満で、
 * このMiruneがほとんど見ていない）の中で、このMiruneの記録によらない材料の点が高く、同点ならゴールデン・長い・新しい番組。
 * 大量に録られて一度も見ていない大分類（見ないと分かっているもの）は対象にしない。excludeは、すでに上位にある番組。
 * 大分類の選び方は日（日本時間）ごとに決まり、開くたびに入れ替わらない。理由にそう書く
 *
 * @param items 点を付けた候補
 * @param model モデル
 * @param day 選び方を決める日（日本時間）
 * @param exclude すでに上位にある番組の番号
 * @param p たたき台の値
 * @returns 探索の1本。対象がなければnull
 */
export function pickExplore(
  items: readonly RecItem[],
  model: RecModel,
  day: string,
  exclude: ReadonlySet<number> = new Set(),
  p: RecommendParams = RECOMMEND_PARAMS,
): RecItem | null {
  const byMajor = new Map<number, RecItem[]>();
  for (const item of items) {
    const lv1 = primaryLv1(item.candidate.genres);
    if (lv1 < 0 || exclude.has(item.candidate.programId)) continue;
    // 出ても開かれず減点の付いた番組は、探索でも選び直さない
    if ((item.candidate.ignoredDays ?? 0) >= p.ignored.afterDays) continue;
    const s = model.stats.get(`g1:${lv1}`);
    const uncertain = (s?.n ?? 0) < p.exploreMaxShare * model.totalN;
    if (!uncertain || (s?.w ?? 0) >= p.exploreMaxWatched) continue;
    byMajor.set(lv1, [...(byMajor.get(lv1) ?? []), item]);
  }
  const major = [...byMajor.keys()].sort(
    (a, b) => hashString(`${day}:${a}`) - hashString(`${day}:${b}`) || a - b,
  )[0];
  if (major === undefined) return null;
  const chosen = (byMajor.get(major) ?? []).reduce((a, b) =>
    b.prior !== a.prior ? (b.prior > a.prior ? b : a) : tieBreak(b, a) < 0 ? b : a,
  );
  return {
    ...chosen,
    explore: true,
    reasonKind: 'explore',
    reason: 'ふだん視聴しないジャンルから',
  };
}

/* ---------- おすすめ ---------- */

/** {@link recommend}に渡す値 */
export interface RecommendInput {
  /** 好みの記録の単位 */
  units: readonly RecUnit[];
  /** 候補の番組 */
  candidates: readonly RecCandidate[];
  /** いまの時刻 */
  now: Date;
  /** 探索の選び方を決める日（日本時間）。省くとnowの日 */
  day?: string;
  /** スキした番組と視聴した番組。キーワードの元と、「よく視聴するシリーズ」の元。省くとキーワードも「よく視聴するシリーズ」もなし */
  views?: readonly RecView[];
  /** 番組表の文書頻度（言葉の足切りと重み）。省くとキーワードなし */
  index?: WordIndex;
  /** 毎日のニュースと通販の番組を、「よく視聴するシリーズ」から外す（候補からは呼ぶ側が外す）。省くとfalse */
  hideRoutine?: boolean;
  /** 外す番組（単位のキーか、同じ番組のまとめのキー。「おすすめに出さない」）。「よく視聴するシリーズ」のまとめは自動で外す */
  excludeKeys?: ReadonlySet<string>;
}

/** {@link recommend}の結果 */
export interface RecommendResult {
  /** おすすめの並び */
  items: RecItem[];
  /** 見たシリーズが足りているか（falseなら画面に注記を出し、探索もしない）。点の付け方は変わらない */
  personal: boolean;
  /** 少しでも見たシリーズの数 */
  seenUnits: number;
  /** 候補にした番組の数 */
  candidateCount: number;
  /** 「よく視聴するシリーズ」（視聴した回の多い順） */
  frequent: FrequentShow[];
}

/**
 * おすすめの並びを作る
 *
 * @param input 好みの記録、候補など
 * @param p たたき台の値
 * @returns おすすめの並びと「よく視聴するシリーズ」
 */
export function recommend(
  input: RecommendInput,
  p: RecommendParams = RECOMMEND_PARAMS,
): RecommendResult {
  const views = input.views ?? [];
  const model = buildModel(
    input.units,
    input.now,
    p,
    input.index === undefined ? undefined : { views, index: input.index },
  );
  const personal = model.seenUnits >= p.minSeenUnits && model.p0 > 0;
  const frequent = frequentShows(views, input.now, input.hideRoutine ?? false, p);
  const exclude = new Set([...(input.excludeKeys ?? []), ...frequent.map((s) => s.groupKey)]);
  const candidates = selectCandidates(input.candidates, exclude, p);
  const scored = candidates.map((c) => scoreCandidate(model, c, model.p0 > 0, p)).sort(byScore);
  const ordered = diversify(scored, p);
  // 探索は、上位4本にすでにある番組を選ばず、5本目に入れる
  const top = new Set(ordered.slice(0, p.topSize - 1).map((i) => i.candidate.programId));
  const explored = personal
    ? pickExplore(scored, model, input.day ?? jstDay(input.now), top, p)
    : null;
  const items =
    explored === null
      ? ordered
      : ordered.filter((i) => i.candidate.programId !== explored.candidate.programId);
  if (explored !== null) items.splice(Math.min(p.topSize - 1, items.length), 0, explored);
  return {
    items,
    personal,
    seenUnits: model.seenUnits,
    candidateCount: candidates.length,
    frequent,
  };
}

/* ---------- 「よく視聴するシリーズ」 ---------- */

/**
 * 1回の再生が「視聴した」か：10分以上か番組の半分以上、または最後まで到達して3割以上。数分の再生は数えない。
 * 「視聴済みにする」は再生ではないので、呼ぶ側が外す
 *
 * @param watchedMs 視聴した長さ（ミリ秒）
 * @param durationMs 番組の長さ（ミリ秒）
 * @param completed 最後まで到達したか
 * @param p たたき台の値
 * @returns 視聴したとみなせればtrue
 */
export function isViewed(
  watchedMs: number,
  durationMs: number,
  completed: boolean,
  p: RecommendParams = RECOMMEND_PARAMS,
): boolean {
  if (durationMs <= 0) return false;
  const share = watchedMs / durationMs;
  return (
    watchedMs >= p.viewed.minMs ||
    share >= p.viewed.share ||
    (completed && share >= p.viewed.completedShare)
  );
}

/** 「よく視聴するシリーズ」の1件 */
export interface FrequentShow {
  /** 同じ番組のまとめのキー */
  groupKey: string;
  /** 視聴した回の数（スキは1回。同じ回は1つ） */
  count: number;
  /** 最後に視聴した日時 */
  lastAt: Date;
  /** 大分類（最後に視聴した回のもの。ジャンルがなければ15） */
  major: number;
  /** 視聴した回のシリーズ（視聴した回の多い順） */
  seriesIds: number[];
}

/**
 * 「よく視聴するシリーズ」：ここ8週間に、同じ番組のまとめの違う回を2回以上視聴したもの。スキは1回視聴したのと同じ重さ
 * （その回を1回と数える）で、スキのみでは出さない（視聴した回が1つ以上）。残す・予約・キャプチャは数えない。
 * 視聴した回の多い順、同じなら最後に視聴した日時の新しい順
 *
 * @param views スキした番組と視聴した番組
 * @param now いまの時刻
 * @param hideRoutine 毎日のニュース・通販の番組を外すか
 * @param p たたき台の値
 * @returns 「よく視聴するシリーズ」
 */
export function frequentShows(
  views: readonly RecView[],
  now: Date,
  hideRoutine: boolean,
  p: RecommendParams = RECOMMEND_PARAMS,
): FrequentShow[] {
  const since = now.getTime() - p.frequentWeeks * 7 * DAY_MS;
  const groups = new Map<string, RecView[]>();
  for (const v of views) {
    if (v.at.getTime() < since || (hideRoutine && v.routine)) continue;
    groups.set(v.groupKey, [...(groups.get(v.groupKey) ?? []), v]);
  }
  const out: FrequentShow[] = [];
  for (const [groupKey, list] of groups) {
    const episodes = new Set(list.map((v) => v.programId));
    if (episodes.size < p.frequentMinEpisodes || !list.some((v) => v.watched)) continue;
    const last = list.reduce((a, b) => (b.at.getTime() > a.at.getTime() ? b : a));
    const bySeries = new Map<number, number>();
    for (const v of list) {
      if (v.seriesId !== null) bySeries.set(v.seriesId, (bySeries.get(v.seriesId) ?? 0) + 1);
    }
    out.push({
      groupKey,
      count: episodes.size,
      lastAt: last.at,
      major: last.lv1 >= 0 ? last.lv1 : 15,
      seriesIds: [...bySeries].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([id]) => id),
    });
  }
  return out.sort(
    (a, b) =>
      b.count - a.count ||
      b.lastAt.getTime() - a.lastAt.getTime() ||
      a.groupKey.localeCompare(b.groupKey),
  );
}
