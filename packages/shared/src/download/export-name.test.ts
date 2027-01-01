import { describe, expect, it } from 'vitest';
import { exportRelPath, withDuplicateNumber } from './export-name';

const base = {
  layout: 'series' as const,
  seriesName: 'ドラマ',
  channelName: '放送局',
  programName: '第1話',
  startAt: new Date('2026-12-08T12:00:00Z'),
  broadcast: false,
};
const bytes = (text: string) => new TextEncoder().encode(text).length;

describe('exportRelPath', () => {
  it('3つの形', () => {
    expect(exportRelPath(base)).toBe('ドラマ/2026-12-08 21-00 放送局 第1話.ts');
    expect(exportRelPath({ ...base, layout: 'channel' })).toBe(
      '放送局/ドラマ/2026-12-08 21-00 第1話.ts',
    );
    expect(exportRelPath({ ...base, layout: 'flat' })).toBe('2026-12-08 21-00 放送局 第1話.ts');
  });

  it('DRは末尾に[DR]、シリーズのない番組は単発の番組', () => {
    expect(exportRelPath({ ...base, seriesName: null, broadcast: true })).toBe(
      '単発の番組/2026-12-08 21-00 放送局 第1話 [DR].ts',
    );
  });

  it('使用できない文字は全角にし、区切りで外へ出ない', () => {
    expect(exportRelPath({ ...base, seriesName: '../a', programName: 'x/y:z?' })).toBe(
      '／a/2026-12-08 21-00 放送局 x／y：z？.ts',
    );
  });

  it('Windowsの予約名のフォルダーは先頭に_を付ける', () => {
    expect(exportRelPath({ ...base, seriesName: 'CON' })).toMatch(/^_CON\//);
    expect(exportRelPath({ ...base, seriesName: 'nul.txt' })).toMatch(/^_nul\.txt\//);
    expect(exportRelPath({ ...base, seriesName: 'CONTACT' })).toMatch(/^CONTACT\//);
  });

  it('フォルダーとファイル名は、番号と拡張子を足しても200バイトまで', () => {
    const long = 'あ'.repeat(200);
    const path = exportRelPath({
      ...base,
      layout: 'channel',
      channelName: long,
      seriesName: long,
      programName: long,
      broadcast: true,
    });
    const [channel = '', series = '', file = ''] = withDuplicateNumber(path, 99).split('/');
    expect(bytes(channel)).toBeLessThanOrEqual(40);
    expect(bytes(series)).toBeLessThanOrEqual(200);
    expect(bytes(file.replace('.ts', '-thumb.jpg'))).toBeLessThanOrEqual(200);
    expect(file.endsWith(' [DR] (99).ts')).toBe(true);
  });

  it('空の名前', () => {
    expect(exportRelPath({ ...base, channelName: '', programName: '...', seriesName: ' ' })).toBe(
      '無題/2026-12-08 21-00 局不明 無題.ts',
    );
  });

  it('重なりの番号は拡張子の前', () => {
    expect(withDuplicateNumber('a/b.ts', 1)).toBe('a/b.ts');
    expect(withDuplicateNumber('a/b.ts', 2)).toBe('a/b (2).ts');
  });
});
