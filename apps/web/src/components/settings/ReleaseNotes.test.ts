import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ReleaseNotes } from './ReleaseNotes';

/* 「変更の内容」の表示（docs/design/release-update.md §7.6） */

const render = (notes: string) => renderToStaticMarkup(createElement(ReleaseNotes, { notes }));

describe('ReleaseNotes', () => {
  it('Markdownの記号を要素にする', () => {
    const html = render('### 新機能\n\n- **知らせ**：`a`を表示します。');
    expect(html).toContain('新機能</h3>');
    expect(html).toContain('<li><strong>知らせ</strong>');
    expect(html).not.toContain('###');
    expect(html).not.toContain('**');
  });

  it('HTMLは要素にせず、文字として表示する', () => {
    const html = render('<script>alert(1)</script>\n\n- <img src=x onerror=alert(1)>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
  });

  it('リンクは新しいタブで開き、参照元を渡さない', () => {
    expect(render('[手順](https://example.com/)')).toContain(
      '<a href="https://example.com/" target="_blank" rel="noopener noreferrer"',
    );
  });

  it('code fenceは、改行を保った<pre><code>にする', () => {
    const html = render('- 次のコマンドです。\n\n  ```sh\n  cd <dir>\n  ls\n  ```');
    expect(html).toContain('<code class="font-mono">cd &lt;dir&gt;\nls</code></pre>');
    expect(html).not.toContain('```');
  });

  it('長い説明は「すべて表示」を出し、以降の節を隠す', () => {
    const html = render(`### 新機能\n\n- ${'あ'.repeat(700)}\n\n### 修正\n\n- い`);
    expect(html).toContain('すべて表示');
    expect(html).not.toContain('修正');
  });
});
