/**
 * 作ったロゴの確かめの判定。副作用なし。
 *
 * 一致率（ロゴが映っていた割合）は、解析に使った録画と同じ局の別の録画のうち、低い方で見る
 * （ロゴが出ていない別の録画は外す。judgeCmLogoChecks）。
 * 目安：合うロゴは78.7〜91.1 %、
 * 別の局のロゴとロゴのない矩形は0 %、作りそこないのロゴは30.8 %（番組の7割をCMとした）。
 *
 * @see docs/design/cm-detection.md §4.4
 * @see docs/design/cm-detection.md §4.19
 * @see docs/design/cm-detection.md §9
 * @module
 */

/** 一致率（0〜1）から判定する境目 */
export const CM_LOGO_VERDICT_THRESHOLDS = {
  /** これ以上なら「使えます」 */
  good: 0.7,
  /** これ以上なら「確認してください」。下回れば「合っていません」（使えない） */
  caution: 0.5,
} as const;

/** ロゴの判定。good：使えます、caution：確認してください、poor：合っていません */
export const cmLogoVerdicts = ['good', 'caution', 'poor'] as const;
/** ロゴの判定 */
export type CmLogoVerdict = (typeof cmLogoVerdicts)[number];

/**
 * 録画ごとの一致率から判定する。
 *
 * @param matchRates 録画ごとの一致率（0〜1）
 * @returns 判定。1本もなければnull（まだ決められない）
 */
export function judgeCmLogo(matchRates: readonly number[]): CmLogoVerdict | null {
  if (matchRates.length === 0) return null;
  const lowest = Math.min(...matchRates);
  if (lowest >= CM_LOGO_VERDICT_THRESHOLDS.good) return 'good';
  if (lowest >= CM_LOGO_VERDICT_THRESHOLDS.caution) return 'caution';
  return 'poor';
}

/**
 * 確かめの強さの決まり。数の根拠はdocs/design/cm-detection.md §4.19の表。
 */
export const CM_LOGO_CHECK_RULES = {
  /**
   * 解析に使った録画以外で、一致率がこれ未満の録画は「ロゴが出ていない」として判定から外す。
   * 合わないロゴ・ロゴのない録画は0.0 %、合いの悪いロゴでも18.4 %だった
   */
  absentBelowRate: 0.05,
  /** 「使えます」に要る、ロゴが出ていた別の録画の数（これに満たなければ「確認してください」まで） */
  othersForGood: 2,
  /** ロゴが出ていた別の録画がこれに満たなければ判断できない（「合っていません」と同じく使えない） */
  othersMin: 1,
  /** 1回の確かめで、ロゴが出ていない・確かめられなかった録画の代わりを自動で確かめる上限 */
  maxReplacements: 2,
  /**
   * 確かめが録画の読めなくなったこと（record_gone）で足りないまま終わったとき、自動でやり直す回数の上限
   * （ロゴ1つにつき。docs/design/cm-detection.md §4.25）
   */
  maxRetries: 2,
  /**
   * 解析した録画で、周りが単色の場面の割合がこれ以上なら注意を出し、「使えます」にしない。
   * うまくいった録画は5〜38 %、4:3の番組の黒い帯の上で作りそこなった録画は74 %
   */
  uniformShareCaution: 0.6,
} as const;

/** 確かめの1本の扱い：judged＝判定に使う、absent＝ロゴが出ていないので外す、failed＝確かめられなかった */
export type CmCheckRole = 'judged' | 'absent' | 'failed';

/** 確かめの1本。録画1本の確かめの結果 */
export interface CmCheckLike {
  /** 一致率（0〜1） */
  matchRate: number;
  /** 解析に使った録画（読み込んだロゴでは選んだ録画）か */
  source: boolean;
  /** 確かめられなかった理由。確かめられたらundefined */
  error?: string | undefined;
}

/**
 * 確かめの1本の扱いを決める。
 *
 * @param check 確かめの1本
 * @returns 判定に使うか、ロゴが出ていないので外すか、確かめられなかったか
 */
