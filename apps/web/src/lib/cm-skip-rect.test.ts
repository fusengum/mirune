import { checkLogoRect } from '@mirune/shared/domain';
import { describe, expect, it } from 'vitest';
import {
  RECT_UNIFORM_SPREAD,
  anchorOf,
  clampZoom,
  fitRect,
  isHandle,
  isRectBorderUniform,
  lumaOfRgba,
  moveRect,
  nudgeHandle,
  nudgeRect,
  percentToRect,
  pointToCoded,
  previewStyle,
  rectAround,
  rectFromPoints,
  rectPercent,
  scrollShift,
} from './cm-skip-rect';

/** 地デジの多くは1440×1080で、16:9（1920×1080）に引き伸ばして出す */
const GR = { width: 1440, height: 1080 };
const GR_DISPLAY = { width: 1920, height: 1080 };
const BS = { width: 1920, height: 1080 };
/** 画面の上の絵（16:9、横960） */
const BOX = { left: 100, top: 50, width: 960, height: 540 };

describe('画面の座標から符号化の画素へ', () => {
  it('絵の中の割合に、符号化の幅と高さを掛ける（1440×1080は横が0.75倍）', () => {
    // 画面の横480pxは絵の半分 → 符号化の720
    expect(pointToCoded(100 + 480, 50 + 270, BOX, GR)).toEqual({ x: 720, y: 540 });
    // 画面の横96pxは表示の192px、符号化の144px
    expect(pointToCoded(100 + 96, 50, BOX, GR)).toEqual({ x: 144, y: 0 });
    expect(pointToCoded(100 + 96, 50, BOX, BS)).toEqual({ x: 192, y: 0 });
  });

  it('絵の外は端に寄せる', () => {
    expect(pointToCoded(0, 0, BOX, GR)).toEqual({ x: 0, y: 0 });
    expect(pointToCoded(5000, 5000, BOX, GR)).toEqual({ x: 1440, y: 1080 });
  });

  it('拡大して絵が大きくなっても、同じ場所は同じ画素になる', () => {
    const zoomed = { left: -860, top: -490, width: 3840, height: 2160 };
    const a = pointToCoded(100 + 480, 50 + 270, BOX, GR);
    const b = pointToCoded(-860 + 1920, -490 + 1080, zoomed, GR);
    expect(b).toEqual(a);
  });
});

describe('範囲を作る・動かす', () => {
  it('2つの点を囲み、偶数に丸める（向きはどちらからでもよい）', () => {
    const rect = rectFromPoints({ x: 1301, y: 61 }, { x: 1150.6, y: 121 }, GR);
    expect(rect).toEqual({ x: 1150, y: 62, w: 150, h: 60 });
    expect((rect.x % 2) + (rect.y % 2) + (rect.w % 2) + (rect.h % 2)).toBe(0);
    expect(checkLogoRect(rect, GR)).toBeNull();
  });

  it('映像の端から2画素の内側に収め、決まり（outside）に外れない', () => {
    const rect = rectFromPoints({ x: 0, y: 0 }, { x: 100, y: 40 }, GR);
    expect(rect).toEqual({ x: 2, y: 2, w: 98, h: 38 });
    expect(checkLogoRect(rect, GR)).toBeNull();
    const corner = rectFromPoints({ x: 1300, y: 1000 }, { x: 1440, y: 1080 }, GR);
    expect(corner.x + corner.w).toBeLessThanOrEqual(1438);
    expect(corner.y + corner.h).toBeLessThanOrEqual(1078);
    expect(checkLogoRect(corner, GR)).toBeNull();
  });

  it('小さすぎる・大きすぎる範囲は丸めたまま返し、理由は決まりの関数が出す', () => {
    expect(checkLogoRect(rectFromPoints({ x: 10, y: 10 }, { x: 20, y: 20 }, GR), GR)).toBe(
      'too_small',
    );
    expect(checkLogoRect(rectFromPoints({ x: 10, y: 10 }, { x: 600, y: 100 }, GR), GR)).toBe(
      'too_large',
    );
  });

  it('動かしても大きさは変えず、映像の外に出さない', () => {
    const rect = { x: 1200, y: 60, w: 160, h: 80 };
    expect(moveRect(rect, 31, -21, GR)).toEqual({ x: 1232, y: 40, w: 160, h: 80 });
    expect(moveRect(rect, 500, -500, GR)).toEqual({ x: 1278, y: 2, w: 160, h: 80 });
  });

  it('範囲は偶数のまま（fitRectは奇数を丸める）', () => {
    expect(fitRect({ x: 101, y: 33, w: 151, h: 61 }, GR)).toEqual({ x: 102, y: 34, w: 152, h: 62 });
  });
});

