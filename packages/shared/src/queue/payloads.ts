/**
 * 主なジョブのペイロードのスキーマ。変換（convert・convert-urgent・convert-ring）、「残す」のコピー（keep-copy）、登録（registry）、
 * 突き合わせ（reconcile）、番組情報の取り込み（epg）、自動削除（retention）、予約（reservation）、通知（notify）、
 * 全録の確認（health）、局ロゴ（logos）、有料の局の確かめ（channel-access）、バックアップ（backup）、設定の反映（mirakc-config）、
 * 初期設定（setup）。
 *
 * 別のマシンの古いworkerが新しいペイロードを受けたときに早く失敗させるため、workerは受け取ったら必ずparseする。
 * ジョブを積む側は、coordinatorとweb。キューの名前は`./names`にある。
 *
 * @see docs/design/skeleton.md §1.3
 * @see docs/design/skeleton.md §4
 * @module
 */
import { z } from 'zod';
import { exportVerifyModes } from '../domain/export';
import { deinterlaceModes, fpsModes, qualityParamsSchema, qualityTiers } from '../domain/profiles';
import { captionRegistryPayloadSchemas } from './caption-payloads';
import { transcriptRegistryPayloadSchemas } from './transcribe-payloads';
import { telopRegistryPayloadSchemas } from './telop-payloads';
import { cmRegistryPayloadSchemas } from './cm-payloads';

const id = z.number().int().positive();

/** 変換に使うプロファイルの値そのもの（`program_media.profile_snapshot`と同じ形） */
export const profileSnapshotSchema = z.object({
  id,
  name: z.string(),
  fpsMode: z.enum(fpsModes),
  deinterlace: z.enum(deinterlaceModes),
  qualityParams: qualityParamsSchema,
  extraArgs: z.array(z.string()),
});
/** 変換に使うプロファイルの値 */
export type ProfileSnapshot = z.infer<typeof profileSnapshotSchema>;

/**
 * 変換の元のうち、予約で録ったDRのファイル（docs/design/reservation.md §3.4）。archiveの保存先の下にあり、
 * 追加の変換マシンはarchiveをNFSで共有している前提で読める。
 *
 * 変換の元には、ほかに全録の記録（timeshift。mirakc Aのrecords API。recorder・recordIdで指す）がある。
 * 古いペイロードには`source`がなく、recorder・recordIdがあればtimeshiftとして扱う
 */
export const convertFileSourceSchema = z.object({
  kind: z.literal('file'),
  storageId: id,
  /** 保存先（archive）の絶対パス。MIRUNE_ARCHIVE_ROOTの下でなければencoderが拒む */
  storagePath: z.string().startsWith('/'),
  /** storagePathからの相対パス */
  relPath: z.string().min(1),
  expectedSizeBytes: z.number().int().nonnegative(),
});
/** 変換の元（ファイル） */
export type ConvertFileSource = z.infer<typeof convertFileSourceSchema>;

/**
 * 全録から外した局のリング（放送画質がdetached）。mirakcはもう知らない記録なので、records APIは使わず、ring（ts-fileと
 * data-file。MIRUNE_RING_ROOTの下）を直接読む。keep-copyのringと同じ形で、recordIdはdata-fileの中の記録の番号
 * （docs/design/retention.md §7.6）。リングのあるマシンのencoderだけが処理できる
 */
export const convertRingSourceSchema = z.object({
  kind: z.literal('ring'),
  tsFile: z.string().startsWith('/'),
  dataFile: z.string().startsWith('/'),
  recordId: id,
  expectedSizeBytes: z.number().int().nonnegative(),
});
/** 変換の元（全録から外した局のリング） */
export type ConvertRingSource = z.infer<typeof convertRingSourceSchema>;

/** 変換の元のスキーマ。ファイル（`file`）か、全録から外した局のリング（`ring`） */
export const convertSourceSchema = z.discriminatedUnion('kind', [
  convertFileSourceSchema,
  convertRingSourceSchema,
]);
/** 変換の元 */
export type ConvertSource = z.infer<typeof convertSourceSchema>;

/**
 * convert、convert-urgentのペイロード。DBは見ずに処理できるだけの情報を持たせる。
 *
 * @see docs/design/skeleton.md §4.3
 */
