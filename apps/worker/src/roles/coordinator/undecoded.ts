/**
 * 暗号を解けていない録画への対応。
 *
 * 変換の元の検査（jobs/convert.ts）が「暗号を解けていない」で失敗にした録画を
 * jobs-mirrorが見つけたとき、`handleUndecodedFailure`が2つのことをする：
 *
 * 1. 専用の通知（undecoded_recording）を出す。変換の失敗（convert_failed）とは別にする：原因が番組ではなく、
 *    カードリーダーかカードにあり、同じ原因で続く番組ごとに「変換に失敗しました」が並ぶのを避けるため。
 *    dedupeKeyは1つ（undecoded_recording）で、続く間は30分に1回だけ出る。
 *    局の種類を受けるチューナーがチューナーのあるマシンで復号しているときは、そのマシンのカードリーダーとカードを案内する
 *    （docs/design/tuner-pc-decode.md §3.5）。
 * 2. 全録のmirakcのコンテナに、pcscdの起動し直しを要求する（状態ディレクトリにrestart-pcscdを置く。
 *    受けるのは deploy/mirakc/entrypoint.sh）。後から挿した（挿し直した）カードリーダーを
 *    コンテナの中のpcscdは拾わないので、これで直ることがある。
 *    復号がもともと壊れている最中の要求なので、起動し直しで録画が悪くなることはない。ただし、原因が別のとき
 *    （放送側の暗号の変更など）に、動いている復号を邪魔しないよう、要求は30分に1回までにする。
 *    その種類の局をすべてチューナーのあるマシンで復号しているときは、録画サーバーのカードは関係しないので要求しない。
 *
 * 触れるのは、Redis（`redisKeys.pcscdRestartCooldown`）、mirakcの状態ディレクトリへの要求ファイルの書き込み、
 * 番組・局・マシン・チューナーの読み取り。
 *
 * @see docs/design/recording-stability.md
 * @module
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { channels, programs, tunerHosts, tuners } from '@mirune/shared/db';
import { type DecodePlaces, decodePlaces, hostLabel } from '@mirune/shared/domain';
import { redisKeys } from '@mirune/shared/queue';
import type { Deps } from './deps';
import { raiseNotification } from './notify';
import { undecodedRecordingMessage } from './notify-messages';

/** pcscdの起動し直しの要求の間隔（秒）。通知のクールダウン（30分）と同じ */
export const PCSCD_RESTART_COOLDOWN_SECONDS = 30 * 60;

/** entrypointが受ける要求のファイル名（状態ディレクトリの直下） */
export const PCSCD_RESTART_REQUEST = 'restart-pcscd';

/** pcscdの起動し直しの要求の結果。`cooldown`は間隔の内、`unavailable`は状態ディレクトリがない、`failed`は要求を出せなかった */
export type PcscdRequestResult = 'requested' | 'cooldown' | 'unavailable' | 'failed';

/**
 * pcscdの起動し直しを要求する。状態ディレクトリがない（未指定）なら何もしない。
 *
 * @param deps Redis、ログ、現在時刻、mirakcの状態ディレクトリ
 * @returns 要求の結果。失敗は例外にせず`failed`で返す
 */
export async function requestPcscdRestart(
  deps: Pick<Deps, 'redis' | 'log' | 'now' | 'mirakcStateDir'>,
): Promise<PcscdRequestResult> {
  const { redis, log, now, mirakcStateDir } = deps;
  if (mirakcStateDir === undefined) return 'unavailable';
  try {
    const claimed = await redis.set(
      redisKeys.pcscdRestartCooldown,
      '1',
      'EX',
      PCSCD_RESTART_COOLDOWN_SECONDS,
      'NX',
    );
    if (claimed !== 'OK') return 'cooldown';
    try {
      await writeFile(
        join(mirakcStateDir, PCSCD_RESTART_REQUEST),
        `at=${Math.floor(now().getTime() / 1000)}\n`,
      );
    } catch (error) {
      // 置けなかったときはクールダウンを解き、次の機会にやり直せるようにする
      await redis.del(redisKeys.pcscdRestartCooldown).catch(() => undefined);
      throw error;
    }
    log.warn('暗号を解けていない録画があるので、pcscdの起動し直しを要求した');
    return 'requested';
  } catch (error) {
    log.error({ err: error }, 'pcscdの起動し直しを要求できなかった');
    return 'failed';
  }
}

