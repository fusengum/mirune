/**
 * 初期設定ウィザードの作業（setup_tasks）の入力・進み具合・結果の形。
 *
 * webが入力を書き、coordinatorが進み具合と結果を書く。画面はこの形で読む。副作用のない定義のみを持つ。
 *
 * @see docs/design/setup-wizard.md
 * @module
 */
import { z } from 'zod';
import { type setupTaskKinds, tunerBands } from '../db/schema/enums';
import { exportTargetCreateSchema } from './export-target';
import { scanSummarySchema } from './isdb-scan';

/**
 * このマシンの局の読み方。auto：全録している局がなく録画中でもなければISDBScannerで調べ、そうでなければmirakcの一覧から読む。
 * last：調べずに、前の結果（Channels.json）から読む。ネットワーク越しのマシンでは使わない（いつも相手の一覧）
 */
export const channelSourceSchema = z.enum(['auto', 'last']).default('auto');

/**
 * ディスクを特定する鍵。WWNがあれば`wwn:<WWN>`、なければ`serial:<シリアル番号>`（小文字）。
 * guard（`deploy/storage/disk-task.sh`）も同じ形で確かめる
 *
 * @see docs/design/disk-wizard.md §5.1
 */
export const diskKeySchema = z.string().regex(/^(wwn|serial):[0-9a-z._:-]{1,128}$/);
/** ディスクの用途。`ring`は全録の録画先、`archive`は変換済み（DRのまま保存するMiruneではDR）の保存先 */
export const diskPurposeSchema = z.enum(['ring', 'archive']);
/** マウントするファイルシステムのUUID（`blkid`の形。ext4・xfs・btrfs） */
export const diskFsUuidSchema = z.string().regex(/^[0-9a-f-]{8,64}$/);

/** 作業の入力のスキーマ。`kind`で作業の種類を分ける */
export const setupTaskParamsSchema = z.discriminatedUnion('kind', [
  /** ネットワーク越しのマシン（Mirakurun / mirakc）の /api/tuners からチューナーを読む */
  z.object({ kind: z.literal('detect-tuners'), hostId: z.number().int().positive() }),
  /**
   * このマシンのチューナーで局を調べ（ISDBScanner。BS・CSは調べられれば常に調べる）、ネットワーク越しのマシンは
   * 局の一覧を読んで、局の表に取り込む。includeBsCsは取り込む放送の種類（偽なら地デジのみ）。
   * reuseは調べずに、前の結果（Channels.json）から取り込む
   */
  z.object({
    kind: z.literal('scan-channels'),
    includeBsCs: z.boolean().default(false),
    reuse: z.boolean().default(false),
  }),
  /** 保存先のディレクトリを作って、容量と空きを測る */
  z.object({
    kind: z.literal('probe-storage'),
    storageKind: z.enum(['ring', 'archive']),
    path: z.string().startsWith('/'),
    /**
     * 画面から追加したディスクのマウント先（docs/design/disk-wizard.md §5.5）。真なら、ディレクトリを作らず、
     * 親のディレクトリと別のファイルシステムに見えることを確かめる（見えなければ`disk_not_visible`）
     */
    mountExpected: z.boolean().optional(),
  }),
  /** 登録したマシンが受けられる局を読み、放送の種類ごとの局の数と、まだ取り込んでいない数を数える（何も書かない） */
  z.object({
    kind: z.literal('read-channels'),
    hostId: z.number().int().positive(),
    source: channelSourceSchema,
  }),
  /** 登録したマシンが受けられる局のうち、選んだ放送の種類の局を取り込む（全録はオフ。既存の局は変えない） */
  z.object({
    kind: z.literal('import-channels'),
    hostId: z.number().int().positive(),
    types: z.array(z.enum(['GR', 'BS', 'CS'])).min(1),
    source: channelSourceSchema,
  }),
  /** 全録の仕組みのコンテナの中で、B-CASのカードリーダーが見えているか、カードが入っているかを確かめる（カードの中身は読まない） */
  z.object({
    kind: z.literal('check-card-reader'),
  }),
  /**
   * 録画の書き出し用の置き場所の直下のフォルダーを一覧にし、それぞれの目印・マウント・空きを確かめる（何も書かない）。
   * 設定の「録画のバックアップ」の追加の枠（docs/design/export.md §8.1）
   */
  z.object({ kind: z.literal('probe-export') }),
  /**
   * 録画の書き出し先を追加する。フォルダーを確かめ直し、`export_targets`に行を作って目印を書く。目印はworkerのみが
   * 書けるので、追加はcoordinatorが行う（docs/design/export.md §2.3）
   */
  z.object({ kind: z.literal('add-export'), target: exportTargetCreateSchema }),
  /**
   * このマシンのディスクの一覧（何も書かない）。行はguardが取得し、使い捨ての特権コンテナで実行する。coordinatorは処理しない
   * （docs/design/disk-wizard.md §5.2）
   */
  z.object({ kind: z.literal('disk-list') }),
  /**
   * 空のディスクをフォーマットし、用途の置き場所の根の下にマウントする。confirmModelは確認の画面で入力された機種名
   * （機種名のないディスクはシリアル番号の全体）。guardが照合する（docs/design/disk-wizard.md §5.3）
   */
  z.object({
    kind: z.literal('disk-format'),
    diskKey: diskKeySchema,
    purpose: diskPurposeSchema,
    confirmModel: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[^\p{Cc}]+$/u),
  }),
  /**
   * フォーマット済みで未使用のファイルシステム（fsUuid）を、中身を削除せずにマウントする（docs/design/disk-wizard.md §5.4）
   */
  z.object({
    kind: z.literal('disk-mount'),
    diskKey: diskKeySchema,
    purpose: diskPurposeSchema,
    fsUuid: diskFsUuidSchema,
  }),
]);
/** 入力の形（既定のある欄は省ける） */
export type SetupTaskParams = z.input<typeof setupTaskParamsSchema>;
/** 作業の種類 */
export type SetupTaskKind = SetupTaskParams['kind'];

