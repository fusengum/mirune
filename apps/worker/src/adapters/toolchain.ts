/**
 * 外部ツール（tsreplace、ffmpeg、エンコーダー、CMの検出ツールなど）の場所の解決と、バージョンの取得。
 *
 * 実行ファイルは、環境変数（MIRUNE_BIN_○○）→ PATHの順に探す。バージョンは各ツールを`--version`などで呼んで取る。
 *
 * @see docs/design/cm-detection.md §4.5
 * @module
 */
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { run } from './process/run';

/** 変換に必ず要るツール。エンコーダー（nvencc、qsvencc、vceenccのどれか1つ。ソフトウェアはffmpeg）は別に探す */
export const toolNames = ['tsreplace', 'ffmpeg', 'ffprobe'] as const;
/** 変換に必ず要るツールの名前 */
export type ToolName = (typeof toolNames)[number];

/**
 * なくてもworkerが動くツール。mirakc-aribは局ロゴを集めるcoordinatorだけが使う
 * （mirakcの公式イメージから持ち込む。なければ局ロゴを集めない）。pg_dump・pg_restoreは設定と番組情報
 * （DB）のバックアップと戻しに使う（イメージにpostgresql-clientを入れてある。なければバックアップが失敗して通知する）。
 * nvidia-smiはGPUが見えているかの定期の確認に使う（NVIDIA Container Toolkitがコンテナに入れる。なければ定期の確認をしない）。
 * tsreadexは放送画質の再生でffmpegの前に通す（イメージに入れてある。なければ通さずに流す）
 */
export type OptionalToolName =
  | 'nvencc'
  | 'tsreadex'
  | 'qsvencc'
  | 'vceencc'
  | 'mirakc-arib'
  | 'pg_dump'
  | 'pg_restore'
  | 'nvidia-smi'
  | CmToolName;

/**
 * CMの位置を調べるツール。4つ揃い、JLのスクリプトのディレクトリが見つかるworkerだけが
 * CMのジョブ（cm-logo、cm-detect）を取り、workers.capabilitiesに`cm`を載せる。なくても変換や再生は動く
 *
 * @see docs/design/cm-detection.md §4.5
 */
export const cmToolNames = ['dtvindex', 'chapter_exe', 'logoframe', 'join_logo_scp'] as const;
/** CMの位置を調べるツールの名前 */
export type CmToolName = (typeof cmToolNames)[number];

/** 実行ファイルを指す環境変数。なければPATHから探す */
const overrideVariables: Record<ToolName | OptionalToolName, string> = {
  'mirakc-arib': 'MIRUNE_BIN_MIRAKC_ARIB',
  pg_dump: 'MIRUNE_BIN_PG_DUMP',
  pg_restore: 'MIRUNE_BIN_PG_RESTORE',
  'nvidia-smi': 'MIRUNE_BIN_NVIDIA_SMI',
  dtvindex: 'MIRUNE_BIN_DTVINDEX',
  chapter_exe: 'MIRUNE_BIN_CHAPTER_EXE',
  logoframe: 'MIRUNE_BIN_LOGOFRAME',
  join_logo_scp: 'MIRUNE_BIN_JOIN_LOGO_SCP',
  tsreplace: 'MIRUNE_BIN_TSREPLACE',
  tsreadex: 'MIRUNE_BIN_TSREADEX',
  nvencc: 'MIRUNE_BIN_NVENCC',
  qsvencc: 'MIRUNE_BIN_QSVENCC',
  vceencc: 'MIRUNE_BIN_VCEENCC',
  ffmpeg: 'MIRUNE_BIN_FFMPEG',
  ffprobe: 'MIRUNE_BIN_FFPROBE',
};

/** PATH上の実行ファイルの名前（NVEncCはdebが`nvencc`を入れる） */
const executableNames: Record<ToolName | OptionalToolName, string> = {
  'mirakc-arib': 'mirakc-arib',
  pg_dump: 'pg_dump',
  pg_restore: 'pg_restore',
  'nvidia-smi': 'nvidia-smi',
  dtvindex: 'dtvindex',
  chapter_exe: 'chapter_exe',
  logoframe: 'logoframe',
  join_logo_scp: 'join_logo_scp',
  tsreplace: 'tsreplace',
  tsreadex: 'tsreadex',
  nvencc: 'nvencc',
  qsvencc: 'qsvencc',
  vceencc: 'vceencc',
  ffmpeg: 'ffmpeg',
  ffprobe: 'ffprobe',
};

