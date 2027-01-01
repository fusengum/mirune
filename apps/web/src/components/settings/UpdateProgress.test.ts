import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { UpdateTaskView } from '../../lib/update-requests';
import { UpdateProgressView, stepRows } from './UpdateProgress';

/*
 * 更新の進み具合と結果（docs/design/release-update.md §7.3・§7.6）。
 */

const task = (over: Partial<UpdateTaskView>): UpdateTaskView => ({
  id: 3,
  kind: 'update-apply',
  status: 'running',
  version: '0.12.0',
  includeRecording: false,
  progress: {},
  result: null,
  plan: null,
  error: null,
  skipConvertWait: false,
  createdAt: '2026-12-31T00:00:00.000Z',
  finishedAt: null,
  ...over,
});

const render = (t: UpdateTaskView, restarting = false, unreachable = false) =>
  renderToStaticMarkup(createElement(UpdateProgressView, { task: t, restarting, unreachable }));

describe('stepRows', () => {
  it('同じ表示の段を1つにまとめ、表示しない段を除く', () => {
    const rows = stepRows(
      task({
        progress: {
          steps: [
            { key: 'lock', state: 'done' },
            { key: 'fetch', state: 'done' },
            { key: 'checksum', state: 'done' },
            { key: 'update', state: 'done' },
            { key: 'prereq', state: 'done' },
            { key: 'build', state: 'running' },
          ],
        },
      }),
    );
    expect(rows).toEqual([
      { label: '取得中', state: 'done' },
      { label: '確認中', state: 'done' },
      { label: 'イメージの作成中', state: 'running' },
    ]);
  });
});

describe('UpdateProgressView', () => {
  it('変換の完了の待機の間は、残りの目安と「待機せずに続行する」を表示する', () => {
    const waiting = task({
      progress: {
        steps: [
          { key: 'db-migrate', state: 'done' },
          { key: 'convert-wait', state: 'running' },
        ],
        convertWait: { active: 2, etaSec: 1500 },
      },
    });
    const html = render(waiting);
    expect(html).toContain('変換中の番組2本の完了を待機中です（残り約25分）。');
    expect(html).toContain('待機せずに続行する');
    // 依頼したあとは、ボタンの代わりに続行することを表示する
    const requested = render({ ...waiting, skipConvertWait: true });
    expect(requested).toContain('待機を終了して、更新を続行します。');
    expect(requested).not.toContain('待機せずに続行する');
  });

  it('待機の段が終わったら、待機の表示を出さない', () => {
    const html = render(
      task({
        progress: {
          steps: [
            { key: 'convert-wait', state: 'done' },
            { key: 'recreate', state: 'running' },
          ],
        },
      }),
    );
    expect(html).not.toContain('待機せずに続行する');
  });

  it('本体の再作成の間に読めなければ「再起動中」を表示する', () => {
    const html = render(
      task({ progress: { phase: 'restarting', steps: [{ key: 'recreate', state: 'running' }] } }),
      true,
    );
    expect(html).toContain('Miruneを再起動しています。この画面を開いたままお待ちください。');
    expect(html).toContain('置き換え中');
  });

  it('5分続けて読めなければ、接続できないことと確認の方法を表示する', () => {
    expect(render(task({}), true, true)).toContain('Miruneに接続できません。');
  });

  it('完了、確認が必要な項目、失敗、中断を表示する', () => {
    expect(
      render(task({ status: 'done', result: { kind: 'update-apply', outcome: 'done' } })),
    ).toContain('v0.12.0に更新しました。');
    const warn = render(
      task({
        status: 'done',
        result: { kind: 'update-apply', outcome: 'warning', warnings: ['a', 'b'] },
      }),
    );
    expect(warn).toContain('確認が必要な項目が2件あります。');
    const failed = render(
      task({
        status: 'failed',
        error: 'リリースが見つかりません。',
        progress: { steps: [{ key: 'build', state: 'failed' }] },
        result: { kind: 'update-apply', outcome: 'failed', reason: 'update_failed' },
      }),
    );
    expect(failed).toContain('更新を完了できませんでした。');
    expect(failed).toContain('中止した段階：イメージの作成中');
    expect(
      render(
        task({
          status: 'failed',
          result: { kind: 'update-apply', outcome: 'failed', reason: 'update_interrupted' },
        }),
      ),
    ).toContain('途中で停止しました');
  });
});

describe('元のバージョンへの復元の進み具合と結果', () => {
  const rb = (over: Partial<UpdateTaskView>) =>
    task({ kind: 'update-rollback', version: '0.11.0', ...over });

  it('実行中は「元のバージョンに復元中」。データベースの復元の間に読めなければ「再起動中」', () => {
    const html = render(
      rb({ progress: { phase: 'restarting', steps: [{ key: 'db-restore', state: 'running' }] } }),
      true,
    );
    expect(html).toContain('元のバージョンに復元中');
    expect(html).toContain('データベースの復元中');
    expect(html).toContain('Miruneを再起動しています。');
  });

  it('完了、確認が必要な項目、失敗を、復元の言葉で表示する', () => {
    expect(
      render(rb({ status: 'done', result: { kind: 'update-rollback', outcome: 'done' } })),
    ).toContain('v0.11.0に復元しました。');
    expect(
      render(
        rb({
          status: 'done',
          result: { kind: 'update-rollback', outcome: 'warning', warnings: ['a'] },
        }),
      ),
    ).toContain('復元は完了しましたが、確認が必要な項目が1件あります。');
    const failed = render(
      rb({ status: 'failed', result: { kind: 'update-rollback', outcome: 'failed' } }),
    );
    expect(failed).toContain('元のバージョンに復元できませんでした。');
    expect(failed).toContain('./update/self-update.sh --rollback');
    expect(failed).not.toContain('更新できませんでした');
  });

  it('更新がwebの応答しないために自動で復元されたときは、その結果を表示する', () => {
    const html = render(
      task({
        status: 'failed',
        error: '本体を再作成できませんでした。',
        result: {
          kind: 'update-apply',
          outcome: 'failed',
          rolledBack: true,
          rolledBackTo: '0.11.0',
          databaseRestored: true,
        },
      }),
    );
    expect(html).toContain('更新を完了できなかったため、元のバージョン（v0.11.0）に復元しました。');
    expect(html).toContain('データベースも、更新の直前の状態に復元しました。');
    expect(html).not.toContain('data-tone="danger"');
  });
});
