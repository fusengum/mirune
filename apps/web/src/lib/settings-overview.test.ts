import { describe, expect, it } from 'vitest';
import type { HomeStatus } from './home-messages';
import type { TunerPlan } from '@mirune/shared/domain';
import {
  type OverviewInput,
  ATTENTION_NONE,
  buildOverview,
  countFailedRevisions,
  currentSettingsRows,
  keepShortcutText,
  revisionFailedText,
  storageShortcutText,
} from './settings-overview';
import type { SummaryChannel } from './settings-summary';

const TB = 1e12;
const ALL = 16_777_215;
/** 19時から翌1時（19〜23時と0時） */
const NIGHT_MASK = (0xf80000 | 0x1) >>> 0;

const channel = (over: Partial<SummaryChannel> = {}): SummaryChannel => ({
  type: 'GR',
  timeshiftEnabled: true,
  keepHoursMask: NIGHT_MASK,
  ringDays: 2,
  retentionDays: 30,
  quality: 'standard',
  measuredGbPerHour: 10,
  measuredConverted: { standard: 2 },
  ...over,
});
const many = (n: number, over: Partial<SummaryChannel> = {}) =>
  Array.from({ length: n }, () => channel(over));

const okHome: HomeStatus = {
  tone: 'ok',
  items: [],
  alerts: [],
  alertInfo: [],
  noChannels: false,
  notices: [],
  updating: false,
  href: '/status',
};

const input = (over: Partial<OverviewInput> = {}): OverviewInput => ({
  home: okHome,
  channels: many(8),
  failedRevisions: 0,
  storages: [
    { kind: 'ring', totalBytes: 6 * TB },
    { kind: 'archive', totalBytes: 8 * TB },
  ],
  notifyConfigured: true,
  ...over,
});

describe('確認が必要な項目', () => {
  it('異常がなければ空（画面は「確認が必要な項目はありません。」）', () => {
    expect(buildOverview(input()).attention).toEqual([]);
    expect(ATTENTION_NONE).toBe('確認が必要な項目はありません。');
  });

  it('全録の状態の異常を、全録の状態への行き先つきで並べる', () => {
    const home: HomeStatus = {
      ...okHome,
      tone: 'danger',
      alerts: ['日テレの録画が止まっています。', '変換済みの保存先の空き容量が残り5 %です。'],
      href: '/status?type=GR',
    };
    const { attention } = buildOverview(input({ home }));
    expect(attention.map((a) => a.text)).toEqual(home.alerts);
    expect(attention.every((a) => a.href === '/status?type=GR' && a.tone === 'danger')).toBe(true);
  });

  it('反映の失敗は、全録の設定への行き先で足す', () => {
    const { attention } = buildOverview(input({ failedRevisions: 2 }));
    expect(attention).toHaveLength(1);
    expect(attention[0]).toMatchObject({ tone: 'danger', href: '/settings/recording' });
    expect(attention[0]?.text).toBe(revisionFailedText(2));
  });
});

describe('反映に失敗したままの版', () => {
  it('同じ対象で、あとに反映できた版があれば数えない', () => {
    expect(
      countFailedRevisions([
        { id: 3, target: 'mirakc_a', status: 'applied' },
        { id: 2, target: 'mirakc_a', status: 'failed' },
        { id: 4, target: 'mirakc_b', status: 'failed' },
        { id: 1, target: 'mirakc_b', status: 'applied' },
      ]),
    ).toBe(1);
    expect(countFailedRevisions([])).toBe(0);
  });
});

