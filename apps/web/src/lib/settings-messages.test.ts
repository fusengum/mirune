import { describe, expect, it } from 'vitest';
import type { TunerPlan } from '@mirune/shared/domain';
import * as messages from './settings-messages';
import { formatBytes } from './format';

/** 内部用語（ui-wording.md §3）。「TSファイル」は例外だが設定画面では使わない */
const INTERNAL =
  /\bring\b|\bTS\b|HEVC|mirakc|EPG|セッション|パケット|ストリーム|トランスコード|キュー|ジョブ|JSON|data-file|recorder|orphan|detached/i;

/** 全録3局（地デジ2つの電波、BS 1つ）のうち1局のみ録画でき、予約・視聴用はない */
const plan: TunerPlan = {
  assignment: {
    moved: [],
    assignments: [{ transportGroup: 'GR27', type: 'GR', tunerId: 1, mirakcServiceIds: [1] }],
    shortages: [
      { transportGroup: 'GR25', type: 'GR', mirakcServiceIds: [2] },
      { transportGroup: 'BSBS01_0', type: 'BS', mirakcServiceIds: [3] },
    ],
  },
  needed: { gr: 2, bsCs: 1 },
  timeshift: { gr: 1, bsCs: 0, any: 0 },
  reserve: { gr: 0, bsCs: 0, any: 0 },
  unused: 0,
  timeshiftSpare: 0,
  issues: [{ kind: 'timeshift_shortage', shortage: 2, channelNames: ['日テレ', 'BS朝日'] }],
  ok: false,
};

/** 全録3局（同じ電波の2局を1台にまとめ、2台で録画）、予約・視聴用は地デジ1台 */
const okPlan: TunerPlan = {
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
  reserve: { gr: 1, bsCs: 0, any: 0 },
  unused: 0,
  timeshiftSpare: 0,
  issues: [],
  ok: true,
};

