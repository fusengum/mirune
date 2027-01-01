/**
 * 番組ごとのCM検出の投入と登録。encoderはDBに書かないので、`cm_analyses`の状態を進めるのはここだけである。
 *
 * - 投入（{@link enqueueCmDetections}）：局に使用中のロゴがあり、DRが残り（上書きまで30分以上）、録画が終わった番組のうち、
 *   対象の番組（残す時間帯の番組と、残す時間帯の外で「残す」にした番組。変換と同じ`decideConversion`で決める）で、
 *   使用中のロゴでの行がまだないものに、行（queued）を作って`cm-detect`キューに積む。通販の番組は局のロゴを出さないことが
 *   多いので積まない。CM解析するジャンル（設定`cm.genres`）に当たらない番組も積まない。上書きの近い順に積み、優先度も
 *   上書きまでの残りで決める。突き合わせのたびに呼ぶので、ロゴを使い始めたとき（さかのぼり）とロゴを替えたとき
 *   （探し直し）も同じ流れで積まれる。前の手順（`cm_analyses.method_version`が`CM_METHOD_VERSION`より小さい）で調べ終えた
 *   番組も、DRが残っていれば同じ行のattemptを進めて調べ直す（DRが消えた番組は前の結果のまま）
 * - 片づけ（{@link sweepCmAnalyses}）：待っている行のうち、DRが上書きされたもの・局がロゴを使うのをやめたものは、ジョブを
 *   取り下げて`skipped`にする。通販の番組・CM解析するジャンルから外した番組の待ちは、ジョブを取り下げて行を消す
 *   （対象ではないため。解析し終えた行は残す）。キューからジョブが消えていれば積み直す
 * - 登録：`registry`キューの`register-cm-segments`・`request-cm-detect`・`register-cm-origin`
 *   （{@link handleCmDetectRegistry}）。attemptが古い結果は捨てる
 *
 * キューは`cm-detect`（ペイロードは`@mirune/shared/queue`の`cmDetectPayloadSchema`）と`cm-origin`（`cmOriginPayloadSchema`）。
 * ジョブのIDは解析とattemptで決まるので、二重には積まれない。
 *
 * 検出のキーは録画のID（`recordings.id`）。全録の記録の番号（recorder・recordId）は、ジョブの中では「どこから読むか」としてのみ渡す。
 *
 * @see docs/design/cm-detection.md §4.5
 * @see docs/design/cm-detection.md §4.7
 * @see docs/design/cm-detection.md §4.10
 * @see docs/design/cm-detection.md §9
 * @see docs/design/program-identity.md §4.3
 * @module
 */
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import {
  channels,
  cmAnalyses,
  cmLogos,
  encodeProfiles,
  keeps,
  programMedia,
  programs,
  qualityRules,
  readCmGenres,
  readSetting,
  recordings,
} from '@mirune/shared/db';
import {
  CM_COPY_UNREADABLE_ERROR,
  CM_DETECT_SHARED_PRIORITY,
  CM_LOGO_MISMATCH_RULES,
  CM_METHOD_VERSION,
  CM_SOURCE_ORPHAN_GRACE_MS,
  cmSourceRecordSchema,
  decideConversion,
  isStoreTarget,
  cmSegmentsRejection,
  isCmDetectionTarget,
  isShoppingProgram,
  judgeCmLogoMismatch,
  parseProgramGenres,
} from '@mirune/shared/domain';
import {
  type CmDetectPayload,
  type RegistryPayload,
  cmCheckSchema,
  cmDetectPayloadSchema,
  cmOriginPayloadSchema,
  jobIds,
  redisKeys,
} from '@mirune/shared/queue';
import type { Deps } from './deps';
import { raiseNotification } from './notify';
import { cmLogoMismatchMessage } from './notify-messages';
import { programGenres } from './rules';
import { enqueueThumbnailRedoQuietly } from './thumbnail-redo';

/** 上書きまでの残りがこれより短い番組は積まない（取り出している間に消える） */
const OVERWRITE_MARGIN_MS = 30 * 60_000;
/** BullMQの優先度の上限（2^21 − 1） */
const PRIORITY_MAX = 2_097_151;

/** registryの、CM検出に関するペイロード */
type CmDetectRegistryPayload = Extract<
  RegistryPayload,
  { kind: 'register-cm-segments' | 'request-cm-detect' | 'register-cm-origin' }
>;

/** registryのペイロードのうち、CM検出が扱う`kind` */
export const cmDetectRegistryKinds = new Set<string>([
  'register-cm-segments',
  'request-cm-detect',
  'register-cm-origin',
]);

/**
 * registryのペイロードがCM検出の登録・依頼かを判定する。
 *
 * @param payload - registryキューのペイロード
 * @returns CM検出の登録・依頼なら`true`
 */
export const isCmDetectRegistryPayload = (
  payload: RegistryPayload,
): payload is CmDetectRegistryPayload => cmDetectRegistryKinds.has(payload.kind);

/**
 * registryのCM検出の登録・依頼を処理する。
 *
 * @param deps - coordinatorの依存
 * @param payload - CM検出に関するregistryのペイロード
 * @returns ジョブの結果を表す文字列（依頼は`queued:<数>`。登録は`registered`・`stale`など）
 */
export async function handleCmDetectRegistry(
  deps: Deps,
  payload: CmDetectRegistryPayload,
): Promise<string> {
  if (payload.kind === 'request-cm-detect') {
    const queued = await enqueueCmDetections(deps, {
      channelId: payload.channelId,
      force: payload.force,
    });
    return `queued:${queued}`;
  }
  if (payload.kind === 'register-cm-origin') return registerCmOrigin(deps, payload);
  return registerCmSegments(deps, payload);
}

/**
 * CM検出の優先度（小さいほど先）を求める。上書きまでの残り（分）で決め、分からなければ最後にする。
 * 変換が録画データを残した番組（`sharedSource`）は、`CM_DETECT_SHARED_PRIORITY`（6時間）より後ろにしない。
 * 上書きまで6時間を切った番組の後ろ、ほかの番組の前にする（DRを失う番組を先にし、そのつぎに残した録画データを長く置かない）。
 *
 * @param overwriteAtMs - DRが読めなくなる見込みの時刻（UNIXミリ秒）。分からなければ`null`
 * @param nowMs - 現在時刻（UNIXミリ秒）
 * @param sharedSource - 変換が録画データを残した番組か
 * @returns BullMQの優先度
 * @see docs/design/cm-detection.md §4.22
 */
