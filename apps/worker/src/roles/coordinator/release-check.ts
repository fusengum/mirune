/**
 * 新しいバージョンの確認。取得元の最新のリリースと目録を読み、`settings`の`release.latest`に書く。
 *
 * - キュー：`release`。定期のジョブ`release-check`（間隔は`release.settings`、既定24時間）と、画面の「今すぐ確認」
 * - 失敗：理由の種類を書き、前回の成功した内容は残す。再試行はしない（次の回に確かめる）
 * - 外へ送るのは、リリースを読む要求のみ。この環境の情報は送らない。トークンはログに出さない
 *
 * @see docs/design/release-update.md §5.3
 * @module
 */
import type { Logger } from 'pino';
import { readSetting, writeSetting } from '@mirune/shared/db';
import {
  RELEASE_NOTES_LIMIT,
  ReleaseError,
  type ReleaseEnv,
  type ReleaseLatest,
  type ReleaseSource,
  type ReleaseSourceState,
  createReleaseSource,
  parseReleaseConfig,
  releaseSourceId,
} from '@mirune/shared/release';
import type { Deps } from './deps';

/** 確かめる先 */
export interface ReleaseCheck {
  /** `release.source`に書く、取得元の種類と指紋 */
  state: ReleaseSourceState;
  source: ReleaseSource;
}

const SCHEDULER = 'release-check';
const HOUR_MS = 3_600_000;

/**
 * 環境変数から、確かめる先を作る。指定が正しくないときは、画面に出せるよう、失敗を返す取得元にする。
 *
 * @param env - `MIRUNE_RELEASE_*`
 * @param log - ロガー
 * @returns 確かめる先。確認しない（`none`か未指定）なら`null`
 * @throws {Error} 指定の不備でない失敗のとき
 */
export function releaseCheckFromEnv(env: ReleaseEnv, log: Logger): ReleaseCheck | null {
  try {
    const config = parseReleaseConfig(env);
    if (config === null) return null;
    return {
      state: { provider: config.provider, id: releaseSourceId(config) },
      source: createReleaseSource(config),
    };
  } catch (error) {
    if (!(error instanceof ReleaseError)) throw error;
    log.warn('新しいバージョンの取得元の指定（MIRUNE_RELEASE_*）が正しくない');
    const fail = () => Promise.reject(error);
    return {
      state: {
        provider: env.MIRUNE_RELEASE_PROVIDER === 'gitlab' ? 'gitlab' : 'github',
        id: 'invalid',
      },
      source: { latest: fail, manifest: fail },
    };
  }
}

/**
 * 1回確かめて、結果を`release.latest`に書く。失敗は結果に記録し、投げない。
 *
 * @param deps - coordinatorの依存
 * @param source - 取得元
 */
export async function runReleaseCheck(
  deps: Pick<Deps, 'db' | 'log' | 'now'>,
  source: ReleaseSource,
): Promise<void> {
  const checkedAt = deps.now().toISOString();
  let result: ReleaseLatest;
  try {
    const info = await source.latest();
    result = { checkedAt, ok: true, error: null };
    if (info !== null) {
      const { minUpdateFrom, hashes, beforeUpdate } = await source.manifest(info);
      result = {
        ...result,
        version: info.version,
        tag: info.tag,
        publishedAt: info.publishedAt,
        pageUrl: info.pageUrl,
        notes: info.notes.slice(0, RELEASE_NOTES_LIMIT),
        manifest: { minUpdateFrom, hashes, beforeUpdate },
      };
    }
  } catch (error) {
    const kind = error instanceof ReleaseError ? error.kind : 'network';
    // 例外の中身は、URLを含むことがあるので出さない
    deps.log.warn(
      { kind, status: error instanceof ReleaseError ? error.status : undefined },
      '新しいバージョンを確認できなかった',
    );
    const previous = await readSetting(deps.db, 'release.latest');
    result = { ...previous, checkedAt, ok: false, error: kind };
  }
  await writeSetting(deps.db, 'release.latest', result);
}

/**
 * 定期のジョブの登録。取得元がなければ登録を外し、前の結果を消す。間隔の設定が変われば張り直す。
 *
 * @param deps - coordinatorの依存
 * @param check - 確かめる先。未指定なら確認しない
 * @returns 起動のときの登録（`start`）と、間隔の設定の反映（`refresh`）
 */
export function createReleaseSchedule(
  deps: Pick<Deps, 'db' | 'log' | 'queues'>,
  check: ReleaseCheck | undefined,
): { start: () => Promise<void>; refresh: () => Promise<void> } {
  let scheduledHours: number | null = null;
  const schedule = async (): Promise<void> => {
    const { checkIntervalHours } = await readSetting(deps.db, 'release.settings');
    if (checkIntervalHours === scheduledHours) return;
    await deps.queues.release.upsertJobScheduler(
      SCHEDULER,
      { every: checkIntervalHours * HOUR_MS },
      { name: 'release', data: {} },
    );
    scheduledHours = checkIntervalHours;
  };
  return {
    start: async () => {
      const previous = await readSetting(deps.db, 'release.source');
      if (check === undefined) {
        await deps.queues.release.removeJobScheduler(SCHEDULER).catch(() => undefined);
        if (previous !== null) {
          await writeSetting(deps.db, 'release.latest', null);
          await writeSetting(deps.db, 'release.source', null);
        }
        return;
      }
      const changed = previous?.id !== check.state.id;
      // 取得元が変わったら、前の取得元の結果は使わず、すぐ確かめる
      if (changed) {
        await writeSetting(deps.db, 'release.latest', null);
        await writeSetting(deps.db, 'release.source', check.state);
      }
      await schedule();
      if (changed) await deps.queues.release.add('release', {});
    },
    refresh: async () => {
      if (check !== undefined && scheduledHours !== null) await schedule();
    },
  };
}
