/**
 * チューナーPCの更新の要否の確認。healthのマシンの確認のあとに、応答したネットワーク越しのmirakcから
 * `/mirune/version.json`を読み、録画サーバーの指紋と比べて`settings`の`machines.tuner_pc`に書く。
 * 録画サーバーから、ほかのマシンは操作しない（読むだけ）。
 *
 * @see docs/design/release-update.md §10
 * @module
 */
import { readFile } from 'node:fs/promises';
import { readSetting, writeSetting } from '@mirune/shared/db';
import { type TunerPcVersion, readTunerPcVersion } from '@mirune/shared/mirakc-remote';
import { componentNeedsUpdate } from '@mirune/shared/release';
import type { Deps } from './deps';

/** 録画サーバーの指紋とバージョン */
export interface ServerTunerPc {
  /** buildのときに書き込んだ`deploy/mirakc`と`deploy/tuner-pc`の指紋。なければ空 */
  hash: string;
  /** 使用しているバージョン（`MIRUNE_VERSION`）。なければ空 */
  version: string;
}

/**
 * buildのときにイメージに書き込んだ指紋と、使用しているバージョンを読む。
 *
 * @param env - 環境変数（`MIRUNE_TUNER_PC_HASH_FILE`、`MIRUNE_VERSION`）
 * @returns 指紋とバージョン。開発の実行などでファイルがなければ指紋は空
 */
export async function loadServerTunerPc(
  env: Partial<Record<'MIRUNE_TUNER_PC_HASH_FILE' | 'MIRUNE_VERSION', string>> = process.env,
): Promise<ServerTunerPc> {
  const file = env.MIRUNE_TUNER_PC_HASH_FILE ?? 'tuner-pc-hash';
  const hash = await readFile(file, 'utf8').then(
    (text) => text.trim(),
    () => '',
  );
  return { hash, version: env.MIRUNE_VERSION ?? '' };
}

/**
 * 応答したチューナーPCのバージョンと更新の要否を記録する。応答しないマシンは前回の内容を残し、
 * 削除したマシンと、公開していないマシンの内容は削除する。
 *
 * @param deps - coordinatorの依存
 * @param hosts - 登録しているマシン
 * @param reachable - 今回応答したマシンのID
 * @param server - 録画サーバーの指紋とバージョン
 * @param read - 読み取り（テストで差し替える）
 */
export async function refreshTunerPcVersions(
  deps: Pick<Deps, 'db'>,
  hosts: readonly { id: number; kind: string; baseUrl: string | null }[],
  reachable: ReadonlySet<number>,
  server: ServerTunerPc,
  read: (baseUrl: string) => Promise<TunerPcVersion | null | undefined> = readTunerPcVersion,
): Promise<void> {
  const before = await readSetting(deps.db, 'machines.tuner_pc');
  const entries = await Promise.all(
    hosts.map(async (host) => {
      if (host.kind !== 'mirakc' || host.baseUrl === null) return null;
      const id = String(host.id);
      const found = reachable.has(host.id) ? await read(host.baseUrl) : undefined;
      if (found === null) return null;
      const known = found ?? before[id];
      if (known === undefined) return null;
      const needsUpdate = componentNeedsUpdate(
        { hash: known.tunerPcHash, version: known.version },
        server,
      );
      return [id, { version: known.version, tunerPcHash: known.tunerPcHash, needsUpdate }] as const;
    }),
  );
  const after = Object.fromEntries(entries.filter((e) => e !== null));
  if (JSON.stringify(after) !== JSON.stringify(before)) {
    await writeSetting(deps.db, 'machines.tuner_pc', after);
  }
}
