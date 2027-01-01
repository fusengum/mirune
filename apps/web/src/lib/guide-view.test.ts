import { describe, expect, it } from 'vitest';
import type { GuideChannel, GuideProgram } from './guide';
import {
  DESCRIPTION_MIN_MINUTES,
  TINY_MINUTES,
  buildGuideColumns,
  channelLabels,
  guideHref,
} from './guide-view';

const jst = (text: string): Date => new Date(`${text}:00+09:00`);
const now = jst('2026-11-07T18:30');

const base = {
  number: null,
  isSub: false,
  networkId: 32736,
  serviceId: 1024,
  logoVersion: null,
} as const;
const channels: GuideChannel[] = [
  { ...base, id: 1, name: 'NHK総合', type: 'GR', channel: '27', timeshift: true },
  { ...base, id: 2, name: 'Eテレ', type: 'GR', channel: '26', timeshift: true, serviceId: 1032 },
  { ...base, id: 3, name: 'BS日テレ', type: 'BS', channel: 'BS13', timeshift: false },
];

const program = (
  over: Partial<GuideProgram> & { id: number; channelId: number },
): GuideProgram => ({
  startAt: jst('2026-11-07T20:00'),
  endAt: jst('2026-11-07T21:00'),
  name: '番組',
  description: null,
  genres: [{ lv1: 3, lv2: 0 }],
  kept: false,
  keptMine: false,
  keptCommon: false,
  keptOthers: [],
  broadcastCopy: null,
  broadcastCopyPercent: null,
  media: [],
  ...over,
});

