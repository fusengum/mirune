/**
 * CMの区間の計算。副作用なし。
 *
 * join_logo_scpが番組として残す範囲（Trim式のフレーム番号）の補集合をCMの区間にする。時刻は「フレーム番号 ×
 * フレームの長さ（1001/30000秒）」を、解析した録画の頭の最初の映像PTSからのミリ秒で持つ（dtvindexの
 * trim-planで映像のPTSに直すと、録画の欠けのあとの境界が欠けの合計だけ遅れるので、フレーム番号から数える。
 * 原点をffmpegの0秒（format.start_time）にすると、境界が音声の先行分（0.3〜0.4秒）早く出る。フレーム番号の0は最初の映像のフレーム）。
 * 再生するときは、実体ごとの再生の原点（program_media.play_origin_pts）との差で、実体の秒に直す（toMediaSeconds）。
 *
 * @see docs/design/cm-detection.md §4.5
 * @see docs/design/cm-detection.md §4.6
 * @module
 */

/** PTSは33ビットで折り返す（90kHz） */
export const PTS_MODULO = 2 ** 33;
/** PTSの周波数（Hz） */
export const PTS_HZ = 90_000;

/** 短すぎてCMとみなさない区間（ミリ秒） */
export const CM_MIN_SEGMENT_MS = 3_000;

/**
 * 番組ごとの検出の手順のバージョン（cm_analyses.method_version）。手順・ツール・JLのスクリプトを改めたら上げる。
 * 上げると、前のバージョンで調べた番組は、DRが残っていれば突き合わせで調べ直す（coordinatorのenqueueCmDetections）。
 * 現在の手順は、区間の原点を録画の頭の最初の映像PTSとする（docs/design/cm-detection.md §4.5）。
 */
export const CM_METHOD_VERSION = 2;

/**
 * 安全側の規則（docs/design/cm-detection.md §0、§4.5）：一致率がminMatchRate未満（ロゴがほとんど見つからない）か、
 * CMの合計が録画の
 * maxCmRatioを超えたら、その録画の結果を使わない。誤って番組をとばすのが最も嫌われるため。
 * 一致率の50 %：作りそこないのロゴでも30.8 %になり、番組の7割をCMとすることがある
 */
export const CM_DETECT_RULES = {
  minMatchRate: 0.5,
  maxCmRatio: 0.4,
} as const;

/** ミリ秒の区間 [startMs, endMs) */
export interface MsRange {
  /** 区間の始まり（ミリ秒） */
  startMs: number;
  /** 区間の終わり（ミリ秒） */
  endMs: number;
}

/** CMの区間 */
export interface CmSegment extends MsRange {
  /** 診断用の構成の名前（join_logo_scpのCM、Sponsorなど）。なければ省く */
  label?: string;
}

/** フレームレート（numerator / denominatorのフレーム毎秒） */
export interface FrameRate {
  /** 分子 */
  numerator: number;
  /** 分母 */
  denominator: number;
}

/**
 * a − bを90kHzのまま、折り返しを考えて近い方（−約13時間〜+約13時間）に取る。
 *
 * @param a PTS（90kHz）
 * @param b PTS（90kHz）
 * @returns 差（90kHz）
 */
export function ptsDiff(a: number, b: number): number {
  let diff = (a - b) % PTS_MODULO;
  if (diff < 0) diff += PTS_MODULO;
  if (diff >= PTS_MODULO / 2) diff -= PTS_MODULO;
  return diff;
}

/**
 * 映像のtime_baseの値を90kHzに直す。放送のTSは1/90000なのでそのままにする。
 *
 * @param value time_baseでの値
 * @param timeBase time_base
 * @returns 90kHzでの値
 */
export function toPts90k(
  value: number,
  timeBase: { numerator: number; denominator: number },
): number {
  if (timeBase.numerator === 1 && timeBase.denominator === PTS_HZ) return value;
  return Math.round((value * timeBase.numerator * PTS_HZ) / timeBase.denominator);
}

/**
 * 秒（ffprobeのstart_timeなど）を90kHzのPTSにし、33ビットに折り返す。
 *
 * @param seconds 秒
 * @returns 90kHzのPTS
 */
export function secondsToPts(seconds: number): number {
  const pts = Math.round(seconds * PTS_HZ) % PTS_MODULO;
  return pts < 0 ? pts + PTS_MODULO : pts;
}

