/**
 * 取り出した録画（作業領域のsrc.ts）に、CMのツールを順に当てる。
 *
 * dtvindex build → dtvindex info → chapter_exe → logoframe → join_logo_scp の順に呼び出す。
 * logo-check（ロゴの確かめ）とcm-detect（番組ごとの検出）が使う。ツールの出力はすべて作業領域に置き、
 * 標準エラーはジョブのログ（logFile）にそのまま残す。
 *
 * 番組の範囲は、join_logo_scpのTrim式のフレーム番号 × フレームの長さを、録画のffmpegの0秒（format.start_time）からの
 * 時刻とする。dtvindexのtrim-planで映像のPTSに直すと、録画の欠けのあとの境界が欠けの合計だけ遅れるため。
 * 原点（format.start_time）は呼び出す側がffprobeで読む。
 *
 * @see docs/design/cm-detection.md §4.5
 * @module
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runChecked } from '../process/run';
import { JL_STANDARD_SCRIPT, type CmToolchain } from '../toolchain';
import { chapterExeArgs } from './chapter-exe';
import { type MsRange, frameRangesToMs, frameToMs } from '@mirune/shared/domain';
import { type DtvIndexInfo, buildIndexArgs, indexPathOf, infoArgs, parseInfo } from './dtvindex';
import {
  type JlscpRow,
  type TrimRange,
  joinLogoScpArgs,
  parseJlscp,
  parseTrimAvs,
} from './join-logo-scp';
import { type LogoSpan, logoMatchRate, logoframeArgs, parseLogoframeOutput } from './logoframe';
import { CM_KILL_GRACE_MS, type LowPriorityTools, lowPriority } from './priority';

/** {@link runCmPipeline}の入力 */
export interface CmPipelineInput {
  /** CMのツールの実行ファイルとJLのスクリプトのディレクトリ */
  toolchain: CmToolchain;
  /** 低い優先度で動かすためのコマンド */
  priority: LowPriorityTools;
  /** 作業領域（src.tsと同じディレクトリ） */
  workDir: string;
  /** 録画（MPEG-2のTS） */
  media: string;
  /** ロゴのデータ（.lgd） */
  logo: string;
  /** ツールの標準エラーを残すファイル（ジョブのログ） */
  logFile?: string;
  /** 中断のシグナル */
  signal?: AbortSignal;
  /** ツールごとの時間切れ（ミリ秒。既定3時間。長い番組の索引とlogoframeの検出がいちばん長い） */
  timeoutMs?: number;
  /** 段階が変わるたびに呼ぶ（進み具合の表示） */
  onStage?: (stage: CmPipelineStage) => void;
  /**
   * 索引を読んだあとに呼ぶ。falseを返せば、そこで止める（録画の大きさがロゴと違うとき、重い検出を当てない）。
   * 止めたときは{@link CmPipelineStopped}を投げる
   */
  afterIndex?: (info: DtvIndexInfo) => boolean;
}

/** パイプラインの段階。index（索引）、chapter（無音と場面）、logo（ロゴの区間）、structure（構成の解析） */
export type CmPipelineStage = 'index' | 'chapter' | 'logo' | 'structure';

/** afterIndexがfalseを返して止めた */
export class CmPipelineStopped extends Error {
  /**
   * @param info 読んだ索引の内容
   */
  constructor(readonly info: DtvIndexInfo) {
    super('索引を読んだところで止めた');
    this.name = 'CmPipelineStopped';
  }
}

/** {@link runCmPipeline}の結果 */
export interface CmPipelineResult {
  /** 索引の内容 */
  info: DtvIndexInfo;
  /** ロゴが出ていた区間 */
  logoSpans: LogoSpan[];
  /** 一致率（0〜1） */
  matchRate: number;
  /** 番組として残す範囲（Trim式）。空なら、録画全体がCMと判定された */
  programRanges: TrimRange[];
  /** 番組の範囲（録画のffmpegの0秒からのミリ秒） */
  programMs: MsRange[];
  /** 録画の長さ（フレーム数 × フレームの長さ。ミリ秒） */
  durationMs: number;
  /** 構成の解析（jlscp.txt） */
  structure: JlscpRow[];
  /** 段階ごとの経過時間（秒） */
  timings: Record<CmPipelineStage, number>;
}

