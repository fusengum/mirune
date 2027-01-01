/**
 * イマーシブのホームの表示用の値。副作用なし（単体テストあり）。
 *
 * データは通常の表示のホームと同じもの（続きから視聴、おすすめ、新しく録画された番組）に、
 * 録画のあるジャンルと「毎回残す」のシリーズを足す。看板と横に流れる行を組み立てる。
 *
 * @see docs/design/immersive-mode.md §13.2
 * @see docs/design/immersive-mode.md §15
 * @module
 */
import { type GenreTone, genreTone } from './guide-status';
import { describeGenres, displayText } from '@mirune/shared/domain';
import { formatDuration, formatStart } from './format';
import {
  CONTINUE_TITLE,
  FREQUENT_SERIES_TITLE,
  type HomeStatus,
  NO_CHANNELS_TEXT,
  RECENT_TITLE,
  STATUS_LINK_LABEL_ALERT,
  dismissibleKeys,
} from './home-messages';
import { type DetailVia, detailHref, detailWatchHref } from './immersive-detail';
import { summarizeRow } from './program-row';
import type { ProgramListItem } from './programs';
import { PICK_TITLE } from './recommend-messages';
import { watchPercent } from './watch-messages';

/** 1つの行に並べるカードの数 */
export const HOME_CARD_MAX = 12;
/** 看板で切り替えるおすすめの数（1位から） */
export const HERO_MAX = 5;
/** ジャンル別の行の数の上限（番組の多いジャンルから。大分類はほぼすべて入る） */
export const GENRE_ROW_MAX = 12;
/** ジャンル別の行に出すのに要る、数える期間の中の番組の数 */
export const GENRE_MIN_PROGRAMS = 3;
/** 全角の空白（日時と局名などのあいだ） */
const GAP = '　';

/** ホームの行に並べる1枚のカード */
export interface ImmersiveCard {
  programId: number;
  /** 押したときの行き先（番組の詳細） */
  href: string;
  /** 「再生する」の行き先（通常の表示と同じ再生画面） */
  playHref: string;
  /** 再生する映像の番号 */
  mediaId: number;
  hasThumbnail: boolean;
  /** サムネイルがないときの代わりの絵の色（ジャンル） */
  tone: GenreTone;
  /** カードの題（番組名。シリーズの行ではシリーズの名前） */
  title: string;
  channelName: string;
  /** 絵の左上に出す局ロゴのURL。ロゴがない局はnull（局名の文字を出す） */
  channelLogo: string | null;
  /** `11/5（木）21:00` */
  when: string;
  /** カードの下の1行（続きは「残り○分」、おすすめは理由、そのほかは日時。局は絵の左上のラベルにある） */
  sub: string;
  /** ジャンル（大分類）。なければnull */
  genre: string | null;
  /** 長さ（`30分`） */
  length: string;
  /** ポインターを重ねたときに絵の上に出す短い情報（`アニメ・30分`） */
  hint: string;
  /** 続きの位置（見た割合、1〜99）。見ていない・見終わったらnull */
  progressPercent: number | null;
  /** 絵の右上のマーカー（「残す」「毎回残す」）。なければnull */
  badge: string | null;
}

/** ホームの行の種類。ジャンル別の行は`genre-<ジャンル名>` */
export type HomeRowId =
  'continue' | 'recommend' | 'frequent' | 'recent' | 'series' | `genre-${string}`;

/** ホームの横に流れる1行 */
export interface HomeRow {
  id: HomeRowId;
  /** 行の見出し */
  title: string;
  cards: ImmersiveCard[];
  /** 幅の広いカード（続きから視聴。スマホで240px） */
  wide: boolean;
  /** ジャンル別の行のみ。toneは先頭の番組の色、firstは「ジャンルから選択する」のセクションの最初の行 */
  genre?: { tone: GenreTone; count: number; first: boolean };
}

/** ホームの看板（大きく出す1本） */
export interface HomeHero {
  card: ImmersiveCard;
  /** マーカー（「おすすめ」「続きから視聴」） */
  mark: string;
  /** マーカーの横の1行（おすすめの理由、続きは「残り○分」） */
  reason: string;
  /** 局・日時・ジャンル・長さ */
  meta: string;
  /** 番組の説明。ない番組はnull */
  description: string | null;
}

