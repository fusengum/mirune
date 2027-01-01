import { describe, expect, it } from 'vitest';
import { type TunerPlan, estimateCapacity } from '@mirune/shared/domain';
import type { ApplyImpact } from './apply-impact';
import {
  type BandStorage,
  type SummaryChannel,
  RESULT_NO_CHANNELS,
  buildResultBand,
  capacityBand,
  freeBytesOf,
  keepHoursBandText,
  keepHoursText,
  reflectionNotices,
  resultSentence,
  stationsText,
  tunerSentence,
  tuningNotices,
} from './settings-summary';

const GB = 1e9;
const TB = 1e12;
const ALL = 16_777_215;
/** 19時から翌1時（19〜23時と0時） */
const NIGHT_MASK = (0xf80000 | 0x1) >>> 0;

/** 容量の計算を簡単にする：DRは10 GB/時、変換済みは標準で2 GB/時 */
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

describe('keepHoursText', () => {
  it('すべて／なし', () => {
    expect(keepHoursText(ALL)).toEqual({ text: 'すべて', all: true });
    expect(keepHoursText(0)).toBeNull();
  });
  it('0時をまたぐ区間は「翌」で言う', () => {
    expect(keepHoursText(NIGHT_MASK)?.text).toBe('19時から翌1時');
  });
  it('0時をまたがない区間と、24時までの区間', () => {
    expect(keepHoursText(0b11_1000_0000)?.text).toBe('7時から10時');
    expect(keepHoursText(0xf80000)?.text).toBe('19時から24時');
  });
  it('区間が2つなら「と」でつなぎ、3つ以上は「選択した時間帯」', () => {
    expect(keepHoursText(0b1000_0000_0000_1000_0000)?.text).toBe('7時から8時と19時から20時');
    expect(keepHoursText(0b1_0101_0100)?.text).toBe('選択した時間帯');
  });
});

describe('stationsText', () => {
  it('地デジのみ', () => {
    expect(stationsText(many(8))).toBe('地デジ8局');
  });
  it('放送の種類が複数あるときは、ひとつ目から順に「と」でつなぐ', () => {
    expect(stationsText([...many(8), ...many(4, { type: 'BS' })])).toBe('地デジ8局とBS 4局');
    expect(stationsText([...many(8), ...many(4, { type: 'BS' }), ...many(2, { type: 'CS' })])).toBe(
      '地デジ8局、BS 4局とCS 2局',
    );
  });
});

