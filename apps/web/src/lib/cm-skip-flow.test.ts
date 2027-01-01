import { describe, expect, it } from 'vitest';
import type { CmSkipChannel, CmSkipRecording } from './cm-skip';
import {
  INITIAL_LOCAL,
  type LogoState,
  actionErrorText,
  channelRow,
  checkVerdict,
  isAbsentCheck,
  defaultRecording,
  deriveWizardView,
  discardNeedsConfirm,
  importFitProblem,
  methodOf,
  needsPolling,
  pollIntervalMs,
  progressView,
  recordingOf,
  segmentBars,
  selectedFrameIndex,
  splitChannels,
  stepOfView,
  stepsOf,
  totalSegmentMs,
} from './cm-skip-flow';
import {
  CONFLICT_TEXT,
  IMPORT_STEPS,
  MISMATCH_TEXT,
  NOT_REQUESTED_TEXT,
  STATUS_NONE,
  WORKING_EXISTS_TEXT,
} from './cm-skip-messages';

// 場面は1枚（cm-detection.md §10「場面は1枚」）。番号は0
const frames = (round: number, selected: number | null = null) => ({
  round,
  selected,
  items: [{ index: 0, sec: 720 + round * 60, file: `frame-r${round}-00.jpg` }],
});

const logo = (patch: Partial<LogoState>): LogoState => ({
  id: 7,
  status: 'draft',
  verdict: null,
  canActivate: false,
  frames: null,
  rect: null,
  error: null,
  checks: [],
  ...patch,
});

const RECT = { x: 1200, y: 60, w: 160, h: 80 };

const IMPORTED = {
  kind: 'lgd2' as const,
  fileName: 'SAMPLE.lgd2',
  name: 'SAMPLE',
  index: 0,
  count: 1,
  sourceFrame: null,
  serviceId: null,
  fileSha256: 'a'.repeat(64),
};

describe('ロゴのデータを読み込む手順（cm-detection.md §4.17）', () => {
  const importing = { ...INITIAL_LOCAL, method: 'import' as const };
  it('ファイルを選択する → 録画を選択する（ロゴを作成する前）', () => {
    expect(deriveWizardView(null, importing, null)).toEqual({ kind: 'import-file' });
    expect(deriveWizardView(null, { ...importing, pick: 'recording' }, null)).toEqual({
      kind: 'import-recording',
    });
    expect(methodOf(null, importing)).toBe('import');
    expect(stepsOf('import')).toBe(IMPORT_STEPS);
    expect(stepOfView({ kind: 'import-file' }, 'import')).toBe('file');
    expect(stepOfView({ kind: 'import-recording' }, 'import')).toBe('recording');
  });

  it('下書きは場面が届くまで待ち、届いたら位置の確認。確かめ・結果・失敗へ進む', () => {
    const draft = logo({ imported: IMPORTED });
    expect(methodOf(draft, INITIAL_LOCAL)).toBe('import');
    expect(deriveWizardView(draft, INITIAL_LOCAL, null).kind).toBe('frames-wait');
    const placed = logo({ imported: IMPORTED, frames: frames(0), rect: RECT });
    expect(deriveWizardView(placed, INITIAL_LOCAL, null)).toEqual({ kind: 'place', reason: null });
    // 録画から作るときの「範囲」の選び直しは、読み込んだロゴでは出さない
    expect(deriveWizardView(placed, { pick: 'rect', requestedRound: null }, 3).kind).toBe('place');
    expect(stepOfView({ kind: 'place', reason: null }, 'import')).toBe('place');
    expect(
      deriveWizardView(logo({ ...placed, status: 'checking' }), INITIAL_LOCAL, null).kind,
    ).toBe('checking');
    expect(stepOfView({ kind: 'checking' }, 'import')).toBe('check');
    expect(deriveWizardView(logo({ ...placed, status: 'ready' }), INITIAL_LOCAL, null).kind).toBe(
      'result',
    );
    expect(
      deriveWizardView(
        logo({ ...placed, status: 'failed', error: 'record_gone' }),
        INITIAL_LOCAL,
        null,
      ),
    ).toEqual({ kind: 'failed', reason: 'record_gone' });
    expect(
      deriveWizardView(logo({ imported: IMPORTED, error: 'record_gone' }), INITIAL_LOCAL, null),
    ).toEqual({ kind: 'frames-failed', reason: 'record_gone' });
  });

  it('ロゴが録画の映像に収まるか（場面が届いてから）', () => {
    const base = { rect: { x: 1300, y: 60, w: 140, h: 40 }, imported: IMPORTED };
    expect(importFitProblem({ ...base, frame: null })).toBeNull();
    expect(importFitProblem({ ...base, frame: { width: 1440, height: 1080 } })).toBeNull();
    expect(
      importFitProblem({
        ...base,
        rect: { ...base.rect, x: 1740 },
        frame: { width: 1440, height: 1080 },
      }),
    ).toBe('outside');
    expect(
      importFitProblem({
        ...base,
        imported: { ...IMPORTED, sourceFrame: { width: 720, height: 480 } },
        frame: { width: 1440, height: 1080 },
      }),
    ).toBe('other_resolution');
  });

  it('ファイルを読めなかったときの文', () => {
    expect(actionErrorText(400, 'bad_file', 'not_logo_file')).toMatch(
      /ロゴのデータのファイルではない/,
    );
    expect(actionErrorText(413, 'bad_file', 'file_too_large')).toMatch(/16 MB/);
  });
});

