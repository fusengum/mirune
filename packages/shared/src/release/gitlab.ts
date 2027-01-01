/**
 * GitLab Releasesから最新のリリースを読む。
 *
 * @see docs/design/release-update.md §5.1
 * @module
 */
import { z } from 'zod';
import type { ReleaseConfig } from './config';
import { ReleaseError } from './error';
import { type FetchLike, type ReleaseHttp, getJson } from './http';
import { type ReleaseInfo, type ReleaseSource, readManifest } from './types';
import { compareVersions, versionOfTag } from './version';

const releasesSchema = z.array(
  z.object({
    tag_name: z.string(),
    upcoming_release: z.boolean().optional(),
    description: z.string().nullable().optional(),
    released_at: z.string().nullable().optional(),
    _links: z.object({ self: z.string().optional() }).optional(),
    assets: z
      .object({ links: z.array(z.object({ name: z.string(), url: z.string() })).default([]) })
      .optional(),
  }),
);

/**
 * GitLabの取得元を作る。
 *
 * @param config - 取得元の設定
 * @param fetchImpl - 通信に使う関数
 * @returns 取得元
 */
export function gitlabSource(
  config: Extract<ReleaseConfig, { provider: 'gitlab' }>,
  fetchImpl: FetchLike,
): ReleaseSource {
  const http: ReleaseHttp = {
    fetch: fetchImpl,
    authOrigin: new URL(config.baseUrl).origin,
    authHeaders: config.token === undefined ? {} : { 'private-token': config.token },
  };
  return {
    async latest() {
      const body = await getJson(
        http,
        `${config.baseUrl}/api/v4/projects/${encodeURIComponent(config.repo)}/releases?per_page=10`,
        'application/json',
      );
      const parsed = releasesSchema.safeParse(body);
      if (!parsed.success) throw new ReleaseError('format');
      let best: ReleaseInfo | null = null;
      for (const release of parsed.data) {
        const version = versionOfTag(release.tag_name);
        // 先行版（タグの形が違う）と、公開の日時がまだ先のものは除く
        if (version === null || release.upcoming_release === true) continue;
        if (best !== null && (compareVersions(version, best.version) ?? 0) <= 0) continue;
        const self = release._links?.self;
        best = {
          version,
          tag: release.tag_name,
          publishedAt: release.released_at ?? null,
          notes: release.description ?? '',
          pageUrl: self?.startsWith('https://') === true ? self : null,
          assets: release.assets?.links ?? [],
        };
      }
      return best;
    },
    manifest: (info) => readManifest(info, (url) => getJson(http, url, 'application/json')),
  };
}