describe('矢印キー', () => {
  const rect = { x: 1200, y: 60, w: 160, h: 80 };
  it('2画素ずつ、Shiftで10画素動かす', () => {
    const none = { shift: false, alt: false };
    expect(nudgeRect(rect, 'ArrowRight', none, GR)).toEqual({ ...rect, x: 1202 });
    expect(nudgeRect(rect, 'ArrowUp', none, GR)).toEqual({ ...rect, y: 58 });
    expect(nudgeRect(rect, 'ArrowLeft', { shift: true, alt: false }, GR)).toEqual({
      ...rect,
      x: 1190,
    });
  });

  it('Altで幅（左右）と高さ（上下）を変える', () => {
    expect(nudgeRect(rect, 'ArrowRight', { shift: false, alt: true }, GR)).toEqual({
      ...rect,
      w: 162,
    });
    expect(nudgeRect(rect, 'ArrowUp', { shift: true, alt: true }, GR)).toEqual({ ...rect, h: 70 });
  });

  it('端では止まる', () => {
    const edge = { x: 2, y: 2, w: 100, h: 40 };
    expect(nudgeRect(edge, 'ArrowLeft', { shift: true, alt: false }, GR)).toEqual(edge);
  });
});

describe('描くときの値', () => {
  it('範囲を絵の上の割合にする', () => {
    expect(rectPercent({ x: 720, y: 270, w: 144, h: 108 }, GR)).toEqual({
      left: 50,
      top: 25,
      width: 10,
      height: 10,
    });
  });

  it('見本：表示の比率で、上限は表示の画素の4倍', () => {
    const style = previewStyle({ x: 1200, y: 60, w: 150, h: 80 }, GR, GR_DISPLAY);
    // 符号化の150は表示の200
    expect(style.aspectRatio).toBe('200 / 80');
    expect(style.maxWidth).toBe(800);
    expect(style.backgroundSize).toBe('960% 1350%');
    expect(style.backgroundPosition).toBe(`${(1200 / 1290) * 100}% ${(60 / 1000) * 100}%`);
  });
});

describe('絵の中の割合（react-image-cropの値）から符号化の画素へ', () => {
  /** 符号化の範囲を割合にする（画面が渡す向き） */
  const percentOf = (rect: { x: number; y: number; w: number; h: number }) => {
    const p = rectPercent(rect, GR);
    return { x: p.left, y: p.top, width: p.width, height: p.height };
  };

  it('割合に符号化の幅と高さを掛け、偶数に丸める（1440×1080でも表示の比率は関係しない）', () => {
    expect(percentToRect({ x: 50, y: 25, width: 10, height: 10 }, GR, null)).toEqual({
      x: 720,
      y: 270,
      w: 144,
      h: 108,
    });
    const rect = percentToRect({ x: 92.31, y: 4.4, width: 4.2, height: 3.75 }, GR, null);
    expect(rect).toEqual({ x: 1330, y: 48, w: 60, h: 40 });
    expect(checkLogoRect(rect, GR)).toBeNull();
  });

  it('割合に直して戻しても、同じ範囲になる', () => {
    const rect = { x: 1326, y: 44, w: 68, h: 48 };
    expect(percentToRect(percentOf(rect), GR, rect)).toEqual(rect);
    expect(percentToRect(percentOf(rect), GR, null)).toEqual(rect);
  });

  it('動かしているとき（大きさが同じ）は、大きさを変えずに位置だけを丸める', () => {
    const rect = { x: 1326, y: 44, w: 68, h: 48 };
    const moved = { ...percentOf(rect), x: ((1326 + 0.99) / 1440) * 100 };
    // 左の辺と右の辺を別々に丸めると、幅が2画素変わることがある（1326.99→1326、1394.99→1396）
    expect(percentToRect(moved, GR, rect)).toEqual({ ...rect, x: 1326 });
    expect(percentToRect({ ...moved, x: ((1326 + 1.2) / 1440) * 100 }, GR, rect)).toEqual({
      ...rect,
      x: 1328,
    });
  });

  it('つまみを引いているとき、反対側の辺は丸めで動かない', () => {
    const rect = { x: 1326, y: 44, w: 68, h: 48 };
    // 左の辺を、右の辺（1394）を残して1309.3〜1312.9へ引く
    for (const left of [1309.3, 1310.2, 1311.1, 1312.9]) {
      const next = percentToRect(
        { ...percentOf(rect), x: (left / 1440) * 100, width: ((1394 - left) / 1440) * 100 },
        GR,
        rect,
      );
      expect(next.x + next.w).toBe(1394);
      expect(next.x % 2).toBe(0);
    }
  });

  it('映像の端から2画素の内側に収める', () => {
    expect(percentToRect({ x: 0, y: 0, width: 10, height: 10 }, GR, null)).toEqual({
      x: 2,
      y: 2,
      w: 142,
      h: 106,
    });
    const rect = percentToRect({ x: 90, y: 90, width: 10, height: 10 }, GR, null);
    expect(rect.x + rect.w).toBe(1438);
    expect(rect.y + rect.h).toBe(1078);
  });
});