/**
 * フレーム番号の頭の時刻を求める。フレームレートはdtvindex infoのもの（地デジ・BSは30000/1001）。
 *
 * @param frame フレーム番号
 * @param frameRate フレームレート
 * @returns 時刻（ミリ秒）
 */
export const frameToMs = (frame: number, frameRate: FrameRate): number =>
  Math.round((frame * frameRate.denominator * 1000) / frameRate.numerator);

/**
 * Trim式の範囲（両端のフレームを含む）を、ミリ秒の区間 [頭, 終わりの次のフレームの頭) にする。
 *
 * @param ranges Trim式のフレーム番号の範囲
 * @param frameRate フレームレート
 * @returns ミリ秒の区間
 */
export function frameRangesToMs(
  ranges: readonly { firstFrame: number; lastFrame: number }[],
  frameRate: FrameRate,
): MsRange[] {
  return ranges.map((range) => ({
    startMs: frameToMs(range.firstFrame, frameRate),
    endMs: frameToMs(range.lastFrame + 1, frameRate),
  }));
}

/**
 * 番組の区間の補集合を、録画の長さ [0, durationMs) の中のCMの区間にする。
 * minMsより短い区間は捨て、隣り合う（重なる）番組の区間はまとめてから補集合を取る。
 *
 * @param program 番組の区間
 * @param durationMs 録画の長さ（ミリ秒）
 * @param minMs CMとみなす区間の最小の長さ（ミリ秒）
 * @returns CMの区間
 */
export function cmSegmentsFromProgram(
  program: readonly MsRange[],
  durationMs: number,
  minMs: number = CM_MIN_SEGMENT_MS,
): MsRange[] {
  const sorted = program
    .map((range) => ({
      startMs: Math.max(0, Math.min(durationMs, range.startMs)),
      endMs: Math.max(0, Math.min(durationMs, range.endMs)),
    }))
    .filter((range) => range.endMs > range.startMs)
    .sort((a, b) => a.startMs - b.startMs);
  const segments: MsRange[] = [];
  let cursor = 0;
  for (const range of sorted) {
    if (range.startMs > cursor) segments.push({ startMs: cursor, endMs: range.startMs });
    cursor = Math.max(cursor, range.endMs);
  }
  if (cursor < durationMs) segments.push({ startMs: cursor, endMs: durationMs });
  return segments.filter((segment) => segment.endMs - segment.startMs >= minMs);
}

/**
 * CMの区間の合計を求める。
 *
 * @param segments CMの区間
 * @returns 合計（ミリ秒）
 */
export const cmTotalMs = (segments: readonly MsRange[]): number =>
  segments.reduce((sum, segment) => sum + (segment.endMs - segment.startMs), 0);

/** 検出の結果を使わない理由。logo_absent：ロゴがほとんど見つからない、implausible：CMの合計が長すぎる */
export type CmDetectSkipReason = 'logo_absent' | 'implausible';

/** 検出の結果を使うかの判定 */
export type CmDetectJudgement =
  | { ok: true; segments: MsRange[] }
  | { ok: false; reason: CmDetectSkipReason; segments: MsRange[] };

/**
 * CMの区間（もう補集合を取ったもの）に安全側の規則を当てる。
 *
 * @param input CMの区間、録画の長さ、一致率
 * @returns 使うならnull、使わないなら理由
 */
export function cmSegmentsRejection(input: {
  /** CMの区間 */
  segments: readonly MsRange[];
  /** 録画の長さ（ミリ秒） */
  durationMs: number;
  /** 一致率（0〜1） */
  matchRate: number;
}): CmDetectSkipReason | null {
  if (!(input.matchRate >= CM_DETECT_RULES.minMatchRate)) return 'logo_absent';
  if (cmTotalMs(input.segments) > input.durationMs * CM_DETECT_RULES.maxCmRatio) {
    return 'implausible';
  }
  return null;
}

/**
 * 番組ごとの検出の後処理。番組の区間からCMの区間を作り（3秒未満を捨てる）、安全側の規則で使うかを決める。
 * 録画の頭と終わりで切れた区間（前後の番組のCM）は残す。使わないときも、区間は診断のために返す。
 *
 * @param input 番組の区間、録画の長さ、一致率
 * @returns 使うかの判定と、CMの区間
 */
export function judgeCmSegments(input: {
  /** join_logo_scpが番組として残す区間 */
  program: readonly MsRange[];
  /** 録画の長さ（ミリ秒） */
  durationMs: number;
  /** 一致率（0〜1） */
  matchRate: number;
}): CmDetectJudgement {
  const segments = cmSegmentsFromProgram(input.program, input.durationMs);
  const reason = cmSegmentsRejection({ ...input, segments });
  return reason === null ? { ok: true, segments } : { ok: false, reason, segments };
}

