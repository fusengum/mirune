import { describe, expect, it } from 'vitest';
import type { StepBlocker } from '@mirune/shared/domain';
import * as messages from './setup-messages';

/** 内部用語（ui-wording.md §3） */
const INTERNAL =
  /\bring\b|\bTS\b|HEVC|mirakc|EPG|セッション|パケット|ストリーム|トランスコード|キュー|ジョブ|JSON|data-file|recorder|orphan|detached|coordinator|\bworker\b|コンテナ/i;
/** 初期設定で使わない管理の言葉 */
const ADMIN_WORDS = /登録|外す|外し|削除する|未設定|未登録/;

const BLOCKERS: StepBlocker[] = [
  'tuner_checking',
  'remote_not_checked',
  'no_tuner',
  'no_timeshift_tuner',
  'scan_running',
  'no_channel',
  'no_timeshift_channel',
  'tuner_plan',
  'storage_not_ready',
  'ring_short',
  'webhook_invalid',
];

const counts = { gr: 2, bsCs: 2, any: 0 };

/** ウィザードの画面に出す文（ですます調） */
const sentences = [
  messages.NEXT_HINT,
  messages.SAVE_FAILED_TEXT,
  messages.WELCOME_LEAD,
  ...messages.WELCOME_POINTS.map((p) => p.text),
  messages.WELCOME_NOTE,
  ...Object.values(messages.CARD_READER_HINTS),
  ...messages.CARD_READER_CONFIRM_LINES,
  messages.TUNERS_LEAD,
  messages.TUNER_PLACES.local.text,
  messages.TUNER_PLACES.remote.text,
  messages.TUNER_MODEL_NOTE,
  messages.TUNER_DETAILS_NOTE,
  messages.TUNER_MANUAL_NOTE,
  messages.TUNER_MANUAL_INVALID_TEXT,
  messages.MANAGE_B_NOTE,
  messages.SHARED_MIRAKURUN_NOTE,
  messages.TUNER_MORE_MACHINES_NOTE,
  messages.REMOTE_HELP_NOTE,
  messages.REMOTE_FAILED_TEXT,
  messages.REMOTE_EMPTY_TEXT,
  messages.tunersDecidedText({
    place: 'local',
    model: 'PT3',
    total: counts,
    timeshift: counts,
    allTimeshift: true,
  }),
  messages.tunersDecidedText({
    place: 'remote',
    model: null,
    total: { gr: 4, bsCs: 0, any: 0 },
    timeshift: { gr: 3, bsCs: 0, any: 0 },
    allTimeshift: false,
  }),
  messages.LOCAL_NONE_TEXT,
  messages.LOCAL_UNVERIFIABLE_TEXT,
  messages.LOCAL_BUSY_NOTE,
  messages.LOCAL_BUSY_ALL_NOTE,
  ...messages.LOCAL_NONE_CHECKS.flatMap((c) => ('sub' in c ? [c.sub] : [])),
  messages.localFoundSub({
    perModel: [
      { model: 'PT3', counts: { gr: 2, bsCs: 2, any: 0 } },
      { model: 'PX-W3U4', counts: { gr: 0, bsCs: 0, any: 4 } },
    ],
    busy: { gr: 1, bsCs: 0, any: 0 },
    busyCount: 1,
    count: 8,
  }) ?? '',
  messages.CHANNELS_LEAD_LOCAL,
  messages.CHANNELS_LEAD_REMOTE,
  messages.SCAN_BSCS_NOTE,
  messages.SCAN_ESTIMATE_LOCAL,
  messages.SCAN_ESTIMATE_REMOTE,
  messages.SCAN_REDO_NOTE,
  ...messages.SCAN_MISSING_NOTES,
  messages.SCAN_NONE_NOTE,
  messages.SCAN_LNB_NOTE,
  messages.SCAN_LNB_CHANGED_TEXT,
  messages.SCAN_BSCS_NONE_TEXT,
  messages.SCAN_BSCS_NONE_LNB_TEXT,
  messages.installerResultText({
    at: new Date('2026-12-05T03:00:00Z'),
    counts: { GR: 9, BS: 30, CS: 4 },
  }),
  messages.scanBsCsAddedText(34),
  ...(
    [
      'timeshift',
      'recording',
      'reservation',
      'tuners_busy',
      'timeout',
      'remote_read',
      'no_tuner',
      'scan_failed',
    ] as const
  ).map((kind) => messages.scanFailureText(kind)),
  messages.SCAN_RUNNING_NOTE,
  messages.SCAN_NOT_ALLOWED_TEXT,
  messages.scanProgressText({}),
  messages.scanProgressText({ phase: 'scanning', elapsedSeconds: 130, estimatedSeconds: 300 }),
  messages.scanProgressText({ phase: 'scanning', elapsedSeconds: 430, estimatedSeconds: 360 }),
  messages.scanProgressText({ phase: 'scanning', found: [] }),
  messages.scanProgressText({ phase: 'importing' }),
  messages.scanDoneText(8),
  messages.SCAN_NONE_TEXT,
  messages.scanFailureText(null),
  messages.channelsDecidedText(8),
  messages.RECORDING_STEP_LEAD,
  messages.CHANNEL_SWAP_NOTE,
  messages.tunerLimitText(counts),
  messages.tunerLimitText({ gr: 0, bsCs: 0, any: 8 }),
  messages.tunerLimitText({ gr: 0, bsCs: 0, any: 0 }),
  messages.channelCountText(2),
  messages.CHANNEL_NONE_TEXT,
  messages.channelOverText(messages.tunerLimitText(counts)),
  messages.KEEP_NOTE,
  messages.KEEP_HOURS_CHOICES.all.text,
  messages.KEEP_HOURS_CHOICES.pick.text,
  messages.KEEP_PER_CHANNEL_NOTE,
  messages.CAPACITY_TIGHT_TEXT,
  messages.CAPACITY_SHORT_TEXT,
  messages.STORAGE_CHECKING_TEXT,
  messages.STORAGE_FAILED_TEXT,
  messages.STORAGE_NOT_WRITABLE_GUIDE,
  messages.STORAGE_CHANGE_NOTE,
  messages.diskNotWritableText(),
  messages.diskNotWritableText('permission'),
  messages.diskNotWritableText('read_only'),
  messages.recordingDecidedText({
    count: 2,
    ringDays: '2日',
    quality: '標準',
    retention: '2週間',
  }),
  messages.ENCODING_LEAD,
  messages.ENCODING_LEAD_NO_GPU,
  messages.GPU_MISSING_TEXT,
  messages.GPU_MISSING_NOTE,
  messages.ENCODE_MACHINE_DOWN_TEXT,
  messages.ENCODING_DETAILS_NOTE,
  messages.ENCODING_DECIDED,
  messages.ENCODING_DECIDED_NONE,
  messages.encodeOutlookText({ ok: true, contentHoursPerDay: 48, capacityHoursPerDay: 190 }),
  messages.encodeOutlookText({ ok: false, contentHoursPerDay: 192, capacityHoursPerDay: 120 }),
  messages.NOTIFY_LEAD,
  messages.NOTIFY_CHOICES.later.text,
  messages.NOTIFY_CHOICES.now.text,
  messages.NOTIFY_TESTED_TEXT,
  messages.NOTIFY_TEST_FAILED_TEXT,
  messages.NOTIFY_URL_NOTE,
  messages.NOTIFY_CONFIGURED_NOTE,
  messages.NOTIFY_DECIDED_ON,
  messages.NOTIFY_DECIDED_OFF,
  messages.CONFIRM_LEAD,
  messages.CONFIRM_NOTE,
  messages.startConfirmText(2),
  messages.STARTED_GUIDE_NOTE,
  messages.STARTED_TEXT,
  messages.START_FAILED_TEXT,
  messages.START_NOT_QUEUED_TEXT,
  messages.START_APPLY_FAILED_TEXT,
  ...BLOCKERS.map(messages.blockerText),
];

