/**
 * 取得元の型と、目録の読み取り。GitHub・GitLabの実装と{@link createReleaseSource}が共有する。
 *
 * @see docs/design/release-update.md §5.1
 * @module
 */
import { ReleaseError } from './error';
import { type ReleaseManifest, releaseManifestSchema } from './latest';

/** リリースの成果物 */
export interface ReleaseAsset {
  name: string;
  url: string;
}

/** 取得元の最新のリリース */
export interface ReleaseInfo {
  /** `X.Y.Z` */
  version: string;
  tag: string;
  publishedAt: string | null;
  notes: string;
  /** リリースのページ（https）。なければ`null` */
  pageUrl: string | null;
  assets: ReleaseAsset[];
}

/** 新しいバージョンを確かめる先 */
export interface ReleaseSource {
  /**
   * 最新のリリースを読む。下書きと先行版は含めない。
   *
   * @returns 最新のリリース。リリースがまだなければ`null`
   * @throws {ReleaseError} 読めないとき
   */
  latest(): Promise<ReleaseInfo | null>;
  /**
   * リリースの目録（成果物の`release.json`）を読む。
   *
   * @param info - {@link ReleaseSource.latest}の結果
   * @returns 目録
   * @throws {ReleaseError} 目録がないか、形が違うか、読めないとき
   */
  manifest(info: ReleaseInfo): Promise<ReleaseManifest>;
}

/**
 * `release.json`の成果物を探して読み、形とバージョンを確かめる。
 *
 * @param info - リリース
 * @param read - 成果物をJSONとして読む関数
 * @returns 目録
 * @throws {ReleaseError} 目録がないか、形が違うとき
 */
export async function readManifest(
  info: ReleaseInfo,
  read: (url: string) => Promise<unknown>,
): Promise<ReleaseManifest> {
  const asset = info.assets.find((a) => a.name === 'release.json');
  if (asset === undefined) throw new ReleaseError('format');
  const parsed = releaseManifestSchema.safeParse(await read(asset.url));
  if (!parsed.success || parsed.data.version !== info.version) throw new ReleaseError('format');
  return parsed.data;
}
