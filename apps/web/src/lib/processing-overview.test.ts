import { describe, expect, it } from 'vitest';
import type { CmStatus } from './cm-status';
import type { ConvertStatus } from './convert-status';
import { EMPTY_EXPORT_STATUS } from './export-status-wire';
import {
  type ProcessingOverviewItem,
  buildProcessingOverview,
  isProblemState,
  orderOverview,
  sectionOpenByDefault,
} from './processing-overview';
import type { ProcessingStatus } from './processing-status-wire';
import { EMPTY_STORE_COPY_STATUS } from './store-copy-status-wire';

/* 「処理の状況」の上の要約：処理ごとの状態と件数、問題のあるものを先に並べること */

const at = new Date('2026-12-31T12:00:00Z');
const program = (mediaId: number) => ({
  mediaId,
  programName: `番組${mediaId}`,
  channelName: 'テスト局',
  startAt: at,
  durationMs: 1_800_000,
});
const machine = {
  label: 'このマシン',
  available: true,
  concurrency: 1,
  windowStart: null,
  windowEnd: null,
};

function convert(overrides: Partial<ConvertStatus> = {}): ConvertStatus {
  return {
    active: [],
    queuedCount: 0,
    queuedUrgentCount: 0,
    queuedTop: [],
    recent: [],
    cancelled: [],
    failedCount: 0,
    machines: [machine],
    hour: 12,
    generatedAt: at,
    ...overrides,
  };
}

function cm(overrides: Partial<CmStatus> = {}): CmStatus {
  return {
    used: true,
    queueReadable: true,
    mismatch: [],
    logo: { active: [], waiting: 0 },
    detect: { active: [], waiting: 0 },
    failures: { count: 0, items: [] },
    machines: [
      { name: 'server', label: 'このマシン', available: true, windowStart: null, windowEnd: null },
    ],
    gate: {
      draining: false,
      urgentWaiting: 0,
      cmLogoBusy: false,
      transcodes: {},
      slots: {},
      convertPending: 0,
    },
    hour: 12,
    ...overrides,
  };
}

function status(overrides: Partial<ProcessingStatus> = {}): ProcessingStatus {
  return {
    storeMode: 'convert',
    recordingNames: {},
    convert: convert(),
    cm: cm(),
    keepCopy: { copying: [], pendingCount: 0 },
    storeCopy: EMPTY_STORE_COPY_STATUS,
    caption: { readable: true, waiting: 0, active: 0 },
    transcript: { visible: false, readable: true, waiting: 0, running: 0 },
    telop: { visible: false, readable: true, waiting: 0, running: 0 },
    export: EMPTY_EXPORT_STATUS,
    ...overrides,
  };
}

const keys = (items: ProcessingOverviewItem[]) => items.map((i) => i.key);
const find = (items: ProcessingOverviewItem[], key: string) => {
  const found = items.find((i) => i.key === key);
  if (found === undefined) throw new Error(`no ${key}`);
  return found;
};