/**
 * guardが取得して実行する作業の種類（coordinatorは処理しない）。ディスクの作業（docs/design/disk-wizard.md §3.1）と、
 * 画面からの更新（docs/design/release-update.md §7.1）
 */
export const guardTaskKinds = [
  'disk-list',
  'disk-format',
  'disk-mount',
  'update-plan',
  'update-apply',
  'update-rollback',
] as const;

/**
 * guardが実行する作業の種類か
 *
 * @param kind `setup_tasks`の`kind`
 * @returns ディスクの作業か更新の作業ならtrue
 */
export function isGuardTaskKind(kind: string): kind is (typeof guardTaskKinds)[number] {
  return (guardTaskKinds as readonly string[]).includes(kind);
}

/** 検出の途中で見つかった局（1局ぶん）。画面の一覧の1行になる */
export const scanFoundChannelSchema = z.object({
  type: z.enum(['GR', 'BS', 'CS']),
  name: z.string(),
  /** リモコンの番号（地デジの3桁「011」など）。分からなければnull */
  number: z.string().nullable(),
  /** サブチャンネル（一覧には出さない）。省けば主チャンネル */
  isSub: z.boolean().optional(),
});
export type ScanFoundChannel = z.infer<typeof scanFoundChannelSchema>;

/** 作業の進み具合のスキーマ。すべての欄が省略できる */
export const setupTaskProgressSchema = z.object({
  /** 何をしているか（画面の言葉はwebが付ける）。formatting・mountingはディスクの作業（guard） */
  phase: z
    .enum([
      'waiting',
      'applying',
      'scanning',
      'importing',
      'measuring',
      'reading',
      'checking',
      'formatting',
      'mounting',
    ])
    .optional(),
  /** 始めてからの秒数 */
  elapsedSeconds: z.number().int().nonnegative().optional(),
  /** 見込みの秒数 */
  estimatedSeconds: z.number().int().nonnegative().optional(),
  /** 調べているチャンネルの数（検出） */
  channelCount: z.number().int().nonnegative().optional(),
  /**
   * 調べ終わったチャンネルの数（検出）。workerがチャンネルごとに結果を返すようになったら入る
   * （いまのmirakcのscan-servicesは全部を回ってからまとめて返すので、入らない）。画面は進み具合の帯に使う
   */
  scannedCount: z.number().int().nonnegative().optional(),
  /**
   * ここまでに見つかった局（検出）。見つかった順。workerがチャンネルごとに結果を返すようになったら入る。
   * 画面は、届いた分を見つかった順に一覧へ足す。入らないうちは、検出が終わってから局の表を順に足す
   */
  found: z.array(scanFoundChannelSchema).optional(),
});
export type SetupTaskProgress = z.infer<typeof setupTaskProgressSchema>;

