import { describe, expect, it } from 'vitest';
import { sectionsMatchFile, sectionsMetaPath } from './sections';
import { isStoryboardFileName } from './storyboard';

const section = (startByte: number, endByte: number) => ({
  startByte,
  endByte,
  startSec: 0,
  durationSec: 1,
  width: 720,
  height: 480,
  dar: '16:9' as const,
});

describe('区間の一覧', () => {
  it('実体の隣の名前で、実体と一緒に消す対象になる', () => {
    expect(sectionsMetaPath('/a/b/x.ts')).toBe('/a/b/x.sections.json');
    expect(isStoryboardFileName('/a/b/x.ts', 'x.sections.json')).toBe(true);
    expect(isStoryboardFileName('/a/b/x.ts', 'y.sections.json')).toBe(false);
  });

  it('先頭から隙間なく並び、最後がファイルの大きさと同じときだけ合う', () => {
    expect(sectionsMatchFile([section(0, 100), section(100, 250)], 250)).toBe(true);
    expect(sectionsMatchFile([section(0, 100), section(120, 250)], 250)).toBe(false);
    expect(sectionsMatchFile([section(0, 100), section(100, 250)], 300)).toBe(false);
    expect(sectionsMatchFile([section(10, 100)], 100)).toBe(false);
  });
});
