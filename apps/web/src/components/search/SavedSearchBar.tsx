/**
 * 検索の「よく検索する条件」の並びと、編集の枠（検索画面）。
 *
 * `POST /api/saved-searches`・`PUT /api/saved-searches`・`PATCH`・`DELETE /api/saved-searches/{id}`を呼ぶ。
 *
 * @see docs/design/search-browse.md §4.1
 * @module
 */

'use client';

import Link from 'next/link';
import { useCallback, useState } from 'react';
import { useRefreshView } from '../../lib/refresh-view';
import type { SavedSearch } from '../../lib/saved-searches';
import {
  SAVED_SEARCH_CLOSE,
  SAVED_SEARCH_DELETE,
  SAVED_SEARCH_EDIT,
  SAVED_SEARCH_EDIT_TITLE,
  SAVED_SEARCH_LABEL,
  SAVED_SEARCH_MOVE_DOWN,
  SAVED_SEARCH_MOVE_UP,
  SAVED_SEARCH_NAME_LABEL,
  savedSearchDeletedText,
  savedSearchMessageFor,
} from '../../lib/search-messages';
import { isPlainEnter } from '../../lib/search-tile';
import { RecommendToast } from '../RecommendToast';

/**
 * よく検索する条件のAPIへ送り、失敗なら画面の文を返す。
 *
 * @param url 送り先のURL
 * @param method HTTPメソッド
 * @param body JSONで送る本文。なければ送らない
 * @returns 失敗したときの画面の文。成功したら`null`
 */
async function send(url: string, method: string, body?: unknown): Promise<string | null> {
  try {
    const response = await fetch(url, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.ok) return null;
    const data = (await response.json().catch(() => null)) as { error?: unknown } | null;
    return savedSearchMessageFor(data?.error);
  } catch {
    return savedSearchMessageFor(null);
  }
}

/**
 * よく検索する条件のチップの並びを表示する。
 *
 * 押すとその条件で検索する。今の条件と同じチップは選択中の見た目。端の「編集」で、名前の変更・並べ替え・
 * 削除の枠を開く（PCはチップの下の小さな枠、スマホは下からのシート）。チップが0件なら何も出さない。
 * 削除は気になるキーワードと同じく確認なしで、通知の「取り消す」で戻せる（戻すと最後に並ぶ）。
 */
export function SavedSearchBar({
  saved,
  currentId,
}: {
  /** 保存済みの条件（並び順どおり） */
  saved: SavedSearch[];
  /** 今の検索と同じ条件のid。同じものがなければ`null` */
  currentId: number | null;
}) {
  const refresh = useRefreshView();
  const [editing, setEditing] = useState(false);
  const [deleted, setDeleted] = useState<SavedSearch | null>(null);
  const [undoError, setUndoError] = useState<string | null>(null);
  const dismiss = useCallback(() => {
    setDeleted(null);
  }, []);
  const undo = async () => {
    if (deleted === null) return;
    setDeleted(null);
    const message = await send('/api/saved-searches', 'POST', {
      name: deleted.name,
      query: deleted.query,
    });
    setUndoError(message);
    if (message === null) refresh();
  };
  // 最後の1件を削除したあとも、取り消しの通知は出す
  const toasts = (
    <>
      {undoError === null ? null : (
        <p role="alert" className="m-0 text-caption text-danger">
          {undoError}
        </p>
      )}
      {deleted === null ? null : (
        <RecommendToast
          message={savedSearchDeletedText(deleted.name)}
          onUndo={() => void undo()}
          onDismiss={dismiss}
        />
      )}
    </>
  );
  if (saved.length === 0) return toasts;
  return (
    <div className="relative flex flex-wrap items-center gap-2">
      <span className="text-caption text-sub">{SAVED_SEARCH_LABEL}</span>
      {saved.map((s) => {
        const current = s.id === currentId;
        return (
          <Link
            key={s.id}
            href={`/search?${s.query}`}
            aria-current={current ? 'true' : undefined}
            className={`inline-flex min-h-9 items-center gap-1.5 rounded-pill border px-3.5 text-small font-bold no-underline ${
              current
                ? 'border-action bg-surface text-action-text!'
                : 'border-border bg-surface text-text! hover:bg-band'
            }`}
          >
            <svg
              viewBox="0 0 24 24"
              className="size-3.5 fill-none stroke-current stroke-2"
              aria-hidden="true"
            >
              <path d="M6 3h12v18l-6-4-6 4z" />
            </svg>
            {s.name}
          </Link>
        );
      })}
      <button
        type="button"
        aria-expanded={editing}
        className="min-h-9 cursor-pointer rounded-control border-none bg-transparent px-2 text-small font-bold text-link hover:bg-band"
        onClick={() => {
          setEditing((value) => !value);
        }}
      >
        {SAVED_SEARCH_EDIT}
      </button>
      {editing ? (
        <SavedSearchEditor
          saved={saved}
          onClose={() => {
            setEditing(false);
          }}
          onDeleted={(s) => {
            setUndoError(null);
            setDeleted(s);
          }}
        />
      ) : null}
      {toasts}
    </div>
  );
}

