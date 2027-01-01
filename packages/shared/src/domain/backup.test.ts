import { describe, expect, it } from 'vitest';
import {
  backupFileName,
  isBackupName,
  isBackupPartialName,
  isBackupStale,
  parseBackupName,
  planBackupRotation,
} from './backup';

/** 日本時間の日時からUTCのDate */
const jst = (y: number, mo: number, d: number, h = 3, mi = 30, s = 0): Date =>
  new Date(Date.UTC(y, mo - 1, d, h, mi, s) - 9 * 3_600_000);

describe('バックアップの名前', () => {
  it('日本時間の日時で作り、読み戻せる', () => {
    const at = jst(2026, 11, 8, 3, 30, 5);
    const name = backupFileName(at);
    expect(name).toBe('mirune-20261108-033005.dump');
    expect(parseBackupName(name)).toEqual({ kind: 'regular', at });
    const before = backupFileName(at, 'before_restore');
    expect(before).toBe('mirune-before-restore-20261108-033005.dump');
    expect(parseBackupName(before)).toEqual({ kind: 'before_restore', at });
    const reset = backupFileName(at, 'before_reset');
    expect(reset).toBe('mirune-before-reset-20261108-033005.dump');
    expect(parseBackupName(reset)).toEqual({ kind: 'before_reset', at });
    expect(isBackupName(reset)).toBe(true);
    expect(isBackupPartialName(`${reset}.partial`)).toBe(true);
  });

  it('日本時間の日付がUTCと違う時間帯（0時台）でも日本時間で書く', () => {
    expect(backupFileName(jst(2026, 1, 1, 0, 5, 0))).toBe('mirune-20260101-000500.dump');
  });

  it.each([
    'mirune-20261108-033005.dump.partial',
    'mirune-20261108-033005.sql',
    'mirune-20261301-033005.dump',
    'mirune-20260230-033005.dump',
    'mirune-20261108-253005.dump',
    '../mirune-20261108-033005.dump',
    'mirune-20261108-033005.dump/..',
    'notes.txt',
    '',
  ])('%jはバックアップの名前ではない', (name) => {
    expect(parseBackupName(name)).toBeNull();
    expect(isBackupName(name)).toBe(false);
  });

  it('書きかけの名前を見分ける', () => {
    expect(isBackupPartialName('mirune-20261108-033005.dump.partial')).toBe(true);
    expect(isBackupPartialName('mirune-20261108-033005.dump')).toBe(false);
    expect(isBackupPartialName('other.partial')).toBe(false);
  });
});

