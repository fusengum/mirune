/**
 * 設定の反映（mirakc-configキュー）。設定画面がconfig_revisionsにpendingで置いた版を、mirakcの状態ディレクトリの
 * next/ に書き、reloadのシグナル（ファイル）を置く。entrypointがmirakcを止めてnext/ をcurrent/ に入れ替えて起こす。
 * その結果（apply-resultのstatus=started）と、全録（A）ならrecorderが全部録画中になることを待ってappliedにする。
 * startedのあとも、entrypointが入れ替えた設定ですぐ落ちたmirakcを1つ前の設定に戻す間（{@link ROLLBACK_WATCH_MS}）は
 * apply-resultを見続け、failedに変われば版をfailedにする（戻した古い設定でもrecorderは録画中に戻るため、録画だけでは見分けられない）。
 * 待っても確認できなければfailedにして通知する（録画が止まったままならhealthも別に通知する）。
 *
 * キューは`mirakc-config`、ペイロードは`@mirune/shared/queue`の`mirakcConfigPayloadSchema`。ジョブを積むのは設定画面（web）と、
 * 予約録画のために反映を延ばすとき（{@link applyRevision}）、取りこぼした版を積み直す処理。同じ版は何度届いても、pending
 * でなければ何もしない（冪等）。
 *
 * @see docs/design/skeleton.md §6.4
 * @module
 */
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq, gt, inArray, lte } from 'drizzle-orm';
import { DEFER_BUSY_STATUSES, DEFER_LEAD_MS } from '@mirune/shared/domain';
import { configRevisions, readSetting, reservations } from '@mirune/shared/db';
import {
  IMAGE_FEATURES_FILE,
  IMAGE_FEATURE_MIRUNE_TUNE,
  MIRUNE_TUNE_IMAGE_NOTICE,
  type RingPlan,
  type TimeshiftLayout,
  parseImageFeatures,
  parseTimeshiftLayout,
  ringPlanToTsv,
  usesMiruneTune,
} from '@mirune/shared/mirakc';
import { jobIds } from '@mirune/shared/queue';
import { nextMaintenanceAt } from '@mirune/shared/mirakc-plan';
import type { Deps } from './deps';
import { abortableSleep } from './events';
import { raiseNotification } from './notify';

/** {@link applyRevision}の待ち方 */
export interface ApplyOptions {
  /** 反映の結果を待つ上限（ミリ秒）。省くと{@link APPLY_TIMEOUT_MS} */
  timeoutMs?: number;
  /** apply-resultを読む間隔（ミリ秒）。省くと3秒 */
  pollMs?: number;
  /** 予約録画のために反映を延ばしている間、最初に延ばした時刻（UNIXミリ秒）。延ばすのは次のメンテナンス時刻まで */
  deferredSince?: number;
  /** 延ばしたときに、次に確かめるまでの間隔（ミリ秒）。既定は{@link DEFER_RETRY_MS} */
  deferRetryMs?: number;
  /**
   * startedのあと、1つ前の設定への戻し（apply-resultのfailed）を見続ける長さ（ミリ秒。startedのatから数える）。
   * 省くと{@link ROLLBACK_WATCH_MS}。結果を待つ上限（timeoutMs）は越えない
   */
  rollbackWatchMs?: number;
}

/** {@link applyRevision}の結果 */
export interface ApplySummary {
  /** 反映しようとした版のID */
  revisionId: number;
  /** 反映した、失敗した、何もしなかった、予約録画のために延ばした */
  outcome: 'applied' | 'failed' | 'skipped' | 'deferred';
  /** 失敗や、何もしなかった・延ばした理由 */
  reason?: string;
}

/** 予約・視聴用（mirakc B）の設定の反映を、予約録画のために延ばすとき、次に確かめるまでの間隔 */
export const DEFER_RETRY_MS = 5 * 60_000;
export { DEFER_LEAD_MS };

/** 反映を延ばす理由。利用者に見せる文（設定の「反映の記録」に出す。ですます調） */
export interface ReserveBusy {
  /** 設定の「反映の記録」に出す案内 */
  notice: string;
  /** 録画が終わる時刻の見込み。分からなければnull */
  until: Date | null;
}

