/**
 * 再生を始めるときの解像度の決め方。副作用のない関数。
 *
 * 選択肢は元の映像の高さ以下。
 *
 * @module
 */
import { type Resolution, availableResolutions, pickResolution } from '@mirune/shared/domain';
import type { PlaybackSource } from './programs';

/**
 * プレーヤーに出す解像度の選択肢を求める
 *
 * @param source 再生する映像（元の映像の高さを使う）
 * @returns 解像度の選択肢（高い順）
 */
export function resolutionOptions(source: Pick<PlaybackSource, 'sourceHeight'>): Resolution[] {
  return availableResolutions(source.sourceHeight);
}

/**
 * 再生を始める解像度を決める。選んだ解像度（なければ利用者の既定）を、選べるものに丸める。
 * 既定が元の映像より高ければ元の解像度になる。
 *
 * @param source 再生する映像（元の映像の高さを使う）
 * @param wanted 選んだ解像度、または利用者の既定
 * @returns 選べる解像度のうち、wantedに合うもの
 */
export function chooseResolution(
  source: Pick<PlaybackSource, 'sourceHeight'>,
  wanted: Resolution,
): Resolution {
  return pickResolution(wanted, resolutionOptions(source));
}
