/**
 * 録画先・保存先がつながっているかの見張り（healthの1分ごとの確認から呼ぶ）。
 *
 * 守りたいこと：外付けや別ディスクをマウントして使う構成で、マウントが外れる（WindowsのWSL2でwsl --mountが
 * 戻らない、NFSが外れる、ディスクが落ちる）と、コンテナは何事もなかったように空のディレクトリに録画を始め、
 * 全録のリングがシステムのディスクを埋めたり、保存先が空に見えたりする。それを通知する。
 * 触れるのは、Redis（`redisKeys.healthStorages`、`redisKeys.storageMarkerMissing`）、DBの`storages`の読み取り、
 * 保存先のファイルシステム（stat、マーカーの読み書き）、状態ディレクトリの保存先の一覧ファイル。
 *
 * 判定の仕方：
 * - コンテナの中では、保存先はbindマウントなので、親ディレクトリとのstat().devの比較は常に「別」になって役に立たない。
 *   代わりに、システム側のディスクのdev（stat().dev）と比べる。システム側とは、mirakcの状態ディレクトリ
 *   （MIRUNE_DATA_DIRの下）と、Dockerのデータ領域（コンテナの /etc/hosts のある場所）。マウントが外れると、保存先の
 *   ディレクトリはホストのルートのファイルシステムに落ちる（Dockerが空のディレクトリを作る）ので、これらと同じdevになる。
 * - **もともとマウントを使わない構成**（保存先がシステムと同じファイルシステム）では、いつでも「同じ」なので、
 *   見張らない。「別のファイルシステムとしてつながっていたことがある」保存先だけを見張る（その記録をRedisに残す。
 *   消えない。初期設定の保存先の確認probe-storageでも付け直す）。誤報を出さないことを優先して、記録がないものは見ない。
 * - つながっていない状態がhealth.recording_down_minutes（既定3分）続いてから通知する。起動の直後に、
 *   マウントが数秒遅れて戻るだけの場合に誤報しない。続く間は30分に1回、戻ったら1回だけ通知する。
 * - 見つけられない側（システム側のdevが取れない、構成が違う）は、何もしない。
 *
 * マーカーのファイルの見張り：MIRUNE_STORAGE_MARKERSの保存先のマーカー（.mirune-storage）が
 * なければ「見つからない」とする。ディスクがマウントされていない状態で、マウント先そのものを保存先にした構成も見つけられる
 * （dev比較では気づけない）。同じしきい値・同じ間隔・同じ戻りの通知に乗せ、dev比較と合わせて1つの通知にする。
 * 見つからない間は、画面のバナー（web）のために、Redisに今の状態（redisKeys.storageMarkerMissing）を書く。
 *
 * @see docs/design/windows.md §4.2
 * @see docs/design/installer.md §17.3
 * @module
 */
import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { readSetting, storages } from '@mirune/shared/db';
import {
  STORAGE_MARKER_FILE,
  STORAGE_MARKER_LABELS,
  type StorageMarkerKind,
  isStorageMarkerValid,
  storageMarkerKinds,
} from '@mirune/shared/domain';
import { SUB_STORAGE_LIST_FILE } from '../../adapters/storage-marker';
import { redisKeys } from '@mirune/shared/queue';
import type { Deps } from './deps';
import { MINUTE_MS } from './health-common';
import { raiseNotification } from './notify';
import {
  storageMarkerMissingMessage,
  storageMarkerRecoveredMessage,
  storageMissingMessage,
  storageRecoveredMessage,
} from './notify-messages';

/**
 * ルート（全録の録画先と変換済みの保存先）の下に足した、登録した保存先ごとにマーカーを置き、確かめる保存先の一覧を
 * 状態ディレクトリに書く。全録のmirakc（起動のとき）と変換（書く前）が同じ一覧を読み、
 * 一覧にある保存先のマーカーがなければ書かない（外れたディスクの代わりに、親のディスクの空のディレクトリへ書かない）。
 *
 * - 保存先のディスクが、ルートと別のファイルシステムとしてつながっている（devがルートと違う）ときだけ、マーカーを置いて一覧に入れる。
 *   同じファイルシステムのディレクトリ（ただのサブディレクトリ、外れて空のディレクトリ）には置かない：置くと、外れたディスクの
 *   代わりの空のディレクトリを「ある」と認めてしまうため
 * - 一覧に入れた保存先は、外れてマーカーが見えなくなっても、一覧に残す（戻ればマーカーが見える）。保存先の登録が外れたら一覧からも外す
 *
 * 失敗しても、警告のログを出すだけで、見張りは止めない。
 *
 * @param deps DB、ルート、状態ディレクトリ、保存先のマーカーの設定、ログ
 * @see docs/design/installer.md §17.6
 */
