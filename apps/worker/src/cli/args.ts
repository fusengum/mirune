/**
 * 管理CLI（`mirune admin ...`）の引数の解析。コマンドの種類ごとの引数の表（`specs`）から、
 * 解析済みのコマンド（{@link AdminCommand}）を作る。使い方の文（{@link usage}）もここに置く。
 * 副作用はなく、間違いは{@link UsageError}で返す。実行は`commands.ts`が行う。
 *
 * @example
 * ```sh
 * mirune admin host add --name main --kind local
 * mirune admin backup now
 * mirune admin convert drain --wait --timeout 60
 * mirune admin reset plan --json
 * ```
 * @module
 */
import { parseArgs } from 'node:util';
import { z } from 'zod';
import {
  type TestableNotificationKind,
  isBackupName,
  testableNotificationKinds,
  type ExportContent,
  type ExportLayout,
  type ExportScope,
  exportContents,
  exportDirNameSchema,
  exportLayouts,
  exportScopes,
  exportTargetNameSchema,
} from '@mirune/shared/domain';
import { inJst, isDiscordWebhookUrl, jstAt } from '@mirune/shared/domain';

/** --helpの要求。使い方を標準出力に出して正常終了する */
export class HelpRequested extends Error {
  /** 使い方の文をメッセージにして作る */
  constructor() {
    super(usage);
    this.name = 'HelpRequested';
  }
}