/** 検出したチューナー1本のスキーマ */
export const detectedTunerSchema = z.object({
  index: z.number().int().nonnegative(),
  name: z.string(),
  types: z.array(z.string()),
  /** typesから決めた受信できる放送。決められなければnull（画面で選ぶ） */
  band: z.enum(tunerBands).nullable(),
  /** このマシンのチューナーのデバイスのパス（`mirune-tune`の第1引数）。ネットワーク越しにはない */
  device: z.string().optional(),
  /** このマシンのチューナーが使用中（全録などが選局している）。登録はできる */
  busy: z.boolean().optional(),
  /** このマシンのチューナーのドライバー。chardev：専用ドライバー、dvb：DVBドライバー */
  driver: z.enum(['chardev', 'dvb']).optional(),
});
export type DetectedTuner = z.infer<typeof detectedTunerSchema>;

/** 放送の種類ごとの数（地デジ、BS、CS） */
export const channelTypeCountsSchema = z.object({
  GR: z.number().int().nonnegative(),
  BS: z.number().int().nonnegative(),
  CS: z.number().int().nonnegative(),
});
export type ChannelTypeCounts = z.infer<typeof channelTypeCountsSchema>;

/**
 * 作業の失敗の種類（文の中身で見分けないためのマーカー）。失敗した行のresultに`{ kind: 'failed', reason }`で書き、
 * 読むときはSetupTaskViewのerrorKindになる。
 *   timeshift：全録している局がある、recording：全録の録画が動いている、reservation：予約録画が動いている（15分以内に始まる）
 *   tuners_busy：チューナーがすべて使用中、no_tuner：このマシンにチューナーが見つからない、timeout：時間切れ
 *   unverifiable：録画の仕組みが応答しない、scan_failed：検出を終えられなかった、no_channels：局が1つも見つからない
 *   no_previous_result：前の結果がない、remote_read：ネットワーク越しのマシンの局を読めなかった、import_failed：局を登録できなかった
 *   export_unavailable：録画の書き出し用の置き場所がない（workerに渡していない）、export_not_found：フォルダーが見つからない、
 *   export_registered：フォルダーが登録済み、export_unmounted：マウントがないことを確認していない、
 *   export_other_mirune：別のMiruneの目印があることを確認していない、export_write：目印を書き込めなかった
 *   disk_invalid：入力の形が違う、disk_unavailable：この録画サーバーではディスクの作業を行えない（WSL2）、
 *   disk_propagation：置き場所のバインドがrslaveでない、disk_root_missing：用途の置き場所の根がない、
 *   disk_not_found：鍵に該当するディスクがちょうど1台ではない、disk_confirm_mismatch：入力した機種名が違う、
 *   disk_not_blank：フォーマットの直前の確認で空ではなかった、disk_not_mountable：マウントできる状態ではなくなった、
 *   disk_failed：フォーマット・マウントの途中で失敗した、disk_interrupted：guardが作業の途中で停止した、
 *   disk_not_visible：マウントしたディスクが、Miruneの中から別のファイルシステムとして見えない
 *   （docs/design/disk-wizard.md §5）
 *   other：ほか
 */
