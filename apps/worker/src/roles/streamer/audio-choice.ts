/**
 * 頼まれた音声（ESの順）を、PMTから決めたPIDに直す。副作用なし。
 *
 * - merged：記録のところどころのPMTをまとめたもの（途中から現れる副音声も含む）。音声の本数とPIDの順の元
 * - atStart：始める位置のPMT。頼まれたESがここになければ（番組の途中から現れる解説放送の前の部分など）、
 *   主音声で始める（fallback）。ffmpegは始める位置のPMTにないESを出力に載せられないため
 *
 * streamerのセッションの開始（starter.ts）が使う。キューは使わない。
 *
 * @see docs/design/playback.md §11.3
 * @module
 */
import type { AudioSelection } from '@mirune/shared/playback';
import type { AudioChoice } from '../../adapters/ffmpeg/transcode';
import type { ProgramMap } from '../../adapters/playback/pmt';

/** {@link resolveAudio}の結果 */
export interface ResolvedAudio {
  /** ffmpegに渡す音声の選択 */
  choice: AudioChoice;
  /** 頼まれた副音声が始める位置になく、主音声に代えた */
  fallback: boolean;
}

/**
 * 頼まれた音声を、ffmpegに渡す音声の選択に直す
 *
 * @param selection 頼まれた音声（ESの順など）。なければ主音声
 * @param merged 記録のところどころのPMTをまとめたもの
 * @param atStart 始める位置のPMT
 * @returns 音声の選択と、主音声に代えたか
 */
export function resolveAudio(
  selection: AudioSelection | undefined,
  merged: ProgramMap | null,
  atStart: ProgramMap | null,
): ResolvedAudio {
  const wanted = selection ?? { index: 0 };
  const audios = merged?.audios ?? [];
  const main = audios[0];
  const target = audios[wanted.index];
  if (wanted.index === 0 || target === undefined) {
    // 主音声（またはPMTに見つからない番号）：PIDが分かればPIDで、分からなければ順番で
    return {
      choice: main === undefined ? { ...wanted, index: 0 } : { ...wanted, index: 0, pid: main.pid },
      fallback: wanted.index !== 0 && target === undefined,
    };
  }
  const present = atStart === null || atStart.audios.some((a) => a.pid === target.pid);
  if (present) return { choice: { ...wanted, pid: target.pid }, fallback: false };
  return {
    choice: main === undefined ? { index: 0 } : { index: 0, pid: main.pid },
    fallback: true,
  };
}

/**
 * tsreadexを通すときの音声（adapters/tsreadex.ts）。PIDは主音声0x110・副音声0x111に固定されるので、PIDではなく順番で選ぶ。
 * tsreadexは3本目以降の音声を通さないので、それを頼まれたら主音声に代える（fallback）
 *
 * @param resolved {@link resolveAudio}の結果
 * @returns tsreadex向けに直した音声の選択
 */
export function forTsreadex(resolved: ResolvedAudio): ResolvedAudio {
  const { index, dualMono } = resolved.choice;
  const ordered = dualMono === undefined ? { index } : { index, dualMono };
  if (index <= 1) return { choice: ordered, fallback: resolved.fallback };
  return { choice: { ...ordered, index: 0 }, fallback: true };
}
