import { describe, expect, it } from 'vitest';
import {
  type BmlElementFacts,
  DataCursor,
  DataLineReader,
  REMOTE_BUTTONS,
  bmlFit,
  drawsOverVideo,
  elementDraws,
  isBmlOpen,
  videoRectStyle,
} from './player-bml';

describe('DataLineReader', () => {
  it('行の途中で切れた受信を次につなぎ、壊れた行と形の違う行は飛ばす', () => {
    const reader = new DataLineReader();
    const a = reader.push('{"t":0,"msg":{"type":"pmt"}}\n{"t":1.5,"msg":{"ty');
    expect(a).toEqual([{ t: 0, msg: { type: 'pmt' } }]);
    const b = reader.push('pe":"x"}}\nnot json\n{"t":"2","msg":{}}\n{"t":3}\n');
    expect(b).toEqual([{ t: 1.5, msg: { type: 'x' } }]);
    expect(reader.push(new TextEncoder().encode('{"t":4,"msg":1}\n'))).toEqual([{ t: 4, msg: 1 }]);
  });
});

describe('DataCursor', () => {
  it('位置までの行を順に出し、後ろへ飛んだことを見分け、頭から出し直せる', () => {
    const cursor = new DataCursor();
    for (const t of [0, 0, 2, 5, 9]) cursor.add({ t, msg: t });
    expect(cursor.take(1).map((l) => l.msg)).toEqual([0, 0]);
    expect(cursor.take(1)).toEqual([]);
    expect(cursor.take(6).map((l) => l.msg)).toEqual([2, 5]);
    expect(cursor.emittedUpTo).toBe(5);
    expect(cursor.rewound(4.5)).toBe(false);
    expect(cursor.rewound(3)).toBe(true);
    cursor.reset();
    expect(cursor.emittedUpTo).toBeNull();
    expect(cursor.take(3).map((l) => l.msg)).toEqual([0, 0, 2]);
    expect(cursor.size).toBe(5);
  });
});

describe('videoRectStyle / bmlFit', () => {
  const screen = { width: 960, height: 540 };
  it('16:9の面では幅に合わせて縮め、ずれはない', () => {
    expect(bmlFit(480, 270, screen)).toEqual({ scale: 0.5, x: 0, y: 0 });
    expect(bmlFit(0, 270, screen)).toEqual({ scale: 1, x: 0, y: 0 });
  });
  it('横長の面（全画面のスマホの横向き）では高さに合わせ、左右の中央に置く', () => {
    // 2400×1080（20:9）：高さで2倍、幅は1920で左右に240ずつ空く
    expect(bmlFit(2400, 1080, screen)).toEqual({ scale: 2, x: 240, y: 0 });
  });
  it('縦長の面（全画面の縦向き）では幅に合わせ、上下の中央に置く', () => {
    expect(bmlFit(480, 1000, screen)).toEqual({ scale: 0.5, x: 0, y: 365 });
  });
  it('画面の中の矩形を、置き方に合わせた面のpxにする。画面全体ならnull', () => {
    const fit = { scale: 2, x: 240, y: 0 };
    expect(videoRectStyle({ left: 480, top: 0, right: 960, bottom: 270 }, screen, fit)).toEqual({
      left: '1200.00px',
      top: '0.00px',
      width: '960.00px',
      height: '540.00px',
    });
    expect(videoRectStyle({ left: 0, top: 0, right: 960, bottom: 540 }, screen, fit)).toBeNull();
    expect(videoRectStyle({ left: 10, top: 10, right: 10, bottom: 100 }, screen, fit)).toBeNull();
    expect(
      videoRectStyle({ left: 0, top: 0, right: 100, bottom: 100 }, { width: 0, height: 0 }, fit),
    ).toBeNull();
  });
});

describe('画面の言葉', () => {
  it('リモコンのボタンに内部用語がない', () => {
    for (const button of REMOTE_BUTTONS) {
      expect(button.label).not.toMatch(/BML|TS|PID/);
      expect(button.aria).not.toMatch(/BML|TS|PID/);
    }
  });
});

