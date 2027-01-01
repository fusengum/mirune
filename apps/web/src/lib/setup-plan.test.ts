import { describe, expect, it } from 'vitest';
import { type SetupTaskResult, type SetupTaskView, decideTunerRoles } from '@mirune/shared/domain';
import {
  ALL_HOURS_MASK,
  type AutoStorageView,
  type RecommendChannel,
  type RecommendTuner,
  assignRolesByCount,
  autoStorageChecking,
  autoStorageReady,
  buildChannelDrafts,
  countBands,
  foundRows,
  isSameDisk,
  judgeCapacity,
  nextRevealCount,
  cardReaderBlocksPlayback,
  cardReaderState,
  decodedElsewhere,
  readinessItems,
  recommendChannels,
  roleCountsOf,
  storageSpaceOf,
} from './setup-plan';

const GB = 1e9;
const TB = 1e12;

const tuner = (id: number, band: RecommendTuner['band'], role: RecommendTuner['role']) => ({
  id,
  band,
  role,
  sortOrder: id,
});

/** 地デジの局（1局が1つの電波）。番号は3桁（「011」） */
const gr = (id: number, name: string, number: string | null, isSub = false): RecommendChannel => ({
  id,
  name,
  mirakcServiceId: 1000 + id,
  type: 'GR',
  transportGroup: `GR${isSub ? id - 1 : id}`,
  number,
  isSub,
});
const bs = (id: number, name: string): RecommendChannel => ({
  id,
  name,
  mirakcServiceId: 2000 + id,
  type: 'BS',
  transportGroup: `BS${id}`,
  number: null,
  isSub: false,
});

// 局の表の並び（検出の順）は番号の順ではない
const channels = [
  gr(1, 'TOKYO MX', '091'),
  gr(2, 'フジテレビ', '081'),
  gr(3, 'NHK総合', '011'),
  gr(4, 'NHK総合2', '012', true),
  gr(5, 'NHK Eテレ', '021'),
  gr(6, '日本テレビ', '041'),
  bs(7, 'NHK BS'),
];
const noReserve = { gr: 0, bsCs: 0 };

describe('recommendChannels（最初から選んでおく局）', () => {
  it('チューナーが足りないときは、リモコンの番号の若い順に本数分を選ぶ', () => {
    const picked = recommendChannels({
      tuners: [tuner(1, 'gr', 'timeshift'), tuner(2, 'gr', 'timeshift')],
      channels,
      minReserve: noReserve,
    });
    // NHK総合（1）とNHK Eテレ（2）
    expect([...picked]).toEqual([3, 5]);
  });

  it('BS・CSとサブチャンネルは、チューナーが余っていても最初は選ばない', () => {
    const picked = recommendChannels({
      tuners: [
        ...[1, 2, 3, 4, 5, 6, 7, 8].map((id) => tuner(id, 'any', 'timeshift')),
        tuner(9, 'bs_cs', 'timeshift'),
      ],
      channels,
      minReserve: noReserve,
    });
    expect([...picked].sort((a, b) => a - b)).toEqual([1, 2, 3, 5, 6]);
  });

  it('全録用でないチューナー（予約・視聴用、使わない）は数えない', () => {
    const picked = recommendChannels({
      tuners: [
        tuner(1, 'gr', 'timeshift'),
        tuner(2, 'gr', 'reserve'),
        tuner(3, 'gr', 'unused'),
        tuner(4, 'bs_cs', 'timeshift'),
      ],
      channels,
      minReserve: noReserve,
    });
    expect([...picked]).toEqual([3]);
  });

  it('全録用のチューナーがなければ何も選ばない。番号の分からない局は後ろ', () => {
    expect(recommendChannels({ tuners: [], channels, minReserve: noReserve }).size).toBe(0);
    const picked = recommendChannels({
      tuners: [tuner(1, 'gr', 'timeshift')],
      channels: [gr(1, '番号なし', null), gr(2, 'NHK総合', '011')],
      minReserve: noReserve,
    });
    expect([...picked]).toEqual([2]);
  });
});

