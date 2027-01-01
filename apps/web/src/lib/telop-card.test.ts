import { describe, expect, it } from 'vitest';
import { deriveTelopCard, telopRecentSections } from './telop-card';
import type { TelopStatus, TelopWorker } from './telop-status-wire';

const worker = (over: Partial<TelopWorker> = {}): TelopWorker => ({
  label: 'このマシン（録画サーバー）',
  state: 'ready',
  provider: 'cuda',
  error: null,
  blocked: null,
  window: null,
  current: null,
  ...over,
});

const status = (over: Partial<TelopStatus> = {}): TelopStatus => ({
  readable: true,
  settings: { enabled: true, genres: [2, 5, 8] },
  workers: [],
  backlog: 14,
  doneTotal: 412,
  today: { count: 9, durationMs: 11 * 3_600_000 },
  failedCount: 0,
  failures: [],
  waiting: [],
  waitingMore: 0,
  recent: [],
  recentMore: false,
  generatedAt: '2026-12-01T03:00:00.000Z',
  ...over,
});

const current = {
  recordingId: 1,
  playMediaId: 10,
  programName: '昼どき情報ワイド',
  channelName: 'テレ東',
  startAt: '2026-11-30T02:55:00.000Z',
  programDurationMs: 105 * 60_000,
  doneMs: 63 * 60_000,
  totalMs: 105 * 60_000,
};

describe('状態のカードの組み立て', () => {
  it('追加していない（absent）：設定を操作できない形', () => {
    expect(deriveTelopCard(worker({ state: 'absent', provider: null }), status())).toMatchObject({
      kind: 'absent',
      badge: '追加していません',
      absent: true,
    });
  });

  it('応えない・取得中は「準備中」、取得の失敗は理由つき（進みの棒は持たない）', () => {
    expect(deriveTelopCard(worker({ state: 'unreachable' }), status())).toMatchObject({
      kind: 'preparing',
      badge: '準備中',
    });
    expect(deriveTelopCard(worker({ state: 'downloading' }), status())).toMatchObject({
      kind: 'downloading',
      badge: '準備中',
    });
    const failed = deriveTelopCard(worker({ state: 'error', error: 'network' }), status());
    expect(failed).toMatchObject({ kind: 'fetch-failed', badge: '取得に失敗', tone: 'danger' });
    expect(failed.fetchFailure).toContain('インターネットに接続できません');
  });

  it('オフ：待ちがあっても理由は出さない', () => {
    const card = deriveTelopCard(
      worker({ blocked: 'transcribing' }),
      status({ settings: { enabled: false, genres: [2] } }),
    );
    expect(card).toMatchObject({ kind: 'off', badge: 'オフ', blockedText: null, tiles: false });
  });

  it('止まっている：文字起こしを先にしているときのみリンクを添える。途中の番組は一時停止', () => {
    const transcribing = deriveTelopCard(worker({ blocked: 'transcribing', current }), status());
    expect(transcribing).toMatchObject({
      kind: 'waiting',
      badge: '待機中',
      transcriptLink: true,
      current: 'paused',
    });
    expect(transcribing.blockedText).toContain('音声の文字起こしを先に行っている');
    expect(deriveTelopCard(worker({ blocked: 'converting' }), status()).transcriptLink).toBe(false);
  });

  it('待ちがなく読んでもいない：完了。動いている：動作中', () => {
    expect(deriveTelopCard(worker(), status({ backlog: 0 }))).toMatchObject({
      kind: 'idle',
      badge: '完了',
    });
    expect(deriveTelopCard(worker({ current }), status())).toMatchObject({
      kind: 'running',
      badge: '動作中',
      current: 'running',
      gpu: true,
    });
  });

  it('GPUなしで待ちが増え続けているときのみ、追いついていない注意', () => {
    const cpu = worker({ provider: 'cpu' });
    expect(deriveTelopCard(cpu, status({ backlog: 386 })).fallingBehind).toBe(true);
    expect(deriveTelopCard(cpu, status({ backlog: 10 })).fallingBehind).toBe(false);
    expect(deriveTelopCard(worker(), status({ backlog: 386 })).fallingBehind).toBe(false);
  });
});

describe('最近の読み取りのカードに出すもの', () => {
  const done = { recordingId: 2, lineCount: 3 } as TelopStatus['recent'][number];

  it('使える状態なら出し、読み取り中の区画も出す', () => {
    expect(telopRecentSections([worker()], status())).toEqual({ show: true, live: true });
  });

  it('取得中・追加していないは、完了した番組がなければカードごと出さない。あれば出す（読み取り中の区画はなし）', () => {
    const preparing = worker({ state: 'downloading' });
    expect(telopRecentSections([preparing], status())).toEqual({ show: false, live: false });
    expect(telopRecentSections([preparing], status({ recent: [done] }))).toEqual({
      show: true,
      live: false,
    });
  });

  it('オフでも、完了した番組があれば出す', () => {
    const off = status({ settings: { enabled: false, genres: [2] }, recent: [done] });
    expect(telopRecentSections([worker()], off)).toEqual({ show: true, live: false });
  });
});
