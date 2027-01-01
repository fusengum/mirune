/**
 * シリーズの判定。副作用のない関数だけを持つ。
 *
 * 1. 放送の番組情報のシリーズ（EITのseries）があれば、それを使う。判定の根拠はeit_series。
 * 2. なければ、番組名から話数や記号を取り除いた名前（正規化名）と、局・曜日・時刻の近さで、同じシリーズとみなす。
 *    判定の根拠はtitle_slot。曜日は放送日（午前5時で日が変わる。番組表と同じ）、時刻はその日の始まりからの分。
 *    名前と局が同じで、時刻が近ければ、曜日が違っても同じシリーズにする（帯番組：毎日18:00のニュースが曜日ごとに
 *    別のシリーズにならないように）。曜日は一致の条件にはせず、そのシリーズで放送を見た曜日を持ち（weekdays）、
 *    同じ曜日の候補があればそれを先に選ぶ。
 * 3. 名前が残らない番組（番組名なし、記号だけ）は、シリーズを持たない（none）。
 *
 * 判定の結果は、シリーズの判定キー（series.key）と根拠で表す。キーは同じ番組が何度判定しても同じになる。
 *
 * @see docs/design/search.md §2.4.1
 * @module
 */
import { isUnnamedProgram } from './program-name';
import { inJst } from './jst';

/** シリーズを判定した根拠。`none`はシリーズを持たない */
export type SeriesBasisKind = 'eit_series' | 'title_slot' | 'none';

/** 放送日の始まり（日本時間の時）。番組表の「1日」と同じ */
export const SERIES_DAY_START_HOUR = 5;

/**
 * シリーズの決まり（番組名の正規化、時刻の幅など）のバージョン。決まりを変えるたびに上げる。
 * coordinatorが、DBに記録したバージョン（設定series.rules_version）と違えば、起動のときに1回だけ
 * `regroupSeries`を流して記録を更新する。
 */
export const SERIES_RULES_VERSION = 2;

/** 同じ時間帯とみなす時刻の幅（分）。番組の開始が前後にずれても同じシリーズにする */
export const SLOT_TOLERANCE_MIN = 30;

/* ---------- 番組名の正規化 ---------- */

/** 番組名の頭や末尾に付く放送の記号（[字]・[再]・【新】など。1〜2文字） */
const BRACKET_MARKS = /[[【＜<〔]\s*[^\s\p{P}\p{S}]{1,2}\s*[\]】＞>〕]/gu;

const NUM = '[0-9]+';
const KANJI_NUM = '[〇一二三四五六七八九十百]+';

/**
 * 話数のマーカー。見つけたら、その手前までを番組名とする（マーカーのあとはサブタイトルなので捨てる）。
 * 「第5話」「#5」「Episode 5」「(5)」「5話」など。NFKCのあとの文字列に当てる。
 */
const EPISODE_MARKERS: readonly RegExp[] = [
  new RegExp(`第\\s*(?:${NUM}|${KANJI_NUM})\\s*[話回夜章幕節週巻譚]`, 'u'),
  new RegExp(`#\\s*${NUM}`, 'u'),
  new RegExp(`(?<![a-z])(?:episode|ep|story|chapter|vol|part)\\.?\\s*${NUM}`, 'iu'),
  new RegExp(`(?:全\\s*)?(?<![0-9])${NUM}\\s*話`, 'u'),
  new RegExp(`[(（]\\s*${NUM}\\s*[)）]`, 'u'),
  new RegExp(`[[【]\\s*${NUM}\\s*[\\]】]`, 'u'),
  // 「(終)」「(最終回)」「最終話」
  /[(（]\s*(?:終|最終回|最終話|最終章)\s*[)）]/u,
  /最終(?:回|話|章)/u,
];

/** 「▽」「◆」など、話題を並べる記号。ここから後ろは、その回の内容 */
const TOPIC_SEPARATOR = /[▽▼◆◇■□●○★☆◎▲△※]/u;

/** 末尾に残った区切りの記号と、閉じていない開き括弧 */
const TRAILING_JUNK = /[\s、。・,:：\-‐–—~〜～/／|｜「『(（[【<＜〈《]+$/u;
const LEADING_JUNK = /^[\s、。・,:：\-‐–—~〜～/／|｜」』)）\]】>＞〉》]+/u;

