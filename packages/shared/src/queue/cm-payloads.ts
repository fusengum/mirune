/**
 * CMスキップのキューのペイロードのスキーマ。ロゴ作り（cm-logo・cm-logo-frame）、番組ごとの検出（cm-detect）、
 * 変換済みの再生の原点とサムネイル（cm-origin）、結果の登録（registry）。
 *
 * ジョブを積むのはcoordinator（webと管理コマンドの依頼を受けて組む）。encoderはDBを見ないので、録画の場所
 * （mirakc Aの記録）、画像のディレクトリ、矩形などをすべて持たせる。結果はregistryキュー（coordinator）に、register-cm-*で返す。
 *
 * @see docs/design/cm-detection.md §4.3
 * @see docs/design/cm-detection.md §4.4
 * @see docs/design/cm-detection.md §4.7
 * @module
 */
import { z } from 'zod';

const id = z.number().int().positive();

/**
 * 録画を指す。録画の番号（recordings.id）で指し、全録の記録の番号（recorder・recordId）は古い項目の読み込みと
 * 「どこから読むか」のために残す（docs/design/cm-detection.md §4.28）。古い項目は録画の番号がなく、予約で録った録画の
 * 項目は記録の番号がない
 */
export const cmRecordRefSchema = z.object({
  recordingId: id.optional(),
  recorder: z.string().min(1).optional(),
  recordId: id.optional(),
});
/** 録画を指す参照 */
export type CmRecordRef = z.infer<typeof cmRecordRefSchema>;

/**
 * 同じ録画か。両方に録画の番号があれば番号で、なければ（古い項目）両方にある記録の番号で比べる。
 * どちらも比べられなければ別の録画とみなす。
 *
 * @param a 比べる録画の参照
 * @param b もう一方の録画の参照
 * @returns 同じ録画ならtrue
 */
export function sameCmRecord(a: CmRecordRef, b: CmRecordRef): boolean {
  if (a.recordingId !== undefined && b.recordingId !== undefined) {
    return a.recordingId === b.recordingId;
  }
  return (
    a.recorder !== undefined &&
    a.recordId !== undefined &&
    a.recorder === b.recorder &&
    a.recordId === b.recordId
  );
}

/** 読む録画（mirakc Aの全録の記録、または予約で録ったDRのファイル）のスキーマ */
export const cmRecordSourceSchema = z.object({
  /** 録画の番号（recordings.id）。確かめの結果のキー。更新の間に積んだ古いジョブにはない。予約で録ったDR（file）では必須 */
  recordingId: id.optional(),
  /** 読む元の記録（どこから読むか）。予約で録ったDR（file）のときはない */
  recorder: z.string().min(1).optional(),
  /** 録画開始のUNIX秒。records APIのid */
  recordId: id.optional(),
  /**
   * 予約で録ったDR（放送画質がrecorded）のファイル。MIRUNE_ARCHIVE_ROOTの下のこのファイルを読む
   * （docs/design/cm-detection.md §4.28）。あるときはrecorder・recordIdがなく、リング・archive・detachedもない
   */
  file: z.object({ path: z.string().startsWith('/') }).optional(),
  programId: id.nullable(),
  expectedSizeBytes: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  /** 同じマシンにあれば、リングを直接読む（なければmirakcのAPIで読む） */
  ring: z
    .object({ tsFile: z.string().startsWith('/'), dataFile: z.string().startsWith('/') })
    .optional(),
  /**
   * 全録から外した局のリング（放送画質がdetached）。mirakcがもう知らない記録なので、ringは移した先のファイルで、
   * 読めなければAPIで読まずに失敗にする（docs/design/cm-detection.md §4.24）
   */
  detached: z.boolean().optional(),
  /**
   * 「残す」でコピーした放送画質（copied）のファイル。全録の記録が読めないとき（上書きされた・全録から外した）に、
   * 代わりに読む。MIRUNE_ARCHIVE_ROOTの下のこのファイルだけを読む（docs/design/cm-detection.md §4.26）
   */
  archive: z.object({ path: z.string().startsWith('/') }).optional(),
});
/** 読む録画 */
export type CmRecordSource = z.infer<typeof cmRecordSourceSchema>;