/** 反映を延ばす理由になる予約の状態 */
const BUSY_STATUSES = DEFER_BUSY_STATUSES;

/**
 * 予約・視聴用のmirakc Bで予約録画が動いているか、またはすぐ始まるか（docs/design/reservation.md §6.3）。
 * Bの設定の反映は再起動なので、録画中の予約が途切れる。見るのは次の3つ：
 *  - Miruneの予約で、録画中（recording）のもの
 *  - Miruneの予約（Bで録るもの）で、{@link DEFER_LEAD_MS}以内に始まる、または始まっていて終わっていないもの
 *  - Bのrecorders APIに録画中の予約があるもの（Miruneの予約の外で始めた録画も止めない）。Bが応えないときは見ない
 * EDCBに送った予約は、Miruneは中身を知らないので見ない。
 *
 * @param deps DB、現在時刻、mirakc Bのクライアント
 * @returns 録画中またはまもなく始まる予約があれば案内と終わりの見込み。なければnull
 */
export async function findReserveBusy(
  deps: Pick<Deps, 'db' | 'now' | 'clientB'>,
): Promise<ReserveBusy | null> {
  const now = deps.now();
  const recording = await deps.db
    .select({ endAt: reservations.endAt })
    .from(reservations)
    .where(and(eq(reservations.backend, 'mirakc'), eq(reservations.status, 'recording')));
  const soon = await deps.db
    .select({ startAt: reservations.startAt, endAt: reservations.endAt })
    .from(reservations)
    .where(
      and(
        eq(reservations.backend, 'mirakc'),
        eq(reservations.mode, 'tuner'),
        inArray(reservations.status, BUSY_STATUSES),
        lte(reservations.startAt, new Date(now.getTime() + DEFER_LEAD_MS)),
        gt(reservations.endAt, now),
      ),
    );
  const ends = [...recording, ...soon].map((row) => row.endAt);
  if (ends.length > 0) {
    const until = new Date(Math.max(...ends.map((end) => end.getTime())));
    return {
      notice:
        recording.length > 0
          ? '予約録画中のため、録画が終わってから反映します。'
          : '予約録画がまもなく始まるため、録画が終わってから反映します。',
      until: until.getTime() > now.getTime() ? until : null,
    };
  }
  if (deps.clientB !== undefined) {
    const live = await deps.clientB.getRecordingRecorders().catch(() => []);
    if (live.length > 0) {
      return {
        notice: '予約録画中のため、録画が終わってから反映します。',
        until: null,
      };
    }
  }
  return null;
}

/** 反映の結果を待つ上限（既定） */
export const APPLY_TIMEOUT_MS = 5 * 60_000;
/** apply-resultを読む既定の間隔（ミリ秒） */
const DEFAULT_POLL_MS = 3_000;
/**
 * startedのあと、1つ前の設定への戻しを見続ける長さ（既定）。entrypointは入れ替えた直後のmirakcが
 * ROLLBACK_WINDOW（既定60秒）より早く落ちたら戻すので、落ちたのを見つける間隔と戻す手間の分を足す
 */
export const ROLLBACK_WATCH_MS = 90_000;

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
 * 書きかけを読まれないよう、別名で書いてから名前を変える。
 *
 * @param path 書き込み先
 * @param data 書き込む内容
 */
async function writeAtomic(path: string, data: string): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

/**
 * 設定がmirune-tuneを使うのに、動いているmirakcのイメージがそれを持たないか（状態ディレクトリのimage-features。ない＝古いイメージ）。
 * 更新で全録の作り直しを断ったとき、古いイメージのコンテナへ新しい受信の設定を反映すると受信できなくなるので、
 * 設定を作る側（admin mirakc generate）も反映する側（applyRevision）も、真のときは作らない・反映しない。
 *
 * @param stateDir mirakcの状態ディレクトリ
 * @param yamls 反映しようとする設定（YAML）の一覧
 * @returns イメージがmirune-tuneを持たなければtrue
 */
export async function imageLacksMiruneTune(
  stateDir: string,
  yamls: readonly string[],
): Promise<boolean> {
  if (!yamls.some(usesMiruneTune)) return false;
  const features = parseImageFeatures(
    await readFile(join(stateDir, IMAGE_FEATURES_FILE), 'utf8').catch(() => null),
  );
  return !features.has(IMAGE_FEATURE_MIRUNE_TUNE);
}

