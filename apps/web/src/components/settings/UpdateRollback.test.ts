import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { UpdateRollbackState } from '@mirune/shared/domain';
import { UpdateRollbackView, canStartRollback } from './UpdateRollback';

/*
 * 元のバージョンへの復元の確認（docs/design/release-update.md §7.6・§8.2）。データベースも戻すときは、
 * 失われる変更を表示し、確認のチェックがなければ開始できない。
 */

const state = (databaseRestore: boolean): UpdateRollbackState => ({
  available: true,
  version: '0.11.0',
  toVersion: '0.12.0',
  databaseRestore,
  backupAt: '2026-12-31T03:00:00Z',
  failedUpdate: false,
  recordedAt: '2026-12-31T03:10:00Z',
});

const render = (s: UpdateRollbackState, confirmed: boolean, waitConvert = true) =>
  renderToStaticMarkup(
    createElement(UpdateRollbackView, {
      state: s,
      confirmed,
      waitConvert,
      busy: false,
      error: null,
      onConfirm: () => undefined,
      onWaitConvert: () => undefined,
      onStart: () => undefined,
      onCancel: () => undefined,
    }),
  );

const startDisabled = (html: string) =>
  /<button[^>]*disabled=""[^>]*>復元を開始する<\/button>/.test(html);

describe('UpdateRollbackView', () => {
  it('データベースを戻さないときは、確認のチェックなしで開始できる。全録は中断しない', () => {
    const html = render(state(false), false);
    expect(html).toContain('v0.11.0に復元します。');
    expect(html).toContain('全録は中断しません。');
    expect(html).not.toContain('失われます');
    expect(html).not.toContain('変更が失われることを確認しました');
    expect(startDisabled(html)).toBe(false);
  });

  it('「変換中の番組の完了を待機せずに復元する」は常に表示し、選択したときのみ再実行の注意を表示する', () => {
    const waiting = render(state(false), false);
    expect(waiting).toContain('変換中の番組の完了を待機せずに復元する');
    expect(waiting).not.toContain('最初から再実行します');
    expect(waiting).not.toMatch(/checked=""/);
    const noWait = render(state(false), false, false);
    expect(noWait).toMatch(/<input type="checkbox" checked=""/);
    expect(noWait).toContain('変換中の番組の変換は、最初から再実行します。');
    expect(startDisabled(noWait)).toBe(false);
  });

  it('データベースも戻すときは、失われる変更を表示し、確認のチェックがなければ開始できない', () => {
    const html = render(state(true), false);
    expect(html).toContain('データベースを、更新の直前（');
    expect(html).toContain('更新のあとに行った変更（予約、設定など）は失われます。');
    expect(html).toContain('変更が失われることを確認しました');
    expect(startDisabled(html)).toBe(true);
    expect(startDisabled(render(state(true), true))).toBe(false);
  });

  it('canStartRollback', () => {
    expect(canStartRollback(state(false), false)).toBe(true);
    expect(canStartRollback(state(true), false)).toBe(false);
    expect(canStartRollback(state(true), true)).toBe(true);
  });
});