export function cmDetectPriority(
  overwriteAtMs: number | null,
  nowMs: number,
  sharedSource = false,
): number {
  const base =
    overwriteAtMs === null
      ? PRIORITY_MAX
      : Math.max(1, Math.min(PRIORITY_MAX, Math.floor((overwriteAtMs - nowMs) / 60_000)));
  return sharedSource ? Math.min(base, CM_DETECT_SHARED_PRIORITY) : base;
}

/** 変換の行の、まだ終わっていない状態（registry.tsのIN_PROGRESSと同じ） */
const CONVERT_IN_PROGRESS = ['queued', 'extracting', 'encoding', 'verifying'] as const;

/**
 * DRが読めなくなる見込みの時刻を求める。全録中の記録は上書きされる見込み、全録から外した局のリングは削除する時期になる。
 * 「残す」でコピーした放送画質（`copied`）は、上書きされる見込みを見ない（コピーは上書きされない。古い見込みが残っている）
 * ので、なしにする（コピーの削除は`deletedAt`で見る）。予約で録ったDR（`recorded`）も、上書きされないので、なしにする
 * （消えるのは、変換済みができたあとの自動削除か手動の削除。`deletedAt`で見る）。
 *
 * @param media - 放送画質の行
 * @returns 読めなくなる見込みの時刻。なければ`null`
 */
function deadlineOf(
  media: Pick<MediaRow, 'status' | 'estimatedOverwriteAt' | 'expiresAt'>,
): Date | null {
  if (media.status === 'copied' || media.status === 'recorded') return null;
  return media.status === 'detached' ? media.expiresAt : media.estimatedOverwriteAt;
}

/**
 * 検出の対象にできる放送画質の状態。全録から外した局のリング（`detached`）は、リングを直接読む。
 * 予約で録ったDR（`recorded`）は、保存先のファイルを読む。
 *
 * @see docs/design/cm-detection.md §4.24
 * @see docs/design/cm-detection.md §4.27
 */
const DETECTABLE_STATUSES = ['available', 'copied', 'detached', 'recorded'] as const;

/** `cm_analyses`の1行 */
type AnalysisRow = typeof cmAnalyses.$inferSelect;
/** `cm_logos`の1行 */
type LogoRow = typeof cmLogos.$inferSelect;
/** `program_media`の1行 */
type MediaRow = typeof programMedia.$inferSelect;
/** `recordings`の1行 */
type RecordingRow = typeof recordings.$inferSelect;
/** `channels`の1行 */
type ChannelRow = typeof channels.$inferSelect;

/**
 * 局ごとの使用中のロゴを読む。使い始めの新しい順に並べる。
 *
 * @param deps - DB
 * @param channelId - 局のID。`null`なら全局
 * @returns 局のIDごとの使用中のロゴ
 */
async function activeLogosByChannel(
  deps: Pick<Deps, 'db'>,
  channelId: number | null,
): Promise<Map<number, LogoRow[]>> {
  const rows = await deps.db
    .select()
    .from(cmLogos)
    .where(
      and(
        eq(cmLogos.status, 'active'),
        isNotNull(cmLogos.lgdSha256),
        channelId === null ? undefined : eq(cmLogos.channelId, channelId),
      ),
    )
    .orderBy(desc(cmLogos.activatedAt), desc(cmLogos.id));
  const map = new Map<number, LogoRow[]>();
  for (const row of rows) map.set(row.channelId, [...(map.get(row.channelId) ?? []), row]);
  return map;
}

/**
 * cm-detectのペイロードを組み立てる。
 *
 * @param deps - coordinatorの依存
 * @param analysis - 解析の行（IDとattempt）
 * @param media - 読む放送画質の行
 * @param recording - 録画の行（全録の記録のrecorderとrecordId）
 * @param channel - 局
 * @param logo - 使用中のロゴ
 * @param converted - 同じ録画の変換済みの行
 * @param convertMediaId - 同じ記録の、まだ終わっていない変換の行のID
 * @returns ペイロード。読む元がない、またはロゴのデータが足りないときは`null`
 */
function buildPayload(
  deps: Deps,
  analysis: Pick<AnalysisRow, 'id' | 'attempt'>,
  media: MediaRow,
  recording: Pick<RecordingRow, 'mirakcRecorder' | 'mirakcRecordId'>,
  channel: ChannelRow,
  logo: LogoRow,
  converted: MediaRow | undefined,
  /** 同じ記録の、まだ終わっていない変換の行（docs/design/cm-detection.md §4.22） */
  convertMediaId?: number,
): CmDetectPayload | null {
  // 読む元：予約で録ったDRはファイル、それ以外は全録の記録（記録の番号がなければ積めない）
  const fromFile = media.status === 'recorded';
  if (
    (fromFile
      ? media.path === null
      : recording.mirakcRecorder === null || recording.mirakcRecordId === null) ||
    logo.lgdSha256 === null ||
    logo.frameWidth === null ||
    logo.frameHeight === null
  ) {
    return null;
  }
  return cmDetectPayloadSchema.parse({
    analysisId: analysis.id,
    attempt: analysis.attempt,
    recordingId: media.recordingId,
    ...(fromFile || recording.mirakcRecorder === null || recording.mirakcRecordId === null
      ? {}
      : { recorder: recording.mirakcRecorder, recordId: recording.mirakcRecordId }),
    ...(fromFile && media.path !== null ? { file: { path: media.path } } : {}),
    programId: media.programId,
    channelId: channel.id,
    serviceId: channel.serviceId,
    mirakcABaseUrl: deps.mirakcABaseUrl,
    expectedSizeBytes: media.sizeBytes ?? 0,
    expectedDurationMs: media.durationMs ?? 0,
    overwriteAtMs: deadlineOf(media)?.getTime() ?? null,
    // 全録から外した局のリングは、mirakcが知らないので、リングを直接読む
    ...(media.status === 'detached' && media.path !== null && media.dataPath !== null
      ? { ring: { tsFile: media.path, dataFile: media.dataPath } }
      : {}),
    // 「残す」でコピーした放送画質：記録が読めないとき（上書きされた、全録から外した）にコピーのファイルを読む（docs/design/cm-detection.md §4.26）
    ...(media.status === 'copied' && media.path !== null ? { archive: { path: media.path } } : {}),
    logo: {
      id: logo.id,
      sha256: logo.lgdSha256,
      frameWidth: logo.frameWidth,
      frameHeight: logo.frameHeight,
    },
    ...(converted?.path != null && converted.playOriginPts === null
      ? { converted: { mediaId: converted.id, path: converted.path } }
      : {}),
    // 予約で録ったDRは、変換が録画データを残さない（ファイルがそのまま残る）ので、変換を待たない
    ...(convertMediaId === undefined || fromFile ? {} : { convertMediaId }),
  });
}