describe('チューナーの本数と用途', () => {
  const pt3 = [
    { name: 's1', band: 'bs_cs' as const },
    { name: 't1', band: 'gr' as const },
    { name: 's2', band: 'bs_cs' as const },
    { name: 't2', band: 'gr' as const },
  ];
  const all = {
    gr: { timeshift: 2, reserve: 0 },
    bs_cs: { timeshift: 2, reserve: 0 },
    any: { timeshift: 0, reserve: 0 },
  };

  it('既定は全部を全録用にする', () => {
    const assigned = assignRolesByCount(pt3, all);
    expect(assigned.map((t) => t.role)).toEqual([
      'timeshift',
      'timeshift',
      'timeshift',
      'timeshift',
    ]);
    expect(countBands(assigned, 'timeshift')).toEqual({ gr: 2, bsCs: 2, any: 0 });
  });

  it('本数を減らすと、並びの先頭から全録用、次に予約・視聴用、残りは使わない', () => {
    const assigned = assignRolesByCount(pt3, {
      ...all,
      gr: { timeshift: 1, reserve: 1 },
      bs_cs: { timeshift: 0, reserve: 1 },
    });
    expect(assigned.map((t) => `${t.name}:${t.role}`)).toEqual([
      's1:reserve',
      't1:timeshift',
      's2:unused',
      't2:reserve',
    ]);
    expect(roleCountsOf(assigned)).toEqual({
      gr: { total: 2, timeshift: 1, reserve: 1 },
      bs_cs: { total: 2, timeshift: 0, reserve: 1 },
      any: { total: 0, timeshift: 0, reserve: 0 },
    });
  });

  it('本数が多すぎても、ある分だけ割り当てる', () => {
    const assigned = assignRolesByCount(pt3, { ...all, gr: { timeshift: 5, reserve: 3 } });
    expect(assigned.filter((t) => t.band === 'gr').map((t) => t.role)).toEqual([
      'timeshift',
      'timeshift',
    ]);
  });
});

describe('buildChannelDrafts（全局まとめての値から、局ごとの下書きを作る）', () => {
  const defaults = { ringDays: 2, quality: 'standard' as const, retentionDays: 14 };
  const list = [
    { id: 1, ringStorageId: null },
    { id: 2, ringStorageId: null },
  ];

  it('選んだ局のみ全録にし、どの局にも同じ値を入れる', () => {
    const drafts = buildChannelDrafts({
      channels: list,
      selected: new Set([2]),
      defaults,
      keepHoursMode: 'all',
      masks: new Map([[2, 0b111]]),
      ringStorageId: 9,
    });
    expect(drafts['1']).toMatchObject({
      timeshiftEnabled: false,
      ringDays: 2,
      quality: 'standard',
    });
    expect(drafts['2']).toEqual({
      timeshiftEnabled: true,
      ringDays: 2,
      quality: 'standard',
      retentionDays: 14,
      // 「1日中残す」なら、前に選んだ時間帯があってもすべての時間
      keepHoursMask: ALL_HOURS_MASK,
      ringStorageId: 9,
    });
  });

  it('「残す時間帯を選ぶ」なら、局ごとに選んだ時間帯を入れる（選んでいない局は1日中）', () => {
    const drafts = buildChannelDrafts({
      channels: list,
      selected: new Set([1, 2]),
      defaults,
      keepHoursMode: 'pick',
      masks: new Map([[2, 0b111]]),
      ringStorageId: null,
    });
    expect(drafts['1']?.keepHoursMask).toBe(ALL_HOURS_MASK);
    expect(drafts['2']?.keepHoursMask).toBe(0b111);
    expect(drafts['2']?.ringStorageId).toBeNull();
  });
});

