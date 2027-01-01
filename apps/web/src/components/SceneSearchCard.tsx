/**
 * 再生画面の右の欄の「場面を探す」カード。
 * `GET /api/programs/{id}/captions`を呼び、押した場面へページを読み直さずに移る。
 *
 * @see docs/design/caption-search.md §6.3
 * @module
 */
'use client';

import { useEffect, useState } from 'react';
import type { CaptionLineSource } from '@mirune/shared/db';
import type { SceneCardState } from '../lib/audio-search';
import { formatPlayTime } from '../lib/player-seek';
import { requestSceneJump, sceneStartSec } from '../lib/scene-jump';
import {
  SCENE_CARD_FAILED,
  SCENE_CARD_TITLE,
  SCENE_CARD_WAITING,
  SCENES_LABEL,
  sceneCardNote,
  sceneCardTexts,
} from '../lib/search-messages';
import { type TextRange, markParts } from '../lib/search-query';
import { SceneSourceMark } from './SceneSourceMark';
import sceneStyles from './SceneList.module.css';
import styles from './SceneSearchCard.module.css';

/** 場面1件（`GET /api/programs/{id}/captions`の応答の要素） */
interface CardScene {
  /** 場面の時刻（番組の頭からの秒） */
  t: number;
  /** 場面の文 */
  text: string;
  /** 文の中の、検索した語に一致する範囲 */
  ranges: TextRange[];
  /** 文の出どころ（字幕・音声・テロップ） */
  src: CaptionLineSource;
}

/** 場面の検索の状態 */
type Result =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'done'; scenes: CardScene[] }
  | { kind: 'failed' };

/** 入力を待つ時間（ミリ秒。打ち終わってから探す） */
const DEBOUNCE_MS = 300;

/**
 * 再生画面の右の欄の「場面を探す」のカード。入力すると下に場面
 * （時刻と字幕・音声・テロップの文を時刻の順に。音声とテロップの行にはマーカー）を出し、押すと、ページを読み直さずに、その場面の3秒手前へ移る
 * （docs/design/caption-search.md §6.3、§7）。字幕・音声・テロップの場面を探せる番組（search）と、字幕がなく文字起こし待ちの番組
 * （waiting。入力欄は押せず、待ちを伝える）にのみ、呼び出し側が出す。
 */
export function SceneSearchCard({
  programId,
  mediaId,
  from,
  state,
}: {
  /** 出すのは字幕・音声・テロップを探せる番組（search）か、文字起こし待ちの番組（waiting） */
  state: Exclude<SceneCardState, { kind: 'none' }>;
  /** 番組のid（場面の検索に使う） */
  programId: number;
  /** 開いている実体（場面のリンクの行き先。ページを開き直したとき用） */
  mediaId: number;
  /** 場面のリンクに付ける`from`（再生画面から戻る先）。なければnull */
  from: string | null;
}) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<Result>({ kind: 'idle' });

  useEffect(() => {
    if (query.trim() === '') return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setResult({ kind: 'loading' });
      fetch(`/api/programs/${programId}/captions?q=${encodeURIComponent(query)}`, {
        signal: controller.signal,
      })
        .then(async (res) => {
          if (!res.ok) throw new Error(String(res.status));
          const body = (await res.json()) as { scenes: CardScene[] };
          setResult({ kind: 'done', scenes: body.scenes });
        })
        .catch((error: unknown) => {
          if (error instanceof DOMException && error.name === 'AbortError') return;
          setResult({ kind: 'failed' });
        });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [programId, query]);

  // 語が空のときは、前の結果を出さない
  const shown = query.trim() === '' ? ({ kind: 'idle' } as const) : result;
  const fromQuery = from === null ? '' : `&from=${from}`;
  const waiting = state.kind === 'waiting';
  const texts = sceneCardTexts(waiting ? { captions: false, audio: true, telop: false } : state);
  const cardNote =
    shown.kind === 'done'
      ? sceneCardNote({
          audio: shown.scenes.some((scene) => scene.src === 'audio'),
          telop: shown.scenes.some((scene) => scene.src === 'telop'),
        })
      : null;
  return (
    <section className={styles.card} aria-labelledby="scene-card-title">
      <h2 id="scene-card-title" className={styles.title}>
        {SCENE_CARD_TITLE}
      </h2>
      <label className={styles.field}>
        {texts.label}
        <input
          type="search"
          disabled={waiting}
          value={query}
          maxLength={200}
          autoComplete="off"
          enterKeyHint="search"
          onChange={(event) => {
            setQuery(event.target.value);
          }}
        />
      </label>
      {waiting ? <p className={styles.note}>{SCENE_CARD_WAITING}</p> : null}
      <div aria-live="polite">
        {shown.kind === 'failed' ? <p className={styles.note}>{SCENE_CARD_FAILED}</p> : null}
        {shown.kind === 'done' && shown.scenes.length === 0 ? (
          <p className={styles.note}>{texts.notFound}</p>
        ) : null}
        {shown.kind === 'done' && shown.scenes.length > 0 ? (
          <div
            className={`${sceneStyles.list} ${styles.scenes}`}
            role="group"
            aria-label={SCENES_LABEL}
          >
            {shown.scenes.map((scene) => (
              <a
                key={`${scene.t}-${scene.text}`}
                className={sceneStyles.scene}
                href={`/watch/${mediaId}?t=${sceneStartSec(scene.t)}${fromQuery}`}
                onClick={(event) => {
                  // 修飾キーつきと中ボタンは、ふつうのリンクとして新しいタブなどで開く
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0)
                    return;
                  event.preventDefault();
                  requestSceneJump(sceneStartSec(scene.t));
                }}
              >
                <span className={sceneStyles.time}>{formatPlayTime(scene.t, scene.t)}</span>
                <span className={sceneStyles.text}>
                  <SceneSourceMark source={scene.src} />
                  {markParts(scene.text, scene.ranges).map((part, index) =>
                    part.mark ? (
                      <mark key={index}>{part.text}</mark>
                    ) : (
                      <span key={index}>{part.text}</span>
                    ),
                  )}
                </span>
              </a>
            ))}
          </div>
        ) : null}
        {cardNote === null ? null : (
          <p className={`${styles.note} ${styles.audioNote}`}>{cardNote}</p>
        )}
      </div>
    </section>
  );
}