/**
 * 実行できる通常ファイルか
 *
 * @param path 調べるパス
 * @returns 実行権限のある通常ファイルなら真
 */
function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * ツールの実行ファイルを探す。環境変数で指定があればそれだけを見て、なければPATHを順に探す
 *
 * @param name ツールの名前
 * @param env 環境変数。省略時はprocess.env
 * @returns 実行ファイルのパス。見つからなければnull
 */
export function resolveTool(
  name: ToolName | OptionalToolName,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const override = env[overrideVariables[name]];
  if (override !== undefined && override !== '') return isExecutable(override) ? override : null;
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue;
    const candidate = join(dir, executableNames[name]);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/** 変換に必ず要るツールの実行ファイルのパス */
export type Toolchain = Record<ToolName, string>;

/**
 * 変換に必ず要るツールをすべて探す
 *
 * @param env 環境変数。省略時はprocess.env
 * @returns すべて見つかれば`toolchain`、欠けていれば`toolchain: null`と欠けたツールの名前
 */
export function resolveToolchain(
  env: Record<string, string | undefined> = process.env,
): { toolchain: Toolchain; missing: [] } | { toolchain: null; missing: ToolName[] } {
  const found = toolNames.map((name) => [name, resolveTool(name, env)] as const);
  const missing = found.filter(([, path]) => path === null).map(([name]) => name);
  if (missing.length > 0) return { toolchain: null, missing };
  return { toolchain: Object.fromEntries(found) as Toolchain, missing: [] };
}

/**
 * 起動時にバージョンを取る（ログとworkers.capabilities用）
 *
 * @param toolchain 変換に必ず要るツールのパス
 * @returns ツールごとのバージョンの行。取れなければnull
 */
export async function detectVersions(
  toolchain: Toolchain,
): Promise<Record<ToolName, string | null>> {
  const first = async (command: string, args: string[]) => {
    try {
      const result = await run({ command, args, captureStdout: true, timeoutMs: 15_000 });
      if (result.exitCode !== 0) return null;
      return result.stdout.split('\n')[0]?.trim() ?? null;
    } catch {
      return null;
    }
  };
  return {
    tsreplace: await first(toolchain.tsreplace, ['--version']),
    ffmpeg: await first(toolchain.ffmpeg, ['-version']),
    ffprobe: await first(toolchain.ffprobe, ['-version']),
  };
}

/**
 * エンコーダー（NVEncCなど）のバージョンを取る（ログ用）
 *
 * @param command エンコーダーのコマンド（パス）
 * @returns バージョンの行。取れなければnull
 */
export async function detectEncoderVersion(command: string): Promise<string | null> {
  try {
    const result = await run({
      command,
      args: ['--version'],
      captureStdout: true,
      timeoutMs: 15_000,
    });
    return result.exitCode === 0 ? (result.stdout.split('\n')[0]?.trim() ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * JLのスクリプトのうち、検出に使うもの。ディレクトリの確かめにも使う
 *
 * @see docs/design/cm-detection.md §4.5
 */
export const JL_STANDARD_SCRIPT = 'JL_標準.txt';

/** JLのスクリプトのディレクトリを指す環境変数。なければjoin_logo_scpの隣の`../share/join_logo_scp/JL` */
const JL_DIR_VARIABLE = 'MIRUNE_JL_DIR';

/** CMの検出ツールの実行ファイルのパス */
export interface CmToolchain {
  dtvindex: string;
  chapterExe: string;
  logoframe: string;
  joinLogoScp: string;
  /** JLのスクリプトのディレクトリ（JL_標準.txtがある） */
  jlDir: string;
}

/**
 * JLのディレクトリに標準のスクリプトがあるか
 *
 * @param dir JLのスクリプトのディレクトリ
 * @returns あれば真
 */
const hasStandardScript = (dir: string): boolean => {
  try {
    return statSync(join(dir, JL_STANDARD_SCRIPT)).isFile();
  } catch {
    return false;
  }
};

/**
 * JLのディレクトリを決める：環境変数、なければjoin_logo_scpの実行ファイルからの相対の場所
 *
 * @param joinLogoScp join_logo_scpの実行ファイルのパス。なければnull
 * @param env 環境変数。省略時はprocess.env
 * @returns JLのディレクトリ。見つからなければnull
 */
export function resolveJlDir(
  joinLogoScp: string | null,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const override = env[JL_DIR_VARIABLE];
  if (override !== undefined && override !== '')
    return hasStandardScript(override) ? override : null;
  if (joinLogoScp === null) return null;
  const candidate = join(dirname(joinLogoScp), '..', 'share', 'join_logo_scp', 'JL');
  return existsSync(candidate) && hasStandardScript(candidate) ? candidate : null;
}

/**
 * CMのツールを探す：環境変数（MIRUNE_BIN_DTVINDEXなど）→ PATHの順。JLのディレクトリはMIRUNE_JL_DIR → 実行ファイルの隣。
 * 1つでも欠ければ、欠けたものの名前を返す（JLのディレクトリは`jl`）
 *
 * @param env 環境変数。省略時はprocess.env
 * @returns 揃えば`toolchain`、欠ければ`toolchain: null`と欠けたものの名前
 */
export function resolveCmToolchain(
  env: Record<string, string | undefined> = process.env,
): { toolchain: CmToolchain; missing: [] } | { toolchain: null; missing: string[] } {
  const found = Object.fromEntries(
    cmToolNames.map((name) => [name, resolveTool(name, env)]),
  ) as Record<CmToolName, string | null>;
  const jlDir = resolveJlDir(found.join_logo_scp, env);
  const missing: string[] = cmToolNames.filter((name) => found[name] === null);
  if (jlDir === null) missing.push('jl');
  const { dtvindex, chapter_exe: chapterExe, logoframe, join_logo_scp: joinLogoScp } = found;
  if (
    missing.length > 0 ||
    dtvindex === null ||
    chapterExe === null ||
    logoframe === null ||
    joinLogoScp === null ||
    jlDir === null
  ) {
    return { toolchain: null, missing };
  }
  return { toolchain: { dtvindex, chapterExe, logoframe, joinLogoScp, jlDir }, missing: [] };
}

/**
 * ツールの出力（標準出力・標準エラー）から、バージョンの書かれた最初の行を拾う
 *
 * @param text ツールの出力
 * @param pattern バージョンの行にあたる正規表現
 * @returns 最初に一致した部分。なければnull
 */
export function pickVersionLine(text: string, pattern: RegExp): string | null {
  for (const line of text.split(/\r?\n/)) {
    const match = pattern.exec(line.trim());
    if (match !== null) return match[0];
  }
  return null;
}

/**
 * CMのツールのバージョンを取る（ログとworkers.capabilities用）。chapter_exeはバージョンを出さないので含めない。
 * dtvindexは引数なしで使い方の頭に、logoframeは起動時に標準エラーへ、join_logo_scpは`-ver`で出す
 *
 * @param toolchain CMのツールのパス
 * @returns ツールごとのバージョンの行。取れなければnull
 */
export async function detectCmVersions(
  toolchain: CmToolchain,
): Promise<Record<'dtvindex' | 'logoframe' | 'joinLogoScp', string | null>> {
  const probe = async (command: string, args: string[], pattern: RegExp) => {
    try {
      const result = await run({ command, args, captureStdout: true, timeoutMs: 15_000 });
      return pickVersionLine(`${result.stdout}\n${result.stderrTail}`, pattern);
    } catch {
      return null;
    }
  };
  return {
    dtvindex: await probe(toolchain.dtvindex, [], /^dtvindex \S+/),
    logoframe: await probe(toolchain.logoframe, [], /^logoframe \S+/),
    joinLogoScp: await probe(toolchain.joinLogoScp, ['-ver'], /^join_logo_scp ver\S+/),
  };
}

/**
 * workers.capabilitiesの`cm`に載せるものを作る
 *
 * @param env 環境変数。省略時はprocess.env
 * @returns ツールのバージョン。ツールが揃わなければnull（その能力を載せない）
 */
export async function cmCapability(
  env: Record<string, string | undefined> = process.env,
): Promise<{ versions: Record<string, string | null> } | null> {
  const { toolchain } = resolveCmToolchain(env);
  if (toolchain === null) return null;
  return { versions: await detectCmVersions(toolchain) };
}
