/**
 * join_logo_scp（tobitti0/join_logo_scp 5.1.1）の引数の組み立てと出力の読み取り。
 *
 * logoframeのロゴの区間（-inlogo）とchapter_exeの無音・場面（-inscp）から、番組として残す範囲をAviSynthのTrim式
 * （cut.avs）に、構成の解析（-oscp、jlscp.txt）を15秒単位の行に書く。
 * 呼び出す外部コマンドはjoin_logo_scp。
 *
 * @see docs/design/cm-detection.md §4.5
 * @module
 */

import { join } from 'node:path';
import { CmOutputError } from './dtvindex';

/**
 * join_logo_scpの引数を作る。
 *
 * @param input logoframeの出力（`logoframe`）、chapter_exeの出力（`chapter`）、スクリプトの指定、Trim式と構成の出力先
 * @returns join_logo_scpの引数
 */
export function joinLogoScpArgs(input: {
  logoframe: string;
  chapter: string;
  /** JLのスクリプトのディレクトリ（toolchainのjlDir） */
  jlDir: string;
  /** 使うスクリプトの名前（既定はJL_標準.txt） */
  script: string;
  trimAvs: string;
  jlscp: string;
}): string[] {
  return [
    '-inlogo',
    input.logoframe,
    '-inscp',
    input.chapter,
    '-incmd',
    join(input.jlDir, input.script),
    '-o',
    input.trimAvs,
    '-oscp',
    input.jlscp,
  ];
}

/** jlscp.txtの1行（15秒単位などの構成の1単位） */
export interface JlscpRow {
  /** 単位の最初のフレーム */
  startFrame: number;
  /** 単位の最後のフレーム（含む） */
  endFrame: number;
  /** 単位の長さ（秒） */
  seconds: number;
  /** 単位の秒数からのずれ（フレーム） */
  errorFrames: number;
  /** 単位の中でロゴが出ていた秒数 */
  logoSeconds: number;
  /** 推測した構成（`CM`、`L`、`Nologo`、`Sponsor(add)`など）。なければ空 */
  label: string;
}

const ROW = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s*(?::(.*))?$/;

/**
 * `-oscp`の出力（jlscp.txt）を読む
 *
 * @param text jlscp.txtの内容
 * @returns 構成の行
 * @throws 行が読めないとき（{@link CmOutputError}）
 */
export function parseJlscp(text: string): JlscpRow[] {
  const rows: JlscpRow[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === '') continue;
    const match = ROW.exec(raw);
    if (match === null) throw new CmOutputError(`join_logo_scpの構成の行が読めない: ${raw}`);
    rows.push({
      startFrame: Number(match[1]),
      endFrame: Number(match[2]),
      seconds: Number(match[3]),
      errorFrames: Number(match[4]),
      logoSeconds: Number(match[5]),
      label: (match[6] ?? '').trim(),
    });
  }
  return rows;
}

/** 番組として残すフレームの範囲 */
export interface TrimRange {
  /** 最初のフレーム */
  firstFrame: number;
  /** 最後のフレーム（含む） */
  lastFrame: number;
}

/**
 * Trim式（cut.avs）から番組の範囲を読む。`Trim(a,b) ++ Trim(c,d)`の形のみ（コメントは除く）。
 * 範囲がひとつもない（録画全体がCMと判定された）ときは空の配列
 *
 * @param text cut.avsの内容
 * @returns 番組の範囲
 * @throws 範囲が逆になっているとき（{@link CmOutputError}）
 */
export function parseTrimAvs(text: string): TrimRange[] {
  const body = text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/(#|\/\/).*$/, ''))
    .join('\n');
  const ranges: TrimRange[] = [];
  for (const match of body.matchAll(/trim\s*\(\s*(\d+)\s*,\s*(\d+)\s*\)/gi)) {
    const firstFrame = Number(match[1]);
    const lastFrame = Number(match[2]);
    if (lastFrame < firstFrame) {
      throw new CmOutputError(`Trimの範囲が逆になっている: ${match[0]}`);
    }
    ranges.push({ firstFrame, lastFrame });
  }
  return ranges;
}