/** ロゴの矩形（画素。左上が原点） */
export const cmLogoRectSchema = z.object({
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
  w: z.number().int().positive(),
  h: z.number().int().positive(),
});

/** 符号化の大きさ（画素） */
export const frameSizeSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

const common = {
  logoId: id,
  channelId: id,
  /** 局のservice_id（ロゴのデータの名前に入れる） */
  serviceId: z.number().int().nonnegative(),
  /** 依頼の番号。coordinatorは、いまの番号と違う結果を登録しない（選び直しや中止のあとに届いた古い結果） */
  attempt: z.number().int().nonnegative(),
  mirakcABaseUrl: z.url(),
  /** 画像の保存先。<path>/cm-logos/<channelId>/<logoId>/ に書く */
  targetStorage: z.object({ id, path: z.string().startsWith('/') }),
};

/**
 * 場面：録画の途中の1か所（roundごとに位置を替える）から1枚。cm-logo-frameキューで、解析・確かめと並んで動かす
 * （docs/design/cm-detection.md §4.7）
 */
export const cmLogoFramePayloadSchema = z.object({
  kind: z.literal('logo-frames'),
  ...common,
  /** 何回目の場面か（0が最初、「別の場面にする」で1つずつ進む）。位置はこれで決まる */
  round: z.number().int().nonnegative(),
  source: cmRecordSourceSchema,
});
/** cm-logo-frameキューのペイロード */
export type CmLogoFramePayload = z.infer<typeof cmLogoFramePayloadSchema>;

/** cm-logoキューのペイロード（`kind`で、場面・解析・確かめを分ける） */
export const cmLogoPayloadSchema = z.discriminatedUnion('kind', [
  cmLogoFramePayloadSchema,
  // 解析：録画全体のIフレームで、矩形の周りが単色に近い場面から、ロゴの不透明度と色を推定する
  z.object({
    kind: z.literal('logo-scan'),
    ...common,
    source: cmRecordSourceSchema,
    frame: frameSizeSchema,
    rect: cmLogoRectSchema,
  }),
  // 確かめ：作ったロゴで、解析に使った録画と別の録画に検出を当て、一致率とCMの区間を出す
  z.object({
    kind: z.literal('logo-check'),
    ...common,
    lgdSha256: z.string().regex(/^[0-9a-f]{64}$/),
    frame: frameSizeSchema,
    /** 先頭が解析に使った録画（代わりの録画・入れ替えた録画を確かめるときは、その1本のみ。docs/design/cm-detection.md §4.19） */
    targets: z
      .array(cmRecordSourceSchema.extend({ source: z.boolean() }))
      .min(1)
      .max(3),
    /**
     * 画面の「録画n本目／m本」に足す数（すでに確かめた録画の数）。代わりの録画・入れ替えた録画を確かめるとき、
     * 前に確かめた録画に続けて数えるため。なければ0（docs/design/cm-detection.md §4.19）
     */
    progressBase: z.number().int().nonnegative().max(20).optional(),
  }),
]);
/** cm-logoキューのペイロード */
export type CmLogoPayload = z.infer<typeof cmLogoPayloadSchema>;
/** ロゴ作りのジョブの種類 */
export type CmLogoJobKind = CmLogoPayload['kind'];

/** ロゴ作りの進み具合（job.progress）。画面は読んだ割合と使えた場面の数を出す */
export const cmLogoProgressSchema = z.object({
  kind: z.enum(['logo-frames', 'logo-scan', 'logo-check']),
  /** 0〜100 */
  percent: z.number().min(0).max(100).optional(),
  /** 解析：調べた場面（Iフレーム、読み直しでは全フレーム）と、周りが単色に近く使えた場面 */
  scenes: z.number().int().nonnegative().optional(),
  uniformScenes: z.number().int().nonnegative().optional(),
  /** 確かめ：何本目の録画か（1始まり）と全体の数 */
  recording: z.number().int().positive().optional(),
  recordings: z.number().int().positive().optional(),
  /** 確かめ：ツールの段階。解析：全フレームで読み直しているときall-frames */
  stage: z.string().max(40).optional(),
  etaSec: z.number().int().min(0).optional(),
  worker: z.string().min(1).max(200).optional(),
});
/** ロゴ作りの進み具合 */
export type CmLogoProgress = z.infer<typeof cmLogoProgressSchema>;

