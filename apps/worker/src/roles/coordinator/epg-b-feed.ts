/**
 * mirakc Bの番組情報のジョブ（`mirune-collect-eits`。`deploy/mirakc/collect-eits.sh`）に渡すファイルを書く。
 *
 * Bの状態ディレクトリ（`MIRUNE_MIRAKC_B_DIR`。Bの中の`/var/lib/mirakc`）の下に置く。
 *
 * - `copy/<日付>/<sidsの組>.jsonl`：ネットワーク越しのマシンの番組情報をEITのセクションにしたもの（コピーする電波）
 * - `collect/<sidsの組>`：受ける電波のマーカー（録画サーバー自身のチューナーで、予約がある局などを含む）
 * - `no-receive/<型>_<物理チャンネル>`：コピーする電波と飛ばす電波のマーカー。Bの受信コマンド（`mirune-remote-stream`）が読み、
 *   番組情報のジョブのためには相手のマシンのチューナーを開けない。型はmirakcの中の型
 * - `ready`：workerが書き終えたマーカー（ないとスクリプトはすべての電波を受ける）。Bの局が0件のときは置かない
 *
 * sidsの組は、Bの局の一覧を電波（型と物理チャンネル）でまとめ、サービスIDを小さい順に「-」でつないだもの
 * （mirakcがジョブのcommandに渡すsidsと同じ組）。
 *
 * @see docs/design/epg-sources.md §2.2
 * @see docs/design/epg-sources.md §2.6
 * @module
 */
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type MirakcProgram,
  type MirakcService,
  buildEitSections,
  jstDate,
} from '@mirune/shared/mirakc';
import { DAY_MS, type Deps } from './deps';

/** Bの状態ディレクトリの下の、ファイルを置くディレクトリの名前 */
export const B_EPG_FEED_DIR = 'mirune-epg';

/** {@link writeBEpgFeed}の結果 */
export interface BEpgFeedSummary {
  /** コピーする電波の数 */
  copied: number;
  /** 受ける電波の数 */
  collected: number;
  /** 飛ばす電波の数 */
  skipped: number;
  /** 中身が変わって書き直したファイルの数 */
  written: number;
}

/** {@link writeBEpgFeed}の入力 */
export interface BEpgFeedInput {
  /** ネットワーク越しのマシンの番組（局のID → 番組）。2台以上が持つ局は先のマシンの分 */
  upstream: ReadonlyMap<number, readonly MirakcProgram[]>;
  /** 受ける電波を決める局（局のID）。予約がある局と、番組表をBから取る局 */
  collectServiceIds: ReadonlySet<number>;
}

/**
 * 局を電波ごとにまとめる。mirakcのジョブと同じまとめ方（`<型>/<物理チャンネル>`）。
 *
 * @param services - Bの局の一覧。チャンネルの情報がない局は除く
 * @returns 電波ごとの局
 */
