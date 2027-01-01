import { describe, expect, it } from 'vitest';
import { type ActiveCmJob, cmActiveLine, cmDetectEtaSec } from './convert-commands';

/* CMの解析の表示（convert status、convert drain --wait。drainはCMの解析を待たず、表示のみ） */

const base: ActiveCmJob = {
  kind: 'cm-detect',
  channelId: 1,
  programId: 10,
  logoId: 3,
  stage: null,
  percent: null,
  etaSec: null,
  etaEstimated: true,
  recording: null,
  recordings: null,
  worker: null,
};

describe('cmDetectEtaSec', () => {
  it('番組の長さの2割を見込みとし、経過を引いた残り（秒）', () => {
    expect(cmDetectEtaSec(30 * 60_000, 1_000, 1_000)).toBe(360);
    expect(cmDetectEtaSec(30 * 60_000, 1_000, 61_000)).toBe(300);
  });

  it('見込みを過ぎた・始めた時刻や長さが分からないときはnull', () => {
    expect(cmDetectEtaSec(30 * 60_000, 0, 400_000)).toBeNull();
    expect(cmDetectEtaSec(30 * 60_000, undefined, 0)).toBeNull();
    expect(cmDetectEtaSec(0, 0, 0)).toBeNull();
  });
});

describe('cmActiveLine', () => {
  it('番組ごとの検出：番組名と局、段階、残りの目安（見込みと添える）、マシン', () => {
    expect(
      cmActiveLine(
        { ...base, stage: 'logo', etaSec: 300, worker: 'recording-server' },
        { program: 'アニメ', channel: '日テレ１' },
      ),
    ).toBe('CMの位置  アニメ（日テレ１）  ロゴの検出  残り約5分（目安）  マシンrecording-server');
  });

  it('ロゴの解析・確かめ：ロゴの番号と局、録画の何本目か、割合と残り', () => {
    expect(
      cmActiveLine(
        {
          ...base,
          kind: 'logo-scan',
          programId: null,
          percent: 42.5,
          etaSec: 30,
          etaEstimated: false,
        },
        { channel: '日テレ１' },
      ),
    ).toBe('ロゴの解析  ロゴ#3（日テレ１）  42%  残りまもなく');
    expect(
      cmActiveLine(
        {
          ...base,
          kind: 'logo-check',
          programId: null,
          recording: 2,
          recordings: 3,
          stage: 'extract',
        },
        {},
      ),
    ).toBe('ロゴの確かめ  ロゴ#3（局1）  録画2/3  録画データの取り出し');
  });

  it('進み具合がまだなければ「始めたところ」', () => {
    expect(cmActiveLine(base, {})).toBe('CMの位置  番組10（局1）  始めたところ');
  });
});