describe('buildProcessingOverview', () => {
  it('何もないとき：出す区画のみを、もとの順で並べ、どれも「処理なし」', () => {
    const items = buildProcessingOverview(status());
    expect(keys(items)).toEqual(['convert', 'cm', 'keepCopy', 'caption']);
    expect(items.every((i) => i.state === 'idle')).toBe(true);
    expect(find(items, 'convert').stateText).toBe('処理なし');
    expect(find(items, 'convert').counts.map((c) => `${c.label} ${c.text}`)).toEqual([
      '変換中 0本',
      '変換待ち 0本',
      '変換に失敗 0本',
    ]);
    expect(find(items, 'caption').counts.map((c) => c.text)).toEqual(['0件', '0件']);
  });

  it('文字起こし・テロップ・バックアップ・DR（放送画質）を残す処理は、使用しているときのみ出す', () => {
    const items = buildProcessingOverview(
      status({
        storeMode: 'dr',
        transcript: { visible: true, readable: true, waiting: 2, running: 0 },
        telop: { visible: true, readable: true, waiting: 0, running: 1 },
        export: { ...EMPTY_EXPORT_STATUS, visible: true },
      }),
    );
    expect(keys(items)).toEqual([
      'storeCopy',
      'cm',
      'keepCopy',
      'caption',
      'transcript',
      'telop',
      'export',
      'convert',
    ]);
    // DR（放送画質）のまま残す間、変換が何もなければ「使用していません」で最後に置く
    expect(find(items, 'convert').state).toBe('off');
    expect(find(items, 'convert').counts).toEqual([]);
    expect(find(items, 'transcript').state).toBe('waiting');
    expect(find(items, 'telop').state).toBe('busy');
  });

  it('変換：実行中・待ち・失敗・マシンがない', () => {
    expect(
      find(buildProcessingOverview(status({ convert: convert({ queuedCount: 3 }) })), 'convert')
        .state,
    ).toBe('waiting');
    const busy = convert({
      active: [
        {
          ...program(1),
          overwriteAt: null,
          kept: false,
          stage: 'encoding',
          percent: 10,
          etaSec: null,
          machine: null,
        },
      ],
    });
    expect(find(buildProcessingOverview(status({ convert: busy })), 'convert').state).toBe('busy');
    const noMachine = convert({ queuedCount: 2, machines: [] });
    expect(find(buildProcessingOverview(status({ convert: noMachine })), 'convert').state).toBe(
      'warn',
    );
    const failed = buildProcessingOverview(status({ convert: convert({ failedCount: 2 }) }));
    const item = find(failed, 'convert');
    expect(item.state).toBe('failed');
    expect(item.stateText).toBe('失敗あり');
    expect(item.counts[2]).toEqual({ label: '変換に失敗', text: '2本', tone: 'danger' });
  });

  it('処理中の1本：番組名・進み具合・残り時間・ほかの数を出し、実行中の数は件数から外す', () => {
    const active = (mediaId: number, percent: number | null, etaSec: number | null) => ({
      ...program(mediaId),
      overwriteAt: null,
      kept: false,
      stage: 'encoding' as const,
      percent,
      etaSec,
      machine: null,
    });
    const item = find(
      buildProcessingOverview(
        status({ convert: convert({ active: [active(1, 23.7, 2160), active(2, 5, null)] }) }),
      ),
      'convert',
    );
    expect(item.now).toEqual({ name: '番組1', percent: 23.7, etaSec: 2160, othersText: 'ほか1本' });
    expect(item.counts.map((c) => c.label)).toEqual(['変換待ち', '変換に失敗']);
    // 処理中がなければ出さず、件数は今までどおり
    const idle = find(buildProcessingOverview(status()), 'convert');
    expect(idle.now).toBeNull();
    expect(idle.counts).toHaveLength(3);
  });

  it('処理中の1本（字幕・文字起こし）：番組名の分かる録画のみ。進み具合は分かるものだけ', () => {
    const overview = buildProcessingOverview(
      status({
        recordingNames: { 7: 'ニュース７', 8: 'ブラタモリ' },
        caption: {
          readable: true,
          waiting: 18,
          active: 2,
          current: [
            { recordingId: 99, percent: null },
            { recordingId: 7, percent: null },
          ],
        },
        transcript: {
          visible: true,
          readable: true,
          waiting: 0,
          running: 1,
          current: [{ recordingId: 8, percent: 40 }],
        },
      }),
    );
    const caption = find(overview, 'caption');
    expect(caption.now).toEqual({
      name: 'ニュース７',
      percent: null,
      etaSec: null,
      othersText: null,
    });
    expect(caption.counts.map((c) => c.label)).toEqual(['待ち']);
    expect(find(overview, 'transcript').now?.percent).toBe(40);
    // 番組名が1つも分からなければ、今までどおり実行中の数を出す
    const unnamed = find(
      buildProcessingOverview(
        status({
          caption: {
            readable: true,
            waiting: 0,
            active: 1,
            current: [{ recordingId: 1, percent: null }],
          },
        }),
      ),
      'caption',
    );
    expect(unnamed.now).toBeNull();
    expect(unnamed.counts[0]).toMatchObject({ label: '実行中', text: '1件' });
  });

  it('CMスキップ：使用していない・読めない・合わなくなった疑い。位置が不明の番組だけでは問題としない', () => {
    expect(find(buildProcessingOverview(status({ cm: cm({ used: false }) })), 'cm').state).toBe(
      'off',
    );
    expect(
      find(buildProcessingOverview(status({ cm: cm({ queueReadable: false }) })), 'cm').state,
    ).toBe('unreadable');
    expect(
      find(
        buildProcessingOverview(status({ cm: cm({ mismatch: [{ channelId: 1, name: 'A局' }] }) })),
        'cm',
      ).state,
    ).toBe('warn');
    const failures = find(
      buildProcessingOverview(status({ cm: cm({ failures: { count: 4, items: [] } }) })),
      'cm',
    );
    expect(failures.state).toBe('idle');
    expect(failures.counts[2]?.tone).toBe('warn');
  });

  it('バックアップ：失敗と一時停止は問題、読めない字幕の取り出しは「読み込みに失敗」', () => {
    const exp = { ...EMPTY_EXPORT_STATUS, visible: true };
    expect(
      find(buildProcessingOverview(status({ export: { ...exp, failedCount: 1 } })), 'export').state,
    ).toBe('failed');
    expect(
      find(buildProcessingOverview(status({ export: { ...exp, held: true } })), 'export').state,
    ).toBe('warn');
    const caption = find(
      buildProcessingOverview(status({ caption: { readable: false, waiting: 0, active: 0 } })),
      'caption',
    );
    expect(caption.state).toBe('unreadable');
    expect(caption.counts).toEqual([]);
  });

  it('問題のある区画を先に出す（同じ組の中はもとの順）', () => {
    const items = buildProcessingOverview(
      status({
        caption: { readable: false, waiting: 0, active: 0 },
        keepCopy: { copying: [], pendingCount: 2 },
        cm: cm({ used: false }),
        convert: convert({ failedCount: 1 }),
      }),
    );
    expect(keys(items)).toEqual(['convert', 'caption', 'keepCopy', 'cm']);
  });
});

