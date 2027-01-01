import { describe, expect, it } from 'vitest';
import {
  checkLogoRect,
  codedToDisplay,
  displaySizeOf,
  displayToCoded,
  roundLogoRect,
} from './cm-logo-rect';
import {
  CM_LOGO_CHECK_RULES,
  CM_LOGO_MISMATCH_RULES,
  CM_LOGO_VERDICT_THRESHOLDS,
  canActivateCmLogo,
  cmCheckRole,
  isUniformBackground,
  judgeCmLogo,
  judgeCmLogoChecks,
  judgeCmLogoMismatch,
  missingChecksAfterLoss,
  uniformShareOf,
  wantsCheckReplacement,
} from './cm-logo-verdict';
import { isNoCmChannel } from './cm-no-cm-channel';
import {
  CM_DETECT_RULES,
  PTS_HZ,
  PTS_MODULO,
  cmSegmentsFromProgram,
  cmTotalMs,
  frameRangesToMs,
  frameToMs,
  judgeCmSegments,
  pickCmAnalysis,
  ptsDiff,
  secondsToPts,
  toMediaSeconds,
  toMediaSegments,
  toPts90k,
} from './cm-segments';

const SD = { width: 1440, height: 1080 };
const HD = { width: 1920, height: 1080 };

describe('ロゴの矩形', () => {
  it('偶数に丸める', () => {
    expect(roundLogoRect({ x: 1311, y: 70.4, w: 109, h: 45 })).toEqual({
      x: 1312,
      y: 70,
      w: 110,
      h: 46,
    });
  });

  it('決まりに合う矩形はnull、外れた矩形は理由', () => {
    expect(checkLogoRect({ x: 1310, y: 70, w: 110, h: 46 }, SD)).toBeNull();
    expect(checkLogoRect({ x: 1311, y: 70, w: 110, h: 46 }, SD)).toBe('not_even');
    expect(checkLogoRect({ x: 10, y: 10, w: 14, h: 46 }, SD)).toBe('too_small');
    expect(checkLogoRect({ x: 10, y: 10, w: 322, h: 46 }, SD)).toBe('too_large');
    expect(checkLogoRect({ x: 10, y: 10, w: 100, h: 202 }, SD)).toBe('too_large');
    expect(checkLogoRect({ x: 10, y: 10, w: 320, h: 200 }, SD)).toBeNull();
  });

  it('1画素外側の枠が映像の中に収まらなければ外れ', () => {
    // 左と上は0では枠が出る（偶数に丸めるので、実際は2以上）
    expect(checkLogoRect({ x: 0, y: 10, w: 100, h: 50 }, SD)).toBe('outside');
    expect(checkLogoRect({ x: 10, y: 0, w: 100, h: 50 }, SD)).toBe('outside');
    // 右と下は幅 − 1まで
    expect(checkLogoRect({ x: 1340, y: 10, w: 100, h: 50 }, SD)).toBe('outside');
    expect(checkLogoRect({ x: 1338, y: 10, w: 100, h: 50 }, SD)).toBeNull();
    expect(checkLogoRect({ x: 10, y: 1030, w: 100, h: 50 }, SD)).toBe('outside');
    expect(checkLogoRect({ x: 10, y: 1028, w: 100, h: 50 }, SD)).toBeNull();
  });

  it('表示の大きさは16:9', () => {
    expect(displaySizeOf(SD)).toEqual(HD);
    expect(displaySizeOf(HD)).toEqual(HD);
    expect(displaySizeOf({ width: 720, height: 480 })).toEqual({ width: 853, height: 480 });
  });

  it('1440×1080の放送は、表示の横を0.75倍して符号化の画素にする', () => {
    expect(displayToCoded({ x: 1747, y: 70, w: 147, h: 46 }, SD, HD)).toEqual({
      x: 1310,
      y: 70,
      w: 110,
      h: 46,
    });
    const back = codedToDisplay({ x: 1310, y: 70, w: 110, h: 46 }, SD, HD);
    expect(back.x).toBeCloseTo(1310 / 0.75, 6);
    expect(back.w).toBeCloseTo(110 / 0.75, 6);
    expect([back.y, back.h]).toEqual([70, 46]);
  });

  it('1920×1080の放送は、表示と符号化が同じ（丸めだけ）', () => {
    expect(displayToCoded({ x: 1741, y: 15, w: 143, h: 75 }, HD, HD)).toEqual({
      x: 1742,
      y: 16,
      w: 144,
      h: 76,
    });
  });

  it('縮めて描いた画面の画素からも直せる', () => {
    // 960×540に縮めた画面で選んだ矩形
    expect(
      displayToCoded({ x: 655, y: 35, w: 55, h: 23 }, SD, { width: 960, height: 540 }),
    ).toEqual({ x: 982, y: 70, w: 82, h: 46 });
  });
});