export function cmCheckRole(check: CmCheckLike): CmCheckRole {
  if (check.error !== undefined) return 'failed';
  // 解析に使った録画は外さない（合わないロゴは解析に使った録画でも0 %近くになり、「合っていません」になる）
  if (!check.source && check.matchRate < CM_LOGO_CHECK_RULES.absentBelowRate) return 'absent';
  return 'judged';
}

/**
 * 判定を下げた理由：no_others＝ロゴが出ていた別の録画がない（判断できない）、few_others＝1本のみ、
 * uniform_background＝解析した録画の周りが単色の場面ばかり
 */
export type CmLogoJudgementNote = 'no_others' | 'few_others' | 'uniform_background';

/** 確かめの結果からの、ロゴの判定 */
export interface CmLogoJudgement {
  /** nullはまだ決められない（確かめられた録画が1本もない） */
  verdict: CmLogoVerdict | null;
  /** 判定に使った録画の一致率の低いほう */
  lowest: number | null;
  /** 判定に使った、解析に使った録画以外の録画の数 */
  others: number;
  /** 判定から外した、解析に使った録画以外の録画の数（ロゴが出ていない・確かめられなかった） */
  absent: number;
  /** 確かめられなかった、解析に使った録画以外の録画の数 */
  failed: number;
  /** 判定を下げた理由 */
  notes: CmLogoJudgementNote[];
}

/**
 * 解析の数から、周りが単色の場面の割合を求める。
 *
 * @param scan 解析の数（cm_logos.scan）
 * @returns 割合（0〜1）。分からなければnull
 */
export function uniformShareOf(
  scan: { scenes: number; uniformScenes: number } | null | undefined,
): number | null {
  if (scan === null || scan === undefined || scan.scenes <= 0) return null;
  return Math.min(1, scan.uniformScenes / scan.scenes);
}

/**
 * 周りが単色の場面ばかりの録画で作ったか。
 *
 * @param share 周りが単色の場面の割合。分からなければnull
 * @returns 注意の下限以上ならtrue
 */
export const isUniformBackground = (share: number | null): boolean =>
  share !== null && share >= CM_LOGO_CHECK_RULES.uniformShareCaution;

/**
 * 確かめの結果からロゴを判定する。
 *
 * ロゴが出ていない録画と確かめられなかった録画を外し、
 * 残りの一致率の低いほうで決める。外したあとに別の録画が残らなければ判断できない（poor）、1本なら
 * 「確認してください」まで。周りが単色の場面ばかりの録画で作ったロゴも「確認してください」まで。
 *
 * @param checks 確かめの結果
 * @param options `uniformShare`：解析した録画の、周りが単色の場面の割合
 * @returns 判定
 */
export function judgeCmLogoChecks(
  checks: readonly CmCheckLike[],
  options: { uniformShare?: number | null } = {},
): CmLogoJudgement {
  const roles = checks.map((check) => ({ check, role: cmCheckRole(check) }));
  const judged = roles.filter((r) => r.role === 'judged').map((r) => r.check);
  const others = judged.filter((check) => !check.source).length;
  const absent = roles.filter((r) => r.role === 'absent').length;
  const failed = roles.filter((r) => r.role === 'failed' && !r.check.source).length;
  const lowest = judged.length === 0 ? null : Math.min(...judged.map((c) => c.matchRate));
  const notes: CmLogoJudgementNote[] = [];
  if (isUniformBackground(options.uniformShare ?? null)) notes.push('uniform_background');
  if (judged.length === 0 && absent === 0) {
    return { verdict: null, lowest, others, absent, failed, notes };
  }
  let verdict = judgeCmLogo(judged.map((c) => c.matchRate)) ?? 'poor';
  if (others < CM_LOGO_CHECK_RULES.othersMin) {
    notes.push('no_others');
    verdict = 'poor';
  } else if (others < CM_LOGO_CHECK_RULES.othersForGood) {
    notes.push('few_others');
    if (verdict === 'good') verdict = 'caution';
  }
  if (notes.includes('uniform_background') && verdict === 'good') verdict = 'caution';
  return { verdict, lowest, others, absent, failed, notes };
}

