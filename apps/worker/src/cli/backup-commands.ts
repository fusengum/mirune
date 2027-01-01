/**
 * 管理コマンド`backup now`・`backup list`・`backup restore`。DBのバックアップを取る・一覧する・戻す。
 * `pg_dump`・`pg_restore`を呼び、バックアップのディレクトリに書く。画面の言葉の対象外なので、である調。
 *
 * @example
 * ```sh
 * mirune admin backup now
 * mirune admin backup list
 * mirune admin backup restore mirune-20261224-0300 --yes
 * ```
 * @see docs/design/download-backup.md §2.5
 * @module
 */
import { sql } from 'drizzle-orm';
import { type Database, readSetting } from '@mirune/shared/db';
import {
  BackupError,
  type BackupEntry,
  type PgTools,
  createBackup,
  listBackups,
  restoreBackup,
  rotateBackups,
} from '../adapters/pg-backup';

/** バックアップのコマンドの実行に使うもの */
export interface BackupContext {
  /** DB接続 */
  db: Database;
  /** バックアップの保存先（MIRUNE_BACKUP_DIR） */
  dir: string;
  /** `pg_dump`・`pg_restore`に渡すDBの接続URL */
  databaseUrl: string;
  /** `pg_dump`・`pg_restore`の実行ファイル */
  tools: PgTools;
  /** 1行を標準出力へ出す関数 */
  print: (line: string) => void;
  /** yesの確認を取る。--yesのときは呼ばない。端末がなければfalseを返す */
  confirm: (question: string) => Promise<boolean>;
  /** 現在時刻を返す関数。テストで差し替える。既定は現在時刻 */
  now?: () => Date;
  /** 保存先のマーカーの確かめ。バックアップの保存先のマーカーがなければ、書き込み（now）と戻す（restore）を断る */
  storageGuard?: { check: (kind: 'backup') => Promise<boolean> };
}

/**
 * バックアップの保存先のディスクが外れているとき、ルートのディスクへ取ったり、空のディレクトリから戻したりしない。
 * 定期のバックアップ（coordinator）と同じ守り。
 *
 * @param ctx - 実行に使うもの
 * @throws バックアップの保存先のマーカーがないとき
 */
async function requireBackupStorage(ctx: BackupContext): Promise<void> {
  if (ctx.storageGuard === undefined || (await ctx.storageGuard.check('backup'))) return;
  throw new Error(
    `バックアップの置き場（${ctx.dir}）の目印がない。ディスクが外れているおそれがある。ディスクの接続とマウントを確かめて、もう一度実行する`,
  );
}

const JST = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});
const jst = (date: Date): string => JST.format(date).replaceAll('/', '-');

/**
 * 表示の幅を数える。全角の文字は2桁として数える。
 *
 * @param text - 表示する文字列
 * @returns 表示の幅（桁数）
 */