/**
 * 変換がその録画の録画データを残しているかを調べる（Redisの記録）。
 *
 * @param deps - coordinatorの依存
 * @param recordingId - 録画のID
 * @returns 残していれば`true`
 */
async function hasSharedSource(deps: Deps, recordingId: number | undefined): Promise<boolean> {
  if (recordingId === undefined) return false;
  return (await deps.redis.exists(redisKeys.cmSource(recordingId)).catch(() => 0)) > 0;
}

/**
 * cm-detectキューにジョブを積む。優先度は上書きまでの残りで決める。
 *
 * @param deps - coordinatorの依存
 * @param payload - 積むペイロード
 */
async function addJob(deps: Deps, payload: CmDetectPayload): Promise<void> {
  const shared = await hasSharedSource(deps, payload.recordingId);
  await deps.queues.cmDetect.add('cm-detect', payload, {
    jobId: jobIds.cmDetect(payload.analysisId, payload.attempt),
    priority: cmDetectPriority(payload.overwriteAtMs, deps.now().getTime(), shared),
  });
}

/**
 * 同じ録画の、まだ終わっていない変換の行を探す。変換が終わるまで検出を待たせ、変換がコピーした録画データを使うため。
 *
 * @param deps - coordinatorの依存
 * @param recordingIds - 録画のID
 * @returns 録画のIDごとの、変換の行のID
 */
async function pendingConvertsOf(deps: Deps, recordingIds: number[]) {
  if (recordingIds.length === 0) return new Map<number, number>();
  const rows = await deps.db
    .select({ id: programMedia.id, recordingId: programMedia.recordingId })
    .from(programMedia)
    .where(
      and(
        eq(programMedia.kind, 'converted'),
        inArray(programMedia.status, [...CONVERT_IN_PROGRESS]),
        isNull(programMedia.deletedAt),
        inArray(programMedia.recordingId, recordingIds),
      ),
    );
  return new Map(rows.map((row) => [row.recordingId, row.id]));
}

/**
 * 同じ録画の変換済みの行を探す。再生の原点がまだなければ、検出のついでに読む。
 *
 * @param deps - coordinatorの依存
 * @param recordingIds - 録画のID
 * @returns 録画のIDごとの、変換済みの行
 */
async function convertedOf(deps: Deps, recordingIds: number[]) {
  if (recordingIds.length === 0) return new Map<number, MediaRow>();
  const rows = await deps.db
    .select()
    .from(programMedia)
    .where(
      and(
        eq(programMedia.kind, 'converted'),
        eq(programMedia.status, 'ready'),
        isNull(programMedia.deletedAt),
        inArray(programMedia.recordingId, recordingIds),
      ),
    );
  return new Map(rows.map((row) => [row.recordingId, row]));
}

/**
 * 対象の番組を積む。`force`なら、使用中のロゴでもう調べた番組も探し直す（管理コマンド`cm redetect`）。
 *
 * @param deps - coordinatorの依存
 * @param options - 対象の局と、調べ終えた番組も探し直すか
 * @returns 積んだ番組の数
 */