/** 見出し、ボタン、ラベル、印（「。」で閉じない） */
const labels = [
  messages.SETUP_TITLE,
  messages.NEXT_LABEL,
  messages.BACK_LABEL,
  messages.START_SETUP_LABEL,
  messages.SKIP_NOTIFY_LABEL,
  messages.START_BUTTON,
  messages.DECIDED_LABEL,
  messages.RECOMMEND_LABEL,
  messages.DETAILS_LABEL,
  messages.RECHECK_BUTTON,
  messages.CHANGE_LABEL,
  messages.WELCOME_TITLE,
  ...messages.WELCOME_POINTS.map((p) => p.title),
  messages.READINESS_TITLE,
  ...Object.values(messages.READINESS_LABELS),
  ...Object.values(messages.CARD_READER_VALUES),
  messages.READINESS_CHECKING,
  messages.CARD_READER_CONFIRM_TITLE,
  messages.CARD_READER_CONFIRM_BUTTON,
  messages.CARD_READER_CANCEL_BUTTON,
  messages.TUNER_PLACE_TITLE,
  messages.TUNER_PLACES.local.title,
  messages.TUNER_PLACES.remote.title,
  messages.TUNER_MODEL_TITLE,
  messages.TUNER_DETAILS_SUMMARY,
  messages.MANAGE_B_LABEL,
  messages.SHARED_MIRAKURUN_LABEL,
  messages.REMOTE_TITLE,
  messages.REMOTE_URL_LABEL,
  messages.REMOTE_CHECK_BUTTON,
  ...messages.REMOTE_FAILED_CHECKS,
  messages.REGION_TITLE,
  messages.SCAN_BSCS_LABEL,
  messages.SCAN_BUTTON,
  messages.SCAN_AGAIN_BUTTON,
  messages.FOUND_TITLE,
  messages.SCAN_MISSING_SUMMARY,
  messages.SCAN_USE_RESULT_BUTTON,
  messages.SCAN_REDO_BUTTON,
  messages.TUNER_CHECKING_BUTTON,
  messages.TUNER_CHECKING_VALUE,
  messages.TUNER_USE_REMOTE_BUTTON,
  messages.TUNER_MANUAL_SUMMARY,
  messages.RECHECK_BUTTON,
  messages.localFoundTitle(['PT3'], counts),
  ...messages.SCAN_NONE_CHECKS,
  messages.BACK_TO_TUNERS_LABEL,
  messages.CHANNEL_PICK_TITLE,
  messages.KEEP_TITLE,
  messages.RING_DAYS_LABEL,
  messages.QUALITY_LABEL,
  messages.RETENTION_LABEL,
  messages.KEEP_HOURS_CHOICES.all.title,
  messages.KEEP_HOURS_CHOICES.pick.title,
  messages.CAPACITY_TITLE,
  ...Object.values(messages.CAPACITY_VERDICTS),
  messages.RING_ONE_DAY_BUTTON,
  messages.REPICK_CHANNELS_BUTTON,
  messages.STORAGE_DETAILS_SUMMARY,
  ...Object.values(messages.STORAGE_PLACE_LABELS),
  messages.GPU_TITLE,
  messages.NOTIFY_TITLE,
  messages.NOTIFY_CHOICES.later.title,
  messages.NOTIFY_CHOICES.now.title,
  messages.NOTIFY_TEST_BUTTON,
  messages.SUMMARY_TITLE,
  ...Object.values(messages.SUMMARY_LABELS),
  messages.START_CONFIRM_TITLE,
  messages.STARTING_TITLE,
  messages.STARTED_TITLE,
  messages.STARTED_SAVED,
  messages.STARTED_PREPARING,
  messages.startedRecordingText(2),
  messages.STARTED_GUIDE,
  messages.HOME_BUTTON,
  messages.STATUS_BUTTON,
  messages.stepCounterText(3, 7),
];

