/**
 * このマシンのチューナーの一覧と局のスキャン（ISDBScanner）。
 *
 * Miruneのコンテナからdockerは操作しないので、全録の仕組み（mirakc A）のコンテナに状態ディレクトリ越しに頼む
 * （card-reader.tsと同じ形）：isdb-scan（id=<乱数>、mode=list|scan）を置くと、entrypointが受けて（deploy/mirakc/scan.sh）
 * isdb-scan.d/に結果を置く。ここでは、頼んだidと同じ結果が届くのを待って読む。
 * 状態ディレクトリのファイルを読み書きするだけで、DBは予約・全録の確認（{@link assertCanScan}）とチューナーの確認にのみ読む。
 *
 * @see docs/design/isdb-scanner.md §2
 * @see docs/design/isdb-scanner.md §4
 * @module
 */
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq, gt, inArray, lte } from 'drizzle-orm';
import { channels, reservations, tunerHosts, tuners } from '@mirune/shared/db';
import {
  ISDB_SCAN_ESTIMATED_SECONDS,
  ISDB_SCAN_TIMEOUT_SECONDS,
  type IsdbResult,
  type IsdbTuner,
  type ScanSummary,
  type SetupFailureReason,
  type SetupTaskProgress,
  countTvServices,
  parseIsdbResult,
  parseTunerList,
  servicesFromIsdbScan,
} from '@mirune/shared/domain';
import type { MirakcService } from '@mirune/shared/mirakc';
import type { Deps } from './deps';
import { abortableSleep } from './events';

/** 要求のファイル名（状態ディレクトリの直下）。entrypointがこれを受けてスキャンを始める */
export const ISDB_SCAN_REQUEST = 'isdb-scan';
/** 結果を置くディレクトリ名（状態ディレクトリの下） */
export const ISDB_SCAN_DIR = 'isdb-scan.d';
/** 要求をentrypointが受けるまでの上限。受けられなければ、録画の仕組みが応答していない */
const PICKUP_TIMEOUT_MS = 60_000;
/** 一覧（mode=list）の上限。scan.shの一覧の上限（30秒）と受け取りの間隔に余裕を足した */
const LIST_TIMEOUT_MS = 90_000;

/** 作業の失敗。種類（reason）は結果の欄に書き、画面は文でなく種類で見分ける */
export class SetupFailure extends Error {
  /**
   * @param reason 失敗の種類
   * @param message 失敗の説明（ログ向け）
   */
  constructor(
    readonly reason: SetupFailureReason,
    message: string,
  ) {
    super(message);
    this.name = 'SetupFailure';
  }
}

/** {@link requestIsdbScan}の待ち方 */
export interface IsdbRequestOptions {
  /** 結果を読む間隔 */
  pollMs?: number;
  /** 結果を待つ上限。省けば一覧は90秒、スキャンは15分 */
  timeoutMs?: number;
  /** 要求を受けてもらうまでの上限 */
  pickupTimeoutMs?: number;
  /** 待っている間、毎回（始めてからの秒数）。進み具合の書き込みに使う */
  onTick?: (elapsedSeconds: number) => Promise<void>;
  /** スキャンで、BS・CSのアンテナへ給電する */
  lnbPower?: boolean;
}

/** 状態ディレクトリを読み書きするのに使う依存 */
type StateDeps = Pick<Deps, 'mirakcStateDir' | 'now' | 'stopSignal'>;

/**
 * mirakc Aの状態ディレクトリを返す。
 *
 * @param deps 状態ディレクトリを持つ依存
 * @returns 状態ディレクトリのパス
 * @throws {SetupFailure} 状態ディレクトリが設定されていないとき
 */
const stateDirOf = (deps: StateDeps): string => {
  if (deps.mirakcStateDir === undefined) {
    throw new SetupFailure('unverifiable', '全録の状態ディレクトリが設定されていない');
  }
  return deps.mirakcStateDir;
};

/**
 * パスが存在するか。
 *
 * @param path 確かめるパス
 * @returns 存在すればtrue
 */
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/**
 * isdb-scanの要求を置き、同じidの結果が届くのを待つ（一覧は全録が動いていても行える。スキャンは選局する）。
 *
 * @param deps 状態ディレクトリ、現在時刻、停止のシグナル
 * @param mode 一覧（`list`）かスキャン（`scan`）か
 * @param options 待ち方（結果を読む間隔、待つ上限、進み具合の通知、給電）
 * @returns 同じidの結果
 * @throws {SetupFailure} 要求を受けてもらえない、または時間内に終わらないとき
 * @throws {Error} 停止のシグナルで中断したとき
 */