/** 候補の場面1枚（登録のときに返す） */
export const cmFrameSchema = z.object({
  index: z.number().int().nonnegative(),
  /** 録画の頭からの秒（目安） */
  sec: z.number().nonnegative(),
  /** 画像のディレクトリの中の名前 */
  file: z.string().regex(/^[A-Za-z0-9._-]+$/),
});

/** ロゴの解析の数 */
export const cmScanStatsSchema = z.object({
  /** 読んだ場面（Iフレーム） */
  scenes: z.number().int().nonnegative(),
  /** 周りが単色に近く使えた場面 */
  uniformScenes: z.number().int().nonnegative(),
  /** ロゴが重なっていた場面（2回目の推定に使った） */
  overlapScenes: z.number().int().nonnegative(),
  /** 不透明度が下限以上の画素 */
  validPixels: z.number().int().nonnegative(),
  /** 有効な画素の平均の不透明度（0〜1） */
  meanOpacity: z.number().min(0).max(1),
  /** 単色とみなした周りの差の上限（8 bit） */
  backgroundThreshold: z.number().int().positive(),
  /** 読んだフレーム：key（Iフレームのみ）、all（Iフレームで読み取れず、全フレームで読み直した） */
  frames: z.enum(['key', 'all']).optional(),
  /**
   * 1回目の推定の種：all（単色の場面すべて。AviUtlと同じ）、cluster（読み取れず、矩形の中のずれの形が似た場面の
   * かたまりと反対側の明るさの平らな場面でやり直した）
   */
  seed: z.enum(['all', 'cluster']).optional(),
  /** cluster：かたまりの場面、添えた平らな場面、2回目に足したロゴが見えないはずの場面 */
  clusterScenes: z.number().int().nonnegative().optional(),
  anchorScenes: z.number().int().nonnegative().optional(),
  neutralScenes: z.number().int().nonnegative().optional(),
  cpuSec: z.number().nonnegative(),
  elapsedSec: z.number().nonnegative(),
});
/** ロゴの解析の数 */
export type CmScanStats = z.infer<typeof cmScanStatsSchema>;

/** 確かめで見つけたCMの区間（原点からのミリ秒）と、確認用のサムネイル */
export const cmCheckSegmentSchema = z.object({
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().nonnegative(),
  label: z.string().max(40).optional(),
  /** 区間に入って1秒後と、区間が終わって1秒後のサムネイル（画像のディレクトリの中の名前） */
  thumbs: z.array(z.string().regex(/^[A-Za-z0-9._-]+$/)).max(2),
});

/** 1本の録画の確かめの結果 */
export const cmCheckSchema = z.object({
  /**
   * 録画の番号（recordings.id）。登録のとき、cm_analysesのキーに使う。古い確かめの記録にはない（recorder・recordIdで引く）。
   * 予約で録ったDRの項目では、こちらだけがある
   */
  recordingId: id.optional(),
  recorder: z.string().min(1).optional(),
  recordId: id.optional(),
  programId: id.nullable(),
  /** 解析に使った録画か */
  source: z.boolean(),
  /** 一致率（ロゴが映っていた割合、0〜1） */
  matchRate: z.number().min(0).max(1),
  durationMs: z.number().int().nonnegative(),
  /**
   * 区間を求めた手順のバージョン（CM_METHOD_VERSION）。ないものは1（区間の原点がformat.start_time）。ロゴを使い始めた
   * ときにcm_analysesへコピーし、古いものは番組ごとの検出で調べ直す
   */
  methodVersion: z.number().int().positive().optional(),
  /**
   * 区間の原点（解析した録画の頭の最初の映像PTS、90kHz）。区間はここからのミリ秒
   * （methodVersion 2から）
   */
  originPts: z.number().int().nonnegative().nullable(),
  /** DR（放送画質）の再生の原点（記録の頭の最初の映像PTS）。program_media.play_origin_ptsに入れる */
  playOriginPts: z.number().int().nonnegative().nullable().optional(),
  segments: z.array(cmCheckSegmentSchema).max(200),
  /** 失敗したとき（録画が上書きされたなど）の理由。そのときmatchRateは0、segmentsは空 */
  error: z.string().max(200).optional(),
  metrics: z.record(z.string(), z.unknown()).default({}),
});
/** 1本の録画の確かめの結果 */
export type CmCheck = z.infer<typeof cmCheckSchema>;

