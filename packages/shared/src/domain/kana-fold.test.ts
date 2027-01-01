import { describe, expect, it } from 'vitest';
import { KANA_FOLD_FROM, KANA_FOLD_TO, foldKana, needsKanaFold } from './kana-fold';

describe('foldKana', () => {
  it('対応表は同じ長さで、小さいかなだけを大きいかなにする', () => {
    expect(Array.from(KANA_FOLD_FROM)).toHaveLength(Array.from(KANA_FOLD_TO).length);
    expect(foldKana('グッズ')).toBe('グツズ');
    expect(foldKana('いっぱい')).toBe('いつぱい');
    expect(foldKana('ちゃんぽん キャベツ ヶ所 ゎ')).toBe('ちやんぽん キヤベツ ケ所 わ');
  });

  it('大きいかなと、かな以外は変えない（濁点つきも）', () => {
    expect(foldKana('かつて ヨット abc 野球 ガ')).toBe('かつて ヨツト abc 野球 ガ');
  });

  it('NFKCのあとなら、半角のｯも対象になる', () => {
    expect(foldKana('ｸﾞｯｽﾞ'.normalize('NFKC'))).toBe('グツズ');
  });

  it('そろえる対象のかなを含まない語は、そろえなくても同じ行に当たる', () => {
    expect(needsKanaFold('野球')).toBe(false);
    expect(needsKanaFold('ラーメン')).toBe(false);
    expect(needsKanaFold('グッズ')).toBe(true);
    expect(needsKanaFold('グツズ')).toBe(true);
    expect(needsKanaFold('ガ')).toBe(false);
  });
});