export const setupFailureReasons = [
  'timeshift',
  'recording',
  'reservation',
  'tuners_busy',
  'no_tuner',
  'timeout',
  'unverifiable',
  'scan_failed',
  'no_channels',
  'no_previous_result',
  'remote_read',
  'import_failed',
  'export_unavailable',
  'export_not_found',
  'export_registered',
  'export_unmounted',
  'export_other_mirune',
  'export_write',
  'disk_invalid',
  'disk_unavailable',
  'disk_propagation',
  'disk_root_missing',
  'disk_not_found',
  'disk_confirm_mismatch',
  'disk_not_blank',
  'disk_not_mountable',
  'disk_failed',
  'disk_interrupted',
  'disk_not_visible',
  'other',
] as const;
/** 作業の失敗の種類 */
export type SetupFailureReason = (typeof setupFailureReasons)[number];

/**
 * 書き出し用の置き場所の直下のフォルダー1つの確認の結果。
 * marker：none（目印がない）、this（このMiruneの目印）、other（別のMiruneの目印）。
 * state：ok（確かめられた）、gone（一覧のあとで見つからなくなった）、timeout（応答がない）、error（読めない）
 */
export const exportFolderSchema = z.object({
  dir: z.string(),
  state: z.enum(['ok', 'gone', 'timeout', 'error']),
  marker: z.enum(['none', 'this', 'other']),
  /** 置き場所と同じファイルシステム（何もマウントされていない） */
  sameFs: z.boolean(),
  freeBytes: z.number().int().nonnegative().nullable(),
  totalBytes: z.number().int().nonnegative().nullable(),
  /** 登録済みの書き出し先の番号。登録していなければnull */
  targetId: z.number().int().positive().nullable(),
});
export type ExportFolder = z.infer<typeof exportFolderSchema>;

/**
 * ディスクの一覧の1行。パーティションのあるディスクは、パーティションごとに1行（`device`がパーティション、`disk`がディスク）。
 * state：mount（マウントできる。中身は削除しない）、blank（空。フォーマットが必要）、show（使用できない。理由は`reason`）。
 * reason：no-id（WWN・シリアル番号がない）、duplicate-id（同じ鍵のディスクがほかにもある）、usb（USBで接続している）、
 * mounted、fstab、nofs、ptonly、otherfs:<種類>（`deploy/lib/disks.sh`の`disk_candidates`の理由）
 *
 * @see docs/design/disk-wizard.md §5.2
 */
export const diskCandidateSchema = z.object({
  /** ディスクの鍵。ないディスクは`null`（操作できない） */
  key: diskKeySchema.nullable(),
  /** 一覧を作った時点のデバイス名（sdc1など）。表示のみに使い、操作の指定には使わない */
  device: z.string(),
  disk: z.string(),
  /** 機種名。不明なら空 */
  model: z.string(),
  /** シリアル番号の全体。不明なら空 */
  serial: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  media: z.enum(['hdd', 'ssd', 'unknown']),
  /** 仮想マシンの仮想ディスク */
  virtual: z.boolean(),
  /** 接続の種類（sata・nvme・usbなど）。不明なら空 */
  transport: z.string(),
  state: z.enum(['mount', 'blank', 'show']),
  reason: z.string().nullable(),
  /** ファイルシステムの種類（ext4など）。ないなら`null` */
  fsType: z.string().nullable(),
  /** ファイルシステムのUUID。`disk-mount`の入力にする。ないなら`null` */
  fsUuid: z.string().nullable(),
});
export type DiskCandidate = z.infer<typeof diskCandidateSchema>;

/** フォーマット・マウントの結果の共通の欄 */
const diskMountedShape = {
  /** マウント先（ホストのパス） */
  hostPath: z.string().startsWith('/'),
  /** コンテナの中のパス（/srv/mirune/ring/diskN など）。保存先に登録するパス */
  containerPath: z.string().startsWith('/'),
  /** マウントしたファイルシステムの容量（バイト） */
  totalBytes: z.number().int().nonnegative(),
};

