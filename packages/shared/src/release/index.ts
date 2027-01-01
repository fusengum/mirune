/**
 * 新しいバージョンの確認（`@mirune/shared/release`）。`node:crypto`を使用するので、ブラウザでは読み込まない
 * （ブラウザは`@mirune/shared/release/version`と`/latest`）。
 *
 * @module
 */
export * from './component';
export * from './config';
export * from './error';
export * from './latest';
export * from './source';
export type { ReleaseAsset, ReleaseInfo, ReleaseSource } from './types';
export * from './version';
export type { FetchLike } from './http';
