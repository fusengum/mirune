/**
 * GitHub Releasesから最新のリリースを読む。
 *
 * @see docs/design/release-update.md §5.1
 * @module
 */
import { z } from 'zod';
import type { ReleaseConfig } from './config';
import { ReleaseError } from './error';
import { type FetchLike, type ReleaseHttp, getJson } from './http';
import { type ReleaseSource, readManifest } from './types';
import { versionOfTag } from './version';

const API = 'https://api.github.com';

const releaseSchema = z.object({
  tag_name: z.string(),
  draft: z.boolean().optional(),
  prerelease: z.boolean().optional(),
  body: z.string().nullable().optional(),
  html_url: z.string().nullable().optional(),
  published_at: z.string().nullable().optional(),
  assets: z
    .array(z.object({ name: z.string(), url: z.string(), browser_download_url: z.string() }))
    .default([]),
});

/**
 * GitHubの取得元を作る。
 *
 * @param config - 取得元の設定
 * @param fetchImpl - 通信に使う関数
 * @returns 取得元
 */
export function githubSource(
  config: Extract<ReleaseConfig, { provider: 'github' }>,
  fetchImpl: FetchLike,
): ReleaseSource {
  const http: ReleaseHttp = {
    fetch: fetchImpl,
    authOrigin: API,
    authHeaders: config.token === undefined ? {} : { authorization: `Bearer ${config.token}` },
  };
  return {
    async latest() {
      // 下書きと先行版は、このAPIでは返らない。リリースが1件もないときと、リポジトリを読めないときは404
      const body = await getJson(
        http,
        `${API}/repos/${config.repo}/releases/latest`,
        'application/vnd.github+json',
      );
      const parsed = releaseSchema.safeParse(body);
      if (!parsed.success) throw new ReleaseError('format');
      const release = parsed.data;
      if (release.draft === true || release.prerelease === true) return null;
      const version = versionOfTag(release.tag_name);
      if (version === null) throw new ReleaseError('format');
      return {
        version,
        tag: release.tag_name,
        publishedAt: release.published_at ?? null,
        notes: release.body ?? '',
        pageUrl: release.html_url?.startsWith('https://') === true ? release.html_url : null,
        // 公開されていないリポジトリの成果物は、APIのURLからトークンを付けて読む
        assets: release.assets.map((a) => ({
          name: a.name,
          url: config.token === undefined ? a.browser_download_url : a.url,
        })),
      };
    },
    manifest: (info) => readManifest(info, (url) => getJson(http, url, 'application/octet-stream')),
  };
}
