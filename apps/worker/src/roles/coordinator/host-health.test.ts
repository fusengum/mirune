import { describe, expect, it } from 'vitest';
import { hostDownMessage, hostRecoveredMessage, remoteTunersStuck } from './host-health';

/** 通知の本文の決まり：ですます調で「。」で終わり、内部用語を出さない（docs/design/ui-wording.md） */
function expectPlain(message: string) {
  expect(message.endsWith('。')).toBe(true);
  expect(message).not.toMatch(/ring|mirakc|mirakurun|json|recorder|HEVC|TS\b/i);
  expect(message).not.toMatch(/だけ|全部|ので/);
}

describe('チューナーのあるマシンの停止の通知の本文', () => {
  it('全録の局があるときは、その局の名前と、割り当てを変える案内を添える', () => {
    const message = hostDownMessage({
      label: 'チューナーPC',
      channelNames: ['日テレ１', 'NHK総合１'],
      reserve: false,
      reserveOnly: false,
      elapsedMs: 5 * 60_000,
    });
    expect(message).toContain('「チューナーPC」が応答しなくなってから、約5分が経過しました。');
    expect(message).toContain('日テレ１、NHK総合１の全録が止まっているおそれがあります。');
    expect(message).toContain('「全録の設定」');
    expect(message).not.toContain('予約録画');
    expectPlain(message);
  });

  it('予約・視聴用のチューナーも使っているなら、予約録画とライブ視聴への影響も伝える', () => {
    const message = hostDownMessage({
      label: 'チューナーPC',
      channelNames: ['日テレ１'],
      reserve: true,
      reserveOnly: false,
      elapsedMs: 90 * 60_000,
    });
    expect(message).toContain('約1時間30分');
    expect(message).toContain('予約録画とライブ視聴もできないおそれがあります。');
    expectPlain(message);
  });

  it('予約・視聴側のみが応答しないときは、全録の局を挙げない', () => {
    const message = hostDownMessage({
      label: 'このマシン（録画サーバー）',
      channelNames: ['日テレ１'],
      reserve: true,
      reserveOnly: true,
      elapsedMs: 5 * 60_000,
    });
    expect(message).toContain('予約・視聴用のチューナーが応答しなくなってから');
    expect(message).not.toContain('日テレ１');
    expect(message).not.toContain('全録が止まっている');
    expectPlain(message);
  });

  it('戻ったときは、停止していた時間と、全録の状態の画面で確認できることを伝える', () => {
    const message = hostRecoveredMessage('チューナーPC', 13 * 60_000);
    expect(message).toContain('「チューナーPC」が応答するようになりました。');
    expect(message).toContain('約13分');
    expect(message).toContain('全録の状態の画面');
    expectPlain(message);
  });

  it('チューナーが使えないときは、そう書き、再起動を案内する', () => {
    const message = hostDownMessage({
      label: 'MLT',
      channelNames: [],
      reserve: true,
      reserveOnly: false,
      tunersStuck: true,
      elapsedMs: 5 * 60_000,
    });
    expect(message).toContain(
      '「MLT」のチューナーが使用できない状態になってから、約5分が経過しました。',
    );
    expect(message).toContain('再起動');
    expectPlain(message);
    expectPlain(hostRecoveredMessage('MLT', 60 * 60_000, true));
  });
});

describe('チューナーが使用できない状態の判定', () => {
  const tunersFetch =
    (body: unknown, status = 200): typeof fetch =>
    () =>
      Promise.resolve(new Response(JSON.stringify(body), { status }));
  const url = 'http://192.0.2.1:40772';

  it('使っているチューナーがすべて使えない（isAvailableがfalse、またはisFault）ときのみ真', async () => {
    const stuck = [
      { index: 0, name: 'a', types: ['BS'], isAvailable: false },
      { index: 1, name: 'b', types: ['BS'], isFault: true },
      { index: 2, name: 'c', types: ['GR'], isAvailable: true },
    ];
    expect(await remoteTunersStuck(url, [0, 1], tunersFetch(stuck))).toBe(true);
    expect(await remoteTunersStuck(url, [0, 2], tunersFetch(stuck))).toBe(false);
  });

  it('読めない、形が違う、該当のチューナーがないときは偽（誤報を出さない）', async () => {
    const one = [{ index: 0, name: 'a', types: ['BS'], isAvailable: false }];
    expect(await remoteTunersStuck(url, [], tunersFetch(one))).toBe(false);
    expect(await remoteTunersStuck(url, [5], tunersFetch(one))).toBe(false);
    expect(await remoteTunersStuck(url, [0], tunersFetch(one, 500))).toBe(false);
    expect(await remoteTunersStuck(url, [0], tunersFetch({ no: 1 }))).toBe(false);
    expect(await remoteTunersStuck(url, [0], () => Promise.reject(new Error('x')))).toBe(false);
  });
});
