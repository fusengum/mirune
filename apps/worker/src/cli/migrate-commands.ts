/**
 * 管理コマンド`mirakc migrate`。全録をチューナー別のmirakcの形に移す。
 * 更新のコマンド（deploy/update/update.sh --migrate-timeshift）が、mirakc-aの作り直しの前後に呼ぶ。
 * - status：全録の形の設定（mirakc.timeshift_layout）と、動いている形（状態ディレクトリ）を出す
 * - prepare：チューナー別のmirakcの形の設定をnext/に置き、移行のマーカー（migrate-to-shards）を置く。反映のシグナルは置かない
 *   （動いている古いentrypointは使わない。作り直した新しいentrypointが、起動のときにマーカーを見て移る）
 * - commit：作り直したあと、チューナー別のmirakcの形で動いていれば設定をshardsにし、反映済みの版を残す
 *
 * 作り直しで全局が1回途切れる。その1回で移すので、チューナー別のmirakcの形への入れ替えでもう1回途切れることはない。
 *
 * @example
 * ```sh
 * mirune admin mirakc migrate --step status
 * ```
 * @see docs/design/timeshift-hot-change.md §4.10
 * @module
 */
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type Database,
  configHash,
  configRevisions,
  loadMirakcSnapshot,
  readSetting,
  writeSetting,
} from '@mirune/shared/db';
import {
  MirakcConfigError,
  type TimeshiftLayout,
  buildMirakcConfig,
  buildRingPlan,
  buildTimeshiftLayout,
  parseTimeshiftLayout,
} from '@mirune/shared/mirakc';
import { placeNextLayout } from '../roles/coordinator/mirakc-config';

/** entrypoint（deploy/mirakc/entrypoint.sh）が、起動のときに見る移行のマーカー */
export const MIGRATE_MARK = 'migrate-to-shards';
/** prepareで置いた設定（commitで反映済みの版として残す） */
const PREPARED = 'migrate-prepared.json';