/** 使い方の間違い。メッセージをそのまま利用者に見せる */
export class UsageError extends Error {
  /**
   * @param message - 利用者にそのまま見せるメッセージ
   */
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

/** 解析済みの管理コマンド。`kind`が`<対象>.<操作>`の形で、実行は`runCommand`が`kind`で振り分ける */
export type AdminCommand =
  | {
      kind: 'host.add';
      name: string;
      hostKind: 'local' | 'mirakc' | 'mirakurun';
      url: string | null;
    }
  | { kind: 'host.list' }
  | {
      kind: 'tuner.add';
      host: string;
      name: string;
      band: 'gr' | 'bs_cs' | 'any';
      role: 'timeshift' | 'reserve' | 'unused';
      command: string | null;
      preset: string | null;
      order: number;
    }
  | {
      kind: 'tuner.set';
      host: string;
      name: string;
      /** nullなら変えない */
      role: 'timeshift' | 'reserve' | 'unused' | null;
      band: 'gr' | 'bs_cs' | 'any' | null;
      order: number | null;
      /** BS・CSのアンテナへ給電するか。nullなら変えない */
      lnb: boolean | null;
    }
  | { kind: 'tuner.list' }
  | { kind: 'tuner.command-revert' }
  | {
      kind: 'storage.add';
      name: string;
      storageKind: 'ring' | 'archive';
      path: string;
      enabled: boolean;
    }
  | { kind: 'storage.list' }
  | {
      kind: 'channel.add';
      networkId: number;
      serviceId: number;
      name: string;
      type: 'GR' | 'BS' | 'CS';
      channel: string;
      timeshift: boolean;
      ringDays: number;
      storage: string | null;
      order: number;
      /** リモコンのキー（地デジの3桁の番号の元）。省くとnull */
      remoteKey: number | null;
    }
  | {
      kind: 'channel.set';
      /** mirakcのサービスID（network_id × 100000 + service_id） */
      mirakcServiceId: number;
      timeshift: boolean | null;
      ringDays: number | null;
      storage: string | null;
    }
  | {
      kind: 'channel.import';
      fromUrl: string | null;
      fromFile: string | null;
      storage: string | null;
    }
  | { kind: 'channel.list' }
  | {
      kind: 'mirakc.generate';
      /** allは、この構成でMiruneが作る対象のすべて（Aと、作る構成ならB） */
      target: 'a' | 'b' | 'all';
      out: string | null;
      /**
       * always：必ず反映のシグナルを置く。ifChanged：反映中の設定（current/）と違うときだけ置く（更新のコマンドが使う）。
       * atMaintenance：全録のみ。反映中の設定と違うときだけ、次のメンテナンス時刻に反映する版を作る（更新のコマンドが使う）
       */
      reload: 'never' | 'always' | 'ifChanged' | 'atMaintenance';
      remotePriority: number;
      /** 全録のチューナーの割り当てを、今の割り当てを使わずに順番どおりに決め直す */
      reassign: boolean;
    }
  | {
      /** 予約録画中か（更新のコマンドが、Bの入れ替えを延ばすかを決めるのに使う） */
      kind: 'mirakc.reserveBusy';
    }
  | {
      kind: 'mirakc.migrate';
      /** 全録をチューナー別のmirakcの形に移す段（docs/design/timeshift-hot-change.md §4.10。更新のコマンドが呼ぶ） */
      step: 'status' | 'prepare' | 'commit';
    }
  | {
      kind: 'retention.plan';
      /** 空きの割合（%）を仮定する。nullなら保存先の実際の空き */
      freePercent: number | null;
    }
  | { kind: 'programs.plan' }
  | {
      kind: 'store.mode';
      /** nullなら今の値を表示するだけ */
      set: 'convert' | 'dr' | null;
    }
  | {
      kind: 'retention.set';
      /** nullなら変えない */
      enabled: boolean | null;
      maxDeletes: number | null;
    }
  | {
      kind: 'logos.collect';
      /** 電波（transport_group。例GR25）。nullなら、足りない局ロゴのある電波すべて（--allなら見直しも含めすべて） */
      group: string | null;
      all: boolean;
    }
  | { kind: 'logos.list' }
  | {
      kind: 'access.check';
      /** 相手のマシンへ直接頼むときの優先度。nullなら全録と同じ */
      priority: number | null;
    }
  | { kind: 'access.list' }
  | {
      kind: 'export.targetAdd';
      name: string;
      /** 書き出し用の置き場所の直下のフォルダー名 */
      dir: string;
      scope: ExportScope;
      content: ExportContent;
      fallback: boolean;
      layout: ExportLayout;
      /** すでにある番組も対象にする */
      existing: boolean;
      yes: boolean;
    }
  | { kind: 'export.targetList' }
  | {
      kind: 'export.targetSet';
      id: number;
      /** 以下はnullなら変えない */
      name: string | null;
      scope: ExportScope | null;
      content: ExportContent | null;
      fallback: boolean | null;
      layout: ExportLayout | null;
      enabled: boolean | null;
    }
  | { kind: 'export.targetRemove'; id: number; yes: boolean }
  | { kind: 'export.status' }
  | {
      kind: 'export.redo';
      targetId: number;
      /** nullなら、書き出し先の番組すべて */
      programId: number | null;
    }
  | { kind: 'keep.usage' }
  | {
      kind: 'keep.delay';
      /** 「残す」を押してからDR（放送画質）を残し始めるまで待つ分数 */
      minutes: number;
    }
  | {
      kind: 'keep.retry';
      /** nullなら、コピーに失敗した番組すべて */
      programId: number | null;
    }
  | {
      kind: 'convert.drain';
      /** trueなら、変換中の番組がなくなるまで待つ */
      wait: boolean;
      /** 待つ上限、または待たないときのシグナルの期限（分） */
      timeoutMinutes: number;
    }
  | { kind: 'convert.resume' }
  | { kind: 'convert.status' }
  | { kind: 'cm.status' }
  | { kind: 'series.regroup'; dryRun: boolean }
  | {
      kind: 'captions.extract';
      /** 字幕を取り出すファイルを持つ実体（program_media.id） */
      mediaId: number;
    }
  | {
      kind: 'storyboards.build';
      /** 作る実体（program_media.id）。nullなら、まだない実体すべて（新しい順） */
      mediaId: number | null;
      /** 対象の実体の種類。nullなら変換済みと、ファイルで残る放送画質の両方 */
      mediaKind: 'converted' | 'broadcast' | null;
      /** 作る本数の上限。nullなら対象すべて */
      limit: number | null;
      /** 1本作るごとの待ち（秒）。作るのはいつも1本ずつ、低い優先度 */
      pauseSec: number;
      /** もうある実体も作り直す */
      force: boolean;
      /** 作らず、対象の数と大きさだけを出す */
      dryRun: boolean;
    }
  | { kind: 'telops.status' }
  | {
      kind: 'telops.set';
      /** nullなら変えない */
      enabled: boolean | null;
      /** ARIBの大分類の番号。nullなら変えない */
      genres: number[] | null;
    }
  | {
      kind: 'telops.requeue';
      /** nullなら、失敗した録画すべて */
      recordingId: number | null;
    }
  | { kind: 'transcripts.status' }
  | {
      kind: 'transcripts.set';
      /** nullなら変えない */
      enabled: boolean | null;
      /** ARIBの大分類の番号。nullなら変えない */
      genres: number[] | null;
    }
  | {
      kind: 'transcripts.requeue';
      /** nullなら、失敗した録画すべて */
      recordingId: number | null;
    }
  | {
      kind: 'transcripts.run';
      /** 起こすファイルを持つ実体（program_media.id） */
      mediaId: number;
      /** asrのURL。nullなら環境変数MIRUNE_ASR_URL */
      asrUrl: string | null;
      /** 字幕との重なりの決まりを当てない */
      noCaptions: boolean;
    }
  | {
      kind: 'telops.run';
      /** 読むファイルを持つ実体（program_media.id） */
      mediaId: number;
      /** asrのURL。nullなら環境変数MIRUNE_ASR_URL */
      asrUrl: string | null;
      /** 読んだ行と見分けの結果を書き出すファイル */
      dump: string | null;
    }
  | {
      kind: 'thumbnails.redo';
      /** 局（channels.id）。nullなら絞らない */
      channelId: number | null;
      /** 実体（program_media.id）。nullなら絞らない */
      mediaId: number | null;
    }
  | {
      kind: 'cm.redetect';
      /** 局（channels.id）。nullならロゴを使っているすべての局 */
      channelId: number | null;
    }
  | { kind: 'detached.list' }
  | {
      kind: 'detached.purge';
      /** mirakcのサービスID。nullなら外したすべての局 */
      serviceId: number | null;
    }
  | {
      kind: 'report.recording';
      /** 期間の始まり（含む）。nullなら終わりの7日前 */
      from: Date | null;
      /** 期間の終わり（含まない）。nullなら今 */
      to: Date | null;
      /** 切れ目として数える長さ（秒） */
      gapSeconds: number;
      json: boolean;
    }
  | {
      kind: 'recommend.show';
      limit: number;
      explain: boolean;
      /** ユーザー（viewer listの番号か名前）。nullならユーザーが1人のときのみその人 */
      viewer: string | null;
    }
  | {
      kind: 'recommend.eval';
      /** 評価する期間の始まり。日本時間 */
      at: Date;
      /** 期間の日数（この間の、初めて見た再生を1件ずつ評価する） */
      days: number;
      /** ユーザー（viewer listの番号か名前）。nullならユーザーが1人のときのみその人 */
      viewer: string | null;
    }
  | { kind: 'timeshift.check' }
  | {
      kind: 'notify.test';
      /** nullなら、通知の設定を確かめる基本のテスト通知 */
      notificationKind: TestableNotificationKind | null;
    }
  | {
      kind: 'notify.set-webhook';
      /** nullなら外す。`-`なら標準入力から読む */
      url: string | null;
    }
  | { kind: 'notify.show' }
  | { kind: 'viewer.list' }
  | { kind: 'viewer.pin-off'; viewer: string }
  | { kind: 'viewer.migrate-preview' }
  | { kind: 'access.status' }
  | { kind: 'access.custom-command'; allow: boolean }
  | {
      kind: 'backup.now';
      /** 名前のマーカー。before-resetは初期化の直前の控え（mirune-before-reset-…）。nullなら通常 */
      label: 'before-reset' | null;
    }
  | { kind: 'backup.list' }
  | {
      kind: 'backup.restore';
      /** バックアップの名前（backup listの「名前」。保存先の外を指せない形に限る） */
      name: string;
      /** 確認を飛ばす */
      yes: boolean;
      /** DBを使っているほかの接続（web・worker）があっても戻す */
      force: boolean;
    }
  | {
      /** 更新の見込みに使う状況（変換中、視聴中、予約録画中、マイグレーション、バックアップ）。docs/design/release-update.md §6.2 */
      kind: 'update.info';
      json: boolean;
    }
  | {
      /** 全録の環境の初期化：消すものの一覧（何も変えない）。docs/design/reset.md */
      kind: 'reset.plan';
      json: boolean;
      /** バックアップの保存先も削除する前提の一覧にする */
      purgeBackups: boolean;
    }
  | { kind: 'reset.files'; purgeBackups: boolean }
  | { kind: 'reset.db' }
  | { kind: 'reset.redis' }
  | {
      kind: 'reset.verify';
      json: boolean;
      /** 利用者の人数がこの値のままか確かめる（初期化の前の人数）。nullなら確かめない */
      expectUsers: number | null;
    };

type Options = NonNullable<Parameters<typeof parseArgs>[0]>['options'];

const int = z.coerce.number().int();
const name = z.string().min(1);

interface Spec {
  options: Options;
  /** trueなら、オプションでない引数（位置引数）を受け取る */
  positionals?: boolean;
  build: (values: Values, positionals: string[]) => AdminCommand;
}

type Values = Record<string, string | boolean | undefined>;

/**
 * 引数を検査して返す。間違いはどのオプションかを添えてUsageErrorにする。
 *
 * @param values - `parseArgs`が読んだオプションの値
 * @param key - オプションの名前（`--`なし）
 * @param schema - 値を検査するスキーマ
 * @param fallback - 指定がないときの値
 * @returns 検査した値
 * @throws {@link UsageError} 値がスキーマに合わないとき
 */
function get<S extends z.ZodType>(
  values: Values,
  key: string,
  schema: S,
  fallback?: string | number,
): z.infer<S> {
  const result = schema.safeParse(values[key] ?? fallback);
  if (!result.success) {
    throw new UsageError(`--${key}：${result.error.issues[0]?.message ?? '値が正しくない'}`);
  }
  return result.data;
}

const str = (v: Values, key: string) => get(v, key, z.string().optional());
const bool = (v: Values, key: string) => get(v, key, z.boolean().optional());

/**
 * 日本時間の日付（`2026-11-10`。その日の0時）か、日時（`2026-11-10T10:30`。`2026-11-10 10:30`も可）を読む。
 * 存在しない日付や時刻はnull。
 *
 * @param text - 日付または日時の文字列
 * @returns その時刻。読めないときはnull
 */
export function parseJstInstant(text: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/.exec(text.trim());
  if (match === null) return null;
  const [year, month, day, hour, minute] = [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4] ?? 0),
    Number(match[5] ?? 0),
  ];
  const at = jstAt(year, month, day, hour, minute);
  const back = inJst(at);
  const valid =
    back.getFullYear() === year &&
    back.getMonth() === month - 1 &&
    back.getDate() === day &&
    back.getHours() === hour &&
    back.getMinutes() === minute;
  return valid ? at : null;
}

function jstOption(v: Values, key: 'from' | 'to' | 'at'): Date | null {
  const raw = str(v, key);
  if (raw === undefined) return null;
  const parsed = parseJstInstant(raw);
  if (parsed === null) {
    throw new UsageError(`--${key}：日本時間の日付（2026-11-10）か日時（2026-11-10T10:30）で書く`);
  }
  return parsed;
}

/** 録画と記録を削除する段に必ず要る明示。付け忘れ・段だけの実行を防ぐ */
const DELETE_ALL_FLAG = 'yes-delete-all-recordings';

