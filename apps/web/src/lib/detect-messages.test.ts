import { describe, expect, it } from 'vitest';
import {
  type DetectResult,
  detectFacts,
  detectNotices,
  hasBlockingNotice,
} from './detect-messages';

const tuner = (index: number, name: string) => ({
  index,
  name,
  types: ['GR'],
  band: 'gr' as const,
});

const full: DetectResult = {
  kind: 'detect-tuners',
  tuners: [tuner(0, 'T0'), tuner(1, 'T1')],
  software: 'mirakurun',
  version: '4.3.0',
  decode: 'upstream',
  skipped: [
    { index: 2, name: 'T2', reason: 'disabled' },
    { index: 3, name: 'S3', reason: 'fault' },
    { index: 4, name: 'X4', reason: 'unsupported_types' },
  ],
  busy: [{ index: 1, name: 'T1', users: [{ id: 'epgstation', priority: 1 }] }],
};

describe('検出の結果の事実', () => {
  it('ソフトとバージョン、使える本数、除いたもの、使用中だったもの、復号の場所を並べる', () => {
    expect(detectFacts(full)).toEqual([
      { label: '接続先のソフト', value: 'Mirakurun 4.3.0' },
      { label: '使用できるチューナー', value: '2本' },
      { label: '除いたチューナー', value: 'T2（無効）、S3（故障）、X4（対応していない放送）' },
      { label: '検出時にほかのソフトが使用中', value: 'T1（利用者epgstation）' },
      { label: '復号', value: 'チューナーのあるマシンで復号できます' },
    ]);
  });

  it('mirakcは内部用語なので出さず、「Mirakurun互換のソフト」と呼ぶ', () => {
    const facts = detectFacts({ ...full, software: 'mirakc', version: '3.4.92' });
    expect(facts[0]?.value).toBe('Mirakurun互換のソフト（バージョン3.4.92）');
    expect(JSON.stringify(facts)).not.toMatch(/mirakc/i);
  });

  it('古い結果（ソフト・復号・除いたもの・使用中がない）は、ない項目を出さない', () => {
    const old: DetectResult = { kind: 'detect-tuners', tuners: [tuner(0, 'T0')] };
    expect(detectFacts(old)).toEqual([{ label: '使用できるチューナー', value: '1本' }]);
  });

  it('判定（放送を受信して確かめた結果）のない古い結果は、相手の設定から読んだ値で、しない・読めなかったを言い分ける', () => {
    const value = (decode: 'server' | 'unknown') =>
      detectFacts({ ...full, decode }).find((f) => f.label === '復号')?.value;
    expect(value('server')).toBe('チューナーのあるマシンでは復号しません');
    expect(value('unknown')).toBe(
      'チューナーのあるマシンの設定から、復号できるかを確認できませんでした',
    );
  });

  describe('放送を受信して確かめた判定', () => {
    const checkedAt = '2026-12-30T01:00:00.000Z';
    const value = (
      decode: 'upstream' | 'server' | 'unknown',
      probe: { result: 'upstream' | 'server' | 'unknown'; channel: string | null },
    ) =>
      detectFacts({ ...full, decode, decodeProbe: { ...probe, checkedAt } }).find(
        (f) => f.label === '復号',
      )?.value;

    it('相手のソフトが復号を知らせなくても（unknown）、判定の結果を出す', () => {
      expect(value('unknown', { result: 'upstream', channel: 'GR 27' })).toBe(
        'チューナーのあるマシンで復号できます',
      );
      expect(value('unknown', { result: 'server', channel: 'GR 27' })).toBe(
        'チューナーのあるマシンでは復号しません',
      );
    });

    it('相手の設定から読んだ値より、判定の結果を優先する', () => {
      expect(value('server', { result: 'upstream', channel: 'GR 27' })).toBe(
        'チューナーのあるマシンで復号できます',
      );
    });

    it('判定できなかったときは、受信できなかったのか、受信したが判断できなかったのかを言い分ける', () => {
      expect(value('upstream', { result: 'unknown', channel: null })).toBe(
        'チューナーのあるマシンで復号できるかを判定できませんでした（判定のための無料の放送を受信できませんでした）',
      );
      expect(value('upstream', { result: 'unknown', channel: 'GR 27' })).toBe(
        'チューナーのあるマシンで復号できるかを判定できませんでした（受信した放送から、復号されているかを判断できませんでした）',
      );
    });

    it('判定の行は「確認できませんでした」だけにしない（何を確かめられなかったかを出す）', () => {
      for (const probe of [
        { result: 'unknown' as const, channel: null },
        { result: 'unknown' as const, channel: 'GR 27' },
      ]) {
        expect(value('unknown', probe)).not.toBe('確認できませんでした');
        expect(value('unknown', probe)).toMatch(/復号/);
      }
    });
  });
});

describe('検出の結果への注意', () => {
  it('Miruneが使う本数が、使える本数より多いとerror（保存を止める）', () => {
    const notices = detectNotices(full, { forMirune: 3, pattern: 2 });
    expect(notices.map((n) => n.kind)).toContain('more_than_detected');
    expect(hasBlockingNotice(notices)).toBe(true);
  });

  it('すべて使うとwarning、ほかのソフトが使用中だったwarning、相手が復号しなければwarningを添える', () => {
    expect(detectNotices(full, { forMirune: 2, pattern: 2 }).map((n) => [n.kind, n.level])).toEqual(
      [
        ['all_tuners', 'warning'],
        ['others_using', 'warning'],
      ],
    );
    const notices = detectNotices({ ...full, decode: 'server' }, { forMirune: 2, pattern: 2 });
    expect(notices.map((n) => [n.kind, n.level])).toEqual([
      ['all_tuners', 'warning'],
      ['others_using', 'warning'],
      ['server_decode', 'warning'],
    ]);
    expect(hasBlockingNotice(notices)).toBe(false);
  });

  it('既存のMirakurunを共用する構成（パターン4）で相手に復号の設定がないとerror', () => {
    const notices = detectNotices(
      { ...full, decode: 'server', busy: [] },
      { forMirune: 1, pattern: 4 },
    );
    expect(notices.map((n) => n.kind)).toEqual(['pattern4_without_decoder']);
    expect(hasBlockingNotice(notices)).toBe(true);
  });

  it('用途を「使わない」にしていれば本数の注意は出ない', () => {
    const notices = detectNotices(
      { ...full, busy: [], decode: 'server' },
      { forMirune: 0, pattern: 2 },
    );
    expect(notices).toEqual([]);
  });

  it('古い結果（復号・使用中がない）でも組み立てられる', () => {
    const old: DetectResult = { kind: 'detect-tuners', tuners: [tuner(0, 'T0')] };
    expect(detectNotices(old, { forMirune: 1, pattern: 2 }).map((n) => n.kind)).toEqual([
      'all_tuners',
    ]);
  });
});