const recordRefSchema = cmRecordRefSchema;

/**
 * いまの確かめの回の状態（cm_logos.params.checkRun。docs/design/cm-detection.md §4.19）。initial：解析・読み込みのあとの確かめ（ロゴが出ていない
 * 録画の代わりを自動で確かめる。replacementsはその数）、recheck：利用者が1本を入れ替えた確かめ（targetの1本のみ。
 * 代わりは自動で確かめない。中止すると結果の確認に戻る）
 */
export const cmCheckRunSchema = z.object({
  mode: z.enum(['initial', 'recheck']),
  replacements: z.number().int().nonnegative().default(0),
  target: recordRefSchema.optional(),
});
/** いまの確かめの回の状態 */
export type CmCheckRun = z.infer<typeof cmCheckRunSchema>;

/** 外した録画の記録の最大の数（`cm_logos.params.checkExcluded`） */
export const CM_CHECK_EXCLUDED_MAX = 50;
/** 利用者が「ほかの録画で確かめる」で外した録画（cm_logos.params.checkExcluded）。自動の選び方でも選ばない */
export const cmCheckExcludedSchema = z.array(recordRefSchema).max(CM_CHECK_EXCLUDED_MAX);

const pts = z.number().int().nonnegative();

/** CMの区間（原点からのミリ秒） */
export const cmSegmentSchema = z.object({
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().nonnegative(),
  label: z.string().max(40).optional(),
});

/**
 * cm-detectキュー（番組ごとの検出。docs/design/cm-detection.md §4.5）のペイロード。coordinatorが積み、encoderが処理する。DBは見ない。
 * 結果はregistryにregister-cm-segmentsで返す
 */
export const cmDetectPayloadSchema = z
  .object({
    /** cm_analysesの行（記録 × ロゴで1つ） */
    analysisId: id,
    /** 探し直しの番号。coordinatorは、いまの番号と違う結果を登録しない */
    attempt: z.number().int().nonnegative(),
    /**
     * 録画の番号（recordings.id）。検出のキーで、変換が残す録画データのキーもこれ。更新の間に積んだ古いジョブにはない
     * （そのときは録画データの共用を使わない）。次のバージョンで必須にする
     */
    recordingId: id.optional(),
    /** 読む元の全録の記録（どこから読むか）。予約で録ったDR（file）のときはない */
    recorder: z.string().min(1).optional(),
    recordId: id.optional(),
    programId: id.nullable(),
    channelId: id,
    serviceId: z.number().int().nonnegative(),
    mirakcABaseUrl: z.url(),
    expectedSizeBytes: z.number().int().nonnegative(),
    expectedDurationMs: z.number().int().nonnegative(),
    /** DRが上書きされる見込みの時刻（UNIXミリ秒）。分からなければnull */
    overwriteAtMs: z.number().int().nullable(),
    /** 使うロゴ。データはRedis（redisKeys.cmLogoLgd）から読み、sha256で照合する */
    logo: z.object({
      id,
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      frameWidth: z.number().int().positive(),
      frameHeight: z.number().int().positive(),
    }),
    /**
     * 全録から外した局の記録（放送画質がdetached）のとき、リングのファイル。mirakcがもう知らない記録なので、records APIは
     * 使わず、MIRUNE_RING_ROOTの下のこのファイルを直接読む（docs/design/cm-detection.md §4.24）。リングが見えるencoderだけが取る
     */
    ring: z
      .object({ tsFile: z.string().startsWith('/'), dataFile: z.string().startsWith('/') })
      .optional(),
    /**
     * 「残す」でコピーした放送画質（copied）のファイル。全録の記録が読めないとき（上書きされた・大きさが合わない）に、
     * 代わりにMIRUNE_ARCHIVE_ROOTの下のこのファイルを読む。記録が生きていれば記録を先に読む（docs/design/cm-detection.md §4.26）
     */
    archive: z.object({ path: z.string().startsWith('/') }).optional(),
    /**
     * 予約で録ったDR（放送画質がrecorded）のファイル。全録の記録ではないので、records APIは使わず、
     * MIRUNE_ARCHIVE_ROOTの下のこのファイルを作業領域にコピーして読む（docs/design/cm-detection.md §4.27）。あるときはrecorder・recordIdがない。
     * 変換が録画データを残す道（docs/design/cm-detection.md §4.22）は使わない
     */
    file: z.object({ path: z.string().startsWith('/') }).optional(),
    /** 変換済みがあり、再生の原点がまだ分からなければ、その場所（ffprobeでformat.start_timeを読む。docs/design/cm-detection.md §4.6） */
    converted: z.object({ mediaId: id, path: z.string().startsWith('/') }).optional(),
    /**
     * 同じ記録の変換がまだ終わっていなければ、その変換の行（program_media、kindはconverted）。encoderは、変換のジョブが
     * 待ち・実行中の間は検出を後に回し、変換が残した録画データを使う（docs/design/cm-detection.md §4.22の8）
     */
    convertMediaId: id.optional(),
  })
  .refine(
    (payload) =>
      payload.file === undefined
        ? payload.recorder !== undefined && payload.recordId !== undefined
        : payload.recorder === undefined && payload.recordId === undefined,
    {
      message:
        '読む元は、全録の記録（recorder・recordId）か予約で録ったDRのファイル（file）のどちらか1つ',
    },
  );
