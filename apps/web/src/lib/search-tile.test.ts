import { describe, expect, it } from 'vitest';
import type { SceneHit } from './caption-search';
import type { ProgramListItem } from './programs';
import { cardOverlay, isPlainEnter, listItemOverlay, sceneView } from './search-tile';

const hit = (lineSec: number): SceneHit => ({
  source: 'audio',
  lineSec,
  text: `場面${lineSec}`,
  ranges: [],
});
const hits = (n: number): SceneHit[] => Array.from({ length: n }, (_, i) => hit(i * 10));

describe('カードに重ねる表示', () => {
  it('録画中は録画中、変換中・変換待ちは処理中', () => {
    expect(cardOverlay({ kind: 'recording' })).toBe('recording');
    expect(cardOverlay({ kind: 'converting' })).toBe('processing');
    expect(cardOverlay({ kind: 'queued' })).toBe('processing');
  });

  it('ほかの状態は何も重ねない', () => {
    expect(cardOverlay({ kind: 'converted', mediaId: 1 })).toBeNull();
    expect(cardOverlay({ kind: 'broadcast_only' })).toBeNull();
    expect(cardOverlay({ kind: 'failed_kept' })).toBeNull();
    expect(cardOverlay({ kind: 'upcoming' })).toBeNull();
  });
});

describe('一覧の項目に重ねる表示', () => {
  const converted = { id: 1 } as ProgramListItem['media'][number];
  const dr = (status: string) => ({ status }) as ProgramListItem['broadcast'][number];

  it('変換済みがあれば何も重ねない', () => {
    expect(
      listItemOverlay({ media: [converted], broadcast: [dr('recording')], pending: 'queued' }),
    ).toBeNull();
  });

  it('DRが録画中なら録画中', () => {
    expect(listItemOverlay({ media: [], broadcast: [dr('recording')], pending: null })).toBe(
      'recording',
    );
  });

  it('予約の録画中（recording_file）も録画中', () => {
    expect(listItemOverlay({ media: [], broadcast: [dr('recording_file')], pending: null })).toBe(
      'recording',
    );
  });

  it('DRが録画済みで変換が待ちなら処理中', () => {
    expect(listItemOverlay({ media: [], broadcast: [dr('available')], pending: 'queued' })).toBe(
      'processing',
    );
  });

  it('どれもなければ何も重ねない', () => {
    expect(listItemOverlay({ media: [], broadcast: [dr('available')], pending: null })).toBeNull();
  });
});

describe('場面の開閉', () => {
  it('閉じているときは1つめのみ、残りの数を「ほかN場面を表示」で示す', () => {
    const view = sceneView(hits(10), false);
    expect(view.shown).toHaveLength(1);
    expect(view.shown[0]?.lineSec).toBe(0);
    expect(view.hiddenCount).toBe(9);
    expect(view.toggleLabel).toBe('ほか9場面を表示');
  });

  it('開いているときはすべて、「場面を閉じる」', () => {
    const view = sceneView(hits(10), true);
    expect(view.shown).toHaveLength(10);
    expect(view.hiddenCount).toBe(0);
    expect(view.toggleLabel).toBe('場面を閉じる');
  });

  it('1つ以下なら開閉はない', () => {
    expect(sceneView(hits(1), false).toggleLabel).toBeNull();
    expect(sceneView([], false)).toEqual({ shown: [], hiddenCount: 0, toggleLabel: null });
  });
});

describe('名前の欄のEnter', () => {
  it('日本語入力の確定のEnterは、名前の決定にしない', () => {
    expect(isPlainEnter({ key: 'Enter', isComposing: true, keyCode: 13 })).toBe(false);
    expect(isPlainEnter({ key: 'Enter', isComposing: false, keyCode: 229 })).toBe(false);
  });

  it('確定したあとのEnterは名前の決定', () => {
    expect(isPlainEnter({ key: 'Enter', isComposing: false, keyCode: 13 })).toBe(true);
    expect(isPlainEnter({ key: 'a', isComposing: false, keyCode: 65 })).toBe(false);
  });
});