function requireDeleteAll(v: Values): void {
  if (bool(v, DELETE_ALL_FLAG) !== true) {
    throw new UsageError(
      `--${DELETE_ALL_FLAG}が必要（録画した番組と番組の記録をすべて削除する。取り消せない。通常は deploy/reset/reset.sh が確認のうえで付けて呼ぶ）`,
    );
  }
}

const specs: Record<string, Spec> = {
  'host add': {
    options: { name: { type: 'string' }, kind: { type: 'string' }, url: { type: 'string' } },
    build: (v) => {
      const hostKind = get(v, 'kind', z.enum(['local', 'mirakc', 'mirakurun']));
      const url = str(v, 'url') ?? null;
      if (hostKind === 'local' && url !== null) throw new UsageError('localには --urlを付けない');
      if (hostKind !== 'local' && url === null) throw new UsageError(`${hostKind}には --urlが必要`);
      return { kind: 'host.add', name: get(v, 'name', name), hostKind, url };
    },
  },
  'host list': { options: {}, build: () => ({ kind: 'host.list' }) },
  'tuner add': {
    options: {
      host: { type: 'string' },
      name: { type: 'string' },
      band: { type: 'string' },
      role: { type: 'string' },
      command: { type: 'string' },
      preset: { type: 'string' },
      order: { type: 'string' },
    },
    build: (v) => ({
      kind: 'tuner.add',
      host: get(v, 'host', name),
      name: get(v, 'name', name),
      band: get(v, 'band', z.enum(['gr', 'bs_cs', 'any'])),
      role: get(v, 'role', z.enum(['timeshift', 'reserve', 'unused'])),
      command: str(v, 'command') ?? null,
      preset: str(v, 'preset') ?? null,
      order: get(v, 'order', int, 0),
    }),
  },
  'tuner set': {
    options: {
      host: { type: 'string' },
      name: { type: 'string' },
      role: { type: 'string' },
      band: { type: 'string' },
      order: { type: 'string' },
      lnb: { type: 'string' },
    },
    build: (v) => {
      const role =
        v.role === undefined ? null : get(v, 'role', z.enum(['timeshift', 'reserve', 'unused']));
      const band = v.band === undefined ? null : get(v, 'band', z.enum(['gr', 'bs_cs', 'any']));
      const order = v.order === undefined ? null : get(v, 'order', int);
      const lnb = v.lnb === undefined ? null : get(v, 'lnb', z.enum(['on', 'off'])) === 'on';
      if (role === null && band === null && order === null && lnb === null) {
        throw new UsageError('変更する項目がない（--role、--band、--order、--lnbのどれか）');
      }
      return {
        kind: 'tuner.set',
        host: get(v, 'host', name),
        name: get(v, 'name', name),
        role,
        band,
        order,
        lnb,
      };
    },
  },
  'tuner list': { options: {}, build: () => ({ kind: 'tuner.list' }) },
  'tuner command-revert': { options: {}, build: () => ({ kind: 'tuner.command-revert' }) },
  'storage add': {
    options: {
      name: { type: 'string' },
      kind: { type: 'string' },
      path: { type: 'string' },
      disabled: { type: 'boolean' },
    },
    build: (v) => {
      const path = get(v, 'path', z.string().startsWith('/', '--pathは絶対パス'));
      return {
        kind: 'storage.add',
        name: get(v, 'name', name),
        storageKind: get(v, 'kind', z.enum(['ring', 'archive'])),
        path: path.replace(/(?<=.)\/+$/, ''),
        enabled: bool(v, 'disabled') !== true,
      };
    },
  },
  'storage list': { options: {}, build: () => ({ kind: 'storage.list' }) },
  'channel add': {
    options: {
      'network-id': { type: 'string' },
      'service-id': { type: 'string' },
      name: { type: 'string' },
      type: { type: 'string' },
      channel: { type: 'string' },
      timeshift: { type: 'boolean' },
      'ring-days': { type: 'string' },
      storage: { type: 'string' },
      order: { type: 'string' },
      'remote-key': { type: 'string' },
    },
    build: (v) => ({
      kind: 'channel.add',
      networkId: get(v, 'network-id', int.min(1).max(65535)),
      serviceId: get(v, 'service-id', int.min(1).max(65535)),
      name: get(v, 'name', name),
      type: get(v, 'type', z.enum(['GR', 'BS', 'CS'])),
      channel: get(v, 'channel', name),
      timeshift: bool(v, 'timeshift') === true,
      ringDays: get(v, 'ring-days', z.coerce.number().positive().max(999), 2),
      storage: str(v, 'storage') ?? null,
      order: get(v, 'order', int, 0),
      remoteKey: v['remote-key'] === undefined ? null : get(v, 'remote-key', int.min(1).max(255)),
    }),
  },
  'channel set': {
    options: {
      service: { type: 'string' },
      timeshift: { type: 'boolean' },
      'ring-days': { type: 'string' },
      storage: { type: 'string' },
    },
    build: (v) => ({
      kind: 'channel.set',
      mirakcServiceId: get(v, 'service', int.min(1)),
      timeshift: bool(v, 'timeshift') ?? null,
      ringDays:
        v['ring-days'] === undefined
          ? null
          : get(v, 'ring-days', z.coerce.number().positive().max(999)),
      storage: str(v, 'storage') ?? null,
    }),
  },
  'channel import': {
    options: {
      'from-url': { type: 'string' },
      'from-file': { type: 'string' },
      storage: { type: 'string' },
    },
    build: (v) => {
      const fromUrl = str(v, 'from-url') ?? null;
      const fromFile = str(v, 'from-file') ?? null;
      if ((fromUrl === null) === (fromFile === null)) {
        throw new UsageError('--from-urlか --from-fileのどちらか1つを付ける');
      }
      return {
        kind: 'channel.import',
        fromUrl: fromUrl === null ? null : get(v, 'from-url', z.url()),
        fromFile,
        storage: str(v, 'storage') ?? null,
      };
    },
  },
  'channel list': { options: {}, build: () => ({ kind: 'channel.list' }) },
  'mirakc generate': {
    options: {
      target: { type: 'string' },
      out: { type: 'string' },
      reload: { type: 'boolean' },
      'reload-if-changed': { type: 'boolean' },
      'at-maintenance': { type: 'boolean' },
      'remote-priority': { type: 'string' },
      reassign: { type: 'boolean' },
    },
    build: (v) => {
      const target = get(v, 'target', z.enum(['a', 'b', 'all']), 'all');
      const out = str(v, 'out') ?? null;
      if (target === 'all' && out !== null) {
        throw new UsageError('--outを付けるときは --target aかbを選ぶ');
      }
      const always = bool(v, 'reload') === true;
      const ifChanged = bool(v, 'reload-if-changed') === true;
      const atMaintenance = bool(v, 'at-maintenance') === true;
      if ([always, ifChanged, atMaintenance].filter(Boolean).length > 1) {
        throw new UsageError('--reload、--reload-if-changed、--at-maintenanceは、どれか1つにする');
      }
      if (atMaintenance && (target !== 'a' || out !== null)) {
        throw new UsageError('--at-maintenanceは --target aのみ（--outは付けない）');
      }
      return {
        kind: 'mirakc.generate',
        target,
        out,
        reload: always
          ? 'always'
          : ifChanged
            ? 'ifChanged'
            : atMaintenance
              ? 'atMaintenance'
              : 'never',
        remotePriority: get(v, 'remote-priority', int.min(-10).max(10), 0),
        reassign: bool(v, 'reassign') === true,
      };
    },
  },
  'mirakc reserve-busy': { options: {}, build: () => ({ kind: 'mirakc.reserveBusy' }) },
  'mirakc migrate': {
    options: { step: { type: 'string' } },
    build: (v) => ({
      kind: 'mirakc.migrate',
      step: get(v, 'step', z.enum(['status', 'prepare', 'commit']), 'status'),
    }),
  },
  'retention-plan': {
    options: { 'free-percent': { type: 'string' } },
    build: (v) => ({
      kind: 'retention.plan',
      freePercent:
        v['free-percent'] === undefined
          ? null
          : get(v, 'free-percent', z.coerce.number().min(0).max(100)),
    }),
  },
  'programs-plan': { options: {}, build: () => ({ kind: 'programs.plan' }) },
  'store-mode': {
    options: { set: { type: 'string' } },
    build: (v) => ({
      kind: 'store.mode',
      set: v.set === undefined ? null : get(v, 'set', z.enum(['convert', 'dr'])),
    }),
  },
  'retention-set': {
    options: {
      enable: { type: 'boolean' },
      disable: { type: 'boolean' },
      'max-deletes': { type: 'string' },
    },
    build: (v) => {
      const enable = bool(v, 'enable') === true;
      const disable = bool(v, 'disable') === true;
      if (enable && disable) throw new UsageError('--enableと --disableは同時に付けられない');
      const maxDeletes =
        v['max-deletes'] === undefined ? null : get(v, 'max-deletes', int.min(1).max(100000));
      if (!enable && !disable && maxDeletes === null) throw new UsageError('変更する項目がない');
      return {
        kind: 'retention.set',
        enabled: enable ? true : disable ? false : null,
        maxDeletes,
      };
    },
  },
  'logos collect': {
    options: { group: { type: 'string' }, all: { type: 'boolean' } },
    build: (v) => {
      const group = str(v, 'group') ?? null;
      const all = bool(v, 'all') === true;
      if (group !== null && all) throw new UsageError('--groupと --allは同時に付けられない');
      return { kind: 'logos.collect', group, all };
    },
  },
  'logos list': { options: {}, build: () => ({ kind: 'logos.list' }) },
  'access check': {
    options: { priority: { type: 'string' } },
    build: (v) => ({
      kind: 'access.check',
      priority: v.priority === undefined ? null : get(v, 'priority', int.min(-1).max(2)),
    }),
  },
  'access list': { options: {}, build: () => ({ kind: 'access.list' }) },
  'export target': {
    options: {
      name: { type: 'string' },
      dir: { type: 'string' },
      scope: { type: 'string' },
      content: { type: 'string' },
      layout: { type: 'string' },
      fallback: { type: 'boolean' },
      existing: { type: 'boolean' },
      enabled: { type: 'string' },
      yes: { type: 'boolean' },
    },
    positionals: true,
    build: (v, positionals) => {
      const [action, rawId, ...extra] = positionals;
      const optional = <S extends z.ZodType>(key: string, schema: S): z.infer<S> | null =>
        v[key] === undefined ? null : get(v, key, schema);
      const scope = optional('scope', z.enum(exportScopes));
      const content = optional('content', z.enum(exportContents));
      const layout = optional('layout', z.enum(exportLayouts));
      const fallback = bool(v, 'fallback') ?? null;
      const id = () => {
        const parsed = int.min(1).safeParse(rawId);
        if (!parsed.success || extra.length > 0) {
          throw new UsageError('バックアップ先の番号を指定してください（export target list）。');
        }
        return parsed.data;
      };
      if (action === 'add' && rawId === undefined) {
        return {
          kind: 'export.targetAdd',
          name: get(v, 'name', exportTargetNameSchema),
          dir: get(v, 'dir', exportDirNameSchema),
          scope: scope ?? 'kept',
          content: content ?? 'converted',
          fallback: fallback ?? true,
          layout: layout ?? 'series',
          existing: bool(v, 'existing') ?? true,
          yes: bool(v, 'yes') === true,
        };
      }
      if (action === 'list' && rawId === undefined) return { kind: 'export.targetList' };
      if (action === 'remove') {
        return { kind: 'export.targetRemove', id: id(), yes: bool(v, 'yes') === true };
      }
      if (action === 'set') {
        const enabled = optional('enabled', z.enum(['on', 'off']));
        const changes = {
          name: optional('name', exportTargetNameSchema),
          scope,
          content,
          fallback,
          layout,
          enabled: enabled === null ? null : enabled === 'on',
        };
        if (Object.values(changes).every((value) => value === null)) {
          throw new UsageError('変更する項目がありません。');
        }
        return { kind: 'export.targetSet', id: id(), ...changes };
      }
      throw new UsageError(
        'export targetのあとは、add、list、set、removeのどれかを指定してください。',
      );
    },
  },
  'export status': { options: {}, build: () => ({ kind: 'export.status' }) },
  'export redo': {
    options: { target: { type: 'string' }, program: { type: 'string' } },
    build: (v) => ({
      kind: 'export.redo',
      targetId: get(v, 'target', int.min(1)),
      programId: v.program === undefined ? null : get(v, 'program', int.min(1)),
    }),
  },
  'keep usage': { options: {}, build: () => ({ kind: 'keep.usage' }) },
  'keep delay': {
    options: { minutes: { type: 'string' } },
    build: (v) => ({ kind: 'keep.delay', minutes: get(v, 'minutes', int.min(0).max(1440)) }),
  },
  'keep retry': {
    options: { program: { type: 'string' } },
    build: (v) => ({
      kind: 'keep.retry',
      programId: v.program === undefined ? null : get(v, 'program', int.min(1)),
    }),
  },
  'convert drain': {
    options: { wait: { type: 'boolean' }, timeout: { type: 'string' } },
    build: (v) => ({
      kind: 'convert.drain',
      wait: bool(v, 'wait') === true,
      timeoutMinutes: get(v, 'timeout', int.min(1).max(1440), 60),
    }),
  },
  'convert resume': { options: {}, build: () => ({ kind: 'convert.resume' }) },
  'convert status': { options: {}, build: () => ({ kind: 'convert.status' }) },
  'cm status': { options: {}, build: () => ({ kind: 'cm.status' }) },
  'series regroup': {
    options: { 'dry-run': { type: 'boolean' } },
    build: (v) => ({ kind: 'series.regroup', dryRun: bool(v, 'dry-run') === true }),
  },
  'captions extract': {
    options: { 'dry-run': { type: 'boolean' } },
    positionals: true,
    build: (v, positionals) => {
      const [media, ...extra] = positionals;
      if (media === undefined || extra.length > 0) {
        throw new UsageError('字幕を取り出す実体のIDを1つ指定する');
      }
      // DBに書かない確かめだけ（docs/design/caption-search.md §10）
      if (bool(v, 'dry-run') !== true)
        throw new UsageError('--dry-runを付ける（今はDBに書かない確かめのみ）');
      return { kind: 'captions.extract', mediaId: get({ media }, 'media', int.min(1)) };
    },
  },
  'storyboards build': {
    options: {
      media: { type: 'string' },
      kind: { type: 'string' },
      limit: { type: 'string' },
      pause: { type: 'string' },
      force: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
    },
    build: (v) => {
      const kind = v.kind === undefined ? null : get(v, 'kind', z.enum(['converted', 'broadcast']));
      return {
        kind: 'storyboards.build',
        mediaId: v.media === undefined ? null : get(v, 'media', int.min(1)),
        mediaKind: kind,
        limit: v.limit === undefined ? null : get(v, 'limit', int.min(1)),
        pauseSec: get(v, 'pause', z.coerce.number().min(0).max(3600), 0),
        force: bool(v, 'force') === true,
        dryRun: bool(v, 'dry-run') === true,
      };
    },
  },
  'telops status': { options: {}, build: () => ({ kind: 'telops.status' }) },
  'telops set': {
    options: { enabled: { type: 'string' }, genres: { type: 'string' } },
    build: (v) => {
      const enabled =
        v.enabled === undefined ? null : get(v, 'enabled', z.enum(['on', 'off'])) === 'on';
      const genres =
        v.genres === undefined
          ? null
          : get(v, 'genres', z.string())
              .split(',')
              .map((part) => Number(part.trim()));
      if (genres?.some((n) => !Number.isInteger(n) || n < 0 || n > 15) === true) {
        throw new UsageError('--genres：0〜15の番号をコンマで区切る');
      }
      if (enabled === null && genres === null) throw new UsageError('変更する項目がない');
      return { kind: 'telops.set', enabled, genres };
    },
  },
  'telops requeue': {
    options: { failed: { type: 'boolean' }, recording: { type: 'string' } },
    build: (v) => {
      const recording = v.recording === undefined ? null : get(v, 'recording', int.min(1));
      if (recording !== null && bool(v, 'failed') === true) {
        throw new UsageError('--failedと --recordingは同時に付けられない');
      }
      return { kind: 'telops.requeue', recordingId: recording };
    },
  },
  'transcripts status': { options: {}, build: () => ({ kind: 'transcripts.status' }) },
  'transcripts set': {
    options: { enabled: { type: 'string' }, genres: { type: 'string' } },
    build: (v) => {
      const enabled =
        v.enabled === undefined ? null : get(v, 'enabled', z.enum(['on', 'off'])) === 'on';
      const genres =
        v.genres === undefined
          ? null
          : get(v, 'genres', z.string())
              .split(',')
              .map((part) => Number(part.trim()));
      if (genres?.some((n) => !Number.isInteger(n) || n < 0 || n > 15) === true) {
        throw new UsageError('--genres：0〜15の番号をコンマで区切る');
      }
      if (enabled === null && genres === null) throw new UsageError('変更する項目がない');
      return { kind: 'transcripts.set', enabled, genres };
    },
  },
  'transcripts requeue': {
    options: { failed: { type: 'boolean' }, recording: { type: 'string' } },
    build: (v) => {
      const recording = v.recording === undefined ? null : get(v, 'recording', int.min(1));
      if (recording !== null && bool(v, 'failed') === true) {
        throw new UsageError('--failedと --recordingは同時に付けられない');
      }
      return { kind: 'transcripts.requeue', recordingId: recording };
    },
  },
  'transcripts run': {
    options: {
      'dry-run': { type: 'boolean' },
      'asr-url': { type: 'string' },
      captions: { type: 'boolean' },
    },
    positionals: true,
    build: (v, positionals) => {
      const [media, ...extra] = positionals;
      if (media === undefined || extra.length > 0) {
        throw new UsageError('起こす実体のIDを1つ指定する');
      }
      // 今はDBに書かない確かめだけ。書く道はcoordinatorとencoderのジョブで作る（docs/design/transcript-search.md §7.9）
      if (bool(v, 'dry-run') !== true)
        throw new UsageError('--dry-runを付ける（今はDBに書かない確かめのみ）');
      return {
        kind: 'transcripts.run',
        mediaId: get({ media }, 'media', int.min(1)),
        asrUrl: str(v, 'asr-url') ?? null,
        // allowNegativeのため、--no-captionsはcaptions=falseになる
        noCaptions: bool(v, 'captions') === false,
      };
    },
  },
  'telops run': {
    options: {
      'dry-run': { type: 'boolean' },
      'asr-url': { type: 'string' },
      dump: { type: 'string' },
    },
    positionals: true,
    build: (v, positionals) => {
      const [media, ...extra] = positionals;
      if (media === undefined || extra.length > 0) {
        throw new UsageError('読む実体のIDを1つ指定する');
      }
      // 今はDBに書かない確かめだけ。書く道はcoordinatorとencoderのジョブで作る（docs/design/transcript-search.md §8.9）
      if (bool(v, 'dry-run') !== true)
        throw new UsageError('--dry-runを付ける（今はDBに書かない確かめのみ）');
      return {
        kind: 'telops.run',
        mediaId: get({ media }, 'media', int.min(1)),
        asrUrl: str(v, 'asr-url') ?? null,
        dump: str(v, 'dump') ?? null,
      };
    },
  },
  'thumbnails redo': {
    options: { channel: { type: 'string' }, media: { type: 'string' }, all: { type: 'boolean' } },
    build: (v) => {
      const all = bool(v, 'all') === true;
      const channel = v.channel === undefined ? null : get(v, 'channel', int.min(1));
      const media = v.media === undefined ? null : get(v, 'media', int.min(1));
      if (all === (channel !== null || media !== null)) {
        throw new UsageError('--channel、--media、--allのどれかを付ける（--allは単独）');
      }
      return { kind: 'thumbnails.redo', channelId: channel, mediaId: media };
    },
  },
  'cm redetect': {
    options: { channel: { type: 'string' }, all: { type: 'boolean' } },
    build: (v) => {
      const all = bool(v, 'all') === true;
      const channel = v.channel === undefined ? null : get(v, 'channel', int.min(1));
      if ((channel === null) === !all) {
        throw new UsageError('--channelか --allのどちらか1つを付ける');
      }
      return { kind: 'cm.redetect', channelId: channel };
    },
  },
  'detached list': { options: {}, build: () => ({ kind: 'detached.list' }) },
  'detached purge': {
    options: { service: { type: 'string' }, all: { type: 'boolean' } },
    build: (v) => {
      const all = bool(v, 'all') === true;
      const service = v.service === undefined ? null : get(v, 'service', int.min(1));
      if ((service === null) === !all) {
        throw new UsageError('--serviceか --allのどちらか1つを付ける');
      }
      return { kind: 'detached.purge', serviceId: service };
    },
  },
  'report recording': {
    options: {
      from: { type: 'string' },
      to: { type: 'string' },
      'gap-seconds': { type: 'string' },
      json: { type: 'boolean' },
    },
    build: (v) => {
      const from = jstOption(v, 'from');
      const to = jstOption(v, 'to');
      if (from !== null && to !== null && from.getTime() >= to.getTime()) {
        throw new UsageError('--fromは --toより前にする');
      }
      return {
        kind: 'report.recording',
        from,
        to,
        gapSeconds: get(v, 'gap-seconds', z.coerce.number().min(0.1).max(3600), 2),
        json: bool(v, 'json') === true,
      };
    },
  },
  'recommend show': {
    options: {
      limit: { type: 'string' },
      explain: { type: 'boolean' },
      viewer: { type: 'string' },
    },
    build: (v) => ({
      kind: 'recommend.show',
      limit: get(v, 'limit', int.min(1).max(200), 20),
      explain: bool(v, 'explain') === true,
      viewer: str(v, 'viewer') ?? null,
    }),
  },
  'recommend eval': {
    options: { at: { type: 'string' }, days: { type: 'string' }, viewer: { type: 'string' } },
    build: (v) => {
      const at = jstOption(v, 'at');
      if (at === null) throw new UsageError('--at：日本時間の日付（2026-11-10）か日時を付ける');
      return {
        kind: 'recommend.eval',
        at,
        days: get(v, 'days', int.min(1).max(365), 7),
        viewer: str(v, 'viewer') ?? null,
      };
    },
  },
  'timeshift check': { options: {}, build: () => ({ kind: 'timeshift.check' }) },
  'notify-test': {
    options: { kind: { type: 'string' } },
    build: (v) => {
      const raw = str(v, 'kind');
      const notificationKind =
        raw === undefined ? null : (testableNotificationKinds.find((k) => k === raw) ?? null);
      if (raw !== undefined && notificationKind === null) {
        throw new UsageError(`--kind：${testableNotificationKinds.join('、')}のどれかにする`);
      }
      return { kind: 'notify.test', notificationKind };
    },
  },
  'notify set-webhook': {
    options: { url: { type: 'string' }, clear: { type: 'boolean' } },
    build: (v) => {
      const url = str(v, 'url') ?? null;
      const clear = bool(v, 'clear') === true;
      if ((url === null) === !clear) {
        throw new UsageError('--urlか --clearのどちらか1つを付ける');
      }
      // `-`は標準入力から読む（URLをシェルの履歴とプロセス一覧に残さないため）。読んだあとで同じ検査をする
      if (url !== null && url !== '-' && !isDiscordWebhookUrl(url)) {
        throw new UsageError(
          '--url：DiscordのWebhookのURL（https://discord.com/api/webhooks/…）ではない',
        );
      }
      return { kind: 'notify.set-webhook', url };
    },
  },
  'notify show': { options: {}, build: () => ({ kind: 'notify.show' }) },
  'viewer list': { options: {}, build: () => ({ kind: 'viewer.list' }) },
  'viewer pin-off': {
    options: {},
    positionals: true,
    build: (_v, positionals) => {
      const [viewer, ...extra] = positionals;
      if (viewer === undefined || extra.length > 0) {
        throw new UsageError('ユーザーを1人指定する（viewer listの番号か名前）');
      }
      return { kind: 'viewer.pin-off', viewer };
    },
  },
  'viewer migrate-preview': { options: {}, build: () => ({ kind: 'viewer.migrate-preview' }) },
  'access status': { options: {}, build: () => ({ kind: 'access.status' }) },
  'access custom-command-on': {
    options: {},
    build: () => ({ kind: 'access.custom-command', allow: true }),
  },
  'access custom-command-off': {
    options: {},
    build: () => ({ kind: 'access.custom-command', allow: false }),
  },
  'backup now': {
    options: { label: { type: 'string' } },
    build: (v) => ({
      kind: 'backup.now',
      label:
        get(
          v,
          'label',
          z.literal('before-reset', '--labelに指定できるのはbefore-resetのみ').optional(),
        ) ?? null,
    }),
  },
  'backup list': { options: {}, build: () => ({ kind: 'backup.list' }) },
  'update info': {
    options: { json: { type: 'boolean' } },
    build: (v) => ({ kind: 'update.info', json: bool(v, 'json') === true }),
  },
  'reset plan': {
    options: { json: { type: 'boolean' }, 'purge-backups': { type: 'boolean' } },
    build: (v) => ({
      kind: 'reset.plan',
      json: bool(v, 'json') === true,
      purgeBackups: bool(v, 'purge-backups') === true,
    }),
  },
  'reset files': {
    options: { [DELETE_ALL_FLAG]: { type: 'boolean' }, 'purge-backups': { type: 'boolean' } },
    build: (v) => {
      requireDeleteAll(v);
      return { kind: 'reset.files', purgeBackups: bool(v, 'purge-backups') === true };
    },
  },
  'reset db': {
    options: { [DELETE_ALL_FLAG]: { type: 'boolean' } },
    build: (v) => {
      requireDeleteAll(v);
      return { kind: 'reset.db' };
    },
  },
  'reset redis': {
    options: { [DELETE_ALL_FLAG]: { type: 'boolean' } },
    build: (v) => {
      requireDeleteAll(v);
      return { kind: 'reset.redis' };
    },
  },
  'reset verify': {
    options: { json: { type: 'boolean' }, 'expect-users': { type: 'string' } },
    build: (v) => ({
      kind: 'reset.verify',
      json: bool(v, 'json') === true,
      expectUsers: v['expect-users'] === undefined ? null : get(v, 'expect-users', int.min(0)),
    }),
  },
  'backup restore': {
    options: { yes: { type: 'boolean' }, force: { type: 'boolean' } },
    positionals: true,
    build: (v, positionals) => {
      const [backupName, ...extra] = positionals;
      if (backupName === undefined || extra.length > 0) {
        throw new UsageError('戻すバックアップの名前を1つ指定する（backup listで確かめる）');
      }
      if (!isBackupName(backupName)) {
        throw new UsageError(`バックアップの名前の形ではない：${backupName}`);
      }
      return {
        kind: 'backup.restore',
        name: backupName,
        yes: bool(v, 'yes') === true,
        force: bool(v, 'force') === true,
      };
    },
  },
};

