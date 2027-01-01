import { describe, expect, it } from 'vitest';
import {
  type KeyInput,
  type KeyTargetInfo,
  KEY_SEEK_LONG_SEC,
  KEY_SEEK_SEC,
  KEY_VOLUME_STEP,
  accumulateSeek,
  actionForKey,
  classifyKeyTarget,
  decideKey,
  nextVolume,
  seekFlashText,
  volumeFlashText,
} from './player-keys';

const info = (partial: Partial<KeyTargetInfo>): KeyTargetInfo => ({
  tag: 'DIV',
  type: null,
  editable: false,
  inPopup: false,
  inPlayer: true,
  isVolume: false,
  ...partial,
});

const input = (partial: Partial<KeyInput>): KeyInput => ({
  key: 'ArrowRight',
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  composing: false,
  target: 'player',
  dataBroadcastOpen: false,
  ...partial,
});

describe('actionForKey', () => {
  it('← → は5秒、J Lは10秒の移動', () => {
    expect(actionForKey('ArrowLeft')).toEqual({ kind: 'seek', deltaSec: -KEY_SEEK_SEC });
    expect(actionForKey('ArrowRight')).toEqual({ kind: 'seek', deltaSec: KEY_SEEK_SEC });
    expect(actionForKey('j')).toEqual({ kind: 'seek', deltaSec: -KEY_SEEK_LONG_SEC });
    expect(actionForKey('L')).toEqual({ kind: 'seek', deltaSec: KEY_SEEK_LONG_SEC });
  });

  it('SpaceとKは再生・一時停止', () => {
    expect(actionForKey(' ')).toEqual({ kind: 'togglePlay' });
    expect(actionForKey('k')).toEqual({ kind: 'togglePlay' });
    expect(actionForKey('K')).toEqual({ kind: 'togglePlay' });
  });

  it('↑ ↓ は音量、Mは消音、Fは全画面、Cは字幕', () => {
    expect(actionForKey('ArrowUp')).toEqual({ kind: 'volume', delta: KEY_VOLUME_STEP });
    expect(actionForKey('ArrowDown')).toEqual({ kind: 'volume', delta: -KEY_VOLUME_STEP });
    expect(actionForKey('m')).toEqual({ kind: 'toggleMute' });
    expect(actionForKey('f')).toEqual({ kind: 'toggleFullscreen' });
    expect(actionForKey('c')).toEqual({ kind: 'toggleCaptions' });
    expect(actionForKey('C')).toEqual({ kind: 'toggleCaptions' });
  });

  it('割り当てのないキーはnull', () => {
    expect(actionForKey('a')).toBeNull();
    expect(actionForKey('Enter')).toBeNull();
    expect(actionForKey('Tab')).toBeNull();
  });
});

describe('classifyKeyTarget', () => {
  it('フォーカスがない・bodyはpage', () => {
    expect(classifyKeyTarget(null)).toBe('page');
    expect(classifyKeyTarget(info({ tag: 'BODY', inPlayer: false }))).toBe('page');
  });

  it('文字を入れる欄・選択ボックス・contenteditableはeditable（プレーヤーの中でも）', () => {
    expect(classifyKeyTarget(info({ tag: 'INPUT', type: 'search', inPlayer: false }))).toBe(
      'editable',
    );
    expect(classifyKeyTarget(info({ tag: 'INPUT', type: null }))).toBe('editable');
    expect(classifyKeyTarget(info({ tag: 'TEXTAREA' }))).toBe('editable');
    expect(classifyKeyTarget(info({ tag: 'SELECT' }))).toBe('editable');
    expect(classifyKeyTarget(info({ editable: true }))).toBe('editable');
  });

  it('メニュー・ダイアログの中はpopup', () => {
    expect(classifyKeyTarget(info({ tag: 'BUTTON', inPopup: true }))).toBe('popup');
    expect(classifyKeyTarget(info({ tag: 'BUTTON', inPopup: true, inPlayer: false }))).toBe(
      'popup',
    );
  });

  it('プレーヤーの外の要素はoutside', () => {
    expect(classifyKeyTarget(info({ tag: 'BUTTON', inPlayer: false }))).toBe('outside');
    expect(classifyKeyTarget(info({ tag: 'A', inPlayer: false }))).toBe('outside');
  });

  it('プレーヤーの中：バー、音量、ボタン、そのほか', () => {
    expect(classifyKeyTarget(info({ tag: 'INPUT', type: 'range' }))).toBe('seekbar');
    expect(classifyKeyTarget(info({ tag: 'INPUT', type: 'range', isVolume: true }))).toBe('volume');
    expect(classifyKeyTarget(info({ tag: 'BUTTON' }))).toBe('button');
    expect(classifyKeyTarget(info({ tag: 'DIV' }))).toBe('player');
  });
});