/** イマーシブのホームの表示用の値 */
export interface ImmersiveHomeModel {
  /** 看板の先頭（`heroes[0]`）。なければnull */
  hero: HomeHero | null;
  /** 看板で切り替える番組（おすすめの1位から最大HERO_MAX本。続きから視聴の看板は1本のみ） */
  heroes: HomeHero[];
  /** 横に流れる行（空の行は含まない） */
  rows: HomeRow[];
  /** 画面に出したおすすめの番組の番号（見せた記録に残す） */
  shownRecommend: number[];
}

const genreOf = (item: ProgramListItem): string | null =>
  describeGenres(item.genres)[0]?.major ?? null;

/**
 * `残り12分`の文を作る。1分未満は1分
 *
 * @param durationMs 番組の長さ（ミリ秒）
 * @param ratio 視聴した割合（0〜1）
 * @returns 残りの時間の文
 */
export function remainingText(durationMs: number, ratio: number): string {
  return `残り${Math.max(1, Math.ceil((durationMs * (1 - ratio)) / 60_000))}分`;
}

/** `toCard`の設定 */
interface CardOptions {
  /** 詳細と再生へ渡す、来た画面 */
  via: DetailVia;
  /** カードの下の1行。既定は日時（`when`） */
  sub?: 'when' | 'remaining' | { text: string };
  /** 絵の右上のマーカー。省けば、残した番組のみ「残す」。nullで出さない */
  badge?: string | null;
  /** カードの題を番組名でなく別の語にする（シリーズ） */
  title?: string;
}

/**
 * 番組から、カードを作る
 *
 * @param item 番組の行
 * @param options カードの設定
 * @returns カード。再生できない番組はnull
 */
export function toCard(item: ProgramListItem, options: CardOptions): ImmersiveCard | null {
  const summary = summarizeRow(item);
  if (summary.target === null) return null;
  const watch = item.watch;
  const progressPercent = watch === null || watch.finished ? null : watchPercent(watch.ratio);
  const when = formatStart(item.startAt);
  const channelName = displayText(item.channelName);
  const sub = options.sub ?? 'when';
  const genre = genreOf(item);
  const length = formatDuration(summary.durationMs);
  return {
    programId: item.id,
    href: detailHref(item.id, options.via),
    playHref: detailWatchHref(summary.target.mediaId, options.via),
    mediaId: summary.target.mediaId,
    hasThumbnail: summary.target.hasThumbnail,
    tone: genreTone(item.genres),
    title: options.title ?? displayText(item.name),
    channelName,
    channelLogo:
      item.channelLogoVersion === null
        ? null
        : `/api/channels/${item.channelId}/logo?v=${item.channelLogoVersion}`,
    when,
    sub:
      sub === 'when'
        ? when
        : sub === 'remaining'
          ? watch === null
            ? ''
            : remainingText(summary.durationMs, watch.ratio)
          : sub.text,
    genre,
    length,
    hint: [genre, length].filter((s) => s !== null).join('・'),
    progressPercent,
    badge: options.badge === undefined ? (item.kept ? '残す' : null) : options.badge,
  };
}

/**
 * カードの並びから、作れなかったもの（null）を除き、`HOME_CARD_MAX`枚までにする
 *
 * @param cards `toCard`の結果の並び
 * @returns 1つの行に並べるカード
 */
const cardsOf = (cards: (ImmersiveCard | null)[]): ImmersiveCard[] =>
  cards.flatMap((card) => (card === null ? [] : [card])).slice(0, HOME_CARD_MAX);

/**
 * カードから、看板を作る
 *
 * @param item 番組の行
 * @param card 番組のカード
 * @param mark マーカー
 * @param reason マーカーの横の1行
 * @returns 看板
 */
function heroOf(
  item: ProgramListItem,
  card: ImmersiveCard,
  mark: string,
  reason: string,
): HomeHero {
  return {
    card,
    mark,
    reason,
    meta: [card.channelName, `${card.when}（${card.length}）`, card.genre]
      .filter((s) => s !== null)
      .join(GAP),
    description: item.description === null ? null : displayText(item.description).trim() || null,
  };
}