describe('orderOverview', () => {
  it('並べ替えても、もとの配列は変えない', () => {
    const items = buildProcessingOverview(status({ cm: cm({ used: false }) }));
    const before = keys(items);
    const reordered = orderOverview([...items].reverse());
    expect(keys(reordered)).toEqual(['caption', 'keepCopy', 'convert', 'cm']);
    expect(keys(items)).toEqual(before);
  });
});

describe('sectionOpenByDefault・isProblemState', () => {
  it('何もない・使用していない区画は閉じ、ほかは開く', () => {
    expect(sectionOpenByDefault('idle')).toBe(false);
    expect(sectionOpenByDefault('off')).toBe(false);
    expect(sectionOpenByDefault('waiting')).toBe(true);
    expect(sectionOpenByDefault('busy')).toBe(true);
    expect(sectionOpenByDefault('failed')).toBe(true);
  });
  it('スマートフォンの幅では、問題のある区画のみを開く', () => {
    expect(sectionOpenByDefault('busy', true)).toBe(false);
    expect(sectionOpenByDefault('waiting', true)).toBe(false);
    expect(sectionOpenByDefault('warn', true)).toBe(true);
    expect(sectionOpenByDefault('unreadable', true)).toBe(true);
  });
  it('失敗・読み込みの失敗・確認が必要のみが問題', () => {
    expect(['failed', 'unreadable', 'warn'].every((s) => isProblemState(s as never))).toBe(true);
    expect(['busy', 'waiting', 'idle', 'off'].some((s) => isProblemState(s as never))).toBe(false);
  });
});