/** cm-detectキューのペイロード */
export type CmDetectPayload = z.infer<typeof cmDetectPayloadSchema>;

/**
 * 変換済みの再生の原点を読むジョブ（cm-originキュー。docs/design/cm-detection.md §4.6）。ロゴを使い始めたとき、確かめに使った録画の結果を
 * そのまま登録する（docs/design/cm-detection.md §4.4の5）ので、番組ごとの検出（cm-detectの7）のついでには読めない。coordinatorが積み、
 * encoderがffprobeで読んで、register-cm-originで返す。DBは見ない
 */
const convertedOriginSchema = z.object({
  kind: z.literal('converted-origin'),
  /** 変換済みの行（program_media。kindはconverted） */
  mediaId: id,
  path: z.string().startsWith('/'),
});

/**
 * 変換済みのサムネイルを取り直すジョブ（同じcm-originキュー。ffmpegで1コマ取るだけなので軽い。docs/design/thumbnails.md §3）。
 * CM解析が変換より後に終わった番組、既存の録画の一括の取り直し（管理コマンドthumbnails redo）で積む。
 * cmがあれば本編の区間から、なければ番組の長さから位置を決める（thumbnailSeekSec）。DBは見ない
 */
const convertedThumbnailSchema = z.object({
  kind: z.literal('converted-thumbnail'),
  mediaId: id,
  /** 変換済みのファイル */
  path: z.string().startsWith('/'),
  /** サムネイルのパス（変換のときと同じ、変換済みの隣の.jpg） */
  thumbnailPath: z.string().startsWith('/'),
  durationMs: z.number().int().positive().nullable(),
  /** ファイルの頭にある、番組の始まりより前の長さ（ミリ秒。休止明けの番組）。位置はこの分あとから決める */
  leadMs: z.number().int().nonnegative().optional(),
  cm: z
    .object({
      originPts: pts,
      segments: z.array(cmSegmentSchema).max(200),
    })
    .nullable(),
});

/**
 * DR（放送画質）のまま残した番組のサムネイルを作るジョブ（同じcm-originキュー。docs/design/dr-store.md §4、§17）。
 * 保存先にコピーしたDR（`copied`）と予約で録ったDR（`recorded`）のファイルから、キーフレームを1コマだけデコードして作る。
 * cmがあれば本編の区間から、なければ番組の長さから位置を決める（thumbnailSeekSec）。DBは見ない
 */
const broadcastThumbnailSchema = z.object({
  kind: z.literal('broadcast-thumbnail'),
  mediaId: id,
  /** DR（放送画質）のファイル */
  path: z.string().startsWith('/'),
  /** サムネイルのパス（DRのファイルの隣の.jpg） */
  thumbnailPath: z.string().startsWith('/'),
  durationMs: z.number().int().positive().nullable(),
  /** ファイルの頭にある、番組の始まりより前の長さ（ミリ秒。休止明けの番組）。位置はこの分あとから決める */
  leadMs: z.number().int().nonnegative().optional(),
  cm: z
    .object({
      originPts: pts,
      segments: z.array(cmSegmentSchema).max(200),
    })
    .nullable(),
});

