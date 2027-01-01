/**
 * 新しいバージョンを確かめる先（`ReleaseSource`）。GitHub・GitLabのリリースを、設定で差し替える。
 *
 * @see docs/design/release-update.md §5.1
 * @module
 */
import { createHash } from 'node:crypto';
import type { ReleaseConfig } from './config';
import { githubSource } from './github';
import { gitlabSource } from './gitlab';
import type { FetchLike } from './http';
import type { ReleaseSource } from './types';

/**
 * 設定から取得元を作る。
 *
 * @param config - 取得元の設定
 * @param fetchImpl - 通信に使う関数（試験で差し替える）
 * @returns 取得元
 */
export function createReleaseSource(
  config: ReleaseConfig,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
): ReleaseSource {
  return config.provider === 'github'
    ? githubSource(config, fetchImpl)
    : gitlabSource(config, fetchImpl);
}

/**
 * 取得元を区別する指紋を作る（取得元が変わったら、前の確認の結果を使わないため）。トークンは含めない。
 *
 * @param config - 取得元の設定
 * @returns 指紋
 */
export function releaseSourceId(config: ReleaseConfig): string {
  const key = [
    config.provider,
    config.provider === 'gitlab' ? config.baseUrl : '',
    config.repo,
  ].join('\n');
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}
