/**
 * 取得元の設定（`MIRUNE_RELEASE_*`）の読み取りと検証。
 *
 * トークンは秘密の値のため、エラーの文やログに含めない。
 *
 * @see docs/design/release-update.md §5.2
 * @module
 */
import { z } from 'zod';
import { ReleaseError } from './error';

/** 取得元の設定 */
export type ReleaseConfig =
  | { provider: 'github'; repo: string; token?: string }
  | { provider: 'gitlab'; repo: string; baseUrl: string; token?: string };

/** 環境変数の値（`MIRUNE_RELEASE_*`）。空の文字列は未指定と同じ */
export interface ReleaseEnv {
  MIRUNE_RELEASE_PROVIDER?: string | undefined;
  MIRUNE_RELEASE_REPO?: string | undefined;
  MIRUNE_RELEASE_BASE_URL?: string | undefined;
  MIRUNE_RELEASE_TOKEN?: string | undefined;
}

/** パスの1区切り。`.`と`..`はURLのパスを変えるので受けない */
const SEGMENT = String.raw`(?!\.{1,2}(?:/|$))[A-Za-z0-9._-]+`;
const githubRepo = z.string().regex(new RegExp(`^${SEGMENT}/${SEGMENT}$`));
const gitlabRepo = z.string().regex(new RegExp(`^${SEGMENT}(?:/${SEGMENT})+$`));
/** GitLabの置き場のURL。httpsのみで、利用者の情報・問い合わせ・断片を含めない */
const gitlabBaseUrl = z.url({ protocol: /^https$/ }).refine((value) => {
  const url = new URL(value);
  return url.username === '' && url.password === '' && url.search === '' && url.hash === '';
});

/**
 * 環境変数から取得元の設定を作る。
 *
 * @param env - `MIRUNE_RELEASE_*`
 * @returns 設定。確認しない（`none`か未指定）なら`null`
 * @throws {ReleaseError} 指定が正しくないとき（種類は`config`）
 */
export function parseReleaseConfig(env: ReleaseEnv): ReleaseConfig | null {
  const provider = env.MIRUNE_RELEASE_PROVIDER?.trim() ?? '';
  if (provider === '' || provider === 'none') return null;
  const repo = env.MIRUNE_RELEASE_REPO?.trim() ?? '';
  const token = env.MIRUNE_RELEASE_TOKEN?.trim();
  const auth = token === undefined || token === '' ? {} : { token };
  if (provider === 'github' && githubRepo.safeParse(repo).success) {
    return { provider: 'github', repo, ...auth };
  }
  if (provider === 'gitlab' && gitlabRepo.safeParse(repo).success) {
    const baseUrl = gitlabBaseUrl.safeParse(env.MIRUNE_RELEASE_BASE_URL?.trim());
    if (baseUrl.success) {
      return { provider: 'gitlab', repo, baseUrl: baseUrl.data.replace(/\/+$/, ''), ...auth };
    }
  }
  throw new ReleaseError('config');
}