describe('buildGuideColumns', () => {
  it('局の並びのまま列にする。選んだ種別の局だけ。番組がない局も空の列で残す', () => {
    const columns = buildGuideColumns({
      channels,
      programs: [program({ id: 10, channelId: 1 })],
      type: 'GR',
      day: '2026-11-07',
      now,
    });
    expect(columns.map((c) => c.channel.name)).toEqual(['NHK総合', 'Eテレ']);
    expect(columns[0]?.cells).toHaveLength(1);
    expect(columns[1]?.cells).toEqual([]);
  });

  it('全種類は、地デジ→BS→CSの順に、それぞれ局の並びのまま列にする', () => {
    const mixed: GuideChannel[] = [
      { ...base, id: 3, name: 'BS日テレ', type: 'BS', channel: 'BS13', timeshift: true },
      { ...base, id: 4, name: 'WOWOW', type: 'CS', channel: 'CS2', timeshift: true },
      { ...base, id: 1, name: 'NHK総合', type: 'GR', channel: '27', timeshift: true },
      { ...base, id: 5, name: 'BS朝日', type: 'BS', channel: 'BS01', timeshift: true },
      {
        ...base,
        id: 2,
        name: 'Eテレ',
        type: 'GR',
        channel: '26',
        timeshift: true,
        serviceId: 1032,
      },
    ];
    const columns = buildGuideColumns({
      channels: mixed,
      programs: [],
      type: 'all',
      day: '2026-11-07',
      now,
    });
    expect(columns.map((c) => c.channel.name)).toEqual([
      'NHK総合',
      'Eテレ',
      'BS日テレ',
      'BS朝日',
      'WOWOW',
    ]);
    // 種別の変わり目の列だけに、区切りのラベル（表の左端の列には付けない）
    expect(columns.map((c) => c.typeStart)).toEqual([null, null, 'BS', null, 'CS']);
  });

  it('種別ごとの表には、区切りのラベルを付けない', () => {
    const columns = buildGuideColumns({
      channels,
      programs: [],
      type: 'GR',
      day: '2026-11-07',
      now,
    });
    expect(columns.map((c) => c.typeStart)).toEqual([null, null]);
  });

  it('予約した番組のマスは、予約の枠と印を持つ（毎回予約・チューナー不足を見分ける）', () => {
    const at = (hour: number) => ({
      startAt: jst(`2026-11-07T${hour}:00`),
      endAt: jst(`2026-11-07T${hour + 1}:00`),
    });
    const [column] = buildGuideColumns({
      channels,
      programs: [
        program({ id: 1, channelId: 1, ...at(19) }),
        program({
          id: 2,
          channelId: 1,
          ...at(20),
          reservation: { status: 'scheduled', conflict: false, fromRule: false },
        }),
        program({
          id: 3,
          channelId: 1,
          ...at(21),
          reservation: { status: 'pending', conflict: false, fromRule: true },
        }),
        program({
          id: 4,
          channelId: 1,
          ...at(22),
          reservation: { status: 'scheduled', conflict: true, fromRule: true },
        }),
      ],
      type: 'GR',
      day: '2026-11-07',
      now,
    });
    expect(column?.cells.map((c) => c.reserve)).toEqual([
      null,
      { frame: 'reserved', badge: '予約' },
      { frame: 'reserved', badge: '毎回予約' },
      { frame: 'conflict', badge: 'チューナー不足' },
    ]);
  });

  it('マスは日の始まりからの分と長さ、開始の分、色、保存、状態を持つ', () => {
    const [column] = buildGuideColumns({
      channels,
      programs: [
        program({
          id: 10,
          channelId: 1,
          startAt: jst('2026-11-07T20:30'),
          endAt: jst('2026-11-07T21:30'),
          name: '連続ドラマ 第5話',
          kept: true,
          media: [
            {
              id: 5,
              kind: 'converted',
              status: 'ready',
              deleted: false,
              hasPath: true,
              expiresAt: null,
            },
          ],
        }),
      ],
      type: 'GR',
      day: '2026-11-07',
      now,
    });
    expect(column?.cells[0]).toMatchObject({
      programId: 10,
      name: '連続ドラマ 第5話',
      startMinute: '30',
      startMin: 15.5 * 60,
      lengthMin: 60,
      tone: 'drama',
      genre: 'ドラマ',
      kept: true,
      state: { status: { kind: 'converted', mediaId: 5 } },
    });
  });

  it('マスにジャンルの名前を持つ。複数あれば、主なジャンルを名前に、すべてを説明にする', () => {
    const [column] = buildGuideColumns({
      channels,
      programs: [
        program({
          id: 1,
          channelId: 1,
          genres: [
            { lv1: 14, lv2: 1 },
            { lv1: 7, lv2: 0 },
            { lv1: 6, lv2: 2 },
          ],
        }),
        program({
          id: 2,
          channelId: 1,
          startAt: jst('2026-11-07T21:00'),
          endAt: jst('2026-11-07T22:00'),
          genres: [],
        }),
      ],
      type: 'GR',
      day: '2026-11-07',
      now,
    });
    expect(column?.cells[0]).toMatchObject({
      tone: 'anime',
      genre: 'アニメ・特撮',
      genreTitle: 'アニメ・特撮 / 国内アニメ、映画 / アニメ',
    });
    expect(column?.cells[1]).toMatchObject({ tone: 'none', genre: null, genreTitle: null });
  });

  it(`説明は常に持ち、ふだんから出すのは${DESCRIPTION_MIN_MINUTES}分以上のマスだけ（短いマスは広げたときに出す）`, () => {
    const [column] = buildGuideColumns({
      channels,
      programs: [
        program({ id: 1, channelId: 1, description: '長い番組の説明' }),
        program({
          id: 2,
          channelId: 1,
          startAt: jst('2026-11-07T21:00'),
          endAt: jst('2026-11-07T21:30'),
          description: '短い番組の説明',
        }),
        program({
          id: 3,
          channelId: 1,
          startAt: jst('2026-11-07T22:00'),
          endAt: jst('2026-11-07T23:00'),
          description: '   ',
        }),
      ],
      type: 'GR',
      day: '2026-11-07',
      now,
    });
    expect(column?.cells.map((c) => [c.description, c.showDescription])).toEqual([
      ['長い番組の説明', true],
      ['短い番組の説明', false],
      [null, true],
    ]);
  });

  it(`つぶれたセル（${TINY_MINUTES}分より短い）はtiny。広げたときに出す時刻は番組そのものの時刻`, () => {
    const [column] = buildGuideColumns({
      channels,
      programs: [
        program({
          id: 1,
          channelId: 1,
          startAt: jst('2026-11-07T05:30'),
          endAt: jst('2026-11-07T05:35'),
        }),
        program({
          id: 2,
          channelId: 1,
          startAt: jst('2026-11-07T05:35'),
          endAt: jst('2026-11-07T05:50'),
        }),
        program({
          id: 3,
          channelId: 1,
          startAt: jst('2026-11-08T04:50'),
          endAt: jst('2026-11-08T05:30'),
        }),
      ],
      type: 'GR',
      day: '2026-11-07',
      now,
    });
    expect(column?.cells.map((c) => [c.tiny, c.timeRange])).toEqual([
      [true, '05:30〜05:35'],
      [false, '05:35〜05:50'],
      // 日の終わりで切れた分（10分）はtinyだが、時刻は番組どおり
      [true, '04:50〜05:30'],
    ]);
  });

  it('その日の外にはみ出した番組は切って置く（深夜0〜5時は前の日の下の端）', () => {
    const [column] = buildGuideColumns({
      channels,
      programs: [
        program({
          id: 1,
          channelId: 1,
          startAt: jst('2026-11-08T03:30'),
          endAt: jst('2026-11-08T06:00'),
        }),
      ],
      type: 'GR',
      day: '2026-11-07',
      now,
    });
    expect(column?.cells[0]).toMatchObject({
      startMin: 22.5 * 60,
      lengthMin: 90,
      startMinute: '30',
    });
  });
});