/** 作業の結果のスキーマ。`kind`で作業の種類を分け、失敗は`failed`で表す */
export const setupTaskResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('failed'), reason: z.enum(setupFailureReasons) }),
  z.object({
    kind: z.literal('detect-tuners'),
    /** 登録できるチューナー（使えないもの、扱えない種類のものはskippedに分ける） */
    tuners: z.array(detectedTunerSchema),
    /**
     * このマシンで1本も見つからなかったときの種類。not_found：確認できて、見つからなかった（接続・ドライバー）、
     * unverifiable：確認できなかった（録画の仕組みが応答しない、ツールが動かなかった）。見つかったときと、ネットワーク越しにはない
     */
    failure: z.enum(['not_found', 'unverifiable']).optional(),
    /** 相手のソフト。URLを足すだけの経路（docs/design/tuner-pc.md）で、画面の案内に使う。古い結果にはない */
    software: z.enum(['mirakurun', 'mirakc', 'unknown']).optional(),
    version: z.string().nullable().optional(),
    /** 相手が復号できるか（upstream）、録画サーバーで復号する（server）、読めなかった（unknown） */
    decode: z.enum(['upstream', 'server', 'unknown']).optional(),
    /**
     * 復号する場所の自動の判定。無料の放送を数秒受けて、暗号のままのパケットを数えた結果。
     * upstream：マシン側で復号できる、server：マシン側では復号しない、unknown：判定できなかった。古い結果にはない
     */
    decodeProbe: z
      .object({
        result: z.enum(['upstream', 'server', 'unknown']),
        /** 判定に受けた局（例：GR 27）。受けなかったときはnull */
        channel: z.string().nullable(),
        checkedAt: z.string(),
      })
      .optional(),
    skipped: z
      .array(
        z.object({
          index: z.number().int().nonnegative(),
          name: z.string(),
          reason: z.enum(['disabled', 'fault', 'unsupported_types']),
        }),
      )
      .optional(),
    /** 検出の時点でほかの利用者が使っていたチューナー（ほかの録画ソフトとの共用のマーカー） */
    busy: z
      .array(
        z.object({
          index: z.number().int().nonnegative(),
          name: z.string(),
          users: z.array(z.object({ id: z.string(), priority: z.number().int() })),
        }),
      )
      .optional(),
  }),
  z.object({
    kind: z.literal('scan-channels'),
    /** 受信できた局（取り込んだあとの数）。放送の種類ごと */
    found: z.object({ GR: z.number().int(), BS: z.number().int(), CS: z.number().int() }),
    /** 調べた物理チャンネルのうち、局が見つかったもの */
    channelsWithServices: z.array(z.string()),
    importedCount: z.number().int(),
    /** このマシンの検出の結果の要約（BS・CSのうち取り込まなかった局の数も、ここから分かる）。調べなかったときはnull */
    lastScan: scanSummarySchema.nullable().optional(),
  }),
  z.object({
    kind: z.literal('read-channels'),
    /** マシンが受けられる局の数（テレビの局のみ） */
    total: channelTypeCountsSchema,
    /** そのうち、まだ取り込んでいない局の数 */
    added: channelTypeCountsSchema,
    /** 数えた元。scan：いま調べた（または前の結果）、list：録画の仕組みの局の一覧。古い結果にはない */
    source: z.enum(['scan', 'list']).optional(),
    /** このマシンの前の検出の結果の要約（調べ直さずに取り込めるか）。なければnull */
    lastScan: scanSummarySchema.nullable().optional(),
  }),
  z.object({
    kind: z.literal('import-channels'),
    /** 新しく取り込んだ局の数 */
    added: channelTypeCountsSchema,
    /** すでに取り込んであった局の数（変えていない） */
    existing: channelTypeCountsSchema,
    /**
     * 予約・視聴の番組情報（mirakc B）の反映。unchanged：変わらない（予約・視聴を用意していない、受けられない放送のみ、
     * 初期設定の途中など）、scheduled：バージョンを作って反映を頼んだ（scheduledAtに反映する時刻）、not_queued：バージョンは作ったが反映を頼めなかった
     */
    reserve: z.object({
      status: z.enum(['unchanged', 'scheduled', 'not_queued']),
      scheduledAt: z.string().nullable(),
    }),
  }),
  z.object({
    kind: z.literal('check-card-reader'),
    /** このマシンの全録の仕組みにカードリーダーを渡しているか。渡していなければ確かめられない（復号をほかのマシンで行う構成など） */
    configured: z.boolean(),
    /** 見えているリーダーの数と名前（カードの番号などは持たない） */
    readerCount: z.number().int().nonnegative(),
    readerNames: z.array(z.string()),
    /** none：リーダーがない、absent：カードがない、unresponsive：カードはあるが応答がない、present：応答がある */
    card: z.enum(['none', 'absent', 'unresponsive', 'present']),
  }),
  z.object({
    kind: z.literal('probe-storage'),
    totalBytes: z.number().int().nonnegative(),
    freeBytes: z.number().int().nonnegative(),
    usedBytes: z.number().int().nonnegative(),
    writable: z.boolean(),
    /**
     * 書き込めない理由（分かったときのみ）。permission：Miruneを動かすユーザーに書き込む権限がない（ディレクトリの持ち主が
     * rootなど）、read_only：ディスクが読み取り専用でつながっている。書き込めても、前のバージョンの結果でも、ない
     */
    notWritableReason: z.enum(['permission', 'read_only']).optional(),
  }),
  z.object({
    kind: z.literal('probe-export'),
    /** 書き出し用の置き場所がworkerにあるか。なければ`folders`は空 */
    available: z.boolean(),
    /** 置き場所の直下のフォルダー（名前の順） */
    folders: z.array(exportFolderSchema),
  }),
  z.object({
    kind: z.literal('add-export'),
    /** 追加した書き出し先の番号 */
    targetId: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal('disk-list'),
    /** linux：画面から追加できる、wsl：Windowsのインストーラーで追加する（docs/design/disk-wizard.md §9） */
    platform: z.enum(['linux', 'wsl']),
    /** フォーマット・マウントを行えるか。行えなければ`blockReason`に理由 */
    canMount: z.boolean(),
    /** propagation：置き場所のバインドがrslaveでない（docs/design/disk-wizard.md §3.3） */
    blockReason: z.enum(['propagation']).nullable(),
    disks: z.array(diskCandidateSchema),
  }),
  z.object({
    kind: z.literal('disk-format'),
    ...diskMountedShape,
  }),
  z.object({
    kind: z.literal('disk-mount'),
    ...diskMountedShape,
  }),
]);
export type SetupTaskResult = z.infer<typeof setupTaskResultSchema>;

/** 作業の状態。待ち（queued）、実行中（running）、完了（done）、失敗（failed） */
export type SetupTaskStatus = 'queued' | 'running' | 'done' | 'failed';

/** 画面へ渡す作業1件 */
export interface SetupTaskView {
  /** 作業のID */
  id: number;
  /** 作業の種類（更新の作業も含む。更新の作業の進み具合と結果は`update-task.ts`の形で読む） */
  kind: (typeof setupTaskKinds)[number];
  /** 作業の状態 */
  status: SetupTaskStatus;
  /** 進み具合 */
  progress: SetupTaskProgress;
  /** 結果。終わるまでnull */
  result: SetupTaskResult | null;
  /** 失敗の説明。失敗していなければnull */
  error: string | null;
  /** 失敗の種類（失敗したときのみ。古い行や種類のない失敗はnull） */
  errorKind?: SetupFailureReason | null;
  /** 作業を作った時刻（ISO 8601） */
  createdAt: string;
  /** 作業が終わった時刻（ISO 8601）。終わっていなければnull */
  finishedAt: string | null;
}