describe('ロゴが出ていない録画を外す判定（docs/design/cm-detection.md §4.19）', () => {
  const src = (matchRate: number) => ({ matchRate, source: true });
  const other = (matchRate: number, error?: string) => ({
    matchRate,
    source: false,
    ...(error === undefined ? {} : { error }),
  });

  it('決まりの数（docs/design/cm-detection.md §4.19の表）', () => {
    expect(CM_LOGO_CHECK_RULES).toEqual({
      absentBelowRate: 0.05,
      othersForGood: 2,
      othersMin: 1,
      maxReplacements: 2,
      maxRetries: 2,
      uniformShareCaution: 0.6,
    });
  });

  it('解析に使った録画以外で5 %未満の録画は外す。解析に使った録画は外さない', () => {
    expect(cmCheckRole(other(0))).toBe('absent');
    expect(cmCheckRole(other(0.049))).toBe('absent');
    expect(cmCheckRole(other(0.05))).toBe('judged');
    expect(cmCheckRole(src(0))).toBe('judged');
    expect(cmCheckRole(other(0, 'record_gone'))).toBe('failed');
  });

  it('通販番組（0 %）を外しても、中国時代劇の18.4 %で「合っていません」のまま', () => {
    const judgement = judgeCmLogoChecks([src(0.785), other(0.184), other(0)]);
    expect(judgement).toMatchObject({ verdict: 'poor', lowest: 0.184, others: 1, absent: 1 });
    // 低いほうがすでに目安を下回るので、代わりの録画は確かめない（足しても上がらない）
    expect(wantsCheckReplacement(judgement)).toBe(false);
  });

  it('録画が読めなくなって足りないとき、足りない本数を返す（docs/design/cm-detection.md §4.25）', () => {
    const lost = other(0, 'record_gone');
    // 解析に使った録画と別の録画1本、読めなくなったのが3本
    const checks = [src(0.8), other(0.75), lost, lost, lost];
    expect(missingChecksAfterLoss(checks, judgeCmLogoChecks(checks))).toBe(1);
    const none = [src(0.8), lost, lost];
    expect(missingChecksAfterLoss(none, judgeCmLogoChecks(none))).toBe(2);
    // 別の録画が足りていれば要らない
    const enough = [src(0.8), other(0.75), other(0.8), lost];
    expect(missingChecksAfterLoss(enough, judgeCmLogoChecks(enough))).toBe(0);
    // 読めなくなった録画がなければ（ロゴが出ていないだけなら）やり直さない
    const absent = [src(0.8), other(0.75), other(0)];
    expect(missingChecksAfterLoss(absent, judgeCmLogoChecks(absent))).toBe(0);
    // 解析に使った録画が読めなくなったのは選び直せない
    const sourceLost = [{ matchRate: 0, source: true, error: 'record_gone' }, other(0.8)];
    expect(missingChecksAfterLoss(sourceLost, judgeCmLogoChecks(sourceLost))).toBe(0);
    // すでに「合っていません」なら足しても上がらない
    const poor = [src(0.8), other(0.2), lost];
    expect(missingChecksAfterLoss(poor, judgeCmLogoChecks(poor))).toBe(0);
    // 読めなくなった以外の失敗は対象にしない
    const toolFailed = [src(0.8), other(0.75), other(0, 'tool_failed')];
    expect(missingChecksAfterLoss(toolFailed, judgeCmLogoChecks(toolFailed))).toBe(0);
  });

  it('ロゴが出ていない録画を外し、残りの低いほうで決める', () => {
    expect(judgeCmLogoChecks([src(0.83), other(0.79), other(0.81), other(0)]).verdict).toBe('good');
    expect(judgeCmLogoChecks([src(0.83), other(0.62), other(0.81), other(0)]).verdict).toBe(
      'caution',
    );
  });

  it('外したあとに別の録画が1本なら「確認してください」まで、0本なら判断できない', () => {
    const one = judgeCmLogoChecks([src(0.83), other(0.8), other(0)]);
    expect(one).toMatchObject({ verdict: 'caution', others: 1, absent: 1 });
    expect(one.notes).toContain('few_others');
    expect(wantsCheckReplacement(one)).toBe(true);
    const none = judgeCmLogoChecks([src(0.83), other(0), other(0)]);
    expect(none).toMatchObject({ verdict: 'poor', others: 0, absent: 2 });
    expect(none.notes).toContain('no_others');
    expect(wantsCheckReplacement(none)).toBe(true);
    // 別の録画を1本も確かめられなかったときも、解析に使った録画だけでは使えるかを決めない
    expect(judgeCmLogoChecks([src(0.83)]).verdict).toBe('poor');
    expect(judgeCmLogoChecks([src(0.83), other(0, 'record_gone')]).notes).toContain('no_others');
  });

  it('本当に合わないロゴ（別の局・ロゴのない矩形）は解析に使った録画でも0 %で、使えない', () => {
    const judgement = judgeCmLogoChecks([src(0), other(0), other(0)]);
    expect(judgement.verdict).toBe('poor');
    expect(wantsCheckReplacement(judgement)).toBe(false);
    expect(canActivateCmLogo(judgement.verdict)).toBe(false);
  });

  it('確かめられた録画が1本もなければ決められない', () => {
    expect(judgeCmLogoChecks([]).verdict).toBeNull();
    expect(judgeCmLogoChecks([{ ...src(0), error: 'record_gone' }]).verdict).toBeNull();
  });

  it('確かめられなかった別の録画も、代わりを確かめる', () => {
    const judgement = judgeCmLogoChecks([src(0.83), other(0.8), other(0, 'record_gone')]);
    expect(judgement).toMatchObject({ verdict: 'caution', others: 1, failed: 1 });
    expect(wantsCheckReplacement(judgement)).toBe(true);
    expect(wantsCheckReplacement(judgeCmLogoChecks([src(0.83), other(0.8), other(0.79)]))).toBe(
      false,
    );
  });

  it('周りが単色の場面が6割以上の録画で作ったロゴは「使えます」にしない', () => {
    // BSの例：4931場面のうち3631（74 %）。地デジの例：7193のうち1406（20 %）
    expect(uniformShareOf({ scenes: 4931, uniformScenes: 3631 })).toBeCloseTo(0.736, 3);
    expect(isUniformBackground(uniformShareOf({ scenes: 4931, uniformScenes: 3631 }))).toBe(true);
    expect(isUniformBackground(uniformShareOf({ scenes: 7193, uniformScenes: 1406 }))).toBe(false);
    expect(isUniformBackground(0.6)).toBe(true);
    expect(isUniformBackground(null)).toBe(false);
    expect(uniformShareOf({ scenes: 0, uniformScenes: 0 })).toBeNull();
    const checks = [src(0.83), other(0.8), other(0.81)];
    expect(judgeCmLogoChecks(checks).verdict).toBe('good');
    const capped = judgeCmLogoChecks(checks, { uniformShare: 0.74 });
    expect(capped.verdict).toBe('caution');
    expect(capped.notes).toContain('uniform_background');
    // 「合っていません」は「合っていません」のまま
    expect(judgeCmLogoChecks([src(0.785), other(0.184)], { uniformShare: 0.74 }).verdict).toBe(
      'poor',
    );
  });
});