export async function enqueueCmDetections(
  deps: Deps,
  options: { channelId?: number | null; force?: boolean } = {},
): Promise<number> {
  const { db, log } = deps;
  const logosByChannel = await activeLogosByChannel(deps, options.channelId ?? null);
  if (logosByChannel.size === 0) return 0;
  const cmGenres = await readCmGenres(db);
  const now = deps.now();
  const [rules, profiles, channelRows] = await Promise.all([
    db.select().from(qualityRules).where(eq(qualityRules.enabled, true)),
    db.select().from(encodeProfiles).orderBy(asc(encodeProfiles.sortOrder)),
    db
      .select()
      .from(channels)
      // 「CM解析する」をオフにした局は積まない（ロゴは残る。docs/design/cm-detection.md §4.23）
      .where(and(inArray(channels.id, [...logosByChannel.keys()]), eq(channels.cmDetection, true))),
  ]);

  let queued = 0;
  for (const channel of channelRows) {
    const logos = logosByChannel.get(channel.id) ?? [];
    if (logos.length === 0) continue;
    const activeIds = logos.map((logo) => logo.id);
    // DRが残り、録画が終わった番組。上書きの近い順（さかのぼりは上書きの近いものから）
    const candidates = await db
      .select({
        media: programMedia,
        recording: recordings,
        program: programs,
        kept: keeps.programId,
      })
      .from(programMedia)
      .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
      .innerJoin(programs, eq(programMedia.programId, programs.id))
      .leftJoin(keeps, eq(keeps.programId, programs.id))
      .where(
        and(
          eq(programs.channelId, channel.id),
          eq(programMedia.kind, 'broadcast'),
          inArray(programMedia.status, [...DETECTABLE_STATUSES]),
          isNull(programMedia.deletedAt),
          // 読む元は、全録の記録か、予約で録ったDRのファイル（docs/design/cm-detection.md §4.27）
          or(
            eq(programMedia.status, 'recorded'),
            and(isNotNull(recordings.mirakcRecorder), isNotNull(recordings.mirakcRecordId)),
          ),
          lt(programMedia.recordedTo, now),
          or(
            // 予約で録ったDR：ファイルがある間はいつでも読める（上書きされない）
            and(eq(programMedia.status, 'recorded'), isNotNull(programMedia.path)),
            // 「残す」でコピーした放送画質：コピーのファイルがある間はいつでも読める（上書きの見込みは見ない）
            and(eq(programMedia.status, 'copied'), isNotNull(programMedia.path)),
            and(
              eq(programMedia.status, 'available'),
              or(
                isNull(programMedia.estimatedOverwriteAt),
                gt(
                  programMedia.estimatedOverwriteAt,
                  new Date(now.getTime() + OVERWRITE_MARGIN_MS),
                ),
              ),
            ),
            // 全録から外した局のリング：削除する時期までに余裕があるもの（stale な上書きの見込みは見ない）
            and(
              eq(programMedia.status, 'detached'),
              isNotNull(programMedia.path),
              isNotNull(programMedia.dataPath),
              gt(programMedia.expiresAt, new Date(now.getTime() + OVERWRITE_MARGIN_MS)),
            ),
          ),
        ),
      )
      .orderBy(
        sql`case when ${programMedia.status} = 'detached' then ${programMedia.expiresAt} when ${programMedia.status} = 'copied' then null else ${programMedia.estimatedOverwriteAt} end asc nulls last`,
        asc(programMedia.id),
      );
    if (candidates.length === 0) continue;

    const recordingIds = candidates.map(({ media }) => media.recordingId);
    const existing = await db
      .select()
      .from(cmAnalyses)
      .where(inArray(cmAnalyses.recordingId, recordingIds));
    const storeMode = await readSetting(db, 'store.mode');
    const convertedByRecording = await convertedOf(deps, recordingIds);
    const pendingByRecording = await pendingConvertsOf(deps, recordingIds);

    for (const { media, recording, program, kept } of candidates) {
      const recordingId = media.recordingId;
      const decision = decideConversion({
        program: {
          name: program.name,
          description: program.description,
          startAt: program.startAt,
          endAt: program.endAt,
          genres: programGenres(program.genres),
          searchText: program.searchText,
        },
        channel: {
          id: channel.id,
          keepHoursMask: channel.keepHoursMask,
          quality: channel.quality,
          defaultProfileId: channel.defaultProfileId,
        },
        recordDurationMs: media.durationMs ?? 0,
        rules,
        profiles,
        // 予約で録ったDRは、時間帯に関わらず変換する（予約は録って見たい意思表示。queueReservationConvertと同じ）
        kept: kept !== null || media.status === 'recorded',
        storeMode,
      });
      // DRのまま残す番組（dr_store）も対象。変換の行がないので、変換との共用は待たない
      if (!isStoreTarget(decision)) continue;
      // 通販の番組と、CM解析するジャンルから外した番組は積まない（docs/design/cm-detection.md §4.20、§4.23）
      if (!isCmDetectionTarget(parseProgramGenres(program.genres), cmGenres)) continue;

      const rows = existing.filter((row) => row.recordingId === recordingId);
      // 使用中のロゴでの行（大きさが違って調べられなかったものは、同じ局の別の大きさのロゴで試す）
      const live = rows.filter(
        (row) =>
          activeIds.includes(row.logoId) &&
          !(row.status === 'skipped' && row.skipReason === 'size_mismatch'),
      );
      const converted = convertedByRecording.get(recordingId);
      const pendingConvert = pendingByRecording.get(recordingId);
      if (live.length > 0) {
        // 調べ直す行：forceならすべて、そうでなければ前の手順（method_version）で調べ終えたもの。待ち・実行中のものは、
        // 今の手順で動くか、結果を登録するときに今のバージョンになる
        const redo =
          options.force === true
            ? live
            : live.filter(
                (row) =>
                  (row.methodVersion < CM_METHOD_VERSION && row.status !== 'running') ||
                  // 全録から外す前に「上書きされた」と取り下げた行（片づけが書いたもの。errorが空）は、リングを直接読んで
                  // 調べ直す。リングを読んで記録がなかった行（errorがある）は繰り返さない
                  (media.status === 'detached' &&
                    row.status === 'skipped' &&
                    row.skipReason === 'overwritten' &&
                    row.error === null) ||
                  // 「残す」でコピーした放送画質：記録が読めず「上書きされた」と取り下げた・終えた行は、コピーのファイルを
                  // 読んで調べ直す（docs/design/cm-detection.md §4.26）。コピーも読めなかった行（errorがCM_COPY_UNREADABLE_ERROR）は繰り返さない
                  (media.status === 'copied' &&
                    row.status === 'skipped' &&
                    row.skipReason === 'overwritten' &&
                    row.error !== CM_COPY_UNREADABLE_ERROR),
              );
        for (const row of redo) {
          if (row.status === 'queued') continue;
          const logo = logos.find((l) => l.id === row.logoId);
          if (logo === undefined) continue;
          const [reset] = await db
            .update(cmAnalyses)
            .set({
              status: 'queued',
              skipReason: null,
              attempt: row.attempt + 1,
              methodVersion: CM_METHOD_VERSION,
              originPts: null,
              segments: null,
              matchRate: null,
              metrics: null,
              error: null,
              startedAt: null,
              finishedAt: null,
            })
            .where(and(eq(cmAnalyses.id, row.id), eq(cmAnalyses.attempt, row.attempt)))
            .returning();
          if (reset === undefined) continue;
          const payload = buildPayload(
            deps,
            reset,
            media,
            recording,
            channel,
            logo,
            converted,
            pendingConvert,
          );
          if (payload === null) continue;
          await addJob(deps, payload);
          queued += 1;
          if (options.force !== true) {
            log.info(
              { analysisId: row.id, from: row.methodVersion, to: CM_METHOD_VERSION },
              '前の手順で調べた番組を、今の手順で調べ直す',
            );
          }
        }
        continue;
      }
      const tried = new Set(rows.map((row) => row.logoId));
      const logo = logos.find((l) => !tried.has(l.id));
      if (logo === undefined) continue;
      const [row] = await db
        .insert(cmAnalyses)
        .values({
          recordingId,
          logoId: logo.id,
          status: 'queued',
          methodVersion: CM_METHOD_VERSION,
        })
        .onConflictDoNothing()
        .returning();
      if (row === undefined) continue;
      const payload = buildPayload(
        deps,
        row,
        media,
        recording,
        channel,
        logo,
        converted,
        pendingConvert,
      );
      if (payload === null) continue;
      try {
        await addJob(deps, payload);
        queued += 1;
      } catch (error) {
        // 行はqueuedのまま残るので、次の片づけが積み直す
        log.error({ err: error, analysisId: row.id }, 'CMの位置を調べるジョブを積めなかった');
      }
    }
  }
  if (queued > 0)
    log.info({ queued, force: options.force === true }, 'CMの位置を調べる番組を積んだ');
  return queued;
}