describe('guideHref', () => {
  it('日を必ず付け、地デジ（既定）は省き、番組を選んでいれば付ける', () => {
    expect(guideHref({ day: '2026-11-07', type: 'GR', scope: 'all' })).toBe(
      '/guide?day=2026-11-07',
    );
    expect(
      guideHref({ day: '2026-11-07', type: 'BS', scope: 'all', programId: 327360102400139 }),
    ).toBe('/guide?day=2026-11-07&type=BS&program=327360102400139');
  });
});

describe('guideHref（種別の既定は局の範囲で変わる）', () => {
  it('全録の局のみは「全種類」が既定で省かれ、地デジは明示する', () => {
    expect(guideHref({ day: '2026-11-07', type: 'all', scope: 'timeshift' })).toBe(
      '/guide?day=2026-11-07',
    );
    expect(guideHref({ day: '2026-11-07', type: 'GR', scope: 'timeshift' })).toBe(
      '/guide?day=2026-11-07&type=GR',
    );
  });

  it('すべての局は地デジが既定で、「全種類」は明示する', () => {
    expect(guideHref({ day: '2026-11-07', type: 'all', scope: 'all' })).toBe(
      '/guide?day=2026-11-07&type=all',
    );
  });
});

describe('channelLabels（同じ名前の局の見分け）', () => {
  const ch = (
    id: number,
    name: string,
    channel: string,
    extra: Partial<GuideChannel> = {},
  ): GuideChannel => ({
    id,
    name,
    type: 'GR',
    channel,
    timeshift: true,
    number: null,
    isSub: false,
    networkId: 32736,
    serviceId: 1024 + id * 8,
    logoVersion: null,
    ...extra,
  });

  it('BS・CSの同じ名前の局は、3桁の番号を添える（1つだけならそのまま）。物理チャンネルは出さない', () => {
    const labels = channelLabels([
      ch(1, 'NHK BS', 'BS15_0', { type: 'BS', networkId: 4, serviceId: 101 }),
      ch(2, 'BS朝日', 'BS01_0', { type: 'BS', networkId: 4, serviceId: 151 }),
      ch(3, 'NHK BS', 'BS15_0', { type: 'BS', networkId: 4, serviceId: 102 }),
      ch(4, 'ショップチャンネル', 'CS8', { type: 'CS', networkId: 6, serviceId: 55 }),
      ch(5, 'ショップチャンネル', 'CS8', { type: 'CS', networkId: 6, serviceId: 56 }),
    ]);
    expect(labels.get(1)).toBe('NHK BS（101）');
    expect(labels.get(2)).toBe('BS朝日');
    expect(labels.get(3)).toBe('NHK BS（102）');
    expect(labels.get(4)).toBe('ショップチャンネル（055）');
    expect(labels.get(5)).toBe('ショップチャンネル（056）');
    expect([...labels.values()].join('')).not.toMatch(/ch）|BS15|CS8/);
  });

  it('地デジの番号の分からない局は、同じ名前でも名前のまま（内部の識別子を添えない）', () => {
    const labels = channelLabels([ch(1, 'テレビ朝日', '24'), ch(3, 'テレビ朝日', '27')]);
    expect(labels.get(1)).toBe('テレビ朝日');
    expect(labels.get(3)).toBe('テレビ朝日');
  });

  it('3桁の番号がある局は、同じ名前でも添え書きを付けない（番号で見分ける）', () => {
    const labels = channelLabels([
      ch(1, 'テレビ朝日', '24', { number: '051' }),
      ch(2, 'テレビ朝日', '24', { number: '052', isSub: true }),
    ]);
    expect(labels.get(1)).toBe('テレビ朝日');
    expect(labels.get(2)).toBe('テレビ朝日');
  });

  it('列は番組情報がなくても残し、並びは渡された順（sort_order）のまま。見出しに3桁の番号を持つ', () => {
    const columns = buildGuideColumns({
      channels: [
        ch(5, 'テレ玉１', '32', { number: '031' }),
        ch(4, 'テレ玉１', '33', { number: null }),
        ch(6, 'テレ玉１', '33', { number: null }),
      ],
      programs: [],
      type: 'GR',
      day: '2026-11-07',
      now,
    });
    // 見出しの名前は、全角の英数字を半角にして出す（displayText）
    expect(columns.map((c) => [c.channel.id, c.label, c.number, c.cells.length])).toEqual([
      [5, 'テレ玉1', '031', 0],
      [4, 'テレ玉1', null, 0],
      [6, 'テレ玉1', null, 0],
    ]);
  });
});