describe('resultSentence', () => {
  it('全録する局がなければ、局を選択するよう案内する', () => {
    expect(resultSentence([])).toBe(RESULT_NO_CHANNELS);
    expect(resultSentence(many(3, { timeshiftEnabled: false }))).toBe(RESULT_NO_CHANNELS);
  });

  it('日数がそろっているとき（設計書の形）', () => {
    // DR 8局 × 2日 × 24時間 × 10 GB = 3840 GB、変換済み 8局 × 6時間 × 30日 × 2 GB = 2880 GB
    expect(resultSentence(many(8))).toBe(
      '地デジ8局を、DR（放送画質）で2日さかのぼって視聴できます。19時から翌1時の番組は、変換して30日視聴できます。必要な容量は約6.72 TBです。',
    );
  });

  it('全録しない局は数えず、容量にも入れない', () => {
    expect(resultSentence([...many(2), ...many(5, { timeshiftEnabled: false })])).toContain(
      '地デジ2局を、DR（放送画質）で2日',
    );
  });

  it('日数が局によって違うとき', () => {
    const text = resultSentence([
      channel({ ringDays: 1, retentionDays: 7 }),
      channel({ ringDays: 3, retentionDays: 30 }),
    ]);
    expect(text).toContain(
      '地デジ2局を、DR（放送画質）で局によって1日から3日さかのぼって視聴できます。',
    );
    expect(text).toContain('変換して局によって7日から30日視聴できます。');
  });

  it('残す時間帯がすべて／一部／なし', () => {
    expect(resultSentence(many(2, { keepHoursMask: ALL }))).toContain(
      '地デジ2局を、30日さかのぼって視聴できます。直近2日はDR（放送画質）で、それより前は変換済みで視聴できます。',
    );
    expect(resultSentence(many(2, { keepHoursMask: 0 }))).toContain(
      '変換して残す番組はありません。',
    );
    expect(resultSentence(many(2, { keepHoursMask: 0 }))).not.toContain('の番組は、変換して');
  });

  it('すべての時間帯でも、DR（放送画質）より長く残さないときは、DRの日数で言う', () => {
    expect(
      resultSentence(many(2, { keepHoursMask: ALL, ringDays: 7, retentionDays: 7 })),
    ).toContain(
      '地デジ2局を、DR（放送画質）で7日さかのぼって視聴できます。すべての番組は、変換して7日視聴できます。',
    );
  });

  it('地デジ1局とBS 1局、DR 1日、すべての時間帯を7日の形', () => {
    expect(
      resultSentence([
        channel({ keepHoursMask: ALL, ringDays: 1, retentionDays: 7 }),
        channel({ type: 'BS', keepHoursMask: ALL, ringDays: 1, retentionDays: 7 }),
      ]),
    ).toMatch(
      /^地デジ1局とBS 1局を、7日さかのぼって視聴できます。直近1日はDR（放送画質）で、それより前は変換済みで視聴できます。必要な容量は約/,
    );
  });

  it('残す時間帯が局によって違うときは、違うと言う', () => {
    const text = resultSentence([channel(), channel({ keepHoursMask: ALL })]);
    expect(text).toContain('変換して残す時間帯は、局によって異なります。番組は30日視聴できます。');
  });

  it('時間帯を残さない局は、番組を残す期間の範囲に入れない', () => {
    const text = resultSentence([
      channel({ retentionDays: 30 }),
      channel({ keepHoursMask: 0, retentionDays: 90 }),
    ]);
    expect(text).toContain('変換して残す時間帯は、局によって異なります。番組は30日視聴できます。');
  });

  it('放送の種類が複数あるとき', () => {
    expect(resultSentence([...many(8), ...many(4, { type: 'BS' })])).toContain(
      '地デジ8局とBS 4局を、DR（放送画質）で2日さかのぼって視聴できます。',
    );
  });

  it('必要な容量は、残す時間帯の画面と同じ見積もりを使用する', () => {
    const channels = many(8);
    const estimate = estimateCapacity(channels);
    expect(estimate.ringBytes + estimate.convertedBytes).toBeCloseTo(6720 * GB, -6);
    expect(resultSentence(channels)).toContain('必要な容量は約6.72 TBです。');
  });

  it('画質を変更すると、必要な容量の文が変わる', () => {
    const standard = resultSentence(many(8));
    const high = resultSentence(many(8, { quality: 'high', measuredConverted: null }));
    expect(high).not.toBe(standard);
  });

  it('DR（放送画質）のまま残すときは「DR（放送画質）のまま」と言い、残す番組もDRの大きさで数える', () => {
    // 局1つ：DR 2日×24時間×10 GB = 480 GB、残す番組 6時間×10 GB×30日 = 1800 GB
    expect(resultSentence(many(1), 'dr')).toBe(
      '地デジ1局を、DR（放送画質）で2日さかのぼって視聴できます。19時から翌1時の番組は、DR（放送画質）のまま30日視聴できます。必要な容量は約2.28 TBです。',
    );
    expect(resultSentence(many(2, { keepHoursMask: ALL, ringDays: 2 }), 'dr')).toContain(
      '地デジ2局を、DR（放送画質）で30日さかのぼって視聴できます。',
    );
    expect(resultSentence(many(2, { keepHoursMask: 0 }), 'dr')).toContain(
      'そのあとも残す番組はありません。',
    );
    expect(resultSentence([channel(), channel({ keepHoursMask: ALL })], 'dr')).not.toContain(
      '変換',
    );
  });
});