/**
 * 待っている行を片づける。DRが上書きされた（消えた）もの、局がそのロゴを使うのをやめたものは、ジョブを取り下げて
 * `skipped`にする。キューにジョブがない待ちの行は積み直す。使用中のロゴのデータがRedisになければ置き直す。
 *
 * @param deps - coordinatorの依存
 * @returns 取り下げた行と、積み直した行の数
 */
export async function sweepCmAnalyses(deps: Deps): Promise<{ skipped: number; requeued: number }> {
  const { db, log } = deps;
  const cmGenres = await readCmGenres(db);
  const waiting = await db
    .select({
      analysis: cmAnalyses,
      logo: cmLogos,
      media: programMedia,
      recording: recordings,
      channel: channels,
      genres: programs.genres,
    })
    .from(cmAnalyses)
    .innerJoin(recordings, eq(recordings.id, cmAnalyses.recordingId))
    .innerJoin(cmLogos, eq(cmAnalyses.logoId, cmLogos.id))
    .innerJoin(channels, eq(cmLogos.channelId, channels.id))
    .leftJoin(
      programMedia,
      and(eq(programMedia.kind, 'broadcast'), eq(programMedia.recordingId, cmAnalyses.recordingId)),
    )
    .leftJoin(programs, eq(programMedia.programId, programs.id))
    .where(inArray(cmAnalyses.status, ['queued', 'running']));
  let skipped = 0;
  let requeued = 0;
  const now = deps.now();
  let dropped = 0;
  for (const { analysis, logo, media, recording, channel, genres } of waiting) {
    // 放送画質の行が消えていることもある（左外部結合）
    // 全録から外した局のリング（detached）は、削除する時期までは読めるので、消えたものとして取り下げない
    const deadline = media === null ? null : deadlineOf(media);
    const gone =
      media?.deletedAt !== null ||
      !(DETECTABLE_STATUSES as readonly string[]).includes(media.status) ||
      (media.status === 'copied' && media.path === null) ||
      (media.status === 'recorded' && media.path === null) ||
      (deadline !== null && deadline.getTime() - now.getTime() < OVERWRITE_MARGIN_MS);
    const retired = logo.status !== 'active';
    const jobId = jobIds.cmDetect(analysis.id, analysis.attempt);
    if (
      !gone &&
      !retired &&
      (!channel.cmDetection || !isCmDetectionTarget(parseProgramGenres(genres), cmGenres))
    ) {
      // 通販の番組、CM解析するジャンルから外した番組、「CM解析する」をオフにした局の番組（docs/design/cm-detection.md §4.20、§4.23）。行ごと消し、
      // 番組の詳細にも「CM解析の順番待ちです」を出さない
      const job = await deps.queues.cmDetect.getJob(jobId);
      if ((await job?.getState()) === 'active') continue;
      await job?.remove().catch(() => undefined);
      await db
        .delete(cmAnalyses)
        .where(
          and(
            eq(cmAnalyses.id, analysis.id),
            eq(cmAnalyses.attempt, analysis.attempt),
            eq(cmAnalyses.status, 'queued'),
          ),
        );
      dropped += 1;
      continue;
    }
    if (gone || retired) {
      const job = await deps.queues.cmDetect.getJob(jobId);
      if ((await job?.getState()) === 'active') continue; // 動いているものは結果を待つ
      await job?.remove().catch(() => undefined);
      await db
        .update(cmAnalyses)
        .set({
          status: 'skipped',
          skipReason: retired ? 'logo_retired' : 'overwritten',
          finishedAt: now,
        })
        .where(and(eq(cmAnalyses.id, analysis.id), eq(cmAnalyses.attempt, analysis.attempt)));
      skipped += 1;
      continue;
    }
    if ((await deps.queues.cmDetect.getJob(jobId)) !== undefined) continue;
    const payload = buildPayload(deps, analysis, media, recording, channel, logo, undefined);
    if (payload === null) continue;
    await addJob(deps, payload);
    requeued += 1;
  }

  // 使用中のロゴのデータ（encoderが読む）。Redisが入れ替わっても、次の突き合わせで戻る
  const active = await db
    .select({ id: cmLogos.id, lgd: cmLogos.lgd })
    .from(cmLogos)
    .where(eq(cmLogos.status, 'active'));
  for (const row of active) {
    if (row.lgd === null) continue;
    if ((await deps.redis.exists(redisKeys.cmLogoLgd(row.id))) > 0) continue;
    await deps.redis.set(redisKeys.cmLogoLgd(row.id), row.lgd);
  }
  if (skipped > 0 || requeued > 0 || dropped > 0) {
    log.info({ skipped, requeued, dropped }, 'CMの位置を調べる待ちを片づけた');
  }
  // 確かめの結果を登録した番組などの、変換済みの再生の原点を読む
  await enqueueConvertedOrigins(deps).catch((error: unknown) => {
    log.warn({ err: error }, '変換済みの再生の原点を読む仕事を積めなかった');
  });
  return { skipped, requeued };
}

/** 一度に積む、変換済みの再生の原点を読むジョブの数（残りは次の片づけで積む） */
const CONVERTED_ORIGIN_BATCH = 100;