describe('ロゴの確かめの判定', () => {
  it('録画ごとの一致率の低い方で決める', () => {
    expect(judgeCmLogo([0.83, 0.79, 0.81])).toBe('good');
    expect(judgeCmLogo([0.83, 0.62])).toBe('caution');
    // 作りそこないのロゴは使えない
    expect(judgeCmLogo([0.83, 0.308])).toBe('poor');
    expect(judgeCmLogo([0.83, 0.1])).toBe('poor');
    expect(judgeCmLogo([])).toBeNull();
  });

  it('目安は70 %と50 %', () => {
    expect(CM_LOGO_VERDICT_THRESHOLDS).toEqual({ good: 0.7, caution: 0.5 });
  });

  it('目安ちょうどは上の判定', () => {
    expect(judgeCmLogo([CM_LOGO_VERDICT_THRESHOLDS.good])).toBe('good');
    expect(judgeCmLogo([CM_LOGO_VERDICT_THRESHOLDS.caution])).toBe('caution');
  });

  it('「合っていません」は使えない', () => {
    expect(canActivateCmLogo('good')).toBe(true);
    expect(canActivateCmLogo('caution')).toBe(true);
    expect(canActivateCmLogo('poor')).toBe(false);
    expect(canActivateCmLogo(null)).toBe(false);
  });
});

