import { describe, expect, it } from 'vitest';
import { guideScopeLabels, guideTypeOffReasons, guideWidthLabels } from './guide-scope';

describe('局の範囲の文言', () => {
  it('ラベルは「全録の局のみ」「すべての局」。押せない種別の理由は、局の範囲ごと', () => {
    expect(guideScopeLabels).toEqual({ timeshift: '全録の局のみ', all: 'すべての局' });
    expect(guideTypeOffReasons.timeshift).toBe('全録の局がありません');
    expect(guideTypeOffReasons.all).toBe('登録されている局がありません');
  });

  it('局の列の幅のラベルは「標準」「狭く」', () => {
    expect(guideWidthLabels).toEqual({ normal: '標準', narrow: '狭く' });
  });
});