export const convertPayloadSchema = z.object({
  mediaId: id,
  programId: id,
  /** 録画の番号（recordings.id）。残す録画データのキー。更新の間に積んだ古いジョブにはない（そのときは残さない） */
  recordingId: id.optional(),
  /** 全録の記録のrecorder。元がファイル（source.kind = 'file'）のときはない */
  recorder: z.string().min(1).optional(),
  /** 録画開始のUNIX秒。records APIのid。元がファイルのときはない */
  recordId: id.optional(),
  /**
   * 変換の元がファイル（予約で録ったDR）か、全録から外した局のリングのとき。なければ全録の記録（recorder・recordIdが要る）。
   * リングのときも、recorder・recordIdは記録のキーとして入れる（ログと、CMの位置を調べるジョブのキー）
   */
  source: convertSourceSchema.optional(),
  /**
   * 全録の記録から変換するとき（sourceなし）の、もうひとつの元：「残す」で保存先にコピーしたDR（放送画質）。
   * コピーのファイルが保存先にあれば、記録が残っていてもencoderはこのコピーから変換する（なければ記録から）（docs/design/retention.md §6.4）。
   * コピーがそろっているときだけcoordinatorが付ける
   */
  archiveCopy: convertFileSourceSchema.optional(),
  mirakcABaseUrl: z.url(),
  /**
   * 元のリングで、この番組が上書き（または削除）される見込みの時刻（UNIXミリ秒）。encoderが、リングから直接読む変換
   * （docs/design/convert-direct.md）に十分な余裕があるかを決めるのに使う。なければ（分からない）コピーしてから変換する
   */
  overwriteAtMs: z.number().int().nonnegative().optional(),
  /**
   * 直接読みをやめた理由（元の側の問題で失敗した試行が、ジョブのデータに書く）。あれば、次の試行は元をコピーしてから変換する
   * （docs/design/convert-direct.md §5）
   */
  directDisabled: z.string().optional(),
  /** directDisabledを書いた試行の番号（その時点の失敗の回数）。コピーする形に切り替えたあとの再試行を、2段階にするのに使う */
  directDisabledAt: z.number().int().nonnegative().optional(),
  expectedSizeBytes: z.number().int().nonnegative(),
  expectedDurationMs: z.number().int().nonnegative(),
  profileSnapshot: profileSnapshotSchema,
  quality: z.enum(qualityTiers),
  targetStorage: z.object({ id, path: z.string().startsWith('/') }),
  /** targetStorage.pathからの相対パス */
  targetRelPath: z.string().min(1),
  channelLabel: z.string().min(1),
  attempt: z.number().int().nonnegative(),
  /**
   * 前の変換が、NVDEC（avhw）での元の映像の読み取りで止まって失敗した（利用者が「変換をやり直す」で積み直したとき）。
   * trueなら最初の試行からCPU（avsw）で読む。coordinatorが前のjobs.errorから決める。なければfalse
   */
  inputReadFailed: z.boolean().optional(),
  /**
   * 元の映像の乱れ（TEI・CCエラー）を数える範囲。記録の先頭からの経過ミリ秒で、番組の放送時間（始まり〜終わり）。
   * 放送休止の明けの番組は、休止中のデータが記録の先頭に入る（mirakcが前の番組の終わりに次の番組の記録を始めるため）。
   * 休止中は電波がなく乱れが大量に出るので、番組の放送時間の外は数えない。なければ記録全体を数える
   */
  errorWindow: z.object({ fromMs: z.number().int(), toMs: z.number().int() }).optional(),
  /**
   * 変換のあと、コピーした録画データ（src.ts）を同じ番組のCMの位置を調べるために残す（docs/design/cm-detection.md §4.22）。
   * coordinatorが、局に使用中のロゴがあり、通販の番組でないときに付ける。minFreePercentは自動削除のしきい値（%）で、
   * 作業領域の空きをこれ＋5ポイントより減らさない。なければ消す
   */
  keepSourceForCm: z.object({ minFreePercent: z.number().min(0).max(100) }).optional(),
  /**
   * 変換の出力にデータ放送を残すか（設定`convert.keep_data_broadcast`。docs/design/data-broadcast-setting.md）。
   * falseのときだけcoordinatorが付ける。なければ（古いジョブ）残す
   */
  keepDataBroadcast: z.boolean().optional(),
});
/** convert、convert-urgentのペイロード */
export type ConvertPayload = z.infer<typeof convertPayloadSchema>;