describe('judgeCapacity（必要な容量が空きに収まるか）', () => {
  const disk = { totalBytes: 4 * TB, freeBytes: 2.7 * TB };

  it('同じディスク：DR（放送画質）と変換済みの番組の合計が空きに収まれば「収まります」', () => {
    expect(
      judgeCapacity({ ringBytes: 100 * GB, convertedBytes: 80 * GB, ring: disk, archive: disk }),
    ).toEqual({ level: 'ok', needBytes: 180 * GB, freeBytes: 2.7 * TB, sameDisk: true });
  });

  it('同じディスク：DR（放送画質）は収まるが、合計が収まらなければ変換済みの番組が足りない', () => {
    const judged = judgeCapacity({
      ringBytes: 1.5 * TB,
      convertedBytes: 2 * TB,
      ring: disk,
      archive: disk,
    });
    expect(judged.level).toBe('converted_tight');
    // 同じディスクの空きを2回数えない
    expect(judged.freeBytes).toBe(2.7 * TB);
  });

  it('DR（放送画質）が録画先の空きより大きければ進めない', () => {
    expect(
      judgeCapacity({ ringBytes: 3 * TB, convertedBytes: 0, ring: disk, archive: disk }).level,
    ).toBe('ring_short');
  });

  it('別のディスク：それぞれの空きで見る', () => {
    const archive = { totalBytes: 8 * TB, freeBytes: 6 * TB };
    const judged = judgeCapacity({
      ringBytes: 2.5 * TB,
      convertedBytes: 5 * TB,
      ring: disk,
      archive,
    });
    expect(judged).toMatchObject({ level: 'ok', sameDisk: false });
    expect(judged.freeBytes).toBeCloseTo(8.7 * TB, -3);
    expect(
      judgeCapacity({ ringBytes: 1 * TB, convertedBytes: 7 * TB, ring: disk, archive }).level,
    ).toBe('converted_tight');
  });

  it('保存先をまだ確認できていなければ「確認中」', () => {
    expect(
      judgeCapacity({ ringBytes: 1, convertedBytes: 1, ring: null, archive: disk }).level,
    ).toBe('unknown');
  });

  it('同じディスクの判定：容量が同じで、空きの差が小さい', () => {
    expect(isSameDisk(disk, { ...disk, freeBytes: disk.freeBytes - 5e8 })).toBe(true);
    expect(isSameDisk(disk, { ...disk, freeBytes: disk.freeBytes - 500 * GB })).toBe(false);
    expect(isSameDisk(disk, { totalBytes: 8 * TB, freeBytes: disk.freeBytes })).toBe(false);
  });

  it('登録済みの保存先から空きを出す（使えない保存先は数えない）', () => {
    const storages = [
      { kind: 'ring' as const, enabled: true, totalBytes: 4 * TB, usedBytes: 1.3 * TB },
      { kind: 'archive' as const, enabled: false, totalBytes: 4 * TB, usedBytes: 1 * TB },
    ];
    expect(storageSpaceOf(storages, 'ring')).toEqual({ totalBytes: 4 * TB, freeBytes: 2.7 * TB });
    expect(storageSpaceOf(storages, 'archive')).toBeNull();
  });
});

describe('保存先の自動の登録の状態', () => {
  const ready: AutoStorageView = {
    ring: { kind: 'ring', status: 'ready' },
    archive: { kind: 'archive', status: 'ready' },
  };

  it('両方とも登録済みで準備ができる。読めていないあいだは確認中', () => {
    expect(autoStorageReady(ready)).toBe(true);
    expect(autoStorageReady(null)).toBe(false);
    expect(autoStorageChecking(null)).toBe(true);
    expect(autoStorageChecking(ready)).toBe(false);
    const half: AutoStorageView = { ...ready, archive: { kind: 'archive', status: 'checking' } };
    expect(autoStorageReady(half)).toBe(false);
    expect(autoStorageChecking(half)).toBe(true);
  });
});

describe('readinessItems（準備の確認。分からない項目は出さない）', () => {
  const ready: AutoStorageView = {
    ring: { kind: 'ring', status: 'ready' },
    archive: { kind: 'archive', status: 'ready' },
  };

  it('何も分からなければ、何も出さない', () => {
    expect(
      readinessItems({ tunerCount: 0, storage: null, ringFreeBytes: null, gpu: null }),
    ).toEqual([]);
  });

  it('分かった項目のみを出す（カードリーダーは分からないので、項目がない）', () => {
    const items = readinessItems({
      tunerCount: 4,
      storage: ready,
      ringFreeBytes: 2.7 * TB,
      gpu: 'found',
    });
    expect(items).toEqual([
      { id: 'tuner', state: 'ok', tunerCount: 4 },
      { id: 'disk', state: 'ok', freeBytes: 2.7 * TB },
      { id: 'gpu', state: 'ok' },
    ]);
  });

  it('ディスクの行は、確認の結果が届くまでの間も場所を取る（holdDiskRow）。結果が届けば、その結果の行になる', () => {
    const base = { tunerCount: 2, ringFreeBytes: null, gpu: null, holdDiskRow: true } as const;
    const checking: AutoStorageView = { ...ready, ring: { kind: 'ring', status: 'checking' } };
    for (const storage of [null, checking]) {
      expect(readinessItems({ ...base, storage })).toEqual([
        { id: 'tuner', state: 'ok', tunerCount: 2 },
        { id: 'disk', state: 'wait' },
      ]);
    }
    expect(readinessItems({ ...base, storage: ready, ringFreeBytes: 2.7 * TB })).toEqual([
      { id: 'tuner', state: 'ok', tunerCount: 2 },
      { id: 'disk', state: 'ok', freeBytes: 2.7 * TB },
    ]);
  });

  it('ディスクは、確認中は出さず、書き込めないときは理由を付けて出す。GPUがなければ「見つからない」', () => {
    const checking: AutoStorageView = { ...ready, ring: { kind: 'ring', status: 'checking' } };
    expect(
      readinessItems({ tunerCount: 0, storage: checking, ringFreeBytes: null, gpu: 'missing' }),
    ).toEqual([{ id: 'gpu', state: 'ng' }]);
    const notWritable: AutoStorageView = {
      ...ready,
      ring: { kind: 'ring', status: 'not_writable', reason: 'permission' },
    };
    expect(
      readinessItems({ tunerCount: 0, storage: notWritable, ringFreeBytes: null, gpu: null }),
    ).toEqual([{ id: 'disk', state: 'ng', reason: 'permission' }]);
  });
});