/** 見えていて大きさのある、何も描かない要素の材料 */
const facts = (patch: Partial<BmlElementFacts>): BmlElementFacts => ({
  tag: 'div',
  type: '',
  data: '',
  visibility: 'visible',
  display: 'block',
  opacity: 1,
  width: 960,
  height: 540,
  backgroundColor: 'rgba(0, 0, 0, 0)',
  backgroundImage: 'none',
  hasText: false,
  ...patch,
});

describe('elementDraws / drawsOverVideo', () => {
  it('字・画像・不透明の背景を描いている要素を数え、映像・地の色・透明・見えない要素は数えない', () => {
    expect(elementDraws(facts({ hasText: true }))).toBe(true);
    expect(elementDraws(facts({ tag: 'img' }))).toBe(true);
    expect(
      elementDraws(facts({ tag: 'object', type: 'image/x-arib-png', data: 'entry.png' })),
    ).toBe(true);
    expect(elementDraws(facts({ backgroundColor: 'rgb(255, 255, 255)' }))).toBe(true);
    expect(elementDraws(facts({ backgroundImage: 'url("blob:x")' }))).toBe(true);
    // 映像の切り抜きの下にある地の色、映像・音声のobject、透明の容れ物
    expect(elementDraws(facts({ tag: 'arib-bg', backgroundColor: 'rgb(0, 0, 0)' }))).toBe(false);
    expect(elementDraws(facts({ tag: 'object', type: 'video/x-arib-mpeg2', data: '/-1' }))).toBe(
      false,
    );
    expect(
      elementDraws(facts({ tag: 'object', type: 'audio/x-arib-mpeg2-aac', data: '/-1' })),
    ).toBe(false);
    expect(elementDraws(facts({}))).toBe(false);
    expect(elementDraws(facts({ backgroundColor: 'transparent' }))).toBe(false);
    expect(elementDraws(facts({ tag: 'object', type: 'image/x-arib-png', data: '' }))).toBe(false);
    // 見えない・大きさがない
    expect(elementDraws(facts({ tag: 'img', visibility: 'hidden' }))).toBe(false);
    expect(elementDraws(facts({ tag: 'img', display: 'none' }))).toBe(false);
    expect(elementDraws(facts({ tag: 'img', opacity: 0 }))).toBe(false);
    expect(elementDraws(facts({ tag: 'img', width: 0 }))).toBe(false);
  });

  it('紅白の文書：何も出ていない間は描いておらず、参加の案内が出たら描いている', () => {
    const full = [
      facts({ tag: 'arib-bg', backgroundColor: 'rgb(0, 0, 0)' }),
      facts({ tag: 'object', type: 'video/x-arib-mpeg2', data: '/-1' }),
      facts({ tag: 'div' }),
      facts({ tag: 'img', visibility: 'hidden', width: 120, height: 300 }),
    ];
    expect(drawsOverVideo(full)).toBe(false);
    const entry = [...full, facts({ tag: 'img', width: 120, height: 300 })];
    expect(drawsOverVideo(entry)).toBe(true);
  });
});

describe('isBmlOpen', () => {
  const base = { visible: true, shrunk: false, drawn: false, opening: false, dismissed: false };
  it('見えていて映像を縮めているか、映像の上に描いていれば開いている', () => {
    expect(isBmlOpen({ ...base, shrunk: true })).toBe(true);
    expect(isBmlOpen({ ...base, drawn: true })).toBe(true);
    expect(isBmlOpen(base)).toBe(false);
    expect(isBmlOpen({ ...base, visible: false, shrunk: true, drawn: true })).toBe(false);
    expect(isBmlOpen({ ...base, shrunk: true, dismissed: true })).toBe(false);
  });

  it('dを渡している途中は、描いているだけでは開いたと見なさない（縮めれば開いた）', () => {
    expect(isBmlOpen({ ...base, drawn: true, opening: true })).toBe(false);
    expect(isBmlOpen({ ...base, shrunk: true, opening: true })).toBe(true);
  });
});
