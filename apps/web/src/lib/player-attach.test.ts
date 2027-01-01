import { describe, expect, it } from 'vitest';
import { type NativeVideo, attachNative, hlsConfig, reloadNative } from './player-attach';

/** `src`と`currentTime`の入れる順を記録する映像の偽物。`loadedmetadata`は呼び出し側が発火する */
function fakeVideo() {
  const log: string[] = [];
  const listeners: (() => void)[] = [];
  let src = '';
  let currentTime = 0;
  const video: NativeVideo = {
    get src() {
      return src;
    },
    set src(value: string) {
      log.push(`src=${value}`);
      src = value;
    },
    get currentTime() {
      return currentTime;
    },
    set currentTime(value: number) {
      log.push(`currentTime=${value}`);
      currentTime = value;
    },
    addEventListener: (_type, listener) => {
      log.push('listen:loadedmetadata');
      listeners.push(listener);
    },
    play: () => {
      log.push('play');
      return Promise.resolve();
    },
  };
  return {
    video,
    log,
    fireMetadata: () => {
      for (const listener of listeners.splice(0)) listener();
    },
  };
}

describe('attachNative：Safariのそのままの再生の始まり', () => {
  it('srcにはマスターのプレイリストを入れる', () => {
    const { video, log } = fakeVideo();
    attachNative(video, '/api/playback/sessions/s1/master.m3u8', 0);
    expect(video.src).toBe('/api/playback/sessions/s1/master.m3u8');
    expect(log).toEqual(['src=/api/playback/sessions/s1/master.m3u8']);
  });

  it('始めからなら、位置合わせは登録しない', () => {
    const { video, log } = fakeVideo();
    attachNative(video, 'm.m3u8', 0);
    expect(log).not.toContain('listen:loadedmetadata');
  });

  it('続きからなら、メタデータが読めたあとで位置を合わせる（srcの前には入れない）', () => {
    const { video, log, fireMetadata } = fakeVideo();
    attachNative(video, 'm.m3u8', 12.5);
    expect(log).toEqual(['src=m.m3u8', 'listen:loadedmetadata']);
    expect(video.currentTime).toBe(0);
    fireMetadata();
    expect(video.currentTime).toBe(12.5);
  });

  it('位置合わせは1度だけ（メタデータが何度来ても、再び動かさない）', () => {
    const { video, fireMetadata } = fakeVideo();
    attachNative(video, 'm.m3u8', 3);
    fireMetadata();
    video.currentTime = 40;
    fireMetadata();
    expect(video.currentTime).toBe(40);
  });

  it('playは呼ばない（再生を始めるかは呼び出し側が決める）', () => {
    const { video, log } = fakeVideo();
    attachNative(video, 'm.m3u8', 5);
    expect(log).not.toContain('play');
  });
});

describe('reloadNative：端で`ended`のあとの読み直し', () => {
  it('位置合わせを登録してからsrcを入れ直し、続けるならplayする', () => {
    const { video, log, fireMetadata } = fakeVideo();
    reloadNative(video, 'm.m3u8', 26.3, true);
    expect(log).toEqual(['listen:loadedmetadata', 'src=m.m3u8', 'play']);
    fireMetadata();
    expect(video.currentTime).toBe(26.3);
  });

  it('止めたまま読み直すなら、playしない', () => {
    const { video, log } = fakeVideo();
    reloadNative(video, 'm.m3u8', 10, false);
    expect(log).toEqual(['listen:loadedmetadata', 'src=m.m3u8']);
  });

  it('playが拒まれても例外にしない', async () => {
    const { video } = fakeVideo();
    video.play = () => Promise.reject(new Error('NotAllowedError'));
    expect(() => {
      reloadNative(video, 'm.m3u8', 1, true);
    }).not.toThrow();
    await Promise.resolve();
  });
});

describe('hlsConfig', () => {
  it('始める位置と先読みの上限（12秒）を入れ、プレイリストが読めたらすぐ断片を読み始める', () => {
    expect(hlsConfig(8, false)).toEqual({
      startPosition: 8,
      startFragPrefetch: true,
      maxBufferLength: 12,
      maxMaxBufferLength: 20,
      backBufferLength: 60,
      debug: false,
    });
  });

  it('確かめ用のログの指定を渡す', () => {
    expect(hlsConfig(0, true).debug).toBe(true);
  });
});
