/**
 * 字幕・音声・テロップの検索（「場面を探す」）。
 *
 * 字幕文1つが1行（`caption_lines`）で、検索語は番組情報の検索と同じNFKC・小文字にそろえ、`norm like`で比べる
 * （`norm`は同じ式の生成列。pg_trgmの索引つき）。
 *
 * CMの区間の字幕は当たりから外す。CM解析（`cm_analyses`）で区間が分かっている録画のみで、
 * 解析のない録画・区間のない録画は、すべての字幕を探す。外し方は、取り出しのときにマーカーを付けるのではなく、問い合わせで
 * 当たった行だけを区間と突き合わせる（`cm_ranges`）。マーカーを持つと、解析が字幕の取り出しのあとに終わる順序と、
 * ロゴの世代が替わったときの選び直しのたびに、マーカーを付け直す仕組みが要るため。突き合わせは当たった録画の区間だけを
 * 作るので、当たりが少ない語では軽い（性能は`search-perf.integration.test.ts`）。
 *
 * @see docs/design/caption-search.md §5
 * @see docs/design/caption-search.md §6
 * @module
 */
import { type SQL, and, eq, gt, inArray, sql } from 'drizzle-orm';
import {
  type CaptionLineSource,
  type Database,
  programMedia,
  recordingCaptions,
  recordings,
} from '@mirune/shared/db';
import {
  KANA_FOLD_FROM,
  KANA_FOLD_TO,
  foldKana,
  needsKanaFold,
  toMediaSeconds,
} from '@mirune/shared/domain';
import { loadProgramTimelines } from './program-timeline';
import { type TextRange, findMatchRanges, likePattern } from './search-query';
import { SCENE_LEAD_SEC, sceneStartSec } from './scene-jump';
import { type VariantKind, type WatchTimeline, effectiveVariant } from './watch-timeline';

export { SCENE_LEAD_SEC, sceneStartSec };

/** 探す場所（`in=`）。番組情報、字幕、音声、テロップ */
export type SearchPlace = 'info' | 'captions' | 'audio' | 'telop';
/** 探す場所の選択 */
export type SearchScope = readonly SearchPlace[];

/** 探す場所のすべて */
export const ALL_PLACES: SearchScope = ['info', 'captions', 'audio', 'telop'];

/** 探す場所が読む行の出どころ（番組情報は行を読まない） */
const PLACE_SOURCES: Record<SearchPlace, CaptionLineSource | null> = {
  info: null,
  captions: 'caption',
  audio: 'audio',
  telop: 'telop',
};

/**
 * `in=`を読む。複数の値（フォームのチェック）は、その場所すべて。読めない値だけ・何もないときはすべて
 *
 * @param raw クエリの`in`の値
 * @returns 探す場所
 */
export function parseSearchScope(raw: string | string[] | undefined): SearchScope {
  const values = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  const picked = ALL_PLACES.filter((place) => values.includes(place));
  return picked.length === 0 ? ALL_PLACES : picked;
}

/**
 * この環境で選べない場所（字幕を取り出すジャンルがない、文字起こしを追加していない、テロップの読み取りが使えない）を外す。
 * 空になれば選べる場所すべてにする
 *
 * @param scope 探す場所
 * @param available 場所ごとに、この環境で選べるか
 * @returns 選べる場所に絞った探す場所
 */
export function restrictScope(
  scope: SearchScope,
  available: { captions: boolean; audio: boolean; telop: boolean },
): SearchScope {
  const allowed = ALL_PLACES.filter((place) => place === 'info' || available[place]);
  const picked = scope.filter((place) => allowed.includes(place));
  return picked.length === 0 ? allowed : picked;
}

/**
 * URLに書く値を作る
 *
 * @param scope 探す場所
 * @returns 値。すべてのときは書かない（null）
 */
export const scopeParams = (scope: SearchScope): string[] | null =>
  scope.length === ALL_PLACES.length ? null : [...scope];

/**
 * 探す場所に、その場所が含まれるか判定する
 *
 * @param scope 探す場所
 * @param place 調べる場所
 * @returns 含まれればtrue
 */
export const scopeIncludes = (scope: SearchScope, place: SearchPlace): boolean =>
  scope.includes(place);

