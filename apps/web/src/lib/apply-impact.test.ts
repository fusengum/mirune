import { describe, expect, it } from 'vitest';
import { type ApplyImpact, appliesImmediately } from './apply-impact';
import {
  APPLY_IMMEDIATE_TEXT,
  NO_RESTART_TEXT,
  applyConfirmText,
  applyLeadText,
  applyNowOptionText,
  interruptedNoteText,
} from './settings-messages';

const base: ApplyImpact = {
  shards: true,
  restartsTimeshift: true,
  restartsReserve: false,
  interrupted: [],
  pendingTimeshift: false,
};
const at = new Date('2026-11-11T19:00:00Z'); // 04:00 JST

describe('appliesImmediately（途切れる局がなければすぐ反映）', () => {
  it('チューナーごとの全録で、途切れる局がなく、予約・視聴も変わらず、反映待ちの全録の版がなければすぐ反映', () => {
    expect(appliesImmediately(base)).toBe(true);
  });
  it.each([
    ['1つのmirakcの全録', { shards: false }],
    ['途切れる局がある', { interrupted: ['日テレ１'] }],
    ['予約・視聴の設定が変わる', { restartsReserve: true }],
    ['反映待ちの全録の版がある', { pendingTimeshift: true }],
    ['全録の設定が変わらない', { restartsTimeshift: false }],
  ])('%sなら、すぐには反映しない（時刻を選ばせる）', (_label, patch) => {
    expect(appliesImmediately({ ...base, ...patch })).toBe(false);
  });
});

describe('applyConfirmText（保存の確認の文）', () => {
  it('1つのmirakcの全録では、すべての局が途切れる文', () => {
    const single = { ...base, shards: false, interrupted: ['日テレ１'] };
    expect(applyConfirmText(single, 'now', null)).toContain(
      'すべての局の全録と予約録画が途切れます',
    );
    expect(applyConfirmText(single, 'maintenance', at)).toContain(
      'その時刻に、すべての局の全録と予約録画が',
    );
  });

  it('途切れる局がなければ、すぐ反映する文。全録も予約・視聴も変わらなければ、変わらない文', () => {
    expect(applyConfirmText(base, 'maintenance', at)).toBe(APPLY_IMMEDIATE_TEXT);
    expect(applyConfirmText({ ...base, restartsTimeshift: false }, 'now', null)).toBe(
      NO_RESTART_TEXT,
    );
  });

  it('チューナーごとの全録では、途切れる局の名前だけを出す（今すぐ・メンテナンス時刻）', () => {
    const impact = { ...base, interrupted: ['日テレ１', 'ＢＳ１１イレブン'] };
    const now = applyConfirmText(impact, 'now', null);
    expect(now).toBe(
      '反映のあいだ、日テレ１、ＢＳ１１イレブンの全録が、数秒から約85秒途切れます。ほかの局の全録は途切れません。',
    );
    const later = applyConfirmText(impact, 'maintenance', at);
    expect(later).toContain('に反映します。その時刻に、日テレ１、ＢＳ１１イレブンの全録が');
    expect(later).not.toContain('すべての局');
  });

  it('予約・視聴の設定が変わるとき、反映待ちの全録の版があるときは、それも添える', () => {
    expect(
      applyConfirmText({ ...base, interrupted: ['日テレ１'], restartsReserve: true }, 'now', null),
    ).toContain('予約録画も途切れます（予約・視聴の設定が変わるため）');
    const reserveOnly = applyConfirmText({ ...base, restartsReserve: true }, 'now', null);
    expect(reserveOnly).toContain('全録は途切れません。予約録画が途切れます');
    expect(applyConfirmText({ ...base, pendingTimeshift: true }, 'now', null)).toContain(
      '反映待ちの全録の設定も、あわせて反映します',
    );
  });

  it('予約・視聴の設定が変わるとき、重なる予約録画の時刻を出す（重ならなければ時刻のない文）', () => {
    const t0 = Date.now();
    const w = (startMs: number, recording = false) => ({
      startAt: new Date(t0 + startMs).toISOString(),
      endAt: new Date(t0 + startMs + 3_600_000).toISOString(),
      recording,
    });
    const impact = { ...base, restartsReserve: true };
    const soon = applyConfirmText({ ...impact, reserveWindows: [w(600_000)] }, 'now', null);
    expect(soon).toMatch(
      /\d+\/\d+（.）\d\d:\d\dからの予約録画と重なるため、録画が終わってから反映します。/,
    );
    expect(soon).not.toContain('予約録画が途切れます');
    const rec = applyConfirmText({ ...impact, reserveWindows: [w(-600_000, true)] }, 'now', null);
    expect(rec).toContain('からの予約録画を録画中のため、録画が終わってから反映します。');
    // 予約の時間を調べて重ならなければ、途切れる予約録画はないので言わない
    const far = applyConfirmText({ ...impact, reserveWindows: [w(5 * 3_600_000)] }, 'now', null);
    expect(far).toBe('全録は途切れません。');
    expect(applyConfirmText({ ...impact, reserveWindows: [] }, 'now', null)).toBe(
      '全録は途切れません。',
    );
    // メンテナンス時刻に始まる予約。単一のmirakcでも、末尾の確認の前に入る
    const night = new Date(t0 + 5 * 3_600_000);
    const later = applyConfirmText(
      { ...impact, shards: false, reserveWindows: [w(5 * 3_600_000 + 60_000)] },
      'maintenance',
      night,
    );
    expect(later).toContain(
      'からの予約録画と重なるため、録画が終わってから反映します。よろしいですか？',
    );
    expect(later).not.toContain('録画中');
  });

  it('途切れる局が6局以上なら、5局を挙げてほかの数をまとめる', () => {
    const names = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
    expect(applyConfirmText({ ...base, interrupted: names }, 'now', null)).toContain(
      'A、B、C、D、Eほか2局の全録が',
    );
  });

  it('保存の前の説明と、「今すぐ」の選択肢も、全録の形で変える', () => {
    expect(interruptedNoteText({ ...base, interrupted: ['日テレ１'] })).toBe(
      '反映すると、日テレ１の全録が、数秒から約85秒途切れます。ほかの局の全録は途切れません。',
    );
    expect(applyLeadText(true, '04:00')).toBe(
      '保存すると、録画が途切れにくい午前4時に反映します。途切れない変更はすぐに反映し、途切れる局は保存の前に表示します。',
    );
    expect(applyLeadText(false, '04:00')).toBe(
      '保存すると、録画が途切れにくい午前4時に反映します。途切れる長さは保存の前に表示します。',
    );
    expect(applyNowOptionText(false)).toContain('すべての局の録画が途切れます');
    expect(applyNowOptionText(true)).not.toContain('すべての局');
  });
});
