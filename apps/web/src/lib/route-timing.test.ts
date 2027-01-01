import { describe, expect, it } from 'vitest';
import { countBody, startTimer, userAgentTag } from './route-timing';

describe('userAgentTag', () => {
  it.each([
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7 Mobile/15E148 Safari/604.1',
      'iPhone OS 18_7 Safari/18.7',
    ],
    [
      'AppleCoreMedia/1.0.0.22G86 (iPhone; U; CPU OS 18_6 like Mac OS X; ja_jp)',
      'CPU OS 18_6 AppleCoreMedia/1.0.0.22',
    ],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
      'Windows NT 10.0 Chrome/142.0.0.0',
    ],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15',
      'Mac OS X 10_15_7 Safari/26.1',
    ],
    ['curl/8.7.1', 'other other'],
    [null, 'unknown'],
    ['', 'unknown'],
  ])('%s → %s', (userAgent, expected) => {
    expect(userAgentTag(userAgent)).toBe(expected);
  });

  it('個人を特定する値（住所やパス）を含めない：拾うのはOSとブラウザの名前とバージョンだけ', () => {
    expect(userAgentTag('Mozilla/5.0 (X11; Linux x86_64) secret-token-abc Firefox/145.0')).toBe(
      'Linux Firefox/145.0',
    );
  });
});

describe('startTimer', () => {
  it('段階ごとの時間と合計を、Server-Timingとログに出す', () => {
    let t = 100;
    const lines: string[] = [];
    const timer = startTimer(
      'sessions',
      () => t,
      (line) => lines.push(line),
    );
    t = 103;
    timer.lap('auth');
    t = 130;
    timer.lap('streamer');
    expect(timer.serverTiming()).toBe('auth;dur=3, streamer;dur=27, total;dur=30');
    t = 140;
    timer.done({ replace: true });
    expect(JSON.parse(lines[0] ?? '{}')).toEqual({
      msg: 'webの経路の時間',
      route: 'sessions',
      totalMs: 40,
      laps: { auth: 3, streamer: 27 },
      replace: true,
    });
  });
});

describe('countBody', () => {
  const streamOf = (chunks: Uint8Array[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });

  it('流し終えたときに、バイト数を1度だけ知らせる', async () => {
    const results: { bytes: number; completed: boolean }[] = [];
    const counted = countBody(streamOf([new Uint8Array(10), new Uint8Array(5)]), (r) =>
      results.push(r),
    );
    const read = await new Response(counted).arrayBuffer();
    expect(read.byteLength).toBe(15);
    expect(results).toEqual([{ bytes: 15, completed: true }]);
  });

  it('読み手が途中で止めたら、そこまでのバイト数とcompleted: false', async () => {
    const results: { bytes: number; completed: boolean }[] = [];
    const counted = countBody(streamOf([new Uint8Array(10), new Uint8Array(5)]), (r) =>
      results.push(r),
    );
    const reader = counted.getReader();
    await reader.read();
    await reader.cancel();
    expect(results).toEqual([{ bytes: 10, completed: false }]);
  });
});