/**
 * 設定（config.yml、ring-plan）を状態ディレクトリのnext/ に置き、reloadのシグナルを置く（docs/design/skeleton.md §6.4）。
 * 計画がなければ空の計画を置く
 * （entrypointはring-planがないと設定を入れ替えない）。
 *
 * @param stateDir mirakcの状態ディレクトリ
 * @param yaml 置く設定（config.yml）
 * @param plan 全録のring-plan。ない（予約・視聴用など）ならnull
 */
export async function placeNextConfig(
  stateDir: string,
  yaml: string,
  plan: RingPlan | null,
): Promise<void> {
  const next = join(stateDir, 'next');
  // 前に置いたチューナー別のmirakcの形の設定が残っていると、entrypointはそちらを先に使う（layout.tsv）
  await rm(join(next, 'layout.tsv'), { force: true });
  await rm(join(next, 'shards'), { recursive: true, force: true });
  await mkdir(next, { recursive: true });
  await writeAtomic(join(next, 'config.yml'), yaml);
  const ringPlan: RingPlan = plan ?? { version: 1, entries: [] };
  await writeAtomic(join(next, 'ring-plan.json'), `${JSON.stringify(ringPlan, null, 2)}\n`);
  await writeAtomic(join(next, 'ring-plan.tsv'), ringPlanToTsv(ringPlan));
  await writeFile(join(stateDir, 'reload'), '');
}

/**
 * チューナー別のmirakcの一覧（layout.tsv）の中身。1行に1つ：名前、ポート。
 *
 * @param layout チューナー別のmirakcの形の設定
 * @returns layout.tsvの内容
 */
export const layoutTsv = (layout: TimeshiftLayout): string =>
  layout.shards.map((shard) => `${shard.name}\t${shard.port}\n`).join('');

/**
 * チューナー別のmirakcの形の設定（docs/design/timeshift-hot-change.md §4.4）をdirに書く。dir/layout.tsvと、チューナー別のmirakcごとの
 * dir/shards/<名前>/config.yml・ring-plan.tsv。前に書いたチューナー別のmirakcの形・1つの設定のファイルは消してから書く。
 *
 * @param dir 書き込み先のディレクトリ
 * @param layout チューナー別のmirakcの形の設定
 */
export async function placeLayoutFiles(dir: string, layout: TimeshiftLayout): Promise<void> {
  await mkdir(dir, { recursive: true });
  await rm(join(dir, 'layout.tsv'), { force: true });
  await rm(join(dir, 'shards'), { recursive: true, force: true });
  for (const name of ['config.yml', 'ring-plan.tsv', 'ring-plan.json']) {
    await rm(join(dir, name), { force: true });
  }
  for (const shard of layout.shards) {
    const shardDir = join(dir, 'shards', shard.name);
    await mkdir(shardDir, { recursive: true });
    await writeAtomic(join(shardDir, 'config.yml'), shard.yaml);
    await writeAtomic(join(shardDir, 'ring-plan.tsv'), ringPlanToTsv(shard.ringPlan));
  }
  // 一覧は最後に置く（entrypointは一覧があればチューナー別のmirakcの形の設定とみなす）
  await writeAtomic(join(dir, 'layout.tsv'), layoutTsv(layout));
}

/**
 * チューナー別のmirakcの形の設定を状態ディレクトリのnext/ に置く。reloadをtrueにすると反映のシグナルも置く
 * （移行の準備では置かない。作り直した新しいentrypointが、起動のときに使う）。
 *
 * @param stateDir mirakcの状態ディレクトリ
 * @param layout チューナー別のmirakcの形の設定
 * @param options `reload`がtrueなら反映のシグナルを置く。既定はtrue
 */
export async function placeNextLayout(
  stateDir: string,
  layout: TimeshiftLayout,
  options: { reload: boolean } = { reload: true },
): Promise<void> {
  await placeLayoutFiles(join(stateDir, 'next'), layout);
  if (options.reload) await writeFile(join(stateDir, 'reload'), '');
}

/**
 * 動いているチューナー別のmirakcの形の設定（layout.tsvとチューナー別のmirakcごとのcurrent/）が、この一覧と同じか。
 *
 * @param stateDir mirakcの状態ディレクトリ
 * @param layout 比べる設定
 * @returns 同じならtrue
 */