/**
 * 録画の終わりからこれより前（ミリ秒。3時間）の録画は、今のカードの不調を表さないので、通知と起動し直しの要求をしない。
 * 暗号のまま録られた昔の録画を「残す」ときや、全録を作り直したあとの追い付きで変換し直すたびに
 * pcscdを起動し直すと、そのたびに全録が約20秒止まるため。今のカードの不調は、全録の
 * entrypointが2分ごとに確かめている（deploy/mirakc/entrypoint.sh）。
 */
export const UNDECODED_RECENT_MS = 3 * 60 * 60 * 1000;

/**
 * 番組の局の種類を受けるチューナーの、復号する場所。番組が見つからなければ、すべてのチューナーで数える。
 * 数えるチューナーがなければ、録画サーバーで復号するものとする。
 *
 * @param deps coordinatorの依存
 * @param programId 番組のID
 * @returns 復号する場所と、マシン側で復号するマシンの呼び名
 */
async function undecodedPlaces(
  deps: Pick<Deps, 'db'>,
  programId: number,
): Promise<DecodePlaces & { upstream: string[] }> {
  const { db } = deps;
  const [program] = await db
    .select({ type: channels.type })
    .from(programs)
    .innerJoin(channels, eq(programs.channelId, channels.id))
    .where(eq(programs.id, programId));
  const hosts = await db.select().from(tunerHosts);
  const list = await db
    .select({ hostId: tuners.hostId, band: tuners.band, role: tuners.role })
    .from(tuners);
  const places = decodePlaces(hosts, list, program?.type);
  if (!places.server && places.upstreamHostIds.length === 0) {
    return { server: true, upstreamHostIds: [], upstream: [] };
  }
  const upstream = places.upstreamHostIds.map((id) => {
    const host = hosts.find((h) => h.id === id);
    return host === undefined ? '' : hostLabel(host);
  });
  return { ...places, upstream };
}

/**
 * 暗号を解けていない録画で変換が失敗したときの対応（ファイルの先頭の1・2）。通知と要求は互いに影響しない。
 *
 * @param deps coordinatorの依存
 * @param failure 失敗した実体と番組、失敗の理由、録画の終わりの時刻（省略か`null`なら古さを見ない）
 */
export async function handleUndecodedFailure(
  deps: Deps,
  failure: { mediaId: number; programId: number; reason: string; recordedTo?: Date | null },
): Promise<void> {
  const { recordedTo } = failure;
  if (recordedTo && deps.now().getTime() - recordedTo.getTime() > UNDECODED_RECENT_MS) {
    deps.log.warn(
      { mediaId: failure.mediaId, recordedTo },
      '暗号を解けていない昔の録画なので、通知とpcscdの起動し直しはしない',
    );
    return;
  }
  const places = await undecodedPlaces(deps, failure.programId).catch((error: unknown) => {
    deps.log.warn(
      { err: error },
      '復号する場所を読めなかったので、録画サーバーのカードとして案内する',
    );
    return { server: true, upstreamHostIds: [], upstream: [] };
  });
  await raiseNotification(deps, {
    kind: 'undecoded_recording',
    severity: 'error',
    message: undecodedRecordingMessage(places),
    payload: { mediaId: failure.mediaId, programId: failure.programId, reason: failure.reason },
    dedupeKey: 'undecoded_recording',
  });
  if (places.server) await requestPcscdRestart(deps);
}