export async function syncSubStorageMarkers(
  deps: Pick<
    Deps,
    'db' | 'ringRoot' | 'archiveRoot' | 'mirakcStateDir' | 'fsDev' | 'storageGuard' | 'log'
  >,
): Promise<void> {
  const { mirakcStateDir, storageGuard } = deps;
  if (mirakcStateDir === undefined || storageGuard === undefined) return;
  const listFile = join(mirakcStateDir, SUB_STORAGE_LIST_FILE);
  try {
    const fsDev = deps.fsDev ?? defaultFsDev;
    const known = new Set(await storageGuard.listSubStorages());
    const rows = await deps.db
      .select({ path: storages.path, kind: storages.kind })
      .from(storages)
      .where(eq(storages.enabled, true));
    const next = new Set<string>();
    for (const row of rows) {
      const root = resolve(row.kind === 'ring' ? deps.ringRoot : deps.archiveRoot);
      const path = resolve(row.path);
      if (path === root || !path.startsWith(`${root}/`)) continue;
      let present = false;
      try {
        present = isStorageMarkerValid(
          await readFile(join(path, STORAGE_MARKER_FILE), 'utf8'),
          storageGuard.installId,
        );
      } catch {
        present = false;
      }
      if (present || known.has(path)) {
        next.add(path);
        continue;
      }
      const [pathDev, rootDev] = [await fsDev(path), await fsDev(root)];
      if (pathDev === null || rootDev === null || pathDev === rootDev) continue;
      const kind = row.kind === 'ring' ? 'ring' : 'archive';
      const body = [
        'mirune_storage=1',
        `kind=${kind}`,
        ...(storageGuard.installId ? [`install_id=${storageGuard.installId}`] : []),
        `created=${new Date().toISOString()}`,
        '',
      ].join('\n');
      try {
        await writeFile(join(path, STORAGE_MARKER_FILE), body, { flag: 'wx' });
        next.add(path);
        deps.log.info({ path }, '足した保存先に目印を置いた');
      } catch (error) {
        deps.log.warn({ err: error, path }, '足した保存先に目印を置けなかった');
      }
    }
    const text = [...next]
      .sort()
      .map((path) => `${path}\n`)
      .join('');
    const same = next.size === known.size && [...next].every((path) => known.has(path));
    if (!same || (next.size > 0 && !(await fileExists(listFile)))) {
      const temporary = `${listFile}.tmp`;
      await writeFile(temporary, text);
      await rename(temporary, listFile);
    }
  } catch (error) {
    deps.log.warn({ err: error }, '足した保存先の目印の一覧を更新できなかった');
  }
}

/**
 * ファイルかディレクトリが在るかを調べる。
 *
 * @param path 調べるパス
 * @returns 在れば`true`
 */
async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** 全録の録画先の呼び名（通知の文に出す） */
export const LABEL_RING = '全録の録画先';
/** 変換済みの番組の保存先の呼び名（通知の文に出す） */
export const LABEL_ARCHIVE = '変換済みの番組の保存先';

/** 見張る保存先の1つ */
export interface MountTarget {
  /** 保存先のディレクトリ */
  path: string;
  /** 通知の文に出す呼び名（{@link LABEL_RING}か{@link LABEL_ARCHIVE}） */
  label: string;
}

/** 保存先のつながりの状態。`separate`はシステムと別のファイルシステム、`shared`はシステムと同じ、`absent`は存在しない */
export type MountState = 'separate' | 'shared' | 'absent';

/**
 * パスのファイルシステムのdev（stat().dev）を返す。テストで差し替える（`Deps.fsDev`）。
 *
 * @param path 調べるパス
 * @returns dev。パスがなければ`null`
 */
export async function defaultFsDev(path: string): Promise<number | null> {
  try {
    return (await stat(path)).dev;
  } catch {
    return null;
  }
}