describe('カードリーダーの確認（準備の確認の行）', () => {
  const task = (
    status: 'queued' | 'running' | 'done' | 'failed',
    result: Extract<SetupTaskResult, { kind: 'check-card-reader' }> | null = null,
  ): SetupTaskView => ({
    id: 1,
    kind: 'check-card-reader',
    status,
    progress: {},
    result,
    error: status === 'failed' ? 'x' : null,
    createdAt: '2026-11-11T00:00:00.000Z',
    finishedAt: null,
  });
  const done = (
    patch: Partial<Extract<SetupTaskResult, { kind: 'check-card-reader' }>>,
  ): SetupTaskView =>
    task('done', {
      kind: 'check-card-reader',
      configured: true,
      readerCount: 1,
      readerNames: ['Reader'],
      card: 'present',
      ...patch,
    });
  const state = (t: SetupTaskView | null, pattern: number | null = 1, showChecking = true) =>
    cardReaderState({ pattern, task: t, showChecking });

  it('結果から状態を決める', () => {
    expect(state(done({}))).toBe('ok');
    expect(state(done({ card: 'absent' }))).toBe('no_card');
    expect(state(done({ card: 'unresponsive' }))).toBe('no_response');
    expect(state(done({ readerCount: 0, readerNames: [], card: 'none' }))).toBe('no_reader');
    expect(state(task('failed'))).toBe('failed');
    expect(
      cardReaderState({ pattern: 1, task: null, requestFailed: true, showChecking: false }),
    ).toBe('failed');
  });

  it('確認中は、最初の確認の間は行を出さず、もう一度確認のときは出す', () => {
    expect(state(task('running'), 1, false)).toBeNull();
    expect(state(null, 1, false)).toBeNull();
    expect(state(task('running'), 1, true)).toBe('checking');
  });

  it('行を出さない構成：上流が復号するパターン4、カードリーダーを渡していない構成', () => {
    expect(state(done({}), 4)).toBeNull();
    expect(state(done({ configured: false, readerCount: 0, card: 'none' }))).toBeNull();
  });

  it('チューナーのあるマシンですべて復号しているときは、見つかったとき以外は行を出さない', () => {
    const elsewhere = (t: SetupTaskView | null, d: boolean | null = null) =>
      cardReaderState({
        pattern: 2,
        task: t,
        showChecking: true,
        detected: d,
        decodedElsewhere: true,
      });
    expect(elsewhere(done({ readerCount: 0, readerNames: [], card: 'none' }))).toBeNull();
    expect(elsewhere(done({ card: 'absent' }))).toBeNull();
    expect(elsewhere(task('running'))).toBeNull();
    expect(elsewhere(done({}))).toBe('ok');
    expect(elsewhere(task('failed'), true)).toBe('detected');
  });

  it('カードを確かめられないときだけ、進む前に確かめる', () => {
    expect(cardReaderBlocksPlayback('no_reader')).toBe(true);
    expect(cardReaderBlocksPlayback('no_card')).toBe(true);
    expect(cardReaderBlocksPlayback('no_response')).toBe(true);
    expect(cardReaderBlocksPlayback('ok')).toBe(false);
    expect(cardReaderBlocksPlayback('failed')).toBe(false);
    expect(cardReaderBlocksPlayback('checking')).toBe(false);
    expect(cardReaderBlocksPlayback(null)).toBe(false);
  });

  it('インストーラーが見つけたという結果は、最初の確認の間と、確認できなかったときに出す。見つからなかった結果は、確認できなかったときだけ出す（確認の結果があればそちらを使う）', () => {
    const detected = (t: SetupTaskView | null, d: boolean | null, showChecking = false) =>
      cardReaderState({ pattern: 1, task: t, showChecking, detected: d });
    expect(detected(task('running'), true)).toBe('detected');
    // 見つからなかった結果は、最初の確認の間は出さない（カードリーダーを渡していない構成では、確認の結果で行ごと消えるため）
    expect(detected(null, false)).toBeNull();
    expect(detected(task('running'), false)).toBeNull();
    expect(detected(task('queued'), false)).toBeNull();
    // 検出の結果がなければ、行を出さない
    expect(detected(task('running'), null)).toBeNull();
    // 「もう一度確認」の間は確認中
    expect(detected(task('running'), true, true)).toBe('checking');
    // 確認できなかったときは、検出の結果を出す（なければ「確認できませんでした」）
    expect(detected(task('failed'), true)).toBe('detected');
    expect(detected(task('failed'), null)).toBe('failed');
    expect(
      cardReaderState({
        pattern: 1,
        task: null,
        requestFailed: true,
        showChecking: true,
        detected: false,
      }),
    ).toBe('not_detected');
    // 確認の結果が出たら、検出の結果より優先する
    expect(detected(done({ card: 'absent' }), true)).toBe('no_card');
    expect(detected(done({}), false)).toBe('ok');
    // つないでいない構成と、上流が復号する構成は、検出の結果があっても行を出さない
    expect(detected(done({ configured: false, readerCount: 0, card: 'none' }), true)).toBeNull();
    expect(
      cardReaderState({ pattern: 4, task: null, showChecking: false, detected: true }),
    ).toBeNull();
  });

  it('検出した結果だけでは、カードの確認を促さない。行は検出済みなら使える、なければ要確認', () => {
    expect(cardReaderBlocksPlayback('detected')).toBe(false);
    expect(cardReaderBlocksPlayback('not_detected')).toBe(false);
    const base = { tunerCount: 0, storage: null, ringFreeBytes: null, gpu: null } as const;
    expect(readinessItems({ ...base, cardReader: 'detected' })).toEqual([
      { id: 'card', state: 'ok', card: 'detected' },
    ]);
    expect(readinessItems({ ...base, cardReader: 'not_detected' })).toEqual([
      { id: 'card', state: 'ng', card: 'not_detected' },
    ]);
  });

  it('準備の確認では、チューナーの次にカードリーダーを出す（確認中は確認中、ほかは要確認）', () => {
    const base = { tunerCount: 2, storage: null, ringFreeBytes: null, gpu: null } as const;
    expect(readinessItems({ ...base, cardReader: 'ok' })).toEqual([
      { id: 'tuner', state: 'ok', tunerCount: 2 },
      { id: 'card', state: 'ok', card: 'ok' },
    ]);
    expect(readinessItems({ ...base, cardReader: 'checking' })[1]).toMatchObject({ state: 'wait' });
    expect(readinessItems({ ...base, cardReader: 'no_card' })[1]).toMatchObject({ state: 'ng' });
    expect(readinessItems({ ...base, cardReader: null })).toHaveLength(1);
  });
});

