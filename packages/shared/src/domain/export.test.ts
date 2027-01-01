import { describe, expect, it } from 'vitest';
import {
  EXPORT_PRIORITY_NO_EXPIRY,
  type ExportContent,
  type ExportNoticeInput,
  type ExportRecording,
  exportPriority,
  judgeExportCheck,
  judgeExportNotices,
  planExports,
} from './export';

const DR = 1;
const CONVERTED = 2;

const recording = (
  broadcast: string | null,
  converted: string | null,
  options: { kept?: boolean; willCopy?: boolean; skipped?: boolean } = {},
): ExportRecording => ({
  kept: options.kept ?? true,
  broadcast:
    broadcast === null ? null : { id: DR, status: broadcast, willCopy: options.willCopy ?? false },
  converted: converted === null ? null : { id: CONVERTED, status: converted },
  convertSkipped: options.skipped ?? false,
});

const plan = (content: ExportContent, fallback: boolean, input: ExportRecording) =>
  planExports({ scope: 'all', content, fallback }, input);
const none = { export: [], skip: [] };
const out = (...ids: number[]) => ({ export: ids, skip: [] });

describe('planExports', () => {
  it('keptは残した番組のみ。allは残していない番組も', () => {
    const input = recording(null, 'ready', { kept: false });
    expect(planExports({ scope: 'kept', content: 'converted', fallback: true }, input)).toEqual(
      none,
    );
    expect(planExports({ scope: 'all', content: 'converted', fallback: true }, input)).toEqual(
      out(CONVERTED),
    );
  });

  it.each([
    ['converted', 'copied', 'ready', {}, out(CONVERTED)],
    ['broadcast', 'copied', 'ready', {}, out(DR)],
    ['broadcast', 'recorded', null, {}, out(DR)],
    ['both', 'copied', 'ready', {}, out(CONVERTED, DR)],
    // 変換が済むのを待つ
    ['converted', 'copied', 'encoding', {}, none],
    ['converted', 'available', null, {}, none],
    ['both', 'copied', 'queued', {}, out(DR)],
    // 残すコピーを待つ
    ['broadcast', 'available', 'ready', { willCopy: true }, none],
    ['broadcast', 'recording', null, {}, none],
    // 変換の対象でない、変換に失敗した：DRで代える
    ['converted', 'copied', null, { skipped: true }, out(DR)],
    ['converted', 'copied', 'failed', {}, out(DR)],
    ['converted', 'copied', 'cancelled', {}, out(DR)],
    ['converted', 'available', 'failed', { willCopy: true }, none],
    // 変換して残す方式の、残していない番組のDRは保存先にないので、変換済みで代える
    ['broadcast', 'available', 'ready', { kept: false }, out(CONVERTED)],
    ['broadcast', 'available', 'encoding', { kept: false }, none],
    // DRが上書きされた
    ['broadcast', 'overwritten', 'ready', {}, out(CONVERTED)],
    ['both', 'overwritten', 'ready', {}, out(CONVERTED)],
  ] as const)('%s・DR=%s・変換済み=%s %o', (content, dr, converted, options, expected) => {
    expect(plan(content, true, recording(dr, converted, options))).toEqual(expected);
  });

  it('代えない設定では、もうできない番組は「映像がない」にする', () => {
    expect(plan('broadcast', false, recording('overwritten', 'ready'))).toEqual({
      export: [],
      skip: [DR],
    });
    expect(plan('converted', false, recording('copied', null, { skipped: true }))).toEqual({
      export: [],
      skip: [DR],
    });
  });

  it('どちらももうできないときは、代える設定でも「映像がない」にする', () => {
    expect(plan('converted', true, recording('overwritten', 'failed'))).toEqual({
      export: [],
      skip: [CONVERTED],
    });
    expect(plan('both', true, recording('overwritten', 'failed')).export).toEqual([]);
  });
});

describe('exportPriority', () => {
  it('期限の早い順で、期限のないものはそのあと', () => {
    const early = exportPriority(new Date('2026-12-30T00:00:00Z'));
    const late = exportPriority(new Date('2027-01-30T00:00:00Z'));
    expect(early).toBeGreaterThanOrEqual(1);
    expect(early).toBeLessThan(late);
    expect(late).toBeLessThan(exportPriority(null));
    expect(exportPriority(null)).toBe(EXPORT_PRIORITY_NO_EXPIRY);
    expect(EXPORT_PRIORITY_NO_EXPIRY).toBeLessThan(2 ** 21);
  });
});