/**
 * 変換の元が全録から外した局のリングのとき、その場所を返す。
 *
 * @param payload 変換のペイロード
 * @returns リングの場所。そうでなければnull
 */
export function ringSourceOf(payload: Pick<ConvertPayload, 'source'>): ConvertRingSource | null {
  return payload.source?.kind === 'ring' ? payload.source : null;
}

/**
 * 変換の元が予約で録ったDRのファイルのとき、その場所を返す。
 *
 * @param payload 変換のペイロード
 * @returns ファイルの場所。そうでなければnull
 */
export function fileSourceOf(payload: Pick<ConvertPayload, 'source'>): ConvertFileSource | null {
  return payload.source?.kind === 'file' ? payload.source : null;
}

/**
 * 変換の元が全録の記録のとき、recorderとrecordIdを返す。
 *
 * @param payload 変換のペイロード
 * @returns recorderとrecordId。元がファイル・リングならnull
 */
export function timeshiftSourceOf(
  payload: Pick<ConvertPayload, 'recorder' | 'recordId' | 'source'>,
): { recorder: string; recordId: number } | null {
  if (payload.source !== undefined) return null;
  if (payload.recorder === undefined || payload.recordId === undefined) return null;
  return { recorder: payload.recorder, recordId: payload.recordId };
}

/** 変換の結果（registryキューのregister-convertedで送る） */
export const registerConvertedResultSchema = z.object({
  storageId: id,
  /** 最終的なファイルの絶対パス */
  path: z.string().startsWith('/'),
  sizeBytes: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  probe: z.record(z.string(), z.unknown()).nullable(),
  sha256: z.string().nullable(),
  thumbnailPath: z.string().nullable(),
  sourceTei: z.number().int().nonnegative(),
  sourceCcErrors: z.number().int().nonnegative(),
  /** 暗号が解けていないパケットの数。古いencoderは送らない */
  sourceScrambled: z.number().int().nonnegative().optional(),
  /**
   * 再生の原点のPTS（ffprobeのformat.start_timeを90kHzにしたもの）。program_media.play_origin_ptsに入れ、CMの区間を
   * 変換済みの秒に直すのに使う（docs/design/cm-detection.md §4.6）。読めなければnull。古いencoderは送らない
   */
  playOriginPts: z.number().int().nonnegative().nullable().optional(),
  /**
   * 全録の記録から変換したときの、変換した記録の開始時刻（UNIXミリ秒）。上書きで頭が切り詰められた記録は、積んだときより遅い。
   * coordinatorが、変換済みの行の録り始めと、途中からのフラグ（is_partial）を直し、通知する。古いencoderは送らない
   */
  recordStartMs: z.number().int().nonnegative().optional(),
  /**
   * コピーした録画データを、CMの位置を調べるために残した（docs/design/cm-detection.md §4.22）。coordinatorが、その記録の
   * 検出を前に出す。残さなかった・古いencoderは送らない
   */
  cmSource: z
    .object({
      worker: z.string().min(1),
      /** 録画の番号。古いencoderは送らない（coordinatorが記録の番号から引く） */
      recordingId: id.optional(),
      recorder: z.string().min(1),
      recordId: z.number().int().positive(),
      sizeBytes: z.number().int().positive(),
    })
    .optional(),
  metrics: z.record(z.string(), z.unknown()).default({}),
});
/** 変換の結果 */
export type RegisterConvertedResult = z.infer<typeof registerConvertedResultSchema>;

/** 放送画質のコピー（keep-copy）の元の種類。timeshiftは全録中の局のリング、detachedは全録から外した局のリング */
export const keepCopySources = ['timeshift', 'detached'] as const;

/**
 * keep-copyのペイロード。残した番組の放送画質を、上書きされる前にarchiveへコピーする。DBは見ずに処理できるだけの情報を持たせる。
 * mediaIdは放送画質（broadcast）の行。コピーが終わると、その行がcopiedになる
 */