export async function requestIsdbScan(
  deps: StateDeps,
  mode: 'list' | 'scan',
  options: IsdbRequestOptions = {},
): Promise<IsdbResult> {
  const stateDir = stateDirOf(deps);
  const id = randomUUID();
  const requestPath = join(stateDir, ISDB_SCAN_REQUEST);
  const resultPath = join(stateDir, ISDB_SCAN_DIR, 'result');
  const pollMs = options.pollMs ?? 1_000;
  const signal = deps.stopSignal ?? new AbortController().signal;
  const startedAt = deps.now().getTime();
  const pickupDeadline = startedAt + (options.pickupTimeoutMs ?? PICKUP_TIMEOUT_MS);
  const deadline =
    startedAt +
    (options.timeoutMs ?? (mode === 'scan' ? ISDB_SCAN_TIMEOUT_SECONDS * 1000 : LIST_TIMEOUT_MS));

  // 書きかけを読まれないよう、別名で書いてから名前を変える
  const lnb = options.lnbPower === true ? 'lnb=1\n' : '';
  await writeFile(`${requestPath}.${id}.tmp`, `id=${id}\nmode=${mode}\n${lnb}`);
  await rename(`${requestPath}.${id}.tmp`, requestPath);

  const giveUp = async (reason: SetupFailureReason, message: string): Promise<never> => {
    await rm(requestPath, { force: true });
    throw new SetupFailure(reason, message);
  };
  while (!signal.aborted) {
    const text = await readFile(resultPath, 'utf8').catch(() => null);
    const parsed = text === null ? null : parseIsdbResult(text);
    if (parsed?.id === id) return parsed;
    const nowMs = deps.now().getTime();
    if (nowMs >= pickupDeadline && (await exists(requestPath))) {
      return giveUp('unverifiable', '録画の仕組みが応答しない（起動しているか確認する）');
    }
    if (nowMs >= deadline) {
      return mode === 'scan'
        ? giveUp('timeout', '検出が時間内に終わらなかった')
        : giveUp('unverifiable', '録画の仕組みが応答しない（起動しているか確認する）');
    }
    await options.onTick?.(Math.round((nowMs - startedAt) / 1000));
    await abortableSleep(pollMs, signal);
  }
  await rm(requestPath, { force: true });
  throw new Error('中断した');
}

/**
 * チューナーの一覧を取り直して読む。ツールが動かなかった・出力が読めなければunverifiable（「見つからない」と区別する）。
 *
 * @param deps 状態ディレクトリ、現在時刻、停止のシグナル
 * @param options 待ち方
 * @returns このマシンのチューナーの一覧
 * @throws {SetupFailure} 一覧を確認できなかったとき
 */
export async function listIsdbTuners(
  deps: StateDeps,
  options: IsdbRequestOptions = {},
): Promise<IsdbTuner[]> {
  const result = await requestIsdbScan(deps, 'list', options);
  const text = await readFile(join(stateDirOf(deps), ISDB_SCAN_DIR, 'tuners.txt'), 'utf8').catch(
    () => null,
  );
  const tuners = result.status === 'done' && text !== null ? parseTunerList(text) : null;
  if (tuners === null) {
    throw new SetupFailure(
      'unverifiable',
      'チューナーを確認できなかった（確認する道具が動かなかった）',
    );
  }
  return tuners;
}

/** 前回の検出の結果 */
export interface LastScan {
  /** 見つかった局 */
  services: MirakcService[];
  /** いつ・誰が検出したか、局の数 */
  summary: ScanSummary;
}

/**
 * 前の検出の結果（Channels.json）。いつ・誰が検出したかは、スキャンのときにコピーを残した
 * scan-resultから読む（なければファイルの時刻で、画面からの検出とみなす）。
 *
 * @param deps 状態ディレクトリを持つ依存
 * @returns 前回の結果。なければ、読めなければnull
 */
export async function readLastScan(deps: StateDeps): Promise<LastScan | null> {
  const dir = join(stateDirOf(deps), ISDB_SCAN_DIR);
  const json = await readFile(join(dir, 'Channels.json'), 'utf8').catch(() => null);
  if (json === null) return null;
  let services: MirakcService[];
  try {
    services = servicesFromIsdbScan(JSON.parse(json));
  } catch {
    return null;
  }
  const copy = await readFile(join(dir, 'scan-result'), 'utf8')
    .then(parseIsdbResult)
    .catch(() => null);
  const at =
    copy !== null && copy.mode === 'scan'
      ? copy.at * 1000
      : (await stat(join(dir, 'Channels.json'))).mtimeMs;
  return {
    services,
    summary: {
      at: new Date(at).toISOString(),
      counts: countTvServices(services),
      by: copy?.by ?? 'web',
    },
  };
}

/** 予約録画が動いている、または15分以内に始まる（検出がチューナーを一時的に使うため、その間は行わない） */
const RESERVATION_LEAD_MS = 15 * 60_000;