describe('tunerSentence', () => {
  const base: TunerPlan = {
    assignment: {
      moved: [],
      assignments: [
        { transportGroup: 'GR27', type: 'GR', tunerId: 1, mirakcServiceIds: [1, 2] },
        { transportGroup: 'GR25', type: 'GR', tunerId: 2, mirakcServiceIds: [3] },
      ],
      shortages: [],
    },
    needed: { gr: 2, bsCs: 0 },
    timeshift: { gr: 2, bsCs: 0, any: 0 },
    reserve: { gr: 2, bsCs: 0, any: 0 },
    unused: 0,
    timeshiftSpare: 0,
    issues: [],
    ok: true,
  };
  it('録画できて、地デジのみの予約・視聴用があるとき', () => {
    expect(tunerSentence(base)).toBe(
      '全録する3局をすべて録画できます。同時に2番組まで、予約録画と視聴ができます。',
    );
  });
  it('予約・視聴用がないとき。番組表の文は、全録していない局の番組表に影響するときのみ添える', () => {
    const none = { ...base, reserve: { gr: 0, bsCs: 0, any: 0 } };
    expect(tunerSentence(none)).toContain(
      '予約・視聴用のチューナーがありません。予約録画と視聴はできません。',
    );
    expect(tunerSentence(none)).not.toContain('番組表');
    expect(tunerSentence(none, true, true)).toContain(
      '予約録画と視聴はできません。全録していない局の番組表も更新されません。',
    );
  });
  it('共用のチューナーがあるときは、合わせた上限を言う', () => {
    expect(tunerSentence({ ...base, reserve: { gr: 1, bsCs: 1, any: 1 } })).toContain(
      '地デジとBS・CSを合わせて、同時に3番組まで',
    );
  });
  it('地デジとBS・CSで台数が違うとき', () => {
    expect(tunerSentence({ ...base, reserve: { gr: 2, bsCs: 1, any: 0 } })).toContain(
      '地デジは同時に2番組まで、BS・CSは同時に1番組まで',
    );
  });
  it('足りないとき、全録する局がないときは文を表示しない', () => {
    expect(
      tunerSentence({
        ...base,
        ok: false,
        issues: [{ kind: 'timeshift_shortage', shortage: 1, channelNames: ['日テレ'] }],
      }),
    ).toBeNull();
    expect(
      tunerSentence({ ...base, assignment: { moved: [], assignments: [], shortages: [] } }),
    ).toBeNull();
  });
});

describe('tuningNotices：予約・視聴用が0台', () => {
  const tuning = {
    roleMode: 'manual' as const,
    reserveManaged: true,
    shards: false,
    pattern: null,
    maintenanceTime: '04:00',
    releasable: 0,
    usesShared: false,
  };
  it('0台のときは橙の注意を出す。台数の文が同じことを言っているときは重ねない', () => {
    expect(tuningNotices({ ...tuning, reserveNone: true, guide: true })).toEqual([
      {
        tone: 'warn',
        text: '予約・視聴用のチューナーがありません。予約録画と視聴はできません。全録していない局の番組表も更新されません。',
      },
    ]);
    expect(tuningNotices({ ...tuning, reserveNone: true }, true)).toEqual([]);
    expect(tuningNotices(tuning)).toEqual([]);
  });
});