describe('初期設定ウィザードの文言', () => {
  it('ですます調で「。」または「？」で閉じ、内部用語を表示しない', () => {
    for (const text of sentences) {
      expect(text, text).toMatch(/[。？]$/);
      expect(text, text).not.toMatch(INTERNAL);
    }
  });

  it('見出しとボタンは「。」で閉じず、内部用語を表示しない', () => {
    for (const text of labels) {
      expect(text, text).not.toMatch(/。$/);
      expect(text, text).not.toMatch(INTERNAL);
    }
  });

  it('管理の言葉（登録、外す、削除、未設定）を使用しない', () => {
    for (const text of [...sentences, ...labels]) expect(text, text).not.toMatch(ADMIN_WORDS);
  });

  it('「Mirakurun」は、ネットワーク越しのチューナーの選択肢の説明にのみ出す', () => {
    const withName = [...sentences, ...labels].filter((text) => text.includes('Mirakurun'));
    expect(withName).toEqual([messages.TUNER_PLACES.remote.text]);
  });

  it('「全録」にかっこ書きを付けず、「パソコン」「版」を使用しない', () => {
    for (const text of [...sentences, ...labels]) {
      expect(text, text).not.toMatch(/全録（/);
      expect(text, text).not.toMatch(/パソコン/);
    }
  });

  it('日本語と数字のあいだに空白を入れない（英字の単位の前は空ける）', () => {
    expect(messages.stepCounterText(3, 7)).toBe('手順3 / 7');
    expect(messages.formatSeconds(45)).toBe('45秒');
    expect(messages.formatSeconds(130)).toBe('2分10秒');
    expect(messages.formatSeconds(300)).toBe('5分');
    expect(messages.bandCountText(counts)).toBe('地デジ2本、BS・CS 2本');
    expect(messages.bandCountText({ gr: 0, bsCs: 0, any: 8 })).toBe('地デジ・BS・CS共用8本');
    expect(messages.startConfirmText(2)).toBe('2局の全録を開始します。よろしいですか？');
    expect(messages.scanDoneText(8)).toBe('8局が見つかりました。');
  });

  it('手順の名前に「（任意）」を付けず、本文で伝える', () => {
    expect(messages.NOTIFY_LEAD).toContain('設定しなくても全録は開始できます。');
  });

  it('チューナーで録れる数の文', () => {
    expect(messages.tunerLimitText(counts)).toBe(
      '同時に録画できるのは、地デジ2局、BS・CS 2局までです。',
    );
    expect(messages.tunerLimitText({ gr: 2, bsCs: 0, any: 0 })).toBe(
      '同時に録画できるのは地デジ2局までです。',
    );
    expect(messages.tunerLimitText({ gr: 0, bsCs: 0, any: 8 })).toBe(
      '同時に録画できるのは8局までです。',
    );
  });

  it('設定内容の文', () => {
    expect(
      messages.tunersDecidedText({
        place: 'local',
        model: 'PT3',
        total: counts,
        timeshift: counts,
        allTimeshift: true,
      }),
    ).toBe('このマシンのPT3のチューナー（地デジ2本、BS・CS 2本）を、全録に使用します。');
    expect(
      messages.tunersDecidedText({
        place: 'local',
        model: null,
        total: { gr: 2, bsCs: 0, any: 0 },
        timeshift: { gr: 1, bsCs: 0, any: 0 },
        allTimeshift: false,
      }),
    ).toBe('このマシンのチューナー（地デジ2本）のうち、地デジ1本を全録に使用します。');
    expect(messages.channelsDecidedText(8)).toBe(
      '受信できる8局を使用します。全録する局は、次の手順で選択します。',
    );
    expect(
      messages.recordingDecidedText({
        count: 2,
        ringDays: '2日',
        quality: '標準',
        retention: '2週間',
      }),
    ).toBe('2局を全録し、DR（放送画質）を2日、標準の画質に変換した番組を2週間残します。');
  });

  it('要約の文（録画先は、このマシンの上の場所で出す）', () => {
    expect(
      messages.summaryStorageText({
        place: '/srv/mirune-ring',
        need: '約180 GB',
        free: '2.7 TB',
      }),
    ).toBe('/srv/mirune-ring（必要な容量約180 GB、空き容量2.7 TB）');
    expect(messages.summaryStorageText({ place: null, need: '約180 GB', free: null })).toBe(
      'インストールのときに選択したディスク（必要な容量約180 GB）',
    );
    expect(messages.summaryTunersText({ place: 'local', model: 'PT3', timeshift: counts })).toBe(
      'このマシンのPT3（地デジ2本、BS・CS 2本）',
    );
    expect(messages.summaryChannelsText(['NHK総合', 'NHK Eテレ'])).toBe('2局：NHK総合、NHK Eテレ');
  });

  it('リモコンの番号（地デジの3桁の番号の上2桁）', () => {
    expect(messages.remoteKeyLabel('011')).toBe('1');
    expect(messages.remoteKeyLabel('121')).toBe('12');
    expect(messages.remoteKeyLabel('101ch')).toBe('101ch');
    expect(messages.remoteKeyLabel(null)).toBe('');
  });

  it('検出の進み具合：見つかった局が届くときは数を、届かないうちは経過と見込みを出す', () => {
    expect(
      messages.scanProgressText({
        phase: 'scanning',
        found: [
          { type: 'GR', name: 'NHK総合', number: '011' },
          { type: 'GR', name: 'NHK総合2', number: '012', isSub: true },
        ],
      }),
    ).toBe('検出中です。見つかった局から順に表示します（1局）。');
    expect(
      messages.scanProgressText({ phase: 'scanning', elapsedSeconds: 130, estimatedSeconds: 300 }),
    ).toBe('検出中です（経過2分10秒、およそ5分）。見つかった局は、検出が完了すると表示されます。');
    expect(messages.scanPercent({ scannedCount: 5, channelCount: 20 })).toBe(25);
    expect(messages.scanPercent({ elapsedSeconds: 150, estimatedSeconds: 300 })).toBe(50);
    expect(messages.scanPercent({ elapsedSeconds: 900, estimatedSeconds: 300 })).toBe(95);
    expect(messages.scanPercent({})).toBe(5);
  });
});