/**
 * 変換済みの再生の原点（`program_media.play_origin_pts`）がまだ空で、その記録のCMのセグメントが使える（`done`）ものに、
 * 原点を読むジョブ（`cm-origin`キュー）を積む。番組ごとの検出は検出のついでに読む（cm-detectの7）が、ロゴを使い始めたときに
 * 確かめの結果をそのまま登録した番組（{@link registerChecksAsAnalyses}）は検出を通らないので、ここで読む。
 * 片づけ（{@link sweepCmAnalyses}）のたびにも呼び、積み損ねや読めなかった分をやり直す。ジョブIDは変換済みの行ごとなので、
 * 同じ行のジョブは重ならない。
 *
 * @param deps - coordinatorの依存
 * @returns 積んだジョブの数
 * @see docs/design/cm-detection.md §4.6
 */
export async function enqueueConvertedOrigins(deps: Deps): Promise<number> {
  const { db, log } = deps;
  const rows = await db
    .selectDistinct({ id: programMedia.id, path: programMedia.path })
    .from(programMedia)
    .innerJoin(cmAnalyses, eq(cmAnalyses.recordingId, programMedia.recordingId))
    .where(
      and(
        eq(programMedia.kind, 'converted'),
        eq(programMedia.status, 'ready'),
        isNull(programMedia.deletedAt),
        isNull(programMedia.playOriginPts),
        isNotNull(programMedia.path),
        eq(cmAnalyses.status, 'done'),
        isNotNull(cmAnalyses.originPts),
      ),
    )
    .orderBy(asc(programMedia.id))
    .limit(CONVERTED_ORIGIN_BATCH);
  let queued = 0;
  for (const row of rows) {
    if (!row.path?.startsWith('/')) continue;
    try {
      const payload = cmOriginPayloadSchema.parse({
        kind: 'converted-origin',
        mediaId: row.id,
        path: row.path,
      });
      await deps.queues.cmOrigin.add(payload.kind, payload, { jobId: jobIds.cmOrigin(row.id) });
      queued += 1;
    } catch (error) {
      log.warn({ err: error, mediaId: row.id }, '変換済みの再生の原点を読む仕事を積めなかった');
    }
  }
  if (queued > 0) log.debug({ queued }, '変換済みの再生の原点を読む仕事を積んだ');
  return queued;
}

/**
 * 変換済みの再生の原点を登録する。まだ空のときのみ。`register-converted`や検出のついでに入っていれば何もしない。
 *
 * @param deps - coordinatorの依存
 * @param payload - `register-cm-origin`のペイロード
 * @returns 登録したら`registered`、すでにあれば`stale`
 */
async function registerCmOrigin(
  deps: Deps,
  payload: Extract<CmDetectRegistryPayload, { kind: 'register-cm-origin' }>,
): Promise<string> {
  const updated = await deps.db
    .update(programMedia)
    .set({ playOriginPts: payload.playOriginPts })
    .where(
      and(
        eq(programMedia.id, payload.mediaId),
        eq(programMedia.kind, 'converted'),
        isNull(programMedia.playOriginPts),
      ),
    )
    .returning({ id: programMedia.id });
  return updated.length > 0 ? 'registered' : 'stale';
}

/**
 * 突き合わせのたびに呼ぶ。片づけてから積み、要らなくなった録画データの記録を消す。
 *
 * @param deps - coordinatorの依存
 */
export async function syncCmDetections(deps: Deps): Promise<void> {
  await sweepCmAnalyses(deps);
  await enqueueCmDetections(deps);
  await releaseCmSources(deps).catch((error: unknown) => {
    deps.log.warn({ err: error }, '残した録画データの記録を片づけられなかった');
  });
}

/**
 * 変換が録画データを残したとき（`register-converted`のあと）に呼ぶ。その局の検出を積み（まだ行がなければ）、
 * その記録の待っている検出を前に出す（変換を待って後に回っていればすぐ動かし、優先度を`CM_DETECT_SHARED_PRIORITY`にする）。
 *
 * @param deps - coordinatorの依存
 * @param source - 録画データを残した記録（録画のID。古いencoderは送らない）
 * @returns 前に出した検出の数
 * @see docs/design/cm-detection.md §4.22
 */
export async function onCmSourceKept(
  deps: Deps,
  source: { recordingId?: number | undefined; recorder: string; recordId: number },
): Promise<number> {
  // 古いencoderは録画のIDを送らない：記録の番号から録画を引く
  const recordingId =
    source.recordingId ??
    (
      await deps.db
        .select({ id: recordings.id })
        .from(recordings)
        .where(
          and(
            eq(recordings.mirakcRecorder, source.recorder),
            eq(recordings.mirakcRecordId, source.recordId),
          ),
        )
    )[0]?.id;
  if (recordingId === undefined) return 0;
  const [media] = await deps.db
    .select({ channelId: programs.channelId, overwriteAt: programMedia.estimatedOverwriteAt })
    .from(programMedia)
    .innerJoin(programs, eq(programMedia.programId, programs.id))
    .where(and(eq(programMedia.kind, 'broadcast'), eq(programMedia.recordingId, recordingId)));
  if (media === undefined) return 0;
  await enqueueCmDetections(deps, { channelId: media.channelId });
  const rows = await deps.db
    .select({ id: cmAnalyses.id, attempt: cmAnalyses.attempt })
    .from(cmAnalyses)
    .where(and(eq(cmAnalyses.recordingId, recordingId), eq(cmAnalyses.status, 'queued')));
  const priority = cmDetectPriority(
    media.overwriteAt?.getTime() ?? null,
    deps.now().getTime(),
    true,
  );
  let bumped = 0;
  for (const row of rows) {
    const job = await deps.queues.cmDetect.getJob(jobIds.cmDetect(row.id, row.attempt));
    if (job === undefined) continue;
    try {
      const state = await job.getState();
      if (state === 'delayed') await job.promote();
      if (['delayed', 'waiting', 'prioritized'].includes(state)) {
        await job.changePriority({ priority });
        bumped += 1;
      }
    } catch (error) {
      // 動き出した・終わったなど。次の突き合わせでも困らない
      deps.log.debug({ err: error, analysisId: row.id }, 'CMの位置を調べる番組を前に出せなかった');
    }
  }
  if (bumped > 0) {
    deps.log.info(
      { recordingId, bumped },
      '変換が録画データを残した番組の、CMの位置を調べる順番を前に出した',
    );
  }
  return bumped;
}