describe('手順の画面（deriveWizardView）', () => {
  it('ロゴがなければ、用意のしかたを選択する → 録画から作成するなら録画を選択する', () => {
    expect(deriveWizardView(null, INITIAL_LOCAL, null)).toEqual({ kind: 'method' });
    expect(stepOfView({ kind: 'method' })).toBeNull();
    expect(deriveWizardView(null, { ...INITIAL_LOCAL, method: 'scan' }, null)).toEqual({
      kind: 'recording',
    });
  });

  it('下書きで場面がなければ用意を待つ → 届いたら場面を選択する', () => {
    expect(deriveWizardView(logo({}), INITIAL_LOCAL, null).kind).toBe('frames-wait');
    expect(deriveWizardView(logo({ frames: frames(0) }), INITIAL_LOCAL, null)).toEqual({
      kind: 'frame',
      canRequestMore: true,
      reason: null,
    });
  });

  it('「別の場面にする」は、頼んだ回が届くまで待つ', () => {
    const local = { pick: null, requestedRound: 1 };
    expect(deriveWizardView(logo({ frames: frames(0) }), local, null).kind).toBe('frames-wait');
    expect(deriveWizardView(logo({ frames: frames(1) }), local, null).kind).toBe('frame');
  });

  it('「この場面で範囲を選択する」で範囲を選択する。場面がなくなっていれば場面を選択し直す', () => {
    const local = { pick: 'rect' as const, requestedRound: null };
    expect(deriveWizardView(logo({ frames: frames(0) }), local, 0).kind).toBe('rect');
    expect(deriveWizardView(logo({ frames: frames(0) }), local, 30).kind).toBe('frame');
  });

  it('中止して戻った・再読み込みした下書きは、範囲を描いてあれば範囲の手順から', () => {
    const drafted = logo({ frames: frames(0, 0), rect: RECT });
    expect(deriveWizardView(drafted, INITIAL_LOCAL, null).kind).toBe('rect');
    expect(selectedFrameIndex(drafted, null)).toBe(0);
    expect(deriveWizardView(drafted, { pick: 'frame', requestedRound: null }, null).kind).toBe(
      'frame',
    );
  });

  it('場面を作れなかった：場面がなければ失敗の画面、あれば前の場面に理由を添える', () => {
    expect(deriveWizardView(logo({ error: 'record_gone' }), INITIAL_LOCAL, null)).toEqual({
      kind: 'frames-failed',
      reason: 'record_gone',
    });
    expect(
      deriveWizardView(logo({ frames: frames(0), error: 'tool_failed' }), INITIAL_LOCAL, null),
    ).toEqual({ kind: 'frame', canRequestMore: true, reason: 'tool_failed' });
  });

  it('解析中・確認中・確認済み・失敗・使用中', () => {
    const base = { frames: frames(0, 0), rect: RECT };
    expect(deriveWizardView(logo({ ...base, status: 'scanning' }), INITIAL_LOCAL, null).kind).toBe(
      'scanning',
    );
    expect(deriveWizardView(logo({ ...base, status: 'checking' }), INITIAL_LOCAL, null).kind).toBe(
      'checking',
    );
    expect(deriveWizardView(logo({ ...base, status: 'ready' }), INITIAL_LOCAL, null).kind).toBe(
      'result',
    );
    expect(
      deriveWizardView(
        logo({ ...base, status: 'failed', error: 'logo_unreadable' }),
        INITIAL_LOCAL,
        null,
      ),
    ).toEqual({ kind: 'failed', reason: 'logo_unreadable' });
    expect(deriveWizardView(logo({ ...base, status: 'active' }), INITIAL_LOCAL, null).kind).toBe(
      'used',
    );
    expect(deriveWizardView(logo({ ...base, status: 'retired' }), INITIAL_LOCAL, null).kind).toBe(
      'used',
    );
  });

  it('確認済み・失敗から「範囲を選択し直す」。別の場面は頼めない（下書きのみ）', () => {
    const ready = logo({ status: 'ready', frames: frames(0, 0), rect: RECT });
    expect(deriveWizardView(ready, { pick: 'rect', requestedRound: null }, null).kind).toBe('rect');
    expect(deriveWizardView(ready, { pick: 'frame', requestedRound: null }, null)).toEqual({
      kind: 'frame',
      canRequestMore: false,
      reason: null,
    });
  });

  it('「別の録画で作成する」は録画を選択する', () => {
    expect(
      deriveWizardView(logo({ status: 'ready' }), { pick: 'recording', requestedRound: null }, null)
        .kind,
    ).toBe('recording');
  });

  it('手順のラベルと、読み直す画面', () => {
    expect(stepOfView({ kind: 'frames-wait' })).toBe('frame');
    expect(stepOfView({ kind: 'failed', reason: null })).toBe('scan');
    expect(stepOfView({ kind: 'used' })).toBe('result');
    expect(needsPolling({ kind: 'scanning' })).toBe(true);
    expect(needsPolling({ kind: 'checking' })).toBe(true);
    expect(needsPolling({ kind: 'frames-wait' })).toBe(true);
    expect(needsPolling({ kind: 'rect' })).toBe(false);
    expect(needsPolling({ kind: 'result' })).toBe(false);
  });

  it('場面の1枚を待つあいだは1秒おき、ほかは2秒おき、隠れていれば10秒おきに読み直す', () => {
    expect(pollIntervalMs(false, 'frames-wait')).toBe(1_000);
    expect(pollIntervalMs(false, 'scanning')).toBe(2_000);
    expect(pollIntervalMs(true, 'frames-wait')).toBe(10_000);
  });

  it('「やめる」で確認を挟むのは、解析の結果を捨てるときのみ', () => {
    expect(discardNeedsConfirm(null)).toBe(false);
    expect(discardNeedsConfirm(logo({}))).toBe(false);
    expect(discardNeedsConfirm(logo({ status: 'ready' }))).toBe(true);
    expect(discardNeedsConfirm(logo({ status: 'failed' }))).toBe(true);
  });
});