describe('capacityBand', () => {
  const ring = (totalBytes: number): BandStorage => ({
    kind: 'ring',
    enabled: true,
    totalBytes,
    usedBytes: 0,
  });
  const archive = (totalBytes: number, usedBytes = 0): BandStorage => ({
    kind: 'archive',
    enabled: true,
    totalBytes,
    usedBytes,
  });
  const estimate = estimateCapacity(many(8)); // DR 3840 GB、変換済み 2880 GB

  it('収まるときは目盛りのみ', () => {
    const band = capacityBand(estimate, [ring(6 * TB), archive(8 * TB)]);
    expect(band.notices).toEqual([]);
    expect(band.meters.map((m) => [m.label, m.text, m.over])).toEqual([
      ['全録の録画先（DR（放送画質））', '3.84 TB／6 TB', false],
      ['変換済みの保存先', '2.88 TB／8 TB', false],
    ]);
  });

  it('録画先が足りないときは、足りない量と直し方を言う', () => {
    const band = capacityBand(estimate, [ring(3 * TB), archive(8 * TB)]);
    expect(band.notices).toEqual([
      {
        tone: 'danger',
        text: '全録の録画先の容量が約840 GB足りません。DR（放送画質）で視聴できる日数を短くするか、ディスクを追加してください。',
      },
    ]);
    expect(band.meters[0]?.over).toBe(true);
  });

  it('保存先が足りないときは、時間帯と期間を直し方にする', () => {
    const band = capacityBand(estimate, [ring(6 * TB), archive(2 * TB)]);
    expect(band.notices[0]?.text).toBe(
      '変換済みの保存先の容量が約880 GB足りません。残す時間帯を絞るか、変換済みの保持期間を短くしてください。',
    );
  });

  it('録画先と保存先が同じディスクなら、1つの目盛りにまとめる', () => {
    const band = capacityBand(estimate, [ring(6 * TB), archive(6 * TB)]);
    expect(band.meters).toHaveLength(1);
    expect(band.meters[0]?.label).toBe('録画先と保存先');
    expect(band.notices).toEqual([
      {
        tone: 'danger',
        text: '録画先と保存先の容量が約720 GB足りません。DR（放送画質）で視聴できる日数を短くするか、残す時間帯を絞るか、ディスクを追加してください。',
      },
    ]);
  });

  it('DR（放送画質）のまま残すときは、保存先を「残す番組の保存先」と呼ぶ', () => {
    const band = capacityBand(
      estimateCapacity(many(8), 'dr'),
      [ring(6 * TB), archive(2 * TB)],
      'dr',
    );
    expect(band.meters[1]?.label).toBe('残す番組の保存先');
    expect(band.notices[0]?.text).toBe(
      '残す番組の保存先の容量が約12.4 TB足りません。残す時間帯を絞るか、番組の保持期間を短くしてください。',
    );
  });

  it('freeBytesOfは録画先と保存先の空きの合計。同じディスクなら1回だけ数える', () => {
    expect(freeBytesOf([])).toBeNull();
    expect(freeBytesOf([ring(6 * TB), archive(8 * TB, 2 * TB)])).toBe(12 * TB);
    expect(freeBytesOf([ring(6 * TB), archive(6 * TB)])).toBe(6 * TB);
    expect(freeBytesOf([archive(8 * TB, 2 * TB)])).toBe(6 * TB);
  });

  it('保存先がなければ目盛りを出さず、全録する局がなければ何も表示しない', () => {
    expect(capacityBand(estimate, []).meters).toEqual([]);
    expect(capacityBand(estimateCapacity([]), [ring(1 * TB)])).toEqual({
      meters: [],
      notices: [],
    });
  });
});

describe('reflectionNotices', () => {
  const impact: ApplyImpact = {
    shards: true,
    restartsTimeshift: true,
    restartsReserve: false,
    interrupted: ['日テレ１'],
    pendingTimeshift: false,
  };
  it('変更がなければ何も表示しない', () => {
    expect(
      reflectionNotices({ changes: false, shards: true, immediate: false, impact, warnings: [] }),
    ).toEqual([]);
  });
  it('すぐ反映する変更は、途切れないと言う', () => {
    expect(
      reflectionNotices({ changes: true, shards: true, immediate: true, impact, warnings: [] }),
    ).toEqual([
      {
        tone: 'ok',
        text: 'この変更では録画は途切れないため、保存するとすぐに反映します（反映のタイミングは選択できません）。',
      },
    ]);
  });
  it('途切れる局がある変更は、保存の前の確認と同じ文で言い、警告を並べる', () => {
    const notices = reflectionNotices({
      changes: true,
      shards: true,
      immediate: false,
      impact,
      warnings: [{ kind: 'ring_resize', channelName: 'NHK総合', beforeDays: 2, afterDays: 1 }],
    });
    expect(notices[0]).toEqual({
      tone: 'warn',
      text: '反映すると、日テレ１の全録が、数秒から約85秒途切れます。ほかの局の全録は途切れません。',
    });
    expect(notices[1]?.text).toContain(
      'NHK総合：DR（放送画質）で視聴できる日数を約2日から約1日に変更するため',
    );
  });
  it('1つのmirakcで全録している環境では、反映の文は表示しない', () => {
    expect(
      reflectionNotices({
        changes: true,
        shards: false,
        immediate: false,
        impact: { ...impact, shards: false },
        warnings: [],
      }),
    ).toEqual([]);
  });
});