describe('世代の整理', () => {
  const names = (list: Date[]) => list.map((at) => ({ name: backupFileName(at) }));
  const options = { daily: 7, weekly: 4 };

  it('毎日1本、60日続けたとき、直近7日と、今週より前の4週の最後の1本を残す', () => {
    // 2026-11-08（日）に整理する。毎日03:30に60日分
    const now = jst(2026, 11, 8, 3, 40);
    const days: Date[] = [];
    for (let i = 0; i < 60; i += 1) days.push(jst(2026, 11, 8 - i, 3, 30));
    const plan = planBackupRotation(names(days), now, options);
    const keptDates = plan.keep.map((n) => n.slice(7, 15)).sort();
    // 日ごと：11/2〜11/8。週ごと（月曜始まり）：10/26〜11/1の最後は11/1、10/19〜25は10/25、10/12〜18は10/18、10/5〜11は10/11
    expect(keptDates).toEqual([
      '20261011',
      '20261018',
      '20261025',
      '20261101',
      '20261102',
      '20261103',
      '20261104',
      '20261105',
      '20261106',
      '20261107',
      '20261108',
    ]);
    expect(plan.keep).toHaveLength(11);
    expect(plan.remove).toHaveLength(49);
  });

  it('同じ日に複数あれば最後の1本だけが日ごとの世代になる', () => {
    const now = jst(2026, 11, 8, 12);
    const list = [
      jst(2026, 11, 8, 3, 30),
      jst(2026, 11, 8, 9, 0), // 管理コマンドで取った
      jst(2026, 11, 7, 3, 30),
    ];
    const plan = planBackupRotation(names(list), now, options);
    expect(plan.keep).toContain(backupFileName(jst(2026, 11, 8, 9, 0)));
    expect(plan.keep).toContain(backupFileName(jst(2026, 11, 7, 3, 30)));
    expect(plan.remove).toEqual([backupFileName(jst(2026, 11, 8, 3, 30))]);
  });

  it('取れなかった日があっても、バックアップのある日を数える', () => {
    const now = jst(2026, 11, 8, 4);
    const list = [jst(2026, 11, 8), jst(2026, 11, 5), jst(2026, 11, 1), jst(2026, 10, 20)];
    const plan = planBackupRotation(names(list), now, { daily: 2, weekly: 0 });
    expect(plan.keep.sort()).toEqual(
      [backupFileName(jst(2026, 11, 8)), backupFileName(jst(2026, 11, 5))].sort(),
    );
    expect(plan.remove).toHaveLength(2);
  });

  it('一番新しい1本は、どんな設定でも消さない', () => {
    const now = jst(2026, 11, 8, 4);
    const list = [jst(2026, 11, 8), jst(2026, 11, 7)];
    const plan = planBackupRotation(names(list), now, { daily: 0, weekly: 0 });
    expect(plan.keep).toEqual([backupFileName(jst(2026, 11, 8))]);
    expect(plan.remove).toEqual([backupFileName(jst(2026, 11, 7))]);
  });

  it('週の境目は月曜0時（日本時間）。日曜の深夜と月曜の未明は別の週', () => {
    const now = jst(2026, 11, 20, 4);
    const sunday = jst(2026, 11, 8, 23, 50); // 日曜
    const monday = jst(2026, 11, 9, 0, 10); // 月曜（次の週）
    const plan = planBackupRotation(names([sunday, monday]), now, { daily: 1, weekly: 4 });
    // 日ごとは何も当たらず（新しい日は11/9のみ）、週ごとに両方の週の最後が残る
    expect(plan.keep.sort()).toEqual([backupFileName(sunday), backupFileName(monday)].sort());
  });

  it('戻す直前に控えたものは別枠で、新しい方から3本', () => {
    const now = jst(2026, 11, 8, 4);
    const regular = [jst(2026, 11, 8)];
    const before = [1, 2, 3, 4, 5].map((i) => jst(2026, 11, i, 10, 0));
    const plan = planBackupRotation(
      [...names(regular), ...before.map((at) => ({ name: backupFileName(at, 'before_restore') }))],
      now,
      options,
    );
    expect(plan.remove).toEqual([
      backupFileName(before[1]!, 'before_restore'),
      backupFileName(before[0]!, 'before_restore'),
    ]);
    expect(plan.keep).toContain(backupFileName(regular[0]!));
  });

  it('初期化の直前に取ったものも別枠で、新しい方から3本（戻す直前とは数えを分ける）', () => {
    const now = jst(2026, 11, 8, 4);
    const resets = [1, 2, 3, 4].map((i) => jst(2026, 11, i, 11, 0));
    const restores = [1, 2].map((i) => jst(2026, 11, i, 10, 0));
    const plan = planBackupRotation(
      [
        ...names([jst(2026, 11, 8)]),
        ...resets.map((at) => ({ name: backupFileName(at, 'before_reset') })),
        ...restores.map((at) => ({ name: backupFileName(at, 'before_restore') })),
      ],
      now,
      options,
    );
    expect(plan.remove).toEqual([backupFileName(resets[0]!, 'before_reset')]);
    expect(plan.keep).toContain(backupFileName(restores[0]!, 'before_restore'));
    expect(plan.keep).toContain(backupFileName(restores[1]!, 'before_restore'));
  });

  it('形に合わない名前（ほかのファイル、書きかけ）は残す側にも消す側にも入れない', () => {
    const now = jst(2026, 11, 8, 4);
    const plan = planBackupRotation(
      [
        { name: backupFileName(jst(2026, 11, 8)) },
        { name: 'README.txt' },
        { name: 'mirune-20261107-033000.dump.partial' },
        { name: 'mirune-20261107-033000.dump.bak' },
      ],
      now,
      options,
    );
    expect(plan.remove).toEqual([]);
    expect(plan.keep).toEqual([backupFileName(jst(2026, 11, 8))]);
  });

  it('空の一覧は何もしない', () => {
    expect(planBackupRotation([], jst(2026, 11, 8), options)).toEqual({ keep: [], remove: [] });
  });
});

describe('isBackupStale', () => {
  const now = jst(2026, 11, 8, 12);
  it('バックアップがなければ古い。26時間以内なら新しい', () => {
    expect(isBackupStale(null, now)).toBe(true);
    expect(isBackupStale(jst(2026, 11, 7, 12), now)).toBe(false);
    expect(isBackupStale(jst(2026, 11, 7, 9), now)).toBe(true);
  });
});