describe('judgeExportCheck', () => {
  const file = (id: number, foundBytes: number | null, source: 'ready' | 'wait' | 'gone') => ({
    id,
    sizeBytes: 10,
    foundBytes,
    source,
  });

  it('ある・ない・大きさ違いと、元の有無で分ける', () => {
    expect(
      judgeExportCheck([
        file(1, 10, 'ready'),
        file(2, null, 'ready'),
        file(3, 4, 'ready'),
        file(4, null, 'gone'),
        file(5, 4, 'gone'),
        file(6, null, 'wait'),
        file(7, 10, 'gone'),
      ]),
    ).toEqual({ missing: 5, suspect: false, present: [1, 7], recopy: [2, 3], lost: [4, 5] });
  });

  it('半分を超え、かつ10本以上が見つからなければ、どの行も変えない', () => {
    const files = (missing: number, present: number) =>
      Array.from({ length: missing + present }, (_, i) =>
        file(i, i < missing ? null : 10, 'ready'),
      );
    expect(judgeExportCheck(files(10, 9))).toMatchObject({
      suspect: true,
      missing: 10,
      present: [],
      recopy: [],
      lost: [],
    });
    expect(judgeExportCheck(files(10, 10)).suspect).toBe(false);
    expect(judgeExportCheck(files(9, 0)).suspect).toBe(false);
  });
});

describe('judgeExportNotices', () => {
  const HOUR = 3_600_000;
  const NOW = new Date('2026-12-29T12:00:00Z');
  const ago = (hours: number) => new Date(NOW.getTime() - hours * HOUR);
  const input = (over: Partial<ExportNoticeInput> = {}): ExportNoticeInput => ({
    state: 'ok',
    stateSince: ago(100),
    missingNotifiedAt: null,
    fullNotifiedAt: null,
    failedNotifiedAt: null,
    failedCount: 0,
    missingNotifyHours: 24,
    now: NOW,
    ...over,
  });
  const none = { missing: false, recovered: false, full: false, failed: false };

  it('正常で失敗もなければ、何も出さない', () => {
    expect(judgeExportNotices(input())).toEqual(none);
  });

  it('見つからない状態は、設定の時間続いたら1回のみ', () => {
    expect(judgeExportNotices(input({ state: 'missing', stateSince: ago(23) })).missing).toBe(
      false,
    );
    expect(judgeExportNotices(input({ state: 'missing', stateSince: ago(24) })).missing).toBe(true);
    expect(
      judgeExportNotices(
        input({ state: 'missing', stateSince: ago(30), missingNotifiedAt: ago(6) }),
      ).missing,
    ).toBe(false);
    // 前の回の通知が残っていても、新しく見つからなくなった回は通知する
    expect(
      judgeExportNotices(
        input({ state: 'missing', stateSince: ago(30), missingNotifiedAt: ago(40) }),
      ),
    ).toEqual({ ...none, missing: true });
    expect(
      judgeExportNotices(input({ state: 'missing', stateSince: ago(30), missingNotifyHours: 48 }))
        .missing,
    ).toBe(false);
  });

  it('通知したあとで見つかれば戻ったことを出す。通知する前に戻ったなら出さない', () => {
    expect(judgeExportNotices(input({ missingNotifiedAt: ago(3) }))).toEqual({
      ...none,
      recovered: true,
    });
    expect(
      judgeExportNotices(input({ state: 'full', stateSince: ago(1), missingNotifiedAt: ago(3) }))
        .recovered,
    ).toBe(true);
    expect(
      judgeExportNotices(input({ state: 'missing', missingNotifiedAt: ago(3) })).recovered,
    ).toBe(false);
  });

  it('空きの不足は1回。24時間のうちに不足になり直しても出さない', () => {
    expect(judgeExportNotices(input({ state: 'full', stateSince: ago(0) })).full).toBe(true);
    expect(
      judgeExportNotices(input({ state: 'full', stateSince: ago(5), fullNotifiedAt: ago(5) })).full,
    ).toBe(false);
    // 続いている間は、24時間たっても繰り返さない
    expect(
      judgeExportNotices(input({ state: 'full', stateSince: ago(50), fullNotifiedAt: ago(50) }))
        .full,
    ).toBe(false);
    // 空いてからまた不足になった：前の通知から24時間たつまでは出さない
    expect(
      judgeExportNotices(input({ state: 'full', stateSince: ago(1), fullNotifiedAt: ago(10) }))
        .full,
    ).toBe(false);
    expect(
      judgeExportNotices(input({ state: 'full', stateSince: ago(1), fullNotifiedAt: ago(25) }))
        .full,
    ).toBe(true);
    expect(judgeExportNotices(input({ state: 'full', stateSince: null })).full).toBe(false);
  });

  it('失敗は、失敗の行があるときに24時間に1回', () => {
    expect(judgeExportNotices(input({ failedCount: 2 })).failed).toBe(true);
    expect(judgeExportNotices(input({ failedCount: 2, failedNotifiedAt: ago(23) })).failed).toBe(
      false,
    );
    expect(judgeExportNotices(input({ failedCount: 2, failedNotifiedAt: ago(24) })).failed).toBe(
      true,
    );
    expect(judgeExportNotices(input({ failedCount: 0, failedNotifiedAt: ago(48) })).failed).toBe(
      false,
    );
    // 見つからない間も、前からある失敗は知らせる
    expect(judgeExportNotices(input({ state: 'missing', failedCount: 1 })).failed).toBe(true);
  });
});