function SavedSearchEditor({
  saved,
  onClose,
  onDeleted,
}: {
  saved: SavedSearch[];
  onClose: () => void;
  onDeleted: (saved: SavedSearch) => void;
}) {
  const refresh = useRefreshView();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (task: () => Promise<string | null>): Promise<boolean> => {
    setBusy(true);
    const message = await task();
    setBusy(false);
    setError(message);
    if (message === null) refresh();
    return message === null;
  };
  const move = (index: number, delta: number) => {
    const ids = saved.map((s) => s.id);
    const [moved] = ids.splice(index, 1);
    if (moved === undefined) return;
    ids.splice(index + delta, 0, moved);
    void run(() => send('/api/saved-searches', 'PUT', { ids }));
  };

  return (
    <div
      role="dialog"
      aria-label={SAVED_SEARCH_EDIT_TITLE}
      className="fixed inset-x-0 bottom-0 z-50 flex max-h-[70dvh] flex-col gap-3 overflow-y-auto rounded-t-card border border-border bg-surface p-4 shadow-lg pc:absolute pc:inset-x-auto pc:top-full pc:bottom-auto pc:left-0 pc:mt-2 pc:w-[min(480px,90vw)] pc:rounded-card"
    >
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {saved.map((s, index) => (
          <li key={s.id} className="flex flex-wrap items-center gap-2">
            <label className="flex min-w-0 flex-1 items-center gap-2">
              <span className="visually-hidden">{SAVED_SEARCH_NAME_LABEL}</span>
              <input
                defaultValue={s.name}
                maxLength={40}
                disabled={busy}
                className="min-h-9 min-w-0 flex-1 rounded-control max-pc:min-h-11 border border-border bg-surface px-2 text-small text-text"
                // 検索の入力の欄の中にあるので、Enterで検索を送らず、名前を決定する
                onKeyDown={(event) => {
                  if (!isPlainEnter(event.nativeEvent)) return;
                  event.preventDefault();
                  event.currentTarget.blur();
                }}
                onBlur={(event) => {
                  const name = event.currentTarget.value;
                  if (name.trim() === s.name) return;
                  void run(() => send(`/api/saved-searches/${s.id}`, 'PATCH', { name }));
                }}
              />
            </label>
            <button
              type="button"
              disabled={busy || index === 0}
              className="min-h-9 rounded-control max-pc:min-h-11 border border-border bg-surface px-2 text-caption text-text disabled:opacity-40"
              onClick={() => {
                move(index, -1);
              }}
            >
              {SAVED_SEARCH_MOVE_UP}
            </button>
            <button
              type="button"
              disabled={busy || index === saved.length - 1}
              className="min-h-9 rounded-control max-pc:min-h-11 border border-border bg-surface px-2 text-caption text-text disabled:opacity-40"
              onClick={() => {
                move(index, 1);
              }}
            >
              {SAVED_SEARCH_MOVE_DOWN}
            </button>
            <button
              type="button"
              disabled={busy}
              className="min-h-9 rounded-control max-pc:min-h-11 border border-danger bg-surface px-2 text-caption text-danger disabled:opacity-40"
              onClick={() => {
                void run(() => send(`/api/saved-searches/${s.id}`, 'DELETE')).then((ok) => {
                  if (ok) onDeleted(s);
                });
              }}
            >
              {SAVED_SEARCH_DELETE}
            </button>
          </li>
        ))}
      </ul>
      {error === null ? null : (
        <p role="alert" className="m-0 text-caption text-danger">
          {error}
        </p>
      )}
      <button
        type="button"
        className="min-h-9 self-end rounded-control max-pc:min-h-11 border border-border bg-surface px-4 text-small text-text hover:bg-band"
        onClick={onClose}
      >
        {SAVED_SEARCH_CLOSE}
      </button>
    </div>
  );
}