/** `buildImmersiveHome`の入力 */
export interface HomeInput {
  /** 続きから視聴する番組 */
  continueItems: readonly ProgramListItem[];
  /** おすすめの1位（看板）と、2位から */
  recommendHero: { item: ProgramListItem; reason: string } | null;
  recommendPicks: readonly { item: ProgramListItem; reason: string }[];
  /** 新しく録画された番組（新しい順） */
  recent: readonly ProgramListItem[];
  /** ジャンル別の行（並べる順。{@link pickGenreGroups}で選んだもの） */
  genres: readonly GenreGroup[];
  /** よく視聴するシリーズ（おすすめの画面と同じ選び方）。名前・局と枠・回数と、開く先の最新の回 */
  frequent?: readonly {
    name: string;
    meta: string;
    playableCount: number;
    item: ProgramListItem;
  }[];
  /** 「毎回残す」のシリーズ。名前と回数と、開く先の最新の回 */
  series: readonly {
    name: string;
    playableCount: number;
    keptCount: number;
    item: ProgramListItem;
  }[];
}

/**
 * 看板と行を組み立てる。看板はおすすめの1位から`HERO_MAX`本（切り替える）、なければ続きから視聴の先頭の1本、
 * どちらもなければなし。空の行は出さない。「おすすめ」の行は2位から（看板の2本目以降と重なるが、
 * 切り替えを待たずに選択できるように行にも残す）
 *
 * @param input 続きから視聴・おすすめ・新しく録画された番組・シリーズ
 * @returns 看板と行と、画面に出したおすすめの番組の番号
 */
export function buildImmersiveHome(input: HomeInput): ImmersiveHomeModel {
  let hero: HomeHero | null = null;
  const heroes: HomeHero[] = [];
  const shownRecommend: number[] = [];
  if (input.recommendHero !== null) {
    const card = toCard(input.recommendHero.item, { via: 'recommend' });
    if (card !== null) {
      hero = heroOf(input.recommendHero.item, card, PICK_TITLE, input.recommendHero.reason);
      shownRecommend.push(card.programId);
    }
  }
  if (hero !== null) {
    heroes.push(hero);
    for (const row of input.recommendPicks) {
      if (heroes.length >= HERO_MAX) break;
      const card = toCard(row.item, { via: 'recommend' });
      if (card !== null) heroes.push(heroOf(row.item, card, PICK_TITLE, row.reason));
    }
  }
  const continueCards = cardsOf(
    input.continueItems.map((item) => toCard(item, { via: 'home', sub: 'remaining' })),
  );
  if (hero === null) {
    const first = input.continueItems.find((item) => toCard(item, { via: 'home' }) !== null);
    const card = first === undefined ? null : toCard(first, { via: 'home', sub: 'remaining' });
    if (first !== undefined && card !== null) {
      hero = heroOf(first, card, CONTINUE_TITLE, card.sub);
      heroes.push(hero);
    }
  }

  const recommendCards = cardsOf(
    input.recommendPicks.map((row) =>
      toCard(row.item, { via: 'recommend', sub: { text: row.reason } }),
    ),
  );
  shownRecommend.push(...recommendCards.map((card) => card.programId));

  const rows: HomeRow[] = [
    { id: 'continue', title: CONTINUE_TITLE, cards: continueCards, wide: true },
    { id: 'recommend', title: PICK_TITLE, cards: recommendCards, wide: false },
    {
      id: 'frequent',
      title: FREQUENT_SERIES_TITLE,
      cards: cardsOf(
        (input.frequent ?? []).map((s) =>
          toCard(s.item, {
            via: 'home',
            title: displayText(s.name),
            sub: { text: `${displayText(s.meta)}${GAP}全${s.playableCount}回` },
          }),
        ),
      ),
      wide: false,
    },
    {
      id: 'recent',
      title: RECENT_TITLE,
      cards: cardsOf(input.recent.map((item) => toCard(item, { via: 'home' }))),
      wide: false,
    },
    ...genreRows(input.genres),
    {
      id: 'series',
      title: '毎回残すシリーズ',
      cards: cardsOf(
        input.series.map((s) =>
          toCard(s.item, {
            via: 'home',
            title: displayText(s.name),
            sub: { text: `全${s.playableCount}回・残した${s.keptCount}回` },
            badge: '毎回残す',
          }),
        ),
      ),
      wide: false,
    },
  ];
  return { hero, heroes, rows: rows.filter((row) => row.cards.length > 0), shownRecommend };
}

