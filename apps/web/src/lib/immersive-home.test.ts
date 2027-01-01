import { describe, expect, it } from 'vitest';
import {
  GENRE_MIN_PROGRAMS,
  GENRE_ROW_MAX,
  HOME_CARD_MAX,
  buildImmersiveHome,
  homeAlert,
  pickGenreGroups,
  remainingText,
  toCard,
} from './immersive-home';
import { genreCountText, summarizeHomeStatus } from './home-messages';
import type { ProgramListItem } from './programs';

const item = (id: number, over: Partial<ProgramListItem> = {}): ProgramListItem =>
  ({
    id,
    name: `番組${id}`,
    description: null,
    startAt: new Date('2026-11-05T12:00:00Z'),
    durationMs: 1_800_000,
    channelId: 1,
    channelName: 'テスト放送',
    channelLogoVersion: null,
    genres: [],
    hasCaption: null,
    kept: false,
    media: [
      {
        id: id * 10,
        quality: null,
        durationMs: null,
        recordedFrom: null,
        recordedTo: null,
        expiresAt: null,
        hasThumbnail: true,
        cmSkip: false,
      },
    ],
    broadcast: [],
    pending: null,
    watch: null,
    ...over,
  }) as ProgramListItem;

const anime = { genres: [{ lv1: 7, lv2: 0 }] };
const drama = { genres: [{ lv1: 3, lv2: 0 }] };
const empty = {
  continueItems: [],
  recommendHero: null,
  recommendPicks: [],
  recent: [],
  genres: [],
  series: [],
};
const ids = (cards: { programId: number }[]) => cards.map((c) => c.programId);

describe('カード', () => {
  it('詳細と再生への行き先、日時、続きの位置、残り時間を作る', () => {
    const card = toCard(item(3, { ...anime, watch: { ratio: 0.5, finished: false } }), {
      via: 'home',
      sub: 'remaining',
    });
    expect(card).toMatchObject({
      programId: 3,
      href: '/programs/3?via=home',
      playHref: '/watch/30?via=home',
      when: '11/5（木）21:00',
      progressPercent: 50,
      sub: '残り15分',
      hint: 'アニメ・特撮・30分',
      badge: null,
    });
  });

  it('再生できない番組はカードにしない。見終わった番組は続きの位置を出さない', () => {
    expect(toCard(item(1, { media: [], broadcast: [] }), { via: 'home' })).toBeNull();
    const done = toCard(item(2, { watch: { ratio: 1, finished: true } }), { via: 'home' });
    expect(done?.progressPercent).toBeNull();
  });

  it('既定の下の1行は局と日時。残した番組は「残す」の印', () => {
    const card = toCard(item(4, { kept: true }), { via: 'home' });
    expect(card?.sub).toBe('11/5（木）21:00');
    expect(card?.badge).toBe('残す');
  });

  it('残り時間は切り上げ、1分未満は1分', () => {
    expect(remainingText(1_800_000, 0.43)).toBe('残り18分');
    expect(remainingText(60_000, 0.99)).toBe('残り1分');
  });
});

describe('カードの局ロゴ', () => {
  it('ロゴの版があれば局ロゴのURL、なければnull（局名の文字を出す）', () => {
    expect(
      toCard(item(5, { channelId: 7, channelLogoVersion: 3 }), { via: 'home' })?.channelLogo,
    ).toBe('/api/channels/7/logo?v=3');
    expect(toCard(item(6), { via: 'home' })?.channelLogo).toBeNull();
  });
});

