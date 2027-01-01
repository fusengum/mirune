import { describe, expect, it, vi } from 'vitest';
import type { AudioLabel } from '@mirune/shared/domain';
import {
  buildAudioMenu,
  buildResolutionMenu,
  buildSourceMenu,
  buildSpeedMenu,
} from './player-options';

const resolutionInput = {
  variant: 'converted',
  sourceHeight: 1080,
  defaultResolution: '1080p',
  resolution: '1080p',
  defaultSaved: null,
  onSelect: vi.fn(),
  onSaveDefault: vi.fn(),
} as const;

describe('buildResolutionMenu', () => {
  it('解像度がまだ分からない・選べるものが2つに満たないときはnull', () => {
    expect(buildResolutionMenu({ ...resolutionInput, resolution: null })).toBeNull();
    expect(buildResolutionMenu({ ...resolutionInput, sourceHeight: 240 })).toBeNull();
  });

  it('選択肢と、選んでいる解像度を出す。選ぶと始め直しの動きへ渡す', () => {
    const onSelect = vi.fn();
    const menu = buildResolutionMenu({ ...resolutionInput, onSelect });
    expect(menu?.selected).toBe('1080p');
    expect(menu?.items.map((item) => item.value)).toContain('720p');
    menu?.onSelect('720p');
    expect(onSelect).toHaveBeenCalledWith('720p');
  });

  it('解像度でない値は無視する', () => {
    const onSelect = vi.fn();
    buildResolutionMenu({ ...resolutionInput, onSelect })?.onSelect('abc');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('既定と同じ解像度なら、「既定の解像度です。」で押せない', () => {
    const footer = buildResolutionMenu(resolutionInput)?.footer;
    expect(footer).toMatchObject({ label: '既定の解像度です。', disabled: true });
  });

  it('既定と違えば、「この解像度を既定にする」で保存の動きを呼ぶ。保存したあとは押せない', () => {
    const onSaveDefault = vi.fn();
    const menu = buildResolutionMenu({ ...resolutionInput, resolution: '720p', onSaveDefault });
    expect(menu?.footer.label).toBe('この解像度を既定にする');
    menu?.footer.onClick();
    expect(onSaveDefault).toHaveBeenCalledWith('720p');
    const saved = buildResolutionMenu({
      ...resolutionInput,
      resolution: '720p',
      defaultSaved: '720p',
    });
    expect(saved?.footer.disabled).toBe(true);
  });
});

describe('buildSourceMenu', () => {
  const has = { broadcast: true, converted: true };

  it('両方あれば切り替えられ、DRには期限の文を添える', () => {
    const menu = buildSourceMenu({
      variant: 'converted',
      has,
      broadcastHint: 'あと3日でDRは消えます',
      onSelect: vi.fn(),
    });
    expect(menu.label).toBe('変換済み');
    expect(menu.switchable).toBe(true);
    expect(menu.items).toEqual([
      { value: 'broadcast', label: 'DR', hint: 'あと3日でDRは消えます' },
      { value: 'converted', label: '変換済み', hint: null },
    ]);
  });

  it('一部の録画にしかない映像には「一部のみ」を添える（期限の文があれば「・」でつなぐ）', () => {
    const menu = buildSourceMenu({
      variant: 'converted',
      has,
      partial: { broadcast: true, converted: false },
      broadcastHint: 'あと3日で削除',
      onSelect: vi.fn(),
    });
    expect(menu.items).toEqual([
      { value: 'broadcast', label: 'DR', hint: '一部のみ・あと3日で削除' },
      { value: 'converted', label: '変換済み', hint: null },
    ]);
  });

  it('片方だけなら切り替えられず、一覧にもその1つだけ', () => {
    const menu = buildSourceMenu({
      variant: 'converted',
      has: { broadcast: false, converted: true },
      broadcastHint: null,
      onSelect: vi.fn(),
    });
    expect(menu.switchable).toBe(false);
    expect(menu.items.map((item) => item.value)).toEqual(['converted']);
  });

  it('知らない値は無視する', () => {
    const onSelect = vi.fn();
    const menu = buildSourceMenu({ variant: 'broadcast', has, broadcastHint: null, onSelect });
    menu.onSelect('other');
    menu.onSelect('converted');
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('converted');
  });
});

describe('buildAudioMenu', () => {
  const audios: AudioLabel[] = [
    {
      kind: 'stereo',
      mode: 'ステレオ',
      main: true,
      languages: ['日本語'],
      samplingRate: null,
      text: 'ステレオ（日本語）',
    },
  ];

  it('選べる音声が2つに満たなければnull', () => {
    expect(
      buildAudioMenu({ audios, audioCount: 1, audio: { index: 0 }, onSelect: vi.fn() }),
    ).toBeNull();
  });

  it('音声のESが2本あれば、主音声と副音声を選べる。同じものを選んでも動かさない', () => {
    const onSelect = vi.fn();
    const menu = buildAudioMenu({
      audios,
      audioCount: 2,
      audio: { index: 0 },
      onSelect,
    });
    expect(menu?.shortLabel).toBe('音声');
    expect(menu?.items).toHaveLength(2);
    menu?.onSelect('es0');
    expect(onSelect).not.toHaveBeenCalled();
    menu?.onSelect('es1');
    expect(onSelect).toHaveBeenCalledWith({ index: 1 });
  });
});

describe('buildSpeedMenu', () => {
  it('選んでいる速さを文字で持ち、選ぶと数で渡す', () => {
    const onSelect = vi.fn();
    const menu = buildSpeedMenu(1.5, onSelect);
    expect(menu.selected).toBe('1.5');
    menu.onSelect('2');
    expect(onSelect).toHaveBeenCalledWith(2);
  });
});