export const keepCopyPayloadSchema = z.object({
  mediaId: id,
  programId: id,
  source: z.enum(keepCopySources),
  recorder: z.string().min(1),
  /** 録画開始のUNIX秒。records APIのid */
  recordId: id,
  mirakcABaseUrl: z.url(),
  /** 同じマシンにあれば、リングを直接読む（なければmirakcのAPIで読む。detachedは直接読むのみ） */
  ring: z
    .object({ tsFile: z.string().startsWith('/'), dataFile: z.string().startsWith('/') })
    .optional(),
  expectedSizeBytes: z.number().int().nonnegative(),
  expectedDurationMs: z.number().int().nonnegative(),
  targetStorage: z.object({ id, path: z.string().startsWith('/') }),
  /** targetStorage.pathからの相対パス */
  targetRelPath: z.string().min(1),
  channelLabel: z.string().min(1),
  /** 乱れを数える範囲（記録の始まりからのミリ秒。番組の放送時間）。省けば記録全体を数える */
  errorWindow: z.object({ fromMs: z.number().int(), toMs: z.number().int() }).optional(),
});
/** keep-copyのペイロード */
export type KeepCopyPayload = z.infer<typeof keepCopyPayloadSchema>;

/**
 * keep-copyが「記録がリングから消えていた（上書きされた）」ことで失敗したときの、エラーの文の先頭。
 * これで終わったジョブは、再試行しても同じ結果になるので、coordinatorが放送画質を上書き済みにする
 */
export const KEEP_COPY_GONE = '記録が上書きされていた';

/** 「残す」のコピーの結果（registryキューのregister-keep-copyで送る） */
export const registerKeepCopyResultSchema = z.object({
  storageId: id,
  /** 最終的なファイルの絶対パス */
  path: z.string().startsWith('/'),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().nullable(),
  /**
   * コピーした記録の確定した範囲（開始の時刻と長さ。mirakcのrecords APIの値）。全録中の記録のコピーのみ。
   * coordinatorは、放送画質の行の長さ・記録の始まりと終わりを、これで書き直す（録画中や、リングの頭が削られる前の古い値を残さない）
   */
  record: z
    .object({
      startMs: z.number().int().nonnegative(),
      durationMs: z.number().int().positive(),
    })
    .optional(),
  /**
   * コピーしながら数えた、元の録画の乱れ（TEIとCCエラーは番組の放送時間の中、スクランブルは記録全体）。
   * 変換しない番組（DRのまま残す番組）の受信の状態を、変換の検査の代わりに残す（docs/design/dr-store.md §3）
   */
  errors: z
    .object({
      tei: z.number().int().nonnegative(),
      ccErrors: z.number().int().nonnegative(),
      scrambled: z.number().int().nonnegative(),
    })
    .optional(),
  metrics: z.record(z.string(), z.unknown()).default({}),
});
/** 「残す」のコピーの結果 */
export type RegisterKeepCopyResult = z.infer<typeof registerKeepCopyResultSchema>;

/** exportキュー（録画の書き出し）のペイロード */
export const exportPayloadSchema = z.object({
  targetId: id,
  /** 目印に書いてある書き出し先のUUID */
  targetUuid: z.string().min(1),
  /** 書き出し用の置き場所の直下のフォルダー名 */
  dir: z.string().min(1),
  mediaId: id,
  programId: id,
  /** export_filesの行の番号（作業用のファイルの名前に使う） */
  fileId: id,
  /** 元のファイル（保存先の下の絶対パス） */
  sourcePath: z.string().startsWith('/'),
  /** 元のファイルのある保存先（別のディスクが外れているときに、元がないと見なさないため） */
  sourceStoragePath: z.string().startsWith('/'),
  /** 書き出し先からの相対パス（重なりの番号を付ける前） */
  relPath: z.string().min(1),
  /** この書き出し先で、ほかの行が使用している相対パス */
  taken: z.array(z.string()),
  /** 速さの上限（MB/秒。0は上限なし） */
  maxMbPerSec: z.number().int().nonnegative(),
});
/** exportキューのペイロード */
export type ExportPayload = z.infer<typeof exportPayloadSchema>;

/** 書き出しの結果。missedは、コピーを始める前に元が消えていた */
export const registerExportResultSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('done'),
    relPath: z.string().min(1),
    sizeBytes: z.number().int().nonnegative(),
    /** 元のSHA-256。読み直しをしない版が積んだ結果はnull */
    sha256: z.string().nullable(),
    /** 読み直しの読み方。読み直しをしない版が積んだ結果はnull */
    verifyMode: z.enum(exportVerifyModes).nullable().default(null),
  }),
  z.object({ outcome: z.literal('missed') }),
]);
/** 書き出しの結果 */
export type RegisterExportResult = z.infer<typeof registerExportResultSchema>;