/** cm-originキューのペイロード（`kind`で、再生の原点とサムネイルを分ける） */
export const cmOriginPayloadSchema = z.discriminatedUnion('kind', [
  convertedOriginSchema,
  convertedThumbnailSchema,
  broadcastThumbnailSchema,
]);
/** cm-originキューのペイロード */
export type CmOriginPayload = z.infer<typeof cmOriginPayloadSchema>;
/** 変換済みのサムネイルを取り直すジョブのペイロード */
export type ConvertedThumbnailPayload = z.infer<typeof convertedThumbnailSchema>;
/** DR（放送画質）のまま残した番組のサムネイルを作るジョブのペイロード */
export type BroadcastThumbnailPayload = z.infer<typeof broadcastThumbnailSchema>;

/** 番組ごとの検出の結果を使わない・調べなかった理由（encoderが返すもの。cm_analyses.skip_reason） */
export const cmDetectSkipReasons = [
  'overwritten',
  'size_mismatch',
  'logo_absent',
  'implausible',
] as const;

/** 番組ごとの検出の進み具合（job.progress）。管理コマンドcm statusが出す */
export const cmDetectProgressSchema = z.object({
  stage: z.string().max(40).optional(),
  worker: z.string().min(1).max(200).optional(),
});

/** ロゴ作りの失敗の理由（画面が言い換える。docs/design/cm-detection.md §4.3の6） */
export const cmLogoFailures = [
  /** 周りが単色に近い場面が足りない（しきい値を上げてやり直しても） */
  'few_uniform_scenes',
  /** 有効な画素が少ない、または重なっていた場面が少ない */
  'logo_unreadable',
  /** 録画が上書きされて読めない */
  'record_gone',
  /** 録画の大きさがロゴと違う */
  'size_mismatch',
  /** ツールやffmpegが失敗した */
  'tool_failed',
] as const;
/** ロゴ作りの失敗の理由 */
export type CmLogoFailure = (typeof cmLogoFailures)[number];

