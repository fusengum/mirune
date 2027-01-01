import { describe, expect, it } from 'vitest';
import { type FrequentSection, flattenFrequent } from './recommendations';

const row = (id: number, name: string, viewedCount = 2, lastDay = 1) => ({
  seriesIds: [id],
  name,
  meta: 'テスト放送',
  playableCount: 3,
  targetProgramId: id * 10,
  alwaysKeep: false,
  viewedCount,
  lastViewedAt: new Date(Date.UTC(2026, 11, lastDay)),
});
const section = (major: number, rows: ReturnType<typeof row>[]): FrequentSection => ({
  major,
  title: 'よく視聴する番組',
  tone: 'none',
  rows,
});

describe('ホームのよく視聴するシリーズ', () => {
  it('視聴した回の多い順（同じなら最後に視聴した新しい順）に1列にし、2つの段に出たシリーズは1回だけ。上限で切る', () => {
    const rows = flattenFrequent(
      [
        section(3, [row(1, 'A', 2, 1), row(2, 'B', 5, 1)]),
        section(7, [row(2, 'B', 5, 1), row(3, 'C', 2, 9), row(4, 'D', 3, 1)]),
      ],
      3,
    );
    expect(rows.map((r) => r.name)).toEqual(['B', 'D', 'C']);
  });
});
