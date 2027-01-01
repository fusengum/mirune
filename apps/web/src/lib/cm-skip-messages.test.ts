import {
  CM_LOGO_CHECK_RULES,
  CM_LOGO_VERDICT_THRESHOLDS,
  type CmLogoJudgementNote,
  cmLogoVerdicts,
} from '@mirune/shared/domain';
import { cmLogoFailures } from '@mirune/shared/queue';
import { describe, expect, it } from 'vitest';
import {
  ABSENT_CHECK_TEXT,
  CANNOT_JUDGE_TEXT,
  CANNOT_USE_TEXT,
  CAUTION_CHECK_TEXT,
  FEW_OTHERS_TEXT,
  IMPORT_POOR_TEXT,
  IMPORT_STEPS,
  NO_OTHERS_TEXT,
  NO_SWAP_CANDIDATES_TEXT,
  RECT_UNIFORM_HINT,
  REPLACING_NOTE,
  SWAP_CHECK_CLOSE_LABEL,
  SWAP_CHECK_LABEL,
  SWAP_CHECK_NOTE,
  SWAP_CHECK_USE_LABEL,
  SUPPORTED_FORMATS,
  VERDICT_LABELS,
  VERDICT_TEXTS,
  etaText,
  failureText,
  fileErrorText,
  fileKindLabel,
  fitProblemText,
  lengthText,
  matchRateText,
  positionText,
  rectProblemText,
  scanInterruptedText,
  scanWaitingText,
  segmentSummary,
  logoProblemText,
  segmentText,
  stepLine,
  thresholdNote,
  uniformBackgroundText,
  verdictBandText,
  cannotUseText,
} from './cm-skip-messages';

/** 画面に出さない言葉（設計とcm-detection.md §4.14の「使わない」） */
const INTERNAL = /lgd|logoframe|join_logo_scp|PTS|Iフレーム|一致率|match|チャプター|ジョブ|キュー/i;

describe('CMスキップの文言', () => {
  it('位置と長さ', () => {
    expect(positionText(754_000)).toBe('12:34');
    expect(positionText(3_723_000)).toBe('1:02:03');
    expect(lengthText(15_000)).toBe('15秒');
    expect(lengthText(90_000)).toBe('1分30秒');
    expect(lengthText(120_000)).toBe('2分');
    expect(segmentText(750_000, 840_000)).toBe('12:30〜14:00（1分30秒）');
    expect(segmentSummary(6, 680_000)).toBe('CMの区間：6か所（合計11分20秒）');
  });

  it('割合は数と単位のあいだに空白（ui-wording.md §1.2）', () => {
    expect(matchRateText(0.823)).toBe('82\u00a0%');
    expect(matchRateText(null)).toBe('—');
  });

  it('残りの時間', () => {
    expect(etaText(30)).toBe('残り1分未満');
    expect(etaText(200)).toBe('残り約3分');
  });

  it('手順の1行（スマホ）', () => {
    expect(stepLine('frame')).toBe('手順2／5　場面を選択する');
    expect(stepLine('place', IMPORT_STEPS)).toBe('手順3／5　位置の確認');
  });

  it('ロゴのデータの読み込み：ファイルの種類の説明のみが拡張子を出し、ほかは内部の言葉を表示しない', () => {
    const kinds = ['lgd', 'lgd2', 'ldp', 'ldp2', 'amatsukaze'] as const;
    for (const kind of kinds) expect(fileKindLabel(kind)).toMatch(/（\.l(gd|dp)2?）$/);
    for (const format of SUPPORTED_FORMATS) expect(format).toMatch(/\.l(gd|dp)/);
    const texts = [
      ...(['file_too_large', 'not_logo_file', 'empty', 'too_many_logos', 'broken'] as const).map(
        fileErrorText,
      ),
      fileErrorText(undefined),
      logoProblemText('too_large'),
      logoProblemText('no_logo'),
      fitProblemText('outside', null, { width: 1440, height: 1080 }),
      fitProblemText(
        'other_resolution',
        { width: 720, height: 480 },
        { width: 1440, height: 1080 },
      ),
      ...cmLogoFailures.map((r) => failureText(r, 'check')),
    ];
    for (const text of texts) {
      expect(text).not.toMatch(INTERNAL);
      expect(text).toMatch(/[。）]$/);
    }
    expect(
      fitProblemText(
        'other_resolution',
        { width: 720, height: 480 },
        { width: 1440, height: 1080 },
      ),
    ).toContain('720×480');
  });

  it('目安の文は判定の定数から組む', () => {
    const good = `${Math.round(CM_LOGO_VERDICT_THRESHOLDS.good * 100)} %以上は「利用できます」`;
    expect(thresholdNote()).toContain(good);
  });

  it('解析の順番待ちは、何の後ろで待っているかを書く', () => {
    expect(scanWaitingText({ kind: 'logo', channelName: 'BS11', step: 'logo-check' })).toBe(
      '順番待ちです。BS11のロゴの確認が完了すると、続けて開始されます（ロゴの解析と確認は1つずつ行います）。',
    );
    expect(scanWaitingText({ kind: 'logo', channelName: 'BS11', step: 'logo-scan' })).toContain(
      'BS11のロゴの解析が完了すると',
    );
    for (const text of [
      scanWaitingText(null),
      scanWaitingText({ kind: 'urgent' }),
      scanWaitingText({ kind: 'update' }),
    ]) {
      expect(text).not.toMatch(INTERNAL);
      expect(text).toMatch(/。$/);
    }
  });

  it('中断して再実行しを待っているとき：更新なら更新のあとで最初から再実行すると書き、順番待ちならその文', () => {
    expect(scanInterruptedText({ kind: 'update' })).toBe(
      '更新のため一時停止中です。更新が完了すると、最初から再実行します。',
    );
    expect(scanInterruptedText(null)).toBe('一時停止中です。まもなく最初から再実行します。');
    expect(scanInterruptedText({ kind: 'urgent' })).toBe(scanWaitingText({ kind: 'urgent' }));
    expect(scanInterruptedText({ kind: 'logo', channelName: 'BS11', step: 'logo-scan' })).toContain(
      'BS11のロゴの解析が完了すると',
    );
    for (const text of [scanInterruptedText({ kind: 'update' }), scanInterruptedText(null)]) {
      expect(text).not.toMatch(INTERNAL);
      expect(text).toMatch(/。$/);
      // 状態は名詞の形（ui-wording.md §1）。「〜しています」「調べる」「確かめる」「用意する」を使わない
      expect(text).not.toMatch(/しています|調べ|確かめ|用意/);
      // 日本語と英数字のあいだに空白を入れない（ui-wording.md §1.2）
      expect(text).not.toMatch(/ /);
    }
  });

  it('判定・失敗・範囲の理由はすべて文になり、内部の言葉を表示しない', () => {
    const texts = [
      ...cmLogoVerdicts.map((v) => VERDICT_LABELS[v]),
      ...cmLogoVerdicts.map((v) => VERDICT_TEXTS[v]),
      ...cmLogoFailures.flatMap((r) => [failureText(r, 'scan'), failureText(r, 'frames')]),
      failureText(null, 'scan'),
      ...(['empty', 'too_small', 'too_large', 'outside', 'not_even'] as const).map(rectProblemText),
      thresholdNote(),
    ];
    for (const text of texts) {
      expect(text).not.toMatch(INTERNAL);
    }
    for (const text of [
      ...cmLogoVerdicts.map((v) => VERDICT_TEXTS[v]),
      ...cmLogoFailures.map((r) => failureText(r, 'scan')),
    ]) {
      expect(text).toMatch(/。$/);
    }
  });
});

