/**
 * CMスキップのロゴ作りの登録。encoderはDBに書かないので、状態（`cm_logos.status`）を進めるのはここだけである。
 * webと管理コマンドからの依頼（`request-cm-logo`）も受け、DBの行からencoderのペイロードを組んで`cm-logo`キュー
 * （場面の1枚は`cm-logo-frame`キュー）に積む。ペイロードは`@mirune/shared/queue`の`cmLogoPayloadSchema`・`cmLogoFramePayloadSchema`。
 *
 * 状態：`draft` ─scan→ `scanning` ─成功→ `checking` → `ready`（─activate→ `active`、webが行う）。
 * 失敗は`failed`。中止（web）は`scanning`・`checking`から`draft`に戻る。
 *
 * 依頼のたびに`params.attempt`を1つ進め、ペイロードに持たせる。結果の登録は、attemptと状態がいまの行と
 * 合うときだけ行う（中止や選び直しのあとに届いた古い結果を捨てる）。ジョブのIDはロゴ・種類・attemptで決まるので、
 * 同じ依頼は二重には積まれない。確かめ中のまま止まったロゴは{@link sweepStalledCmLogoChecks}と
 * {@link retryLostCmLogoChecks}が、突き合わせのたびに終わらせる・やり直す。
 *
 * @see docs/design/cm-detection.md §4.7
 * @see docs/design/cm-detection.md §4.10
 * @module
 */