/**
 * 頭の飾り：「韓◆ヘチ 王座への道」「韓国◇白詰草」のように、区切りの記号の手前が短い（2文字以下）か、
 * 国・分類の語だけのとき、手前と記号を捨てて、記号のあとを番組名として続ける
 */
const LEADING_DECORATION =
  /^(?:[^▽▼◆◇■□●○★☆◎▲△※\s]{1,2}|韓国|中国|華流|韓流|台湾)[▽▼◆◇■□●○★☆◎▲△※]\s*/u;

const stripBrackets = (text: string): string => text.replace(BRACKET_MARKS, ' ');

/**
 * 「名探偵コナン「謎の依頼人」」「昼めし旅【老舗豆腐店…】」「昼めし旅〜アイデア料理＆…〜」のように、
 * 本題のあとに続くサブタイトル。「」『』と、3文字以上の【】、〜（NFKCのあとは全角の～が~になる）から末尾まで
 */
const QUOTED_SUBTITLE = /[「『《〈【~〜].*$/su;

/**
 * いちばん手前にある話数・話題のマーカーを探す。
 *
 * @param text NFKCのあとの番組名
 * @returns マーカーの位置と長さ。なければnull
 */
function earliestMarker(text: string): { index: number; length: number } | null {
  let found: { index: number; length: number } | null = null;
  for (const marker of EPISODE_MARKERS) {
    const hit = marker.exec(text);
    if (hit !== null && (found === null || hit.index < found.index)) {
      found = { index: hit.index, length: hit[0].length };
    }
  }
  const topic = TOPIC_SEPARATOR.exec(text);
  // 先頭の飾りの記号（「◆ニュース」）はマーカーとみなさない
  if (topic !== null && topic.index > 0 && (found === null || topic.index < found.index)) {
    found = { index: topic.index, length: topic[0].length };
  }
  return found;
}

/**
 * 番組名を、話数と記号を取り除いた表示用の名前にする。
 *
 * @param name 番組名
 * @returns 表示用の名前。何も残らなければ空の文字列
 */
export function seriesDisplayName(name: string): string {
  // NFKCで全角の数字・英字・記号（＃、［字］）を半角にそろえる
  let text = name.normalize('NFKC');
  // 頭の飾り（「韓◆」）。括弧の記号（[字]）のあとにあってもよい
  const probe = stripBrackets(text).trimStart();
  if (LEADING_DECORATION.test(probe)) text = probe.replace(LEADING_DECORATION, '');

  // 話数のマーカーから後ろは捨てる。マーカーの手前に名前が残らないとき（先頭の「#5町中華」）は、マーカーだけを消して残りを名前にする
  const marker = earliestMarker(text);
  if (marker !== null) {
    const head = stripBrackets(text.slice(0, marker.index)).replace(TRAILING_JUNK, '').trim();
    text =
      head !== ''
        ? text.slice(0, marker.index)
        : text.slice(0, marker.index) + text.slice(marker.index + marker.length);
  }
  text = stripBrackets(text);

  // 名前のあとに「サブタイトル」が続くとき：本題が数字を含まない3文字以上なら、サブタイトルを捨てる。
  // （「ドラマ10「宙わたる教室」」のように本題が数字を含むものは枠の名前なので、そのまま残す）
  const quoted = QUOTED_SUBTITLE.exec(text);
  if (quoted !== null && quoted.index > 0) {
    const lead = text.slice(0, quoted.index).replace(TRAILING_JUNK, '').trim();
    if (Array.from(lead).length >= 3 && !/[0-9]/u.test(lead)) text = lead;
  }

  return text.replace(/\s+/gu, ' ').replace(TRAILING_JUNK, '').replace(LEADING_JUNK, '').trim();
}

/**
 * 突き合わせに使う正規化名を作る。表示名から、空白と記号をすべて取り除き、小文字にする。
 *
 * @param name 番組名
 * @returns 正規化名。表示名が空なら空の文字列（シリーズを持たない）
 */
export function normalizeSeriesName(name: string): string {
  return seriesDisplayName(name)
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}\p{Cc}]+/gu, '');
}

/* ---------- 曜日と時刻 ---------- */

