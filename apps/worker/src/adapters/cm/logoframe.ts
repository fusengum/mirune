/**
 * logoframe（tobitti0/logoframe 1.21）の引数の組み立てと出力の読み取り。
 *
 * 入力の動画は、隣の`<入力>.dtvi`（dtvindexの索引）があれば使い回す。.lgdは`-logo`で渡す
 * （`-channel`の自動生成は使わない。ロゴのデータは利用者が画面で作る）。
 * 呼び出す外部コマンドはlogoframe。
 *
 * `-oa`の出力は、ロゴの表示の開始（S）と終了（E）の行の組：
 *   フレーム番号  S|E  フェードのフレーム数  ALL|TOP|BTM  候補の範囲の始め  終わり
 *
 * @see docs/design/cm-detection.md §4.4
 * @see docs/design/cm-detection.md §4.5
 * @module
 */

import { CmOutputError } from './dtvindex';

/**
 * logoframeの引数を作る。
 *
 * @param input 入力動画（`media`）、ロゴのデータ（`logo`、.lgd）、`-oa`の出力先（`output`）
 * @returns logoframeの引数
 */
export function logoframeArgs(input: { media: string; logo: string; output: string }): string[] {
  return [input.media, '-logo', input.logo, '-oa', input.output];
}

/** ロゴが出ていた区間 */
export interface LogoSpan {
  /** ロゴが出始めたフレーム（共通フレーム番号、0始まり） */
  startFrame: number;
  /** ロゴが出ていた最後のフレーム（含む） */
  endFrame: number;
  /** 開始のフェードのフレーム数（なければ0） */
  fadeIn: number;
  /** 終了のフェードのフレーム数（なければ0） */
  fadeOut: number;
}

const LINE = /^\s*(\d+)\s+([SE])\s+(\d+)\s+(ALL|TOP|BTM)\s+(\d+)\s+(\d+)\s*$/;

/**
 * `-oa`の出力を読む。開始と終了は必ず組で出る（組にならない行があれば読めないものとする）
 *
 * @param text `-oa`の出力
 * @returns ロゴが出ていた区間
 * @throws 行が読めないとき、開始と終了が組にならないとき（{@link CmOutputError}）
 */
export function parseLogoframeOutput(text: string): LogoSpan[] {
  const spans: LogoSpan[] = [];
  let open: { frame: number; fade: number } | null = null;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === '') continue;
    const match = LINE.exec(raw);
    if (match === null) throw new CmOutputError(`logoframeの出力が読めない: ${raw}`);
    const frame = Number(match[1]);
    const fade = Number(match[3]);
    if (match[2] === 'S') {
      if (open !== null) throw new CmOutputError(`logoframeの出力で開始が続いた: ${raw}`);
      open = { frame, fade };
      continue;
    }
    if (open === null || frame < open.frame) {
      throw new CmOutputError(`logoframeの出力で終了の前に開始がない: ${raw}`);
    }
    spans.push({ startFrame: open.frame, endFrame: frame, fadeIn: open.fade, fadeOut: fade });
    open = null;
  }
  if (open !== null) throw new CmOutputError('logoframeの出力が開始で終わっている');
  return spans;
}

/**
 * 一致率（0〜1）を求める。ロゴが映っていたフレームの合計 ÷ 録画のフレーム数（logoframeのmatchと同じ定義）。
 * 区間が重なっていても二重には数えない
 *
 * @param spans ロゴが出ていた区間
 * @param frameCount 録画のフレーム数
 * @returns 一致率（0〜1）。フレーム数が0以下なら0
 */
export function logoMatchRate(spans: readonly LogoSpan[], frameCount: number): number {
  if (frameCount <= 0) return 0;
  const sorted = [...spans].sort((a, b) => a.startFrame - b.startFrame);
  let covered = 0;
  let reach = -1;
  for (const span of sorted) {
    const from = Math.max(span.startFrame, reach + 1, 0);
    const to = Math.min(span.endFrame, frameCount - 1);
    if (to >= from) covered += to - from + 1;
    reach = Math.max(reach, span.endFrame);
  }
  return Math.min(1, covered / frameCount);
}

/** logoframeの標準エラーから読んだ内容 */
export interface LogoframeStderr {
  /** 起動時の見出し（`logoframe 1.21`） */
  version: string | null;
  /** 入力の大きさとフレーム数（`<入力>: 1440x1080, 30000/1001 fps, 53769 frames [...]`） */
  input: { width: number; height: number; frames: number } | null;
  /** `-channel`のときだけ出る一致率（`managed logo: v0001 match=83.20%`）。最後のもの（0〜1） */
  match: number | null;
  /** `error: ...`、`warning:no logo found(...)`などの行 */
  problems: string[];
}

/**
 * logoframeの標準エラーを読む（見出し、入力の情報、一致率、エラーと警告）
 *
 * @param text 標準エラー
 * @returns 読めた内容
 */
export function parseLogoframeStderr(text: string): LogoframeStderr {
  let version: string | null = null;
  let input: LogoframeStderr['input'] = null;
  let match: number | null = null;
  const problems: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') continue;
    const head = /^logoframe (\S+)$/.exec(line);
    if (head !== null && version === null) {
      version = head[1] ?? null;
      continue;
    }
    const info = /: (\d+)x(\d+), .*?(\d+) frames \[/.exec(line);
    if (info !== null) {
      input = { width: Number(info[1]), height: Number(info[2]), frames: Number(info[3]) };
      continue;
    }
    const rate = /managed logo: v\d+ (?:retry )?match=(\d+(?:\.\d+)?)%/.exec(line);
    if (rate !== null) {
      match = Math.round(Number(rate[1]) * 100) / 10_000;
      continue;
    }
    if (/^(error|warning)\s*:/i.test(line) || line.startsWith('Forced Exit')) problems.push(line);
  }
  return { version, input, match, problems };
}
