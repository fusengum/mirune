/**
 * 環境変数のスキーマ。web、worker、db-migrate、管理CLIが、起動のときに`loadEnv`で検証して読む。
 *
 * 空文字は未指定として扱う。必須の値が足りないときは、`EnvError`で起動を止める。
 *
 * @see docs/design/skeleton.md §2
 * @module
 */
import { z } from 'zod';

/** workerが担当できる役割。coordinator（突き合わせ・DBへの書き込み）、encoder（変換）、streamer（再生の配信） */
export const workerRoles = ['coordinator', 'encoder', 'streamer'] as const;
/** workerが担当できる役割 */
export type WorkerRole = (typeof workerRoles)[number];

const blankToUndefined = (value: unknown) => (value === '' ? undefined : value);

const optionalString = z.preprocess(blankToUndefined, z.string().min(1).optional());

const common = {
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
};

const absolutePath = (fallback: string) =>
  z.preprocess(blankToUndefined, z.string().startsWith('/').default(fallback));

const postgresUrl = z.url({ protocol: /^postgres(ql)?$/ });

/** webの環境変数のスキーマ。DBとRedisにつなぎ、保存先のルートとstreamerの口を読む */
export const webEnvSchema = z.object({
  ...common,
  DATABASE_URL: postgresUrl,
  // 変換済みの保存先のルート。サムネイルはここの下のものだけを配る（読み取りだけ）
  MIRUNE_ARCHIVE_ROOT: absolutePath('/srv/mirune/archive'),
  // 全録のリングの保存先のルート（workerと同じ値）。webは読み書きせず、初期設定ウィザードの保存先の既定の表示に使う
  MIRUNE_RING_ROOT: absolutePath('/srv/mirune/ring'),
  // 録画先と変換済みの保存先の、このマシンの上での場所（インストーラーで選んだ場所）。表示にのみ使い、ファイルの
  // 読み書きには使わない（webとworkerは、上のルートでしか保存先を見ない）。未指定なら画面に場所を出さない
  MIRUNE_RING_HOST_PATH: z.preprocess(blankToUndefined, z.string().max(500).optional()),
  MIRUNE_ARCHIVE_HOST_PATH: z.preprocess(blankToUndefined, z.string().max(500).optional()),
  // 録画のバックアップの置き場所の、このマシンの上での場所。設定の画面の案内に出すためだけに使う（webはバックアップ先に
  // 触れない）。未指定なら場所を出さない
  MIRUNE_EXPORT_HOST_PATH: z.preprocess(blankToUndefined, z.string().max(500).optional()),
  // インストーラーが検出した、カードリーダーの有無（yes / no）。準備の確認にだけ使う。読み方は apps/web/src/lib/detected-devices.ts
  MIRUNE_DETECTED_CARD_READER: z.preprocess(blankToUndefined, z.string().max(10).optional()),
  // 受信コマンドの手入力を許す（インストーラーが.envに書く。1 / yes / true / on で許す。既定は許さない。
  // 管理コマンドで許す方法は別にある。docs/design/tuner-command.md）
  MIRUNE_ALLOW_CUSTOM_TUNER_COMMAND: z.preprocess(blankToUndefined, z.string().max(10).optional()),
  // 再生のためのセグメントのディレクトリ。streamerが書き、webは読むだけ
  MIRUNE_HLS_DIR: absolutePath('/var/lib/mirune/hls'),
  // streamerの口（composeの内側）。再生の開始と終了をここに頼む
  MIRUNE_STREAMER_URL: z.preprocess(
    blankToUndefined,
    z.url({ protocol: /^https?$/ }).default('http://worker:9100'),
  ),
  // バックアップのディレクトリ（workerと同じ場所を読み取りだけで渡す）。設定画面の「直近のバックアップ」に使う。
  // 未指定なら一覧を出さない
  MIRUNE_BACKUP_DIR: z.preprocess(blankToUndefined, z.string().startsWith('/').optional()),
});

const booleanFlag = z.preprocess(
  (value) =>
    typeof value === 'string' ? ['1', 'true', 'yes', 'on'].includes(value.toLowerCase()) : value,
  z.boolean(),
);

const rolesSchema = z.preprocess(
  (value) =>
    typeof value === 'string'
      ? value
          .split(',')
          .map((role) => role.trim())
          .filter((role) => role !== '')
      : value,
  z.array(z.enum(workerRoles)).min(1).default(['coordinator', 'encoder', 'streamer']),
);