describe('設定画面の部品が使用する文言', () => {
  it('ですます調で閉じ、内部用語を表示しない', () => {
    for (const text of [
      messages.HOST_NAME_NOTE,
      messages.LOCAL_DETECT_LEAD,
      messages.LOCAL_DETECT_SAME_TEXT,
      messages.LOCAL_DETECT_ADDED_TEXT,
      messages.localMissingText(1),
      messages.LOCAL_DETECT_NONE_TEXT,
      messages.LOCAL_DETECT_NONE_NOTE,
      messages.DETECT_LEAD,
      messages.WORKER_NAME_NOTE,
      messages.STORAGE_ADDED_TEXT,
      messages.STORAGE_DUPLICATE_TEXT,
      messages.STORAGE_PROBE_FAILED_TEXT,
      messages.STORAGE_NOT_WRITABLE_TEXT,
      messages.storageNotWritableText('permission'),
      messages.storageNotWritableText('read_only'),
      messages.HOST_ADDED_TEXT,
      messages.TUNERS_SAVED_TEXT,
      messages.DETECT_FAILED_TEXT,
      messages.DETECT_EMPTY_TEXT,
      messages.hostDeleteConfirmText('このマシン（録画サーバー）'),
      messages.YIELD_SINGLE_TUNER_NOTE,
      messages.YIELD_SAVED_TEXT,
      messages.YIELD_SAVE_FAILED_TEXT,
    ]) {
      expect(text, text).toMatch(/[。？]$/);
      expect(text, text).not.toMatch(/\bring\b|\bTS\b|HEVC|mirakc|coordinator|\bworker\b/i);
    }
  });
});