/**
 * 探す場所から、読む行の出どころを決める
 *
 * @param scope 探す場所
 * @returns 読む行の出どころ。空なら字幕の検索はしない
 */
export const scopeSources = (scope: SearchScope): CaptionLineSource[] =>
  scope.flatMap((place) => {
    const source = PLACE_SOURCES[place];
    return source === null ? [] : [source];
  });

/** 1つの番組で開いて出す場面の数の上限（探す語が多い番組が、行を埋めないように） */
export const SCENES_PER_RECORDING = 50;

/** 行の比べる文の列 */
const likeColumn = sql`l.norm`;

/**
 * テロップの行の比べる文。小さいかなを大きいかなにそろえた`norm`。式はマイグレーション0059の索引と同じ
 * （定数はパラメーターにせず、式に書く。そうしないと索引に当たらない）。字幕・音声の行には使わない
 *
 * @see docs/design/transcript-search.md §8.12
 */
const foldedNorm = sql`translate(l.norm, ${sql.raw(`'${KANA_FOLD_FROM}'`)}, ${sql.raw(`'${KANA_FOLD_TO}'`)})`;

/**
 * 1つの語が、行の比べる文（`norm`。テロップの行は`lines0`でそろえてある）に当たる条件を作る。テロップの行は語もそろえる
 *
 * @param term 検索語
 * @returns 条件
 */
const termMatch = (term: string): SQL =>
  sql`case when source = 'telop' then norm like ${likePattern(foldKana(term))} else norm like ${likePattern(term)} end`;

/**
 * 当たった行（`hit`）、CMの区間（`cm_ranges`）、CMを除いた当たり（`vis`）のCTEを作る。`with`のあとに置く。
 *
 * 行の時刻の原点は出どころごと（字幕：`recording_captions`、音声：`recording_transcripts`、テロップ：`recording_telops`）。
 * `cm_ranges`は出どころごとに区間を作る。
 * `cm_ranges`：当たった録画ごとに、再生に使うCM解析を選び（局の使用中のロゴでのdone、なければ最も新しいロゴでのdone。
 * 使用中のロゴで安全側の規則により使わないと決めたときと、局が使用中のロゴを持たないときは選ばない。
 * `pickCmAnalysis`と同じ決まり）、区間を字幕の時刻（字幕の`origin_pts`からのミリ秒）に直す。PTSは33ビットで折り返す。
 *
 * @param terms 検索語
 * @param programWhere 字幕を読む番組の条件（`programs`を無別名で使う）。絞り込みをここに入れて、読む行を減らす
 * @param sources 読む行の出どころ
 * @returns CTEの定義
 */