/**
 * コンテナから見えるシステム側のパスを返す。保存先がこれらと同じdevなら、別のディスクではない。
 *
 * @param deps mirakcの状態ディレクトリ
 * @returns システム側のパス
 */
function systemPaths(deps: Pick<Deps, 'mirakcStateDir'>): string[] {
  return [...(deps.mirakcStateDir === undefined ? [] : [deps.mirakcStateDir]), '/etc/hosts'];
}

/**
 * システム側のパスのdevを集める。取れないパスは除く。
 *
 * @param deps mirakcの状態ディレクトリと、devを調べる関数
 * @returns システム側のdev
 */
async function systemDevs(deps: Pick<Deps, 'mirakcStateDir' | 'fsDev'>): Promise<number[]> {
  const fsDev = deps.fsDev ?? defaultFsDev;
  const devs: number[] = [];
  for (const path of systemPaths(deps)) {
    const dev = await fsDev(path);
    if (dev !== null) devs.push(dev);
  }
  return devs;
}

/**
 * 保存先のdevから、つながりの状態を決める。
 *
 * @param dev 保存先のdev。存在しなければ`null`
 * @param system システム側のdev
 * @returns `absent`は存在しない、`shared`はシステムと同じ、`separate`はシステムと別のファイルシステム
 */
export function classifyMount(dev: number | null, system: number[]): MountState {
  if (dev === null) return 'absent';
  return system.includes(dev) ? 'shared' : 'separate';
}

/**
 * 見張る保存先を集める：全録の録画先と変換済みの保存先のルート、登録されている（有効な）保存先。パスで重複を除く。
 *
 * @param deps DBと、2つのルート
 * @returns 見張る保存先
 */
export async function mountTargets(
  deps: Pick<Deps, 'db' | 'ringRoot' | 'archiveRoot'>,
): Promise<MountTarget[]> {
  const targets = new Map<string, MountTarget>();
  const add = (path: string, label: string) => {
    if (!targets.has(path)) targets.set(path, { path, label });
  };
  add(deps.ringRoot, LABEL_RING);
  add(deps.archiveRoot, LABEL_ARCHIVE);
  const rows = await deps.db
    .select({ path: storages.path, kind: storages.kind })
    .from(storages)
    .where(eq(storages.enabled, true));
  for (const row of rows) add(row.path, row.kind === 'ring' ? LABEL_RING : LABEL_ARCHIVE);
  return [...targets.values()];
}

/**
 * 「つながっていたことがある」記録のRedisのフィールド名を返す。
 *
 * @param path 保存先のパス
 * @returns フィールド名
 */
const mountedField = (path: string) => `mounted:${path}`;
/**
 * 「つながっていない」状態を最初に見た時刻（UNIXミリ秒。戻れば消す）のRedisのフィールド名を返す。
 *
 * @param path 保存先のパス
 * @returns フィールド名
 */
const missingField = (path: string) => `missing:${path}`;
/**
 * マーカーが見つからない状態を最初に見た時刻（UNIXミリ秒。戻れば消す）のRedisのフィールド名を返す。
 *
 * @param kind 保存先の種類
 * @returns フィールド名
 */
const markerField = (kind: StorageMarkerKind) => `marker:${kind}`;

/** マーカーの状態をwebに伝えるRedisの値の期限（秒）。coordinatorが止まったら、バナーを出し続けない */
const MARKER_STATE_TTL_SECONDS = 5 * 60;

/**
 * 初期設定の保存先の確認（probe-storage）のあとに、基準を付け直す。別のファイルシステムなら「つながっていたことがある」記録を付け、
 * システムと同じならその記録と「つながっていない」の記録を消す（マウントを使わない構成に変えたときに、誤報を残さない）。
 * 保存先が属するルート（root）も、同じ基準で付け直す。失敗しても初期設定は止めない。
 *
 * @param deps Redis、状態ディレクトリ、devを調べる関数、ログ
 * @param paths 基準を付け直す保存先のパス
 */
export async function recordStorageBaseline(
  deps: Pick<Deps, 'redis' | 'mirakcStateDir' | 'fsDev' | 'log'>,
  paths: string[],
): Promise<void> {
  try {
    const fsDev = deps.fsDev ?? defaultFsDev;
    const system = await systemDevs(deps);
    if (system.length === 0) return;
    for (const path of new Set(paths)) {
      const state = classifyMount(await fsDev(path), system);
      if (state === 'separate') {
        await deps.redis.hset(redisKeys.healthStorages, mountedField(path), '1');
      } else if (state === 'shared') {
        await deps.redis.hdel(redisKeys.healthStorages, mountedField(path), missingField(path));
      }
    }
  } catch (error) {
    deps.log.warn({ err: error }, '置き場のつながりの基準を記録できなかった');
  }
}

