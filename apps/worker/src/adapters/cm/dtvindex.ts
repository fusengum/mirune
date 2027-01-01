/**
 * dtvindex（tobitti0/dtvindex）の引数の組み立てと出力の読み取り。
 *
 * - build：索引（.dtvi）を作る。chapter_exeとlogoframeは、入力の隣の`<入力>.dtvi`を自分で探して使い回すので、
 *   同じ名前（既定の出力先）に作る
 * - info：索引の中身（符号化の大きさ、フレーム数、フレームレート）を「名前<TAB>値」の行で出す
 * - trim-plan：join_logo_scpのTrim式を、番組の区間ごとのPTSの表（plan.tsv）にする
 *
 * 呼び出す外部コマンドはdtvindex。
 *
 * @see docs/design/cm-detection.md §4.5
 * @module
 */

/**
 * 索引のパスを求める。chapter_exeとlogoframeが探す名前（dtvindexの既定の出力先と同じ）
 *
 * @param media 入力動画のパス
 * @returns 索引（.dtvi）のパス
 */
export const indexPathOf = (media: string): string => `${media}.dtvi`;

/**
 * `dtvindex build`の引数を作る。
 *
 * @param media 入力動画のパス
 * @returns dtvindexの引数
 */
export const buildIndexArgs = (media: string): string[] => ['build', media];

/**
 * `dtvindex info`の引数を作る。
 *
 * @param index 索引（.dtvi）のパス
 * @returns dtvindexの引数
 */
export const infoArgs = (index: string): string[] => ['info', index];

/**
 * `dtvindex trim-plan`の引数を作る。
 *
 * @param input 入力動画（`media`）、索引（`index`）、Trim式（`trimAvs`）、フィルターグラフと区間の表の出力先
 * @returns dtvindexの引数
 */
export function trimPlanArgs(input: {
  media: string;
  index: string;
  trimAvs: string;
  filterGraph: string;
  plan: string;
}): string[] {
  return [
    'trim-plan',
    input.media,
    input.index,
    input.trimAvs,
    '-o',
    input.filterGraph,
    '--plan',
    input.plan,
    '--video-only',
  ];
}

/** 分数 */
export interface Rational {
  /** 分子（正の数） */
  numerator: number;
  /** 分母（正の数） */
  denominator: number;
}

/** `dtvindex info`が出す索引の内容 */
export interface DtvIndexInfo {
  /** 符号化の幅（ピクセル） */
  width: number;
  /** 符号化の高さ（ピクセル） */
  height: number;
  /** フレーム数 */
  frameCount: number;
  /** フレームレート（フレーム毎秒） */
  frameRate: Rational;
  /** 映像のtime_base（秒） */
  timeBase: Rational;
}

/** CMのツールの出力が読めなかった */
export class CmOutputError extends Error {
  /**
   * @param message 読めなかった理由
   */
  constructor(message: string) {
    super(message);
    this.name = 'CmOutputError';
  }
}

function parseRational(text: string | undefined, what: string): Rational {
  const match = /^(\d+)\/(\d+)$/.exec(text ?? '');
  const numerator = Number(match?.[1]);
  const denominator = Number(match?.[2]);
  if (match === null || numerator <= 0 || denominator <= 0) {
    throw new CmOutputError(`${what}が読めない: ${text ?? '（なし）'}`);
  }
  return { numerator, denominator };
}

/**
 * 「名前<TAB>値」の行を読む（同じ名前は最初のもの）
 *
 * @param text 行の並び
 * @returns 名前ごとの値
 */
function parseFields(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    const name = line.slice(0, tab).trim();
    if (!fields.has(name)) fields.set(name, line.slice(tab + 1).trim());
  }
  return fields;
}

/**
 * `dtvindex info`の標準出力を読む
 *
 * @param text 標準出力
 * @returns 索引の内容
 * @throws 大きさ・フレーム数・フレームレート・time_baseが読めないとき（{@link CmOutputError}）
 */