const DEFAULT_TIMEOUT_MS = 3 * 3_600_000;

/**
 * 録画にCMのツールを順に当てて、番組の範囲を求める。
 *
 * @param input 入力
 * @returns 番組の範囲と、ロゴの区間、構成、経過時間
 * @throws `afterIndex`がfalseを返したとき（{@link CmPipelineStopped}）。ツールの失敗、出力が読めないとき（{@link CmOutputError}）、中断のシグナルが出たとき
 */
export async function runCmPipeline(input: CmPipelineInput): Promise<CmPipelineResult> {
  const { toolchain, workDir, media } = input;
  const timings: Record<CmPipelineStage, number> = {
    index: 0,
    chapter: 0,
    logo: 0,
    structure: 0,
  };
  const exec = async (stage: CmPipelineStage, command: string, args: string[], capture = false) => {
    input.signal?.throwIfAborted();
    input.onStage?.(stage);
    const wrapped = lowPriority(input.priority, command, args);
    const result = await runChecked({
      command: wrapped.command,
      args: wrapped.args,
      cwd: workDir,
      timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      captureStdout: capture,
      killGraceMs: CM_KILL_GRACE_MS,
      ...(input.logFile === undefined ? {} : { logFile: input.logFile }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    timings[stage] += Math.round(result.durationMs / 100) / 10;
    return result;
  };

  const index = indexPathOf(media);
  await exec('index', toolchain.dtvindex, buildIndexArgs(media));
  const info = parseInfo((await exec('index', toolchain.dtvindex, infoArgs(index), true)).stdout);
  if (input.afterIndex !== undefined && !input.afterIndex(info)) throw new CmPipelineStopped(info);

  const chapter = join(workDir, 'chapter.txt');
  await exec('chapter', toolchain.chapterExe, chapterExeArgs({ media, output: chapter }));

  const logoOut = join(workDir, 'logoframe.txt');
  await exec(
    'logo',
    toolchain.logoframe,
    logoframeArgs({ media, logo: input.logo, output: logoOut }),
  );
  const logoSpans = parseLogoframeOutput(await readFile(logoOut, 'utf8'));

  const trimAvs = join(workDir, 'cut.avs');
  const jlscpPath = join(workDir, 'jlscp.txt');
  await exec(
    'structure',
    toolchain.joinLogoScp,
    joinLogoScpArgs({
      logoframe: logoOut,
      chapter,
      jlDir: toolchain.jlDir,
      script: JL_STANDARD_SCRIPT,
      trimAvs,
      jlscp: jlscpPath,
    }),
  );
  const programRanges = parseTrimAvs(await readFile(trimAvs, 'utf8'));
  const structure = parseJlscp(await readFile(jlscpPath, 'utf8'));

  return {
    info,
    logoSpans,
    matchRate: logoMatchRate(logoSpans, info.frameCount),
    programRanges,
    programMs: frameRangesToMs(programRanges, info.frameRate),
    durationMs: frameToMs(info.frameCount, info.frameRate),
    structure,
    timings,
  };
}

/**
 * CMの区間に、いちばん重なるjoin_logo_scpの構成の名前（番組の「L」以外）を添える
 *
 * @param segment CMの区間
 * @param rows 構成の行
 * @param info 索引の内容（フレームレートのみ使う）
 * @returns 構成の名前（40文字まで）。重なる行がなければundefined
 */
export function structureLabelOf(
  segment: MsRange,
  rows: readonly JlscpRow[],
  info: Pick<DtvIndexInfo, 'frameRate'>,
): string | undefined {
  let best: { label: string; overlap: number } | null = null;
  for (const row of rows) {
    if (row.label === '' || row.label === 'L') continue;
    const from = Math.max(segment.startMs, frameToMs(row.startFrame, info.frameRate));
    const to = Math.min(segment.endMs, frameToMs(row.endFrame + 1, info.frameRate));
    if (to > from && (best === null || to - from > best.overlap)) {
      best = { label: row.label, overlap: to - from };
    }
  }
  return best?.label.slice(0, 40);
}