describe('受信できた局の一覧（見つかった順に足す）', () => {
  const table = [
    { id: 1, type: 'GR' as const, name: 'NHK総合', number: '011', isSub: false },
    { id: 2, type: 'GR' as const, name: 'NHK総合2', number: '012', isSub: true },
    { id: 3, type: 'BS' as const, name: 'NHK BS', number: null, isSub: false },
  ];

  it('検出が終わったあとは、局の表の主チャンネルを並び順に出す', () => {
    expect(foundRows({ running: false, progressFound: undefined, channels: table })).toEqual([
      { key: 'c1', type: 'GR', name: 'NHK総合', number: '011' },
      { key: 'c3', type: 'BS', name: 'NHK BS', number: null },
    ]);
  });

  it('検出中：進み具合に見つかった局が入っていなければ（今の録画サーバー）、何も出さない', () => {
    expect(foundRows({ running: true, progressFound: undefined, channels: table })).toEqual([]);
  });

  it('検出中：進み具合に見つかった局が入ってきたら、見つかった順に出す（サブチャンネルは出さない）', () => {
    const rows = foundRows({
      running: true,
      progressFound: [
        { type: 'GR', name: '日本テレビ', number: '041' },
        { type: 'GR', name: '日テレ2', number: '042', isSub: true },
        { type: 'GR', name: 'NHK総合', number: '011' },
      ],
      channels: table,
    });
    expect(rows.map((r) => r.name)).toEqual(['日本テレビ', 'NHK総合']);
    // 行の鍵は届いた順で変わらない（あとから届いた行だけが新しく入る）
    expect(rows.map((r) => r.key)).toEqual(['p0:GR:日本テレビ', 'p1:GR:NHK総合']);
  });

  it('見せる行は1つずつ進み、届いた数で止まる', () => {
    expect(nextRevealCount(0, 3)).toBe(1);
    expect(nextRevealCount(2, 3)).toBe(3);
    expect(nextRevealCount(3, 3)).toBe(3);
    expect(nextRevealCount(5, 3)).toBe(3);
  });
});