describe('設定画面の文言', () => {
  const sentences = [
    messages.RECORDING_LEAD,
    messages.TUNER_LEAD,
    messages.KEEP_HOURS_LEAD,
    messages.KEEP_HOURS_NOTE,
    messages.OUTAGE_TEXT,
    messages.applyLeadText(true, '04:00'),
    messages.applyLeadText(false, '04:00'),
    messages.NO_RESTART_TEXT,
    messages.SAVE_FAILED_TEXT,
    messages.WEBHOOK_SET_TEXT,
    messages.WEBHOOK_CLEARED_TEXT,
    messages.WEBHOOK_INVALID_TEXT,
    messages.WEBHOOK_TEST_SENT_TEXT,
    messages.WEBHOOK_TEST_NO_URL_TEXT,
    messages.signalErrorNote(5, 8),
    messages.PURGE_CONFIRM_ALL_TEXT,
    messages.PURGE_REQUESTED_TEXT,
    messages.purgeWaitingText({ convert: 3, copy: 0 }) ?? '',
    messages.purgeWaitingText({ convert: 0, copy: 2 }) ?? '',
    messages.purgeWaitingText({ convert: 3, copy: 2 }) ?? '',
    messages.playbackSettingsLead('はるか'),
    messages.RESOLUTION_SAVED_TEXT,
    messages.COMPATIBILITY_SAVED_TEXT,
    messages.COMPATIBILITY_NOTE,
    messages.RETENTION_SAVED_TEXT,
    messages.ENCODER_NOT_READY_TEXT,
    messages.ENCODER_UNAVAILABLE_TEXT,
    messages.ENCODE_SOFTWARE_NOTE,
    messages.ENCODE_SOFTWARE_FALLBACK_NOTE,
    messages.planIssueText(
      { kind: 'timeshift_shortage', shortage: 2, channelNames: ['日テレ', 'テレ朝'] },
      plan,
    ),
    messages.planIssueText({ kind: 'reserve_shortage', shortage: 1, channelNames: [] }, plan),
    messages.planOkText(plan),
    messages.planOkText({ ...plan, assignment: { assignments: [], shortages: [], moved: [] } }),
    messages.planSpareText(1) ?? '',
    ...messages.planTimeshiftLines(plan),
    ...messages.planTimeshiftLines(okPlan),
    messages.planUnusedText(1) ?? '',
    messages.MIN_RESERVE_NOTE,
    messages.noReserveTunerText(true),
    messages.noReserveTunerText(false),
    messages.NO_RESERVE_AUTO_NOTE,
    messages.warningText({
      kind: 'ring_resize',
      channelName: 'NHK総合',
      beforeDays: 2,
      afterDays: 1.5,
    }),
    messages.warningText({ kind: 'detached', channelId: 1, channelName: 'NHK総合' }),
    messages.warningText({
      kind: 'detached',
      channelId: 1,
      channelName: 'NHK総合',
      unconverted: 3,
    }),
    messages.warningText({ kind: 'ring_moved', channelName: 'NHK総合' }),
    messages.warningText({ kind: 'no_reserve_tuner', guide: true, reservations: 2 }),
    ...messages.noReserveItems({ guide: true, reservations: 2 }),
    messages.applyNowConfirmText({ restartsTimeshift: true }),
    messages.applyNowConfirmText({ restartsTimeshift: false }),
    messages.applyLaterConfirmText(new Date('2026-11-08T19:00:00Z')),
    messages.savedText({ scheduledAt: null, restarts: true }),
    messages.savedText({ scheduledAt: null, restarts: false }),
    messages.savedText({ scheduledAt: new Date('2026-11-08T19:00:00Z'), restarts: true }),
    messages.encodeCapacityText({
      ok: true,
      noWorker: false,
      contentHoursPerDay: 192,
      capacityHoursPerDay: 240,
      estimated: true,
    }),
    messages.encodeCapacityText({
      ok: false,
      noWorker: false,
      contentHoursPerDay: 192,
      capacityHoursPerDay: 30,
      estimated: false,
    }),
    messages.encodeCapacityText({
      ok: false,
      noWorker: false,
      contentHoursPerDay: 192,
      capacityHoursPerDay: 30,
      estimated: false,
      windowed: true,
    }),
    messages.encodeWindowText(22, 6),
    messages.encodeWindowText(1, 7),
    messages.encodeWindowText(3, 3),
    messages.ENCODE_WINDOW_NOTE,
    messages.ENCODE_VIEWING_NOTE,
    messages.encodeCapacityText({
      ok: false,
      noWorker: true,
      contentHoursPerDay: 0,
      capacityHoursPerDay: 0,
      estimated: false,
    }),
    messages.purgeConfirmText('テレ朝'),
    messages.configIssueText('全録用のチューナーがない'),
    messages.configIssueText('local-pt3-t1：受信コマンドがない'),
    messages.configIssueText('NHK総合：全録の録画先が決定していない、または使用できない'),
    messages.configIssueText('GR27：全録用のチューナーが足りない（2局）'),
    messages.configIssueText('何か別の理由'),
    messages.detachedExpiryText(new Date()),
    messages.detachedExpiryText(null),
    messages.AUTO_ROLES_NOTE,
    messages.STATIONS_LEAD,
    messages.RING_QUESTION_LEAD,
    messages.KEEP_QUESTION_LEAD,
    messages.KEEP_PRESSED_NOTE,
    messages.HOURS_CUSTOM_NOTE,
    messages.HOURS_CUSTOM_LINK,
    messages.AUTO_ASSIGN_NOTE,
    messages.saveBarNote('04:00'),
    messages.selectableText(2),
    messages.stationsCountText('地デジ', 8, 3),
    messages.stationsCountText('地デジ', 8, 0),
    messages.ROLE_MODE_AUTO_NOTE,
    messages.ROLE_MODE_MANUAL_NOTE,
    messages.AUTO_SUGGEST_TEXT,
    messages.SHARED_TUNER_NOTE,
    messages.autoChangesTitle(0),
    messages.autoChangesTitle(2),
    messages.roleChangeText('チューナー3', 'reserve'),
    messages.reserveKeepText(1),
    messages.freedTunersText(1, '04:00'),
    messages.freedTunersText(2, null),
    messages.configIssueText('BS・CSの予約録画と視聴に使うチューナーが足りない'),
    messages.configIssueText('地デジとBS・CSの予約録画と視聴に使うチューナーが足りない'),
    messages.configIssueText('予約録画と視聴に使うチューナーが足りない'),
  ];

  it('ですます調で「。」または「？」で閉じ、内部用語を表示しない', () => {
    for (const text of sentences) {
      expect(text, text).toMatch(/[。？]$/);
      expect(text, text).not.toMatch(INTERNAL);
    }
  });

  it('時刻の言い方', () => {
    expect(messages.maintenanceTimeText('04:00')).toBe('午前4時');
    expect(messages.maintenanceTimeText('16:30')).toBe('午後4時30分');
    expect(messages.maintenanceTimeText('12:00')).toBe('午後0時');
  });

  it('チューナーを残す文は、確保する台数を言う', () => {
    expect(messages.reserveKeepText(1)).toBe(
      '予約録画と視聴、番組表の更新のために、チューナーを1台残しています。',
    );
  });

  it('予約・視聴用が足りないときは、足りない放送の種類を名指しして、足りないと言う（「残しています」と言わない）', () => {
    expect(messages.configIssueText('BS・CSの予約録画と視聴に使うチューナーが足りない')).toBe(
      'BS・CSの予約録画と視聴に使用するチューナーが足りません。BS・CSで全録する局を解除するか、BS・CSのチューナーを追加してください。',
    );
    expect(messages.configIssueText('地デジの予約録画と視聴に使うチューナーが足りない')).toBe(
      '地デジの予約録画と視聴に使用するチューナーが足りません。地デジで全録する局を解除するか、地デジのチューナーを追加してください。',
    );
    expect(messages.configIssueText('予約録画と視聴に使うチューナーが足りない')).toBe(
      '予約録画と視聴に使用するチューナーが足りません。全録する局を解除するか、チューナーを追加してください。',
    );
    expect(
      messages.configIssueText('BS・CSの予約録画と視聴に使うチューナーが足りない'),
    ).not.toContain('残しています');
  });

  it('変換を行う時間帯は、日をまたぐときに「翌日」と書き、同じ時刻は常時と同じと言う', () => {
    expect(messages.encodeWindowText(22, 6)).toBe(
      '22:00から翌日の6:00までの8時間に変換します（日本時間）。',
    );
    expect(messages.encodeWindowText(1, 7)).toBe(
      '1:00から7:00までの6時間に変換します（日本時間）。',
    );
    expect(messages.encodeWindowText(3, 3)).toContain('常に変換します');
    expect(messages.ENCODE_WINDOW_NOTE).toContain('まもなく上書きされる番組');
    expect(messages.ENCODE_WINDOW_NOTE).toContain('残した番組');
  });

  it('1日分を処理しきれず時間帯を決定しているときは、時間帯に関係なく変換すると添える', () => {
    const base = {
      ok: false,
      noWorker: false,
      contentHoursPerDay: 192,
      capacityHoursPerDay: 30,
      estimated: false,
    };
    expect(messages.encodeCapacityText({ ...base, windowed: true })).toContain(
      '時間帯に関係なく変換します',
    );
    expect(messages.encodeCapacityText(base)).not.toContain('時間帯に関係なく');
    expect(messages.encodeCapacityText({ ...base, ok: true, windowed: true })).not.toContain(
      '時間帯に関係なく',
    );
  });

  it('台数の不足は、全録する局の数と足りない台数、直し方を言う（用途ごとの台数や必要な数は並べない）', () => {
    expect(
      messages.planIssueText(
        { kind: 'timeshift_shortage', shortage: 2, channelNames: ['日テレ', 'テレ朝'] },
        plan,
      ),
    ).toBe(
      '全録する3局を録画するには、チューナーがあと2台足りません。全録する局を減らすか、チューナーを追加してください。',
    );
    expect(
      messages.planIssueText({ kind: 'reserve_shortage', shortage: 1, channelNames: [] }, plan),
    ).toBe(
      '予約録画と視聴のために確保する台数を1台下回っています。チューナーを予約・視聴用に変更するか、確保する台数を減らしてください。',
    );
  });

  it('足りているときは全録する局の数を言い、局がなければ全録をオンにするよう案内する', () => {
    expect(messages.planOkText(okPlan)).toBe('全録する3局をすべて録画できます。');
    expect(
      messages.planOkText({ ...okPlan, assignment: { assignments: [], shortages: [], moved: [] } }),
    ).toBe('全録する局がありません。局を選択すると、チューナーが足りるかをここで確認できます。');
    expect(messages.planSpareText(1)).toBe(
      '全録用のチューナーが1台余っています。予約・視聴用に変更すると、予約録画と視聴ができる番組が増えます。',
    );
    expect(messages.planSpareText(0)).toBeNull();
  });

  it('「全録」は何局を何台で録画するかを言い、同じ電波の局をまとめるときはそれを添える', () => {
    expect(messages.planTimeshiftLines(okPlan)).toEqual([
      '3局を、チューナー2台で録画しています。',
      '同じ電波の局は1台でまとめて録画します。',
    ]);
    expect(messages.planTimeshiftLines(plan)).toEqual([
      '3局のうち1局を録画できます（チューナー1台）。',
    ]);
    expect(
      messages.planTimeshiftLines({
        ...okPlan,
        assignment: { assignments: [], shortages: [], moved: [] },
      }),
    ).toEqual(['全録する局がありません。']);
  });

  it('「予約録画と視聴」は放送ごとに1行で同時の番組数を言い、どちらにも利用できるチューナーがあれば合わせた上限を添える', () => {
    expect(messages.planReserveLines(plan)).toEqual([
      '地デジ：利用できるチューナーがありません',
      'BS・CS：利用できるチューナーがありません',
      '予約・視聴用のチューナーがないため、予約録画と視聴はできません。',
    ]);
    for (const line of messages.planReserveLines(plan)) expect(line).not.toMatch(INTERNAL);
    expect(messages.planReserveLines(okPlan)).toEqual([
      '地デジ：同時に1番組まで',
      'BS・CS：利用できるチューナーがありません',
    ]);
    expect(messages.planReserveLines({ ...okPlan, reserve: { gr: 1, bsCs: 0, any: 1 } })).toEqual([
      '地デジ：同時に2番組まで',
      'BS・CS：同時に1番組まで',
      'どちらにも利用できるチューナーを含むため、同時に利用できるのは合わせて2番組までです。',
    ]);
    expect(messages.planUnusedText(0)).toBeNull();
    expect(messages.planUnusedText(2)).toBe('使用していないチューナーが2台あります。');
  });

  it('反映の確認は、途切れる長さ（数十秒から約85秒）を言う', () => {
    expect(messages.applyNowConfirmText({ restartsTimeshift: true })).toContain('約85秒');
    expect(messages.applyLaterConfirmText(new Date('2026-11-08T19:00:00Z'))).toBe(
      '設定を11/9（月）04:00に反映します。その時刻に、すべての局の全録と予約録画が数十秒から約85秒途切れます。よろしいですか？',
    );
  });

  it('DR（放送画質）の期間の警告は、未変換の番組が削除されると言う', () => {
    expect(
      messages.warningText({
        kind: 'ring_resize',
        channelName: 'NHK総合',
        beforeDays: 2,
        afterDays: 1,
      }),
    ).toBe(
      'NHK総合：DR（放送画質）で視聴できる日数を約2日から約1日に変更するため、この局のまだ変換していない番組は削除されます。',
    );
  });

  it('全録から外す前の確認は、まだ変換していない番組があれば本数と、解除したあとは期限が近い順に急いで変換することを言う', () => {
    const base = { kind: 'detached', channelId: 1, channelName: 'NHK総合' } as const;
    const without = messages.warningText(base);
    expect(messages.warningText({ ...base, unconverted: 0 })).toBe(without);
    expect(messages.warningText({ ...base, unconverted: 3 })).toBe(
      `${without}まだ変換していない番組が3本あります。解除したあとは、期限が近い番組から優先して変換します。`,
    );
  });

  it('予約・視聴用が0台になる前の確認は、番組表と予約の件数があるときのみそれを言う', () => {
    const base = '予約・視聴用のチューナーがなくなります。予約録画と視聴はできなくなります。';
    expect(messages.warningText({ kind: 'no_reserve_tuner', guide: false })).toBe(base);
    expect(messages.warningText({ kind: 'no_reserve_tuner', guide: false, reservations: 0 })).toBe(
      base,
    );
    expect(messages.warningText({ kind: 'no_reserve_tuner', guide: true, reservations: 3 })).toBe(
      `${base}全録していない局の番組表は更新されなくなります。チューナーで録画する予約が3件あります。これらの予約は録画されません。`,
    );
  });

  it('予約・視聴用が0台になる保存の確認は、それを見出しにし、結果を項目に分ける', () => {
    const apply = '全録は途切れません。';
    expect(messages.noReserveItems({ guide: false })).toEqual([
      '予約録画と視聴ができなくなります。',
    ]);
    expect(messages.noReserveItems({ guide: true, reservations: 1 })).toEqual([
      '予約録画と視聴ができなくなります。',
      '全録していない局の番組表が更新されなくなります。',
      '予約が1件あります。この予約は録画されません。',
    ]);
    expect(messages.noReserveItems({ guide: false, reservations: 3 })).toContain(
      '予約が3件あります。これらの予約は録画されません。',
    );
    const detached = { kind: 'detached' as const, channelId: 1, channelName: 'NHK総合' };
    expect(
      messages.saveConfirmContent(
        [{ kind: 'no_reserve_tuner', guide: true, reservations: 0 }, detached],
        apply,
        '変更の保存',
      ),
    ).toEqual({
      title: messages.NO_RESERVE_TITLE,
      items: [
        '予約録画と視聴ができなくなります。',
        '全録していない局の番組表が更新されなくなります。',
      ],
      lines: [messages.warningText(detached), apply],
    });
    // 反映のあとに始まる予約の数を渡すと、警告の数の代わりにそれを出す（0件なら項目を出さない）
    const noReserve = { kind: 'no_reserve_tuner' as const, guide: false, reservations: 1 };
    expect(messages.saveConfirmContent([noReserve], apply, '変更の保存', 0).items).toEqual([
      '予約録画と視聴ができなくなります。',
    ]);
    expect(messages.saveConfirmContent([noReserve], apply, '変更の保存', 2).items).toContain(
      '予約が2件あります。これらの予約は録画されません。',
    );
    expect(messages.saveConfirmContent([detached], apply, '変更の保存')).toEqual({
      title: '変更の保存',
      items: [],
      lines: [messages.warningText(detached), apply],
    });
  });

  it('期間の表記', () => {
    expect(messages.ringDaysText(2)).toBe('約2日');
    expect(messages.ringDaysText(1.5)).toBe('約1.5日');
    expect(messages.retentionDaysText(14)).toBe('2週間');
    expect(messages.retentionDaysText(30)).toBe('1か月');
    expect(messages.retentionDaysText(10)).toBe('10日');
  });

  it('状態の言い換え', () => {
    expect(messages.revisionStatusText('pending')).toBe('反映待ち');
    expect(messages.revisionStatusText('applied')).toBe('反映済み');
    expect(messages.revisionTargetText('mirakc_a')).toBe('全録');
    expect(messages.revisionTargetText('mirakc_b')).toBe('予約・視聴');
  });
});

