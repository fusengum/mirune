import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProgramInfo } from './ProgramInfo';

const info = { genres: [{ lv1: 7, lv2: 2 }], hasCaption: true };

describe('ProgramInfo のジャンル', () => {
  it('既定ではジャンルを出す', () => {
    expect(renderToStaticMarkup(createElement(ProgramInfo, { info }))).toContain('アニメ');
  });

  it('hideGenres ではジャンルを出さず、ほかの項目は出す', () => {
    const html = renderToStaticMarkup(createElement(ProgramInfo, { info, hideGenres: true }));
    expect(html).not.toContain('アニメ');
    expect(html).toContain('字幕');
  });

  it('ジャンルのみの番組情報で hideGenres なら何も出さない', () => {
    const html = renderToStaticMarkup(
      createElement(ProgramInfo, { info: { genres: info.genres }, hideGenres: true }),
    );
    expect(html).toBe('');
  });
});