describe('buildResultBand', () => {
  const plan: TunerPlan = {
    assignment: { moved: [], assignments: [], shortages: [] },
    needed: { gr: 0, bsCs: 0 },
    timeshift: { gr: 0, bsCs: 0, any: 0 },
    reserve: { gr: 0, bsCs: 0, any: 0 },
    unused: 0,
    timeshiftSpare: 0,
    issues: [],
    ok: true,
  };
  const storages: BandStorage[] = [
    { kind: 'ring', enabled: true, totalBytes: 6 * TB, usedBytes: 0 },
    { kind: 'archive', enabled: true, totalBytes: 8 * TB, usedBytes: 0 },
  ];

  it('変更がなければ、変更前の文は表示しない', () => {
    const band = buildResultBand({
      channels: many(8),
      before: many(8),
      storages,
      plan,
      configIssues: [],
      reflection: [],
    });
    expect(band.before).toBeNull();
    expect(band.text).toContain('地デジ8局を、DR（放送画質）で2日さかのぼって');
  });

  it('変更すると、変更前の文を出す', () => {
    const band = buildResultBand({
      channels: many(8, { ringDays: 3 }),
      before: many(8),
      storages,
      plan,
      configIssues: [],
      reflection: [],
    });
    expect(band.text).toContain('3日さかのぼって');
    expect(band.before).toContain('2日さかのぼって');
  });

  it('台数が足りない文、設定を作れない理由、反映の文を、容量の文のあとに並べる', () => {
    const short = estimateCapacity(many(8));
    expect(short.ringBytes).toBeGreaterThan(0);
    const band = buildResultBand({
      channels: many(8),
      before: many(8),
      storages: [
        { kind: 'ring', enabled: true, totalBytes: 3 * TB, usedBytes: 0 },
        { kind: 'archive', enabled: true, totalBytes: 8 * TB, usedBytes: 0 },
      ],
      plan: {
        ...plan,
        ok: false,
        issues: [{ kind: 'timeshift_shortage', shortage: 1, channelNames: ['日テレ'] }],
      },
      configIssues: ['予約・視聴用のチューナーがありません。'],
      reflection: [{ tone: 'warn', text: '反映の文です。' }],
    });
    expect(band.notices.map((n) => n.tone)).toEqual(['danger', 'danger', 'danger', 'warn']);
    expect(band.notices[0]?.text).toContain('全録の録画先の容量');
    expect(band.notices[1]?.text).toBe('予約・視聴用のチューナーがありません。');
    expect(band.notices[2]?.text).toContain('チューナーがあと1台足りません');
    expect(band.tunerText).toBeNull();
  });
});

describe('結果のバナーの文言', () => {
  it('内部用語を出さず、日本語と英数字のあいだに空白を入れず、文は「。」で終わる', () => {
    const texts = [
      resultSentence(many(8)),
      resultSentence([...many(8), ...many(4, { type: 'BS' }), ...many(2, { type: 'CS' })]),
      resultSentence([channel(), channel({ keepHoursMask: ALL, ringDays: 1 })]),
      RESULT_NO_CHANNELS,
    ];
    for (const text of texts) {
      expect(text).toMatch(/(ます|です|ません)。$/);
      expect(text).not.toMatch(/\bring\b|\bTS\b|HEVC|mirakc|キュー|ジョブ|ワーカー/i);
      expect(text).not.toMatch(/[぀-ヿ一-鿿] [A-Za-z0-9]|[A-Za-z0-9] [぀-ヿ一-鿿]/);
    }
  });
});