describe('CMの区間', () => {
  it('PTSの差は33ビットの折り返しを考える', () => {
    expect(ptsDiff(100, 40)).toBe(60);
    expect(ptsDiff(40, 100)).toBe(-60);
    expect(ptsDiff(10, PTS_MODULO - 20)).toBe(30);
    expect(ptsDiff(PTS_MODULO - 20, 10)).toBe(-30);
  });

  it('time_baseが1/90000でなければ90kHzに直す', () => {
    expect(toPts90k(3003, { numerator: 1, denominator: 90000 })).toBe(3003);
    expect(toPts90k(1001, { numerator: 1, denominator: 30000 })).toBe(3003);
  });

  it('Trimのフレーム番号を、録画の頭からのミリ秒にする（フレーム × 1001/30000秒）', () => {
    const rate = { numerator: 30000, denominator: 1001 };
    expect(frameToMs(0, rate)).toBe(0);
    expect(frameToMs(30, rate)).toBe(1001);
    expect(frameToMs(53_946, rate)).toBe(1_799_998);
    // Trimは両端のフレームを含むので、終わりは次のフレームの頭
    expect(frameRangesToMs([{ firstFrame: 300, lastFrame: 599 }], rate)).toEqual([
      { startMs: 10_010, endMs: 20_020 },
    ]);
  });

  it('秒をPTSにし、33ビットに折り返す', () => {
    expect(secondsToPts(1.5)).toBe(135_000);
    expect(secondsToPts(PTS_MODULO / PTS_HZ + 1)).toBe(90_000);
  });

  it('番組の区間の補集合がCMの区間（録画の頭と終わりも含む）', () => {
    const program = [
      { startMs: 1_400, endMs: 153_000 },
      { startMs: 213_000, endMs: 787_000 },
      { startMs: 847_000, endMs: 1_620_000 },
    ];
    const segments = cmSegmentsFromProgram(program, 1_793_000);
    expect(segments).toEqual([
      { startMs: 153_000, endMs: 213_000 },
      { startMs: 787_000, endMs: 847_000 },
      { startMs: 1_620_000, endMs: 1_793_000 },
    ]);
    expect(cmTotalMs(segments)).toBe(60_000 + 60_000 + 173_000);
  });

  it('3秒未満の区間は捨て、重なった番組の区間はまとめる', () => {
    expect(
      cmSegmentsFromProgram(
        [
          { startMs: 2_999, endMs: 10_000 },
          { startMs: 9_000, endMs: 20_000 },
          { startMs: 23_000, endMs: 30_000 },
        ],
        40_000,
      ),
    ).toEqual([
      { startMs: 20_000, endMs: 23_000 },
      { startMs: 30_000, endMs: 40_000 },
    ]);
  });

  it('番組の区間がなければ録画全体がCM、録画の外の値は録画の中に収める', () => {
    expect(cmSegmentsFromProgram([], 60_000)).toEqual([{ startMs: 0, endMs: 60_000 }]);
    expect(cmSegmentsFromProgram([{ startMs: -500, endMs: 70_000 }], 60_000)).toEqual([]);
  });
});

