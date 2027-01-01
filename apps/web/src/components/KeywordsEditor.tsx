/**
 * ホームの「気になるキーワード」の登録・変更・削除の面。
 *
 * `POST /api/keywords`、`PATCH`・`DELETE /api/keywords/{id}`を呼ぶ。
 *
 * @see docs/design/recommendations.md §9.1
 * @module
 */

'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useState, type SyntheticEvent } from 'react';
import {
  KEYWORDS_EXAMPLE,
  KEYWORDS_LEAD,
  KEYWORDS_TITLE,
  KEYWORD_ADD,
  KEYWORD_CANCEL,
  KEYWORD_DELETE,
  KEYWORD_EDIT_BUTTON,
  KEYWORD_NO_MATCH_ROW,
  KEYWORD_PLACEHOLDER,
  KEYWORD_SAVE,
  keywordCount,
  keywordDeletedText,
  keywordMessageFor,
} from '../lib/recommend-messages';
import { AsideIcon, asideLinkClass } from './AsideLink';
import { RecommendSheet } from './RecommendSheet';
import { RecommendToast } from './RecommendToast';
import styles from './Recommend.module.css';

/** 登録しているキーワード1件 */
export interface KeywordView {
  /** キーワードのid */
  id: number;
  /** 登録した語 */
  keyword: string;
  /** 一致する再生できる番組の数 */
  matchCount: number;
}

/**
 * 「気になるキーワード」の登録・変更・削除の面と、それを開くボタン。
 * 削除は確認なしで、トーストの「取り消す」で戻せる（番組には何も起きないため）。
 */
export function KeywordsEditor({
  keywords,
  label,
  variant,
}: {
  /** 登録しているキーワード */
  keywords: KeywordView[];
  /** 開くボタンの文字 */
  label: string;
  /** 段の見出しの左のリンクか、空の案内の中のボタンか、題の横に単独で置くリンクか */
  variant: 'link' | 'button' | 'aside';
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [editing, setEditing] = useState<{ id: number; value: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleted, setDeleted] = useState<string | null>(null);
  const close = useCallback(() => {
    setOpen(false);
    setEditing(null);
    setError(null);
  }, []);
  const dismiss = useCallback(() => {
    setDeleted(null);
  }, []);

  /**
   * キーワードのAPIを呼ぶ。失敗なら文を出し、成功なら画面のデータを読み直す。
   *
   * @param url 呼ぶAPIのURL
   * @param method HTTPのメソッド
   * @param keyword 送るキーワード。なければ本文を送らない
   * @returns 成功ならtrue
   */
  const send = async (url: string, method: string, keyword?: string): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(url, {
        method,
        ...(keyword === undefined
          ? {}
          : { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ keyword }) }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        setError(keywordMessageFor(body?.error));
        return false;
      }
      router.refresh();
      return true;
    } catch {
      setError(keywordMessageFor(undefined));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async (event: SyntheticEvent) => {
    event.preventDefault();
    if (await send('/api/keywords', 'POST', text)) setText('');
  };
  const save = async (event: SyntheticEvent) => {
    event.preventDefault();
    if (editing !== null && (await send(`/api/keywords/${editing.id}`, 'PATCH', editing.value))) {
      setEditing(null);
    }
  };
  const remove = async (item: KeywordView) => {
    if (await send(`/api/keywords/${item.id}`, 'DELETE')) setDeleted(item.keyword);
  };
  const undo = async () => {
    const keyword = deleted;
    setDeleted(null);
    if (keyword !== null) await send('/api/keywords', 'POST', keyword);
  };

  return (
    <>
      <button
        type="button"
        className={
          variant === 'link'
            ? styles.linkButton
            : variant === 'aside'
              ? asideLinkClass
              : styles.hintButton
        }
        onClick={() => {
          setOpen(true);
        }}
      >
        {variant === 'aside' ? <AsideIcon icon="edit" /> : null}
        {label}
      </button>
      {open ? (
        <RecommendSheet title={KEYWORDS_TITLE} onClose={close}>
          <p className={styles.sheetLead}>{KEYWORDS_LEAD}</p>
          <form className={styles.addForm} onSubmit={(e) => void add(e)}>
            <input
              className={styles.input}
              value={text}
              placeholder={KEYWORD_PLACEHOLDER}
              aria-label={KEYWORD_PLACEHOLDER}
              onChange={(e) => {
                setText(e.target.value);
              }}
            />
            <button
              type="submit"
              className={`${styles.button} ${styles.buttonPrimary}`}
              disabled={busy}
            >
              {KEYWORD_ADD}
            </button>
          </form>
          {error === null ? null : (
            <p role="alert" className={styles.error}>
              {error}
            </p>
          )}
          {keywords.length === 0 ? (
            <p className={styles.sheetLead}>{KEYWORDS_EXAMPLE}</p>
          ) : (
            <ul className={styles.items} aria-label={KEYWORDS_TITLE}>
              {keywords.map((item) =>
                editing?.id === item.id ? (
                  <li key={item.id} className={styles.item}>
                    <form style={{ display: 'contents' }} onSubmit={(e) => void save(e)}>
                      <input
                        className={styles.input}
                        value={editing.value}
                        aria-label={KEYWORD_PLACEHOLDER}
                        autoFocus
                        onChange={(e) => {
                          setEditing({ id: item.id, value: e.target.value });
                        }}
                      />
                      <button
                        type="submit"
                        className={`${styles.button} ${styles.buttonPrimary}`}
                        disabled={busy}
                      >
                        {KEYWORD_SAVE}
                      </button>
                      <button
                        type="button"
                        className={styles.button}
                        onClick={() => {
                          setEditing(null);
                          setError(null);
                        }}
                      >
                        {KEYWORD_CANCEL}
                      </button>
                    </form>
                  </li>
                ) : (
                  <li key={item.id} className={styles.item}>
                    <span className={styles.itemText}>
                      <span className={styles.itemTitle}>{item.keyword}</span>
                      <span className={styles.itemMeta}>
                        {item.matchCount > 0 ? keywordCount(item.matchCount) : KEYWORD_NO_MATCH_ROW}
                      </span>
                    </span>
                    <button
                      type="button"
                      className={styles.button}
                      aria-label={`${item.keyword}の${KEYWORD_EDIT_BUTTON}`}
                      onClick={() => {
                        setEditing({ id: item.id, value: item.keyword });
                        setError(null);
                      }}
                    >
                      {KEYWORD_EDIT_BUTTON}
                    </button>
                    <button
                      type="button"
                      className={styles.button}
                      aria-label={`${item.keyword}を${KEYWORD_DELETE}`}
                      disabled={busy}
                      onClick={() => void remove(item)}
                    >
                      {KEYWORD_DELETE}
                    </button>
                  </li>
                ),
              )}
            </ul>
          )}
        </RecommendSheet>
      ) : null}
      {deleted === null ? null : (
        <RecommendToast
          message={keywordDeletedText(deleted)}
          onUndo={() => void undo()}
          onDismiss={dismiss}
        />
      )}
    </>
  );
}