const recording = (patch: Partial<CmSkipRecording>): CmSkipRecording => ({
  recordingId: 100,
  programId: 1,
  name: '番組',
  startAt: '2026-11-09T12:00:00.000Z',
  durationMs: 30 * 60_000,
  ...patch,
});

describe('録画', () => {
  it('既定は30分以上の最も新しい番組（一覧の並びのまま）。なければ先頭', () => {
    const short = recording({ recordingId: 3, durationMs: 25 * 60_000 });
    const long = recording({ recordingId: 2 });
    expect(defaultRecording([short, long])?.recordingId).toBe(2);
    expect(defaultRecording([short])?.recordingId).toBe(3);
    expect(defaultRecording([])).toBeNull();
  });

  it('確認の結果の録画の名前。録画の番号のない古い項目で一覧になければ、記録の番号（開始のUNIX秒）から日時', () => {
    const list = [recording({ recordingId: 10, name: 'アニメ' })];
    expect(recordingOf({ recordingId: 10 }, list).name).toBe('アニメ');
    const missing = recordingOf({ recordId: 1_762_700_000 }, list);
    expect(missing.name).toBeNull();
    expect(missing.startAt.getTime()).toBe(1_762_700_000_000);
  });
});

const channel = (patch: Partial<CmSkipChannel>): CmSkipChannel => ({
  channelId: 3,
  name: 'こもれびテレビ',
  noCm: false,
  detect: true,
  active: null,
  working: null,
  ready: null,
  failed: null,
  previous: [],
  mismatchSince: null,
  ...patch,
});

