import { describe, expect, it } from 'vitest';
import {
  CONVERT_FAILURES_NOTE,
  CONVERT_REASON_UNKNOWN,
  CONVERT_RETRY_ALREADY_TEXT,
  CONVERT_RETRY_FAILED_TEXT,
  CONVERT_RETRY_GONE_TEXT,
  CONVERT_RETRY_NOT_FAILED_TEXT,
  CONVERT_RETRY_STARTED_TEXT,
  convertFailureReason,
} from './convert-failure-messages';

/** convert.tsなどが実際に投げるエラーの文 */
const RAW_ERRORS = [
  '記録がリングから消えていた（上書きされた）',
  '元の映像が見つからない（PAT・PMTが壊れた録画）',
  '変換の検証に合格しなかった：映像の長さが合わない、フレーム数が少ない',
  '記録を切り出せない（HTTP 500）',
  '記録がまだ空（HTTP 204）',
  '切り出した大きさが合わない（100 / 200）',
  'ENOSPC: no space left on device, write',
  '録画の暗号を解けていない（映像と音声の先頭14520個のうち14435個が暗号のまま）',
  'tsreplaceが異常終了した（code 1）: /srv/mirune/work/12/out.ts',
  'tsreplaceが失敗した（終了コード1）\navsw: failed to send packet to video decoder: Invalid data found when processing input.\nINPUT: Error in reader: undefined behavior..',
  '',
];

const INTERNAL = /ring|TS|HEVC|mirakc|NVENC|tsreplace|PID|PAT|PMT|HTTP|ENOSPC|\/srv|code \d/i;

describe('convertFailureReason', () => {
  it('理由を利用者の言葉に言い換える', () => {
    expect(convertFailureReason('記録がリングから消えていた（上書きされた）')).toBe(
      'DR（放送画質）の録画が上書きされていました。',
    );
    expect(convertFailureReason('残した番組の写しのファイルがない（消された）')).toBe(
      '残したDR（放送画質）が見つからず、変換できませんでした。',
    );
    expect(convertFailureReason('元の映像が見つからない（PAT・PMTが壊れた録画）')).toBe(
      '録画に映像が含まれていないか、録画が壊れていました。',
    );
    expect(convertFailureReason('変換の検証に合格しなかった：長さ')).toBe(
      '変換した映像の確認で問題が見つかりました。',
    );
    expect(convertFailureReason('記録を切り出せない（HTTP 500）')).toBe(
      '録画データの読み出しに失敗しました。',
    );
    expect(
      convertFailureReason(
        '/usr/bin/tsreplace が失敗した（終了コード1）\navsw: failed to send packet to video decoder: Invalid data found when processing input.\nINPUT: Error in reader: undefined behavior..',
      ),
    ).toBe('録画にエラーやドロップがあり、変換できませんでした。');
    expect(
      convertFailureReason(
        '録画の暗号を解けていない（映像と音声の先頭14520個のうち14435個が暗号のまま）',
      ),
    ).toBe('暗号を解除できず、変換できませんでした。');
    expect(convertFailureReason('ENOSPC: no space left')).toBe(
      '変換に必要な空き容量が足りませんでした。',
    );
  });

  it('理由がない、または知らない理由は汎用の文。元の文は出さない', () => {
    expect(convertFailureReason(null)).toBe(CONVERT_REASON_UNKNOWN);
    expect(
      convertFailureReason('tsreplaceが異常終了した（code 1）: /srv/mirune/work/12/out.ts'),
    ).toBe(CONVERT_REASON_UNKNOWN);
  });

  it('どの理由でも内部用語を出さず、ですます調の文で閉じる', () => {
    for (const raw of RAW_ERRORS) {
      const text = convertFailureReason(raw);
      expect(text).not.toMatch(INTERNAL);
      expect(text).toMatch(/。$/);
      expect(text).toMatch(/(した|ました|ません)。$/);
    }
  });
});

describe('案内の文', () => {
  it('内部用語を出さず、「。」で閉じる', () => {
    for (const text of [
      CONVERT_FAILURES_NOTE,
      CONVERT_RETRY_STARTED_TEXT,
      CONVERT_RETRY_ALREADY_TEXT,
      CONVERT_RETRY_GONE_TEXT,
      CONVERT_RETRY_NOT_FAILED_TEXT,
      CONVERT_RETRY_FAILED_TEXT,
    ]) {
      expect(text).not.toMatch(INTERNAL);
      expect(text).toMatch(/。$/);
    }
  });
});
