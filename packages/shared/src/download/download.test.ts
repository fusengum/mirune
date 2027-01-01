import { parse as parseContentDisposition } from 'content-disposition';
import { describe, expect, it } from 'vitest';
import {
  FILE_NAME_MAX_BYTES,
  contentDisposition,
  decideRange,
  downloadEtag,
  downloadFileName,
  downloadRequestSchema,
  jstDateStamp,
  parseRange,
  sanitizeFileNamePart,
  truncateUtf8,
} from './index';

describe('parseRange', () => {
  it.each([
    ['bytes=0-3', { start: 0, end: 3 }],
    ['bytes=4-', { start: 4, end: 9 }],
    ['bytes=-3', { start: 7, end: 9 }],
    ['bytes=5-100', { start: 5, end: 9 }],
  ])('%s', (header, expected) => {
    expect(parseRange(header, 10)).toEqual(expected);
  });

  it.each(['bytes=10-', 'bytes=5-2', 'bytes=0-1,3-4', 'items=0-1', 'bytes=-', 'bytes=-0'])(
    '%sは読めない',
    (header) => {
      expect(parseRange(header, 10)).toBeNull();
    },
  );
});

describe('decideRange（切り出しの範囲）', () => {
  const etag = downloadEtag(7, 1000);
  const base = { ifRange: null, etag, size: 1000 };

  it('Rangeがなければ全体', () => {
    expect(decideRange({ ...base, range: null })).toEqual({ status: 200, start: 0, end: 999 });
  });

  it('再開（bytes=N-）はNから末尾まで', () => {
    expect(decideRange({ ...base, range: 'bytes=400-' })).toEqual({
      status: 206,
      start: 400,
      end: 999,
    });
  });

  it('If-Rangeが一致すればRangeを使い、一致しなければ全体を返す（中身が変わっていたら続きを渡さない）', () => {
    expect(decideRange({ ...base, range: 'bytes=400-', ifRange: etag })).toMatchObject({
      status: 206,
      start: 400,
    });
    expect(decideRange({ ...base, range: 'bytes=400-', ifRange: '"mirune-7-999"' })).toEqual({
      status: 200,
      start: 0,
      end: 999,
    });
    // 日時の形のIf-Rangeは、ETagを出しているので一致しない扱い
    expect(
      decideRange({ ...base, range: 'bytes=400-', ifRange: 'Wed, 21 Oct 2015 07:28:00 GMT' }),
    ).toMatchObject({ status: 200 });
  });

  it('範囲の外は416。読めない書き方（単位違い、複数の範囲）は無視して全体', () => {
    expect(decideRange({ ...base, range: 'bytes=1000-' })).toEqual({ status: 416 });
    expect(decideRange({ ...base, range: 'bytes=-0' })).toEqual({ status: 416 });
    expect(decideRange({ ...base, range: 'items=0-1' })).toMatchObject({ status: 200 });
    expect(decideRange({ ...base, range: 'bytes=0-1,5-6' })).toMatchObject({ status: 200 });
  });

  it('大きさが0なら416', () => {
    expect(decideRange({ ...base, size: 0, range: null })).toEqual({ status: 416 });
  });

  it('接尾辞の範囲は末尾から数える', () => {
    expect(decideRange({ ...base, range: 'bytes=-100' })).toEqual({
      status: 206,
      start: 900,
      end: 999,
    });
  });
});

describe('downloadFileName', () => {
  const startAt = new Date('2026-11-07T10:30:00Z'); // 日本時間11/7 19:30

  it('放送日_局_番組名.ts。放送日は日本時間', () => {
    expect(downloadFileName({ startAt, channelName: 'NHK総合', programName: 'ニュース7' })).toBe(
      '20261107_NHK総合_ニュース7.ts',
    );
    // UTCでは前日でも、日本時間の日付にする
    expect(jstDateStamp(new Date('2026-11-06T16:00:00Z'))).toBe('20261107');
    expect(jstDateStamp(new Date('2026-11-06T14:59:59Z'))).toBe('20261106');
  });

  it('ファイル名に使えない文字は全角に置き換え、制御文字と末尾の . は除く', () => {
    expect(sanitizeFileNamePart('A/B\\C:D*E?F"G<H>I|J')).toBe('A／B＼C：D＊E？F”G＜H＞I｜J');
    expect(sanitizeFileNamePart('  題名\n\t続き. ')).toBe('題名 続き');
    expect(sanitizeFileNamePart('..隠し')).toBe('隠し');
    expect(sanitizeFileNamePart('a\u202eb\u200bc')).toBe('abc');
    expect(sanitizeFileNamePart('[字][解]番組')).toBe('[字][解]番組');
  });

  it('番組名の中の / でディレクトリの外を指せない', () => {
    const name = downloadFileName({
      startAt,
      channelName: '../局',
      programName: '../../etc/passwd',
    });
    expect(name).not.toContain('/');
    expect(name).not.toContain('\\');
    expect(name.startsWith('20261107_')).toBe(true);
  });

  it('空の局名・番組名は代わりの語にする', () => {
    expect(downloadFileName({ startAt, channelName: '', programName: ' ' })).toBe(
      '20261107_局不明_無題.ts',
    );
  });

  it('長い番組名は、文字の途中で切らず、全体を上限に収める', () => {
    const long = 'あ'.repeat(300);
    const name = downloadFileName({ startAt, channelName: 'テレビ朝日', programName: long });
    expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(FILE_NAME_MAX_BYTES);
    expect(name.endsWith('あ.ts')).toBe(true);
    expect(name).not.toContain('\uFFFD');
    expect(truncateUtf8('あいう', 7)).toBe('あい');
  });
});

describe('contentDisposition', () => {
  it('attachmentで、日本語はfilename*（UTF-8）で渡す', () => {
    const value = contentDisposition('20261107_NHK総合_ニュース7.ts');
    expect(value.startsWith('attachment; filename="')).toBe(true);
    expect(value).toContain("filename*=UTF-8''20261107_NHK%E7%B7%8F%E5%90%88_");
    // ASCIIの代わりの名前には、非ASCIIを入れない
    const ascii = /filename="([^"]*)"/.exec(value)?.[1] ?? '';
    expect(ascii).toMatch(/^[\x20-\x7e]+$/);
    expect(ascii.endsWith('7.ts')).toBe(true);
  });

  it('引用符・バックスラッシュ・括弧を含む名前も、受け取り側で元の名前に戻る', () => {
    const name = 'a"b\\c(d)\'e.ts';
    expect(parseContentDisposition(contentDisposition(name)).parameters.filename).toBe(name);
  });
});

describe('downloadRequestSchema', () => {
  const common = { mediaId: 1, userId: 2, method: 'GET', range: null, ifRange: null } as const;

  it('DRの3種類の依頼を読む。場所は絶対パスのみ', () => {
    expect(
      downloadRequestSchema.safeParse({
        ...common,
        source: 'broadcast',
        recorder: 'ch_1',
        recordId: 3,
        ring: { tsFile: '/srv/mirune/ring/1.ts', dataFile: '/srv/mirune/ring/1.json' },
      }).success,
    ).toBe(true);
    expect(
      downloadRequestSchema.safeParse({
        ...common,
        source: 'broadcast_copy',
        path: 'relative/a.ts',
        durationSec: 10,
      }).success,
    ).toBe(false);
    expect(
      downloadRequestSchema.safeParse({ ...common, source: 'converted', path: '/a.ts' }).success,
    ).toBe(false);
  });
});