/**
 * workerの環境変数のスキーマ。役割（`MIRUNE_ROLES`）ごとに使う値が違う。
 * coordinatorはDATABASE_URLとMIRAKC_A_URLが必須で、encoderとstreamerはDBにつながない。
 */
export const workerEnvSchema = z
  .object({
    ...common,
    MIRUNE_ROLES: rolesSchema,
    MIRUNE_WORKER_NAME: optionalString,
    // イメージの種類（Dockerfileが入れる。nvidia／intel／amd／cpu）。coordinatorがworkers.flavorに書く。
    // 未指定（古いイメージ、手元の実行）ならNVEncCが見えるかで決める
    MIRUNE_WORKER_FLAVOR: z.preprocess(
      blankToUndefined,
      z.enum(['nvidia', 'intel', 'amd', 'cpu']).optional(),
    ),
    // このワーカーのMiruneのバージョン（Dockerfileが入れる）。coordinatorがworkers.versionに書く
    MIRUNE_VERSION: optionalString,
    // 新しいバージョンを確かめる先（coordinatorのみ。docs/design/release-update.md §5.2）。
    // 形の検査は使う側（parseReleaseConfig）。指定が正しくなくてもworkerは起動する
    MIRUNE_RELEASE_PROVIDER: optionalString,
    MIRUNE_RELEASE_REPO: optionalString,
    MIRUNE_RELEASE_BASE_URL: optionalString,
    MIRUNE_RELEASE_TOKEN: optionalString,
    // coordinatorだけがDBに書く。encoderとstreamerはDBにつながない
    DATABASE_URL: z.preprocess(blankToUndefined, postgresUrl.optional()),
    // 全録のmirakc A。coordinatorが読み、encoderには変換ジョブのペイロードで渡す
    MIRAKC_A_URL: z.preprocess(blankToUndefined, z.url({ protocol: /^https?$/ }).optional()),
    // 予約・視聴用のmirakc B（任意）。coordinatorが、全録していない局の番組情報を読む。
    // 未指定ならBを使わず、全録の局の分だけ取り込む。Bが応えないときも同じ
    MIRAKC_B_URL: z.preprocess(blankToUndefined, z.url({ protocol: /^https?$/ }).optional()),
    // mirakc Aの状態ディレクトリ（composeのmirakc-aと共有するボリューム）。coordinatorが、設定の反映中か、
    // 記録の立て直しがあったかを読むのに使う。未指定なら、その確認をしない
    MIRUNE_MIRAKC_A_DIR: z.preprocess(blankToUndefined, z.string().startsWith('/').optional()),
    // mirakc B（予約・視聴）の状態ディレクトリ。設定画面からの反映で、Bの設定をnext/ に置くのに使う。
    // 未指定ならBの反映はできない（Aのみ）
    MIRUNE_MIRAKC_B_DIR: z.preprocess(blankToUndefined, z.string().startsWith('/').optional()),

    // --- encoder ---
    // 切り出し・変換の作業ディレクトリ（高速なローカルディスク）。1番組あたり元の約2.5倍が要る
    MIRUNE_WORK_DIR: z.preprocess(
      blankToUndefined,
      z.string().startsWith('/').default('/var/lib/mirune/work'),
    ),
    // ジョブのログ（logs/jobs/<jobId>.log に外部コマンドの出力をそのまま残す）
    MIRUNE_LOG_DIR: z.preprocess(
      blankToUndefined,
      z.string().startsWith('/').default('/var/lib/mirune/logs'),
    ),
    // 音声の文字起こし（asr）の口（例：http://asr:9200）。なければ、transcribeを受けない
    MIRUNE_ASR_URL: z.preprocess(blankToUndefined, z.url({ protocol: /^https?$/ }).optional()),
    // 変換済みの保存先のルート。storages（archive）のパスはこの下でなければならない
    MIRUNE_ARCHIVE_ROOT: z.preprocess(
      blankToUndefined,
      z.string().startsWith('/').default('/srv/mirune/archive'),
    ),
    // 同時に動かす変換の数（convertとconvert-urgentの合計）
    MIRUNE_ENCODE_CONCURRENCY: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().min(1).max(8).default(1),
    ),
    // 変換の方式。autoは1回目を一括（tsreplace -e）、再試行を2段階（-r）にする
    MIRUNE_CONVERT_MODE: z.preprocess(
      blankToUndefined,
      z.enum(['auto', 'batch', 'two-stage']).default('auto'),
    ),
    // 一括の変換で、元（全録のリングなど）を作業領域へコピーせず、tsreplaceへ直接流し込む。
    // 上書きまでの余裕がない番組と、元の側の問題で失敗したあとの試行は、これがtrueでもコピーしてから変換する（docs/design/convert-direct.md）
    MIRUNE_CONVERT_DIRECT: z.preprocess(blankToUndefined, booleanFlag.default(true)),
    // NVEncCの入力のデコーダー。autoはNVDEC（avhw）で読み、読み取りで止まった次の試行だけCPU（avsw）で読む
    MIRUNE_NVENC_DECODER: z.preprocess(
      blankToUndefined,
      z.enum(['auto', 'avhw', 'avsw']).default('auto'),
    ),
    // 変換後に映像を全編デコードして確かめる（46分の番組で約10分かかる）
    MIRUNE_FULL_DECODE_CHECK: z.preprocess(blankToUndefined, booleanFlag.default(false)),
    // 変換の再試行の待ちの基準（ミリ秒）。1回目の失敗のあとこの長さ、以降は5倍ずつ。テスト用に変えられる
    MIRUNE_CONVERT_BACKOFF_BASE_MS: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().min(1).default(60_000),
    ),

    // --- streamer ---
    // 再生のためのセグメント（セッションごとのディレクトリ）の保存先。webと共有する
    MIRUNE_HLS_DIR: z.preprocess(
      blankToUndefined,
      z.string().startsWith('/').default('/var/lib/mirune/hls'),
    ),
    // webからの依頼を受ける口。composeの内側だけに出す（外へは公開しない）
    MIRUNE_STREAMER_HOST: z.preprocess(blankToUndefined, z.string().min(1).default('127.0.0.1')),
    MIRUNE_STREAMER_PORT: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().min(0).max(65535).default(9100),
    ),
    // 全録のリング（ts-fileとdata-file）のルート。放送画質の再生で、同じマシンにあれば直接読む（読み取りだけ）。
    // 読めなければmirakcのAPIで読む
    MIRUNE_RING_ROOT: z.preprocess(
      blankToUndefined,
      z.string().startsWith('/').default('/srv/mirune/ring'),
    ),
    // 録画先と変換済みの保存先の、このマシンの上での場所（インストーラーで選んだ場所）。表示にのみ使い、ファイルの
    // 読み書きには使わない（webと同じ値。通知やログの文に場所を書くとき用）
    MIRUNE_RING_HOST_PATH: z.preprocess(blankToUndefined, z.string().max(500).optional()),
    MIRUNE_ARCHIVE_HOST_PATH: z.preprocess(blankToUndefined, z.string().max(500).optional()),
    // NVENCのffmpegが使うCUDAのJITキャッシュ（CUDA_CACHE_PATH）のディレクトリ。ffmpegのCUDAのフィルター
    // （bwdif_cuda、scale_cuda）はPTXで入っていて、プロセスごとにJITコンパイルされる（数秒）。非rootの
    // コンテナでは既定のディレクトリ（$HOME/.nv）に書けず、毎回コンパイルして再生の開始が遅れる。未指定なら
    // MIRUNE_WORK_DIRの下のcuda-cache
    MIRUNE_CUDA_CACHE_DIR: z.preprocess(blankToUndefined, z.string().startsWith('/').optional()),
    // IntelとAMDのGPUのレンダーノード（/dev/dri/renderD129など）。GPUが複数あるマシンでインストーラーが書く。
    // なければ /dev/dri/renderD* の最初を使う
    MIRUNE_RENDER_NODE: z.preprocess(blankToUndefined, z.string().startsWith('/').optional()),
    // HEVCを再生できる端末にHEVCで送る（ビットレートが小さい）。実機のエンコーダーでHEVCがうまく動かないとき、
    // 0にすると、常にH.264で送る
    MIRUNE_STREAMER_HEVC: z.preprocess(blankToUndefined, booleanFlag.default(true)),
    // 再生の変換に使うエンコーダー。autoはGPU（NVENC）が見えていればNVENC、VA-API（IntelとAMD）が使えればVA-API、
    // なければCPU（libx264）
    MIRUNE_STREAMER_ENCODER: z.preprocess(
      blankToUndefined,
      z.enum(['auto', 'nvenc', 'vaapi', 'software']).default('auto'),
    ),
    // 同時に開ける再生の数
    MIRUNE_STREAMER_MAX_SESSIONS: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().min(1).max(16).default(2),
    ),
    // この秒数、何も届かない再生は放置されたものとして片づける
    MIRUNE_STREAMER_IDLE_SECONDS: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().min(10).max(3600).default(60),
    ),

    // DR（放送画質）のダウンロードの同時数。全録の書き込みとHDDを取り合うので既定は1
    MIRUNE_DOWNLOAD_MAX_CONCURRENT: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().min(1).max(4).default(1),
    ),

    // --- backup ---
    // 設定と番組情報（DB）のバックアップのディレクトリ。DBと別のディスクを渡す（composeのMIRUNE_BACKUP_ROOT）
    MIRUNE_BACKUP_DIR: z.preprocess(
      blankToUndefined,
      z.string().startsWith('/').default('/srv/mirune/backup'),
    ),

    // --- 録画の書き出し（docs/design/export.md §2）---
    // 書き出し用の置き場所（コンテナの中のパス）。あるworkerのみ書き出しのキューを聞き、書き出し先を見張る
    MIRUNE_EXPORT_DIR: z.preprocess(blankToUndefined, z.string().startsWith('/').optional()),

    // --- 保存先のマーカー（docs/design/installer.md §17.2）---
    // マーカーのファイル（.mirune-storage）を確かめる保存先の種類（ring、archive、backupのカンマ区切り）。空か、ないときは
    // どこも確かめない。MIRUNE_INSTALL_IDはインストールのID（マーカーの中のinstall_idと一致するものだけを有効にする）
    MIRUNE_STORAGE_MARKERS: optionalString,
    MIRUNE_INSTALL_ID: optionalString,

    MIRUNE_BIN_TSREPLACE: optionalString,
    MIRUNE_BIN_NVENCC: optionalString,
    MIRUNE_BIN_QSVENCC: optionalString,
    MIRUNE_BIN_VCEENCC: optionalString,
    MIRUNE_BIN_FFMPEG: optionalString,
    MIRUNE_BIN_FFPROBE: optionalString,
    // 局ロゴを集めるmirakc-arib（coordinatorが使う。なければPATHから探し、なければ集めない）
    MIRUNE_BIN_MIRAKC_ARIB: optionalString,
    // バックアップのpg_dump、戻すpg_restore（なければPATHから探す。postgresql-clientを入れておく）
    MIRUNE_BIN_PG_DUMP: optionalString,
    MIRUNE_BIN_PG_RESTORE: optionalString,
    // CMの位置を調べるツール（なければPATHから探す。4つ揃わなければ、そのworkerはCMのジョブを取らない）と、
    // join_logo_scpのJLのスクリプトのディレクトリ（イメージでは /usr/local/share/join_logo_scp/JL）
    MIRUNE_BIN_DTVINDEX: optionalString,
    MIRUNE_BIN_CHAPTER_EXE: optionalString,
    MIRUNE_BIN_LOGOFRAME: optionalString,
    MIRUNE_BIN_JOIN_LOGO_SCP: optionalString,
    MIRUNE_JL_DIR: optionalString,
  })
  .refine((env) => !env.MIRUNE_ROLES.includes('coordinator') || env.DATABASE_URL !== undefined, {
    path: ['DATABASE_URL'],
    message: 'coordinatorにはDATABASE_URLが必要',
  })
  .refine((env) => !env.MIRUNE_ROLES.includes('coordinator') || env.MIRAKC_A_URL !== undefined, {
    path: ['MIRAKC_A_URL'],
    message: 'coordinatorにはMIRAKC_A_URLが必要',
  });

