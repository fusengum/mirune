import { describe, expect, it } from 'vitest';
import { thumbMarkLegend, thumbMarkLegendFor, thumbMarks } from './thumb-marks';

const item = {
  broadcast: [] as never[],
  broadcastCopy: null,
  reserved: false,
  watch: null,
};
const summary = { drOnly: false, recording: false, quality: null, cmSkip: false };
const kinds = (r: ReturnType<typeof thumbMarks>) => ({
  state: r.state.map((m) => m.text ?? m.kind),
  media: r.media.map((m) => m.text ?? m.kind),
});

describe('サムネイルの印', () => {
  it('状態はアイコン、映像の種類は短い文字（DR・高標長・CM）', () => {
    const r = thumbMarks(
      { ...item, broadcast: [{}] as never[], reserved: true, watch: { finished: true } as never },
      { ...summary, quality: 'standard', cmSkip: true },
    );
    expect(kinds(r)).toEqual({ state: ['reserved', 'finished'], media: ['DR', '標', 'CM'] });
    expect(r.media.map((m) => m.label)).toEqual([
      'DR（放送画質）',
      '変換済み（標準）',
      'CM解析済み',
    ]);
  });

  it('番組の頭が欠けている録画には「欠」の印を添える', () => {
    const r = thumbMarks(
      { ...item, broadcast: [{}] as never[] },
      { ...summary, headMissing: true },
    );
    expect(kinds(r).media).toEqual(['DR', '欠']);
    expect(r.media.at(-1)?.label).toBe('番組の頭が欠けています');
  });

  it('「DRのみ」は「DR」の印にまとめ、説明の文で分ける', () => {
    const r = thumbMarks(item, { ...summary, drOnly: true });
    expect(r.media).toEqual([{ kind: 'dr', text: 'DR', label: 'DR（放送画質）のみ' }]);
  });

  it('DRを残し終えた番組は、DRの印の説明が「も残しています」', () => {
    const r = thumbMarks({ ...item, broadcastCopy: 'copied' }, { ...summary, quality: 'high' });
    expect(r.media.map((m) => [m.text, m.label])).toEqual([
      ['DR', 'DR（放送画質）も残しています'],
      ['高', '変換済み（高画質）'],
    ]);
  });

  it('録画中は赤の丸のみで、DRの印は出さない', () => {
    const r = thumbMarks({ ...item, broadcast: [{}] as never[] }, { ...summary, recording: true });
    expect(kinds(r)).toEqual({ state: ['recording'], media: [] });
    expect(r.state[0]?.label).toBe('録画中');
  });

  it('DR（放送画質）のまま残す間は、DRの印を出さない（切り替えの前の変換済みの画質の印は出す）', () => {
    const drStore = { drStore: true };
    expect(thumbMarks(item, { ...summary, drOnly: true }, drStore).media).toEqual([]);
    expect(
      kinds(
        thumbMarks(
          { ...item, broadcast: [{}] as never[], broadcastCopy: 'copied' },
          { ...summary, quality: 'high', cmSkip: true },
          drStore,
        ),
      ).media,
    ).toEqual(['高', 'CM']);
    // 「印の見方」もDRの行を出さない
    const legend = thumbMarkLegendFor(true);
    expect(legend.some((e) => e.marks.some((m) => m.kind === 'dr'))).toBe(false);
    expect(legend).toHaveLength(thumbMarkLegend.length - 1);
    expect(thumbMarkLegendFor(false)).toBe(thumbMarkLegend);
  });

  it('知らない画質は印を出さない', () => {
    expect(thumbMarks(item, { ...summary, quality: '1080p' }).media).toEqual([]);
  });
});
