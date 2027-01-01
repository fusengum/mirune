import { describe, expect, it } from 'vitest';
import {
  type OverlapSegment,
  audioStartOffsetMs,
  bigrams,
  countSignificantChars,
  dropCaptionOverlaps,
  originDiffMs,
} from './transcript-overlap';

/* 字幕と文字起こしの重なりの決まり（docs/design/transcript-search.md §6の6、§7.4）。読みは、ひらがなを直接渡す */

const seg = (startMs: number, endMs: number, text: string, yomi = text): OverlapSegment => ({
  startMs,
  endMs,
  text,
  yomi,
});

describe('字幕の行が出ている長さ', () => {
  it('次の行の始まりまで。字幕の行が詰まっていれば、離れた区間は重ならない', () => {
    const captions = [
      { startMs: 0, yomi: 'あいうえお' },
      { startMs: 4000, yomi: 'かきくけこ' },
    ];
    // 最初の行は4000までしか出ていない。8000 − 3000 = 5000 で届かない
    expect(dropCaptionOverlaps([seg(8000, 9000, 'あいうえお')], captions, 0).dropped).toBe(0);
    // 2行目と同じ語なら、2行目の終わり（10秒後）の前後3秒まで重なる
    expect(dropCaptionOverlaps([seg(9000, 10000, 'かきくけこ')], captions, 0).dropped).toBe(1);
  });

  it('次の行が遠くても、最長10秒。最後の行も10秒', () => {
    const captions = [
      { startMs: 0, yomi: 'あいうえお' },
      { startMs: 60_000, yomi: 'かきくけこ' },
    ];
    // 10秒の終わり＋3秒まで重なる（12秒始まりは、前3秒で9秒に届く）
    expect(dropCaptionOverlaps([seg(12_000, 13_000, 'あいうえお')], captions, 0).dropped).toBe(1);
    // 13秒始まりは、前3秒が10秒ちょうどで、出ている間（0〜10秒）に入らない
    expect(dropCaptionOverlaps([seg(13_000, 14_000, 'あいうえお')], captions, 0).dropped).toBe(0);
    // 最後の行：10秒
    expect(dropCaptionOverlaps([seg(72_000, 73_000, 'かきくけこ')], captions, 0).dropped).toBe(1);
    expect(dropCaptionOverlaps([seg(73_000, 74_000, 'かきくけこ')], captions, 0).dropped).toBe(0);
  });
});

describe('区間の前後3秒', () => {
  it('区間の終わりの3秒あとに始まる字幕まで比べる', () => {
    const captions = [{ startMs: 10_000, yomi: 'あいうえお' }];
    // 終わりが7000 → 3秒あとの10000は、字幕の始まりちょうどなので重ならない
    expect(dropCaptionOverlaps([seg(5000, 7000, 'あいうえお')], captions, 0).dropped).toBe(0);
    expect(dropCaptionOverlaps([seg(5000, 7001, 'あいうえお')], captions, 0).dropped).toBe(1);
  });
});

describe('読みの2-gramの割合', () => {
  const caption = (yomi: string) => [{ startMs: 0, yomi }];
  const run = (own: string, cap: string) =>
    dropCaptionOverlaps([seg(0, 1000, own)], caption(cap), 0);

  it('0.5以上は捨て、0.5未満は残す（境は捨てる側）', () => {
    // 区間の2-gram：あい・いう・うえ・えお（4個）
    expect(run('あいうえお', 'あいうえ').dropped).toBe(1); // 3/4
    expect(run('あいうえお', 'あいう').dropped).toBe(1); // 2/4
    expect(run('あいうえお', 'あい').dropped).toBe(0); // 1/4
    expect(run('あいうえお', 'かきくけこ').kept).toHaveLength(1);
  });

  it('字幕がなければ、4文字以上の区間は残る', () => {
    const result = dropCaptionOverlaps([seg(0, 1000, 'あいうえお')], [], 0);
    expect(result).toMatchObject({ dropped: 0, tooShort: 0 });
    expect(result.kept).toHaveLength(1);
  });

  it('近くの複数の字幕の2-gramを合わせて比べる', () => {
    // 区間の2-gram：あい・いう・うえ・えお・おか（5個）。1行ずつでは2/5で残るが、合わせれば4/5
    const first = { startMs: 0, yomi: 'あいう' };
    const second = { startMs: 2000, yomi: 'えおか' };
    const own = seg(0, 3000, 'あいうえおか');
    expect(dropCaptionOverlaps([own], [first], 0).dropped).toBe(0);
    expect(dropCaptionOverlaps([own], [second], 0).dropped).toBe(0);
    expect(dropCaptionOverlaps([own], [first, second], 0).dropped).toBe(1);
  });
});

describe('4文字未満', () => {
  it('記号と空白を除いて4文字未満の区間は、字幕と重ならなくても入れない', () => {
    const result = dropCaptionOverlaps(
      [seg(0, 1000, 'あ、い う！'), seg(2000, 3000, 'あ、い う え！')],
      [],
      0,
    );
    expect(result.tooShort).toBe(1);
    expect(result.kept.map((s) => s.text)).toEqual(['あ、い う え！']);
    expect(countSignificantChars('ABC 123')).toBe(6);
    expect(bigrams('あ、い う').size).toBe(2);
  });
});

describe('原点の差', () => {
  it('音声の原点が字幕より後なら、音声の時刻に差を足して字幕の時刻にする', () => {
    const diff = originDiffMs(900_000, 900_000 + 90 * 5000);
    expect(diff).toBe(5000);
    const captions = [{ startMs: 20_000, yomi: 'あいうえお' }];
    // 音声の15秒は、字幕の20秒。重なる
    expect(dropCaptionOverlaps([seg(15_000, 16_000, 'あいうえお')], captions, diff).dropped).toBe(
      1,
    );
    // 差を直さなければ、離れていて残る
    expect(dropCaptionOverlaps([seg(15_000, 16_000, 'あいうえお')], captions, 0).dropped).toBe(0);
  });

  it('PTSの折り返し（33ビット）をまたいでも、符号つきの小さな差になる', () => {
    expect(originDiffMs(2 ** 33 - 90, 90)).toBe(2);
    expect(originDiffMs(90, 2 ** 33 - 90)).toBe(-2);
  });

  it('音声の頭が映像の頭より早ければ、行の時刻は負の側にずれる', () => {
    expect(audioStartOffsetMs(900_000 - 90 * 700, 900_000)).toBe(-700);
    expect(audioStartOffsetMs(900_000, 900_000)).toBe(0);
  });
});