/** ロゴ作り・CM検出・サムネイルのregistryキューのペイロード。request-*はwebと管理コマンドからの依頼（coordinatorがペイロードを組んで積む）、register-*はencoderの結果 */
export const cmRegistryPayloadSchemas = [
  z.object({
    kind: z.literal('request-cm-logo'),
    logoId: id,
    /**
     * frames：場面を1枚出す、scan：解析を始める、check：読み込んだロゴのデータで確かめを始める（docs/design/cm-detection.md §4.17）、
     * publish：使用中のロゴのデータをRedisに置き直す、recheck：確かめの1本を利用者が選んだ録画に入れ替えて
     * 確かめる（入れ替える録画はcm_logos.params.checkRun.target。docs/design/cm-detection.md §4.19）
     */
    step: z.enum(['frames', 'scan', 'check', 'publish', 'recheck']),
    /** framesのみ：何回目の場面か（0が最初、「別の場面にする」で1つずつ進む） */
    round: z.number().int().nonnegative().optional(),
  }),
  z.object({
    kind: z.literal('register-cm-frames'),
    logoId: id,
    attempt: z.number().int().nonnegative(),
    round: z.number().int().nonnegative(),
    frame: frameSizeSchema,
    frames: z.array(cmFrameSchema).max(24),
  }),
  z.object({
    kind: z.literal('register-cm-scan'),
    logoId: id,
    attempt: z.number().int().nonnegative(),
    lgdSha256: z.string().regex(/^[0-9a-f]{64}$/),
    /** ロゴの画像（灰色・黒・白の背景に重ねたもの） */
    preview: z.string().regex(/^[A-Za-z0-9._-]+$/),
    stats: cmScanStatsSchema,
  }),
  z.object({
    kind: z.literal('register-cm-check'),
    logoId: id,
    attempt: z.number().int().nonnegative(),
    check: cmCheckSchema,
    /** 最後の録画（これで確かめが終わる） */
    final: z.boolean(),
  }),
  z.object({
    kind: z.literal('register-cm-segments'),
    analysisId: id,
    attempt: z.number().int().nonnegative(),
    /** 録画の番号。なければ（古いencoder）、行の録画の番号を使う */
    recordingId: id.optional(),
    /** 読んだ全録の記録。予約で録ったDRのファイルを読んだときはない */
    recorder: z.string().min(1).optional(),
    recordId: id.optional(),
    logoId: id,
    /** done：区間を使う、skipped：調べなかった・使わない（skipReason）、failed：再試行しても失敗した */
    outcome: z.enum(['done', 'skipped', 'failed']),
    skipReason: z.enum(cmDetectSkipReasons).optional(),
    /** 区間の原点（DRの記録の頭の最初の映像PTS。CM_METHOD_VERSION 2から。1ではformat.start_timeのPTS） */
    originPts: pts.nullable(),
    /** DRの再生の原点（記録の頭の最初の映像PTS）。program_media.play_origin_ptsに入れる */
    playOriginPts: pts.nullable(),
    /** 一致率（0〜1）。ツールを当てる前に終わったときはnull */
    matchRate: z.number().min(0).max(1).nullable(),
    /** CMの区間（originPtsからのミリ秒）。使わないとき（skipped）も診断のために残す */
    segments: z.array(cmSegmentSchema).max(200),
    /** 録画の長さ（フレーム数から。ミリ秒） */
    durationMs: z.number().int().nonnegative().nullable(),
    /** 変換済みの再生の原点（ffprobeのformat.start_time）。payloadにconvertedがあり、読めたときのみ */
    converted: z.object({ mediaId: id, playOriginPts: pts }).optional(),
    /** 始めた・終えた時刻（UNIXミリ秒） */
    startedAtMs: z.number().int().nonnegative(),
    finishedAtMs: z.number().int().nonnegative(),
    error: z.string().max(2000).optional(),
    metrics: z.record(z.string(), z.unknown()).default({}),
  }),
  /**
   * 番組ごとの検出を積み直す依頼（管理コマンドcm redetect）。channelIdの局（nullならすべての局）の対象の番組を、
   * DRが残る分だけ探し直す。forceなら、もう調べた番組も調べ直す
   */
  z.object({
    kind: z.literal('request-cm-detect'),
    channelId: id.nullable(),
    force: z.boolean(),
  }),
  /**
   * 変換済みのサムネイルを取り直した（docs/design/thumbnails.md §3）。ファイルは同じ場所に置き直してあるので、
   * 行のthumbnail_pathが空だったときだけ書く
   */
  z.object({
    kind: z.literal('register-thumbnail'),
    mediaId: id,
    thumbnailPath: z.string().startsWith('/'),
  }),
  /**
   * サムネイルの一括の取り直しの依頼（管理コマンドthumbnails redo）。channelId・mediaIdで絞る（両方nullなら全部）。
   * 変換済みで、ファイルがあるものを、CMの解析があればそれを使って取り直す
   */
  z.object({
    kind: z.literal('request-thumbnails'),
    channelId: id.nullable(),
    mediaId: id.nullable(),
  }),
  /** 変換済みの再生の原点（ffprobeのformat.start_timeのPTS）。program_media.play_origin_ptsに入れる（まだ空のときのみ） */
  z.object({
    kind: z.literal('register-cm-origin'),
    mediaId: id,
    playOriginPts: pts,
  }),
  /**
   * 消したロゴ・世代の古いロゴの画像の片づけの依頼（cm-logos/ の下の、cm_logosに行のないロゴのディレクトリを消す。docs/design/cm-detection.md §4.8）。
   * webは消したあとに積むだけで、何を消すかはcoordinatorが保存先を見て決める（外から来た値でパスを組まない）
   */
  z.object({
    kind: z.literal('cleanup-cm-logos'),
  }),
  z.object({
    kind: z.literal('register-cm-failed'),
    logoId: id,
    attempt: z.number().int().nonnegative(),
    step: z.enum(['logo-frames', 'logo-scan', 'logo-check']),
    reason: z.enum(cmLogoFailures),
    message: z.string().max(2000),
  }),
] as const;