/** healthの1回分の、保存先のつながりの結果 */
export interface StorageMountSummary {
  /** つながりを見張っている保存先の数（「つながっていたことがある」記録のあるものと、マーカーの見張り） */
  watched: number;
  /** つながっていない保存先の数（しきい値に届く前も含む） */
  missing: number;
  /** つながっていない通知を積んだか */
  missingNotified: boolean;
  /** 戻った通知を積んだか */
  recoveredNotified: boolean;
}

/** 見つからない保存先の1つ。dev比較（path）か、マーカー（marker）のどちらで見つけたか */
interface MissingStorage {
  kind: StorageMarkerKind;
  label: string;
  path: string | null;
  since: number;
  marker: boolean;
}

/**
 * 呼び名から保存先の種類を決める。
 *
 * @param label {@link LABEL_RING}か{@link LABEL_ARCHIVE}
 * @returns 全録の録画先なら`ring`、それ以外は`archive`
 */
const kindOfLabel = (label: string): StorageMarkerKind =>
  label === LABEL_RING ? 'ring' : 'archive';

/**
 * healthの1回分の確認。通知を積めなかったときは状態を進めず、次の確認でやり直す。
 *
 * @param deps coordinatorの依存
 * @param summary healthの結果。`storageMounts`に数と通知の有無を書く
 */
