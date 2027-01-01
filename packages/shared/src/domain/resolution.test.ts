import { describe, expect, it } from 'vitest';
import {
  availableResolutions,
  clampResolution,
  isNativeResolution,
  nativeResolution,
  pickResolution,
  resolutionHeight,
  resolutions,
  scaledSize,
  sourceHeightOf,
} from './resolution';

describe('availableResolutions（元の映像の高さ以下）', () => {
  it('地デジ・BS（元が1080）は1080p・720p・480p', () => {
    expect(availableResolutions(1080)).toEqual(['1080p', '720p', '480p']);
  });

  it('元が低い映像（720・480や480未満）でも、選択肢は空にならない', () => {
    expect(availableResolutions(720)).toEqual(['720p', '480p']);
    expect(availableResolutions(480)).toEqual(['480p']);
    expect(availableResolutions(360)).toEqual(['480p']);
  });
});

describe('clampResolution（既定の解像度を元の映像に丸める）', () => {
  it('元より高い既定は、元の解像度に丸める', () => {
    expect(clampResolution('1080p', 720)).toBe('720p');
    expect(clampResolution('1080p', 480)).toBe('480p');
    expect(clampResolution('1080p', 360)).toBe('480p');
  });

  it('元以下ならそのまま', () => {
    expect(clampResolution('720p', 1080)).toBe('720p');
    expect(clampResolution('480p', 1080)).toBe('480p');
    expect(clampResolution('1080p', 1080)).toBe('1080p');
  });
});

describe('元の解像度（変換せずに流す）', () => {
  it('元の映像の最も高い選択肢が元の解像度', () => {
    expect(nativeResolution(1080)).toBe('1080p');
    expect(isNativeResolution('1080p', 1080)).toBe(true);
    expect(isNativeResolution('720p', 1080)).toBe(false);
  });
});

describe('scaledSize', () => {
  it('元の解像度は変換しない（null）', () => {
    expect(scaledSize('1080p', 1080)).toBeNull();
  });

  it('低い解像度は16:9の大きさ', () => {
    expect(scaledSize('720p', 1080)).toEqual({ width: 1280, height: 720 });
    expect(scaledSize('480p', 1080)).toEqual({ width: 854, height: 480 });
  });
});

describe('sourceHeightOf（番組情報の映像の解像度から）', () => {
  it('1080i・720pなどから高さを読む。読めなければ1080', () => {
    expect(sourceHeightOf('1080i')).toBe(1080);
    expect(sourceHeightOf('720p')).toBe(720);
    expect(sourceHeightOf('480i')).toBe(480);
    expect(sourceHeightOf(null)).toBe(1080);
    expect(sourceHeightOf('abc')).toBe(1080);
    expect(sourceHeightOf('99999p')).toBe(1080);
  });

  it('高さは解像度の定義と食い違わない', () => {
    for (const r of resolutions) expect(resolutionHeight(r)).toBe(Number.parseInt(r, 10));
  });
});

describe('pickResolution（既定の解像度を、選べるものに丸める）', () => {
  const hd = availableResolutions(1080);

  it('既定が選べるならそのまま。低ければそのまま低く', () => {
    expect(pickResolution('1080p', hd)).toBe('1080p');
    expect(pickResolution('720p', hd)).toBe('720p');
    expect(pickResolution('480p', hd)).toBe('480p');
  });

  it('元がSD（480）なら、どの既定も480p', () => {
    const sd = availableResolutions(480);
    expect(pickResolution('1080p', sd)).toBe('480p');
  });
});
