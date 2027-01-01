import { describe, expect, it } from 'vitest';
import type { AudioLabel } from '@mirune/shared/domain';
import { audioOptions, selectedAudioOption } from './player-audio';

const audio = (over: Partial<AudioLabel>): AudioLabel => ({
  kind: 'stereo',
  mode: 'ステレオ',
  main: true,
  languages: ['日本語'],
  samplingRate: '48 kHz',
  text: 'ステレオ（日本語）',
  ...over,
});

describe('audioOptions', () => {
  it('音声が1本だけなら選択肢を出さない', () => {
    expect(audioOptions([audio({})], 1)).toEqual([]);
    expect(audioOptions([], 1)).toEqual([]);
    expect(audioOptions([], 0)).toEqual([]);
  });

  it('解説放送（別のES）：主音声と副音声。番組情報の順が逆（副が先）でも、PMTの順（主が先頭）で並ぶ', () => {
    const options = audioOptions(
      [
        audio({ main: false, kind: 'visual_commentary', mode: '解説放送（視覚障害者向け）' }),
        audio({ main: true }),
      ],
      2,
    );
    expect(options.map((o) => [o.value, o.label])).toEqual([
      ['es0', '主音声（日本語）'],
      ['es1', '副音声（解説放送（視覚障害者向け））'],
    ]);
    expect(options.map((o) => o.selection)).toEqual([{ index: 0 }, { index: 1 }]);
  });

  it('二か国語（1本のESの左右）：主／副をdualMonoで選ぶ。言語を添える', () => {
    const options = audioOptions(
      [audio({ kind: 'dual_mono', mode: '二か国語', languages: ['日本語', '英語'] })],
      1,
    );
    expect(options.map((o) => [o.value, o.label])).toEqual([
      ['dual-main', '主音声（日本語）'],
      ['dual-sub', '副音声（英語）'],
    ]);
    expect(options[1]!.selection).toEqual({ index: 0, dualMono: 'sub' });
  });

  it('番組情報がなくても、ESが2本あれば主音声・副音声を出す', () => {
    expect(audioOptions([], 2).map((o) => o.label)).toEqual(['主音声', '副音声']);
    expect(audioOptions([], 3).map((o) => o.label)).toEqual(['主音声', '副音声1', '副音声2']);
  });

  it('いま選んでいる音声の選択肢。なければ主音声', () => {
    const options = audioOptions([], 2);
    expect(selectedAudioOption(options, { index: 1 })?.value).toBe('es1');
    expect(selectedAudioOption(options, { index: 5 })?.value).toBe('es0');
  });

  it('画面の言葉：内部用語を出さない', () => {
    const labels = audioOptions(
      [audio({ kind: 'dual_mono', mode: '二か国語', languages: ['日本語', '英語'] })],
      2,
    ).map((o) => o.label);
    for (const label of labels) expect(label).not.toMatch(/ES|PID|TS|dual|mono|PMT/i);
  });
});