export async function sameAsRunningLayout(
  stateDir: string,
  layout: TimeshiftLayout,
): Promise<boolean> {
  const read = (path: string) => readFile(path, 'utf8').catch(() => null);
  if ((await read(join(stateDir, 'layout.tsv'))) !== layoutTsv(layout)) return false;
  for (const shard of layout.shards) {
    const current = join(stateDir, 'shards', shard.name, 'current');
    if ((await read(join(current, 'config.yml'))) !== shard.yaml) return false;
    if ((await read(join(current, 'ring-plan.tsv'))) !== ringPlanToTsv(shard.ringPlan))
      return false;
  }
  return true;
}

/**
 * apply-result（status=started|failed、at=UNIX秒、message=…）を読む。
 *
 * @param stateDir mirakcの状態ディレクトリ
 * @returns 状態、時刻（UNIX秒）、メッセージ。ファイルがない、時刻が読めなければnull
 */
export async function readApplyResult(
  stateDir: string,
): Promise<{ status: string; at: number; message: string } | null> {
  const text = await readFile(join(stateDir, 'apply-result'), 'utf8').catch(() => null);
  if (text === null) return null;
  const field = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(text)?.[1] ?? '';
  const at = Number(field('at'));
  if (!Number.isFinite(at)) return null;
  return { status: field('status'), at, message: field('message') };
}

/**
 * 対象の状態ディレクトリ。Bは未指定のことがある（その構成ではBの版は作られない）。
 *
 * @param deps 状態ディレクトリを持つ依存
 * @param target 反映の対象（全録のAか予約・視聴のB）
 * @returns 状態ディレクトリのパス。未指定ならundefined
 */
function stateDirOf(deps: Deps, target: 'mirakc_a' | 'mirakc_b'): string | undefined {
  return target === 'mirakc_a' ? deps.mirakcStateDir : deps.mirakcBStateDir;
}

/**
 * apply-resultがsinceより新しくstartedまたはfailedになるのを待つ。
 *
 * @param input 待つ条件。`stateDir`は状態ディレクトリ、`since`はこの時刻（1秒の余裕あり）より新しい結果を待つ、
 *   `deadline`は待つ上限の時刻（エポックミリ秒）、`pollMs`は読む間隔、`now`は現在時刻、`signal`は中断のシグナル
 * @returns 始まった、失敗した（メッセージ付き）、時間切れ（中断を含む）のいずれか
 */
export async function waitForApplyResult(input: {
  stateDir: string;
  since: Date;
  deadline: number;
  pollMs: number;
  now: () => Date;
  signal: AbortSignal;
}): Promise<
  | { outcome: 'started'; at: number }
  | { outcome: 'failed'; message: string }
  | { outcome: 'timeout' }
> {
  while (input.now().getTime() < input.deadline && !input.signal.aborted) {
    const result = await readApplyResult(input.stateDir);
    if (result !== null && result.at * 1000 >= input.since.getTime() - 1000) {
      if (result.status === 'failed') return { outcome: 'failed', message: result.message };
      if (result.status === 'started') return { outcome: 'started', at: result.at };
    }
    await abortableSleep(input.pollMs, input.signal);
  }
  return { outcome: 'timeout' };
}

/**
 * startedのあとに、apply-resultがfailed（entrypointが1つ前の設定に戻した）に変わっていないかを1回読む。
 * entrypointは入れ替えた設定でmirakcがすぐ落ちると、1つ前の設定に戻してfailedを書く（deploy/mirakc/lib.shの
 * rollback_to_previous、shards.shのrollback_layout）。
 *
 * @param stateDir mirakcの状態ディレクトリ
 * @param since この時刻（1秒の余裕あり）より新しいfailedだけを見る
 * @returns failedに変わっていればそのメッセージ。変わっていなければnull
 */
export async function readRollback(stateDir: string, since: Date): Promise<string | null> {
  const result = await readApplyResult(stateDir);
  if (result?.status !== 'failed') return null;
  if (result.at * 1000 < since.getTime() - 1000) return null;
  return result.message;
}

