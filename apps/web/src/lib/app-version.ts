/**
 * このサーバー（web）のMiruneのバージョン。
 *
 * イメージを作成するときに焼き込んだ`MIRUNE_VERSION`を読む。サーバーのみで使う。
 *
 * @see docs/design/release-update.md §3
 * @module
 */

/** 表示用のバージョン（`0.12.0`、開発の木では`0.12.0-dev+…`）。焼き込んでいなければ`dev` */
export const APP_VERSION = process.env.MIRUNE_VERSION ?? 'dev';
