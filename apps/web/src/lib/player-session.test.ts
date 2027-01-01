import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUDIO } from '@mirune/shared/playback';
import {
  type SessionResponseBody,
  buildSessionRequest,
  interpretSessionResponse,
  requestSession,
} from './player-session';

const baseInput = {
  mediaId: 7,
  resolution: null,
  startSec: 12.5,
  codecs: { hevc: true },
  replaceId: null,
  audio: DEFAULT_AUDIO,
};

describe('buildSessionRequest', () => {
  it('必須の項目だけを載せる（既定の解像度・主音声・始め直しでないもの）', () => {
    expect(buildSessionRequest(baseInput)).toEqual({
      mediaId: 7,
      startSec: 12.5,
      codecs: { hevc: true },
    });
  });

  it('解像度・始め直し・副音声を選んだときは載せる', () => {
    expect(
      buildSessionRequest({
        ...baseInput,
        resolution: '720p',
        replaceId: 'old',
        audio: { index: 1 },
      }),
    ).toEqual({
      mediaId: 7,
      resolution: '720p',
      startSec: 12.5,
      codecs: { hevc: true },
      replaceSessionId: 'old',
      audio: { index: 1 },
    });
  });
});

const okBody: SessionResponseBody = {
  sessionId: 's1',
  playlistUrl: '/p/media.m3u8',
  masterPlaylistUrl: '/p/master.m3u8',
  originSec: 30,
  resolution: '1080p',
  recording: true,
  readableSec: 100,
  delaySec: 4,
  captions: true,
  dataBroadcast: false,
  audioCount: 2,
  audioFallback: true,
  videoLeadSec: 0.81,
};
const context = { targetVariant: 'converted', hasConverted: true } as const;

describe('interpretSessionResponse', () => {
  it('成功：メディアとマスターのプレイリスト・始まりの位置・セッションの状態を取り出す', () => {
    expect(interpretSessionResponse(true, okBody, context)).toEqual({
      kind: 'ok',
      sessionId: 's1',
      playlistUrl: '/p/media.m3u8',
      masterUrl: '/p/master.m3u8',
      originSec: 30,
      videoLeadSec: 0.81,
      resolution: '1080p',
      live: {
        sessionId: 's1',
        recording: true,
        readableSec: 100,
        delaySec: 4,
        captions: true,
        dataBroadcast: false,
        audioCount: 2,
      },
      audioFallback: true,
    });
  });

  it('マスターがなければメディアのプレイリストで代える。足りない項目は既定値', () => {
    const result = interpretSessionResponse(
      true,
      { sessionId: 's2', playlistUrl: '/p/media.m3u8' },
      context,
    );
    expect(result).toMatchObject({
      kind: 'ok',
      masterUrl: '/p/media.m3u8',
      originSec: 0,
      videoLeadSec: 0,
      resolution: null,
      audioFallback: false,
      live: { recording: false, readableSec: null, delaySec: null, audioCount: 0 },
    });
  });

  it('放送画質が読めず、変換済みがあれば、変換済みで続ける', () => {
    for (const error of ['source_unavailable', 'ring_unreadable']) {
      expect(
        interpretSessionResponse(
          false,
          { error },
          { targetVariant: 'broadcast', hasConverted: true },
        ),
      ).toEqual({ kind: 'use-converted' });
    }
  });

  it('変換済みがない・もともと変換済みを頼んでいたなら、エラーのまま', () => {
    expect(
      interpretSessionResponse(
        false,
        { error: 'source_unavailable' },
        { targetVariant: 'broadcast', hasConverted: false },
      ),
    ).toEqual({ kind: 'error', code: 'source_unavailable' });
    expect(interpretSessionResponse(false, { error: 'source_unavailable' }, context)).toEqual({
      kind: 'error',
      code: 'source_unavailable',
    });
  });

  it('本文がない・IDが足りない応答はエラー', () => {
    expect(interpretSessionResponse(false, null, context)).toEqual({
      kind: 'error',
      code: undefined,
    });
    expect(interpretSessionResponse(true, { sessionId: 's' }, context)).toMatchObject({
      kind: 'error',
    });
  });
});

describe('requestSession', () => {
  it('POSTして、応答を読み取る', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(Response.json(okBody)));
    const outcome = await requestSession(baseInput, context, fetchMock);
    expect(outcome.kind).toBe('ok');
    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(call[0]).toBe('/api/playback/sessions');
    expect(call[1].method).toBe('POST');
    expect(JSON.parse(call[1].body as string)).toEqual(buildSessionRequest(baseInput));
  });

  it('本文が読めない応答はエラーとして返す', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('oops', { status: 502 })));
    expect(await requestSession(baseInput, context, fetchMock as unknown as typeof fetch)).toEqual({
      kind: 'error',
      code: undefined,
    });
  });

  it('通信の失敗は例外のまま（呼び出し側が扱う）', async () => {
    const fetchMock = vi.fn(() => Promise.reject(new Error('offline')));
    await expect(
      requestSession(baseInput, context, fetchMock as unknown as typeof fetch),
    ).rejects.toThrow('offline');
  });
});