/**
 * スキャンを始めてよいか確かめる（docs/design/isdb-scanner.md §4.3）。全録している局がある、録画器が録画中、
 * 予約録画が動いている・15分以内に始まるときは断る（チューナーを選局するので、録画が欠ける）。
 *
 * @param deps DB、mirakc Aのクライアント、現在時刻
 * @throws {SetupFailure} 全録、録画、予約録画のいずれかが動いているとき
 */
export async function assertCanScan(deps: Deps): Promise<void> {
  const { db, client, now } = deps;
  const [enabled] = await db
    .select({ id: channels.id })
    .from(channels)
    .where(eq(channels.timeshiftEnabled, true))
    .limit(1);
  if (enabled !== undefined) {
    throw new SetupFailure('timeshift', '全録している局があるため、チャンネルの検出は行えない');
  }
  const recorders = await client.getTimeshiftRecorders().catch(() => []);
  if (recorders.some((r) => r.recording)) {
    throw new SetupFailure('recording', '全録の録画が動いているため、チャンネルの検出は行えない');
  }
  const at = now();
  const [reserved] = await db
    .select({ id: reservations.id })
    .from(reservations)
    .where(
      and(
        gt(reservations.endAt, at),
        lte(reservations.startAt, new Date(at.getTime() + RESERVATION_LEAD_MS)),
        inArray(reservations.status, ['scheduled', 'rescheduling', 'recording']),
      ),
    )
    .limit(1);
  if (reserved !== undefined) {
    throw new SetupFailure(
      'reservation',
      '予約録画が動いている（または15分以内に始まる）ため、チャンネルの検出は行えない',
    );
  }
}

/**
 * このマシンのチューナーでスキャンして、できたChannels.jsonを読む。全録・録画・予約録画が動いていれば断り、
 * 空いているチューナーが1本もなければ（全部使用中）断る。経過を進み具合に書く。
 *
 * @param deps coordinatorの依存
 * @param progress 進み具合を書き込む関数
 * @param options 待つ間隔と上限（ミリ秒）。省くと既定
 * @returns 検出した局と、いつ・誰が検出したか
 * @throws {SetupFailure} 断る場合、チューナーが見つからない場合、時間内に終わらない場合、結果を読めない場合
 */
export async function runLocalScan(
  deps: Deps,
  progress: (value: SetupTaskProgress) => Promise<void>,
  options: {
    pollMs?: number;
    scanTimeoutMs?: number;
    listTimeoutMs?: number;
    pickupTimeoutMs?: number;
  },
): Promise<LastScan> {
  await assertCanScan(deps);
  await progress({ phase: 'checking' });
  const pickup =
    options.pickupTimeoutMs === undefined ? {} : { pickupTimeoutMs: options.pickupTimeoutMs };
  const found = await listIsdbTuners(deps, {
    ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
    ...(options.listTimeoutMs === undefined ? {} : { timeoutMs: options.listTimeoutMs }),
    ...pickup,
  });
  if (found.length === 0) {
    throw new SetupFailure(
      'no_tuner',
      'チューナーが見つからなかった（接続とドライバーを確認する）',
    );
  }
  if (found.every((t) => t.busy)) {
    throw new SetupFailure(
      'tuners_busy',
      'チューナーがすべて使用中のため、チャンネルの検出は行えない',
    );
  }
  // このマシンのBS・CSのチューナーのどれかが給電するなら、スキャンでも給電する（しないとBS・CSが見つからない）
  const [powered] = await deps.db
    .select({ id: tuners.id })
    .from(tuners)
    .innerJoin(tunerHosts, eq(tunerHosts.id, tuners.hostId))
    .where(
      and(
        eq(tunerHosts.kind, 'local'),
        eq(tuners.lnbPower, true),
        inArray(tuners.band, ['bs_cs', 'any']),
      ),
    )
    .limit(1);
  const result = await requestIsdbScan(deps, 'scan', {
    lnbPower: powered !== undefined,
    pollMs: options.pollMs ?? 5_000,
    ...(options.scanTimeoutMs === undefined ? {} : { timeoutMs: options.scanTimeoutMs }),
    ...pickup,
    onTick: (elapsedSeconds) =>
      progress({
        phase: 'scanning',
        elapsedSeconds,
        estimatedSeconds: ISDB_SCAN_ESTIMATED_SECONDS,
      }),
  });
  if (result.status === 'timeout') {
    throw new SetupFailure('timeout', '検出が時間内に終わらなかった');
  }
  const last = result.status === 'done' ? await readLastScan(deps) : null;
  if (last === null) {
    throw new SetupFailure(
      'scan_failed',
      'チャンネルの検出を終えられなかった（アンテナとチューナーの接続を確認する）',
    );
  }
  return last;
}