describe('つまみに合わせた矢印キー', () => {
  const rect = { x: 1200, y: 60, w: 160, h: 80 };
  const none = { shift: false };

  it('そのつまみの辺だけを2画素（Shiftで10画素）動かす', () => {
    expect(nudgeHandle(rect, 'w', 'ArrowLeft', none, GR)).toEqual({ ...rect, x: 1198, w: 162 });
    expect(nudgeHandle(rect, 'e', 'ArrowLeft', none, GR)).toEqual({ ...rect, w: 158 });
    expect(nudgeHandle(rect, 'n', 'ArrowDown', { shift: true }, GR)).toEqual({
      ...rect,
      y: 70,
      h: 70,
    });
    expect(nudgeHandle(rect, 'se', 'ArrowRight', none, GR)).toEqual({ ...rect, w: 162 });
    expect(nudgeHandle(rect, 'se', 'ArrowDown', none, GR)).toEqual({ ...rect, h: 82 });
  });

  it('辺のつまみは、向きの違うキーでは動かない', () => {
    expect(nudgeHandle(rect, 'w', 'ArrowUp', none, GR)).toEqual(rect);
    expect(nudgeHandle(rect, 's', 'ArrowLeft', none, GR)).toEqual(rect);
  });

  it('反対側の辺は越えない', () => {
    const thin = { x: 1200, y: 60, w: 4, h: 80 };
    expect(nudgeHandle(thin, 'w', 'ArrowRight', { shift: true }, GR)).toEqual({
      ...thin,
      x: 1204,
      w: 0,
    });
  });

  it('つまみの名前を見分ける', () => {
    expect(isHandle('nw')).toBe(true);
    expect(isHandle('s')).toBe(true);
    expect(isHandle(undefined)).toBe(false);
    expect(isHandle('inside')).toBe(false);
  });
});

describe('拡大', () => {
  it('1倍から8倍に収める', () => {
    expect(clampZoom(0.4)).toBe(1);
    expect(clampZoom(3.3)).toBe(3.3);
    expect(clampZoom(20)).toBe(8);
  });

  it('拡大しても、覚えた場所が同じ画面の位置に来るように送る', () => {
    // 絵の右上のあたり（割合0.9、0.1）を指で押さえて、2倍から4倍にする
    const before = { left: 100 - 800, top: 50 - 20, width: 1920, height: 1080 };
    const finger = { x: before.left + 0.9 * before.width, y: before.top + 0.1 * before.height };
    const anchor = anchorOf(finger.x, finger.y, before);
    expect(anchor.x).toBeCloseTo(0.9);
    expect(anchor.y).toBeCloseTo(0.1);
    // 幅を広げた直後（スクロールはまだ同じ）。絵の左上は同じ場所で、大きさが倍になる
    const after = { ...before, width: 3840, height: 2160 };
    const shift = scrollShift(anchor, after, finger);
    expect(shift.x).toBeCloseTo(0.9 * 1920);
    expect(shift.y).toBeCloseTo(0.1 * 1080);
    // 足したあとの絵の位置では、指の下に同じ場所がある
    const scrolled = { ...after, left: after.left - shift.x, top: after.top - shift.y };
    const again = anchorOf(finger.x, finger.y, scrolled);
    expect(again.x).toBeCloseTo(0.9);
    expect(again.y).toBeCloseTo(0.1);
  });

  it('絵の外を押さえたときは、絵の端を覚える', () => {
    expect(anchorOf(0, 0, BOX)).toEqual({ x: 0, y: 0 });
    expect(anchorOf(9999, 9999, BOX)).toEqual({ x: 1, y: 1 });
  });
});