/** `--help`と使い方の間違いのときに出す使い方の文 */
export const usage = `使い方：mirune admin <対象> <操作> [オプション]

  host add      --name N --kind local|mirakc|mirakurun [--url URL]   チューナーのあるマシンを登録（同名は更新）
  host list
  tuner add     --host H --name N --band gr|bs_cs|any --role timeshift|reserve|unused
                [--command受信コマンド] [--preset機種] [--order N]
  tuner set     --host H --name N [--role timeshift|reserve|unused] [--band gr|bs_cs|any] [--order N] [--lnb on|off]
                チューナーの用途などだけを変える（受信コマンドは変えない）。--lnbはBS・CSのアンテナへの給電。
                変えたあとはmirakc generateでAとBを作り直す
  tuner list
  tuner command-revert
                このマシンのチューナーの受信コマンドを、mirune-tuneの形から移行前の形（recdvb・recpt1）に戻す（機種の表の型のみ）。
                戻したあとはmirakc generate --target a --at-maintenanceでAとBに反映する
  storage add   --name N --kind ring|archive --path /絶対パス [--disabled]
  storage list
  channel add   --network-id N --service-id N --name局名 --type GR|BS|CS --channel物理チャンネル
                [--timeshift] [--ring-days 2] [--storage保存先名] [--order N] [--remote-keyリモコンのキー]
  channel set   --service mirakcのサービスID（network_id × 100000 + service_id）
                [--timeshift|--no-timeshift] [--ring-days D] [--storage保存先名]
                全録のオン・オフなど。変えたあとはmirakc generateでAとBを作り直す
  channel import --from-url mirakcかMirakurunのURL | --from-fileサービス一覧のJSON（- なら標準入力）
                [--storage保存先名]   テレビの局を取り込む（全録はオフ）
  channel list
  mirakc generate [--target a|b|all] [--out DIR] [--reload|--reload-if-changed] [--remote-priority N] [--reassign]
                設定を作って置く。a（全録）とb（予約・視聴）それぞれの状態ディレクトリのnext/ に置き、
                --reloadで反映の合図も置く（bの反映は全録に影響しない。aの反映は全録が途切れる）。
                --reload-if-changedは、反映中の設定（current/）と違うときだけ合図を置く。
                既定のallはaとbの両方（bを作らない構成ではaのみ）。チューナーの用途を入れ替えたときは
                両方を作り直さないと、同じチューナーをAとBが取り合う。
                全録のチューナーの割り当ては、最後に反映した全録の設定を崩さずに決める（局を足しても、
                録っている局のチューナーは動かさない）。--reassignで、チューナーの順番どおりに決め直す。
                --remote-priorityは、ネットワーク越しのチューナーを取るときの優先度の基準（-10〜10、既定0。負の値は --remote-priority=-3の形で渡す）。
                画面で「ほかの録画に譲る」を入れたマシンは、基準と -1の低いほうになる
  mirakc reserve-busy
                予約録画中か（またはまもなく始まるか）を、busy=yes または busy=no で出す。設定の反映を延ばす判定と同じ。
                更新のコマンドが、予約・視聴の仕組みの入れ替えを延ばすかの判定に使う
  mirakc migrate [--step status|prepare|commit]
                全録をチューナー別のmirakcの形に移す。更新のコマンド（update.sh --migrate-timeshift）が使う。
                statusは全録の形の設定と動いている形、prepareはチューナー別のmirakcの形の設定と移行の印を置く（mirakc-aを作り直すと移る）、
                commitはチューナー別のmirakcの形で動いていれば設定をチューナー別のmirakcの形にする
  retention-plan [--free-percent N]
                自動削除が何を、どの理由で消すかを一覧にして、合計の大きさを出す（削除はしない）。
                --free-percentで空きの割合を仮定できる（置き場の空きが測れない環境では、最後に測った値）
  programs-plan
                維持の時刻の片づけが消す、放送が済んだ番組の行の数を、理由別に出す（削除はしない）。
                全録の範囲の外（全録している局）と、過去の日になった番組（全録していない局）、録画がなくなった番組の続きの位置
  store-mode [--set convert|dr]
                番組の残し方を見る・変える。convertは変換して残す（既定）、drはDR（放送画質）のまま残す
                （変換せず、番組の終わりに保存先へコピーして保持期間まで残す）。変えると、これから放送が終了する番組に適用される
  retention-set [--enable|--disable] [--max-deletes N]
                自動削除の有効・無効（--disableは判定とログだけで消さない）と、1回の上限を変える
  logos collect [--group電波（例GR25）| --all]
                放送で送られている局ロゴを、いますぐ集めるようworkerに頼む（受信は電波ごとに1本ずつ、1電波あたり最長12分）。
                何も付けないと、局ロゴの足りない電波のみ。--allは、そろっている電波も含めすべて（見直し）。
                全録していない局の電波は予約・視聴用のチューナーを使うので、毎時41分前後の番組情報の収集（B）と重ならない時刻にする
  logos list    集めた局ロゴの一覧（局、種類、大きさ、版、日時）と、ロゴのない局
  access check [--priority N]
                有料の局を見られるか（契約しているか）を、いますぐ確かめるようworkerに頼む（BS・CSの中継器ごとに十数秒）。
                予約・視聴用のチューナー、なければ相手のマシンへ全録と同じ優先度で頼む（全録を奪わない）。
                --priorityで相手のマシンへの優先度を上げると、確かめの間はその中継器の全録が途切れる（検証用）
  access list   有料の局と、見られるかの結果（見られる、カードなら見られる、見られない、まだ）と確かめた日時
  export target add --name名前 --dirフォルダー名 [--scope kept|all] [--content converted|broadcast|both]
                [--layout series|channel|flat] [--no-fallback] [--no-existing] [--yes]
                録画のバックアップ先を追加します。--dirは書き出し用の置き場所の直下のフォルダー（NASなどをマウントした場所）です。
                --scopeは残した番組のみ（kept、既定）か、すべての録画（all）。--contentは変換済み（既定）、DR、両方。
                --layoutはシリーズ別（既定）、局別、フォルダーなし。--no-fallbackは、選択した映像がない番組をコピーしません。
                --no-existingは、すでにある番組をコピーしません。--yesは確認を省きます
  export target list
  export target set番号 [--name名前] [--scope ...] [--content ...] [--layout ...] [--fallback|--no-fallback]
                [--enabled on|off]    バックアップ先の設定を変更します（offは一時停止）
  export target remove番号 [--yes]
                バックアップ先を削除します。コピーしたファイルは残ります
  export status バックアップ先ごとの状態と、本数
  export redo --target番号 [--program番組ID]
                もう一度コピーします（バックアップ先でファイルを削除したときなど）。同じファイルがあれば書き込みません
  keep usage    残している番組の放送画質の合計の容量（コピー済み、コピー待ち、残せなかった番組の数）
  keep delay --minutes N
                「残す」を押してから、放送画質を残し始めるまで待つ分数（既定5、0で待たない）。待つ間に「残すのをやめる」と始めない。
                上書きまで6時間を切った放送画質は、待たずに始める
  keep retry [--program番組ID]
                放送画質のコピーに失敗した番組を、コピー待ちに戻す（次の突き合わせで積み直す）。番組IDを省くと失敗した番組すべて
  convert drain [--wait] [--timeout分]
                変換とCMの解析の受け付けを止める合図を置く。動いている変換とCMの解析は続き、新しい変換・ロゴの解析・
                番組ごとのCMの位置の検出は（どのマシンのencoderも）取らない。workerを入れ替える更新の前に使う（更新コマンドが
                自動で行う）。--waitは変換中の番組がなくなるまで、進み具合と残りの目安を表示しながら待つ（--timeoutの上限、
                既定60分。時間切れは終了コード3、合図は置いたまま）。CMの解析は待たない（workerが止まるときに止まって待ちに
                戻り、新しいworkerが最初からやり直す）。
                --waitなしでは --timeoutが合図の期限になる。合図は期限つきで、置いた側が落ちても自動で外れる
  convert resume
                合図を外し、変換とCMの解析の受け付けを再開する
  convert status
                合図の状態と、変換中・変換待ち、CMの解析中・解析待ちの数（実行中は番組名、段階、割合、残りの目安）
  series regroup [--dry-run]
                番組名の判定の決まりを変えたあとに、すでにあるシリーズ（番組名で判定したもの）を直す。
                新しい決まりで同じになるシリーズをまとめ（番組、毎回残す、毎回予約を寄せ先に移す）、
                別の番組が混ざったシリーズは番組ごとに分ける（毎回残す、毎回予約は分け先に写す）。
                何度流しても同じ。--dry-runは流して巻き戻し、本番と同じ数だけ出す
  cm status     CMスキップの状況（局ごとのロゴの状態と確かめの一致率、ロゴ作りの待ち・実行中・失敗の数、
                CMの道具が揃ったマシン、CMの位置を調べた番組の数と待ち・失敗の数）。読むだけ
  cm redetect --channel局のID | --all
                ロゴを使っている局の対象の番組（残す時間帯の番組と、残した番組）のうち、DR（放送画質）が残るものを、
                CMの位置を調べ直すよう積む（もう調べた番組も調べ直す）。局のIDはcm statusの「局」の番号
  thumbnails redo --channel局のID | --media実体のID | --all
                変換済みのサムネイルを取り直すよう積む。CMの解析がある番組は本編の区間から、ない番組は
                番組の長さの10 %と1分の遅いほうから取る。配備のあとの確かめや、位置の決め方を変えたあとに使う。
                局のIDはcm statusの「局」の番号。実体のIDは変換済みのprogram_mediaのID
  captions extract 実体のID --dry-run
                録画のファイル（実体）から字幕を取り出し、行数・文字数・所要と頭の20行を出す（字幕検索の確かめ。DBには書かない）。
                実体のIDは、変換済みまたはファイルで残る放送画質のprogram_mediaのID
  storyboards build [--media 実体のID] [--kind converted|broadcast] [--limit 本数] [--pause 秒] [--force] [--dry-run]
                シークバーのストーリーボードを、まだない実体（変換済みと、ファイルで残る放送画質）に作る。新しい順に
                1本ずつ、低い優先度（ionice -c3、nice 19）で作り、1本ごとに--pause秒待つ。--limitで本数、--mediaで1本、
                --kindで種類を絞る。--forceはもうあるものも作り直し、--dry-runは作らずに対象の数と元の大きさを出す
  transcripts status
                音声の文字起こしの状況（設定、文字起こしを受けるencoder、状態ごとの録画の数、途中の録画の進み）。読むだけ
  transcripts set [--enabled on|off] [--genres 番号,番号,…]
                文字起こしのオン・オフと、対象のジャンル（ARIBの大分類の番号）を書き、突き合わせの合図を出す。
                オフは新しく起こさないだけで、起こし済みは残す。ジャンルを外すと、その録画の文字起こしを消す
  transcripts requeue [--failed | --recording 録画のID]
                失敗した録画（既定）か、指定した録画を、起こし直す（次の突き合わせで積む）
  telops run 実体のID --dry-run [--asr-url URL] [--dump ファイル]
                録画のファイル（実体）のテロップを読み、行数・所要・OCRと取り出しの時間・頭の30行を出す
                （テロップの読み取りの確かめ。DBには書かない）。--dumpは読んだ行と見分けの結果をJSONで書き出す
  transcripts run 実体のID --dry-run [--asr-url URL] [--no-captions]
                録画のファイル（実体）を音声から文字起こしし、字幕との重なりの決まりを当てて、行数・所要・実時間との比・頭の20行を出す
                （音声の文字起こしの確かめ。DBには書かない）。asrのURLは--asr-urlか環境変数MIRUNE_ASR_URL。
                --no-captionsは字幕を取り出さず、重なりを捨てない
  telops status
                テロップの読み取りの状況（設定、テロップを受けるencoder、状態ごとの録画の数、途中の録画の進み）。読むだけ
  telops set [--enabled on|off] [--genres 番号,番号,…]
                テロップの読み取りのオン・オフと、対象のジャンル（ARIBの大分類の番号）を書き、突き合わせの合図を出す。
                オフは新しく読まないだけで、読み取り済みは残す。ジャンルを外すと、その録画のテロップを消す
  telops requeue [--failed | --recording 録画のID]
                失敗した録画（既定）か、指定した録画を、読み直す（次の突き合わせで積む）
  detached list全録から外した局の、再生できる放送画質（局、番組の数、大きさ、外した日時、削除する時期）
  detached purge --service mirakcのサービスID | --all
                全録から外した局の放送画質（リングのファイル）を、期間を待たずにworkerに頼んで今すぐ削除する。取り消せない
  report recording [--from日付か日時] [--to日付か日時] [--gap-seconds秒] [--json]
                全録の録りこぼしと、変換が間に合わずに消えた番組を数える（読むだけ）。
                --fromと --toは日本時間の日付（2026-11-10）か日時（2026-11-10T10:30）。--toは含まない。
                全録を始めた時刻より前から数えないよう、確認では全録を始めた日時を --fromに書く。
                省くと、直近7日（--toは今）。--gap-secondsは切れ目として数える長さ（既定2秒）。
                既定の出力はMarkdown。--jsonは同じ内容をJSONで出す
  recommend show [--limit N] [--explain] [--viewer 番号か名前]
                おすすめ（点の付け方 docs/design/recommendations.md）の上位と、点の内訳・理由を出す（読むだけ）。
                既定は上位20本。--explainは、材料ごとの点と、見たシリーズの数・所要時間も出す
                --viewerはユーザー（ユーザーが1人なら付けなくてよい。evalも同じ）
  recommend eval --at日付か日時 [--days N] [--viewer 番号か名前]
                オフライン評価（再生ごと）。--atから--days日（既定7）の間に、おすすめ以外の入口から初めて見た
                シリーズの再生1件ごとに、その直前の記録のみで順を作り、見たシリーズの順位を、でたらめな順・
                新しい順・a（決めた重みの足し算）と比べて数字で出す（ヒット率@5、再現率@20、順位の逆数の平均）
  timeshift check
                全録の録画の状態（mirakc Aの /api/timeshift の応答、JSON）を標準入力から受け、録画中の局、放送休止
                （番組情報に番組がない時間帯）で止まっている局、それ以外で止まっている局に分ける（読むだけ）。
                更新コマンドの最後の確認が使う。出力は1行目が「録画中の数 局の数 放送休止で止まっている数」、
                2行目が休止以外で止まっている局名（なければ空行）、3行目が休止で止まっている局名（なければ空行）。
                応答が読めなければ終了コード1
  notify-test [--kind種類]
                設定したDiscordのWebhookに、試しの通知を1件送る。--kindを付けると、その種類の本物と同じ文面の
                通知を、題名に【テスト】を付け、本文に実際の出来事ではないと添えて送る（局名や番組名は見本）。
                種類：signal_errors（ドロップとエラー）、convert_failed（変換の最終失敗）、overwrite_risk（変換の遅れ）、
                low_space・low_space_shortfall（容量不足）、tuner_fault、recording_down・recording_recovered（全録の停止・復帰）、
                host_down・host_recovered（チューナーのあるマシンの停止・復帰）、export_target_missing・
                export_target_recovered・export_target_full・export_files_lost・export_failed（録画のバックアップ）。
                通知の判定やクールダウンには影響せず、
                記録はテスト通知（kind=test）として残す
  notify set-webhook --url URL | --clear   DiscordのWebhookのURLを設定する、外す（--url - は標準入力から読む）
  viewer list   ユーザーの一覧（番号、名前、PINの有無、最後に見た時刻）
  viewer pin-off <名前か番号>
                ユーザーのPINを外す（忘れたとき）。その人を覚えていた端末は、選び直しになる
  viewer migrate-preview
                ユーザーを分けるマイグレーションで消える数（続きの位置、視聴の記録、毎回残す、キーワード、残した番組と保持期間を過ぎた数、キャプチャ）を数える。読むだけ
  access status 受信コマンドの手入力の許可の状態
  access custom-command-on | custom-command-off
                受信の設定（受信コマンド）の手入力を許す、許さない（既定は許さない）。許すと、画面を開けた人が、
                録画サーバーのチューナー用のコンテナの中で動くコマンドを書き換えられる。インストーラーで許した場合（.envのMIRUNE_ALLOW_CUSTOM_TUNER_COMMAND）は、
                ここでoffにしても許されたまま
  backup now [--label before-reset]
                設定と番組情報（DB）のバックアップをいま1本取り、世代（日ごと7、週ごと4）を整理する。毎日の分はworkerが取る。
                --label before-resetは初期化の直前の控え（名前はmirune-before-reset-…。世代は別枠で新しい方から3本）
  backup list   バックアップの一覧（名前、種類、取った日時、大きさ）
  backup restore <名前> [--yes] [--force]
                バックアップから戻す。現在の設定と番組情報は置き換わる（取り消せない）。先にwebとworkerを止める
                （--forceなしでは、ほかの接続があると戻さない）。戻す直前の状態は控える。--yesで確認を省く
  update info [--json]
                更新の見込みに使う状況（変換中の番組の数と残りの目安、視聴中の再生の数、予約録画中か、適用済みの
                マイグレーションの数、バックアップの保存先が使えるか）。読むだけ。--jsonは1行のJSON（更新コマンドが読む）
  reset plan [--json] [--purge-backups]
                全録の環境の初期化で削除するものの一覧（番組の記録、DR（放送画質）、変換済み、残した番組、設定、置き場の空き）。
                何も変えない。初期化は deploy/reset/reset.sh が、この一覧を見せて確認を取ってから、次の段を順に呼ぶ
  reset files --yes-delete-all-recordings [--purge-backups]
                録画と記録のファイルを削除する（Miruneの名前の形に合うファイルだけ。シンボリックリンク・置き場の外は拒否。
                形に合わないファイルは削除せず挙げる）。取り消せない。web・worker・全録が動いていれば中止する。
                終了コード4は、削除せずに残したファイルがあること
  reset db --yes-delete-all-recordings
                利用者の表（users、user_keywords）以外を空にし、設定とプロファイルを初期値に戻す（1つのトランザクション）。取り消せない
  reset redis --yes-delete-all-recordings
                Redis（キュー、ロック、healthの状態）を空にする
  reset verify [--json] [--expect-users N]
                初期設定ウィザードが始まる状態か確かめる（ウィザードの判定、表、設定、ファイル）。外れていれば終了コード4
  notify show   通知の設定（URLは表示しない）と、直近の通知の記録`;

