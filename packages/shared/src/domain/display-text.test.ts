import { describe, expect, it } from 'vitest';
import { displayText } from './display-text';

describe('displayText', () => {
  it('全角の英数字を半角にする', () => {
    expect(displayText('ＢＳ１１イレブン')).toBe('BS11イレブン');
    expect(displayText('ＮＨＫ総合１・東京')).toBe('NHK総合1・東京');
  });

  it('半角の英数字にはさまれた全角の空白と記号も半角にする', () => {
    expect(displayText('Ｃｈｉｌｌ　ｏｕｔ')).toBe('Chill out');
    expect(displayText('ＢＳ－ＴＢＳ')).toBe('BS-TBS');
    expect(displayText('Ｊ：ＣＯＭ')).toBe('J:COM');
  });

  it('日本語の文字と、日本語のそばの全角の記号と空白は変えない', () => {
    expect(displayText('ニュース　天気')).toBe('ニュース　天気');
    expect(displayText('すごい！　本当？')).toBe('すごい！　本当？');
    expect(displayText('第５話　旅立ち')).toBe('第5話　旅立ち');
  });

  it('囲み文字を角かっこの文字にする（地デジの「[字]」と同じ形）', () => {
    expect(displayText('\u{1F211}\u{1F214}ドラマ')).toBe('[字][二]ドラマ');
    expect(displayText('\u{1F19E}紀行')).toBe('[4K]紀行');
    expect(displayText('\u{1F14A}映画\u{1F221}')).toBe('[HV]映画[終]');
    expect(displayText('\u{1F21E}\u{1F21F}')).toBe('[再][新]');
  });

  it('すでに角かっこの印と、丸で囲んだ数字は変えない', () => {
    expect(displayText('[字]ニュース①')).toBe('[字]ニュース①');
  });

  it('空の文字列はそのまま', () => {
    expect(displayText('')).toBe('');
  });
});