/** 番組が放送される曜日と時刻の枠 */
export interface SeriesSlot {
  /** 放送日の曜日（0 = 日曜 … 6 = 土曜）。午前5時前に始まる番組は前の日 */
  weekday: number;
  /** 放送日の始まり（午前5時）からの分（0〜1439） */
  minute: number;
}

/**
 * 番組の開始から、曜日と時刻の枠を決める。
 *
 * @param startAt 番組の開始時刻
 * @returns 曜日と時刻の枠
 */
export function slotOf(startAt: Date): SeriesSlot {
  // 日本時間にして、午前5時を0時とみなす
  const shifted = inJst(startAt.getTime() - SERIES_DAY_START_HOUR * 3_600_000);
  return { weekday: shifted.getDay(), minute: shifted.getHours() * 60 + shifted.getMinutes() };
}

/* ---------- 判定 ---------- */

/**
 * 曜日を1ビットで表す。シリーズが放送された曜日の集まりを1つの数で持つために使う。
 *
 * @param weekday 曜日（0 = 日曜 … 6 = 土曜）
 * @returns 曜日に対応するビット
 */
export const weekdayBit = (weekday: number): number => 1 << weekday;

/** 突き合わせの相手になる、すでにあるシリーズ（根拠がtitle_slotのもの） */
export interface SlotCandidate {
  /** シリーズのID */
  id: number;
  /** 正規化名 */
  normName: string;
  /** 最初に判定した番組の曜日（判定キーに入っている） */
  weekday: number;
  /** そのシリーズで放送を見た曜日（{@link weekdayBit} の和）。分からなければ最初の曜日だけ */
  weekdays?: number;
  /** 放送日の始まり（午前5時）からの分（0〜1439） */
  slotMinute: number;
}

/** シリーズの判定にかける番組 */
export interface SeriesProgram {
  /** 局のID */
  channelId: number;
  /** 番組名 */
  name: string;
  /** 番組の開始時刻 */
  startAt: Date;
  /** 放送の番組情報のシリーズ（`{ id, name, ... }`）。読めなければ無いものとして扱う */
  eitSeries?: unknown;
}

/** シリーズの判定の結果。根拠ごとに持つ値が違う */
export type SeriesJudgement =
  | {
      basis: 'eit_series';
      key: string;
      /** シリーズの名前。放送に名前がなければ、番組名から話数を取り除いたもの */
      name: string;
      /** 放送の番組情報のシリーズのID（局の中でだけ一意） */
      eitId: number;
    }
  | {
      basis: 'title_slot';
      key: string;
      /** シリーズの名前（番組名から話数と記号を取り除いたもの） */
      name: string;
      normName: string;
      /** 放送日の曜日（0 = 日曜 … 6 = 土曜） */
      weekday: number;
      /** 放送日の始まり（午前5時）からの分 */
      slotMinute: number;
      /** 突き合わせたシリーズ。新しく作るならnull */
      matchId: number | null;
    }
  | { basis: 'none' };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 放送の番組情報のシリーズのIDと名前を読む。
 *
 * @param value 放送の番組情報のシリーズ（`{ id, name, ... }`の形）
 * @returns IDと名前。IDが読めなければnull
 */
export function readEitSeries(value: unknown): { id: number; name: string } | null {
  if (!isRecord(value)) return null;
  const id = value.id;
  if (typeof id !== 'number' || !Number.isInteger(id) || id < 0) return null;
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  return { id, name };
}

/**
 * 放送の番組情報のシリーズの判定キーを作る。IDは局の中でだけ一意なので、局を含める。
 *
 * @param channelId 局のID
 * @param eitId 放送の番組情報のシリーズのID
 * @returns 判定キー（`eit:<局>:<ID>`）
 */
export const eitSeriesKey = (channelId: number, eitId: number): string =>
  `eit:${channelId}:${eitId}`;

/**
 * 番組名と枠によるシリーズの判定キーを作る。
 *
 * @param channelId 局のID
 * @param weekday 最初に判定した番組の曜日
 * @param slotMinute 放送日の始まりからの分
 * @param normName 正規化名
 * @returns 判定キー（`slot:<局>:<曜日>:<分>:<正規化名>`）
 */