describe('decideKey', () => {
  it('プレーヤーの中・何もフォーカスがないときは割り当てどおり', () => {
    expect(decideKey(input({ target: 'player' }))).toEqual({ kind: 'seek', deltaSec: 5 });
    expect(decideKey(input({ target: 'page', key: 'j' }))).toEqual({ kind: 'seek', deltaSec: -10 });
    expect(decideKey(input({ target: 'seekbar', key: 'ArrowUp' }))).toEqual({
      kind: 'volume',
      delta: KEY_VOLUME_STEP,
    });
  });

  it('入力欄・メニュー・ダイアログ・プレーヤーの外では奪わない', () => {
    for (const target of ['editable', 'popup', 'outside'] as const) {
      expect(decideKey(input({ target }))).toBeNull();
      expect(decideKey(input({ target, key: ' ' }))).toBeNull();
      expect(decideKey(input({ target, key: 'k' }))).toBeNull();
    }
  });

  it('修飾キー付き・変換中は奪わない（ブラウザの ⌘← など）', () => {
    expect(decideKey(input({ metaKey: true }))).toBeNull();
    expect(decideKey(input({ ctrlKey: true, key: 'f' }))).toBeNull();
    expect(decideKey(input({ altKey: true }))).toBeNull();
    expect(decideKey(input({ composing: true, key: ' ' }))).toBeNull();
  });

  it('ボタンの上のSpaceは、そのボタンを押す動きに任せる。矢印やKは効く', () => {
    expect(decideKey(input({ target: 'button', key: ' ' }))).toBeNull();
    expect(decideKey(input({ target: 'button', key: 'k' }))).toEqual({ kind: 'togglePlay' });
    expect(decideKey(input({ target: 'button', key: 'ArrowLeft' }))).toEqual({
      kind: 'seek',
      deltaSec: -5,
    });
  });

  it('音量のつまみの上の矢印は、つまみに任せる', () => {
    expect(decideKey(input({ target: 'volume', key: 'ArrowLeft' }))).toBeNull();
    expect(decideKey(input({ target: 'volume', key: 'ArrowUp' }))).toBeNull();
    expect(decideKey(input({ target: 'volume', key: 'm' }))).toEqual({ kind: 'toggleMute' });
  });

  it('データ放送を開いている間は、矢印を奪わない（文字のキーは効く）', () => {
    expect(decideKey(input({ dataBroadcastOpen: true, key: 'ArrowRight' }))).toBeNull();
    expect(decideKey(input({ dataBroadcastOpen: true, key: 'ArrowUp' }))).toBeNull();
    expect(decideKey(input({ dataBroadcastOpen: true, key: 'k' }))).toEqual({
      kind: 'togglePlay',
    });
  });

  it('割り当てのないキーはnull', () => {
    expect(decideKey(input({ key: 'a' }))).toBeNull();
  });
});

describe('nextVolume', () => {
  it('上げる・下げる。0〜1に収める', () => {
    expect(nextVolume(0.5, false, 0.05)).toBe(0.55);
    expect(nextVolume(0.98, false, 0.05)).toBe(1);
    expect(nextVolume(0.02, false, -0.05)).toBe(0);
  });

  it('消音中は0から数える（つまみの表示と同じ）', () => {
    expect(nextVolume(0.8, true, 0.05)).toBe(0.05);
    expect(nextVolume(0.8, true, -0.05)).toBe(0);
  });

  it('小数の誤差を残さない', () => {
    let v = 0;
    for (let i = 0; i < 7; i += 1) v = nextVolume(v, false, 0.05);
    expect(v).toBe(0.35);
  });
});

describe('印の文字', () => {
  it('移動の印は符号つき', () => {
    expect(seekFlashText(5)).toBe('+5秒');
    expect(seekFlashText(-10)).toBe('−10秒');
    expect(seekFlashText(-15)).toBe('−15秒');
  });

  it('音量の印は百分率', () => {
    expect(volumeFlashText(0.55)).toBe('音量55%');
    expect(volumeFlashText(0)).toBe('音量0%');
  });
});

describe('accumulateSeek', () => {
  it('同じ向きの連打は合計する', () => {
    const first = accumulateSeek(null, 5, 1000, 700);
    expect(first).toEqual({ sec: 5, at: 1000 });
    const second = accumulateSeek(first, 5, 1500, 700);
    expect(second).toEqual({ sec: 10, at: 1500 });
    expect(accumulateSeek(second, 10, 2000, 700)).toEqual({ sec: 20, at: 2000 });
  });

  it('間が空く・向きが変わると今回の分のみ', () => {
    const first = accumulateSeek(null, 5, 1000, 700);
    expect(accumulateSeek(first, 5, 1801, 700)).toEqual({ sec: 5, at: 1801 });
    expect(accumulateSeek(first, -5, 1200, 700)).toEqual({ sec: -5, at: 1200 });
  });
});
