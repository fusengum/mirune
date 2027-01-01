/**
 * プレーヤー（ブラウザ）が知らせてきた再生の致命的なエラーを、webのログに残す。
 *
 * ブラウザのコンソールにしか出ないエラーを、サーバーのログ（docker logs）から追えるようにする。
 * 1行のJSON、level 40（warn）。個人を特定する値は書かない：利用者、アドレス、User-Agentは入れず、
 * 文言はURLのホスト名を落として長さを切る。`POST /api/playback/errors`が呼ぶ。
 *
 * @see docs/design/playback.md §5
 * @module
 */
import { z } from 'zod';
import { sanitizeReportText } from './player-recovery';

/** 種類・詳細の長さの上限（文字数） */
const shortText = z.string().max(64);

/** プレーヤーが知らせてくるエラーの本文 */
export const playbackErrorReportSchema = z.object({
  /** 再生していた映像の番号 */
  mediaId: z.number().int().positive(),
  /** エラーを出したもの（hls.js、ブラウザの映像） */
  source: z.enum(['hls.js', 'video']),
  /** エラーの種類 */
  type: shortText,
  /** エラーの詳細 */
  details: shortText,
  /** エラーの文言（URLのホスト名を含みうる。ログに書く前に整える） */
  message: z.string().max(2000),
  /** エラーのときの再生位置（秒） */
  positionSec: z.number().min(0).max(31_536_000),
  /** プレーヤーの対応（recover：立て直し、nudge：位置をずらして作り直し、fail：利用者に知らせた） */
  action: z.enum(['recover', 'nudge', 'fail']),
});
/** {@link playbackErrorReportSchema}を通った本文 */
export type PlaybackErrorReportInput = z.infer<typeof playbackErrorReportSchema>;

/**
 * 種類の名前は英数字と少しの記号だけを通す（ログに任意の文字列を書かせない）
 *
 * @param text 種類や詳細の文字列
 * @returns 許可した文字だけを残し、64文字までに切った文字列
 */
const nameOf = (text: string): string => text.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64);

/**
 * ログに書く1行のJSONを作る
 *
 * @param report 検査を通った知らせ
 * @param at ログの時刻。既定はいま
 * @returns 1行のJSON（level 40）。種類・詳細は英数字と少しの記号だけ、文言はホスト名を落とした形
 */
export function playbackErrorLogLine(
  report: PlaybackErrorReportInput,
  at: Date = new Date(),
): string {
  return JSON.stringify({
    level: 40,
    time: at.getTime(),
    msg: 'プレーヤーが再生のエラーを知らせた',
    mediaId: report.mediaId,
    source: report.source,
    type: nameOf(report.type),
    details: nameOf(report.details),
    message: sanitizeReportText(report.message),
    positionSec: Math.round(report.positionSec * 10) / 10,
    action: report.action,
  });
}

/**
 * 知らせをwebのログ（標準エラー出力）に1行で書く
 *
 * @param report 検査を通った知らせ
 */
export function logPlaybackError(report: PlaybackErrorReportInput): void {
  console.warn(playbackErrorLogLine(report));
}