/** registryキューのペイロード。完了した処理の結果を、coordinatorがDBに登録する（`kind`で結果の種類を分ける） */
export const registryPayloadSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('register-converted'),
    mediaId: id,
    result: registerConvertedResultSchema,
  }),
  z.object({
    kind: z.literal('register-export'),
    targetId: id,
    mediaId: id,
    result: registerExportResultSchema,
  }),
  z.object({
    kind: z.literal('register-keep-copy'),
    mediaId: id,
    result: registerKeepCopyResultSchema,
  }),
  // CMスキップのロゴ作り（cm-payloads.ts）
  ...cmRegistryPayloadSchemas,
  // 抽出した字幕の登録（caption-payloads.ts）
  ...captionRegistryPayloadSchemas,
  // 音声の文字起こしの結果と進みの登録（transcribe-payloads.ts）
  ...transcriptRegistryPayloadSchemas,
  // テロップの読み取りの結果と進みの登録（telop-payloads.ts）
  ...telopRegistryPayloadSchemas,
]);
/** registryキューのペイロード */
export type RegistryPayload = z.infer<typeof registryPayloadSchema>;

/** reconcileキュー（突き合わせ）のペイロード。recorderがnullなら全recorder */
export const reconcilePayloadSchema = z.object({ recorder: z.string().min(1).nullable() });
/** reconcileキューのペイロード */
export type ReconcilePayload = z.infer<typeof reconcilePayloadSchema>;

/** epgキュー（番組情報の取り込み）のペイロード。serviceId（mirakcのサービスID）がnullなら全局 */
export const epgPayloadSchema = z.object({ serviceId: z.number().int().positive().nullable() });
/** epgキューのペイロード */
export type EpgPayload = z.infer<typeof epgPayloadSchema>;

/**
 * convertジョブの進み具合。encoderがjob.updateProgressで書き、coordinatorがjobsとprogram_mediaにコピーする。
 * percentはencodingの間のみ（0〜99。5秒おき）、etaSecは残りの目安（秒）、workerは変換しているマシンの名前
 */
export const convertProgressSchema = z.object({
  stage: z.enum(['extracting', 'encoding', 'verifying']),
  percent: z.number().min(0).max(100).optional(),
  etaSec: z.number().int().min(0).optional(),
  worker: z.string().min(1).max(200).optional(),
  /** 暗号のまま録られた録画を解き直している間（stageはextractingのまま） */
  redecoding: z.boolean().optional(),
});
/** convertジョブの進み具合 */
export type ConvertProgress = z.infer<typeof convertProgressSchema>;

/**
 * retentionキュー（自動削除）のペイロード。maintenanceは維持の時刻（期限切れの削除と、空き容量）、capacityは定期の空き容量の確認。
 * 空きがしきい値を下回っていれば、capacityでも期限切れを先に消す。
 */
export const retentionPayloadSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('maintenance') }),
  z.object({ mode: z.literal('capacity') }),
  // 全録から外した局の放送画質（リングのファイル）を、期間を待たずに今すぐ削除する。管理コマンドと設定画面から積む。
  // serviceId（mirakcのサービスID）がnullなら外したすべての局
  z.object({
    mode: z.literal('purge-detached'),
    serviceId: z.number().int().positive().nullable(),
  }),
  // 予約で録った番組を手で削除する（DR・変換済みをまとめて。docs/design/reservation.md §6.2.1）。webは受け付けるだけで、
  // 変換の取り消しとファイルの削除はcoordinatorが行う
  z.object({
    mode: z.literal('delete-reserved'),
    programId: z.number().int().positive(),
  }),
  // 全録に使っていない全録用のチューナーを、予約・視聴用へ戻す（用途が「自動」のとき。メンテナンス時刻に1回。
  // docs/design/settings-rethink.md §6.3）
  z.object({ mode: z.literal('tuner-roles-settle') }),
]);
/** retentionキューのペイロード */
export type RetentionPayload = z.infer<typeof retentionPayloadSchema>;