export function groupServicesByChannel(services: readonly MirakcService[]): MirakcService[][] {
  const groups = new Map<string, MirakcService[]>();
  for (const service of services) {
    if (service.channel === undefined) continue;
    const key = `${service.channel.type}/${service.channel.channel}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [service]);
    else group.push(service);
  }
  return [...groups.values()];
}

/**
 * sidsの組を作る。スクリプトと同じく、サービスIDを小さい順に「-」でつなぐ。
 *
 * @param services - 同じ電波の局
 * @returns sidsの組（例：`101-102`）
 */
export const sidsKeyOf = (services: readonly Pick<MirakcService, 'serviceId'>[]) =>
  [...new Set(services.map((s) => s.serviceId))].sort((a, b) => a - b).join('-');

/**
 * 中身が同じなら書かない。書くときは一時ファイルから置き換える（スクリプトが書きかけを読まないように）。
 *
 * @param path - 書くファイルのパス
 * @param content - 書く内容
 * @returns 書き直したら`true`
 */
async function writeIfChanged(path: string, content: string): Promise<boolean> {
  const current = await readFile(path, 'utf8').catch(() => null);
  if (current === content) return false;
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, content);
  await rename(tmp, path);
  return true;
}

/**
 * ディレクトリの中の、残す名前にないファイル（とディレクトリ）を消す。
 *
 * @param dir - 対象のディレクトリ。読めなければ何もしない
 * @param keep - 残す名前
 */
async function removeOthers(dir: string, keep: ReadonlySet<string>): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(
    names
      .filter((name) => !keep.has(name))
      .map((name) => rm(join(dir, name), { recursive: true, force: true })),
  );
}

/**
 * Bに渡すファイルを書く。Bがない、状態ディレクトリを知らないときは何もしない。
 * 日付は今日と明日（日本時間）。mirakcは「今日」からの日数で表を決めるので、ジョブが動く日の分をスクリプトが選ぶ。
 *
 * @param deps - mirakc Bのクライアント、Bの状態ディレクトリ、現在時刻
 * @param input - ネットワーク越しのマシンの番組と、受ける電波を決める局
 * @returns 書いた結果の数。Bがない、状態ディレクトリを知らないときは`null`
 */
export async function writeBEpgFeed(
  deps: Pick<Deps, 'clientB' | 'mirakcBStateDir' | 'now'>,
  input: BEpgFeedInput,
): Promise<BEpgFeedSummary | null> {
  const { clientB, mirakcBStateDir } = deps;
  if (clientB === undefined || mirakcBStateDir === undefined) return null;
  const services = await clientB.getServices();
  const dir = join(mirakcBStateDir, B_EPG_FEED_DIR);
  const now = deps.now().getTime();
  const dates = [jstDate(new Date(now)), jstDate(new Date(now + DAY_MS))];

  const summary: BEpgFeedSummary = { copied: 0, collected: 0, skipped: 0, written: 0 };
  const copyKeys = new Set<string>();
  const collectKeys = new Set<string>();
  await mkdir(join(dir, 'collect'), { recursive: true });
  for (const date of dates) await mkdir(join(dir, 'copy', date), { recursive: true });

  // sidsの組が同じ電波は、1つのファイルにまとめる。
  // スクリプトはどちらの電波でも同じファイルを出し、mirakcはどちらの局も知っているので両方を受け入れる
  const byKey = new Map<
    string,
    { copied: MirakcService[]; collect: boolean; channels: string[] }
  >();
  for (const group of groupServicesByChannel(services)) {
    const key = sidsKeyOf(group);
    const entry = byKey.get(key) ?? { copied: [], collect: false, channels: [] };
    const channel = group[0]?.channel;
    if (channel !== undefined) entry.channels.push(`${channel.type}_${channel.channel}`);
    entry.copied.push(...group.filter((s) => (input.upstream.get(s.id)?.length ?? 0) > 0));
    entry.collect ||= group.some((s) => input.collectServiceIds.has(s.id));
    byKey.set(key, entry);
  }

  const noReceive = new Set<string>();
  await mkdir(join(dir, 'no-receive'), { recursive: true });
  for (const [key, { copied, collect, channels }] of byKey) {
    // 受ける電波のほかは、ジョブに受信が要らない
    if (copied.length > 0 || !collect) {
      for (const channel of channels) {
        noReceive.add(channel);
        await writeIfChanged(join(dir, 'no-receive', channel), '');
      }
    }
    if (copied.length > 0) {
      summary.copied += 1;
      copyKeys.add(`${key}.jsonl`);
      for (const date of dates) {
        const lines = copied.flatMap((service) =>
          buildEitSections({
            networkId: service.networkId,
            serviceId: service.serviceId,
            programs: input.upstream.get(service.id) ?? [],
            today: date,
          }).map((section) => JSON.stringify(section)),
        );
        const changed = await writeIfChanged(
          join(dir, 'copy', date, `${key}.jsonl`),
          `${lines.join('\n')}\n`,
        );
        if (changed) summary.written += 1;
      }
    } else if (collect) {
      summary.collected += 1;
      collectKeys.add(key);
      if (await writeIfChanged(join(dir, 'collect', key), '')) summary.written += 1;
    } else {
      summary.skipped += 1;
    }
  }

  for (const date of dates) await removeOthers(join(dir, 'copy', date), copyKeys);
  await removeOthers(join(dir, 'copy'), new Set(dates));
  await removeOthers(join(dir, 'collect'), collectKeys);
  await removeOthers(join(dir, 'no-receive'), noReceive);
  // Bの局が0件（0台の間や、起動し直して局の走査が終わる前）は、どの電波を受けるか決められない。readyを消して、
  // 次のジョブにすべての電波を受けさせる（マーカーのないまま飛ばすと、次の取り込みまでBの番組情報が空のままになる）
  if (services.length === 0) await rm(join(dir, 'ready'), { force: true });
  else await writeIfChanged(join(dir, 'ready'), 'mirune\n');
  return summary;
}