/** `mirakc migrate`の実行に使うもの */
export interface MigrateContext {
  /** DB接続 */
  db: Database;
  /** mirakc Aの状態ディレクトリ */
  mirakcADir: string;
  /** 1行を標準出力へ出す関数 */
  print: (line: string) => void;
  /** 現在時刻を返す関数。テストで差し替える。既定は現在時刻 */
  now?: () => Date;
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/**
 * 状態ディレクトリから、動いている形を読む。
 *
 * @param stateDir - mirakc Aの状態ディレクトリ
 * @returns チューナー別のmirakcの形は`shards`、1プロセスの形は`single`、どちらでもなければ`none`
 */
export async function runningForm(stateDir: string): Promise<'shards' | 'single' | 'none'> {
  if (await exists(join(stateDir, 'layout.tsv'))) return 'shards';
  if (await exists(join(stateDir, 'current', 'config.yml'))) return 'single';
  return 'none';
}

/**
 * 全録の形の設定と、動いている形を出力する（`key=value`の2行。更新のコマンドが読む）。
 *
 * @param context - 実行に使うもの
 */
export async function migrateStatus({ db, mirakcADir, print }: MigrateContext): Promise<void> {
  // 1行目と2行目は更新のコマンドが読む（key=value）
  print(`setting=${await readSetting(db, 'mirakc.timeshift_layout')}`);
  print(`running=${await runningForm(mirakcADir)}`);
}

/**
 * チューナー別のmirakcの形の設定をnext/に置き、移行のマーカーを置く。反映のシグナルは置かない。
 *
 * @param context - 実行に使うもの
 * @throws 設定を作れないとき
 */
export async function migratePrepare({ db, mirakcADir, print }: MigrateContext): Promise<void> {
  if ((await readSetting(db, 'mirakc.timeshift_layout')) === 'shards') {
    throw new Error(
      '全録はすでにチューナー別のmirakcの形になっている（mirakc.timeshift_layout = shards）',
    );
  }
  const pattern = await readSetting(db, 'deployment.pattern');
  const snapshot = await loadMirakcSnapshot(db, {
    remoteTunerPriority: 0,
    // 配置パターン4は上流（Mirakurun）が復号する
    upstreamDecoded: pattern === 4,
  });
  let layout: TimeshiftLayout;
  let yaml: string;
  try {
    layout = buildTimeshiftLayout(snapshot);
    yaml = buildMirakcConfig('mirakc_a', snapshot);
  } catch (error) {
    if (error instanceof MirakcConfigError) {
      error.issues.forEach((issue) => {
        print(`  - ${issue}`);
      });
      throw new Error('チューナー別のmirakcの形の設定を作れない（上の項目を直す）');
    }
    throw error;
  }
  await placeNextLayout(mirakcADir, layout, { reload: false });
  await writeFile(
    join(mirakcADir, PREPARED),
    `${JSON.stringify({ yaml, ringPlan: buildRingPlan(snapshot), shards: layout }, null, 2)}\n`,
  );
  await writeFile(join(mirakcADir, MIGRATE_MARK), '');
  print(`チューナー別のmirakcの形の設定を置いた：${layout.shards.length}チューナー別のmirakc`);
  for (const shard of layout.shards) {
    print(
      `  ${shard.name}：ポート${shard.port}（${shard.transportGroup}、${shard.recorders.length}局）`,
    );
  }
  print(
    'mirakc-aを作り直すと、起動のときにチューナー別のmirakcの形に移る（反映の合図は置いていない）',
  );
}

/**
 * 作り直したあと、チューナー別のmirakcの形で動いていれば、設定をshardsにして反映済みの版を残す。
 *
 * @param context - 実行に使うもの
 * @throws チューナー別のmirakcの形に移っていないとき
 */
export async function migrateCommit({ db, mirakcADir, print, now }: MigrateContext): Promise<void> {
  const form = await runningForm(mirakcADir);
  // マーカーは新しいentrypointが起動のときに消す。残っていれば、作り直していないか、古いentrypointのまま
  const markLeft = await exists(join(mirakcADir, MIGRATE_MARK));
  if (form !== 'shards') {
    await rm(join(mirakcADir, MIGRATE_MARK), { force: true });
    throw new Error(
      markLeft
        ? 'チューナー別のmirakcの形に移っていない（移行の印が残っている。mirakc-aを新しいイメージで作り直したか確かめる）'
        : 'チューナー別のmirakcの形に移っていない（チューナー別のmirakcがすぐ落ちたので、1プロセスの形に戻った可能性がある。docker compose logs mirakc-aで確かめる）',
    );
  }
  const prepared = await readFile(join(mirakcADir, PREPARED), 'utf8')
    .then((text) => JSON.parse(text) as { yaml?: unknown; ringPlan?: unknown; shards?: unknown })
    .catch(() => null);
  await writeSetting(db, 'mirakc.timeshift_layout', 'shards');
  const layout = parseTimeshiftLayout(prepared?.shards);
  if (prepared !== null && layout !== null && typeof prepared.yaml === 'string') {
    // 移したチューナー別のmirakcの一覧を、反映済みの版として残す（次の保存の、今の割り当てとポートの基準になる）
    const at = (now ?? (() => new Date()))();
    await db.insert(configRevisions).values({
      target: 'mirakc_a',
      yaml: prepared.yaml,
      ringPlan: prepared.ringPlan ?? null,
      shards: layout,
      hash: configHash(prepared.yaml),
      createdBy: null,
      applyMode: 'now',
      scheduledAt: at,
      appliedAt: at,
      status: 'applied',
      warnings: [],
    });
  }
  await rm(join(mirakcADir, PREPARED), { force: true });
  print('全録をチューナー別のmirakcの形に移した（mirakc.timeshift_layout = shards）');
}