/**
 * reservationキュー（通常の予約録画のシグナル。docs/design/reservation.md §10）のペイロード。syncは予約と録画の仕組みの突き合わせ（登録・取り消し・結果の取り込み）、
 * sweepは予約で録ったDRのディレクトリの走査（取り込み漏れの保険）。どちらも何度呼んでも同じ結果になる
 */
export const reservationPayloadSchema = z.object({
  action: z.enum(['sync', 'sweep', 'expand-rules']),
});
/** reservationキューのペイロード */
export type ReservationPayload = z.infer<typeof reservationPayloadSchema>;

/** notifyキュー（通知の送信）のペイロード。本文はnotificationsの行にあるので、ペイロードは番号だけ（WebhookのURLは入れない） */
export const notifyPayloadSchema = z.object({ notificationId: id });
/** notifyキューのペイロード */
export type NotifyPayload = z.infer<typeof notifyPayloadSchema>;

/** healthキュー（全録が止まっていないかの確認。定期）のペイロード。持たせる値はない */
export const healthPayloadSchema = z.object({});
/** healthキューのペイロード */
export type HealthPayload = z.infer<typeof healthPayloadSchema>;

/**
 * logosキュー（局ロゴの収集）のペイロード。transportGroupがnullなら、集めに行く時期の電波を1つ選ぶ（定期の確認）。
 * 電波を指すときは、時期やBの収集との重なりを見ずに集める（管理コマンドの依頼）。
 */
export const logosPayloadSchema = z.object({
  transportGroup: z.string().min(1).nullable(),
});
/** logosキューのペイロード */
export type LogosPayload = z.infer<typeof logosPayloadSchema>;

/** channel-accessキュー（有料の局を見られるかの確かめ。docs/design/paid-channels-remote-card.md §2.3）のペイロード。きっかけ：局の取り込み、毎週、設定の手動 */
export const channelAccessPayloadSchema = z.object({
  /** card：カードかカードリーダーが変わった（カードリーダーの確認で分かった） */
  reason: z.enum(['import', 'weekly', 'manual', 'card']),
  /**
   * 相手のマシンへ直接頼むときの優先度（管理コマンドの確かめのみ）。省けば全録と同じ（チューナーを奪わない）。
   * 全録より高くすると、確かめの間その中継器の全録が途切れる
   */
  priority: z.number().int().min(-1).max(2).optional(),
});
/** channel-accessキューのペイロード */
export type ChannelAccessPayload = z.infer<typeof channelAccessPayloadSchema>;

/** backupキュー（設定と番組情報（DB）のバックアップ。定期のジョブと、起動時の追いつき）のペイロード。持たせる値はない */
export const backupPayloadSchema = z.object({});
/** backupキューのペイロード */
export type BackupPayload = z.infer<typeof backupPayloadSchema>;

/** releaseキュー（新しいバージョンの確認。定期のジョブと、画面の「今すぐ確認」）のペイロード。持たせる値はない */
export const releasePayloadSchema = z.object({});
/** releaseキューのペイロード */
export type ReleasePayload = z.infer<typeof releasePayloadSchema>;

/**
 * mirakc-configキュー（設定の反映）のペイロード。config_revisionsの1行を、録画サーバーのcoordinatorがmirakcの状態ディレクトリの
 * next/ に置いてreloadのシグナルを出す（docs/design/skeleton.md §6.4）。メンテナンス時刻の反映は、その時刻まで遅延して積む
 */
export const mirakcConfigPayloadSchema = z.object({
  revisionId: id,
  /** 予約録画が動いているために反映を延ばしている間、最初に延ばした時刻（UNIXミリ秒）。延ばすのは次のメンテナンス時刻まで */
  deferredSince: z.number().int().positive().optional(),
});
/** mirakc-configキューのペイロード */
export type MirakcConfigPayload = z.infer<typeof mirakcConfigPayloadSchema>;

/**
 * setupキュー（初期設定の作業）のペイロード。webがsetup_tasksに行を作って積み、coordinatorが処理して結果を同じ行に書く。
 * 何をするか（チューナーの検出、チャンネルの検出、保存先の確認）とその入力は行にあるので、ペイロードは番号だけ
 */
export const setupPayloadSchema = z.object({ taskId: id });
/** setupキューのペイロード */
export type SetupPayload = z.infer<typeof setupPayloadSchema>;