/**
 * 区間の時刻（解析した実体の原点originPtsからのミリ秒）を、再生する実体の秒にする。
 * 式は次のとおり（docs/design/cm-detection.md §4.6）：
 *     実体の秒 = ms ÷ 1000 ＋ wrap33(originPts − playOriginPts) ÷ 90000
 * 再生する実体の原点が分からない（null）ときは差を0とする（ずれは最大0.6秒程度）。
 *
 * @param ms 解析した実体の原点からのミリ秒
 * @param originPts 解析した実体の原点のPTS（90kHz）
 * @param playOriginPts 再生する実体の原点のPTS（90kHz）。分からなければnull
 * @returns 再生する実体の秒
 */
export function toMediaSeconds(
  ms: number,
  originPts: number,
  playOriginPts: number | null,
): number {
  const offset = playOriginPts === null ? 0 : ptsDiff(originPts, playOriginPts) / PTS_HZ;
  return ms / 1000 + offset;
}

/** プレーヤーに渡すCMの区間（再生する実体の頭からの秒） */
export interface CmMediaSegment {
  /** 区間の始まり（秒） */
  startSec: number;
  /** 区間の終わり（秒） */
  endSec: number;
}

/**
 * 区間を再生する実体の秒にする。0秒より前と、durationSec（分かれば）より後は切り、空になった区間は捨てる。
 * 秒は1/1000秒に丸める。
 *
 * @param segments CMの区間（解析した実体の原点からのミリ秒）
 * @param originPts 解析した実体の原点のPTS（90kHz）
 * @param playOriginPts 再生する実体の原点のPTS（90kHz）。分からなければnull
 * @param durationSec 再生する実体の長さ（秒）。分からなければnull
 * @returns プレーヤーに渡す区間
 */
export function toMediaSegments(
  segments: readonly MsRange[],
  originPts: number,
  playOriginPts: number | null,
  durationSec: number | null = null,
): CmMediaSegment[] {
  const round = (sec: number) => Math.round(sec * 1000) / 1000;
  const limit = durationSec ?? Number.POSITIVE_INFINITY;
  return segments.flatMap((segment) => {
    const startSec = round(Math.max(0, toMediaSeconds(segment.startMs, originPts, playOriginPts)));
    const endSec = round(Math.min(limit, toMediaSeconds(segment.endMs, originPts, playOriginPts)));
    return endSec > startSec ? [{ startSec, endSec }] : [];
  });
}

/** 再生画面に出す結果を選ぶ材料（記録の1つの解析） */
export interface CmAnalysisChoice {
  /** 解析に使ったロゴのid */
  logoId: number;
  /** ロゴの世代（大きいほど新しい） */
  logoVersion: number;
  /** 解析に使ったロゴの状態（activeなど） */
  logoStatus: string;
  /** 解析の状態（done、skippedなど） */
  status: string;
  /** 結果を使わなかった理由。使ったときはnull */
  skipReason: string | null;
}

/**
 * 記録の解析のうち、再生画面に出すものを選ぶ（docs/design/cm-detection.md §4.8）。
 * 局の使用中のロゴでのdone、なければ最も新しいロゴでのdone。
 * 局がロゴを使うのをやめた（使用中のロゴがない）ときは出さない。
 * 使用中のロゴで調べて安全側の規則で使わないと決めた（logo_absent・implausible）ときは、古いロゴでのdoneがあっても
 * 選ばない（新しいロゴの判断を優先する）。
 *
 * @param analyses 記録の解析
 * @param channelHasActiveLogo 局が使用中のロゴを持つか
 * @returns 出す解析。なければnull
 */
export function pickCmAnalysis<T extends CmAnalysisChoice>(
  analyses: readonly T[],
  channelHasActiveLogo: boolean,
): T | null {
  if (!channelHasActiveLogo) return null;
  const active = analyses.filter((a) => a.logoStatus === 'active');
  const activeDone = active.find((a) => a.status === 'done');
  if (activeDone !== undefined) return activeDone;
  const rejected = (a: T) =>
    a.status === 'skipped' && (a.skipReason === 'logo_absent' || a.skipReason === 'implausible');
  if (active.some(rejected)) return null;
  const done = analyses
    .filter((a) => a.status === 'done')
    .sort((a, b) => b.logoVersion - a.logoVersion);
  return done[0] ?? null;
}