/** ジャンル別の行の1つ */
export interface GenreGroup {
  /** ジャンル（大分類）の名前 */
  genre: string;
  /** 並べる番組（新しい順） */
  items: readonly ProgramListItem[];
}

/**
 * ジャンル別の行に出すジャンルと番組の番号を選ぶ。番号はジャンルごとに入力の順で`HOME_CARD_MAX`本まで、ジャンルのない番組は入れない。
 *  - 自動（`chosen`がnull）：数えた番組の多いジャンルから`GENRE_ROW_MAX`個まで。`GENRE_MIN_PROGRAMS`本に満たないジャンルは出さない
 *  - 利用者が選択したジャンル：その順に、1本でもあれば出す（数で切らない）
 *
 * @param rows 数える範囲の再生できる番組（新しい順）。ジャンルは`programs.genres`の値
 * @param chosen 利用者が選択した大分類（並べる順）。nullは自動
 * @returns 並べる順のジャンルと、そのジャンルの番組の数と、並べる番組の番号
 */
export function pickGenreGroups(
  rows: readonly { id: number; genres: unknown }[],
  chosen: readonly number[] | null = null,
): { genre: string; count: number; ids: number[] }[] {
  const groups = new Map<number, { genre: string; count: number; ids: number[] }>();
  for (const row of rows) {
    const first = describeGenres(row.genres)[0];
    if (first === undefined) continue;
    const group = groups.get(first.lv1) ?? { genre: first.major, count: 0, ids: [] };
    group.count += 1;
    if (group.ids.length < HOME_CARD_MAX) group.ids.push(row.id);
    groups.set(first.lv1, group);
  }
  if (chosen !== null) {
    return chosen.flatMap((lv1) => {
      const group = groups.get(lv1);
      return group === undefined ? [] : [group];
    });
  }
  return [...groups.values()]
    .filter((group) => group.count >= GENRE_MIN_PROGRAMS)
    .sort((a, b) => b.count - a.count)
    .slice(0, GENRE_ROW_MAX);
}

/**
 * ジャンルごとの行を作る。並べる順は入力のまま
 *
 * @param groups ジャンル別の行（{@link pickGenreGroups}で選んだ順）
 * @returns ジャンル別の行。番組のない行も返す（空の行はあとで除く）
 */
function genreRows(groups: readonly GenreGroup[]): HomeRow[] {
  return groups.map(({ genre, items }, index) => {
    const cards = cardsOf(items.map((item) => toCard(item, { via: 'home' })));
    return {
      id: `genre-${genre}` as const,
      title: genre,
      cards,
      wide: false,
      genre: {
        tone: genreTone(items[0]?.genres ?? []),
        count: cards.length,
        first: index === 0,
      },
    };
  });
}

/** バナーの中身。`dismissKeys`が空でなければ「確認しました」を出す（空なら消せない） */
export interface HomeAlert {
  /** 異常の文 */
  text: string;
  /** 詳細の画面のパス */
  href: string;
  /** 詳細へのリンクの文言 */
  label: string;
  /** 「確認しました」で記録するキー */
  dismissKeys: string[];
}

/**
 * 全録の異常の知らせを作る。録画の停止は見逃せないため、異常のときのみ細いバナーを出す。
 * 全録する局がないときは設定への案内。正常なら出さない
 *
 * @param status 全録の状態の要約
 * @returns バナーの中身。正常ならnull
 */
export function homeAlert(status: HomeStatus): HomeAlert | null {
  if (status.noChannels) {
    return {
      text: NO_CHANNELS_TEXT,
      href: '/settings/recording',
      label: '全録の設定',
      dismissKeys: [],
    };
  }
  if (status.alerts.length === 0) return null;
  return {
    text: status.alerts.join(' '),
    href: status.href,
    label: STATUS_LINK_LABEL_ALERT,
    dismissKeys: dismissibleKeys(status),
  };
}