describe('局の一覧の行', () => {
  it('ロゴなし：「ロゴを作成する」で手順1へ', () => {
    const row = channelRow(channel({}));
    expect(row.status).toBe(STATUS_NONE);
    expect(row.action).toEqual({
      label: 'ロゴを作成する',
      href: '/settings/cm-skip/3?new=1',
      primary: false,
    });
  });

  it('作業中は続きから、確認待ちは結果を開く', () => {
    expect(channelRow(channel({ working: { id: 9, status: 'scanning' } }))).toMatchObject({
      status: '作成中（ロゴの解析中）',
      action: { label: '続きを表示', href: '/settings/cm-skip/3?logo=9', primary: true },
    });
    expect(channelRow(channel({ ready: { id: 8, verdict: 'good' } })).action).toEqual({
      label: '結果を表示',
      href: '/settings/cm-skip/3?logo=8',
      primary: true,
    });
  });

  it('使用中：使用を開始した日と割合。合わなくなった疑いは注意を添え、作成し直しを主にする', () => {
    const active = {
      id: 5,
      version: 2,
      createdAt: '2026-11-08T03:00:00.000Z',
      activatedAt: '2026-11-09T03:00:00.000Z',
      matchRate: 0.823,
    };
    const row = channelRow(channel({ active }));
    expect(row.status).toBe('使用中（11/9から。ロゴが映っていた割合82\u00a0%）');
    expect(row.tone).toBe('ok');
    expect(row.warning).toBeNull();
    expect(row.action.primary).toBe(false);
    const mismatch = channelRow(channel({ active, mismatchSince: '2026-11-10T00:00:00.000Z' }));
    expect(mismatch.warning).toBe(MISMATCH_TEXT);
    expect(mismatch.action).toEqual({
      label: '作成し直す',
      href: '/settings/cm-skip/3?new=1',
      primary: true,
    });
  });

  it('CMのない局を分ける（決定するのは一覧のAPI。並びはそのまま）', () => {
    const { withCm, noCm } = splitChannels([
      { name: 'こもれびテレビ', noCm: false },
      { name: 'NHK Eテレ', noCm: true },
      { name: 'ほしぞら放送', noCm: false },
    ]);
    expect(withCm.map((c) => c.name)).toEqual(['こもれびテレビ', 'ほしぞら放送']);
    expect(noCm.map((c) => c.name)).toEqual(['NHK Eテレ']);
  });
});

describe('進み具合', () => {
  it('仕事がない・始まっていなければ待ち', () => {
    expect(progressView(null).waiting).toBe(true);
    expect(progressView({ state: 'waiting', progress: null }).waiting).toBe(true);
  });

  it('待っている理由（ほかの局のロゴの解析など）は、始まる前だけ渡す', () => {
    const waitingFor = { kind: 'logo' as const, channelName: 'BS11', step: 'logo-check' as const };
    expect(progressView({ state: 'delayed', progress: null, waitingFor }).waitingFor).toEqual(
      waitingFor,
    );
    expect(
      progressView({ state: 'active', progress: { kind: 'logo-scan', percent: 5 }, waitingFor })
        .waitingFor,
    ).toBeNull();
  });

  it('解析：読んだ割合、使えた場面、残り。確認：何本目か', () => {
    expect(
      progressView({
        state: 'active',
        progress: { kind: 'logo-scan', percent: 42, scenes: 1500, uniformScenes: 320, etaSec: 200 },
      }),
    ).toEqual({
      waiting: false,
      interrupted: false,
      waitingFor: null,
      percent: 42,
      scenes: { uniform: 320, total: 1500 },
      etaSec: 200,
      recording: null,
    });
    expect(
      progressView({
        state: 'active',
        progress: { kind: 'logo-check', percent: 10, recording: 2, recordings: 3 },
      }).recording,
    ).toEqual({ index: 2, total: 3 });
  });
});