function width(text: string): number {
  let w = 0;
  for (const ch of text) w += (ch.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1;
  return w;
}

const megabytes = (bytes: number): string => `${(bytes / 1e6).toFixed(1)} MB`;

const kindLabel = (entry: BackupEntry): string =>
  entry.kind === 'regular' ? '通常' : entry.kind === 'before_restore' ? '戻す直前' : '初期化の直前';

/**
 * 失敗は、利用者にそのまま読ませる文にして投げる。
 *
 * @param error - 失敗の原因
 * @throws `BackupError`はメッセージだけの`Error`にして、それ以外はそのまま
 */
function fail(error: unknown): never {
  if (error instanceof BackupError) throw new Error(error.message);
  throw error;
}

/**
 * backup now：いま1本取り、世代を整理する。labelがbefore-resetなら、初期化の直前の控え
 * （mirune-before-reset-…。世代は戻す直前と同じく別枠）。
 *
 * @param ctx - 実行に使うもの
 * @param options - `label`が`before-reset`なら、初期化の直前の控えとして取る
 * @throws バックアップを取れないとき
 */
export async function backupNow(
  ctx: BackupContext,
  options: { label?: 'before-reset' | null } = {},
): Promise<void> {
  await requireBackupStorage(ctx);
  const now = (ctx.now ?? (() => new Date()))();
  let created: BackupEntry;
  try {
    created = await createBackup({
      dir: ctx.dir,
      databaseUrl: ctx.databaseUrl,
      tools: ctx.tools,
      now,
      ...(options.label === 'before-reset' ? { kind: 'before_reset' as const } : {}),
    });
  } catch (error) {
    fail(error);
  }
  ctx.print(`バックアップを取った：${created.name}（${megabytes(created.sizeBytes)}）`);
  const [daily, weekly] = await Promise.all([
    readSetting(ctx.db, 'backup.keep_daily'),
    readSetting(ctx.db, 'backup.keep_weekly'),
  ]);
  const rotation = await rotateBackups(ctx.dir, now, { daily, weekly });
  ctx.print(
    `世代の整理：${rotation.kept.length}本を残し、${rotation.removed.length}本を削除した（日ごと${daily}、週ごと${weekly}）`,
  );
}

/**
 * backup list：保存先のバックアップを新しい順に出力する。
 *
 * @param ctx - 実行に使うもの
 */
export async function backupList(ctx: BackupContext): Promise<void> {
  const { entries, partials } = await listBackups(ctx.dir);
  ctx.print(`置き場：${ctx.dir}`);
  if (entries.length === 0) {
    ctx.print('バックアップはまだない（backup nowで取れる）');
  } else {
    const rows = [
      ['名前', '種類', '取った日時（日本時間）', '大きさ'],
      ...entries.map((e) => [e.name, kindLabel(e), jst(e.at), megabytes(e.sizeBytes)]),
    ];
    const widths = rows.reduce<number[]>(
      (acc, row) => row.map((cell, i) => Math.max(acc[i] ?? 0, width(cell))),
      [],
    );
    for (const row of rows) {
      ctx.print(
        row
          .map((cell, i) => cell + ' '.repeat((widths[i] ?? 0) - width(cell)))
          .join('  ')
          .trimEnd(),
      );
    }
  }
  if (partials.length > 0) {
    ctx.print(`書きかけのファイルが${partials.length}本ある（古いものは次のバックアップで片づく）`);
  }
}

/**
 * 他の接続（web・workerなど）がDBを使っているかを調べる。自分の接続は数えない。
 *
 * @param db - DB接続
 * @returns アプリケーション名ごとの接続の数
 */
async function otherConnections(db: Database): Promise<{ application: string; count: number }[]> {
  const rows = await db.execute<{ application: string; count: string }>(sql`
    select coalesce(nullif(application_name, ''), '(名前なし)') as application, count(*)::text as count
    from pg_stat_activity
    where datname = current_database()
      and pid <> pg_backend_pid()
      and backend_type = 'client backend'
    group by 1
    order by 1`);
  return rows.map((r) => ({ application: r.application, count: Number(r.count) }));
}

/**
 * backup restore <名前>：バックアップから戻す。
 * 先に、DBを使っているほかの接続（web・worker）がないことを確かめる（--forceで飛ばせる）。確認（--yesで飛ばせる）のあと、
 * 戻す直前の状態を`mirune-before-restore-…`として控え、1つのトランザクションで戻す。
 *
 * @param ctx - 実行に使うもの
 * @param command - 戻すバックアップの名前と、確認・接続の確かめを飛ばすか
 * @throws バックアップがない、ほかの接続がある、または戻せないとき
 */
export async function backupRestore(
  ctx: BackupContext,
  command: { name: string; yes: boolean; force: boolean },
): Promise<void> {
  await requireBackupStorage(ctx);
  const { entries } = await listBackups(ctx.dir);
  const target = entries.find((e) => e.name === command.name);
  if (target === undefined) {
    throw new Error(
      `バックアップ${command.name}が置き場（${ctx.dir}）にない。backup listで名前を確かめる`,
    );
  }

  const others = await otherConnections(ctx.db);
  if (others.length > 0 && !command.force) {
    const total = others.reduce((sum, o) => sum + o.count, 0);
    throw new Error(
      [
        `DBを使っているほかの接続が${total}本ある（${others.map((o) => `${o.application}：${o.count}`).join('、')}）。`,
        '戻す前にwebとworkerを止める（docker compose stop web worker）。全録のmirakc-aは止めなくてよい。',
        '止めずに戻す場合は --forceを付ける（実行中の処理が壊れることがある）。',
      ].join('\n'),
    );
  }

  ctx.print(
    `戻すバックアップ：${target.name}（${jst(target.at)}、${megabytes(target.sizeBytes)}）`,
  );
  ctx.print('現在の設定と番組情報は、このバックアップの時点の内容に置き換わる（取り消せない）。');
  ctx.print('置き換える前の状態は、戻す直前のバックアップとして控える。');
  if (!command.yes) {
    const ok = await ctx.confirm('戻しますか？ 続けるにはyesと入力する：');
    if (!ok) {
      ctx.print('中止した（何も変えていない）');
      return;
    }
  }

  const now = (ctx.now ?? (() => new Date()))();
  try {
    const safety = await createBackup({
      dir: ctx.dir,
      databaseUrl: ctx.databaseUrl,
      tools: ctx.tools,
      now,
      kind: 'before_restore',
    });
    ctx.print(`戻す直前の状態を控えた：${safety.name}`);
    await restoreBackup({
      dir: ctx.dir,
      name: target.name,
      databaseUrl: ctx.databaseUrl,
      tools: ctx.tools,
    });
  } catch (error) {
    fail(error);
  }
  ctx.print('戻した。次の手順：');
  ctx.print(
    '  1. マイグレーションを流す（docker compose run --rm db-migrate）。バックアップより新しいバージョンの表を揃える',
  );
  ctx.print(
    '  2. キューを空にする（docker compose exec redis redis-cli FLUSHALL）。戻す前のジョブが残らないように',
  );
  ctx.print(
    '  3. webとworkerを起こす（docker compose up -d）。起動後の突き合わせで、録画の状態に追いつく',
  );
}