describe('formatBytes', () => {
  it('整数部が1〜3桁の単位を選択し、有効数字3桁まで', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(752_000_000)).toBe('752 MB');
    expect(formatBytes(7_520_000_000)).toBe('7.52 GB');
    expect(formatBytes(1_400_000_000_000)).toBe('1.4 TB');
    expect(formatBytes(360e9)).toBe('360 GB');
  });
});

describe('ドロップとエラーの通知の説明', () => {
  it('基準は1分あたりの件数、局ごとに翌朝まとめて送信すると書く（「映像の乱れ」「1番組」は使用しない）', () => {
    const text = messages.signalErrorNote(5, 8);
    expect(text).toBe(
      'ドロップとエラーの通知は、合計が1分あたり5以上になった番組がある局に、翌朝8時以降、前の日の分を1回まとめて送信します。',
    );
    expect(text).not.toMatch(/乱れ|1番組/);
  });

  it('各画面の説明は1〜2文に収める（しくみの説明は「全録のしくみ」の図に集める）', () => {
    for (const lead of [
      messages.RECORDING_LEAD,
      messages.KEEP_HOURS_LEAD,
      messages.applyLeadText(true, '04:00'),
      messages.applyLeadText(false, '04:00'),
    ]) {
      expect(lead.split('。').filter((part) => part !== '').length).toBeLessThanOrEqual(2);
    }
  });
});

