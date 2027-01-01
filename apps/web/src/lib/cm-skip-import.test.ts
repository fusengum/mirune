import { describe, expect, it } from 'vitest';
import {
  PICTURE_GAP,
  blendLogoPixel,
  overlayLogo,
  renderLogoPicture,
  rgbToYcc,
  yccToRgb,
  zoomArea,
} from './cm-skip-import';

/** 架空のロゴ：w × hで、(1,1) の画素だけ白（輝度235）・不透明度500 */
function logo(w = 3, h = 2) {
  const pixels = new Int16Array(w * h * 6);
  pixels.set([500, 4096, 500, 0, 500, 0], (1 * w + 1) * 6);
  return { x: 10, y: 4, w, h, pixels };
}

describe('ロゴのデータを画面で描く', () => {
  it('RGBとY・Cb・Crは行き来できる', () => {
    const samples: [number, number, number][] = [
      [0, 0, 0],
      [255, 255, 255],
      [200, 40, 90],
    ];
    for (const [r, g, b] of samples) {
      expect(yccToRgb(...rgbToYcc(r, g, b))).toEqual([r, g, b]);
    }
    expect(rgbToYcc(255, 255, 255).map(Math.round)).toEqual([235, 128, 128]);
  });

  it('不透明度0の画素は背景のまま、不透明度0.5なら背景とロゴの色の真ん中', () => {
    const { pixels } = logo();
    expect(blendLogoPixel([16, 128, 128], pixels, 0)).toEqual([16, 128, 128]);
    const [y, cb, cr] = blendLogoPixel([16, 128, 128], pixels, 4);
    expect(y).toBeCloseTo((16 + 235) / 2, 5);
    expect([cb, cr]).toEqual([128, 128]);
  });

  it('ロゴの絵は灰色・黒・白の背景を横に並べる', () => {
    const picture = renderLogoPicture(logo());
    expect([picture.width, picture.height]).toEqual([3 * 3 + PICTURE_GAP * 2, 2]);
    // 黒の背景（2つ目）の左上は黒、ロゴの画素は灰色に近い
    const at = (x: number, y: number) =>
      Array.from(
        picture.data.subarray((y * picture.width + x) * 4, (y * picture.width + x) * 4 + 4),
      );
    expect(at(3 + PICTURE_GAP, 0)).toEqual([0, 0, 0, 255]);
    const mid = at(3 + PICTURE_GAP + 1, 1);
    expect(mid[0]).toBeGreaterThan(120);
    expect(mid[0]).toBeLessThan(135);
    // 区切りは濃い灰色
    expect(at(3, 0)).toEqual([64, 64, 64, 255]);
  });

  it('場面の上の位置にのみ重ね、はみ出す分は描かない', () => {
    const image = { width: 12, height: 6, data: new Uint8ClampedArray(12 * 6 * 4) };
    const target = logo();
    overlayLogo(image, target);
    const lit: number[] = [];
    for (let i = 0; i < 12 * 6; i += 1) if ((image.data[i * 4] ?? 0) > 0) lit.push(i);
    expect(lit).toEqual([(4 + 1) * 12 + 10 + 1]);
    // 右下にはみ出すロゴでも壊れない
    overlayLogo(image, { ...target, x: 11, y: 5 });
  });

  it('拡大する範囲はロゴの周りに余白を付け、場面に収める', () => {
    expect(zoomArea({ x: 1300, y: 60, w: 100, h: 40 }, { width: 1440, height: 1080 })).toEqual({
      x: 1250,
      y: 40,
      w: 190,
      h: 80,
    });
    expect(zoomArea({ x: 4, y: 2, w: 20, h: 10 }, { width: 1440, height: 1080 })).toEqual({
      x: 0,
      y: 0,
      w: 40,
      h: 28,
    });
  });
});