function hitsWith(
  terms: readonly string[],
  programWhere: SQL | undefined,
  sources: readonly CaptionLineSource[],
): SQL {
  // テロップの行は、そろえた文を語もそろえて探す。出どころごとの条件を、同じテーブルの1つのselectでorにする。
  // 3文字以上の語では、字幕・音声は`norm`の索引、テロップは0059の部分索引を、BitmapOrで合わせて使う。
  // union allで2つのselectに分けると、局・日付や1番組の絞り込みで録画から行を引く計画（録画のIDの索引）が使えなくなり、全件を何度も読む
  const anyTerm = (column: SQL, fold: boolean) =>
    sql.join(
      terms.map((term) => sql`${column} like ${likePattern(fold ? foldKana(term) : term)}`),
      sql` or `,
    );
  // そろえる対象のかなを含まない語は、テロップの行も元の`norm`で探せる（そろえても同じ行に当たる）。語がすべてそうなら、
  // 出どころを分けず、全体で1つの条件にする（2文字の語でそろえる式を全行に当てない。字幕・音声のみのときと同じ計画になる）
  const telop = sources.includes('telop');
  const foldTelop = telop && terms.some(needsKanaFold);
  const plain = sources.filter((source) => source !== 'telop' || !foldTelop);
  const plainList = sql.join(
    plain.map((source) => sql`${source}`),
    sql`, `,
  );
  const conditions: SQL[] = [];
  if (plain.length > 0)
    conditions.push(sql`(l.source in (${plainList}) and (${anyTerm(likeColumn, false)}))`);
  if (foldTelop) {
    const perTerm = sql.join(
      terms.map((term) =>
        needsKanaFold(term)
          ? sql`${foldedNorm} like ${likePattern(foldKana(term))}`
          : sql`${likeColumn} like ${likePattern(term)}`,
      ),
      sql` or `,
    );
    conditions.push(sql`(l.source = 'telop' and (${perTerm}))`);
  }
  // すべての語が3文字以上なら、語に当たる行を先に索引で絞る（materialized）。絞り込み（局・日付）を先にすると、
  // 計画が録画ごとに全行を読む形（正規化つきで約2.6秒）になることがあるため。2文字以下の語が混じると索引が効かないので、
  // 計画に任せる（絞り込みが強ければ、番組を絞ってから読むほうが速い）
  const indexed = terms.every((term) => Array.from(term).length >= 3);
  return sql`
    lines0 as ${indexed ? sql`materialized` : sql`not materialized`} (
      select l.id, l.recording_id, l.source, l.start_ms, l.text,
        case when l.source = 'telop' then ${foldedNorm} else l.norm end as norm
      from caption_lines l where ${sql.join(conditions, sql` or `)}
    ),
    hit as (
      select l.id, l.recording_id, l.source, l.start_ms, l.text, l.norm, r.program_id
      from lines0 l
      join recordings r on r.id = l.recording_id
      join programs on programs.id = r.program_id
      where ${programWhere ?? sql`true`}
    ),
    cm_pick as (
      select distinct on (a.recording_id)
        a.recording_id, a.origin_pts as cm_origin, a.segments,
        rc.origin_pts as caption_origin, rt.origin_pts as audio_origin, rl.origin_pts as telop_origin
      from cm_analyses a
      join cm_logos g on g.id = a.logo_id
      join recordings r on r.id = a.recording_id
      join programs pr on pr.id = r.program_id
      left join recording_captions rc on rc.recording_id = a.recording_id
      left join recording_transcripts rt on rt.recording_id = a.recording_id
      left join recording_telops rl on rl.recording_id = a.recording_id
      where a.recording_id in (select recording_id from hit)
        and a.status = 'done' and a.origin_pts is not null
        and (rc.origin_pts is not null or rt.origin_pts is not null or rl.origin_pts is not null)
        and jsonb_typeof(a.segments) = 'array'
        and g.channel_id = pr.channel_id
        and exists (select 1 from cm_logos ga where ga.channel_id = pr.channel_id and ga.status = 'active')
        and (g.status = 'active' or not exists (
          select 1 from cm_analyses a2 join cm_logos g2 on g2.id = a2.logo_id
          where a2.recording_id = a.recording_id and g2.channel_id = pr.channel_id and g2.status = 'active'
            and a2.status = 'skipped' and a2.skip_reason in ('logo_absent', 'implausible')
        ))
      order by a.recording_id, (g.status = 'active') desc, g.version desc
    ),
    cm_ranges as (
      select c.recording_id, o.source,
        (seg->>'startMs')::float8 - d.diff / 90.0 as s_ms,
        (seg->>'endMs')::float8 - d.diff / 90.0 as e_ms
      from cm_pick c
      cross join lateral (values ('caption', c.caption_origin), ('audio', c.audio_origin), ('telop', c.telop_origin)) o(source, origin_pts)
      cross join lateral (
        select (case when m >= 4294967296 then m - 8589934592 else m end)::float8 as diff
        from (select mod(mod(o.origin_pts - c.cm_origin, 8589934592) + 8589934592, 8589934592) as m) t
      ) d
      cross join lateral jsonb_array_elements(c.segments) seg
      where o.origin_pts is not null
    ),
    vis as (
      select h.* from hit h
      where not exists (
        select 1 from cm_ranges x
        where x.recording_id = h.recording_id and x.source = h.source and h.start_ms >= x.s_ms and h.start_ms < x.e_ms
      )
    )`;
}

/**
 * 語ごとの「その行が含む」の条件を作る（`vis`の`text`に当てる）
 *
 * @param terms 検索語
 * @returns 語ごとの条件
 */
const termFlags = (terms: readonly string[]): SQL[] =>
  terms.map((term) => sql`bool_or(${termMatch(term)})`);

