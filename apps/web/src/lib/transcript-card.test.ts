import { describe, expect, it } from 'vitest';
import { deriveCard, recentCardSections } from './transcript-card';
import type { TranscriptStatus, TranscriptWorker } from './transcript-status-wire';

const worker = (over: Partial<TranscriptWorker> = {}): TranscriptWorker => ({
  label: 'このマシン（録画サーバー）',
  configured: true,
  state: 'ready',
  device: 'cuda',
  download: null,
  error: null,
  blocked: null,
  window: null,
  nvidia: true,
  current: null,
  ...over,
});

const status = (over: Partial<TranscriptStatus> = {}): TranscriptStatus => ({
  readable: true,
  settings: { enabled: true, genres: [0, 1] },
  workers: [],
  backlog: 132,
  doneTotal: 1284,
  today: { count: 41, durationMs: 38 * 3_600_000 },
  failedCount: 0,
  failures: [],
  waiting: [],
  waitingMore: 0,
  recent: [],
  recentMore: false,
  generatedAt: '2026-11-30T03:00:00.000Z',
  ...over,
});

const current = {
  recordingId: 1,
  playMediaId: 10,
  programName: '町中華めぐり',
  channelName: 'BSテレ東',
  startAt: '2026-11-29T12:00:00.000Z',
  programDurationMs: 54 * 60_000,
  doneMs: 38 * 60_000,
  totalMs: 54 * 60_000,
};

describe('状態のカードの組み立て', () => {
  it('入れていない：設定の鍵がない、またはabsent。NVIDIAでなければ案内を足す', () => {
    const a = deriveCard(worker({ configured: false, state: 'absent', device: null }), status());
    expect(a).toMatchObject({ kind: 'absent', absent: true, tone: 'line', noGpuWarning: false });
    expect(
      deriveCard(worker({ state: 'absent', nvidia: false, device: null }), status()).noGpuWarning,
    ).toBe(true);
  });

  it('応えない（unreachable）は準備中', () => {
    expect(deriveCard(worker({ state: 'unreachable', device: null }), status())).toMatchObject({
      kind: 'preparing',
      badge: '準備中',
      tone: 'warn',
    });
  });

  it('取得中：割合、大きさ、速さ、残りを出す。全体が分からなければ割合と大きさは出さない', () => {
    const d = { doneBytes: 2.1e9, totalBytes: 4.8e9, bytesPerSec: 2e6 };
    const card = deriveCard(worker({ state: 'downloading', download: d }), status());
    expect(card).toMatchObject({ kind: 'downloading', badge: '準備中' });
    expect(card.download).toEqual({
      percent: 43,
      size: '2.1 GB／4.8 GB',
      speed: '約2 MB/秒',
      eta: '残り約23分',
    });
    const unknown = deriveCard(
      worker({ state: 'downloading', download: { doneBytes: 5, totalBytes: 0, bytesPerSec: 0 } }),
      status(),
    );
    expect(unknown.download).toEqual({ percent: null, size: null, speed: null, eta: null });
    expect(deriveCard(worker({ state: 'downloading' }), status()).download).toBeNull();
  });

  it('取得に失敗：理由の文と、中断した進み', () => {
    const card = deriveCard(
      worker({
        state: 'error',
        error: 'network',
        download: { doneBytes: 1, totalBytes: 2, bytesPerSec: 0 },
      }),
      status(),
    );
    expect(card).toMatchObject({ kind: 'fetch-failed', tone: 'danger' });
    expect(card.fetchFailure).toContain('インターネットに接続できません。');
    expect(card.download?.percent).toBe(50);
  });

  it('オフ：理由を出さず、数も出さない（鍵のblockedがあっても）', () => {
    const card = deriveCard(
      worker({ blocked: 'viewing' }),
      status({ settings: { enabled: false, genres: [0] } }),
    );
    expect(card).toMatchObject({ kind: 'off', tiles: false, facts: true, blockedText: null });
  });

  it('止まっている：理由の文、途中の番組は一時停止', () => {
    const card = deriveCard(worker({ blocked: 'convert_waiting', current }), status());
    expect(card).toMatchObject({
      kind: 'waiting',
      badge: '待機中',
      current: 'paused',
      tiles: true,
    });
    expect(card.blockedText).toContain('変換待ちの番組があるため');
    expect(deriveCard(worker({ blocked: 'viewing' }), status()).current).toBeNull();
  });

  it('時間帯の外：マシンの時間帯を文に入れる', () => {
    const card = deriveCard(worker({ blocked: 'window', window: { start: 1, end: 7 } }), status());
    expect(card.blockedText).toContain('（1:00〜7:00）');
    expect(card.blockedText).toContain('次は1:00から');
  });

  it('動作中：今の番組があれば進みを出す', () => {
    expect(deriveCard(worker({ current }), status())).toMatchObject({
      kind: 'running',
      badge: '動作中',
      current: 'running',
      gpu: true,
      fallingBehind: false,
    });
  });

  it('待ちが0で、起こしているものもなければ完了', () => {
    expect(deriveCard(worker(), status({ backlog: 0 })).kind).toBe('idle');
    expect(deriveCard(worker({ current }), status({ backlog: 0 })).kind).toBe('running');
    // まだ数えていない（null）ときは、完了と言わない
    expect(deriveCard(worker(), status({ backlog: null })).kind).toBe('running');
  });

  it('GPUなしで、待ちが増えているときのみ「追いついていない」', () => {
    const cpu = worker({ device: 'cpu' });
    expect(
      deriveCard(cpu, status({ backlog: 1960, today: { count: 9, durationMs: 0 } })),
    ).toMatchObject({
      kind: 'running',
      fallingBehind: true,
      gpu: false,
    });
    // 待ちが少ない、または今日の完了が待ちより多いなら出さない
    expect(deriveCard(cpu, status({ backlog: 5 })).fallingBehind).toBe(false);
    expect(
      deriveCard(cpu, status({ backlog: 50, today: { count: 60, durationMs: 0 } })).fallingBehind,
    ).toBe(false);
    // GPUがあれば出さない
    expect(deriveCard(worker(), status({ backlog: 1960 })).fallingBehind).toBe(false);
  });

  it('最近の文字起こしのカード：使える状態なら出し、文字起こし中の区画も出す', () => {
    expect(recentCardSections([worker()], status())).toEqual({ show: true, live: true });
  });

  it('最近の文字起こしのカード：オフは完了した番組があるときのみ出し、文字起こし中の区画は出さない', () => {
    const off = status({ settings: { enabled: false, genres: [0] } });
    expect(recentCardSections([worker()], off)).toEqual({ show: false, live: false });
    const done = {
      ...off,
      recent: [{ recordingId: 1, lineCount: 3 }],
    } as unknown as TranscriptStatus;
    expect(recentCardSections([worker()], done)).toEqual({ show: true, live: false });
  });

  it('最近の文字起こしのカード：追加していない・取得中・取得に失敗は、完了した番組がなければ出さない', () => {
    for (const state of ['absent', 'downloading', 'error', 'unreachable'] as const) {
      expect(recentCardSections([worker({ state })], status())).toEqual({
        show: false,
        live: false,
      });
    }
  });
});
