import { describe, expect, it } from 'vitest';
import {
  describeDuration,
  downMessage,
  parseRepairResult,
  recoveredMessage,
  repairedMessage,
} from './health';

const MIN = 60_000;

describe('describeDuration', () => {
  it('分と時間で読みやすくする。1分未満は1分と数える', () => {
    expect(describeDuration(0)).toBe('約1分');
    expect(describeDuration(3 * MIN)).toBe('約3分');
    expect(describeDuration(59 * MIN + 59_000)).toBe('約59分');
    expect(describeDuration(60 * MIN)).toBe('約1時間');
    expect(describeDuration(125 * MIN)).toBe('約2時間5分');
    expect(describeDuration(30 * 60 * MIN)).toBe('約30時間');
  });
});

describe('通知の本文（ですます調、「。」で終わる、内部用語を出さない）', () => {
  const messages = [
    downMessage({ reason: 'unreadable', names: [] }, 3 * MIN),
    downMessage({ reason: 'not_recording', names: ['日テレ１', 'NHK総合１'] }, 65 * MIN),
    recoveredMessage(12 * MIN),
    repairedMessage([{ name: '日テレ１', method: 'restored' }]),
    repairedMessage([
      { name: '日テレ１', method: 'reset' },
      { name: 'NHK総合１', method: 'restored' },
    ]),
  ];

  it.each(messages.map((message) => [message]))('%s', (message) => {
    expect(message.endsWith('。')).toBe(true);
    expect(message).not.toMatch(/ring|mirakc|json|data-file|recorder|HEVC|\bTS\b/i);
    expect(message).not.toMatch(/である。|だ。/);
  });

  it('止まっていた長さと局の名前が入る', () => {
    expect(
      downMessage({ reason: 'not_recording', names: ['日テレ１', 'NHK総合１'] }, 65 * MIN),
    ).toBe('日テレ１、NHK総合１の録画が止まっています。停止してから約1時間5分が経過しました。');
    expect(recoveredMessage(12 * MIN)).toBe(
      '全録の録画が再開しました。停止していた時間は約12分です。',
    );
  });
});

describe('parseRepairResult', () => {
  const text = (extra = '') =>
    `station=3273801040\nmethod=restored\nsource=1\nat=1794038101\nbroken=/x/a.json.broken-1\n${extra}`;

  it('entrypointが書く形を読む', () => {
    expect(parseRepairResult('repair-1-a.result', text())).toEqual({
      file: 'repair-1-a.result',
      station: '3273801040',
      method: 'restored',
      at: 1794038101,
    });
    expect(parseRepairResult('f', text().replace('restored', 'reset'))?.method).toBe('reset');
  });

  it.each([
    ['空', ''],
    ['局がない', 'method=reset\nat=1\n'],
    ['方法が違う', 'station=1\nmethod=other\nat=1\n'],
    ['時刻が数でない', 'station=1\nmethod=reset\nat=x\n'],
  ])('形が違えば読まない：%s', (_name, body) => {
    expect(parseRepairResult('f', body)).toBeNull();
  });
});