/** db-migrateの環境変数のスキーマ。DBにだけつなぐ */
export const migrateEnvSchema = z.object({
  NODE_ENV: common.NODE_ENV,
  DATABASE_URL: postgresUrl,
  // マイグレーションのSQLがあるディレクトリ。未指定ならスクリプトと同じ場所のmigrations
  MIRUNE_MIGRATIONS_DIR: optionalString,
});

/** 管理CLIの環境変数のスキーマ。DBにつなぎ、mirakcの状態ディレクトリとバックアップのディレクトリを読む */
export const adminEnvSchema = z.object({
  NODE_ENV: common.NODE_ENV,
  DATABASE_URL: postgresUrl,
  // mirakc Aの状態ディレクトリ（composeのmirakc-aと共有するボリューム）。設定はこの下のnext/ に置く
  MIRUNE_MIRAKC_A_DIR: z.preprocess(
    blankToUndefined,
    z.string().min(1).default('/var/lib/mirune/mirakc-a'),
  ),
  // mirakc B（予約・視聴）の状態ディレクトリ。同じく設定はnext/ に置く
  MIRUNE_MIRAKC_B_DIR: z.preprocess(
    blankToUndefined,
    z.string().min(1).default('/var/lib/mirune/mirakc-b'),
  ),
  // キュー（局ロゴを集める依頼をworkerに積む）。なければ、その依頼のコマンドだけ使えない
  REDIS_URL: z.preprocess(blankToUndefined, z.url({ protocol: /^rediss?$/ }).optional()),
  // バックアップのディレクトリ（workerと同じ場所を渡す）と、pg_dump・pg_restoreの場所
  MIRUNE_BACKUP_DIR: z.preprocess(
    blankToUndefined,
    z.string().startsWith('/').default('/srv/mirune/backup'),
  ),
  MIRUNE_BIN_PG_DUMP: optionalString,
  MIRUNE_BIN_PG_RESTORE: optionalString,
  // 保存先のマーカー（workerと同じ値。docs/design/installer.md §17.2）。バックアップのディレクトリのマーカーがなければ、backup now / restoreを断る
  MIRUNE_STORAGE_MARKERS: optionalString,
  MIRUNE_INSTALL_ID: optionalString,
  // 書き出し用の置き場所（workerと同じ値）。なければexportのコマンドは使えない
  MIRUNE_EXPORT_DIR: z.preprocess(blankToUndefined, z.string().startsWith('/').optional()),

  // --- 初期化（admin reset。composeのresetサービスがworkerと同じディレクトリを渡す。docs/design/reset.md） ---
  // 録画と記録のディレクトリ（workerと同じ値）。ファイルの削除は、この下のMiruneの名前の形に合うものだけ
  MIRUNE_RING_ROOT: absolutePath('/srv/mirune/ring'),
  MIRUNE_ARCHIVE_ROOT: absolutePath('/srv/mirune/archive'),
  MIRUNE_WORK_DIR: absolutePath('/var/lib/mirune/work'),
  MIRUNE_HLS_DIR: absolutePath('/var/lib/mirune/hls'),
  MIRUNE_LOG_DIR: absolutePath('/var/lib/mirune/logs'),
  // 動いていないことを確かめる先。未指定ならその確認をしない（web、全録のmirakc A）
  MIRAKC_A_URL: z.preprocess(blankToUndefined, z.url({ protocol: /^https?$/ }).optional()),
  MIRUNE_WEB_URL: z.preprocess(blankToUndefined, z.url({ protocol: /^https?$/ }).optional()),
});