describe('チューナーの用途', () => {
  const plan: TunerPlan = {
    assignment: {
      moved: [],
      assignments: [{ transportGroup: 'GR27', type: 'GR', tunerId: 1, mirakcServiceIds: [1, 2] }],
      shortages: [],
    },
    needed: { gr: 1, bsCs: 0 },
    timeshift: { gr: 3, bsCs: 0, any: 0 },
    reserve: { gr: 0, bsCs: 0, any: 0 },
    unused: 0,
    timeshiftSpare: 2,
    issues: [],
    ok: true,
  };
  const storages: BandStorage[] = [
    { kind: 'ring', enabled: true, totalBytes: 6 * TB, usedBytes: 0 },
    { kind: 'archive', enabled: true, totalBytes: 8 * TB, usedBytes: 0 },
  ];
  const tuning = {
    roleMode: 'auto' as 'auto' | 'manual',
    reserveManaged: true,
    shards: true,
    pattern: 1,
    maintenanceTime: '04:00',
    releasable: 1,
    usesShared: false,
  };
  const band = (override: Partial<typeof tuning>, p: TunerPlan = plan) =>
    buildResultBand({
      channels: many(2),
      before: many(2),
      storages,
      plan: p,
      configIssues: [],
      reflection: [],
      tuning: { ...tuning, ...override },
    });

  it('予約録画と視聴をMiruneで行わない構成は、全録に使用していないチューナーの台数を言う', () => {
    expect(band({ reserveManaged: false }).tunerText).toBe(
      '全録する2局をすべて録画できます。全録に使用していないチューナー：2台',
    );
  });

  it('自動で空いたチューナーは、メンテナンス時刻に戻すと知らせる', () => {
    expect(band({}).notices.map((n) => n.text)).toContain(
      'チューナーが1台空きました。午前4時から、予約録画と視聴に利用できるようになります。',
    );
  });

  it('1つの形のままの環境は戻さず、案内のみ', () => {
    expect(band({ shards: false }).notices.map((n) => n.text)).toContain(
      'チューナーが1台空きました。設定の「マシンとチューナー」で、予約・視聴用に変更できます。',
    );
  });

  it('手動では空きの案内を表示しない', () => {
    expect(band({ roleMode: 'manual' }).notices.some((n) => n.text.includes('空きました'))).toBe(
      false,
    );
  });

  it('配置パターン4で共用のチューナーを使用するときは、取り合いの注意を出す', () => {
    const texts = band({ pattern: 4, usesShared: true, releasable: 0 }).notices.map((n) => n.text);
    expect(texts.some((t) => t.includes('共用しているマシンのチューナーも全録に使用します'))).toBe(
      true,
    );
  });

  it('手動のまま足りなくなったときは、用途を「自動」にするよう案内する', () => {
    const short: TunerPlan = {
      ...plan,
      ok: false,
      issues: [{ kind: 'timeshift_shortage', shortage: 1, channelNames: ['日テレ'] }],
    };
    const manual = band({ roleMode: 'manual' }, short);
    expect(manual.notices.map((n) => n.text).join('')).toContain('「自動」にする');
    const auto = band({ roleMode: 'auto' }, short);
    expect(auto.notices.map((n) => n.text).join('')).not.toContain('「自動」にする');
  });
});

describe('keepHoursBandText（全録の状態の残す時間帯）', () => {
  it('すべての局が同じ時間帯ならその時間帯、違えば「局ごとに異なります」', () => {
    expect(keepHoursBandText([NIGHT_MASK, NIGHT_MASK])).toBe('19時から翌1時');
    expect(keepHoursBandText([ALL, ALL])).toBe('24時間');
    expect(keepHoursBandText([0, 0])).toBe('残さない');
    expect(keepHoursBandText([NIGHT_MASK, ALL])).toBe('局ごとに異なります');
    expect(keepHoursBandText([NIGHT_MASK, 0])).toBe('局ごとに異なります');
  });
});