import { createHash } from 'node:crypto';
import { and, asc, desc, eq, gte, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { channels, cmLogos, programMedia, programs, recordings, storages } from '@mirune/shared/db';
import {
  CM_LOGO_CHECK_RULES,
  checkSeriesKey,
  isLostOtherCheck,
  judgeCmLogoChecks,
  missingChecksAfterLoss,
  parseProgramGenres,
  rankCheckCandidates,
  ringFilesOf,
  uniformShareOf,
  wantsCheckReplacement,
} from '@mirune/shared/domain';
import {
  type CmCheck,
  type CmCheckRun,
  type CmLogoFailure,
  type CmLogoPayload,
  type CmRecordRef,
  type CmRecordSource,
  type RegistryPayload,
  cmCheckExcludedSchema,
  cmCheckRunSchema,
  cmCheckSchema,
  cmLogoFramePayloadSchema,
  cmLogoPayloadSchema,
  cmScanStatsSchema,
  jobIds,
  redisKeys,
  sameCmRecord,
} from '@mirune/shared/queue';
import { enqueueCmDetections, registerChecksAsAnalyses, sweepCmAnalyses } from './cm-detect';
import type { Deps } from './deps';

/** registryの、ロゴ作りに関するペイロード */
type CmRegistryPayload = Extract<
  RegistryPayload,
  {
    kind:
      | 'request-cm-logo'
      | 'register-cm-frames'
      | 'register-cm-scan'
      | 'register-cm-check'
      | 'register-cm-failed';
  }
>;

/** registryのペイロードのうち、ロゴ作りが扱う`kind` */
export const cmRegistryKinds = new Set<string>([
  'request-cm-logo',
  'register-cm-frames',
  'register-cm-scan',
  'register-cm-check',
  'register-cm-failed',
]);

/**
 * registryのペイロードがロゴ作りの登録・依頼かを判定する。
 *
 * @param payload - registryキューのペイロード
 * @returns ロゴ作りの登録・依頼なら`true`
 */
export const isCmRegistryPayload = (payload: RegistryPayload): payload is CmRegistryPayload =>
  cmRegistryKinds.has(payload.kind);

/** 確かめに使う別の録画の数（`docs/design/cm-detection.md` §4.4） */
export const CM_CHECK_OTHERS = 2;
/** 確かめに使う録画の長さの下限（ミリ秒） */
const CHECK_MIN_DURATION_MS = 20 * 60_000;
/** 上書きが近い録画は確かめに使わない（取り出している間に消える）。残りの下限（ミリ秒） */
const CHECK_OVERWRITE_MARGIN_MS = 30 * 60_000;
/** 確かめの候補として見る録画の数（新しいものから） */
const CHECK_CANDIDATES_MAX = 60;

/** `cm_logos`の1行 */
type LogoRow = typeof cmLogos.$inferSelect;

/**
 * ロゴの行から、依頼のattemptを読む。
 *
 * @param logo - ロゴの行（`params`）
 * @returns attempt。なければ0
 */
const attemptOf = (logo: Pick<LogoRow, 'params'>): number => {
  const value = (logo.params as { attempt?: unknown }).attempt;
  return typeof value === 'number' ? value : 0;
};

/**
 * いまの確かめの回を読む。控えがなければ解析のあとの確かめとみなす。
 *
 * @param logo - ロゴの行（`params`）
 * @returns 確かめの回
 * @see docs/design/cm-detection.md §4.19
 */
export const checkRunOf = (logo: Pick<LogoRow, 'params'>): CmCheckRun => {
  const parsed = cmCheckRunSchema.safeParse((logo.params as { checkRun?: unknown }).checkRun);
  return parsed.success ? parsed.data : { mode: 'initial', replacements: 0 };
};

/**
 * 利用者が入れ替えて外した録画を読む。
 *
 * @param logo - ロゴの行（`params`）
 * @returns 外した録画
 * @see docs/design/cm-detection.md §4.19
 */
const checkExcludedOf = (logo: Pick<LogoRow, 'params'>): CmRecordRef[] => {
  const parsed = cmCheckExcludedSchema.safeParse(
    (logo.params as { checkExcluded?: unknown }).checkExcluded,
  );
  return parsed.success ? parsed.data : [];
};

/**
 * 判定に使う、解析した録画の周りが単色の場面の割合を求める。読み込んだロゴにはない。
 *
 * @param logo - ロゴの行（`scan`）
 * @returns 割合。ない場合は`null`
 * @see docs/design/cm-detection.md §4.19
 */
const uniformShareOfLogo = (logo: Pick<LogoRow, 'scan'>): number | null => {
  const scan = cmScanStatsSchema.safeParse(logo.scan);
  return scan.success ? uniformShareOf(scan.data) : null;
};

/**
 * `params`に値を足すSQLの式を作る（jsonbの`||`）。
 *
 * @param value - 足す値
 * @returns `params`を更新するSQLの式
 */
const mergeParams = (value: Record<string, unknown>) =>
  sql`${cmLogos.params} || ${JSON.stringify(value)}::jsonb`;

/**
 * registryのロゴ作りの登録・依頼を処理する。
 *
 * @param deps - coordinatorの依存
 * @param payload - ロゴ作りに関するregistryのペイロード
 * @returns ジョブの結果を表す文字列（`registered`、`stale`、`missing`など）
 */
export async function handleCmLogoRegistry(
  deps: Deps,
  payload: CmRegistryPayload,
): Promise<string> {
  switch (payload.kind) {
    case 'request-cm-logo':
      return requestCmLogo(deps, payload);
    case 'register-cm-frames':
      return registerFrames(deps, payload);
    case 'register-cm-scan':
      return registerScan(deps, payload);
    case 'register-cm-check':
      return registerCheck(deps, payload);
    case 'register-cm-failed':
      return registerFailed(deps, payload);
  }
}

/**
 * ロゴの行を、局とともに読む。
 *
 * @param deps - coordinatorの依存
 * @param logoId - ロゴのID
 * @returns ロゴと局。なければ`null`
 */
async function loadLogo(deps: Deps, logoId: number) {
  const [row] = await deps.db
    .select({ logo: cmLogos, channel: channels })
    .from(cmLogos)
    .innerJoin(channels, eq(cmLogos.channelId, channels.id))
    .where(eq(cmLogos.id, logoId));
  return row ?? null;
}

/**
 * 画像の保存先を決める。行に決まっていればそれ、なければ使える保存先（archive）のうち最も古いものにする。
 *
 * @param deps - coordinatorの依存
 * @param logo - ロゴの行
 * @returns 保存先。なければ`null`
 */
async function storageFor(deps: Deps, logo: LogoRow) {
  if (logo.storageId !== null) {
    const [storage] = await deps.db.select().from(storages).where(eq(storages.id, logo.storageId));
    if (storage !== undefined) return storage;
  }
  const [storage] = await deps.db
    .select()
    .from(storages)
    .where(and(eq(storages.kind, 'archive'), eq(storages.enabled, true)))
    .orderBy(asc(storages.id))
    .limit(1);
  return storage ?? null;
}

/**
 * 局のリングのファイルを求める。同じマシンのencoderなら直接読める。
 *
 * @param deps - coordinatorの依存
 * @param channel - 局
 * @returns リングのファイル。局がリングを持たなければ`undefined`
 */
async function ringOf(deps: Deps, channel: typeof channels.$inferSelect) {
  if (channel.ringStorageId === null) return undefined;
  const [storage] = await deps.db
    .select()
    .from(storages)
    .where(eq(storages.id, channel.ringStorageId));
  if (storage?.kind !== 'ring') return undefined;
  return ringFilesOf(storage.path, channel.mirakcServiceId);
}

/**
 * 全録から外した局のリング（`detached`）の録画の情報を作る。リングは移した先のファイルを指す。
 *
 * @param media - 放送画質の行
 * @param recorder - 全録のrecorderの名前
 * @param recordId - 全録の記録の番号
 * @returns 録画の情報。ファイルがなければ`null`
 * @see docs/design/cm-detection.md §4.24
 */
function detachedSourceOf(
  media: typeof programMedia.$inferSelect,
  recorder: string,
  recordId: number,
): CmRecordSource | null {
  if (media.path === null || media.dataPath === null) return null;
  return {
    recordingId: media.recordingId,
    recorder,
    recordId,
    programId: media.programId,
    expectedSizeBytes: media.sizeBytes ?? 0,
    durationMs: media.durationMs ?? 0,
    ring: { tsFile: media.path, dataFile: media.dataPath },
    detached: true,
  };
}

/**
 * 「残す」でコピーした放送画質（`copied`）の録画の情報を作る。記録が生きていれば記録を読み、読めなければコピーを読む
 * （`fetchRecord`）。ロゴの解析（scan）は記録かリングを直接読むので、コピーは使えない。
 *
 * @param media - 放送画質の行
 * @param recorder - 全録のrecorderの名前
 * @param recordId - 全録の記録の番号
 * @returns 録画の情報。コピーのファイルがなければ`null`
 * @see docs/design/cm-detection.md §4.26
 */
function copiedSourceOf(
  media: typeof programMedia.$inferSelect,
  recorder: string,
  recordId: number,
): CmRecordSource | null {
  if (media.path === null) return null;
  return {
    recordingId: media.recordingId,
    recorder,
    recordId,
    programId: media.programId,
    expectedSizeBytes: media.sizeBytes ?? 0,
    durationMs: media.durationMs ?? 0,
    archive: { path: media.path },
  };
}

/**
 * ロゴを作った録画の指し方を作る。
 *
 * @param logo - ロゴの行（`sourceRecordingId`）
 * @returns 録画の指し方。録画が消えた行は空
 */
const logoSourceRef = (logo: Pick<LogoRow, 'sourceRecordingId'>): CmRecordRef =>
  logo.sourceRecordingId === null ? {} : { recordingId: logo.sourceRecordingId };

/**
 * 放送画質の行が指す録画の指し方を作る（確かめの除外や比べるときに使う）。確かめの記録の古い項目は記録の番号のみなので、
 * 録画の行の記録の番号も添える。
 *
 * @param media - 放送画質の行
 * @param recording - 録画の行
 * @returns 録画の指し方
 */
const mediaRef = (
  media: typeof programMedia.$inferSelect,
  recording: typeof recordings.$inferSelect,
): CmRecordRef => ({
  recordingId: media.recordingId,
  ...(recording.mirakcRecorder === null ? {} : { recorder: recording.mirakcRecorder }),
  ...(recording.mirakcRecordId === null ? {} : { recordId: recording.mirakcRecordId }),
});

/**
 * 予約で録ったDR（`recorded`）の録画の情報を作る。全録の記録ではないので、保存先のファイルを読む
 * （`fetchReservedFile`、`openSource`）。
 *
 * @param media - 放送画質の行
 * @returns 録画の情報。ファイルがなければ`null`
 * @see docs/design/cm-detection.md §4.28
 */
function reservedSourceOf(media: typeof programMedia.$inferSelect): CmRecordSource | null {
  if (media.path === null) return null;
  return {
    recordingId: media.recordingId,
    programId: media.programId,
    expectedSizeBytes: media.sizeBytes ?? 0,
    durationMs: media.durationMs ?? 0,
    file: { path: media.path },
  };
}

/**
 * 放送画質の行から、encoderが読む録画の情報を作る。
 *
 * @param media - 放送画質の行
 * @param recording - 録画の行（全録の記録のrecorderとrecordId）
 * @param ring - 局のリングのファイル
 * @param allowCopy - 「残す」でコピーした放送画質も使うか（確かめ。解析には使えない）
 * @returns 録画の情報。使えなければ`null`
 */
function sourceFromMedia(
  media: typeof programMedia.$inferSelect,
  recording: Pick<typeof recordings.$inferSelect, 'mirakcRecorder' | 'mirakcRecordId'>,
  ring: ReturnType<typeof ringFilesOf> | undefined,
  allowCopy: boolean,
): CmRecordSource | null {
  if (media.deletedAt !== null) return null;
  if (media.status === 'recorded') return reservedSourceOf(media);
  const recorder = recording.mirakcRecorder;
  const recordId = recording.mirakcRecordId;
  if (recorder === null || recordId === null) return null;
  if (media.status === 'detached') return detachedSourceOf(media, recorder, recordId);
  if (allowCopy && media.status === 'copied') return copiedSourceOf(media, recorder, recordId);
  if (media.status !== 'available') return null;
  return {
    recordingId: media.recordingId,
    recorder,
    recordId,
    programId: media.programId,
    expectedSizeBytes: media.sizeBytes ?? 0,
    durationMs: media.durationMs ?? 0,
    ...(ring === undefined ? {} : { ring }),
  };
}

/**
 * 録画（録画のID。古い項目は記録の番号）から、encoderが読む録画の情報を作る。
 *
 * @param deps - coordinatorの依存
 * @param channel - 局
 * @param ref - 録画の指し方
 * @param allowCopy - 「残す」でコピーした放送画質も使うか（確かめ。解析には使えない）
 * @returns 録画の情報。DRが残っていなければ`null`
 */
async function sourceOf(
  deps: Deps,
  channel: typeof channels.$inferSelect,
  ref: CmRecordRef,
  allowCopy = false,
): Promise<CmRecordSource | null> {
  const key =
    ref.recordingId !== undefined
      ? eq(programMedia.recordingId, ref.recordingId)
      : ref.recorder !== undefined && ref.recordId !== undefined
        ? and(
            eq(recordings.mirakcRecorder, ref.recorder),
            eq(recordings.mirakcRecordId, ref.recordId),
          )
        : undefined;
  if (key === undefined) return null;
  const [found] = await deps.db
    .select({ media: programMedia, recording: recordings })
    .from(programMedia)
    .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
    .where(and(eq(programMedia.kind, 'broadcast'), key));
  if (found === undefined) return null;
  const { media, recording } = found;
  return sourceFromMedia(
    media,
    recording,
    media.status === 'available' ? await ringOf(deps, channel) : undefined,
    allowCopy,
  );
}

/**
 * ロゴを失敗にする。
 *
 * @param deps - coordinatorの依存
 * @param logoId - ロゴのID
 * @param error - 失敗の理由
 */
async function setFailed(deps: Deps, logoId: number, error: string): Promise<void> {
  await deps.db.update(cmLogos).set({ status: 'failed', error }).where(eq(cmLogos.id, logoId));
}

/**
 * cm-logoキューにジョブを積む。ジョブのIDはロゴ・種類・attemptで決まる。
 *
 * @param deps - coordinatorの依存
 * @param payload - 積むペイロード
 */
async function enqueue(deps: Deps, payload: CmLogoPayload): Promise<void> {
  const parsed = cmLogoPayloadSchema.parse(payload);
  await deps.queues.cmLogo.add(parsed.kind, parsed, {
    jobId: jobIds.cmLogo(parsed.logoId, parsed.kind, parsed.attempt),
  });
}

/**
 * ロゴ作りの依頼（`request-cm-logo`）を処理し、`step`に応じたジョブを積む。
 *
 * @param deps - coordinatorの依存
 * @param payload - `request-cm-logo`のペイロード
 * @returns 結果を表す文字列（`queued`、`published`、`missing`、`stale`など）
 */
async function requestCmLogo(
  deps: Deps,
  payload: Extract<CmRegistryPayload, { kind: 'request-cm-logo' }>,
): Promise<string> {
  const row = await loadLogo(deps, payload.logoId);
  if (row === null) return 'missing';
  const { logo, channel } = row;

  if (payload.step === 'publish') {
    if (logo.status !== 'active' || logo.lgd === null) return 'not_active';
    await deps.redis.set(redisKeys.cmLogoLgd(logo.id), logo.lgd);
    // 確かめに使った録画の結果をそのまま登録し（docs/design/cm-detection.md §4.4の5）、DRが残る対象の番組をさかのぼって積む（§9の2）。
    // 前のロゴの待ちは、次の片づけが取り下げる
    const registered = await registerChecksAsAnalyses(deps, logo);
    await sweepCmAnalyses(deps);
    const queued = await enqueueCmDetections(deps, { channelId: channel.id });
    deps.log.info(
      { logoId: logo.id, channelId: channel.id, registered, queued },
      'ロゴを使い始めたので、CMの位置を調べる番組を積んだ',
    );
    return 'published';
  }

  if (payload.step === 'check') return requestImportCheck(deps, logo, channel);
  if (payload.step === 'recheck') return requestRecheck(deps, logo, channel);

  const expected = payload.step === 'frames' ? 'draft' : 'scanning';
  if (logo.status !== expected) return 'stale';
  const storage = await storageFor(deps, logo);
  const source = await sourceOf(deps, channel, logoSourceRef(logo));
  if (storage === null || source === null) {
    const error = storage === null ? 'tool_failed' : 'record_gone';
    if (payload.step === 'scan') await setFailed(deps, logo.id, error);
    else await deps.db.update(cmLogos).set({ error }).where(eq(cmLogos.id, logo.id));
    return error;
  }
  const attempt = attemptOf(logo) + 1;
  await deps.db
    .update(cmLogos)
    .set({
      params: sql`${cmLogos.params} || ${JSON.stringify({ attempt })}::jsonb`,
      storageId: storage.id,
      error: null,
    })
    .where(eq(cmLogos.id, logo.id));
  const common = {
    logoId: logo.id,
    channelId: channel.id,
    serviceId: channel.serviceId,
    attempt,
    mirakcABaseUrl: deps.mirakcABaseUrl,
    targetStorage: { id: storage.id, path: storage.path },
  };
  if (payload.step === 'frames') {
    // 場面の1枚は、解析・確かめの後ろに並ばないよう別のキューに積む（docs/design/cm-detection.md §4.7）
    const frames = cmLogoFramePayloadSchema.parse({
      kind: 'logo-frames',
      ...common,
      round: payload.round ?? 0,
      source,
    });
    await deps.queues.cmLogoFrame.add(frames.kind, frames, {
      jobId: jobIds.cmLogo(frames.logoId, frames.kind, frames.attempt),
    });
    return 'queued';
  }
  if (
    logo.frameWidth === null ||
    logo.frameHeight === null ||
    logo.rectX === null ||
    logo.rectY === null ||
    logo.rectW === null ||
    logo.rectH === null
  ) {
    await setFailed(deps, logo.id, 'tool_failed');
    return 'incomplete';
  }
  await enqueue(deps, {
    kind: 'logo-scan',
    ...common,
    source,
    frame: { width: logo.frameWidth, height: logo.frameHeight },
    rect: { x: logo.rectX, y: logo.rectY, w: logo.rectW, h: logo.rectH },
  });
  return 'queued';
}

/**
 * 読み込んだロゴのデータで確かめを始める。webが確かめ中（`checking`）にした行について、ロゴのデータを
 * encoderの読むRedisに置き、確かめに使う録画を選んで`logo-check`を積む（解析した後と同じ確かめ）。
 *
 * @param deps - coordinatorの依存
 * @param logo - ロゴの行
 * @param channel - 局
 * @returns 結果を表す文字列
 * @see docs/design/cm-detection.md §4.17
 */
async function requestImportCheck(
  deps: Deps,
  logo: LogoRow,
  channel: typeof channels.$inferSelect,
): Promise<string> {
  if (logo.status !== 'checking') return 'stale';
  if (logo.lgd === null || logo.lgdSha256 === null) {
    await setFailed(deps, logo.id, 'tool_failed');
    return 'incomplete';
  }
  const storage = await storageFor(deps, logo);
  const targets = await chooseCheckTargets(deps, logo, channel);
  if (
    storage === null ||
    targets.length === 0 ||
    logo.frameWidth === null ||
    logo.frameHeight === null
  ) {
    await setFailed(deps, logo.id, storage === null ? 'tool_failed' : 'record_gone');
    return 'no_targets';
  }
  await deps.redis.set(redisKeys.cmLogoLgd(logo.id), logo.lgd);
  const attempt = attemptOf(logo) + 1;
  await deps.db
    .update(cmLogos)
    .set({
      params: mergeParams({
        attempt,
        checkRun: { mode: 'initial', replacements: 0 },
        checkRetries: 0,
      }),
      storageId: storage.id,
      error: null,
    })
    .where(eq(cmLogos.id, logo.id));
  await enqueue(deps, {
    kind: 'logo-check',
    logoId: logo.id,
    channelId: channel.id,
    serviceId: channel.serviceId,
    attempt,
    mirakcABaseUrl: deps.mirakcABaseUrl,
    targetStorage: { id: storage.id, path: storage.path },
    lgdSha256: logo.lgdSha256,
    frame: { width: logo.frameWidth, height: logo.frameHeight },
    targets,
  });
  return 'queued';
}

/**
 * 利用者が入れ替えた1本を確かめる（「ほかの録画で確かめる」）。webが確かめ中（`checking`）にし、
 * 入れ替える録画を`params.checkRun.target`に置いた行について、その1本だけの`logo-check`を積む。
 * 録画が使えなくなっていれば、確かめられなかった1本として結果に足して、結果の確認に戻す。
 *
 * @param deps - coordinatorの依存
 * @param logo - ロゴの行
 * @param channel - 局
 * @returns 結果を表す文字列
 * @see docs/design/cm-detection.md §4.19
 */
async function requestRecheck(
  deps: Deps,
  logo: LogoRow,
  channel: typeof channels.$inferSelect,
): Promise<string> {
  const run = checkRunOf(logo);
  if (logo.status !== 'checking' || run.mode !== 'recheck' || run.target === undefined) {
    return 'stale';
  }
  if (
    logo.lgd === null ||
    logo.lgdSha256 === null ||
    logo.frameWidth === null ||
    logo.frameHeight === null
  ) {
    await setFailed(deps, logo.id, 'tool_failed');
    return 'incomplete';
  }
  const storage = await storageFor(deps, logo);
  const target = await sourceOf(deps, channel, run.target, true);
  const previous = cmCheckSchema.array().safeParse(logo.checks);
  const checks = previous.success ? previous.data : [];
  if (storage === null || target === null) {
    const gone: CmCheck = {
      ...run.target,
      programId: null,
      source: false,
      matchRate: 0,
      durationMs: 0,
      originPts: null,
      segments: [],
      error: 'record_gone',
      metrics: {},
    };
    await settleChecks(deps.db, logo, [...checks, gone]);
    return 'record_gone';
  }
  await deps.redis.set(redisKeys.cmLogoLgd(logo.id), logo.lgd);
  const attempt = attemptOf(logo) + 1;
  await deps.db
    .update(cmLogos)
    .set({ params: mergeParams({ attempt }), storageId: storage.id, error: null })
    .where(eq(cmLogos.id, logo.id));
  await enqueue(deps, {
    kind: 'logo-check',
    logoId: logo.id,
    channelId: channel.id,
    serviceId: channel.serviceId,
    attempt,
    mirakcABaseUrl: deps.mirakcABaseUrl,
    targetStorage: { id: storage.id, path: storage.path },
    lgdSha256: logo.lgdSha256,
    frame: { width: logo.frameWidth, height: logo.frameHeight },
    targets: [{ ...target, source: false }],
    progressBase: Math.min(20, checks.length),
  });
  return 'queued';
}

/**
 * 候補の場面（`register-cm-frames`）を登録する。attemptと状態が合わない結果は捨てる。
 *
 * @param deps - coordinatorの依存
 * @param payload - `register-cm-frames`のペイロード
 * @returns 結果を表す文字列（`registered`、`stale`、`missing`）
 */
async function registerFrames(
  deps: Deps,
  payload: Extract<CmRegistryPayload, { kind: 'register-cm-frames' }>,
): Promise<string> {
  const row = await loadLogo(deps, payload.logoId);
  if (row === null) return 'missing';
  if (row.logo.status !== 'draft' || attemptOf(row.logo) !== payload.attempt) return 'stale';
  await deps.db
    .update(cmLogos)
    .set({
      frames: { round: payload.round, items: payload.frames, selected: null },
      frameWidth: payload.frame.width,
      frameHeight: payload.frame.height,
      error: null,
    })
    .where(eq(cmLogos.id, payload.logoId));
  return 'registered';
}

/** {@link chooseCheckTargets}の設定 */
export interface CheckTargetOptions {
  /** 解析に使った録画を先頭に入れるか（既定`true`。代わりの録画を選ぶときは`false`） */
  includeSource?: boolean;
  /** 別の録画の数（既定`CM_CHECK_OTHERS`） */
  others?: number;
  /** 選ばない録画（確かめた録画など）。利用者が入れ替えて外した録画（`params.checkExcluded`）はいつも選ばない */
  exclude?: readonly CmRecordRef[];
}

/**
 * 確かめに使う録画を選ぶ。解析に使った録画と、同じ局の別の録画（DRが残る、終わった20分以上、上書きまで30分以上）である。
 * 通販の番組を外し、解析に使った番組とジャンルもシリーズも違うものから、新しいものを先に選ぶ（`rankCheckCandidates`）。
 *
 * @param deps - coordinatorの依存
 * @param logo - ロゴの行
 * @param channel - 局
 * @param options - 解析に使った録画を入れるか、別の録画の数、選ばない録画
 * @returns 確かめる録画。`source`は解析に使った録画か
 * @see docs/design/cm-detection.md §4.19
 */
export async function chooseCheckTargets(
  deps: Deps,
  logo: LogoRow,
  channel: typeof channels.$inferSelect,
  options: CheckTargetOptions = {},
): Promise<(CmRecordSource & { source: boolean })[]> {
  const source =
    options.includeSource === false
      ? null
      : await sourceOf(deps, channel, logoSourceRef(logo), true);
  const now = deps.now();
  const rows = await deps.db
    .select({
      media: programMedia,
      recording: recordings,
      name: programs.name,
      seriesId: programs.seriesId,
      genres: programs.genres,
    })
    .from(programMedia)
    .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
    .innerJoin(programs, eq(programMedia.programId, programs.id))
    .where(
      and(
        eq(programs.channelId, channel.id),
        eq(programMedia.kind, 'broadcast'),
        isNull(programMedia.deletedAt),
        gte(programMedia.durationMs, CHECK_MIN_DURATION_MS),
        or(
          and(
            eq(programMedia.status, 'available'),
            or(
              isNull(programMedia.estimatedOverwriteAt),
              gte(
                programMedia.estimatedOverwriteAt,
                new Date(now.getTime() + CHECK_OVERWRITE_MARGIN_MS),
              ),
            ),
          ),
          // 「残す」でコピーした放送画質：コピーのファイルがある間は読める（docs/design/cm-detection.md §4.26）
          and(eq(programMedia.status, 'copied'), isNotNull(programMedia.path)),
          // 予約で録ったDR：ファイルがある間は読める。上書きされない（cm-detection.md §4.28）
          and(eq(programMedia.status, 'recorded'), isNotNull(programMedia.path)),
          // 全録から外した局のリング：削除する時期までに余裕があるもの（cm-detection.md §4.24）
          and(
            eq(programMedia.status, 'detached'),
            isNotNull(programMedia.path),
            isNotNull(programMedia.dataPath),
            gte(programMedia.expiresAt, new Date(now.getTime() + CHECK_OVERWRITE_MARGIN_MS)),
          ),
        ),
      ),
    )
    .orderBy(desc(programMedia.recordedFrom), desc(programMedia.id))
    .limit(CHECK_CANDIDATES_MAX);
  const [sourceProgram] =
    logo.sourceProgramId === null
      ? []
      : await deps.db
          .select({ name: programs.name, seriesId: programs.seriesId, genres: programs.genres })
          .from(programs)
          .where(eq(programs.id, logo.sourceProgramId));
  const excluded = [logoSourceRef(logo), ...checkExcludedOf(logo), ...(options.exclude ?? [])];
  const ring = await ringOf(deps, channel);
  // 読める録画だけを候補にする（記録の番号もファイルもない行は、選んでも使えない）
  const candidates = rows.flatMap(({ media, recording, name, seriesId, genres }) => {
    const readable = sourceFromMedia(media, recording, ring, true);
    return readable === null ||
      excluded.some((ref) => sameCmRecord(ref, mediaRef(media, recording)))
      ? []
      : [
          {
            readable,
            seriesKey: checkSeriesKey({ seriesId, name }),
            genres: parseProgramGenres(genres),
          },
        ];
  });
  const picked = rankCheckCandidates(
    candidates,
    sourceProgram === undefined
      ? null
      : {
          seriesKey: checkSeriesKey(sourceProgram),
          genres: parseProgramGenres(sourceProgram.genres),
        },
    options.others ?? CM_CHECK_OTHERS,
  );
  const others = picked.map(({ readable }) => ({ ...readable, source: false }));
  return [...(source === null ? [] : [{ ...source, source: true }]), ...others];
}

/**
 * 解析の結果（`register-cm-scan`）を登録し、確かめを始める。attemptと状態が合わない結果は捨てる。
 *
 * @param deps - coordinatorの依存
 * @param payload - `register-cm-scan`のペイロード
 * @returns 結果を表す文字列（`registered`、`stale`、`missing`、`lgd_missing`）
 */
async function registerScan(
  deps: Deps,
  payload: Extract<CmRegistryPayload, { kind: 'register-cm-scan' }>,
): Promise<string> {
  const row = await loadLogo(deps, payload.logoId);
  if (row === null) return 'missing';
  const { logo, channel } = row;
  if (logo.status !== 'scanning' || attemptOf(logo) !== payload.attempt) return 'stale';
  const lgd = await deps.redis.getBuffer(redisKeys.cmLogoLgd(logo.id));
  if (lgd === null || createHash('sha256').update(lgd).digest('hex') !== payload.lgdSha256) {
    await setFailed(deps, logo.id, 'tool_failed');
    return 'lgd_missing';
  }
  const storage = await storageFor(deps, logo);
  const targets = await chooseCheckTargets(deps, logo, channel);
  await deps.db
    .update(cmLogos)
    .set({
      status: 'checking',
      lgd,
      lgdSha256: payload.lgdSha256,
      scan: { ...payload.stats, preview: payload.preview },
      checks: [],
      verdict: null,
      error: null,
      params: mergeParams({ checkRun: { mode: 'initial', replacements: 0 }, checkRetries: 0 }),
    })
    .where(eq(cmLogos.id, logo.id));
  if (
    storage === null ||
    targets.length === 0 ||
    logo.frameWidth === null ||
    logo.frameHeight === null
  ) {
    await setFailed(deps, logo.id, 'record_gone');
    return 'no_targets';
  }
  await enqueue(deps, {
    kind: 'logo-check',
    logoId: logo.id,
    channelId: channel.id,
    serviceId: channel.serviceId,
    attempt: payload.attempt,
    mirakcABaseUrl: deps.mirakcABaseUrl,
    targetStorage: { id: storage.id, path: storage.path },
    lgdSha256: payload.lgdSha256,
    frame: { width: logo.frameWidth, height: logo.frameHeight },
    targets,
  });
  return 'registered';
}

/**
 * 確かめの結果（`register-cm-check`）を登録する。揃ったら判定して終える。
 *
 * @param deps - coordinatorの依存
 * @param payload - `register-cm-check`のペイロード
 * @returns 結果を表す文字列
 */
async function registerCheck(
  deps: Deps,
  payload: Extract<CmRegistryPayload, { kind: 'register-cm-check' }>,
): Promise<string> {
  return deps.db.transaction(async (tx) => {
    const [logo] = await tx
      .select()
      .from(cmLogos)
      .where(eq(cmLogos.id, payload.logoId))
      .for('update');
    if (logo === undefined) return 'missing';
    if (logo.status !== 'checking' || attemptOf(logo) !== payload.attempt) return 'stale';
    const previous = cmCheckSchema.array().safeParse(logo.checks);
    const checks: CmCheck[] = (previous.success ? previous.data : []).filter(
      (check) => !sameCmRecord(check, payload.check),
    );
    checks.push(payload.check);
    // 解析に使った録画を先に
    checks.sort((a, b) => Number(b.source) - Number(a.source));
    if (!payload.final) {
      await tx.update(cmLogos).set({ checks }).where(eq(cmLogos.id, logo.id));
      return 'partial';
    }
    // ロゴが出ていない・確かめられなかった録画があれば、代わりの録画を確かめる（docs/design/cm-detection.md §4.19の2。上限まで）
    const run = checkRunOf(logo);
    if (run.mode === 'initial' && run.replacements < CM_LOGO_CHECK_RULES.maxReplacements) {
      const judgement = judgeCmLogoChecks(checks, { uniformShare: uniformShareOfLogo(logo) });
      if (wantsCheckReplacement(judgement) && (await replaceCheck(deps, tx, logo, checks, run))) {
        return 'replacing';
      }
    }
    return settleChecks(tx, logo, checks);
  });
}

/** DBかトランザクション */
type DbOrTx = Deps['db'] | Parameters<Parameters<Deps['db']['transaction']>[0]>[0];

/**
 * 確かめを終える。判定して結果の確認（`ready`）にする。確かめられた録画が1本もなければ失敗（`record_gone`）にする。
 * 判定は`judgeCmLogoChecks`（ロゴが出ていない録画を外し、残りの低いほう）。
 *
 * @param db - DBかトランザクション
 * @param logo - ロゴの行
 * @param checks - 確かめの結果
 * @param emptyError - 確かめられた録画が1本もないときの失敗の理由
 * @returns 判定。失敗なら`failed`
 * @see docs/design/cm-detection.md §4.19
 */
async function settleChecks(
  db: DbOrTx,
  logo: LogoRow,
  checks: CmCheck[],
  emptyError: CmLogoFailure = 'record_gone',
): Promise<string> {
  const { verdict } = judgeCmLogoChecks(checks, { uniformShare: uniformShareOfLogo(logo) });
  await db
    .update(cmLogos)
    .set(
      verdict === null
        ? { checks, status: 'failed', error: emptyError }
        : { checks, status: 'ready', verdict, error: null },
    )
    .where(eq(cmLogos.id, logo.id));
  return verdict ?? 'failed';
}

/** 確かめ中（`checking`）のまま、この時間（ミリ秒）ずっと動いている確かめのジョブも結果の登録もなければ、止まったとみなす */
export const CM_LOGO_CHECK_STALL_MS = 30 * 60_000;
/** 動いている（これから動く）ジョブの状態 */
const LIVE_JOB_STATES = new Set([
  'waiting',
  'prioritized',
  'delayed',
  'active',
  'waiting-children',
]);

/**
 * 確かめ中のまま止まったロゴを、いまの結果で終わらせる（突き合わせのたびに呼ぶ）。
 * `registerCheck`・`replaceCheck`は、DBの更新と`cm-logo`への積みが別々の保存先にまたがるため、コミットや再試行が
 * 尽きて失敗すると、DBは`checking`のまま確かめのジョブがない状態になりうる。見つける条件は、`checking`で、
 * `updated_at`が{@link CM_LOGO_CHECK_STALL_MS}以上前（部分の結果の登録でも更新される）、かつ今のattemptの
 * `logo-check`がキューで動いていない（確かめは1〜2時間かかることがあるので、時間だけでは決めない）。
 * 終わらせ方は、積み直すのではなく、今ある確かめの結果で判定する（`settleChecks`）。積み直しは、残りの録画・
 * 入れ替えの回・進み具合の基準を組み直し、原因が続けば同じ重い確かめを繰り返すためである。今の結果での判定は、少ない録画
 * では「使えます」にならず（判定は別の録画が2本そろわなければ「注意」まで）、確かめられたものが1本もなければ
 * 失敗（`tool_failed`）にして、利用者が画面から確かめ直せる。確かめの結果を登録するのと同じ行のロックを取り、
 * 取ってから状態と時刻を見直す。
 *
 * @param deps - coordinatorの依存
 * @returns 終わらせたロゴの数
 * @see docs/design/cm-detection.md §4.7
 */
export async function sweepStalledCmLogoChecks(deps: Deps): Promise<number> {
  const before = new Date(deps.now().getTime() - CM_LOGO_CHECK_STALL_MS);
  const candidates = await deps.db
    .select({ id: cmLogos.id, params: cmLogos.params })
    .from(cmLogos)
    .where(and(eq(cmLogos.status, 'checking'), lt(cmLogos.updatedAt, before)));
  let settled = 0;
  for (const candidate of candidates) {
    const job = await deps.queues.cmLogo.getJob(
      jobIds.cmLogo(candidate.id, 'logo-check', attemptOf(candidate)),
    );
    if (job !== undefined && LIVE_JOB_STATES.has(await job.getState())) continue;
    const done = await deps.db.transaction(async (tx) => {
      const [logo] = await tx
        .select()
        .from(cmLogos)
        .where(eq(cmLogos.id, candidate.id))
        .for('update');
      // 待つ間に登録・取り消しがあれば、触らない
      if (
        logo?.status !== 'checking' ||
        logo.updatedAt >= before ||
        attemptOf(logo) !== attemptOf(candidate)
      ) {
        return false;
      }
      const previous = cmCheckSchema.array().safeParse(logo.checks);
      const verdict = await settleChecks(
        tx,
        logo,
        previous.success ? previous.data : [],
        'tool_failed',
      );
      deps.log.warn(
        { logoId: logo.id, attempt: attemptOf(logo), verdict },
        '確かめの仕事がないまま確かめ中で止まっていたロゴを、今ある結果で終わらせた',
      );
      return true;
    });
    if (done) settled += 1;
  }
  return settled;
}

/**
 * ロゴの行から、確かめのやり直しの回数を読む。
 *
 * @param logo - ロゴの行（`params`）
 * @returns やり直した回数。なければ0
 */
const checkRetriesOf = (logo: Pick<LogoRow, 'params'>): number => {
  const value = (logo.params as { checkRetries?: unknown }).checkRetries;
  return typeof value === 'number' ? value : 0;
};

/**
 * 録画が読めなくなって（`record_gone`）足りないまま結果の確認（`ready`）になったロゴを、読める録画を選び直して
 * 確かめ直す（突き合わせのたびに呼ぶ）。触るのは、利用者が入れ替えていない（`checkRun.mode`が`initial`、
 * `checkExcluded`が空）`ready`のロゴだけ（使用中のロゴは状態が`active`なので触らない）。読めなくなった別の録画を
 * 結果から外し、残りと外した録画を除いて、足りない本数（`missingChecksAfterLoss`）だけ選び直し、
 * 確かめ中（`checking`）に戻して`logo-check`を積む。やり直しはロゴ1つにつき`CM_LOGO_CHECK_RULES.maxRetries`回まで
 * （`params.checkRetries`。ロゴを作り直す・読み込み直すと0に戻る）。選べる録画がなければ回数を使い切って
 * そのままにする。
 *
 * @param deps - coordinatorの依存
 * @returns やり直したロゴの数
 * @see docs/design/cm-detection.md §4.25
 */
export async function retryLostCmLogoChecks(deps: Deps): Promise<number> {
  const candidates = await deps.db
    .select({ id: cmLogos.id, params: cmLogos.params })
    .from(cmLogos)
    .where(and(eq(cmLogos.status, 'ready'), isNull(cmLogos.activatedAt)));
  let retried = 0;
  for (const candidate of candidates) {
    if (checkRetriesOf(candidate) >= CM_LOGO_CHECK_RULES.maxRetries) continue;
    if (checkRunOf(candidate).mode !== 'initial' || checkExcludedOf(candidate).length > 0) continue;
    const done = await deps.db.transaction(async (tx) => {
      const [logo] = await tx
        .select()
        .from(cmLogos)
        .where(eq(cmLogos.id, candidate.id))
        .for('update');
      if (logo?.status !== 'ready' || logo.activatedAt !== null) return false;
      const retries = checkRetriesOf(logo);
      const run = checkRunOf(logo);
      if (
        retries >= CM_LOGO_CHECK_RULES.maxRetries ||
        run.mode !== 'initial' ||
        checkExcludedOf(logo).length > 0 ||
        logo.lgd === null ||
        logo.lgdSha256 === null ||
        logo.frameWidth === null ||
        logo.frameHeight === null
      ) {
        return false;
      }
      const previous = cmCheckSchema.array().safeParse(logo.checks);
      const all = previous.success ? previous.data : [];
      const missing = missingChecksAfterLoss(
        all,
        judgeCmLogoChecks(all, { uniformShare: uniformShareOfLogo(logo) }),
      );
      if (missing === 0) return false;
      const [channel] = await tx.select().from(channels).where(eq(channels.id, logo.channelId));
      const storage = await storageFor(deps, logo);
      if (channel === undefined || storage === null) return false;
      const lost = all.filter(isLostOtherCheck);
      const kept = all.filter((check) => !isLostOtherCheck(check));
      const targets = (
        await chooseCheckTargets(deps, logo, channel, {
          includeSource: false,
          others: missing,
          exclude: all,
        })
      ).slice(0, missing);
      if (targets.length === 0) {
        // 選べる録画がない：回数を使い切って、いまの結果のまま（「別の録画で作る」などの案内）にする
        await tx
          .update(cmLogos)
          .set({ params: mergeParams({ checkRetries: CM_LOGO_CHECK_RULES.maxRetries }) })
          .where(eq(cmLogos.id, logo.id));
        return false;
      }
      const attempt = attemptOf(logo) + 1;
      await tx
        .update(cmLogos)
        .set({
          status: 'checking',
          checks: kept,
          verdict: null,
          error: null,
          params: mergeParams({ attempt, checkRetries: retries + 1 }),
        })
        .where(eq(cmLogos.id, logo.id));
      await deps.redis.set(redisKeys.cmLogoLgd(logo.id), logo.lgd);
      // トランザクションの中で積む（積めなければ取り消し、次の突き合わせでやり直す）
      await enqueue(deps, {
        kind: 'logo-check',
        logoId: logo.id,
        channelId: channel.id,
        serviceId: channel.serviceId,
        attempt,
        mirakcABaseUrl: deps.mirakcABaseUrl,
        targetStorage: { id: storage.id, path: storage.path },
        lgdSha256: logo.lgdSha256,
        frame: { width: logo.frameWidth, height: logo.frameHeight },
        targets,
        progressBase: Math.min(20, kept.length),
      });
      deps.log.info(
        { logoId: logo.id, lost: lost.length, targets: targets.length, retry: retries + 1 },
        '録画が読めなくなって足りなかったロゴの確かめを、読める録画を選び直してやり直す',
      );
      return true;
    });
    if (done) retried += 1;
  }
  return retried;
}

/**
 * 代わりの録画を1本選んで確かめる。確かめた録画と利用者が外した録画は選ばない。
 * attemptを進めて積む。
 *
 * @param deps - coordinatorの依存
 * @param tx - 呼び出し側のDBかトランザクション
 * @param logo - ロゴの行
 * @param checks - これまでの確かめの結果
 * @param run - いまの確かめの回
 * @returns 積んだら`true`。選べなければ`false`（いまの録画で判定する）
 * @see docs/design/cm-detection.md §4.19
 */
async function replaceCheck(
  deps: Deps,
  tx: DbOrTx,
  logo: LogoRow,
  checks: CmCheck[],
  run: CmCheckRun,
): Promise<boolean> {
  if (logo.lgdSha256 === null || logo.frameWidth === null || logo.frameHeight === null) {
    return false;
  }
  const [channel] = await tx.select().from(channels).where(eq(channels.id, logo.channelId));
  const storage = await storageFor(deps, logo);
  if (channel === undefined || storage === null) return false;
  const [target] = await chooseCheckTargets(deps, logo, channel, {
    includeSource: false,
    others: 1,
    exclude: checks,
  });
  if (target === undefined) return false;
  const attempt = attemptOf(logo) + 1;
  await tx
    .update(cmLogos)
    .set({
      checks,
      params: mergeParams({
        attempt,
        checkRun: { ...run, replacements: run.replacements + 1 },
      }),
    })
    .where(eq(cmLogos.id, logo.id));
  if (logo.lgd !== null) await deps.redis.set(redisKeys.cmLogoLgd(logo.id), logo.lgd);
  // トランザクションの中で積む（積めなければ登録ごと取り消し、registryの再試行でやり直す）
  await enqueue(deps, {
    kind: 'logo-check',
    logoId: logo.id,
    channelId: channel.id,
    serviceId: channel.serviceId,
    attempt,
    mirakcABaseUrl: deps.mirakcABaseUrl,
    targetStorage: { id: storage.id, path: storage.path },
    lgdSha256: logo.lgdSha256,
    frame: { width: logo.frameWidth, height: logo.frameHeight },
    targets: [target],
    progressBase: Math.min(20, checks.length),
  });
  deps.log.info(
    {
      logoId: logo.id,
      recordingId: target.recordingId,
      recordId: target.recordId,
      replacements: run.replacements + 1,
    },
    'ロゴが出ていない録画の代わりに、別の録画で確かめる',
  );
  return true;
}

/**
 * ロゴ作りのジョブの失敗（`register-cm-failed`）を登録する。
 *
 * @param deps - coordinatorの依存
 * @param payload - `register-cm-failed`のペイロード
 * @returns 結果を表す文字列（`registered`、`stale`、`missing`）
 */
async function registerFailed(
  deps: Deps,
  payload: Extract<CmRegistryPayload, { kind: 'register-cm-failed' }>,
): Promise<string> {
  const row = await loadLogo(deps, payload.logoId);
  if (row === null) return 'missing';
  const { logo } = row;
  if (attemptOf(logo) !== payload.attempt) return 'stale';
  deps.log.warn(
    { logoId: logo.id, step: payload.step, reason: payload.reason, message: payload.message },
    'ロゴ作りの仕事が失敗した',
  );
  if (payload.step === 'logo-frames') {
    if (logo.status !== 'draft') return 'stale';
    await deps.db.update(cmLogos).set({ error: payload.reason }).where(eq(cmLogos.id, logo.id));
    return 'registered';
  }
  const expected = payload.step === 'logo-scan' ? 'scanning' : 'checking';
  if (logo.status !== expected) return 'stale';
  await setFailed(deps, logo.id, payload.reason);
  return 'registered';
}

/**
 * 使用中のロゴのデータを、encoderが読むRedisに置き直す（起動時）。期限は付けない。
 *
 * @param deps - DB、Redis、ログ
 * @returns 置けなかったロゴの数
 * @see docs/design/cm-detection.md §4.7
 */
export async function publishActiveCmLogos(
  deps: Pick<Deps, 'db' | 'redis' | 'log'>,
): Promise<number> {
  const rows = await deps.db
    .select({ id: cmLogos.id, lgd: cmLogos.lgd })
    .from(cmLogos)
    .where(eq(cmLogos.status, 'active'));
  let failed = 0;
  for (const row of rows) {
    if (row.lgd === null) continue;
    try {
      await deps.redis.set(redisKeys.cmLogoLgd(row.id), row.lgd);
    } catch (error) {
      failed += 1;
      deps.log.warn({ err: error, logoId: row.id }, 'ロゴのデータをRedisに置けなかった');
    }
  }
  return failed;
}