describe('自動のときの全録できる局の数の文', () => {
  it('あと何局選べるかと、チューナーを残す理由を言う。選べないときは理由のみ', () => {
    expect(messages.autoLimitText({ remaining: 2, keep: 1 })).toBe(
      'あと2局選択できます。予約録画と視聴、番組表の更新のために、チューナーを1台残しています。',
    );
    expect(messages.autoLimitText({ remaining: 0, keep: 1 })).toBe(
      '予約録画と視聴、番組表の更新のために、チューナーを1台残しています。',
    );
    expect(messages.autoLimitText({ remaining: 0, keep: 0 })).toBe(
      '全録に使用できるチューナーをすべて使用しています。',
    );
    expect(messages.autoLimitText({ remaining: 1, keep: 0 })).toBe('あと1局選択できます。');
  });
});

describe('シリーズの連続再生の保存の文', () => {
  it('どの設定をオンにしたか、オフにしたかを言う', () => {
    expect(messages.seriesPlaythroughSavedText({ setting: 'autoNext', value: false })).toBe(
      '「次の回を自動で再生する」をオフにしました。',
    );
    expect(messages.seriesPlaythroughSavedText({ setting: 'skipWatched', value: true })).toBe(
      '「視聴済みの回をスキップする」をオンにしました。',
    );
  });
});