export function parseInfo(text: string): DtvIndexInfo {
  const fields = parseFields(text);
  const dimensions = /^(\d+)x(\d+)$/.exec(fields.get('dimensions') ?? '');
  if (dimensions === null) {
    throw new CmOutputError(
      `dtvindex infoの大きさが読めない: ${fields.get('dimensions') ?? '（なし）'}`,
    );
  }
  const frameCount = Number(fields.get('frame_count'));
  if (!Number.isInteger(frameCount) || frameCount <= 0) {
    throw new CmOutputError(
      `dtvindex infoのフレーム数が読めない: ${fields.get('frame_count') ?? '（なし）'}`,
    );
  }
  return {
    width: Number(dimensions[1]),
    height: Number(dimensions[2]),
    frameCount,
    frameRate: parseRational(fields.get('frame_rate'), 'dtvindex infoのフレームレート'),
    timeBase: parseRational(fields.get('time_base'), 'dtvindex infoのtime_base'),
  };
}

/** 番組の区間1つ（plan.tsvの1行） */
export interface TrimPlanSegment {
  /** 最初のフレーム */
  firstFrame: number;
  /** 最後のフレーム（含む） */
  lastFrame: number;
  /** 区間の開始。timestampOriginPtsからの値（映像のtime_baseの単位） */
  startPts: number;
  /** 区間の終わり。timestampOriginPtsからの値（映像のtime_baseの単位） */
  endPts: number;
}

/** plan.tsvの内容 */
export interface TrimPlan {
  /** 映像のtime_base（秒） */
  timeBase: Rational;
  /** 区間のPTSの原点（映像と音声の頭の早い方）。映像のtime_baseの単位の、放送のPTS */
  timestampOriginPts: number;
  /** 番組の区間 */
  segments: TrimPlanSegment[];
}

const integerField = (value: string | undefined, what: string): number => {
  const parsed = Number(value);
  if (value === undefined || value === '' || !Number.isSafeInteger(parsed)) {
    throw new CmOutputError(`plan.tsvの${what}が読めない: ${value ?? '（なし）'}`);
  }
  return parsed;
};

/**
 * `trim-plan --plan`の表（plan.tsv）を読む。頭は`DTVTRIM_PLAN<TAB>1`、名前と値の行のあとに`SEGMENTS`、
 * 列の名前の行、区間の行、`END`が続く（dtvindexのdocs/trim-plan.md）
 *
 * @param text plan.tsvの内容
 * @returns 区間の表
 * @throws 形が違うとき、必要な行や列がないとき、区間の数が合わないとき（{@link CmOutputError}）
 */
export function parseTrimPlan(text: string): TrimPlan {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== 'DTVTRIM_PLAN\t1') {
    throw new CmOutputError(`plan.tsvの形が違う: ${lines[0] ?? '（空）'}`);
  }
  const marker = lines.findIndex((line) => line.trim() === 'SEGMENTS');
  if (marker < 0) throw new CmOutputError('plan.tsvにSEGMENTSがない');
  const fields = parseFields(lines.slice(1, marker).join('\n'));
  const columns = (lines[marker + 1] ?? '').trim().split('\t');
  const column = (name: string) => {
    const at = columns.indexOf(name);
    if (at < 0) throw new CmOutputError(`plan.tsvに列${name}がない`);
    return at;
  };
  const first = column('first_frame');
  const last = column('last_frame');
  const start = column('start_pts');
  const end = column('end_pts');
  const segments: TrimPlanSegment[] = [];
  let ended = false;
  for (const line of lines.slice(marker + 2)) {
    const trimmed = line.trim();
    if (trimmed === 'END') {
      ended = true;
      break;
    }
    if (trimmed === '') continue;
    const cells = trimmed.split('\t');
    segments.push({
      firstFrame: integerField(cells[first], 'first_frame'),
      lastFrame: integerField(cells[last], 'last_frame'),
      startPts: integerField(cells[start], 'start_pts'),
      endPts: integerField(cells[end], 'end_pts'),
    });
  }
  if (!ended) throw new CmOutputError('plan.tsvが途中で切れている（ENDがない）');
  const count = integerField(fields.get('segment_count'), 'segment_count');
  if (count !== segments.length) {
    throw new CmOutputError(`plan.tsvの区間の数が合わない（${count} / ${segments.length}）`);
  }
  return {
    timeBase: parseRational(fields.get('video_time_base'), 'plan.tsvのvideo_time_base'),
    timestampOriginPts: integerField(fields.get('timestamp_origin_pts'), 'timestamp_origin_pts'),
    segments,
  };
}