/**
 * entrypointのfailedのメッセージが、1つ前の設定に戻したことを表すか。
 *
 * @param message apply-resultのmessage
 * @returns 戻したことを表せばtrue
 */
const isRollbackMessage = (message: string): boolean => message.includes('前の設定に戻した');

/**
 * 予約録画が動いている（またはまもなく始まる）なら、反映を延ばして{@link ApplySummary}を返す。延ばさないならnull。
 * 版の`scheduledAt`を次に確かめる時刻にし、`error`に案内を置く（設定の「反映の記録」に出る）。次の確かめは、別のIDで積み直す。
 * 最初に延ばした時刻の次のメンテナンス時刻を過ぎたら、予約録画があっても反映する（続く予約で、いつまでも反映されないのを避ける）。
 *
 * @param deps coordinatorの依存
 * @param revisionId 反映する版のID
 * @param options 延ばし始めた時刻と確かめる間隔
 * @returns 延ばしたら結果。延ばさないならnull
 */
async function deferForReservations(
  deps: Deps,
  revisionId: number,
  options: ApplyOptions,
): Promise<ApplySummary | null> {
  const { db, log, now } = deps;
  const busy = await findReserveBusy(deps);
  const current = now();
  const since = options.deferredSince ?? current.getTime();
  const maintenanceTime = await readSetting(db, 'maintenance.time').catch(() => '04:00');
  const limit = nextMaintenanceAt(maintenanceTime, new Date(since));
  if (busy === null) return null;
  if (current.getTime() >= limit.getTime()) {
    log.warn(
      { revisionId },
      '予約録画が続いているが、延ばす期限（メンテナンス時刻）を過ぎたので反映する',
    );
    return null;
  }
  const retryMs = options.deferRetryMs ?? DEFER_RETRY_MS;
  // 録画が終わる見込みの時刻に確かめる（短い間隔より先なら、そちらに合わせる）。期限は越えない
  const wanted = Math.max(current.getTime() + retryMs, busy.until?.getTime() ?? 0);
  const retryAt = new Date(Math.min(wanted, limit.getTime()));
  await db
    .update(configRevisions)
    .set({ scheduledAt: retryAt, error: busy.notice })
    .where(and(eq(configRevisions.id, revisionId), eq(configRevisions.status, 'pending')));
  await deps.queues.mirakcConfig.add(
    'mirakc-config',
    { revisionId, deferredSince: since },
    {
      jobId: jobIds.mirakcConfigDeferred(revisionId, retryAt.getTime()),
      delay: Math.max(0, retryAt.getTime() - current.getTime()),
    },
  );
  log.info(
    { revisionId, retryAt: retryAt.toISOString() },
    '予約録画が動いているので、予約・視聴の設定の反映を延ばした',
  );
  return { revisionId, outcome: 'deferred', reason: busy.notice };
}

/**
 * pendingの版を反映する。next/ に書いてreloadのシグナルを置き、entrypointの結果と録画の再開を待って`applied`にする。
 * 動いている設定と同じなら入れ替えずに`applied`にする。失敗したら`failed`にして通知する。
 * workerを止めるために待ちを打ち切ったときは、版を`pending`のまま残す。
 *
 * @param deps coordinatorの依存
 * @param revisionId 反映する版（config_revisions）のID
 * @param options 待ち方と、延ばし始めた時刻
 * @returns 反映の結果
 */