describe('recommendChannels（使い方をMiruneが自動で決めるとき）', () => {
  it('同じ関数で決めた用途で録れる分だけを、番号の若い順に選ぶ（予約録画と視聴のために1台残す）', () => {
    // 予約・視聴用で始めたチューナー3台：全録できるのは台数−1＝2局
    const tuners = [
      tuner(1, 'gr', 'reserve'),
      tuner(2, 'gr', 'reserve'),
      tuner(3, 'gr', 'reserve'),
    ];
    const decide = (trial: ReadonlySet<number>) => {
      const plan = decideTunerRoles({
        tuners: tuners.map((t) => ({ ...t, role: t.role })),
        channels: channels.map((c) => ({
          id: c.id,
          name: c.name,
          mirakcServiceId: c.mirakcServiceId,
          type: c.type,
          transportGroup: c.transportGroup,
          timeshiftEnabled: trial.has(c.id),
        })),
        reserveManaged: true,
      });
      return !plan.overKeep && plan.assignment.shortages.length === 0;
    };
    const picked = recommendChannels({ tuners, channels, minReserve: noReserve, decide });
    expect([...picked]).toEqual([3, 5]);
  });

  it('予約録画と視聴の準備をしない構成は、チューナーを残さず、台数ぶん選ぶ', () => {
    const tuners = [tuner(1, 'gr', 'timeshift'), tuner(2, 'gr', 'timeshift')];
    const decide = (trial: ReadonlySet<number>) => {
      const plan = decideTunerRoles({
        tuners,
        channels: channels.map((c) => ({
          id: c.id,
          name: c.name,
          mirakcServiceId: c.mirakcServiceId,
          type: c.type,
          transportGroup: c.transportGroup,
          timeshiftEnabled: trial.has(c.id),
        })),
        reserveManaged: false,
      });
      return !plan.overKeep && plan.assignment.shortages.length === 0;
    };
    expect(recommendChannels({ tuners, channels, minReserve: noReserve, decide }).size).toBe(2);
  });
});

describe('decodedElsewhere', () => {
  const host = (
    id: number,
    kind: 'local' | 'mirakc',
    decodeDetected: 'upstream' | 'server' | null,
  ) => ({
    id,
    kind,
    decodeSetting: 'auto' as const,
    decodeDetected,
  });
  const tuner = (hostId: number, role: 'timeshift' | 'reserve' | 'unused' = 'timeshift') => ({
    hostId,
    band: 'any' as const,
    role,
  });

  it('使うチューナーがすべてマシン側で復号するマシンにあるときのみtrue', () => {
    const hosts = [
      host(1, 'local', null),
      host(2, 'mirakc', 'upstream'),
      host(3, 'mirakc', 'server'),
    ];
    expect(decodedElsewhere({ hosts, tuners: [tuner(2), tuner(1, 'unused')] })).toBe(true);
    expect(decodedElsewhere({ hosts, tuners: [tuner(2), tuner(1)] })).toBe(false);
    expect(decodedElsewhere({ hosts, tuners: [tuner(2), tuner(3)] })).toBe(false);
    expect(decodedElsewhere({ hosts, tuners: [] })).toBe(false);
  });
});
