import { getTableName, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import * as schema from '../db/schema';
import {
  RESET_KEEP_TABLES,
  RESET_TRUNCATE_TABLES,
  type ResetPlan,
  displayWidth,
  formatCount,
  formatResetPlanLines,
  resetPlanSchema,
  sanitizeLabel,
} from './reset';
import { formatBytes } from './bytes';

describe('初期化で消す表', () => {
  const allTables = (Object.values(schema) as unknown[])
    .filter((value): value is PgTable => is(value, PgTable))
    .map((table) => getTableName(table))
    .sort();

  it('スキーマの全表から、残す表（利用者）を引いたものと一致する（表を足したときの漏れを見つける）', () => {
    const expected = allTables.filter(
      (name) => !(RESET_KEEP_TABLES as readonly string[]).includes(name),
    );
    expect([...RESET_TRUNCATE_TABLES].sort()).toEqual(expected);
    expect(allTables).toHaveLength(43);
    expect(RESET_TRUNCATE_TABLES).toHaveLength(41);
  });

  it('残す表は利用者の2表だけ。消す表と重ならない', () => {
    expect([...RESET_KEEP_TABLES]).toEqual(['users', 'user_keywords']);
    for (const name of RESET_KEEP_TABLES) {
      expect((RESET_TRUNCATE_TABLES as readonly string[]).includes(name)).toBe(false);
    }
    expect(new Set(RESET_TRUNCATE_TABLES).size).toBe(RESET_TRUNCATE_TABLES.length);
  });
});

describe('数と大きさの表記', () => {
  it('3桁区切り', () => {
    expect(formatCount(12_345)).toBe('12,345');
    expect(formatCount(0)).toBe('0');
  });
  it('大きさは1000区切りで、10未満は小数1桁（.0は付けない）', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(950)).toBe('950 B');
    expect(formatBytes(1_500_000)).toBe('1.5 MB');
    expect(formatBytes(720e9)).toBe('720 GB');
    expect(formatBytes(4.2e12)).toBe('4.2 TB');
    expect(formatBytes(52e9)).toBe('52 GB');
    expect(formatBytes(4e12)).toBe('4 TB');
  });
  it('表示幅は全角を2桁に数える。制御文字は落とす', () => {
    expect(displayWidth('番組')).toBe(4);
    expect(displayWidth('abc')).toBe(3);
    expect(sanitizeLabel('a\nb\u0000c ')).toBe('a b c');
  });
});

const base: Omit<ResetPlan, 'lines'> = {
  programs: 12_345,
  programsWithRecording: 3_210,
  ringStations: 2,
  ringBytes: 720e9,
  recordingNow: 2,
  convertedFiles: 1_480,
  convertedBytes: 4.2e12,
  keptPrograms: 12,
  keptCopyFiles: 6,
  keptCopyBytes: 52e9,
  keptNames: ['2026-11-08 NHK総合　ニュース7'],
  keptMore: 11,
  timeshiftChannels: 2,
  timeshiftNames: ['NHK総合', 'BS11'],
  channels: 28,
  tunerHosts: 2,
  tuners: 6,
  storages: 3,
  workers: 1,
  qualityRules: 3,
  webhookConfigured: true,
  users: 3,
  backups: 11,
  places: [
    { label: 'ring', path: '/srv/mirune/dr', freeBytes: 1.2e12 },
    { label: 'archive', path: '/srv/mirune/archive', freeBytes: null },
  ],
  unmatched: [],
  unmatchedCount: 0,
};

describe('確認の前に見せる一覧', () => {
  it('件数、容量、残した番組の名前、残るもの、置き場の空きを、ですます調で並べる', () => {
    const text = formatResetPlanLines(base).join('\n');
    expect(text).toContain('12,345件（録画のある番組3,210件）');
    expect(text).toContain('2局分720 GB（録画中の番組2件を含む）');
    expect(text).toContain('1,480本4.2 TB');
    expect(text).toContain('12件（DRのコピー6本52 GB）');
    expect(text).toContain('・2026-11-08 NHK総合　ニュース7');
    expect(text).toContain('・ほか11件');
    expect(text).toContain('2局（NHK総合、BS11）／登録した局28局');
    expect(text).toContain('2台6本、保存先3か所、変換ワーカー1台、番組ごとのルール3件');
    expect(text).toContain('DiscordのWebhookあり（削除されます）');
    expect(text).toContain('3人（残ります）');
    expect(text).toContain('11本（残ります）');
    expect(text).toContain(
      'DR（放送画質） /srv/mirune/dr 空き1.2 TB、変換済み /srv/mirune/archive 空き不明',
    );
    // 内部の用語を出さない
    expect(text).not.toMatch(/\bring\b|mirakc|HEVC|\bTS\b/);
    expect(text).not.toContain('削除しないファイル');
  });

  it('何もないときは「ありません」と出し、残した番組の名前の行を出さない', () => {
    const text = formatResetPlanLines({
      ...base,
      programs: 0,
      programsWithRecording: 0,
      ringStations: 0,
      recordingNow: 0,
      convertedFiles: 0,
      keptPrograms: 0,
      keptNames: [],
      keptMore: 0,
      timeshiftChannels: 0,
      timeshiftNames: [],
      webhookConfigured: false,
    }).join('\n');
    expect(text).toContain('録画データはありません');
    expect(text).toMatch(/変換済みの番組\s+ありません/);
    expect(text).toMatch(/残した番組\s+ありません/);
    expect(text).toContain('なし／登録した局28局');
    expect(text).toContain('設定されていません');
    expect(text).not.toContain('・');
  });

  it('バックアップを削除するときは、直前の1本を除くと言う。形の合わないファイルは理由つきで5件まで', () => {
    const unmatched = Array.from({ length: 7 }, (_, i) => ({
      path: `/srv/mirune/dr/memo${i}.txt`,
      reason: 'name' as const,
    }));
    const text = formatResetPlanLines(
      { ...base, unmatched, unmatchedCount: 7 },
      { purgeBackups: true },
    ).join('\n');
    expect(text).toContain('直前に作成する1本を除いて削除されます');
    expect(text).toContain(
      '7件（Miruneが作成したファイルの名前の形に合わないため、削除せずに残します）',
    );
    expect(text).toContain('/srv/mirune/dr/memo0.txt（名前の形が合わない）');
    expect(text).not.toContain('memo5.txt');
    expect(text).toContain('・ほか2件');
  });

  it('全録する局が6局以上なら、5局までの名前とほかN局', () => {
    const text = formatResetPlanLines({
      ...base,
      timeshiftChannels: 8,
      timeshiftNames: ['A', 'B', 'C', 'D', 'E'],
    }).join('\n');
    expect(text).toContain('8局（A、B、C、D、E、ほか3局）');
  });

  it('見出しの本文は、全角の見出しでも同じ桁から始まる', () => {
    const lines = formatResetPlanLines(base).filter((l) => !l.startsWith('    '));
    const starts = new Set(
      lines.map((line) => {
        const body = /^ {2}(\S+?)( +)(\S.*)$/.exec(line);
        expect(body).not.toBeNull();
        return displayWidth(`  ${body?.[1] ?? ''}${body?.[2] ?? ''}`);
      }),
    );
    expect([...starts]).toEqual([24]);
  });

  it('JSONの形（resetPlanSchema）に収まる', () => {
    const plan = { ...base, lines: formatResetPlanLines(base) };
    expect(resetPlanSchema.parse(JSON.parse(JSON.stringify(plan)))).toEqual(plan);
  });
});