/**
 * 字幕で当たる番組のIDを返すSQLを作る。すべての語が、その番組の字幕（CMの区間を除く）のどれかの行に入っている
 * （語ごとに別の行でよい）。`programs.id in (…)`に入れる
 *
 * @param terms 検索語
 * @param programWhere 絞り込み（`programs`を無別名で使う）
 * @param sources 読む行の出どころ
 * @returns 番組のIDを返すSQL
 */
export function captionProgramIdsSql(
  terms: readonly string[],
  programWhere: SQL | undefined,
  sources: readonly CaptionLineSource[],
): SQL {
  return sql`with ${hitsWith(terms, programWhere, sources)}
    select program_id from vis group by program_id
    having ${sql.join(termFlags(terms), sql` and `)}`;
}

/**
 * 結果の番組すべての、字幕・音声・テロップの場面の数を数える。番組情報で当たった番組（`infoMatch`があるとき）も、場面に語のどれかがあれば数える
 *
 * @param db DBの接続
 * @param terms 検索語
 * @param programWhere 絞り込み（`programs`を無別名で使う）
 * @param sources 読む行の出どころ
 * @param infoMatch 番組情報で当たる条件。なければundefined
 * @returns 場面の数の合計と、音声・テロップの数
 */
export async function sceneTotal(
  db: Database,
  terms: readonly string[],
  programWhere: SQL | undefined,
  sources: readonly CaptionLineSource[],
  infoMatch: SQL | undefined,
): Promise<{ total: number; audio: number; telop: number }> {
  const perProgram = sql.join(
    terms.map((term, i) => sql`bool_or(${termMatch(term)}) as ${sql.raw(`f${i}`)}`),
    sql`, `,
  );
  const all = sql.join(
    terms.map((_, i) => sql.raw(`cap.f${i}`)),
    sql` and `,
  );
  const result = await db.execute<{ n: number; audio: number; telop: number }>(sql`
    with ${hitsWith(terms, programWhere, sources)},
    cap as (
      select program_id, count(*)::int as n, (count(*) filter (where source = 'audio'))::int as na,
        (count(*) filter (where source = 'telop'))::int as nt, ${perProgram}
      from vis group by program_id
    )
    select coalesce(sum(cap.n), 0)::int as n, coalesce(sum(cap.na), 0)::int as audio,
      coalesce(sum(cap.nt), 0)::int as telop
    from cap join programs on programs.id = cap.program_id
    where ${infoMatch !== undefined ? sql`(${all}) or ${infoMatch}` : all}
  `);
  return { total: result[0]?.n ?? 0, audio: result[0]?.audio ?? 0, telop: result[0]?.telop ?? 0 };
}

/** 画面に出す場面1つ */
export interface SceneHit {
  /** 出どころ。字幕の行はラベルなし、音声は「音声から」、テロップは「テロップから」のラベル（`search-messages.ts`） */
  source: CaptionLineSource;
  /** 番組のタイムライン上の秒（`docs/design/split-recordings.md`）。行に出す時刻はこれ（3秒手前に直す前） */
  lineSec: number;
  /** 場面の文 */
  text: string;
  /** 字幕の文の中で、検索語に当たる範囲 */
  ranges: TextRange[];
}

/**
 * 字幕の行の、タイムライン上の秒を求める。録画の秒 = `start_ms` ÷ 1000 ＋ wrap33(`origin_pts` − 実体の`play_origin_pts`) ÷ 90000
 * （実体は、その録画で再生する映像。`wanted`〔既定はDR〕が残っていればそれ）、タイムライン上の秒 = 録画の秒 − `trimHeadSec` ＋ `startSec`。
 * 実体の再生の原点が分からなければ差は0
 *
 * @param timeline 番組のタイムライン
 * @param line 字幕の行（録画のID、開始時刻〔ミリ秒〕、原点のPTS）
 * @param playOriginOf 実体のIDから再生の原点のPTSを引く関数
 * @param wanted 再生する映像の種類
 * @returns タイムライン上の秒。タイムラインに入らない録画の行、前の録画と重なって切られた頭の行、録画の終わりより後の行はnull
 * @see docs/design/caption-search.md §6.1
 */