/** webの環境変数 */
export type WebEnv = z.infer<typeof webEnvSchema>;
/** workerの環境変数 */
export type WorkerEnv = z.infer<typeof workerEnvSchema>;
/** db-migrateの環境変数 */
export type MigrateEnv = z.infer<typeof migrateEnvSchema>;
/** 管理CLIの環境変数 */
export type AdminEnv = z.infer<typeof adminEnvSchema>;

interface EnvByApp {
  web: WebEnv;
  worker: WorkerEnv;
  migrate: MigrateEnv;
  admin: AdminEnv;
}

type EnvSource = Record<string, string | undefined>;

/** 環境変数の検証に失敗したときの例外。足りない・正しくない変数を、1行ずつメッセージに並べる */
export class EnvError extends Error {
  /**
   * @param app 検証した対象（web・worker・migrate・admin）
   * @param error 検証の失敗の内容
   */
  constructor(app: keyof EnvByApp, error: z.ZodError) {
    const lines = error.issues.map(
      (issue) => `  ${issue.path.join('.') || '(全体)'}: ${issue.message}`,
    );
    super(`環境変数が正しくない（${app}）\n${lines.join('\n')}`);
    this.name = 'EnvError';
  }
}

/**
 * 環境変数を検証して、対象に合わせた型で返す。
 *
 * @param app 読む対象（web・worker・migrate・admin）
 * @param source 読み取り元。省略すると`process.env`
 * @returns 検証済みの環境変数
 * @throws {@link EnvError} 必須の値が足りないか、値が正しくないとき
 */
export function loadEnv<A extends keyof EnvByApp>(
  app: A,
  source: EnvSource = process.env,
): EnvByApp[A] {
  const schema = {
    web: webEnvSchema,
    worker: workerEnvSchema,
    migrate: migrateEnvSchema,
    admin: adminEnvSchema,
  }[app];
  const result = schema.safeParse(source);
  if (!result.success) throw new EnvError(app, result.error);
  return result.data as EnvByApp[A];
}