export async function applyRevision(
  deps: Deps,
  revisionId: number,
  options: ApplyOptions = {},
): Promise<ApplySummary> {
  const { db, log, now } = deps;
  const timeoutMs = options.timeoutMs ?? APPLY_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;

  const [revision] = await db
    .select()
    .from(configRevisions)
    .where(eq(configRevisions.id, revisionId));
  if (revision === undefined) return { revisionId, outcome: 'skipped', reason: 'missing' };
  if (revision.status !== 'pending') {
    return { revisionId, outcome: 'skipped', reason: revision.status };
  }

  /**
   * 版をfailedにして通知する。
   *
   * @param reason 失敗の理由（版のerrorと通知のpayloadに残す）
   * @param rolledBack entrypointが1つ前の設定に戻したか（通知の文を変える）
   * @returns 失敗の結果
   */
  const fail = async (reason: string, rolledBack = false): Promise<ApplySummary> => {
    await db
      .update(configRevisions)
      .set({ status: 'failed', error: reason })
      .where(eq(configRevisions.id, revisionId));
    log.error({ revisionId, target: revision.target, reason }, '設定を反映できなかった');
    await raiseNotification(deps, {
      kind: 'config_apply_failed',
      severity: 'error',
      message:
        reason === MIRUNE_TUNE_IMAGE_NOTICE
          ? '設定は反映していません（録画は現在の設定のまま継続しています）。全録を作成し直すと、新しい受信の方法に切り替わります。'
          : rolledBack
            ? revision.target === 'mirakc_a'
              ? '全録の設定を反映できませんでした。新しい設定で全録を開始できなかったため、1つ前の設定で全録を継続しています。設定を確認してください。'
              : '予約・視聴の設定を反映できませんでした。新しい設定で開始できなかったため、1つ前の設定で継続しています。設定を確認してください。'
            : revision.target === 'mirakc_a'
              ? `全録の設定を反映できませんでした。全録が止まっている可能性があります。「全録の状態」を確認してください。`
              : `予約・視聴の設定を反映できませんでした。番組情報の収集が止まっている可能性があります。設定を確認してください。`,
      payload: { revisionId, target: revision.target, reason },
      dedupeKey: `config_apply_failed:${revisionId}`,
    });
    return { revisionId, outcome: 'failed', reason };
  };

  const stateDir = stateDirOf(deps, revision.target);
  if (stateDir === undefined) return fail('状態ディレクトリが設定されていない');

  // 全録をチューナー別のmirakcの形で動かすか（docs/design/timeshift-hot-change.md §4.10）。
  // 1プロセスの形の環境は、更新のコマンドで移すまで、1つの設定を置く
  let layout: TimeshiftLayout | null = null;
  if (
    revision.target === 'mirakc_a' &&
    (await readSetting(db, 'mirakc.timeshift_layout')) === 'shards'
  ) {
    layout = parseTimeshiftLayout(revision.shards);
    if (layout === null)
      return fail('チューナーごとの全録の設定がない版（チューナーごとの形に移す前に作成した版）');
  }

  // 動いている設定と同じ中身なら、入れ替えずに反映済みにする。作り直しても何も変わらず、全録が途切れるだけのため
  // （例：全録用にして保存し、反映の前に元へ戻した）。入れ替えのシグナルが残っているあいだはcurrent/ が古いので比べない
  const unchanged =
    !(await exists(join(stateDir, 'reload'))) &&
    (layout === null
      ? (await readFile(join(stateDir, 'current', 'config.yml'), 'utf8').catch(() => null)) ===
        revision.yaml
      : await sameAsRunningLayout(stateDir, layout));
  if (unchanged) {
    await db
      .update(configRevisions)
      .set({ status: 'applied', appliedAt: now(), error: null })
      .where(eq(configRevisions.id, revisionId));
    log.info(
      { revisionId, target: revision.target },
      '動いている設定と同じなので、入れ替えずに反映済みにした',
    );
    return { revisionId, outcome: 'applied', reason: 'unchanged' };
  }

  // 古いイメージのコンテナへ、mirune-tuneを使う設定は反映しない（受信できなくなる）。全録を作り直すと切り替わる
  if (
    await imageLacksMiruneTune(stateDir, [
      revision.yaml,
      ...(layout?.shards.map((x) => x.yaml) ?? []),
    ])
  ) {
    return fail(MIRUNE_TUNE_IMAGE_NOTICE);
  }

  // 予約・視聴用（B）の反映は再起動なので、予約録画が動いている間は延ばす（動いている設定と同じなら、上で反映済みにしてある）
  if (revision.target === 'mirakc_b') {
    const deferred = await deferForReservations(deps, revision.id, options);
    if (deferred !== null) return deferred;
  }

  // 1. next/ に書き、reloadのシグナルを置く
  const startedAt = now();
  try {
    if (layout !== null) await placeNextLayout(stateDir, layout);
    else
      await placeNextConfig(
        stateDir,
        revision.yaml,
        revision.target === 'mirakc_a' && revision.ringPlan !== null
          ? (revision.ringPlan as RingPlan)
          : null,
      );
    log.info({ revisionId, target: revision.target }, '設定を置いて反映の合図を出した');
  } catch (error) {
    return fail(`設定を置けなかった：${error instanceof Error ? error.message : String(error)}`);
  }

  // 2. entrypointが入れ替えて起こすのを待つ（apply-resultのatがシグナルより新しくなる）
  const deadline = startedAt.getTime() + timeoutMs;
  const signal = deps.stopSignal ?? new AbortController().signal;
  // workerを止めるために待ちを打ち切ったときは、失敗にも通知にもしない。シグナルはもう置いてあり、entrypointは入れ替えを続ける。
  // 版はpendingのまま残し、次のcoordinatorが積み直して（requeueLostRevisions）反映済みかを確かめる
  const stopped = (): ApplySummary => {
    log.info(
      { revisionId, target: revision.target },
      'workerを止めるので、反映の確認を次の起動に任せた',
    );
    return { revisionId, outcome: 'skipped', reason: 'stopping' };
  };
  const started = await waitForApplyResult({
    stateDir,
    since: startedAt,
    deadline,
    pollMs,
    now,
    signal,
  });
  if (started.outcome === 'failed') {
    return fail(started.message || '反映に失敗した', isRollbackMessage(started.message));
  }
  if (started.outcome === 'timeout' && signal.aborted) return stopped();
  if (started.outcome === 'timeout') return fail('反映の結果を時間内に確認できなかった');
  // startedを書いたあとに、入れ替えた設定のmirakcがすぐ落ちて1つ前の設定に戻ることがある。戻した古い設定でも
  // recorderは録画中に戻るので、録画の確認だけでなく、apply-resultがfailedに変わっていないかも見る
  const startedTime = new Date(started.at * 1000);
  const rolledBack = (message: string) =>
    fail(message || '入れ替えた設定で起動できず、1つ前の設定に戻した', true);

  // 3. 全録（A）は、計画のrecorderが全部録画中になるのを待つ。Bは起動を確かめるだけ
  if (revision.target === 'mirakc_a') {
    const plan = (revision.ringPlan as RingPlan | null) ?? { version: 1, entries: [] };
    const expected = new Set(plan.entries.map((e) => e.recorder));
    let confirmed = expected.size === 0;
    while (!confirmed && now().getTime() < deadline && !signal.aborted) {
      const back = await readRollback(stateDir, startedTime);
      if (back !== null) return rolledBack(back);
      try {
        const recorders = await deps.client.getTimeshiftRecorders();
        const recording = new Set(recorders.filter((r) => r.recording).map((r) => r.name));
        confirmed = [...expected].every((name) => recording.has(name));
      } catch {
        // 再起動の途中はAPIが応えない
      }
      if (!confirmed) await abortableSleep(pollMs, signal);
    }
    if (!confirmed && signal.aborted) return stopped();
    if (!confirmed) return fail('反映後に全録の録画が始まったことを確認できなかった');
  } else if (deps.clientB !== undefined) {
    let up = false;
    while (!up && now().getTime() < deadline && !signal.aborted) {
      up = await deps.clientB.getVersion().then(
        () => true,
        () => false,
      );
      if (!up) await abortableSleep(pollMs, signal);
    }
    if (!up && signal.aborted) return stopped();
    if (!up) return fail('反映後に予約・視聴のmirakcが応えることを確認できなかった');
  }

  // 4. 戻しが起きうる間（startedのatから数える）は、apply-resultがfailedに変わらないかを見続ける。結果を待つ上限は越えない
  const watchUntil = Math.min(
    started.at * 1000 + (options.rollbackWatchMs ?? ROLLBACK_WATCH_MS),
    deadline,
  );
  for (;;) {
    const back = await readRollback(stateDir, startedTime);
    if (back !== null) return rolledBack(back);
    if (now().getTime() >= watchUntil) break;
    if (signal.aborted) return stopped();
    await abortableSleep(Math.min(pollMs, Math.max(0, watchUntil - now().getTime())), signal);
  }

  await db
    .update(configRevisions)
    .set({ status: 'applied', appliedAt: now(), error: null })
    .where(eq(configRevisions.id, revisionId));
  log.info({ revisionId, target: revision.target }, '設定を反映した');
  return { revisionId, outcome: 'applied' };
}