describe('押した場所に置く範囲（タッチ）', () => {
  it('見えている広さの3割で、押した場所を真ん中にする', () => {
    // 8倍：見えているのは横180・縦135画素
    const rect = rectAround({ x: 1360, y: 68 }, { width: 180, height: 135 }, GR);
    expect(rect).toEqual({ x: 1334, y: 48, w: 54, h: 40 });
    expect(checkLogoRect(rect, GR)).toBeNull();
  });

  it('1倍でも決まりの大きさ（320×200）を超えない。映像の外にも出ない', () => {
    const rect = rectAround({ x: 1400, y: 30 }, { width: 1440, height: 1080 }, GR);
    expect(rect).toEqual({ x: 1118, y: 2, w: 320, h: 200 });
    expect(checkLogoRect(rect, GR)).toBeNull();
  });

  it('見えている広さがとても狭くても、決まりの小ささ（16）を下回らない', () => {
    const rect = rectAround({ x: 700, y: 500 }, { width: 30, height: 20 }, GR);
    expect(rect.w).toBe(16);
    expect(rect.h).toBe(16);
  });
});

describe('範囲の周りが無地か（cm-detection.md §4.19の3）', () => {
  /** 合成の場面：4:3の番組を左右の黒い帯（輝度16）つきで1920×1080に置き、中を明るさの変わる絵にする */
  function pillarbox(size: { width: number; height: number }, bar: number): Uint8Array {
    const luma = new Uint8Array(size.width * size.height);
    for (let y = 0; y < size.height; y += 1) {
      for (let x = 0; x < size.width; x += 1) {
        const inside = x >= bar && x < size.width - bar;
        luma[y * size.width + x] = inside ? (x * 7 + y * 3) % 200 : 16;
      }
    }
    return luma;
  }
  // BS11の範囲（1740,18,144×68）は、右の黒い帯（1680〜1919）の上
  const BS11_RECT = { x: 1740, y: 18, w: 144, h: 68 };

  it('黒い帯の上の範囲は無地、絵の上の範囲は無地でない', () => {
    const luma = pillarbox(BS, 240);
    expect(isRectBorderUniform(luma, BS, BS, BS11_RECT)).toBe(true);
    expect(isRectBorderUniform(luma, BS, BS, { x: 1500, y: 18, w: 144, h: 68 })).toBe(false);
  });

  it('JPEGのにじみで枠の数画素が外れても、無地とみなす', () => {
    const luma = pillarbox(BS, 240);
    // ロゴの縁のにじみ：枠の上の辺の3画素だけ明るい
    for (const x of [1760, 1761, 1762]) luma[17 * BS.width + x] = 90;
    expect(isRectBorderUniform(luma, BS, BS, BS11_RECT)).toBe(true);
  });

  it('画像が符号化の大きさと違えば、割合で直す（1440×1080の放送を半分の画像で見る）', () => {
    const image = { width: 720, height: 540 };
    const luma = pillarbox(image, 90);
    expect(isRectBorderUniform(luma, image, GR, { x: 1300, y: 30, w: 88, h: 78 })).toBe(true);
    expect(isRectBorderUniform(luma, image, GR, { x: 600, y: 30, w: 88, h: 78 })).toBe(false);
  });

  it('枠が画像の外にかかれば、無地としない', () => {
    const luma = pillarbox(BS, 240);
    expect(isRectBorderUniform(luma, BS, BS, { x: 0, y: 0, w: 64, h: 32 })).toBe(false);
  });

  it('RGBAから輝度を作る', () => {
    const rgba = new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255, 16, 16, 16, 255]);
    expect(Array.from(lumaOfRgba(rgba))).toEqual([255, 0, 16]);
    expect(RECT_UNIFORM_SPREAD).toBe(12);
  });
});
