import { describe, expect, it } from 'vitest';
import { hostLabel, normalizeDisplayName, workerLabel } from './host-label';

describe('マシンとワーカーの呼び方（内部の名前を出さない）', () => {
  it('チューナーのあるマシン：付けた名前 → このマシン → 接続先のホスト名', () => {
    expect(hostLabel({ displayName: '書斎のPC', kind: 'local', baseUrl: null })).toBe('書斎のPC');
    expect(hostLabel({ displayName: null, kind: 'local', baseUrl: null })).toBe(
      'このマシン（録画サーバー）',
    );
    expect(
      hostLabel({ displayName: '  ', kind: 'mirakurun', baseUrl: 'http://tuner-pc:40772' }),
    ).toBe('tuner-pc');
    expect(hostLabel({ displayName: null, kind: 'mirakc', baseUrl: 'not a url' })).toBe(
      'ネットワーク越しのマシン',
    );
  });

  it('変換ワーカー：付けた名前 → 録画サーバー（coordinatorを持つ） → 変換マシンN', () => {
    expect(workerLabel({ displayName: 'GPU機', roles: ['encoder'] })).toBe('GPU機');
    expect(workerLabel({ displayName: null, roles: ['coordinator', 'encoder', 'streamer'] })).toBe(
      'このマシン（録画サーバー）',
    );
    expect(workerLabel({ displayName: null, roles: ['encoder'] }, 0)).toBe('変換マシン1');
    expect(workerLabel({ displayName: null, roles: ['encoder'] }, 2)).toBe('変換マシン3');
  });

  it('コンテナIDのような内部の名前は、呼び方に使わない', () => {
    // 名前（name）は受け取らない作りなので、画面には出ようがない
    expect(workerLabel({ displayName: null, roles: ['coordinator'] })).not.toMatch(
      /^[0-9a-f]{12}$/,
    );
  });

  it('付ける名前の整形：空は解除、40文字まで', () => {
    expect(normalizeDisplayName('  ')).toBeNull();
    expect(normalizeDisplayName(undefined)).toBeNull();
    expect(normalizeDisplayName(' 居間 ')).toBe('居間');
    expect(normalizeDisplayName('あ'.repeat(50))).toHaveLength(40);
  });
});