describe('ほかの録画に譲る', () => {
  it('ラベルは名詞でなく動詞の短い形、説明はですます調で内部用語を含まない', () => {
    expect(messages.YIELD_LABEL).toBe('ほかの録画ソフトに譲る');
    for (const text of [messages.YIELD_NOTE, messages.YIELD_INEFFECTIVE_NOTE]) {
      expect(text).toMatch(/。$/);
      expect(text).not.toMatch(INTERNAL);
      expect(text).not.toMatch(/優先度|priority|X-Mirakurun/i);
    }
  });

  it('譲る設定が効かないのは、種別か検出の結果がmirakcのときのみ', () => {
    expect(messages.yieldIneffective('mirakc')).toBe(true);
    expect(messages.yieldIneffective('mirakurun', 'mirakc')).toBe(true);
    expect(messages.yieldIneffective('mirakurun', 'mirakurun')).toBe(false);
    expect(messages.yieldIneffective('mirakurun', 'unknown')).toBe(false);
    expect(messages.yieldIneffective('mirakurun')).toBe(false);
  });
});

describe('チューナーの用途の自動（初期設定の手順2）', () => {
  it('文は「。」で閉じ、内部用語を表示しない', () => {
    for (const text of [
      messages.TUNER_AUTO_NOTE,
      messages.NO_RESERVE_MANUAL_TEXT,
      messages.tunersDecidedText({
        place: 'local',
        model: null,
        total: { gr: 2, bsCs: 0, any: 0 },
        timeshift: { gr: 0, bsCs: 0, any: 0 },
        allTimeshift: false,
        auto: true,
      }),
    ]) {
      expect(text).toMatch(/。$/);
      expect(text).not.toMatch(/mirakc|ring|HEVC|\bTS\b/i);
    }
  });

  it('自動のときは、用途をMiruneが決定すると言い、本数は言わない', () => {
    expect(messages.tunerUseText(true, { gr: 2, bsCs: 0, any: 0 }, true)).toBe(
      messages.TUNER_AUTO_USE,
    );
    expect(
      messages.tunersDecidedText({
        place: 'local',
        model: null,
        total: { gr: 2, bsCs: 0, any: 0 },
        timeshift: { gr: 2, bsCs: 0, any: 0 },
        allTimeshift: true,
        auto: true,
      }),
    ).toContain('用途は、Miruneが決定します');
  });
});