/**
 * 残した録画データの記録（Redis）のうち、待っている検出（`queued`）がない記録のものを消す。持ち主のマシンの
 * 片づけが、記録の消えたファイルを消す（ファイルは持ち主のマシンにしかないので、coordinatorは触らない）。
 * 残してすぐのもの（`CM_SOURCE_ORPHAN_GRACE_MS`以内）は、検出の行ができる前かもしれないので消さない。
 *
 * @param deps - coordinatorの依存
 * @returns 消した記録の数
 * @see docs/design/cm-detection.md §4.22
 */
export async function releaseCmSources(deps: Deps): Promise<number> {
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [next, batch] = await deps.redis.scan(
      cursor,
      'MATCH',
      redisKeys.cmSourcePattern,
      'COUNT',
      200,
    );
    cursor = next;
    keys.push(...batch);
  } while (cursor !== '0');
  if (keys.length === 0) return 0;
  const nowMs = deps.now().getTime();
  let released = 0;
  for (const key of keys) {
    const raw = await deps.redis.get(key);
    if (raw === null) continue;
    let record;
    try {
      const parsed = cmSourceRecordSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        await deps.redis.del(key);
        continue;
      }
      record = parsed.data;
    } catch {
      await deps.redis.del(key);
      continue;
    }
    if (nowMs - record.keptAtMs < CM_SOURCE_ORPHAN_GRACE_MS) continue;
    const [waiting] = await deps.db
      .select({ id: cmAnalyses.id })
      .from(cmAnalyses)
      .where(
        and(
          eq(cmAnalyses.recordingId, record.recordingId),
          inArray(cmAnalyses.status, ['queued', 'running']),
        ),
      )
      .limit(1);
    if (waiting !== undefined) continue;
    await deps.redis.del(key);
    released += 1;
    deps.log.info(
      { recordingId: record.recordingId, worker: record.worker },
      'CMの位置を調べる番組がないので、残した録画データを要らないとした',
    );
  }
  return released;
}

/**
 * CM検出の結果を登録する。行がない、attemptが違う、待ちでない結果は捨てる。
 *
 * @param deps - coordinatorの依存
 * @param payload - `register-cm-segments`のペイロード
 * @returns 登録の結果（`registered`、`stale`、`missing`など）
 */
async function registerCmSegments(
  deps: Deps,
  payload: Extract<CmDetectRegistryPayload, { kind: 'register-cm-segments' }>,
): Promise<string> {
  const { db } = deps;
  const outcome = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(cmAnalyses)
      .where(eq(cmAnalyses.id, payload.analysisId))
      .for('update');
    if (row === undefined) return 'missing';
    if (row.attempt !== payload.attempt || !['queued', 'running'].includes(row.status)) {
      return 'stale';
    }
    const status =
      payload.outcome === 'done' ? 'done' : payload.outcome === 'skipped' ? 'skipped' : 'failed';
    await tx
      .update(cmAnalyses)
      .set({
        status,
        skipReason: payload.outcome === 'skipped' ? (payload.skipReason ?? null) : null,
        source: 'broadcast',
        methodVersion: CM_METHOD_VERSION,
        originPts: payload.originPts,
        segments: payload.segments,
        matchRate: payload.matchRate,
        metrics: { ...payload.metrics, durationMs: payload.durationMs },
        error: payload.error ?? null,
        startedAt: new Date(payload.startedAtMs),
        finishedAt: new Date(payload.finishedAtMs),
      })
      .where(eq(cmAnalyses.id, row.id));
    // 再生の原点（docs/design/cm-detection.md §4.6）：DRは解析した実体そのもの、変換済みはffprobeで読んだもの。
    // 録画のIDは行のもの（結果の取り違えを避けるため、ペイロードの値は使わない）
    if (payload.playOriginPts !== null) {
      await tx
        .update(programMedia)
        .set({ playOriginPts: payload.playOriginPts })
        .where(
          and(eq(programMedia.kind, 'broadcast'), eq(programMedia.recordingId, row.recordingId)),
        );
    }
    if (payload.converted !== undefined) {
      await tx
        .update(programMedia)
        .set({ playOriginPts: payload.converted.playOriginPts })
        .where(
          and(
            eq(programMedia.id, payload.converted.mediaId),
            eq(programMedia.kind, 'converted'),
            isNull(programMedia.playOriginPts),
          ),
        );
    }
    return status;
  });
  if (outcome === 'missing' || outcome === 'stale') return outcome;
  deps.log.info(
    {
      analysisId: payload.analysisId,
      outcome: payload.outcome,
      skipReason: payload.skipReason,
      matchRate: payload.matchRate,
      segments: payload.segments.length,
      error: payload.error,
    },
    'CMの位置を登録した',
  );
  if (payload.matchRate !== null) await updateLogoMismatch(deps, payload.logoId);
  // 変換が先に済んでいた番組は、CMを避けた位置でサムネイルを取り直す（thumbnails.md §3）
  if (outcome === 'done') {
    const [row] = await db
      .select({ recordingId: cmAnalyses.recordingId })
      .from(cmAnalyses)
      .where(eq(cmAnalyses.id, payload.analysisId));
    if (row !== undefined) {
      const mediaRows = await db
        .select({ id: programMedia.id })
        .from(programMedia)
        .where(
          and(eq(programMedia.kind, 'converted'), eq(programMedia.recordingId, row.recordingId)),
        );
      for (const media of mediaRows) {
        await enqueueThumbnailRedoQuietly(deps, { mediaId: media.id, requireCm: true });
      }
    }
  }
  return outcome;
}

/**
 * ロゴが合わなくなった疑いを判定する。20分以上の番組で、続けて3本の一致率が50 %未満なら`mismatch_since`を付け、画面に出し、
 * Discordに1回知らせる。いちばん新しい1本で戻れば外す。
 *
 * @param deps - coordinatorの依存
 * @param logoId - ロゴのID
 * @returns 判定の結果。材料が足りなければ`unknown`
 * @see docs/design/cm-detection.md §4.10
 * @see docs/design/cm-detection.md §9
 */