describe('進み具合：workerの停止で中断したとき（cm-detection.md §4.7）', () => {
  it('待ちの状態に前の進み具合が残っていれば中断とし、前の割合・残り・何本目かは表示しない', () => {
    const view = progressView({
      state: 'delayed',
      progress: { kind: 'logo-check', percent: 45, etaSec: 120, recording: 2, recordings: 3 },
      waitingFor: { kind: 'update' },
    });
    expect(view).toEqual({
      waiting: true,
      interrupted: true,
      waitingFor: { kind: 'update' },
      percent: null,
      scenes: null,
      etaSec: null,
      recording: null,
    });
    // 止まったジョブ（stalled）が待ちに戻ったときも同じ
    expect(
      progressView({ state: 'waiting', progress: { kind: 'logo-scan', percent: 80 } }).interrupted,
    ).toBe(true);
  });

  it('始まる前の待ち（進み具合なし）と、再実行して動いているときは中断ではない', () => {
    expect(progressView({ state: 'delayed', progress: null }).interrupted).toBe(false);
    expect(progressView(null).interrupted).toBe(false);
    // encoderは始めるときに進み具合を空にする（kindとマシンのみ）。割合がまだないので、バーは動きのある表示
    const restarted = progressView({ state: 'active', progress: { kind: 'logo-scan' } });
    expect(restarted).toMatchObject({ waiting: false, interrupted: false, percent: null });
  });
});

describe('確認の結果', () => {
  it('CMの区間をバー上の位置にする（録画の外は切る）', () => {
    expect(
      segmentBars(
        [
          { startMs: 0, endMs: 60_000 },
          { startMs: 900_000, endMs: 990_000 },
          { startMs: 1_780_000, endMs: 1_900_000 },
        ],
        1_800_000,
      ),
    ).toEqual([
      { left: 0, width: (60_000 / 1_800_000) * 100 },
      { left: 50, width: 5 },
      { left: (1_780_000 / 1_800_000) * 100, width: (20_000 / 1_800_000) * 100 },
    ]);
    expect(segmentBars([{ startMs: 0, endMs: 10 }], 0)).toEqual([]);
    expect(
      totalSegmentMs([
        { startMs: 0, endMs: 60_000 },
        { startMs: 100_000, endMs: 130_000 },
      ]),
    ).toBe(90_000);
  });

  it('録画1本の判定は判定の定数に従い、確認できなかった録画は判定しない', () => {
    expect(checkVerdict({ matchRate: 0.9, source: false })).toBe('good');
    expect(checkVerdict({ matchRate: 0, source: false, error: 'record_gone' })).toBeNull();
  });

  it('解析に使用した録画以外でロゴが表示されていない録画は、ラベルを付けずに外す（cm-detection.md §4.19の2）', () => {
    // BS11の通販番組（0.0 %）。合いの悪いロゴの18.4 %は外さずに「合っていません」
    expect(checkVerdict({ matchRate: 0, source: false })).toBeNull();
    expect(isAbsentCheck({ matchRate: 0, source: false })).toBe(true);
    expect(isAbsentCheck({ matchRate: 0.049, source: false })).toBe(true);
    expect(isAbsentCheck({ matchRate: 0.05, source: false })).toBe(false);
    expect(checkVerdict({ matchRate: 0.184, source: false })).toBe('poor');
    // 解析に使った録画は0 %でも外さない（合わないロゴを見逃さない）
    expect(isAbsentCheck({ matchRate: 0, source: true })).toBe(false);
    expect(checkVerdict({ matchRate: 0, source: true })).toBe('poor');
    expect(isAbsentCheck({ matchRate: 0, source: false, error: 'record_gone' })).toBe(false);
  });
});

describe('操作のエラー', () => {
  it('何が起きたかと、できることの文にする', () => {
    expect(actionErrorText(409, 'working_exists')).toBe(WORKING_EXISTS_TEXT);
    expect(actionErrorText(409, 'conflict')).toBe(CONFLICT_TEXT);
    expect(actionErrorText(503, 'not_requested')).toBe(NOT_REQUESTED_TEXT);
  });
});
