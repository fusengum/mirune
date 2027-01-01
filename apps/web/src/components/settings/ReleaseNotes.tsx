/**
 * 「変更の内容」の表示。リリースの説明の小さなMarkdownを、Reactの要素で組み立てる（HTMLは解釈しない）。
 *
 * @see docs/design/release-update.md §7.6
 * @module
 */

'use client';

import { type ReactNode, useId, useState } from 'react';
import { NOTES_COLLAPSE_LABEL, NOTES_EXPAND_LABEL } from '../../lib/release-messages';
import {
  type NoteBlock,
  type NoteInline,
  parseReleaseNotes,
  previewLength,
} from '../../lib/release-notes-markdown';
import styles from './Settings.module.css';

/**
 * 行の中の要素を組み立てる。
 *
 * @param nodes 要素の並び
 * @returns 表示
 */
function inline(nodes: NoteInline[]): ReactNode {
  return nodes.map((node, i) => {
    if (node.type === 'text') return node.text;
    if (node.type === 'code') {
      return (
        <code key={i} className="font-mono">
          {node.text}
        </code>
      );
    }
    if (node.type === 'strong') return <strong key={i}>{inline(node.children)}</strong>;
    return (
      <a
        key={i}
        href={node.href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-link underline"
      >
        {inline(node.children)}
      </a>
    );
  });
}

/**
 * まとまりを組み立てる。
 *
 * @param block まとまり
 * @param key Reactのキー
 * @returns 表示
 */
function renderBlock(block: NoteBlock, key: number): ReactNode {
  if (block.type === 'paragraph') return <p key={key}>{inline(block.children)}</p>;
  if (block.type === 'list') {
    return (
      <ul key={key} className="list-disc space-y-1 pl-5">
        {block.items.map((item, i) => (
          <li key={i}>{inline(item)}</li>
        ))}
      </ul>
    );
  }
  if (block.type === 'code-block') {
    return (
      <pre key={key} className="overflow-x-auto rounded-md bg-bg p-2">
        <code className="font-mono">{block.text}</code>
      </pre>
    );
  }
  const Heading = block.level <= 3 ? 'h3' : 'h4';
  return (
    <Heading key={key} className="pt-1 text-sm font-bold">
      {inline(block.children)}
    </Heading>
  );
}

/**
 * リリースの説明。長いときは最初の節までを表示し、「すべて表示」で広げる。見込みの「更新の前に読む事項」
 * （`beforeUpdate`）も同じ変換で表示する（`collapse`をfalseにして、常に全文を表示する）
 */
export function ReleaseNotes({
  notes,
  collapse = true,
}: {
  /** リリースの説明の本文 */
  notes: string;
  /** 長いときに最初の節までに折りたたむか（既定はtrue） */
  collapse?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const blocks = parseReleaseNotes(notes);
  const preview = collapse ? previewLength(notes, blocks) : blocks.length;
  return (
    <>
      <div id={id} className="space-y-2 break-words text-sm">
        {blocks.slice(0, expanded ? blocks.length : preview).map(renderBlock)}
      </div>
      {preview === blocks.length ? null : (
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.button}
            aria-expanded={expanded}
            aria-controls={id}
            onClick={() => {
              setExpanded(!expanded);
            }}
          >
            {expanded ? NOTES_COLLAPSE_LABEL : NOTES_EXPAND_LABEL}
          </button>
        </div>
      )}
    </>
  );
}