describe('安全側の規則', () => {
  const program = [
    { startMs: 0, endMs: 600_000 },
    { startMs: 690_000, endMs: 1_800_000 },
  ];

  it('一致率が50 %以上で、CMが4割以下なら使う', () => {
    expect(judgeCmSegments({ program, durationMs: 1_800_000, matchRate: 0.82 })).toEqual({
      ok: true,
      segments: [{ startMs: 600_000, endMs: 690_000 }],
    });
    expect(CM_DETECT_RULES).toEqual({ minMatchRate: 0.5, maxCmRatio: 0.4 });
  });

  it('一致率が50 %未満なら使わない（ロゴが出ていないか、ロゴが変わった）', () => {
    expect(judgeCmSegments({ program, durationMs: 1_800_000, matchRate: 0.499 })).toMatchObject({
      ok: false,
      reason: 'logo_absent',
    });
    expect(judgeCmSegments({ program, durationMs: 1_800_000, matchRate: 0.5 }).ok).toBe(true);
  });

  it('CMの合計が録画の4割を超えたら使わない（作りそこないのロゴが番組の7割をCMとした型）', () => {
    const outcome = judgeCmSegments({
      program: [{ startMs: 0, endMs: 540_000 }],
      durationMs: 1_800_000,
      matchRate: 0.6,
    });
    expect(outcome).toMatchObject({ ok: false, reason: 'implausible' });
    expect(outcome.segments).toEqual([{ startMs: 540_000, endMs: 1_800_000 }]);
    // ちょうど4割は使う
    expect(
      judgeCmSegments({
        program: [{ startMs: 0, endMs: 1_080_000 }],
        durationMs: 1_800_000,
        matchRate: 0.6,
      }).ok,
    ).toBe(true);
  });
});

describe('再生する実体の秒', () => {
  it('解析した実体の原点と再生の原点の差で直す（変換済みの映像の頭の遅れ0.567秒）', () => {
    const origin = 1_000_000;
    // 変換済みの原点は、DRの原点より17コマ（0.5672秒）遅い
    const converted = origin + 51_051;
    expect(toMediaSeconds(600_000, origin, converted)).toBeCloseTo(600 - 0.5672, 4);
    expect(toMediaSeconds(600_000, origin, origin)).toBe(600);
    // 原点が分からなければ差は0
    expect(toMediaSeconds(600_000, origin, null)).toBe(600);
  });

  it('33ビットの折り返しをまたいでも直せる', () => {
    expect(toMediaSeconds(10_000, 45_000, PTS_MODULO - 45_000)).toBeCloseTo(11, 6);
    expect(toMediaSeconds(10_000, PTS_MODULO - 45_000, 45_000)).toBeCloseTo(9, 6);
  });

  it('区間を実体の秒にし、0秒より前と長さより後は切る', () => {
    expect(
      toMediaSegments(
        [
          { startMs: 0, endMs: 1_000 },
          { startMs: 600_000, endMs: 690_000 },
          { startMs: 1_790_000, endMs: 1_800_000 },
        ],
        90_000,
        180_000,
        1_795,
      ),
    ).toEqual([
      { startSec: 599, endSec: 689 },
      { startSec: 1_789, endSec: 1_795 },
    ]);
  });
});

