/**
 * リリースの説明（CHANGELOGの節）の小さなMarkdownを、表示用の構造に変換する。副作用なし。
 *
 * 扱うのは、見出し（`#`）、箇条書き（`- `）、段落、code fence、太字、インラインコード、httpsのリンクのみ。ほかの記法と
 * HTMLは解釈せず、文字のまま残す（表示はReactの要素で組み立てるので、要素にはならない）。
 *
 * @see docs/design/release-update.md §7.6
 * @module
 */

/** 行の中の要素 */
export type NoteInline =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'strong'; children: NoteInline[] }
  | { type: 'link'; href: string; children: NoteInline[] };

/** 段落などのまとまり */
export type NoteBlock =
  | { type: 'heading'; level: number; children: NoteInline[] }
  | { type: 'list'; items: NoteInline[][] }
  | { type: 'code-block'; text: string }
  | { type: 'paragraph'; children: NoteInline[] };

/** この長さ（文字）以下の説明は、折りたたまずにすべて表示する */
const SHORT_NOTES = 600;

const INLINE = /`([^`]+)`|\*\*(.+?)\*\*|\[([^[\]]+)\]\(([^()\s]+)\)/g;
const HEADING = /^(#{1,6})\s+(.*)$/;
const ITEM = /^\s*[-*]\s+(.*)$/;
/** code fenceの開始。字下げと記号の数を取り出す。言語名は使わない */
const FENCE = /^(\s*)(`{3,})[^`]*$/;
/** 本文の先頭にある「## v0.12.1（…）」の形の行。画面の「新しいバージョン（v…）があります。」と重なる */
const VERSION_HEADING = /^#{1,6}\s+v?\d+\.\d+\.\d+/;

/**
 * httpsのURLか
 *
 * @param url URL
 * @returns httpsならtrue
 */
function isHttps(url: string): boolean {
  return url.startsWith('https://') && URL.canParse(url);
}

/**
 * 行の中の記法を変換する。
 *
 * @param source 1つの見出し・項目・段落の文
 * @returns 要素の並び
 */
export function parseInline(source: string): NoteInline[] {
  const nodes: NoteInline[] = [];
  let rest = 0;
  const pushText = (text: string) => {
    if (text === '') return;
    const last = nodes.at(-1);
    if (last?.type === 'text') last.text += text;
    else nodes.push({ type: 'text', text });
  };
  for (const match of source.matchAll(INLINE)) {
    const [whole, code, strong, label, href] = match;
    pushText(source.slice(rest, match.index));
    rest = match.index + whole.length;
    if (code !== undefined) nodes.push({ type: 'code', text: code });
    else if (strong !== undefined) nodes.push({ type: 'strong', children: parseInline(strong) });
    else if (label !== undefined && href !== undefined && isHttps(href)) {
      nodes.push({ type: 'link', href, children: parseInline(label) });
    } else pushText(whole);
  }
  pushText(source.slice(rest));
  return nodes;
}

/**
 * 折り返した行をつなぐ。日本語の間には空白を入れない。
 *
 * @param head 前の行まで
 * @param tail 次の行
 * @returns つないだ文
 */
function joinLines(head: string, tail: string): string {
  const spaced = /[!-~]$/.test(head) && /^[!-~]/.test(tail);
  return `${head}${spaced ? ' ' : ''}${tail}`;
}

/**
 * 説明の本文を、まとまりの並びに変換する。
 *
 * @param notes 本文
 * @returns まとまりの並び
 */
export function parseReleaseNotes(notes: string): NoteBlock[] {
  const blocks: NoteBlock[] = [];
  let paragraph: string | null = null;
  let items: string[] | null = null;
  const flush = () => {
    if (paragraph !== null) blocks.push({ type: 'paragraph', children: parseInline(paragraph) });
    if (items !== null) blocks.push({ type: 'list', items: items.map(parseInline) });
    paragraph = null;
    items = null;
  };
  const lines = notes.trim().split(/\r\n?|\n/);
  if (VERSION_HEADING.test(lines[0] ?? '')) lines.shift();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const [, indent, marks] = FENCE.exec(line) ?? [];
    if (indent !== undefined && marks !== undefined) {
      flush();
      const code: string[] = [];
      // 閉じがなければ、最後までをcode blockにする
      for (i += 1; i < lines.length; i += 1) {
        const inner = lines[i] ?? '';
        const close = inner.trim();
        if (close.startsWith(marks) && /^`+$/.test(close)) break;
        // 開始の行の字下げの分だけを除く
        code.push(inner.slice(Math.min(indent.length, inner.search(/\S|$/))));
      }
      blocks.push({ type: 'code-block', text: code.join('\n') });
      continue;
    }
    const text = line.trim();
    const heading = HEADING.exec(text);
    const item = ITEM.exec(line)?.[1];
    if (text === '') {
      flush();
    } else if (heading !== null) {
      flush();
      const [, hashes = '', title = ''] = heading;
      blocks.push({ type: 'heading', level: hashes.length, children: parseInline(title) });
    } else if (item !== undefined) {
      if (items === null) flush();
      (items ??= []).push(item);
    } else if (items !== null && /^\s/.test(line)) {
      items.push(joinLines(items.pop() ?? '', text));
    } else {
      if (items !== null) flush();
      paragraph = paragraph === null ? text : joinLines(paragraph, text);
    }
  }
  flush();
  return blocks;
}

/**
 * 折りたたんだときに表示するまとまりの数。長い説明は、最初の節まで（2つ目の見出しの手前まで）にする。
 *
 * @param notes 本文
 * @param blocks {@link parseReleaseNotes}の結果
 * @returns 表示する数。`blocks.length`なら折りたたまない
 */
export function previewLength(notes: string, blocks: NoteBlock[]): number {
  if (notes.length <= SHORT_NOTES) return blocks.length;
  const first = blocks.findIndex((block) => block.type === 'heading');
  const second = blocks.findIndex((block, i) => i > first && block.type === 'heading');
  return first < 0 || second < 0 ? blocks.length : second;
}