describe('チューナーとチャンネルの検出（ISDBScanner。docs/design/isdb-scanner-ui.md）', () => {
  it('見つかった行の題と補足：機種が1つなら補足なし、2つ以上は機種ごと、使用中は本数', () => {
    expect(messages.localFoundTitle(['PT3'], counts)).toBe('PT3（地デジ2本、BS・CS 2本）');
    expect(messages.localFoundTitle(['PT3', 'PX-W3U4'], { gr: 2, bsCs: 2, any: 4 })).toBe(
      'PT3、PX-W3U4（地デジ2本、BS・CS 2本、地デジ・BS・CS共用4本）',
    );
    const one = [{ model: 'PT3', counts }];
    const none = { gr: 0, bsCs: 0, any: 0 };
    expect(
      messages.localFoundSub({ perModel: one, busy: none, busyCount: 0, count: 4 }),
    ).toBeUndefined();
    expect(
      messages.localFoundSub({
        perModel: one,
        busy: { gr: 1, bsCs: 0, any: 0 },
        busyCount: 1,
        count: 4,
      }),
    ).toBe('このうち地デジ1本は、現在使用中です。');
    expect(messages.localFoundSub({ perModel: one, busy: counts, busyCount: 4, count: 4 })).toBe(
      'すべて、現在使用中です。',
    );
  });

  it('進めない理由：確認中と、チューナーが見つからないとき', () => {
    expect(messages.blockerText('tuner_checking')).toBe(
      'チューナーの確認が完了するまでお待ちください。',
    );
    expect(messages.blockerText('no_tuner')).toContain('もう一度確認');
    expect(messages.blockerText('no_channel')).toContain('受信できる局を検出');
  });

  it('検出の進み具合：見込みを過ぎたら、残りを約束しない', () => {
    expect(
      messages.scanProgressText({ phase: 'scanning', elapsedSeconds: 130, estimatedSeconds: 360 }),
    ).toBe('検出中です（経過2分10秒、およそ6分）。見つかった局は、検出が完了すると表示されます。');
    expect(
      messages.scanProgressText({ phase: 'scanning', elapsedSeconds: 430, estimatedSeconds: 360 }),
    ).toBe('検出中です（経過7分10秒）。完了までもう少しかかります。');
    expect(messages.scanProgressText({ phase: 'waiting' })).toBe('検出の開始待ちです。');
  });

  it('検出の失敗は、種類ごとの文。内部の文を出さない', () => {
    const kinds = [
      'timeshift',
      'recording',
      'reservation',
      'tuners_busy',
      'timeout',
      'remote_read',
    ] as const;
    const texts = kinds.map((kind) => messages.scanFailureText(kind));
    expect(new Set(texts).size).toBe(kinds.length);
    expect(messages.scanFailureText('timeshift')).toBe(messages.SCAN_NOT_ALLOWED_TEXT);
    expect(messages.scanFailureText('import_failed')).toBe(messages.scanFailureText(null));
    expect(messages.scanFailureText(null)).not.toContain('（');
  });

  it('インストールのときの結果：日付と放送ごとの局の数', () => {
    expect(
      messages.installerResultText({
        at: new Date('2026-12-05T03:00:00Z'),
        counts: { GR: 9, BS: 30, CS: 4 },
      }),
    ).toBe('インストールのときに検出した結果があります（12/5（土）、地デジ9局、BS・CS 34局）。');
    expect(
      messages.installerResultText({
        at: new Date('2026-12-05T03:00:00Z'),
        counts: { GR: 9, BS: 0, CS: 0 },
      }),
    ).toBe('インストールのときに検出した結果があります（12/5（土）、地デジ9局）。');
  });
});

describe('判定の結果がないまま「自動で判定する」へ変えるとき', () => {
  it('選択できない理由と、先に検出する操作と、検出しないときの復号の場所を伝える', () => {
    const text = messages.autoDecodeNeedsDetectionText('チューナーPC');
    expect(text.startsWith('チューナーPC：')).toBe(true);
    expect(text).toContain(`「${messages.DECODE_SETTING_OPTIONS.auto}」は選択できません`);
    expect(text).toContain('「チューナーを検出」');
    expect(text).toContain('録画サーバーで復号します');
    expect(text).toMatch(/。$/);
  });

  it('マシンのカードの中では、名前を付けない', () => {
    expect(messages.autoDecodeNeedsDetectionText()).toMatch(/^復号する場所/);
  });
});