export function sceneLineSec(
  timeline: WatchTimeline,
  line: { recordingId: number; startMs: number; originPts: number | null },
  playOriginOf: (mediaId: number) => number | null,
  wanted: VariantKind = 'broadcast',
): number | null {
  const part = timeline.parts.find((p) => p.key === `recording/${line.recordingId}`);
  if (part === undefined) return null;
  const variant = effectiveVariant(part, wanted);
  const media = variant === null ? null : part[variant];
  if (media === null) return null;
  const recSec =
    line.originPts === null
      ? line.startMs / 1000
      : toMediaSeconds(line.startMs, line.originPts, playOriginOf(media.mediaId));
  // 頭の少し手前（原点の差）は頭に寄せる。前の録画との重なりで切った部分は出さない
  const sec = Math.max(0, recSec);
  if (sec < part.trimHeadSec) return null;
  const lineSec = part.startSec + sec - part.trimHeadSec;
  return lineSec < part.startSec + part.durationSec ? lineSec : null;
}

/**
 * タイムラインの実体（DRと変換済み）ごとの再生の原点のPTSを読む（{@link sceneLineSec}の`playOriginOf`に使う）
 *
 * @param db DBの接続
 * @param timelines 番組のタイムライン
 * @returns 実体のIDから再生の原点のPTSへの対応
 */
export async function loadPlayOrigins(
  db: Database,
  timelines: readonly WatchTimeline[],
): Promise<Map<number, number | null>> {
  const mediaIds = timelines.flatMap((t) =>
    t.parts.flatMap((p) =>
      [p.broadcast?.mediaId, p.converted?.mediaId].filter((m) => m !== undefined),
    ),
  );
  const playOrigins = new Map<number, number | null>();
  if (mediaIds.length === 0) return playOrigins;
  const origins = await db
    .select({ id: programMedia.id, origin: programMedia.playOriginPts })
    .from(programMedia)
    .where(inArray(programMedia.id, mediaIds));
  for (const row of origins) playOrigins.set(row.id, row.origin);
  return playOrigins;
}

/** 出どころごとの数（番組のラベル「字幕 N場面」「音声 N場面」「テロップ N場面」に使う） */
export type SourceCounts = Record<CaptionLineSource, number>;

/** 番組の場面。`count`・`counts`は、出さなかった行も含めた数 */
export interface ProgramScenes {
  /** 出す場面（タイムライン上の秒の順） */
  scenes: SceneHit[];
  /** 場面の数 */
  count: number;
  /** 出どころごとの場面の数 */
  counts: SourceCounts;
}

/** 場面を読む問い合わせの1行 */
interface SceneRow extends Record<string, unknown> {
  program_id: number | string;
  recording_id: number | string;
  source: CaptionLineSource;
  start_ms: number;
  text: string;
  origin_pts: number | string | null;
  total: number;
}

/**
 * 表示する番組（ページの20件まで）の場面を読む。語のどれかを含む字幕文・音声の区間（CMの区間を除く）を、字幕と音声を合わせて
 * タイムライン上の秒の順に並べる。場面は1録画につき`perRecording`（既定50）まで読む。番組ごとの場面の数（`count`、出どころ別は`counts`）は、
 * 読めなかった行も含めた数
 *
 * @param db DBの接続
 * @param terms 検索語
 * @param programIds 表示する番組のID
 * @param sources 読む行の出どころ
 * @param perRecording 1録画につき読む場面の上限
 * @returns 番組のIDから場面への対応。場面がない番組は含まない
 */
