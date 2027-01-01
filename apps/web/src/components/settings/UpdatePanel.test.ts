import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ReleaseStatus } from '../../lib/release-status';
import type { UpdateState, UpdateTaskView } from '../../lib/update-requests';
import { UpdatePanel } from './UpdatePanel';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => undefined }) }));

/*
 * 「Miruneの更新」の画面（docs/design/release-update.md §7.6）。前回の更新は、ふだんは閉じて結果の文のみを表示し、
 * インストール済みのバージョンの変更の内容を表示する。
 */

const status: ReleaseStatus = {
  currentVersion: '0.12.9',
  provider: 'gitlab',
  latest: null,
  newVersion: null,
};

const finished = (over: Partial<UpdateTaskView>): UpdateTaskView => ({
  id: 71,
  kind: 'update-apply',
  status: 'done',
  version: '0.12.9',
  includeRecording: false,
  progress: { steps: [{ key: 'build', state: 'done' }] },
  result: { kind: 'update-apply', outcome: 'done', warnings: [] },
  plan: null,
  error: null,
  skipConvertWait: false,
  createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
  finishedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  ...over,
});

const state = (lastApply: UpdateTaskView | null): UpdateState => ({
  active: null,
  lastApply,
  recordingPending: false,
  rollback: null,
});

const render = (lastApply: UpdateTaskView | null, installedNotes: string | null) =>
  renderToStaticMarkup(
    createElement(UpdatePanel, { status, update: state(lastApply), installedNotes }),
  );

describe('UpdatePanel', () => {
  it('前回の更新は閉じた状態で、見出しに結果の文を表示する', () => {
    const html = render(finished({}), null);
    expect(html).toMatch(/<details[^>]*>/);
    expect(html).not.toMatch(/<details[^>]*open=""/);
    expect(html).toContain('前回の更新');
    expect(html).toContain('v0.12.9に更新しました。');
  });

  it('失敗した前回の更新は、開いた状態で表示する', () => {
    const html = render(
      finished({
        status: 'failed',
        result: { kind: 'update-apply', outcome: 'failed', warnings: [] },
      }),
      null,
    );
    expect(html).toMatch(/<details[^>]*open=""/);
    expect(html).toContain('更新を完了できませんでした。');
  });

  it('インストール済みのバージョンの変更の内容を表示する。読めなければ区画を出さない', () => {
    const html = render(null, '新機能を追加しました。\n\n### 修正\n\n- 直しました。');
    expect(html).toContain('v0.12.9の変更の内容');
    expect(html).toContain('新機能を追加しました。');
    expect(render(null, null)).not.toContain('の変更の内容');
  });
});