describe('再生画面に出す結果', () => {
  const row = (logoId: number, logoVersion: number, logoStatus: string, status: string) => ({
    logoId,
    logoVersion,
    logoStatus,
    status,
    skipReason: status === 'skipped' ? 'logo_absent' : null,
  });

  it('使用中のロゴでのdone、なければ最も新しいロゴでのdone', () => {
    expect(
      pickCmAnalysis([row(1, 1, 'retired', 'done'), row(2, 2, 'active', 'done')], true)?.logoId,
    ).toBe(2);
    expect(
      pickCmAnalysis(
        [row(1, 1, 'retired', 'done'), row(3, 3, 'retired', 'done'), row(4, 4, 'active', 'queued')],
        true,
      )?.logoId,
    ).toBe(3);
  });

  it('局がロゴを使うのをやめたら出さない。使用中のロゴで使わないと決めたら古い結果も出さない', () => {
    expect(pickCmAnalysis([row(1, 1, 'retired', 'done')], false)).toBeNull();
    expect(
      pickCmAnalysis([row(1, 1, 'retired', 'done'), row(2, 2, 'active', 'skipped')], true),
    ).toBeNull();
    // 大きさが違って調べられなかった（size_mismatch）だけなら、古い結果を出す
    expect(
      pickCmAnalysis(
        [
          row(1, 1, 'retired', 'done'),
          { ...row(2, 2, 'active', 'skipped'), skipReason: 'size_mismatch' },
        ],
        true,
      )?.logoId,
    ).toBe(1);
  });
});

describe('合わなくなった疑い', () => {
  it('続けて3本が50 %未満なら疑い、いちばん新しい1本が50 %以上なら外す', () => {
    expect(judgeCmLogoMismatch([0.1, 0.2, 0.3])).toBe('mismatch');
    expect(judgeCmLogoMismatch([0.1, 0.2, 0.3, 0.9])).toBe('mismatch');
    expect(judgeCmLogoMismatch([0.1, 0.2])).toBe('unknown');
    expect(judgeCmLogoMismatch([0.1, 0.8, 0.3])).toBe('unknown');
    expect(judgeCmLogoMismatch([0.5, 0.1, 0.1])).toBe('ok');
    expect(judgeCmLogoMismatch([])).toBe('unknown');
    expect(CM_LOGO_MISMATCH_RULES.minDurationMs).toBe(20 * 60_000);
  });
});

describe('CMのない局', () => {
  it('BSはサービスIDで、地デジとCSは局名で決める', () => {
    expect(isNoCmChannel({ type: 'BS', serviceId: 101, name: 'BS1' })).toBe(true);
    expect(isNoCmChannel({ type: 'BS', serviceId: 191, name: 'ほしぞらシネマ' })).toBe(true);
    expect(isNoCmChannel({ type: 'BS', serviceId: 211, name: 'BS11' })).toBe(false);
    expect(isNoCmChannel({ type: 'GR', serviceId: 1024, name: 'NHK総合1・東京' })).toBe(true);
    expect(isNoCmChannel({ type: 'GR', serviceId: 1032, name: 'ＮＨＫＥテレ1東京' })).toBe(true);
    expect(isNoCmChannel({ type: 'CS', serviceId: 55, name: 'みるねショッピング' })).toBe(true);
    expect(isNoCmChannel({ type: 'GR', serviceId: 1040, name: 'こもれびテレビ' })).toBe(false);
    // 地デジの101は、BSのIDの決まりに当たらない
    expect(isNoCmChannel({ type: 'GR', serviceId: 101, name: 'こもれびテレビ' })).toBe(false);
  });
});