describe('purgeWaitingText：全録を解除した局のDR（放送画質）を削除できない理由', () => {
  it('変換と残す処理の待ちの数を、どちらがあるかで言い分ける。待ちがなければnull', () => {
    expect(messages.purgeWaitingText({ convert: 3, copy: 0 })).toBe(
      '変換待ち・変換中の番組が3本あります。変換が完了すると削除できます。',
    );
    expect(messages.purgeWaitingText({ convert: 0, copy: 2 })).toBe(
      'DR（放送画質）を残す準備中・処理中の番組が2本あります。残す処理が完了すると削除できます。',
    );
    expect(messages.purgeWaitingText({ convert: 3, copy: 2 })).toBe(
      '変換待ち・変換中の番組が3本、DR（放送画質）を残す準備中・処理中の番組が2本あります。完了すると削除できます。',
    );
    expect(messages.purgeWaitingText({ convert: 0, copy: 0 })).toBeNull();
  });
});

describe('epgGapTexts', () => {
  it('このマシンとネットワーク越しのマシンの文を分け、内部用語を含まない', () => {
    const texts = messages.epgGapTexts([
      { band: 'gr', scope: 'local', hostIds: [1], tuners: 1 },
      { band: 'bs', scope: 'local', hostIds: [1], tuners: 2 },
      { band: 'cs', scope: 'local', hostIds: [1], tuners: 2 },
      { band: 'gr', scope: 'remote', hostIds: [2], tuners: 2 },
    ]);
    expect(texts).toEqual([
      '地デジ・BS・CSは、予約・視聴用のチューナーがないため、全録していない局の番組表が更新されません。',
      '接続先のマシンのチューナーをすべて全録に使用しているため、地デジの全録していない局の番組表が更新されません。',
    ]);
    for (const text of texts) expect(text).not.toMatch(INTERNAL);
  });

  it('不足がなければ文を出さない', () => {
    expect(messages.epgGapTexts([])).toEqual([]);
  });
});

