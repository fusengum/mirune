import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { UPDATE_RUNNING_NOTICE } from '../lib/release-messages';
import { UpdatingNotice } from './UpdatingNotice';

describe('更新中の知らせ', () => {
  it('更新中は、赤を使わずrole="status"で出し、ボタンを置かない', () => {
    const html = renderToStaticMarkup(createElement(UpdatingNotice, { initial: true }));
    expect(html).toContain('role="status"');
    expect(html).toContain(UPDATE_RUNNING_NOTICE);
    expect(html).not.toContain('danger');
    expect(html).not.toContain('<button');
  });

  it('更新中でなければ何も出さない', () => {
    expect(renderToStaticMarkup(createElement(UpdatingNotice, { initial: false }))).toBe('');
  });
});