export async function loadScenes(
  db: Database,
  terms: readonly string[],
  programIds: readonly number[],
  sources: readonly CaptionLineSource[],
  perRecording: number = SCENES_PER_RECORDING,
): Promise<Map<number, ProgramScenes>> {
  const result = new Map<number, ProgramScenes>();
  if (programIds.length === 0 || terms.length === 0 || sources.length === 0) return result;
  const ids = sql.join(
    programIds.map((id) => sql`${id}`),
    sql`, `,
  );
  const rows = await db.execute<SceneRow>(sql`
    with ${hitsWith(terms, sql`programs.id in (${ids})`, sources)}
    select v.program_id, v.recording_id, v.source, v.start_ms, v.text,
      case v.source when 'caption' then rc.origin_pts when 'audio' then rt.origin_pts when 'telop' then rl.origin_pts end as origin_pts, v.total
    from (
      select vis.*,
        row_number() over (partition by recording_id order by start_ms, id) as rn,
        count(*) over (partition by recording_id, source)::int as total
      from vis
    ) v
    left join recording_captions rc on rc.recording_id = v.recording_id
    left join recording_transcripts rt on rt.recording_id = v.recording_id
    left join recording_telops rl on rl.recording_id = v.recording_id
    where v.rn <= ${perRecording}
    order by v.program_id, v.recording_id, v.start_ms, v.id
  `);
  if (rows.length === 0) return result;

  const timelines = await loadProgramTimelines(db, [
    ...new Set(rows.map((r) => Number(r.program_id))),
  ]);
  const playOrigins = await loadPlayOrigins(db, [...timelines.values()]);

  const counted = new Set<string>();
  for (const row of rows) {
    const programId = Number(row.program_id);
    const recordingId = Number(row.recording_id);
    const timeline = timelines.get(programId);
    if (timeline === undefined) continue;
    const entry = result.get(programId) ?? {
      scenes: [],
      count: 0,
      counts: { caption: 0, audio: 0, telop: 0 },
    };
    result.set(programId, entry);
    // 録画・出どころごとの数は1回だけ足す（読んだ行は50まで。それより多ければ、その数を使う）
    const key = `${recordingId}:${row.source}`;
    if (!counted.has(key)) {
      counted.add(key);
      entry.count += row.total;
      entry.counts[row.source] += row.total;
    }
    const lineSec = sceneLineSec(
      timeline,
      {
        recordingId,
        startMs: row.start_ms,
        originPts: row.origin_pts === null ? null : Number(row.origin_pts),
      },
      (mediaId) => playOrigins.get(mediaId) ?? null,
    );
    if (lineSec === null) {
      entry.count -= 1;
      entry.counts[row.source] -= 1;
      continue;
    }
    entry.scenes.push({
      source: row.source,
      lineSec,
      text: row.text,
      ranges: findMatchRanges(row.text, terms, row.source === 'telop'),
    });
  }
  for (const entry of result.values()) entry.scenes.sort((a, b) => a.lineSec - b.lineSec);
  for (const [programId, entry] of result) {
    if (entry.count <= 0 && entry.scenes.length === 0) result.delete(programId);
  }
  return result;
}

/**
 * 再生画面のカードが返す場面の上限（番組全体）
 *
 * @see docs/design/caption-search.md §7
 */
export const CARD_SCENES_LIMIT = 200;

/**
 * 再生画面のカードに出す、1つの番組の場面を読む（タイムライン上の秒の順、{@link CARD_SCENES_LIMIT}まで）
 *
 * @param db DBの接続
 * @param programId 番組のID
 * @param terms 検索語
 * @param sources 読む行の出どころ
 * @returns 場面。語がない・字幕がなければ空
 */
export async function loadProgramScenes(
  db: Database,
  programId: number,
  terms: readonly string[],
  sources: readonly CaptionLineSource[],
): Promise<SceneHit[]> {
  const found = await loadScenes(db, terms, [programId], sources, CARD_SCENES_LIMIT);
  return (found.get(programId)?.scenes ?? []).slice(0, CARD_SCENES_LIMIT);
}

/**
 * 字幕を取り出せた録画（行が1つ以上）がある番組か判定する。再生画面のカードを出すかの判定に使う
 *
 * @param db DBの接続
 * @param programId 番組のID
 * @returns あればtrue
 * @see docs/design/caption-search.md §7.1
 */
export async function hasProgramCaptions(db: Database, programId: number): Promise<boolean> {
  const rows = await db
    .select({ id: recordingCaptions.recordingId })
    .from(recordingCaptions)
    .innerJoin(recordings, eq(recordings.id, recordingCaptions.recordingId))
    .where(
      and(
        eq(recordings.programId, programId),
        eq(recordingCaptions.status, 'done'),
        gt(recordingCaptions.lineCount, 0),
      ),
    )
    .limit(1);
  return rows.length > 0;
}