describe('確かめの強さの文言（cm-detection.md §4.19）', () => {
  const judgement = (notes: CmLogoJudgementNote[], lowest: number | null) => ({ notes, lowest });

  it('判定のバナーは、判定を下げた理由ごとに選択する', () => {
    // 別の録画でロゴを確かめられなかった（割合は足りている）
    expect(verdictBandText('poor', judgement(['no_others'], 0.83), false)).toBe(NO_OTHERS_TEXT);
    // 本当に合わない（割合も低い）なら、ふだんの「合っていません」
    expect(verdictBandText('poor', judgement(['no_others'], 0.1), false)).toBe(VERDICT_TEXTS.poor);
    expect(verdictBandText('poor', judgement([], 0.184), true)).toBe(IMPORT_POOR_TEXT);
    // 割合が低めなら、ふだんの「確認してください」
    expect(verdictBandText('caution', judgement(['few_others'], 0.62), false)).toBe(
      VERDICT_TEXTS.caution,
    );
    expect(verdictBandText('caution', judgement(['few_others'], 0.83), false)).toBe(
      FEW_OTHERS_TEXT,
    );
    expect(verdictBandText('caution', judgement(['uniform_background'], 0.83), false)).toBe(
      CAUTION_CHECK_TEXT,
    );
    expect(verdictBandText('good', judgement([], 0.83), false)).toBe(VERDICT_TEXTS.good);
    // 「このロゴを使う」を押せない理由も、判断できないときは分ける
    expect(cannotUseText(judgement(['no_others'], 0.83))).toBe(CANNOT_JUDGE_TEXT);
    expect(cannotUseText(judgement(['no_others'], 0.1))).toBe(CANNOT_USE_TEXT);
    expect(cannotUseText(judgement([], 0.184))).toBe(CANNOT_USE_TEXT);
  });

  it('無地の場面の割合は、数と「%」のあいだを改行しない空白にする', () => {
    expect(uniformBackgroundText(0.736)).toContain('（74 %）');
    expect(uniformBackgroundText(0.736)).toContain('背景の変わる番組');
  });

  it('目安の文に、判定に使用しない録画の目安を添える（定数から組む）', () => {
    const absent = Math.round(CM_LOGO_CHECK_RULES.absentBelowRate * 100);
    expect(thresholdNote()).toContain(`（${absent} %未満）は、判定に使用しません。`);
  });

  it('内部の言葉を出さず、文は「。」で閉じる', () => {
    const sentences = [
      ABSENT_CHECK_TEXT,
      REPLACING_NOTE,
      NO_OTHERS_TEXT,
      FEW_OTHERS_TEXT,
      CAUTION_CHECK_TEXT,
      uniformBackgroundText(0.74),
      RECT_UNIFORM_HINT,
      SWAP_CHECK_NOTE,
      NO_SWAP_CANDIDATES_TEXT,
      CANNOT_JUDGE_TEXT,
    ];
    for (const text of sentences) {
      expect(text).not.toMatch(INTERNAL);
      expect(text).not.toMatch(/単色|矩形|ロゴなし|一致/);
      expect(text).toMatch(/。$/);
    }
    for (const label of [SWAP_CHECK_LABEL, SWAP_CHECK_USE_LABEL, SWAP_CHECK_CLOSE_LABEL]) {
      expect(label).not.toMatch(/。$/);
    }
    expect(SWAP_CHECK_LABEL).toBe('ほかの録画で確認する');
    expect(ABSENT_CHECK_TEXT).toContain('この録画にはロゴが表示されていないようです。');
  });

  it('範囲を選択するときの注意は短くする（スマホの幅で2行まで）', () => {
    expect(Array.from(RECT_UNIFORM_HINT).length).toBeLessThanOrEqual(46);
  });
});
