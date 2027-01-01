import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { UpdatePlan } from '@mirune/shared/domain';
import { planOf } from '../../lib/testing/update-plan-fixture';
import type { PlanSelection } from '../../lib/update-plan';
import { UpdatePlanView } from './UpdateWizard';

/*
 * 更新の確認の表（docs/design/release-update.md §7.2・§7.6）。全録の更新が含まれるときの選択と確認のチェック、
 * 選択がそろうまで「更新を開始する」を押せないこと。
 */

const render = (plan: UpdatePlan, selection: PlanSelection, recordingOnly = false) =>
  renderToStaticMarkup(
    createElement(UpdatePlanView, {
      plan,
      version: '0.12.0',
      recordingOnly,
      selection,
      busy: false,
      onChange: () => undefined,
      onStart: () => undefined,
      onCancel: () => undefined,
    }),
  );

/** 「更新を開始する」のボタンが押せないか */
const startDisabled = (html: string) =>
  /<button[^>]*disabled=""[^>]*>更新を開始する<\/button>/.test(html);

const none: PlanSelection = { choice: null, confirmed: false, waitConvert: true };

describe('UpdatePlanView', () => {
  it('更新の前に読む事項は、「変更の内容」と同じく箇条書きと太字を要素にし、記号のまま出さない', () => {
    const plan = {
      ...planOf({}),
      beforeUpdate: `- **v0.12.2以降**から、\`./update/self-update.sh\`で更新できます。\n- ${'あ'.repeat(700)}\n\n### 次の節\n\n- い`,
    };
    const html = render(plan, none);
    expect(html).toContain('<li><strong>v0.12.2以降</strong>');
    expect(html).toContain('<code class="font-mono">./update/self-update.sh</code>');
    expect(html).not.toContain('- **');
    // 折りたたまず、最後の節まで表示する
    expect(html).toContain('い</li>');
    expect(html).not.toContain('すべて表示');
  });

  it('全録に変更がなければ「全録は中断しません」と表示し、すぐに開始できる', () => {
    const html = render(planOf({ recording: 'none' }), none);
    expect(html).toContain('v0.12.0に更新します。全録は中断しません。');
    expect(html).not.toContain('本体のみ更新する');
    expect(startDisabled(html)).toBe(false);
  });

  it('全録に変更があれば、局の数と中断の長さ、2つの選択を表示し、選択するまで開始できない', () => {
    const html = render(planOf({ recording: 'needed' }), none);
    expect(html).toContain('全録を更新すると、8局の録画が数十秒から約85秒中断します。');
    expect(html).toContain('本体のみ更新する（全録は中断しません）');
    expect(html).toContain('全録も更新する（録画が中断します）');
    expect(html).not.toContain('checked=""');
    expect(html).not.toContain('録画が中断することを確認しました');
    expect(startDisabled(html)).toBe(true);
  });

  it('「全録も」を選択すると確認のチェックを表示し、チェックするまで開始できない', () => {
    const plan = planOf({ recording: 'needed' });
    const selected = render(plan, { ...none, choice: 'recording' });
    expect(selected).toContain('録画が中断することを確認しました');
    expect(startDisabled(selected)).toBe(true);
    expect(startDisabled(render(plan, { ...none, choice: 'recording', confirmed: true }))).toBe(
      false,
    );
    expect(startDisabled(render(plan, { ...none, choice: 'body' }))).toBe(false);
  });

  it('空き容量が不足していれば、理由を表示して開始できない', () => {
    const html = render(planOf({ enough: false }), none);
    expect(html).toContain('空きが不足しています');
    expect(startDisabled(html)).toBe(true);
  });

  it('内部用語を表示しない', () => {
    const html = render(planOf({ recording: 'needed', convert: 1, playback: 1 }), {
      ...none,
      choice: 'recording',
    });
    expect(html).not.toMatch(/mirakc|compose|docker|worker|guard|TS|HEVC/);
  });
});
