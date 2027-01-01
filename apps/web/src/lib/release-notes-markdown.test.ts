import { describe, expect, it } from 'vitest';
import { parseInline, parseReleaseNotes, previewLength } from './release-notes-markdown';

/* リリースの説明の小さなMarkdownの変換（docs/design/release-update.md §7.6） */

const text = (value: string) => ({ type: 'text', text: value });

describe('parseReleaseNotes', () => {
  it('段落、見出し、箇条書き、太字に分ける', () => {
    const notes =
      '知らせを追加しました。\r\n\r\n### 新機能\r\n\r\n- **更新中の知らせ**：表示します。\r\n- 2つ目';
    expect(parseReleaseNotes(notes)).toEqual([
      { type: 'paragraph', children: [text('知らせを追加しました。')] },
      { type: 'heading', level: 3, children: [text('新機能')] },
      {
        type: 'list',
        items: [
          [{ type: 'strong', children: [text('更新中の知らせ')] }, text('：表示します。')],
          [text('2つ目')],
        ],
      },
    ]);
  });

  it('先頭のバージョンの見出しは省き、折り返した行はつなぐ', () => {
    expect(
      parseReleaseNotes('## v0.12.1（2026-12-31）\n\n- 長い\n  項目\n\nuse the\nbutton'),
    ).toEqual([
      { type: 'list', items: [[text('長い項目')]] },
      { type: 'paragraph', children: [text('use the button')] },
    ]);
  });

  it('HTMLは文字のまま残す', () => {
    expect(parseInline('<script>alert(1)</script>')).toEqual([text('<script>alert(1)</script>')]);
  });

  it('インラインコードの中の記号は変換しない。リンクはhttpsのみ', () => {
    expect(parseInline('`**a**` [x](https://example.com/) [y](javascript:alert)')).toEqual([
      { type: 'code', text: '**a**' },
      text(' '),
      { type: 'link', href: 'https://example.com/', children: [text('x')] },
      text(' [y](javascript:alert)'),
    ]);
  });
});

const V0122 = `## v0.12.2（2026-12-31、ベータ版）

設定「バージョンと更新」の「更新する」で、更新の内容の確認が失敗する不具合を修正しました。

### 修正

- **画面からの更新**：「更新する」を選択すると、「更新を開始できませんでした。」「見込みの出力の形が不正です。」と表示され、更新を開始できない不具合を修正しました。更新の内容の確認の結果を、更新コマンドが受け取れていませんでした。

### 更新時の注意事項

- v0.12.0とv0.12.1は、この不具合のため画面から更新できません。録画サーバーで次のコマンドを実行して、v0.12.2へ更新してください。v0.12.2以降は、画面から更新できます。

  \`\`\`sh
  cd <Miruneを置いた場所>/deploy
  sudo ./update/self-update.sh
  \`\`\`

### 既知の問題

- 設定「バージョンと更新」の「変更の内容」で、リリースの説明の見出しや箇条書きが、記号のまま表示されます。`;

describe('code fence', () => {
  it('v0.12.2の節：字下げしたfenceをcode blockにする', () => {
    const blocks = parseReleaseNotes(V0122);
    expect(blocks.map((block) => block.type)).toEqual([
      'paragraph',
      'heading',
      'list',
      'heading',
      'list',
      'code-block',
      'heading',
      'list',
    ]);
    expect(blocks[5]).toEqual({
      type: 'code-block',
      text: 'cd <Miruneを置いた場所>/deploy\nsudo ./update/self-update.sh',
    });
  });

  it('中は解釈せず、閉じがなければ最後までをcode blockにする', () => {
    expect(parseReleaseNotes('前\n```\n### a\n\n  - **b**')).toEqual([
      { type: 'paragraph', children: [text('前')] },
      { type: 'code-block', text: '### a\n\n  - **b**' },
    ]);
  });
});

describe('previewLength', () => {
  const long = `要約\n\n### 新機能\n\n- ${'あ'.repeat(700)}\n\n### 修正\n\n- い`;

  it('長い説明は、最初の節までにする', () => {
    expect(previewLength(long, parseReleaseNotes(long))).toBe(3);
  });

  it('短い説明は、折りたたまない', () => {
    const short = '### 新機能\n\n- あ\n\n### 修正\n\n- い';
    expect(previewLength(short, parseReleaseNotes(short))).toBe(4);
  });
});