describe('サブチャンネルの列（主チャンネルと違う番組がある日だけ出す）', () => {
  // 主チャンネル（service_id 1064、番号051）と、そのサブチャンネル（1065、1066）
  const chan = (
    id: number,
    serviceId: number,
    extra: Partial<GuideChannel> = {},
  ): GuideChannel => ({
    id,
    name: 'テレビ朝日',
    type: 'GR',
    channel: '24',
    timeshift: false,
    number: `05${(serviceId & 7) + 1}`,
    isSub: (serviceId & 7) !== 0,
    networkId: 32742,
    serviceId,
    logoVersion: null,
    ...extra,
  });
  const main = chan(1, 1064);
  const sub = chan(2, 1065);
  const sub2 = chan(3, 1066);
  const at = (id: number, channelId: number, start: string, name: string) =>
    program({
      id,
      channelId,
      name,
      startAt: jst(`2026-11-07T${start}`),
      endAt: jst(
        `2026-11-07T${start.replace(/^(\d+)/, (h) => String(Number(h) + 1).padStart(2, '0'))}`,
      ),
    });
  const build = (list: GuideChannel[], programs: GuideProgram[]) =>
    buildGuideColumns({ channels: list, programs, type: 'GR', day: '2026-11-07', now }).map(
      (c) => c.channel.id,
    );

  it('番組情報がないサブチャンネルは出さない', () => {
    expect(build([main, sub, sub2], [at(10, 1, '20:00', 'ドラマ')])).toEqual([1]);
  });

  it('主チャンネルと同じ番組（同じ時刻・同じ番組名）だけのサブチャンネルは出さない', () => {
    const programs = [
      at(10, 1, '20:00', 'ドラマ'),
      at(11, 1, '21:00', '映画'),
      at(12, 2, '20:00', 'ドラマ'),
      at(13, 2, '21:00', '映画'),
    ];
    expect(build([main, sub], programs)).toEqual([1]);
  });

  it('一部の時間だけ違う番組があるサブチャンネルは出す（同じだけのサブチャンネルは出さない）', () => {
    const programs = [
      at(10, 1, '20:00', 'ドラマ'),
      at(11, 1, '21:00', '映画'),
      at(12, 2, '20:00', 'ドラマ'),
      at(13, 2, '21:00', '野球中継'),
      at(14, 3, '20:00', 'ドラマ'),
      at(15, 3, '21:00', '映画'),
    ];
    expect(build([main, sub, sub2], programs)).toEqual([1, 2]);
  });

  it('全録しているサブチャンネルも同じ扱い（同じ番組だけなら出さない）', () => {
    const programs = [at(10, 1, '20:00', 'ドラマ'), at(12, 2, '20:00', 'ドラマ')];
    expect(build([main, chan(2, 1065, { timeshift: true })], programs)).toEqual([1]);
  });

  it('主チャンネルは番組情報がなくても出す', () => {
    expect(build([main], [])).toEqual([1]);
  });

  it('主チャンネルが表の対象にないときは、比べられないので、番組情報があるサブチャンネルを出す', () => {
    expect(build([sub, sub2], [at(12, 2, '20:00', 'ドラマ')])).toEqual([2]);
  });

  it('BSのサブチャンネル（末尾が2・3）も、主チャンネル（末尾が1）と同じ放送（番組名なし）だけなら出さない', () => {
    const bs = (id: number, serviceId: number, isSub: boolean): GuideChannel =>
      chan(id, serviceId, { type: 'BS', channel: 'BS13_0', networkId: 4, number: null, isSub });
    const programs = [
      at(10, 1, '20:00', '連続ドラマ'),
      at(12, 2, '20:00', '(番組名なし)'),
      at(14, 3, '20:00', '野球中継'),
    ];
    const columns = buildGuideColumns({
      channels: [bs(1, 141, false), bs(2, 142, true), bs(3, 143, true)],
      programs,
      type: 'BS',
      day: '2026-11-07',
      now,
    }).map((c) => c.channel.id);
    // 142は同じ放送のみなので出さない。143は違う番組があるので出す
    expect(columns).toEqual([1, 3]);
  });

  it('リモコンのキーが分からない局（番号なし）は、サブかどうか分からないので出す', () => {
    expect(build([chan(4, 1065, { number: null, isSub: false })], [])).toEqual([4]);
  });
});