/**
 * `mirune admin ...`の引数を読む。`admin`の次から渡す。
 *
 * @param argv - `admin`より後ろの引数
 * @returns 解析済みのコマンド
 * @throws {@link HelpRequested} `--help`・`-h`が含まれるとき
 * @throws {@link UsageError} コマンドが分からない、または引数が正しくないとき
 */
export function parseAdminArgs(argv: string[]): AdminCommand {
  if (argv.some((arg) => arg === '--help' || arg === '-h')) throw new HelpRequested();
  const [group, action, ...afterAction] = argv;
  // `host add`のような2語、`retention-plan`のような1語（`retention plan`とも書ける）
  const candidates: { key: string; rest: string[] }[] = [
    { key: `${group ?? ''} ${action ?? ''}`, rest: afterAction },
    { key: `${group ?? ''}-${action ?? ''}`, rest: afterAction },
    { key: group ?? '', rest: action === undefined ? [] : [action, ...afterAction] },
  ];
  const found = candidates.find((candidate) => candidate.key in specs);
  const spec = found === undefined ? undefined : specs[found.key];
  if (found === undefined || spec === undefined) throw new UsageError(usage);
  const { rest } = found;
  let values: Record<string, string | boolean | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: rest,
      options: spec.options,
      strict: true,
      allowNegative: true,
      allowPositionals: spec.positionals === true,
    }));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  try {
    return spec.build(values, positionals);
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new UsageError(
        error.issues.map((i) => `${i.path.join('.') || '引数'}: ${i.message}`).join('\n'),
      );
    }
    throw error;
  }
}