export async function updateLogoMismatch(
  deps: Deps,
  logoId: number,
): Promise<'mismatch' | 'ok' | 'unknown'> {
  const { db } = deps;
  const rows = await db
    .select({ rate: cmAnalyses.matchRate, genres: programs.genres })
    .from(cmAnalyses)
    .innerJoin(
      programMedia,
      and(eq(programMedia.kind, 'broadcast'), eq(programMedia.recordingId, cmAnalyses.recordingId)),
    )
    .innerJoin(programs, eq(programMedia.programId, programs.id))
    .where(
      and(
        eq(cmAnalyses.logoId, logoId),
        isNotNull(cmAnalyses.matchRate),
        inArray(cmAnalyses.status, ['done', 'skipped']),
        gte(programMedia.durationMs, CM_LOGO_MISMATCH_RULES.minDurationMs),
      ),
    )
    .orderBy(desc(programMedia.recordedFrom), desc(cmAnalyses.id))
    .limit(CM_LOGO_MISMATCH_RULES.consecutive * 4);
  // 通販の番組はロゴを出さないことが多く、合わなくなった疑いの手がかりにしない（docs/design/cm-detection.md §4.20。前に調べた行が残っていても）
  const recent = rows
    .filter((row) => !isShoppingProgram(parseProgramGenres(row.genres)))
    .slice(0, CM_LOGO_MISMATCH_RULES.consecutive);
  const judgement = judgeCmLogoMismatch(recent.map((row) => row.rate ?? 0));
  if (judgement === 'unknown') return judgement;
  const [logo] = await db
    .select({ logo: cmLogos, channelName: channels.name })
    .from(cmLogos)
    .innerJoin(channels, eq(cmLogos.channelId, channels.id))
    .where(eq(cmLogos.id, logoId));
  if (logo === undefined) return judgement;
  if (judgement === 'ok') {
    if (logo.logo.mismatchSince !== null) {
      await db.update(cmLogos).set({ mismatchSince: null }).where(eq(cmLogos.id, logoId));
      deps.log.info({ logoId }, 'ロゴが合わなくなった疑いを外した');
    }
    return judgement;
  }
  if (logo.logo.mismatchSince !== null || logo.logo.status !== 'active') return judgement;
  await db.update(cmLogos).set({ mismatchSince: deps.now() }).where(eq(cmLogos.id, logoId));
  deps.log.warn({ logoId, rates: recent.map((row) => row.rate) }, 'ロゴが合わなくなった疑いがある');
  await raiseNotification(deps, {
    kind: 'cm_logo_mismatch',
    severity: 'warning',
    message: cmLogoMismatchMessage(logo.channelName),
    payload: { logoId, channelId: logo.logo.channelId },
    dedupeKey: `cm_logo_mismatch:${logoId}`,
    once: true,
  });
  return judgement;
}

/**
 * ロゴを使い始めたときに、確かめに使った録画の結果を、そのまま`cm_analyses`に登録する（同じ計算をやり直さない）。
 * 安全側の規則は番組ごとの検出と同じ。再生の原点を持つ確かめだけを登録する。手順のバージョンは確かめのもの（ないものは1）
 * を入れ、今より古ければ、番組ごとの検出の投入（{@link enqueueCmDetections}）が調べ直す。
 *
 * @param deps - coordinatorの依存
 * @param logo - 使い始めるロゴ
 * @returns 登録した行の数
 * @see docs/design/cm-detection.md §4.4
 */
export async function registerChecksAsAnalyses(deps: Deps, logo: LogoRow): Promise<number> {
  const parsed = cmCheckSchema.array().safeParse(logo.checks);
  if (!parsed.success) return 0;
  let registered = 0;
  for (const check of parsed.data) {
    if (check.error !== undefined || check.originPts === null || check.playOriginPts == null) {
      continue;
    }
    const segments = check.segments.map(({ startMs, endMs, label }) => ({
      startMs,
      endMs,
      ...(label === undefined ? {} : { label }),
    }));
    const reason = cmSegmentsRejection({
      segments,
      durationMs: check.durationMs,
      matchRate: check.matchRate,
    });
    const now = deps.now();
    // 録画のIDは確かめの記録のもの。古い確かめの記録にはないので、記録の番号から引く
    const recordingId =
      check.recordingId ??
      (check.recorder === undefined || check.recordId === undefined
        ? undefined
        : (
            await deps.db
              .select({ id: recordings.id })
              .from(recordings)
              .where(
                and(
                  eq(recordings.mirakcRecorder, check.recorder),
                  eq(recordings.mirakcRecordId, check.recordId),
                ),
              )
          )[0]?.id);
    if (recordingId === undefined) continue;
    const [row] = await deps.db
      .insert(cmAnalyses)
      .values({
        recordingId,
        logoId: logo.id,
        status: reason === null ? 'done' : 'skipped',
        skipReason: reason,
        // 前の手順の確かめ（セグメントの原点がformat.start_time）は、そのバージョンのまま入れ、番組ごとの検出で調べ直す
        methodVersion: check.methodVersion ?? 1,
        originPts: check.originPts,
        segments,
        matchRate: check.matchRate,
        metrics: { ...check.metrics, durationMs: check.durationMs, fromCheck: true },
        startedAt: now,
        finishedAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: cmAnalyses.id });
    if (row === undefined) continue;
    registered += 1;
    await deps.db
      .update(programMedia)
      .set({ playOriginPts: check.playOriginPts })
      .where(and(eq(programMedia.kind, 'broadcast'), eq(programMedia.recordingId, recordingId)));
  }
  // 変換済みの再生の原点も読む（検出のジョブを通らないため。docs/design/cm-detection.md §4.6）
  if (registered > 0) {
    await enqueueConvertedOrigins(deps).catch((error: unknown) => {
      deps.log.warn({ err: error }, '変換済みの再生の原点を読む仕事を積めなかった');
    });
  }
  return registered;
}