export async function checkStorageMounts(
  deps: Deps,
  summary: { storageMounts: StorageMountSummary },
): Promise<void> {
  const { redis, now, log, db } = deps;
  const result = summary.storageMounts;
  const fsDev = deps.fsDev ?? defaultFsDev;
  const system = await systemDevs(deps);

  const key = redisKeys.healthStorages;
  const state = await redis.hgetall(key);
  const nowMs = now().getTime();

  const missing: MissingStorage[] = [];

  // システム側のdevが取れないときは、dev比較では判定できない（誤報を出さない）。マーカーの見張りは別に行う
  if (system.length > 0) {
    const targets = await mountTargets(deps);
    for (const target of targets) {
      const mounted = classifyMount(await fsDev(target.path), system) === 'separate';
      if (mounted) {
        // 別のファイルシステムとしてつながっている：記録を付け、「つながっていない」の記録を消す
        if (state[mountedField(target.path)] !== '1')
          await redis.hset(key, mountedField(target.path), '1');
        if (state[missingField(target.path)] !== undefined)
          await redis.hdel(key, missingField(target.path));
        result.watched += 1;
        continue;
      }
      // つながっていない（または、もともと別ではない）。記録がなければ見張らない
      if (state[mountedField(target.path)] !== '1') continue;
      result.watched += 1;
      let since = Number(state[missingField(target.path)]);
      if (!Number.isFinite(since) || state[missingField(target.path)] === undefined) {
        since = nowMs;
        await redis.hset(key, missingField(target.path), String(since));
      }
      missing.push({
        kind: kindOfLabel(target.label),
        label: target.label,
        path: target.path,
        since,
        marker: false,
      });
    }
  }

  // マーカーのファイルの見張り（MIRUNE_STORAGE_MARKERSの保存先）
  const markerMissing: { kind: StorageMarkerKind; since: number }[] = [];
  const guard = deps.storageGuard;
  for (const kind of guard?.kinds ?? []) {
    result.watched += 1;
    if (await guard?.check(kind)) {
      if (state[markerField(kind)] !== undefined) await redis.hdel(key, markerField(kind));
      continue;
    }
    let since = Number(state[markerField(kind)]);
    if (!Number.isFinite(since) || state[markerField(kind)] === undefined) {
      since = nowMs;
      await redis.hset(key, markerField(kind), String(since));
    }
    markerMissing.push({ kind, since });
    missing.push({ kind, label: STORAGE_MARKER_LABELS[kind], path: null, since, marker: true });
  }
  await publishMarkerState(deps, markerMissing);
  await syncSubStorageMarkers(deps);
  result.missing = missing.length;

  const thresholdMs = (await readSetting(db, 'health.recording_down_minutes')) * MINUTE_MS;
  const overdue = missing.filter(({ since }) => nowMs - since >= thresholdMs);

  if (overdue.length > 0) {
    // 同じ種類の保存先は、dev比較とマーカーのどちらで見つけても1つにまとめる
    const kinds = storageMarkerKinds.filter((kind) => overdue.some((item) => item.kind === kind));
    const labels = kinds.map((kind) => STORAGE_MARKER_LABELS[kind]);
    const earliest = Math.min(...overdue.map(({ since }) => since));
    // マーカーの見張りが対象にしている保存先のときは、マーカーの文（止めているものと、確かめてほしいことを添える）にする
    const markerStyle = overdue.some(
      (item) => item.marker || (guard?.isEnabled(item.kind) ?? false),
    );
    const raised = await raiseNotification(deps, {
      kind: 'storage_missing',
      severity: 'error',
      message: markerStyle ? storageMarkerMissingMessage(kinds) : storageMissingMessage(labels),
      payload: {
        labels,
        paths: overdue.flatMap(({ path }) => (path === null ? [] : [path])),
        kinds,
        since: earliest,
      },
      // つながらない状態の1回ごとにキーを変える。続く間は同じキーで、30分に1回だけ出る
      dedupeKey: `storage_missing:${earliest}`,
    });
    if (raised === 'queued') {
      result.missingNotified = true;
      await redis.hset(
        key,
        'notified',
        JSON.stringify({ labels, kinds, since: earliest, marker: markerStyle }),
      );
      log.error(
        { labels, since: earliest, marker: markerStyle },
        '録画先・保存先がつながっていない',
      );
    }
    return;
  }

  // すべてつながっている（または、しきい値に届く前に戻った）。通知していたなら、戻ったことを1回だけ通知する
  const notified = state.notified;
  if (missing.length === 0 && notified !== undefined) {
    let labels: string[] = [];
    let kinds: StorageMarkerKind[] = [];
    let since = nowMs;
    let markerStyle = false;
    try {
      const parsed = JSON.parse(notified) as {
        labels?: unknown;
        kinds?: unknown;
        since?: unknown;
        marker?: unknown;
      };
      if (Array.isArray(parsed.labels)) labels = parsed.labels.map(String);
      if (Array.isArray(parsed.kinds)) {
        kinds = storageMarkerKinds.filter((kind) => (parsed.kinds as unknown[]).includes(kind));
      }
      if (typeof parsed.since === 'number') since = parsed.since;
      markerStyle = parsed.marker === true;
    } catch {
      // 形が違えば、呼び名なしで通知する
    }
    const raised = await raiseNotification(deps, {
      kind: 'storage_recovered',
      severity: 'info',
      message: markerStyle
        ? storageMarkerRecoveredMessage(kinds.length > 0 ? kinds : ['ring'])
        : storageRecoveredMessage(labels.length > 0 ? labels : [LABEL_RING]),
      payload: { labels, since },
      dedupeKey: `storage_recovered:${since}`,
    });
    if (raised === 'failed') return;
    result.recoveredNotified = raised === 'queued';
    await redis.hdel(key, 'notified');
    log.info({ labels }, '録画先・保存先がつながるようになった');
  }
}

/**
 * マーカーが見つからない保存先を、画面（web）のためにRedisへ書く。ないときは消す。
 * 期限つき：coordinatorが止まったとき、古い異常を出し続けない（健康な間も1分ごとに書き直す）。
 *
 * @param deps Redisとログ
 * @param missing マーカーが見つからない保存先の種類と、見つからなくなった最初の時刻（UNIXミリ秒）
 */
async function publishMarkerState(
  deps: Pick<Deps, 'redis' | 'log'>,
  missing: { kind: StorageMarkerKind; since: number }[],
): Promise<void> {
  const key = redisKeys.storageMarkerMissing;
  try {
    if (missing.length === 0) {
      await deps.redis.del(key);
      return;
    }
    const pipeline = deps.redis.multi().del(key);
    for (const { kind, since } of missing) pipeline.hset(key, kind, String(since));
    await pipeline.expire(key, MARKER_STATE_TTL_SECONDS).exec();
  } catch (error) {
    deps.log.warn({ err: error }, '目印が見つからない状態を画面用に書けなかった');
  }
}