export const slotSeriesKey = (
  channelId: number,
  weekday: number,
  slotMinute: number,
  normName: string,
): string => `slot:${channelId}:${weekday}:${slotMinute}:${normName}`;

/**
 * 番組が属するシリーズを判定する。
 * 突き合わせの相手`candidates`は、同じ局のtitle_slotのシリーズ（呼ぶ側が局で絞る）。
 * 正規化名が同じで、時刻の差が {@link SLOT_TOLERANCE_MIN} 分以内のうち、同じ曜日を持つものを先に、
 * その中でもっとも近いもの（同じならIDの小さいほう）を選ぶ。曜日が違う候補だけなら、その候補（帯番組）にする。
 *
 * @param program 判定する番組
 * @param candidates 突き合わせの相手になるシリーズ
 * @returns 判定の結果
 */
export function judgeSeries(
  program: SeriesProgram,
  candidates: readonly SlotCandidate[] = [],
): SeriesJudgement {
  const display = isUnnamedProgram(program.name) ? '' : seriesDisplayName(program.name);

  const eit = readEitSeries(program.eitSeries);
  if (eit !== null) {
    return {
      basis: 'eit_series',
      key: eitSeriesKey(program.channelId, eit.id),
      name: eit.name !== '' ? eit.name : display !== '' ? display : program.name.trim(),
      eitId: eit.id,
    };
  }

  const normName = display === '' ? '' : normalizeSeriesName(program.name);
  if (normName === '') return { basis: 'none' };

  const slot = slotOf(program.startAt);
  const bit = weekdayBit(slot.weekday);
  let best: SlotCandidate | null = null;
  // 比べる値：同じ曜日を持たない（1）より持つ（0）が先、次に時刻の差、次にID
  let bestRank: [number, number, number] | null = null;
  for (const candidate of candidates) {
    if (candidate.normName !== normName) continue;
    const gap = Math.abs(candidate.slotMinute - slot.minute);
    if (gap > SLOT_TOLERANCE_MIN) continue;
    const seen = ((candidate.weekdays ?? weekdayBit(candidate.weekday)) & bit) !== 0;
    const rank: [number, number, number] = [seen ? 0 : 1, gap, candidate.id];
    if (
      bestRank === null ||
      rank[0] < bestRank[0] ||
      (rank[0] === bestRank[0] &&
        (rank[1] < bestRank[1] || (rank[1] === bestRank[1] && rank[2] < bestRank[2])))
    ) {
      best = candidate;
      bestRank = rank;
    }
  }

  return {
    basis: 'title_slot',
    key: slotSeriesKey(program.channelId, slot.weekday, slot.minute, normName),
    name: display,
    normName,
    weekday: slot.weekday,
    slotMinute: slot.minute,
    matchId: best?.id ?? null,
  };
}

/* ---------- 判定のやり直し（まとめ直し） ---------- */

/** まとめ直しの入力：すでにあるtitle_slotのシリーズ */
export interface RegroupRow {
  /** シリーズのID */
  id: number;
  /** 局のID */
  channelId: number;
  /** シリーズの名前 */
  name: string;
  /** 正規化名。まだ付いていなければnull */
  normName: string | null;
  /** 最初に判定した番組の曜日 */
  weekday: number;
  /** 放送を見た曜日（{@link weekdayBit}の和）。分からなければnull */
  weekdays: number | null;
  /** 放送日の始まり（午前5時）からの分 */
  slotMinute: number;
}

/** まとめ直しの結果：残すシリーズ（`survivorId`）に、`loserIds`のシリーズを寄せて、名前などを新しい決まりにそろえる */
export interface RegroupPlan {
  /** 残すシリーズのID */
  survivorId: number;
  /** 残すシリーズに寄せる（消す）シリーズのID */
  loserIds: number[];
  /** 新しい名前 */
  name: string;
  /** 新しい正規化名 */
  normName: string;
  /** 新しい判定キー */
  key: string;
  /** 寄せたシリーズを合わせた、放送を見た曜日（{@link weekdayBit}の和） */
  weekdays: number;
}