describe('よく行う変更', () => {
  it('現在の値を添えた5つの近道を、全録の設定・残す時間帯・通知・保存先へつなぐ', () => {
    const { shortcuts } = buildOverview(input());
    expect(shortcuts.map((s) => [s.title, s.current, s.href])).toEqual([
      ['全録する局を変更する', '現在：地デジ8局', '/settings/recording'],
      ['DR（放送画質）で視聴できる日数を変更する', '現在：2日', '/settings/recording'],
      ['残す番組を変更する', '現在：19時から翌1時の番組を30日', '/settings/keep-hours'],
      ['通知先を変更する', '現在：Discordに通知', '/settings/notify'],
      ['ディスクを追加する', '現在：全録の録画先6 TB、変換済みの保存先8 TB', '/settings/storage'],
    ]);
  });

  it('日数が局によって違うときは範囲で言う。全録する局がなければ「ありません」', () => {
    const varied = buildOverview(
      input({ channels: [channel({ ringDays: 1 }), channel({ ringDays: 3 })] }),
    );
    expect(varied.shortcuts[1]?.current).toBe('現在：局によって1日から3日');
    const none = buildOverview(input({ channels: [], notifyConfigured: false }));
    expect(none.shortcuts[0]?.current).toBe('現在：全録する局はありません');
    expect(none.shortcuts[2]?.current).toBe('現在：全録する局はありません');
    expect(none.shortcuts[3]?.current).toBe('現在：通知しない');
  });

  it('残す番組：すべて／局で違う／なし', () => {
    expect(keepShortcutText(many(2, { keepHoursMask: ALL }))).toBe('すべての番組を30日');
    expect(keepShortcutText([channel(), channel({ keepHoursMask: ALL })])).toBe(
      '残す時間帯は局によって異なります',
    );
    expect(keepShortcutText(many(2, { keepHoursMask: 0 }))).toBe('変換して残す番組はありません');
  });

  it('保存先：片方だけのとき、ないとき', () => {
    expect(storageShortcutText([{ kind: 'archive', totalBytes: 8 * TB }])).toBe(
      '変換済みの保存先8 TB',
    );
    expect(storageShortcutText([])).toBe('保存先を確認できません');
  });
});

describe('現在の設定', () => {
  const plan = (gr: number, bsCs = 0, any = 0) => ({ reserve: { gr, bsCs, any } }) as TunerPlan;
  const rows = (channels: SummaryChannel[], reserve = plan(1), reserveManaged = true) =>
    currentSettingsRows({ channels, plan: reserve, reserveManaged }).map((r) => [
      r.label,
      r.value,
      r.note,
    ]);

  it('全録する局は種類ごとに「・」で並べ、すべての時間帯を残すときは視聴できる期間を変換済みまで合わせて言う', () => {
    expect(
      rows([
        channel({ keepHoursMask: ALL, ringDays: 1, retentionDays: 7 }),
        channel({ type: 'BS', keepHoursMask: ALL, ringDays: 1, retentionDays: 7 }),
      ]),
    ).toEqual([
      ['全録する局', '地デジ1局・BS 1局', null],
      ['視聴できる期間', '7日', '（直近1日はDR（放送画質）、それより前は変換済み）'],
      ['予約録画と視聴', '同時に1番組', '（地デジ）'],
    ]);
  });

  it('一部の時間帯だけを残すときはDR（放送画質）の日数と、残す時間帯の日数', () => {
    expect(rows(many(2))[1]).toEqual([
      '視聴できる期間',
      '2日',
      '（DR（放送画質）。19時から翌1時の番組は、変換して30日）',
    ]);
    expect(rows(many(2, { keepHoursMask: 0 }))[1]).toEqual([
      '視聴できる期間',
      '2日',
      '（DR（放送画質）のみ）',
    ]);
    expect(rows([])[0]?.[1]).toBe('全録する局はありません');
  });

  it('DR（放送画質）のまま残すときは、「変換して」「変換済み」と言わない', () => {
    const drRows = (channels: SummaryChannel[]) =>
      currentSettingsRows({ channels, plan: plan(1), reserveManaged: true, storeMode: 'dr' });
    expect(drRows(many(2))[1]?.note).toBe(
      '（DR（放送画質）。19時から翌1時の番組は、DR（放送画質）のまま30日）',
    );
    expect(drRows([channel({ keepHoursMask: ALL, ringDays: 1, retentionDays: 7 })])[1]?.note).toBe(
      '（DR（放送画質））',
    );
    expect(keepShortcutText(many(2, { keepHoursMask: 0 }), true)).toBe(
      'そのあとも残す番組はありません',
    );
    expect(storageShortcutText([{ kind: 'archive', totalBytes: 8 * TB }], true)).toBe(
      '残す番組の保存先8 TB',
    );
  });

  it('予約録画と視聴は予約・視聴用のチューナーの台数で言い、Miruneで行わない構成では行を出さない', () => {
    expect(rows(many(1), plan(0))[2]?.slice(1)).toEqual([
      'できません',
      '（予約・視聴用のチューナーがありません）',
    ]);
    expect(rows(many(1), plan(2, 1))[2]?.slice(1)).toEqual([
      '地デジは同時に2番組',
      '（BS・CSは同時に1番組）',
    ]);
    expect(rows(many(1), plan(0, 0, 2))[2]?.slice(1)).toEqual([
      '同時に2番組',
      '（地デジとBS・CSを合わせて）',
    ]);
    expect(rows(many(1), plan(1), false).map((r) => r[0])).toEqual([
      '全録する局',
      '視聴できる期間',
    ]);
  });
});