describe('番組の残し方を変えるときの確認の文（docs/design/dr-store.md §8）', () => {
  it('DR（放送画質）のまま残すに変えるときは、取り下げる変換待ちの本数を言う。なければ言わない', () => {
    expect(messages.storeModeConfirmLines('dr', '約23.0 TB', '約2.7 TB', 12)[0]).toBe(
      '番組の残し方を「DR（放送画質）のまま残す」に変更します。これから放送が終了する番組と、変換待ちの番組12本に適用されます。変換済みの番組はそのまま残ります。',
    );
    expect(messages.storeModeConfirmLines('dr', '約23.0 TB', null, 0)[0]).toBe(
      '番組の残し方を「DR（放送画質）のまま残す」に変更します。これから放送が終了する番組に適用されます。変換済みの番組はそのまま残ります。',
    );
  });

  it('変換して残すに戻すときは、DRのまま残した番組を変換しないと言う。文は内部用語を使わない', () => {
    const lines = messages.storeModeConfirmLines('convert', '約10.0 TB', '約2.7 TB', 5);
    expect(lines[0]).toBe(
      '番組の残し方を「変換して残す」に変更します。これから放送が終了する番組と、DR（放送画質）を残す処理が順番待ちの番組5本に適用されます。',
    );
    expect(lines).toContain(
      'DR（放送画質）のまま残した番組と、残す処理中の番組は、変換せずにそのまま残ります。',
    );
    expect(messages.storeModeConfirmLines('convert', '約10.0 TB', null, 0)[0]).toBe(
      '番組の残し方を「変換して残す」に変更します。これから放送が終了する番組に適用されます。',
    );
    for (const line of lines) expect(line).not.toMatch(INTERNAL);
  });
});