describe('看板', () => {
  it('おすすめの1位が看板。おすすめの行には重ねない', () => {
    const home = buildImmersiveHome({
      ...empty,
      continueItems: [item(9, { watch: { ratio: 0.3, finished: false } })],
      recommendHero: { item: item(1, { description: '説明' }), reason: '理由1' },
      recommendPicks: [{ item: item(2), reason: '理由2' }],
    });
    expect(home.hero).toMatchObject({ mark: 'おすすめ', reason: '理由1', description: '説明' });
    expect(home.hero?.card.href).toBe('/programs/1?via=recommend');
    const recommend = home.rows.find((row) => row.id === 'recommend');
    expect(ids(recommend?.cards ?? [])).toEqual([2]);
    expect(home.shownRecommend).toEqual([1, 2]);
  });

  it('看板はおすすめの1位から5本を切り替える。行は2位からのまま', () => {
    const home = buildImmersiveHome({
      ...empty,
      recommendHero: { item: item(1), reason: '理由1' },
      recommendPicks: [2, 3, 4, 5, 6, 7].map((id) => ({ item: item(id), reason: `理由${id}` })),
    });
    expect(home.heroes.map((h) => h.card.programId)).toEqual([1, 2, 3, 4, 5]);
    expect(home.heroes.map((h) => h.reason)).toEqual(['理由1', '理由2', '理由3', '理由4', '理由5']);
    expect(home.heroes.every((h) => h.mark === 'おすすめ')).toBe(true);
    expect(home.hero).toBe(home.heroes[0]);
    const recommend = home.rows.find((row) => row.id === 'recommend');
    expect(ids(recommend?.cards ?? [])).toEqual([2, 3, 4, 5, 6, 7]);
  });

  it('再生できないおすすめは看板に入れない', () => {
    const home = buildImmersiveHome({
      ...empty,
      recommendHero: { item: item(1), reason: '理由1' },
      recommendPicks: [
        { item: item(2, { media: [], broadcast: [] }), reason: 'x' },
        { item: item(3), reason: '理由3' },
      ],
    });
    expect(home.heroes.map((h) => h.card.programId)).toEqual([1, 3]);
  });

  it('おすすめがなければ続きから視聴の先頭。理由の位置は「残り○分」', () => {
    const home = buildImmersiveHome({
      ...empty,
      continueItems: [item(9, { watch: { ratio: 0.5, finished: false } })],
    });
    expect(home.hero).toMatchObject({ mark: '続きから視聴', reason: '残り15分' });
    expect(home.heroes).toHaveLength(1);
    expect(home.shownRecommend).toEqual([]);
  });

  it('どちらもなければ看板を出さない。再生できないおすすめは飛ばす', () => {
    expect(buildImmersiveHome(empty).hero).toBeNull();
    const home = buildImmersiveHome({
      ...empty,
      recommendHero: { item: item(1, { media: [], broadcast: [] }), reason: 'x' },
    });
    expect(home.hero).toBeNull();
  });

  it('メタは局・日時（長さ）・ジャンルを全角の空白でつなぐ', () => {
    const home = buildImmersiveHome({
      ...empty,
      recommendHero: { item: item(1, anime), reason: 'x' },
    });
    expect(home.hero?.meta).toBe('テスト放送　' + '11/5（木）21:00（30分）　アニメ・特撮');
  });
});

