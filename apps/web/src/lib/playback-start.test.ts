import { describe, expect, it } from 'vitest';
import { chooseResolution, resolutionOptions } from './playback-start';

const hd = { sourceHeight: 1080 } as const;
const sd = { sourceHeight: 480 } as const;

describe('resolutionOptions', () => {
  it('地デジ・BS：1080p・720p・480p', () => {
    expect(resolutionOptions(hd)).toEqual(['1080p', '720p', '480p']);
  });
});

describe('chooseResolution（既定の解像度を元の映像に合わせて丸める）', () => {
  it('既定が選べる：そのまま', () => {
    expect(chooseResolution(hd, '720p')).toBe('720p');
    expect(chooseResolution(hd, '1080p')).toBe('1080p');
  });

  it('既定が元の映像より高い：元の解像度になる', () => {
    expect(chooseResolution(sd, '1080p')).toBe('480p');
  });
});
