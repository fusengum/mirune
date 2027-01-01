/**
 * 再生画面の戻るリンク（副作用なし）。戻る先は「来た画面」（ホームの番組の詳細のカードが出ている所など）。
 * クライアントが画面の移動を覚え（`components/NavTracker.tsx`）、`watch-back-nav.ts`が名前・href・上のメニューの強調に直す。
 * このアプリの中から来ていて直前が再生画面でなければ`router.back()`（カードやスクロール位置が戻る）、
 * 別の再生画面から移ったあとは覚えた「再生画面より前の最後の画面」へ移る。
 * 来た画面が分からないとき（直接開いた・読み直した・表にない画面）は、ここの既定：番組表から来たとき（`?from=guide`）は「番組表」へ、キャプチャから来たとき
 * （`?from=captures`）は「キャプチャ」へ、それ以外は「録画一覧」へ戻る。
 * 戻る先を名前で示す。「過去番組表」は使わない。
 *
 * @see docs/design/ui-wording.md §4
 * @module
 */
import { type WatchEntry, watchEntries } from '@mirune/shared/db';

/** 再生画面の戻るリンクの行き先 */
export interface WatchBackTarget {
  /** 来た場所のマーカー。同じシリーズへのリンクに引き継ぐ。なければnull */
  from: 'guide' | 'captures' | null;
  href: string;
  /** 戻るリンクに出す名前 */
  label: string;
  /** 上のメニューで強調する項目（AppShellのactive） */
  active: 'guide' | 'programs' | 'captures';
}

/**
 * 再生画面の戻る先を、`?from=`の値から決める
 *
 * @param from クエリの`from`
 * @returns 戻る先。`guide`は番組表、`captures`はキャプチャ、それ以外は録画一覧
 */
export function watchBackTarget(from: string | string[] | undefined): WatchBackTarget {
  const value = Array.isArray(from) ? from[0] : from;
  if (value === 'guide') return { from: 'guide', href: '/guide', label: '番組表', active: 'guide' };
  if (value === 'captures') {
    return { from: 'captures', href: '/captures', label: 'キャプチャ', active: 'captures' };
  }
  return { from: null, href: '/programs', label: '録画一覧', active: 'programs' };
}

/**
 * 再生を開いた入口（再生の記録用）。リンクの`via`を使い、
 * なければ戻るリンクの`from`（番組表・キャプチャ）、それもなければ'other'
 *
 * @param via クエリの`via`
 * @param from クエリの`from`
 * @returns 再生を開いた入口
 */
export function watchEntryOf(
  via: string | string[] | undefined,
  from: string | string[] | undefined,
): WatchEntry {
  const pick = (value: string | string[] | undefined) =>
    (watchEntries as readonly string[]).find(
      (e) => e === (Array.isArray(value) ? value[0] : value),
    );
  return (pick(via) ?? pick(from) ?? 'other') as WatchEntry;
}