describe('行', () => {
  it('空の行は出さず、順は続き・おすすめ・よく視聴するシリーズ・新しく録画・ジャンル・毎回残すシリーズ', () => {
    const home = buildImmersiveHome({
      continueItems: [item(1, { watch: { ratio: 0.2, finished: false } })],
      recommendHero: null,
      recommendPicks: [{ item: item(2), reason: '理由' }],
      frequent: [
        {
          name: 'よく視聴する番組',
          meta: 'テスト放送　木曜21:00ごろ',
          playableCount: 5,
          item: item(5),
        },
      ],
      recent: [item(3, anime)],
      genres: [{ genre: 'アニメ・特撮', items: [item(3, anime)] }],
      series: [{ name: 'シリーズ', playableCount: 8, keptCount: 3, item: item(4) }],
    });
    expect(home.rows.map((row) => row.id)).toEqual([
      'continue',
      'recommend',
      'frequent',
      'recent',
      'genre-アニメ・特撮',
      'series',
    ]);
    expect(buildImmersiveHome(empty).rows).toEqual([]);
    const series = home.rows.find((row) => row.id === 'series')?.cards[0];
    expect(series).toMatchObject({ title: 'シリーズ', sub: '全8回・残した3回', badge: '毎回残す' });
    expect(home.rows.find((row) => row.id === 'recommend')?.cards[0]?.sub).toBe('理由');
    expect(home.rows.find((row) => row.id === 'frequent')?.cards[0]).toMatchObject({
      title: 'よく視聴する番組',
      sub: 'テスト放送　木曜21:00ごろ　全5回',
    });
  });

  it('ジャンルは数えた番組の多い順に上限まで。少ないジャンルとジャンルのない番組は入れない', () => {
    const row = (id: number, lv1: number | null) => ({
      id,
      genres: lv1 === null ? [] : [{ lv1, lv2: 0 }],
    });
    // 情報が多くても、アニメ（深夜にまとまる）も行になる。ドラマは足りないので出さない
    const rows = [
      ...Array.from({ length: 20 }, (_, i) => row(100 + i, 2)),
      row(1, 7),
      row(2, 7),
      row(3, 7),
      row(4, 3),
      row(5, null),
    ];
    const picked = pickGenreGroups(rows);
    expect(picked.map((g) => g.genre)).toEqual(['情報・ワイドショー', 'アニメ・特撮']);
    expect(picked[0]).toMatchObject({ count: 20 });
    expect(picked[0]?.ids).toHaveLength(HOME_CARD_MAX);
    expect(picked[1]).toEqual({ genre: 'アニメ・特撮', count: 3, ids: [1, 2, 3] });
    expect(GENRE_MIN_PROGRAMS).toBe(3);
    const many = Array.from({ length: 16 }, (_, lv1) =>
      Array.from({ length: GENRE_MIN_PROGRAMS }, (_, i) => row(lv1 * 10 + i, lv1)),
    ).flat();
    expect(pickGenreGroups(many).length).toBeLessThanOrEqual(GENRE_ROW_MAX);
  });

  it('利用者が選択したジャンルは、その順に、1本でもあれば出す。録画がないジャンルは出さない', () => {
    const row = (id: number, lv1: number) => ({ id, genres: [{ lv1, lv2: 0 }] });
    const rows = [...Array.from({ length: 20 }, (_, i) => row(100 + i, 2)), row(1, 7), row(2, 9)];
    const picked = pickGenreGroups(rows, [9, 7, 3]);
    expect(picked.map((g) => g.genre)).toEqual(['劇場・公演', 'アニメ・特撮']);
    expect(picked[0]).toEqual({ genre: '劇場・公演', count: 1, ids: [2] });
  });

  it('ジャンル別の行は渡した順。genreを持ち、最初の行のみfirstになる', () => {
    const home = buildImmersiveHome({
      ...empty,
      genres: [
        { genre: 'アニメ・特撮', items: [item(2, anime), item(3, anime)] },
        { genre: 'ドラマ', items: [item(1, drama)] },
      ],
    });
    const genres = home.rows.filter((row) => row.id.startsWith('genre-'));
    expect(genres.map((row) => row.id)).toEqual(['genre-アニメ・特撮', 'genre-ドラマ']);
    expect(ids(genres[0]?.cards ?? [])).toEqual([2, 3]);
    expect(genres.map((row) => row.genre)).toEqual([
      { tone: 'anime', count: 2, first: true },
      { tone: 'drama', count: 1, first: false },
    ]);
    expect(
      home.rows
        .filter((row) => !row.id.startsWith('genre-'))
        .every((row) => row.genre === undefined),
    ).toBe(true);
  });

  it('ジャンルの番組数の文', () => {
    expect(genreCountText(12)).toBe('12番組');
  });

  it(`1つの行は${HOME_CARD_MAX}枚まで`, () => {
    const recent = Array.from({ length: HOME_CARD_MAX + 5 }, (_, i) => item(i + 1));
    const row = buildImmersiveHome({ ...empty, recent }).rows.find((r) => r.id === 'recent');
    expect(row?.cards).toHaveLength(HOME_CARD_MAX);
  });
});

describe('全録の異常のバナー', () => {
  const channel = {
    name: 'テスト放送',
    timeshiftEnabled: true,
    recording: true,
    signalToday: null,
    convertQueued: 0,
    convertActive: 0,
    convertFailed: 0,
  };
  const status = (channels: (typeof channel)[]) =>
    summarizeHomeStatus({ channels, archive: [], hosts: [] });

  it('正常のときは出さない', () => {
    expect(homeAlert(status([channel]))).toBeNull();
  });

  it('録画が止まっているときは異常の文と状態への入口', () => {
    const alert = homeAlert(status([{ ...channel, recording: false }]));
    expect(alert?.text).toContain('録画が止まっています');
    expect(alert?.label).toBe('全録の状態を確認');
  });

  it('全録する局がないときは設定への案内', () => {
    expect(homeAlert(status([]))).toMatchObject({ href: '/settings/recording' });
  });
});