/**
 * 新しい正規化の決まりで、title_slotのシリーズの名前を作り直し、同じ局・同じ正規化名・時刻が近い（{@link SLOT_TOLERANCE_MIN} 分以内）
 * ものを1つにまとめる計画を返す。残すのはIDの小さいほう（毎回残す・毎回予約はたいてい古いほうに付いている）。
 * 時刻は残すシリーズの時刻と比べる（`judgeSeries`が候補の時刻と比べるのと同じ）。変わらないシリーズは計画に入れない。
 * 名前が残らないシリーズ（正規化名が空）は触らない。
 *
 * @param rows すでにあるtitle_slotのシリーズ
 * @returns まとめ直しの計画
 */
export function planSeriesRegroup(rows: readonly RegroupRow[]): RegroupPlan[] {
  interface Cluster {
    survivor: RegroupRow;
    norm: string;
    display: string;
    members: RegroupRow[];
  }
  const clusters: Cluster[] = [];
  for (const row of [...rows].sort((a, b) => a.id - b.id)) {
    const display = seriesDisplayName(row.name);
    const norm = normalizeSeriesName(row.name);
    if (norm === '') continue;
    const home = clusters.find(
      (c) =>
        c.survivor.channelId === row.channelId &&
        c.norm === norm &&
        Math.abs(c.survivor.slotMinute - row.slotMinute) <= SLOT_TOLERANCE_MIN,
    );
    if (home === undefined) clusters.push({ survivor: row, norm, display, members: [row] });
    else home.members.push(row);
  }
  const plans: RegroupPlan[] = [];
  for (const { survivor, norm, display, members } of clusters) {
    if (members.length === 1 && survivor.normName === norm && survivor.name === display) continue;
    plans.push({
      survivorId: survivor.id,
      loserIds: members.slice(1).map((m) => m.id),
      name: display,
      normName: norm,
      key: slotSeriesKey(survivor.channelId, survivor.weekday, survivor.slotMinute, norm),
      weekdays: members.reduce((acc, m) => acc | (m.weekdays ?? weekdayBit(m.weekday)), 0),
    });
  }
  return plans;
}

/* ---------- 画面の言葉 ---------- */

const WEEKDAY_NAMES = ['日', '月', '火', '水', '木', '金', '土'] as const;

/**
 * 曜日の集まりを言葉にする：`木曜`、`毎日`、`月〜金曜`、`土・日曜`。
 *
 * @param weekdays 曜日の集まり（{@link weekdayBit}の和）
 * @returns 曜日の言葉。曜日がなければ空の文字列
 */
export function describeWeekdays(weekdays: number): string {
  const days = WEEKDAY_NAMES.filter((_, i) => (weekdays & weekdayBit(i)) !== 0);
  const first = days[0];
  const last = days[days.length - 1];
  if (first === undefined || last === undefined) return '';
  if (days.length === 7) return '毎日';
  // 月〜金のように、曜日が切れ目なく3日以上並ぶとき（日曜から土曜への折り返しは考えない）
  const indexes = days.map((d) => WEEKDAY_NAMES.indexOf(d));
  const consecutive = indexes.every((n, i) => i === 0 || n === (indexes[i - 1] ?? 0) + 1);
  if (days.length >= 3 && consecutive) return `${first}〜${last}曜`;
  return `${days.join('・')}曜`;
}

/**
 * 曜日と時刻の枠を「木曜21:00ごろ」「毎日18:00ごろ」の形にする。
 * 放送日の始まりが午前5時なので、深夜は24時以降で書く（木曜25:30は金曜の午前1:30）。
 *
 * @param slot 曜日の集まり（{@link weekdayBit}の和）と、放送日の始まりからの分
 * @returns 枠の言葉
 */
export function describeSlot(slot: { weekdays: number; minute: number }): string {
  const total = slot.minute + SERIES_DAY_START_HOUR * 60;
  const hour = Math.floor(total / 60);
  const minute = total % 60;
  return `${describeWeekdays(slot.weekdays)}${hour}:${String(minute).padStart(2, '0')}ごろ`;
}

/**
 * 判定の根拠を利用者の言葉にする。ラベルとして短く書く。
 *
 * @param basis 判定の根拠
 * @returns 根拠の言葉。根拠がないときはnull
 */
export function describeSeriesBasis(basis: SeriesBasisKind): string | null {
  switch (basis) {
    case 'eit_series':
      return '放送の情報から判定';
    case 'title_slot':
      return '番組名と放送時刻から判定';
    case 'none':
      return null;
  }
}