/**
 * 代わりの録画を自動で確かめるか。ロゴが出ていない・確かめられなかった別の録画があり、
 * ロゴが出ていた別の録画が「使えます」に要る数に満たないとき。いまの録画どうしで「合っていません」なら、
 * 録画を足しても低いほうは上がらないので確かめない。
 *
 * @param judgement 今の判定
 * @returns 確かめるならtrue
 */
export function wantsCheckReplacement(judgement: CmLogoJudgement): boolean {
  if (judgement.absent + judgement.failed === 0) return false;
  if (judgement.others >= CM_LOGO_CHECK_RULES.othersForGood) return false;
  return judgement.lowest === null || judgement.lowest >= CM_LOGO_VERDICT_THRESHOLDS.caution;
}

/**
 * 録画が読めなくなって確かめられなかった別の録画か。解析に使った録画は選び直せない。
 *
 * @param check 確かめの1本
 * @returns 読めなくなった別の録画ならtrue
 */
export const isLostOtherCheck = (check: CmCheckLike): boolean =>
  !check.source && check.error === 'record_gone';

/**
 * 確かめが録画の読めなくなったことで足りないまま終わったか調べる。読めなくなった別の録画があり、ロゴが出ていた
 * 別の録画が「使えます」に要る数に満たず、いまの低いほうが目安（50 %）以上のとき、足りない本数（選び直す数）を
 * 返す。そうでなければ0（すでに「合っていません」なら録画を足しても低いほうは上がらない）。
 *
 * @param checks 確かめの結果
 * @param judgement 今の判定
 * @returns 足りない本数（選び直す数）
 */
export function missingChecksAfterLoss(
  checks: readonly CmCheckLike[],
  judgement: CmLogoJudgement,
): number {
  if (!checks.some(isLostOtherCheck)) return 0;
  if (judgement.others >= CM_LOGO_CHECK_RULES.othersForGood) return 0;
  if (judgement.lowest !== null && judgement.lowest < CM_LOGO_VERDICT_THRESHOLDS.caution) return 0;
  return CM_LOGO_CHECK_RULES.othersForGood - judgement.others;
}

/**
 * 「このロゴを使う」を押せるか。「合っていません」は使えない。
 *
 * @param verdict ロゴの判定
 * @returns 押せるならtrue
 */
export const canActivateCmLogo = (verdict: CmLogoVerdict | null): boolean =>
  verdict === 'good' || verdict === 'caution';

/**
 * 合わなくなった疑いの決まり。
 *
 * 番組ごとの検出の一致率が、minDurationMs以上の番組で続けてconsecutive本belowRate未満になったら疑う。
 * 一致率が戻れば（いちばん新しい1本がbelowRate以上）外す。
 *
 * @see docs/design/cm-detection.md §4.10
 */
export const CM_LOGO_MISMATCH_RULES = {
  minDurationMs: 20 * 60_000,
  consecutive: 3,
  belowRate: 0.5,
} as const;

/** 合わなくなった疑いの判定。mismatch：疑いを付ける、ok：外す、unknown：まだ決められない */
export type CmLogoMismatchJudgement = 'mismatch' | 'ok' | 'unknown';

/**
 * 一致率（minDurationMsに満たない番組は呼び出し側で除く）から決める。
 *
 * mismatch：疑いを付ける、ok：外す、unknown：まだ決められない（いまの状態のまま）。
 *
 * @param rates 番組ごとの検出の一致率（新しい録画から順）
 * @returns 判定
 */
export function judgeCmLogoMismatch(rates: readonly number[]): CmLogoMismatchJudgement {
  const latest = rates[0];
  if (latest === undefined) return 'unknown';
  if (latest >= CM_LOGO_MISMATCH_RULES.belowRate) return 'ok';
  const recent = rates.slice(0, CM_LOGO_MISMATCH_RULES.consecutive);
  return recent.length === CM_LOGO_MISMATCH_RULES.consecutive &&
    recent.every((rate) => rate < CM_LOGO_MISMATCH_RULES.belowRate)
    ? 'mismatch'
    : 'unknown';
}
