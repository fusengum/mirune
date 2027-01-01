/**
 * CMスキップのロゴ作りのAPIの中身。
 *
 * 状態を変えるのはここ（web）とcoordinatorの登録だけ。encoderへの依頼は、coordinatorに`request-cm-logo`を
 * 積んで頼む（webはmirakc AのURLを知らない）。返す値は内部の状態の名前のまま（画面が言い換える）。
 *
 * @see docs/design/cm-detection.md §4.9
 * @see docs/design/cm-detection.md §4.10
 * @module
 */
import { createHash } from 'node:crypto';
import { and, asc, desc, eq, gte, inArray, isNull, lt, max, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  type Database,
  channels,
  cmLogos,
  programMedia,
  programs,
  recordings,
  storages,
} from '@mirune/shared/db';
import {
  CM_LOGO_FILE_NAME,
  type CmLogoJudgement,
  type CmLogoVerdict,
  type ImportedLogoFitProblem,
  type ImportedLogoProblem,
  type LogoFileError,
  canActivateCmLogo,
  checkImportedLogoFit,
  checkLogoRect,
  checkSeriesKey,
  displaySizeOf,
  isNoCmChannel,
  judgeCmLogoChecks,
  lgdName,
  parseLogoFile,
  parseProgramGenres,
  rankCheckCandidates,
  toMiruneLgd,
  uniformShareOf,
  writeLgd,
} from '@mirune/shared/domain';
import {
  CM_CHECK_EXCLUDED_MAX,
  type CmCheck,
  type CmRecordRef,
  type CmLogoProgress,
  cmCheckExcludedSchema,
  cmCheckRunSchema,
  cmCheckSchema,
  cmFrameSchema,
  cmScanStatsSchema,
  sameCmRecord,
} from '@mirune/shared/queue';
import type { CmLogoJobState } from './signals';

/**
 * ロゴ作りに使える録画の条件（DRが残る、終わった20分以上。30分以上を先に、新しい順）。最短の長さ（ミリ秒）
 *
 * @see docs/design/cm-detection.md §4.9
 */
const RECORDING_MIN_MS = 20 * 60_000;
/** ロゴ作りに使える録画のうち、先に並べる長さ（ミリ秒） */
const RECORDING_PREFERRED_MS = 30 * 60_000;
/** ロゴ作りに使える録画として返す最大の件数 */
const RECORDINGS_MAX = 50;

/** トランザクションの中でも外でも使える接続 */
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/** ロゴの下書きを作る要求 */
export const createLogoSchema = z.object({
  /** 局のID */
  channelId: z.number().int().positive(),
  /** ロゴを作る録画（`recordings.id`。cm-detection.md §4.28） */
  recordingId: z.number().int().positive(),
});

/** 候補の場面を頼む要求。`round`は何回目の候補か */
export const framesRequestSchema = z.object({ round: z.number().int().min(0).max(100) });

/** 解析を始める要求 */
export const scanRequestSchema = z.object({
  /** 範囲を選んだ候補の場面の番号 */
  frameIndex: z.number().int().min(0).max(100),
  /** ロゴの範囲（符号化の画素） */
  rect: z.object({
    x: z.number().int(),
    y: z.number().int(),
    w: z.number().int(),
    h: z.number().int(),
  }),
});

/** 画像の名前の形（encoderが付ける決まった形のみ。ディレクトリの片づけと同じ決まり）。ディレクトリの中のパスはこれだけから作る */
export { CM_LOGO_FILE_NAME };

/** 読み込んだロゴのデータの元のファイルの情報（`cm_logos.params.import`）。元のファイルは残さない */
export const cmLogoImportSchema = z.object({
  /** ファイルの種類（lgd、lgd2、ldp、ldp2、amatsukaze） */
  kind: z.enum(['lgd', 'lgd2', 'ldp', 'ldp2', 'amatsukaze']),
  /** ファイルの名前（表示のため。パスは含めない） */
  fileName: z.string().max(200),
  /** ファイルの中のロゴの名前 */
  name: z.string().max(64),
  /** ファイルの中のロゴの順番（0から） */
  index: z.number().int().nonnegative(),
  /** ファイルの中のロゴの数 */
  count: z.number().int().positive(),
  /** 解析した映像の大きさ（Amatsukazeのデータのみ） */
  sourceFrame: z.object({ width: z.number().int(), height: z.number().int() }).nullable(),
  /** 解析した局のサービスID（Amatsukazeのデータのみ） */
  serviceId: z.number().int().nullable(),
  /** 元のファイルのsha256（同じファイルかを見分けるため） */
  fileSha256: z.string().length(64),
});
/** 読み込んだロゴのデータの元のファイルの情報 */
export type CmLogoImport = z.infer<typeof cmLogoImportSchema>;

/**
 * 読み込んだロゴのデータか判定する
 *
 * @param logo ロゴの行（`params`を持つもの）
 * @returns 読み込んだロゴならtrue
 */
const isImported = (logo: { params: unknown }): boolean =>
  cmLogoImportSchema.safeParse((logo.params as { import?: unknown }).import).success;

/**
 * ロゴが映っていた割合を求める（判定に使った録画の低いほう。ロゴが出ていない録画は外す）
 *
 * @param checks 確かめの結果（保存してある形のまま）
 * @returns 割合。読めなければnull
 * @see docs/design/cm-detection.md §4.19
 */
const minRate = (checks: unknown): number | null => {
  const parsed = cmCheckSchema.array().safeParse(checks);
  if (!parsed.success) return null;
  return judgeCmLogoChecks(parsed.data).lowest;
};

/** 局ごとのロゴの状態 */
export interface CmSkipChannel {
  /** 局のID */
  channelId: number;
  /** 局の名前 */
  name: string;
  /** CMのない局（NHK・放送大学・有料の映画局・通販の局）。一覧で閉じた枠にまとめる（作れなくはしない） */
  noCm: boolean;
  /**
   * 「CM解析する」。オフでもロゴは残る
   *
   * @see docs/design/cm-detection.md §4.23
   */
  detect: boolean;
  /** 使用中のロゴ。なければnull */
  active: {
    /** ロゴのID */
    id: number;
    /** ロゴのバージョン */
    version: number;
    /** 作った日（ISO 8601） */
    createdAt: string;
    /** 使用を始めた日（ISO 8601）。なければnull */
    activatedAt: string | null;
    /** ロゴが映っていた割合 */
    matchRate: number | null;
  } | null;
  /** 作業中（下書き・解析中・確かめ中）のロゴ。なければnull */
  working: { id: number; status: string } | null;
  /** 確かめ済みのロゴ。なければnull */
  ready: { id: number; verdict: CmLogoVerdict | null } | null;
  /** 最も新しい失敗したロゴ（作業中・確かめ済みのロゴがないときのみ）。`error`は失敗の理由の名前 */
  failed: { id: number; error: string | null; createdAt: string } | null;
  /** 使い終わったロゴ（新しい順） */
  previous: { id: number; version: number; createdAt: string; matchRate: number | null }[];
  /** 使用中のロゴが合わなくなった時刻（ISO 8601）。合っていればnull */
  mismatchSince: string | null;
}

/**
 * 全録する局ごとの状態を読む
 *
 * @param db DBの接続
 * @param now 現在時刻
 * @returns 局ごとのロゴの状態
 */
export async function listCmSkipChannels(
  db: Database,
  now: Date = new Date(),
): Promise<CmSkipChannel[]> {
  const list = await db
    .select({
      id: channels.id,
      name: channels.name,
      type: channels.type,
      serviceId: channels.serviceId,
      cmDetection: channels.cmDetection,
    })
    .from(channels)
    .where(logoChannelCondition(now))
    .orderBy(asc(channels.sortOrder), asc(channels.id));
  const logos =
    list.length === 0
      ? []
      : await db
          .select()
          .from(cmLogos)
          .where(
            inArray(
              cmLogos.channelId,
              list.map((c) => c.id),
            ),
          )
          .orderBy(desc(cmLogos.version));
  return list.map((channel) => {
    const mine = logos.filter((logo) => logo.channelId === channel.id);
    const active = mine.find((logo) => logo.status === 'active');
    const working = mine.find((logo) => ['draft', 'scanning', 'checking'].includes(logo.status));
    const ready = mine.find((logo) => logo.status === 'ready');
    const failed =
      working === undefined && ready === undefined
        ? mine.find((logo) => logo.status === 'failed')
        : undefined;
    return {
      channelId: channel.id,
      name: channel.name,
      noCm: isNoCmChannel(channel),
      detect: channel.cmDetection,
      active:
        active === undefined
          ? null
          : {
              id: active.id,
              version: active.version,
              createdAt: active.createdAt.toISOString(),
              activatedAt: active.activatedAt?.toISOString() ?? null,
              matchRate: minRate(active.checks),
            },
      working: working === undefined ? null : { id: working.id, status: working.status },
      ready: ready === undefined ? null : { id: ready.id, verdict: ready.verdict },
      failed:
        failed === undefined
          ? null
          : { id: failed.id, error: failed.error, createdAt: failed.createdAt.toISOString() },
      previous: mine
        .filter((logo) => logo.status === 'retired')
        .map((logo) => ({
          id: logo.id,
          version: logo.version,
          createdAt: logo.createdAt.toISOString(),
          matchRate: minRate(logo.checks),
        })),
      mismatchSince: active?.mismatchSince?.toISOString() ?? null,
    };
  });
}

/**
 * 局の「CM解析する」を切り替える（ロゴは消さない）。順番待ちの取り消しはcoordinatorの片づけが行う
 *
 * @param db DBの接続
 * @param channelId 局のID
 * @param enabled オンにするか
 * @returns 切り替えたらtrue、局がなければfalse
 */
export async function setChannelCmDetection(
  db: Database,
  channelId: number,
  enabled: boolean,
): Promise<boolean> {
  const rows = await db
    .update(channels)
    .set({ cmDetection: enabled })
    .where(eq(channels.id, channelId))
    .returning({ id: channels.id });
  return rows.length > 0;
}

/** ロゴ作り・確かめに使う録画 */
export interface CmSkipRecording {
  /** 録画のID（`recordings.id`）。全録の記録も予約で録ったDRも、これで指す */
  recordingId: number;
  /** 番組のID */
  programId: number;
  /** 番組名 */
  name: string;
  /** 番組の開始時刻（ISO 8601） */
  startAt: string;
  /** 録画の長さ（ミリ秒） */
  durationMs: number;
}

/** DRのファイルを読める条件。全録の記録（`available`）と、予約で録ったDR（`recorded`。ファイルがある） */
const readableBroadcast = or(
  eq(programMedia.status, 'available'),
  and(eq(programMedia.status, 'recorded'), sql`${programMedia.path} is not null`),
);

/**
 * 局に、ロゴを作れる録画があるか、ロゴがすでにあるかの条件を作る。局の一覧と「作る」の入口が同じ決まりを使う。
 * 全録している局に加えて、全録から外した局・予約でしか録らない局も、予約で録ったDRなどからロゴを作れる。
 *
 * @param now 現在時刻
 * @returns where句の条件
 */
const logoChannelCondition = (now: Date) =>
  and(
    or(
      eq(channels.timeshiftEnabled, true),
      sql`exists (select 1 from ${cmLogos} where ${cmLogos.channelId} = ${channels.id})`,
      sql`exists (
        select 1 from ${programMedia} join ${programs} on ${programs.id} = ${programMedia.programId}
        where ${programs.channelId} = ${channels.id} and ${programMedia.kind} = 'broadcast'
          and ${programMedia.status} = 'recorded' and ${programMedia.deletedAt} is null
          and ${programMedia.path} is not null and ${programMedia.recordedTo} < ${now.toISOString()}::timestamptz
      )`,
    ),
  );

/**
 * ロゴを作れる録画を読む（30分以上を先に、新しい順）
 *
 * @param db DBの接続（トランザクションでもよい）
 * @param channelId 局のID
 * @param now 現在時刻
 * @returns 録画の一覧
 */
async function listLogoRecordingRows(
  db: Database | Tx,
  channelId: number,
  now: Date,
): Promise<CmSkipRecording[]> {
  const rows = await db
    .select({ media: programMedia, name: programs.name, startAt: programs.startAt })
    .from(programMedia)
    .innerJoin(programs, eq(programMedia.programId, programs.id))
    .where(
      and(
        eq(programs.channelId, channelId),
        eq(programMedia.kind, 'broadcast'),
        readableBroadcast,
        isNull(programMedia.deletedAt),
        gte(programMedia.durationMs, RECORDING_MIN_MS),
        lt(programMedia.recordedTo, now),
      ),
    )
    .orderBy(
      desc(sql`${programMedia.durationMs} >= ${RECORDING_PREFERRED_MS}`),
      desc(programMedia.recordedFrom),
    )
    .limit(RECORDINGS_MAX);
  return rows.map(({ media, name, startAt }) => ({
    recordingId: media.recordingId,
    programId: media.programId,
    name,
    startAt: startAt.toISOString(),
    durationMs: media.durationMs ?? 0,
  }));
}

/**
 * 局のロゴを作れる録画を読む
 *
 * @param db DBの接続（トランザクションでもよい）
 * @param channelId 局のID
 * @param now 現在時刻
 * @returns 録画の一覧
 */
export async function listLogoRecordings(
  db: Database | Tx,
  channelId: number,
  now: Date,
): Promise<CmSkipRecording[]> {
  return listLogoRecordingRows(db, channelId, now);
}

/** {@link createLogo}の結果。失敗は、局がない・録画がない・作業中のロゴがある */
export type CreateLogoResult =
  { ok: true; id: number } | { ok: false; error: 'not_found' | 'no_recording' | 'working_exists' };

/**
 * 下書きを作る（作業中のロゴが局にあれば作らない）
 *
 * @param db DBの接続
 * @param input 局とロゴを作る録画
 * @param userId 作る人のID。なければnull
 * @param now 現在時刻
 * @returns 作った下書きのID、または失敗の理由
 * @throws {@link Error} ロゴの行を作れなかったとき
 */
export async function createLogo(
  db: Database,
  input: z.infer<typeof createLogoSchema>,
  userId: number | null,
  now: Date,
): Promise<CreateLogoResult> {
  return db.transaction(async (tx) => {
    const [channel] = await tx
      .select({ id: channels.id })
      .from(channels)
      .where(and(eq(channels.id, input.channelId), logoChannelCondition(now)))
      .for('update');
    if (channel === undefined) return { ok: false, error: 'not_found' };
    const [working] = await tx
      .select({ id: cmLogos.id })
      .from(cmLogos)
      .where(
        and(
          eq(cmLogos.channelId, channel.id),
          inArray(cmLogos.status, ['draft', 'scanning', 'checking']),
        ),
      );
    if (working !== undefined) return { ok: false, error: 'working_exists' };
    const candidates = await listLogoRecordingRows(tx, channel.id, now);
    const recording = candidates.find((r) => r.recordingId === input.recordingId);
    if (recording === undefined) return { ok: false, error: 'no_recording' };
    const [latest] = await tx
      .select({ version: max(cmLogos.version) })
      .from(cmLogos)
      .where(eq(cmLogos.channelId, channel.id));
    const [row] = await tx
      .insert(cmLogos)
      .values({
        channelId: channel.id,
        version: (latest?.version ?? 0) + 1,
        status: 'draft',
        sourceRecordingId: recording.recordingId,
        sourceProgramId: recording.programId,
        createdBy: userId,
      })
      .returning({ id: cmLogos.id });
    if (row === undefined) throw new Error('ロゴの行を作れなかった');
    return { ok: true, id: row.id };
  });
}

/** 候補の場面の一覧と、選んだ場面 */
const framesSchema = z.object({
  round: z.number().int().nonnegative(),
  items: z.array(cmFrameSchema),
  selected: z.number().int().nonnegative().nullable(),
});

/** ロゴ1つの詳細（画面が読む） */
export interface CmLogoDetail {
  /** ロゴのID */
  id: number;
  /** 局のID */
  channelId: number;
  /** ロゴのバージョン（局ごとに増える） */
  version: number;
  /** ロゴの状態 */
  status: string;
  /** 確かめの判定。まだなければnull */
  verdict: CmLogoVerdict | null;
  /** 使用できるか */
  canActivate: boolean;
  /** 符号化の大きさ（画素）。まだ分からなければnull */
  frame: { width: number; height: number } | null;
  /** 表示の大きさ（16:9、画素）。まだ分からなければnull */
  display: { width: number; height: number } | null;
  /** ロゴの範囲（符号化の画素）。まだ選んでいなければnull */
  rect: { x: number; y: number; w: number; h: number } | null;
  /** ロゴを作った録画（録画の番号。古い行は空のことがある）と番組 */
  source: { recordingId: number | null; programId: number | null };
  /** 候補の場面。まだなければnull */
  frames: z.infer<typeof framesSchema> | null;
  /** 解析の統計と見本の画像の名前。まだなければnull */
  scan: (z.infer<typeof cmScanStatsSchema> & { preview: string }) | null;
  /**
   * 読み込んだロゴのデータなら、元のファイルの情報。録画から作ったロゴはnull
   *
   * @see docs/design/cm-detection.md §4.17
   */
  imported: CmLogoImport | null;
  /** 確かめの結果（録画ごと） */
  checks: z.infer<typeof cmCheckSchema>[];
  /**
   * 確かめの判定の中身（ロゴが出ていない録画の数、判定を下げた理由。cm-detection.md §4.19）。画面がバナーの文と注意を選ぶのに使う。
   * 判定そのものは`verdict`（登録したときのもの）
   */
  judgement: CmLogoJudgement;
  /** 解析した録画の、ロゴの周りが単色の場面の割合（cm-detection.md §4.19）。読み込んだロゴと解析の前はnull */
  uniformShare: number | null;
  /** 利用者が1本を入れ替えた確かめの途中か（中止すると結果の確認に戻る。cm-detection.md §4.19） */
  recheck: boolean;
  /** 「ほかの録画で確かめる」の候補（結果の確認のときのみ。使いたい順。cm-detection.md §4.19） */
  recheckCandidates: CmSkipRecording[];
  /** 確かめた録画の番組名と日時（代わりの録画・入れ替えた録画は、ロゴを作る録画の一覧にないことがあるため） */
  checkRecordings: CmSkipRecording[];
  /** いまの確かめで、ロゴが出ていない録画の代わりを自動で確かめた数（cm-detection.md §4.19） */
  checkReplacements: number;
  /** 失敗の理由の名前。失敗していなければnull */
  error: string | null;
  /** 解析・確かめを始めた回数 */
  attempt: number;
  /** 作った時刻（ISO 8601） */
  createdAt: string;
  /** 使用を始めた時刻（ISO 8601）。なければnull */
  activatedAt: string | null;
}

/**
 * ロゴ1つの詳細を読む
 *
 * @param db DBの接続
 * @param id ロゴのID
 * @param now 現在時刻
 * @returns 詳細。ロゴがなければnull
 */
export async function getLogo(
  db: Database,
  id: number,
  now: Date = new Date(),
): Promise<CmLogoDetail | null> {
  const [logo] = await db.select().from(cmLogos).where(eq(cmLogos.id, id));
  if (logo === undefined) return null;
  const frames = framesSchema.safeParse(logo.frames);
  const scan = cmScanStatsSchema.extend({ preview: z.string() }).safeParse(logo.scan);
  const checks = cmCheckSchema.array().safeParse(logo.checks);
  const uniformShare = scan.success ? uniformShareOf(scan.data) : null;
  const checkList = await withRecordingIds(db, checks.success ? checks.data : []);
  const run = cmCheckRunSchema.safeParse((logo.params as { checkRun?: unknown }).checkRun);
  const imported = cmLogoImportSchema.safeParse((logo.params as { import?: unknown }).import);
  const frame =
    logo.frameWidth === null || logo.frameHeight === null
      ? null
      : { width: logo.frameWidth, height: logo.frameHeight };
  const attempt = (logo.params as { attempt?: unknown }).attempt;
  return {
    id: logo.id,
    channelId: logo.channelId,
    version: logo.version,
    status: logo.status,
    verdict: logo.verdict,
    canActivate:
      logo.status === 'ready' ? canActivateCmLogo(logo.verdict) : logo.status === 'retired',
    frame,
    display: frame === null ? null : displaySizeOf(frame),
    rect:
      logo.rectX === null || logo.rectY === null || logo.rectW === null || logo.rectH === null
        ? null
        : { x: logo.rectX, y: logo.rectY, w: logo.rectW, h: logo.rectH },
    source: { recordingId: logo.sourceRecordingId, programId: logo.sourceProgramId },
    frames: frames.success ? frames.data : null,
    scan: scan.success ? scan.data : null,
    imported: imported.success ? imported.data : null,
    checks: checkList,
    judgement: judgeCmLogoChecks(checkList, { uniformShare }),
    uniformShare,
    recheck: logo.status === 'checking' && run.success && run.data.mode === 'recheck',
    recheckCandidates:
      logo.status === 'ready' ? await listRecheckCandidates(db, logo, checkList, now) : [],
    checkRecordings: await checkRecordingsOf(db, checkList),
    checkReplacements: run.success && run.data.mode === 'initial' ? run.data.replacements : 0,
    error: logo.error,
    attempt: typeof attempt === 'number' ? attempt : 0,
    createdAt: logo.createdAt.toISOString(),
    activatedAt: logo.activatedAt?.toISOString() ?? null,
  };
}

/**
 * 確かめの項目に録画のIDを足して返す。古い項目（録画のIDがない）は、記録の番号から録画を引く。
 * 引けない項目はそのまま（記録の番号だけで読む）
 *
 * @param db DBの接続（トランザクションでもよい）
 * @param checks 確かめの項目
 * @returns 録画のIDを足した項目
 */
async function withRecordingIds(db: Database | Tx, checks: readonly CmCheck[]): Promise<CmCheck[]> {
  const out: CmCheck[] = [];
  for (const check of checks) {
    if (
      check.recordingId !== undefined ||
      check.recorder === undefined ||
      check.recordId === undefined
    ) {
      out.push(check);
      continue;
    }
    const [found] = await db
      .select({ id: recordings.id })
      .from(recordings)
      .where(
        and(
          eq(recordings.mirakcRecorder, check.recorder),
          eq(recordings.mirakcRecordId, check.recordId),
        ),
      );
    out.push(found === undefined ? check : { ...check, recordingId: found.id });
  }
  return out;
}

/**
 * 確かめた録画の番組名と日時を読む（録画のIDと番組の行が残っているもの）
 *
 * @param db DBの接続
 * @param checks 確かめの項目
 * @returns 録画の一覧
 */
async function checkRecordingsOf(
  db: Database,
  checks: readonly CmCheck[],
): Promise<CmSkipRecording[]> {
  const ids = [...new Set(checks.flatMap((c) => (c.programId === null ? [] : [c.programId])))];
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: programs.id, name: programs.name, startAt: programs.startAt })
    .from(programs)
    .where(inArray(programs.id, ids));
  return checks.flatMap((check) => {
    const row = rows.find((r) => r.id === check.programId);
    return row === undefined || check.recordingId === undefined
      ? []
      : [
          {
            recordingId: check.recordingId,
            programId: row.id,
            name: row.name,
            startAt: row.startAt.toISOString(),
            durationMs: check.durationMs,
          },
        ];
  });
}

/**
 * いまの段階のジョブの種類を返す（進み具合を読むジョブ）
 *
 * @param status ロゴの状態
 * @returns ジョブの種類。ジョブのない状態ならnull
 */
export function currentJobKind(status: string): 'logo-frames' | 'logo-scan' | 'logo-check' | null {
  if (status === 'draft') return 'logo-frames';
  if (status === 'scanning') return 'logo-scan';
  if (status === 'checking') return 'logo-check';
  return null;
}

/** ロゴの操作の結果。失敗は、ロゴがない・今の状態では操作できない・範囲が決まりに合わない */
export type StepResult = { ok: true } | { ok: false; error: 'not_found' | 'conflict' | 'bad_rect' };

/**
 * 別の候補の場面を頼める状態か確かめる（下書きのみ）
 *
 * @param db DBの接続
 * @param id ロゴのID
 * @returns 頼めるなら`ok: true`、そうでなければ失敗の理由
 */
export async function canRequestFrames(db: Database, id: number): Promise<StepResult> {
  const [logo] = await db
    .select({ status: cmLogos.status })
    .from(cmLogos)
    .where(eq(cmLogos.id, id));
  if (logo === undefined) return { ok: false, error: 'not_found' };
  return logo.status === 'draft' ? { ok: true } : { ok: false, error: 'conflict' };
}

/**
 * 矩形を検証して解析中にする（下書き・確かめ済み・失敗から。「範囲を選び直す」も同じ）。
 * 作業中のロゴがほかにあれば409。選んだ場面は`frames.selected`に残す
 *
 * @param db DBの接続
 * @param id ロゴのID
 * @param input 選んだ場面と範囲
 * @returns 成功なら`ok: true`。失敗は理由。範囲が決まりに合わないときは`problem`に内容を添える
 */
export async function startScan(
  db: Database,
  id: number,
  input: z.infer<typeof scanRequestSchema>,
): Promise<StepResult & { problem?: string }> {
  return db.transaction(async (tx) => {
    const [logo] = await tx.select().from(cmLogos).where(eq(cmLogos.id, id)).for('update');
    if (logo === undefined) return { ok: false, error: 'not_found' };
    if (!['draft', 'ready', 'failed'].includes(logo.status))
      return { ok: false, error: 'conflict' };
    if (logo.frameWidth === null || logo.frameHeight === null)
      return { ok: false, error: 'conflict' };
    // 読み込んだロゴのデータは解析しない（解析すれば読み込んだデータを上書きしてしまう）
    if (isImported(logo)) return { ok: false, error: 'conflict' };
    const problem = checkLogoRect(input.rect, { width: logo.frameWidth, height: logo.frameHeight });
    if (problem !== null) return { ok: false, error: 'bad_rect', problem };
    if (logo.status !== 'draft') {
      const [other] = await tx
        .select({ id: cmLogos.id })
        .from(cmLogos)
        .where(
          and(
            eq(cmLogos.channelId, logo.channelId),
            ne(cmLogos.id, logo.id),
            inArray(cmLogos.status, ['draft', 'scanning', 'checking']),
          ),
        );
      if (other !== undefined) return { ok: false, error: 'conflict' };
    }
    const frames = framesSchema.safeParse(logo.frames);
    await tx
      .update(cmLogos)
      .set({
        status: 'scanning',
        rectX: input.rect.x,
        rectY: input.rect.y,
        rectW: input.rect.w,
        rectH: input.rect.h,
        frames: frames.success ? { ...frames.data, selected: input.frameIndex } : logo.frames,
        verdict: null,
        error: null,
      })
      .where(eq(cmLogos.id, logo.id));
    return { ok: true };
  });
}

// ---- 確かめの1本の入れ替え（cm-detection.md §4.19） ----

/** 確かめに使える録画の最短の長さ（ミリ秒。coordinatorの`chooseCheckTargets`と同じ） */
const CHECK_MIN_MS = 20 * 60_000;
/** 上書きの見込みがこの時間（ミリ秒）より近い録画は取り出せないので、確かめに使わない */
const CHECK_OVERWRITE_MARGIN_MS = 30 * 60_000;
/** 「ほかの録画で確かめる」の候補の最大の件数 */
const RECHECK_CANDIDATES_MAX = 60;

/** `cm_logos`テーブルの1行 */
type LogoRow = typeof cmLogos.$inferSelect;

/**
 * 「ほかの録画で確かめる」の候補：同じ局の確かめに使える録画のうち、解析に使った録画・確かめた録画・入れ替えて外した
 * 録画を除いたもの。通販の番組を外し、自動で選ぶときと同じ順（`rankCheckCandidates`）に並べる
 *
 * @param db DBの接続（トランザクションでもよい）
 * @param logo ロゴの行
 * @param checks いまの確かめの項目
 * @param now 現在時刻
 * @returns 候補の録画（使いたい順）
 */
export async function listRecheckCandidates(
  db: Database | Tx,
  logo: LogoRow,
  checks: readonly CmCheck[],
  now: Date,
): Promise<CmSkipRecording[]> {
  const rows = await db
    .select({
      media: programMedia,
      recording: recordings,
      name: programs.name,
      seriesId: programs.seriesId,
      genres: programs.genres,
      startAt: programs.startAt,
    })
    .from(programMedia)
    .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
    .innerJoin(programs, eq(programMedia.programId, programs.id))
    .where(
      and(
        eq(programs.channelId, logo.channelId),
        eq(programMedia.kind, 'broadcast'),
        readableBroadcast,
        isNull(programMedia.deletedAt),
        gte(programMedia.durationMs, CHECK_MIN_MS),
        lt(programMedia.recordedTo, now),
        // 予約で録ったDRは上書きされないので、見込みの時刻はない
        or(
          isNull(programMedia.estimatedOverwriteAt),
          gte(
            programMedia.estimatedOverwriteAt,
            new Date(now.getTime() + CHECK_OVERWRITE_MARGIN_MS),
          ),
        ),
      ),
    )
    .orderBy(desc(programMedia.recordedFrom), desc(programMedia.id))
    .limit(RECHECK_CANDIDATES_MAX);
  const excludedParsed = cmCheckExcludedSchema.safeParse(
    (logo.params as { checkExcluded?: unknown }).checkExcluded,
  );
  const excluded: CmRecordRef[] = [
    logo.sourceRecordingId === null ? {} : { recordingId: logo.sourceRecordingId },
    ...checks,
    ...(excludedParsed.success ? excludedParsed.data : []),
  ];
  const candidates = rows.flatMap(({ media, recording, name, seriesId, genres, startAt }) => {
    // 確かめの記録の古い項目は記録の番号のみなので、録画の行の記録の番号も添えて比べる
    const ref: CmRecordRef = {
      recordingId: media.recordingId,
      ...(recording.mirakcRecorder === null ? {} : { recorder: recording.mirakcRecorder }),
      ...(recording.mirakcRecordId === null ? {} : { recordId: recording.mirakcRecordId }),
    };
    if (excluded.some((e) => sameCmRecord(e, ref))) return [];
    return [
      {
        recordingId: media.recordingId,
        programId: media.programId,
        name,
        startAt: startAt.toISOString(),
        durationMs: media.durationMs ?? 0,
        seriesKey: checkSeriesKey({ seriesId, name }),
        genres: parseProgramGenres(genres),
      },
    ];
  });
  const [source] =
    logo.sourceProgramId === null
      ? []
      : await db
          .select({ name: programs.name, seriesId: programs.seriesId, genres: programs.genres })
          .from(programs)
          .where(eq(programs.id, logo.sourceProgramId));
  return rankCheckCandidates(
    candidates,
    source === undefined
      ? null
      : { seriesKey: checkSeriesKey(source), genres: parseProgramGenres(source.genres) },
    candidates.length,
  ).map(({ recordingId, programId, name, startAt, durationMs }) => ({
    recordingId,
    programId,
    name,
    startAt,
    durationMs,
  }));
}

/** 録画を指す参照 */
const recordRefSchema = z.object({ recordingId: z.number().int().positive() });

/** 確かめの1本を入れ替える要求 */
export const recheckRequestSchema = z.object({
  /** 入れ替える確かめの1本（解析に使った録画は入れ替えられない） */
  from: recordRefSchema,
  /** 代わりに確かめる録画（{@link listRecheckCandidates}の1本） */
  to: recordRefSchema,
});

/** {@link startRecheck}の結果 */
export type RecheckResult =
  { ok: true } | { ok: false; error: 'not_found' | 'conflict' | 'bad_target' | 'no_recording' };

/**
 * 確かめの1本を、利用者が選んだ録画に入れ替えて確かめ直す（結果の確認のときのみ）。入れ替える1本を結果から外し
 * （`params.checkExcluded`に控え、自動でも選ばない）、確かめ中にする。代わりの1本はcoordinatorが積む
 * （`request-cm-logo`、`step: recheck`）。作業中のロゴが局にほかにあれば409
 *
 * @param db DBの接続
 * @param id ロゴのID
 * @param input 入れ替える1本と、代わりの録画
 * @param now 現在時刻
 * @returns 成功なら`ok: true`、失敗は理由
 */
export async function startRecheck(
  db: Database,
  id: number,
  input: z.infer<typeof recheckRequestSchema>,
  now: Date,
): Promise<RecheckResult> {
  return db.transaction(async (tx) => {
    const [logo] = await tx.select().from(cmLogos).where(eq(cmLogos.id, id)).for('update');
    if (logo === undefined) return { ok: false, error: 'not_found' };
    if (logo.status !== 'ready' || logo.lgd === null) return { ok: false, error: 'conflict' };
    const parsed = cmCheckSchema.array().safeParse(logo.checks);
    const checks = await withRecordingIds(tx, parsed.success ? parsed.data : []);
    const from = checks.find((check) => sameCmRecord(check, input.from));
    if (from === undefined || from.source) return { ok: false, error: 'bad_target' };
    const candidates = await listRecheckCandidates(tx, logo, checks, now);
    if (!candidates.some((c) => c.recordingId === input.to.recordingId)) {
      return { ok: false, error: 'no_recording' };
    }
    const [other] = await tx
      .select({ id: cmLogos.id })
      .from(cmLogos)
      .where(
        and(
          eq(cmLogos.channelId, logo.channelId),
          ne(cmLogos.id, logo.id),
          inArray(cmLogos.status, ['draft', 'scanning', 'checking']),
        ),
      );
    if (other !== undefined) return { ok: false, error: 'conflict' };
    const excludedParsed = cmCheckExcludedSchema.safeParse(
      (logo.params as { checkExcluded?: unknown }).checkExcluded,
    );
    const excluded = [
      ...(excludedParsed.success ? excludedParsed.data : []),
      {
        ...(from.recordingId === undefined ? {} : { recordingId: from.recordingId }),
        ...(from.recorder === undefined ? {} : { recorder: from.recorder }),
        ...(from.recordId === undefined ? {} : { recordId: from.recordId }),
      },
    ].slice(-CM_CHECK_EXCLUDED_MAX);
    await tx
      .update(cmLogos)
      .set({
        status: 'checking',
        verdict: null,
        error: null,
        checks: checks.filter((check) => check !== from),
        params: sql`${cmLogos.params} || ${JSON.stringify({
          checkExcluded: excluded,
          checkRun: {
            mode: 'recheck',
            replacements: 0,
            target: { recordingId: input.to.recordingId },
          },
        })}::jsonb`,
      })
      .where(eq(cmLogos.id, logo.id));
    return { ok: true };
  });
}

// ---- 既存のロゴのデータの読み込み（cm-detection.md §4.17） ----

/** ロゴのデータを読み込む要求。`index`はファイルの中のロゴの順番 */
export const importLogoSchema = createLogoSchema.extend({
  index: z.number().int().min(0).max(1000),
});

/** {@link importLogo}の結果。失敗は理由と、ファイル・ロゴの問題 */
export type ImportLogoResult =
  | { ok: true; id: number }
  | {
      ok: false;
      error: 'not_found' | 'no_recording' | 'working_exists' | 'bad_file' | 'bad_logo';
      reason?: LogoFileError | ImportedLogoProblem;
    };

/**
 * ファイルの名前から、表示に使う部分を取り出す（パスを除いた200文字まで）。制御文字は外す
 *
 * @param name 元のファイルの名前
 * @returns 表示に使う名前
 */
export function displayFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex -- 制御文字を外す
  return Array.from(base.replace(/[\u0000-\u001f\u007f]/g, ''))
    .slice(0, 200)
    .join('');
}

/**
 * 読み込んだファイルのロゴを1つ、Miruneの形（ver0.1）に直して下書きを作る。元のファイルは保存しない。
 * 下書きは録画から作るときと同じく候補の場面を出し（位置を重ねて見せる画面）、確かめ（{@link startImportCheck}）へ進む
 *
 * @param db DBの接続
 * @param input 局、ロゴを作る録画、ファイルの中のロゴの順番
 * @param file 読み込んだファイルの名前と中身
 * @param userId 読み込む人のID。なければnull
 * @param now 現在時刻
 * @returns 作った下書きのID、または失敗の理由
 * @throws {@link Error} ロゴの行を作れなかったとき
 */
export async function importLogo(
  db: Database,
  input: z.infer<typeof importLogoSchema>,
  file: { name: string; bytes: Uint8Array },
  userId: number | null,
  now: Date,
): Promise<ImportLogoResult> {
  const parsed = parseLogoFile(file.bytes);
  if (!parsed.ok) return { ok: false, error: 'bad_file', reason: parsed.error };
  const logo = parsed.file.logos.find((l) => l.index === input.index);
  if (logo === undefined) return { ok: false, error: 'bad_logo' };
  if (logo.problem !== null) return { ok: false, error: 'bad_logo', reason: logo.problem };
  const info: CmLogoImport = {
    kind: parsed.file.kind,
    fileName: displayFileName(file.name),
    name: logo.name,
    index: logo.index,
    count: parsed.file.logos.length,
    sourceFrame: parsed.file.amatsukaze?.frame ?? null,
    serviceId: parsed.file.amatsukaze?.serviceId ?? null,
    fileSha256: createHash('sha256').update(file.bytes).digest('hex'),
  };
  return db.transaction(async (tx) => {
    const [channel] = await tx
      .select({ id: channels.id, serviceId: channels.serviceId })
      .from(channels)
      .where(and(eq(channels.id, input.channelId), logoChannelCondition(now)))
      .for('update');
    if (channel === undefined) return { ok: false, error: 'not_found' };
    const [working] = await tx
      .select({ id: cmLogos.id })
      .from(cmLogos)
      .where(
        and(
          eq(cmLogos.channelId, channel.id),
          inArray(cmLogos.status, ['draft', 'scanning', 'checking']),
        ),
      );
    if (working !== undefined) return { ok: false, error: 'working_exists' };
    const candidates = await listLogoRecordingRows(tx, channel.id, now);
    const recording = candidates.find((r) => r.recordingId === input.recordingId);
    if (recording === undefined) return { ok: false, error: 'no_recording' };
    const [latest] = await tx
      .select({ version: max(cmLogos.version) })
      .from(cmLogos)
      .where(eq(cmLogos.channelId, channel.id));
    const [row] = await tx
      .insert(cmLogos)
      .values({
        channelId: channel.id,
        version: (latest?.version ?? 0) + 1,
        status: 'draft',
        sourceRecordingId: recording.recordingId,
        sourceProgramId: recording.programId,
        rectX: logo.x,
        rectY: logo.y,
        rectW: logo.w,
        rectH: logo.h,
        params: { import: info },
        createdBy: userId,
      })
      .returning({ id: cmLogos.id });
    if (row === undefined) throw new Error('ロゴの行を作れなかった');
    // 名前は録画から作るロゴと同じ形（mirune-<局のservice_id>-<ロゴのid>）にするため、行を作ってから書く
    const lgd = Buffer.from(writeLgd(toMiruneLgd(logo, lgdName(channel.serviceId, row.id))));
    await tx
      .update(cmLogos)
      .set({ lgd, lgdSha256: createHash('sha256').update(lgd).digest('hex') })
      .where(eq(cmLogos.id, row.id));
    return { ok: true, id: row.id };
  });
}

/** {@link startImportCheck}の結果 */
export type ImportCheckResult =
  | { ok: true }
  | { ok: false; error: 'not_found' | 'conflict' | 'bad_fit'; problem?: ImportedLogoFitProblem };

/**
 * 読み込んだロゴのデータで確かめを始める（下書き・確かめ済み・失敗から。「もう一度確認する」も同じ）。
 * 候補の場面が届いて録画の大きさが分かっていて、ロゴが映像の中に収まるときのみ。作業中のロゴがほかにあれば409
 *
 * @param db DBの接続
 * @param id ロゴのID
 * @returns 成功なら`ok: true`、失敗は理由（収まらないときは`problem`）
 */
export async function startImportCheck(db: Database, id: number): Promise<ImportCheckResult> {
  return db.transaction(async (tx) => {
    const [logo] = await tx.select().from(cmLogos).where(eq(cmLogos.id, id)).for('update');
    if (logo === undefined) return { ok: false, error: 'not_found' };
    const info = cmLogoImportSchema.safeParse((logo.params as { import?: unknown }).import);
    if (!info.success || logo.lgd === null) return { ok: false, error: 'conflict' };
    if (!['draft', 'ready', 'failed'].includes(logo.status))
      return { ok: false, error: 'conflict' };
    if (
      logo.frameWidth === null ||
      logo.frameHeight === null ||
      logo.rectX === null ||
      logo.rectY === null ||
      logo.rectW === null ||
      logo.rectH === null
    ) {
      return { ok: false, error: 'conflict' };
    }
    const problem = checkImportedLogoFit(
      { x: logo.rectX, y: logo.rectY, w: logo.rectW, h: logo.rectH },
      { width: logo.frameWidth, height: logo.frameHeight },
      info.data.sourceFrame,
    );
    if (problem !== null) return { ok: false, error: 'bad_fit', problem };
    if (logo.status !== 'draft') {
      const [other] = await tx
        .select({ id: cmLogos.id })
        .from(cmLogos)
        .where(
          and(
            eq(cmLogos.channelId, logo.channelId),
            ne(cmLogos.id, logo.id),
            inArray(cmLogos.status, ['draft', 'scanning', 'checking']),
          ),
        );
      if (other !== undefined) return { ok: false, error: 'conflict' };
    }
    await tx
      .update(cmLogos)
      .set({ status: 'checking', checks: [], verdict: null, error: null })
      .where(eq(cmLogos.id, logo.id));
    return { ok: true };
  });
}

/**
 * ロゴのデータ（Miruneの形）を読む。画面がロゴの絵と位置を描くのに使う
 *
 * @param db DBの接続
 * @param id ロゴのID
 * @returns ロゴのデータ。なければnull
 */
export async function logoData(db: Database, id: number): Promise<Uint8Array | null> {
  const [row] = await db.select({ lgd: cmLogos.lgd }).from(cmLogos).where(eq(cmLogos.id, id));
  return row?.lgd ?? null;
}

/**
 * 中止：解析中・確かめ中を下書きに戻す。下書きならそのまま（何度押しても同じ）。
 * 1本を入れ替えた確かめ（cm-detection.md §4.19）の中止は、入れ替える前の残りの結果で判定し直して結果の確認に戻す
 *
 * @param db DBの接続
 * @param id ロゴのID
 * @returns 成功なら`ok: true`、失敗は理由
 */
export async function cancelLogo(db: Database, id: number): Promise<StepResult> {
  const [logo] = await db.select().from(cmLogos).where(eq(cmLogos.id, id));
  if (logo === undefined) return { ok: false, error: 'not_found' };
  if (logo.status === 'draft') return { ok: true };
  if (!['scanning', 'checking'].includes(logo.status)) return { ok: false, error: 'conflict' };
  const run = cmCheckRunSchema.safeParse((logo.params as { checkRun?: unknown }).checkRun);
  if (logo.status === 'checking' && run.success && run.data.mode === 'recheck') {
    const checks = cmCheckSchema.array().safeParse(logo.checks);
    const scan = cmScanStatsSchema.safeParse(logo.scan);
    const { verdict } = judgeCmLogoChecks(checks.success ? checks.data : [], {
      uniformShare: scan.success ? uniformShareOf(scan.data) : null,
    });
    await db
      .update(cmLogos)
      .set(
        verdict === null
          ? { status: 'failed', error: 'record_gone' }
          : { status: 'ready', verdict, error: null },
      )
      .where(and(eq(cmLogos.id, id), eq(cmLogos.status, 'checking')));
    return { ok: true };
  }
  await db
    .update(cmLogos)
    .set({ status: 'draft' })
    .where(and(eq(cmLogos.id, id), inArray(cmLogos.status, ['scanning', 'checking'])));
  return { ok: true };
}

/**
 * このロゴを使う（確かめ済みで「合っていません」でないもの）／前のロゴに戻す（使い終わったもの）。
 * 同じ局・同じ大きさの使用中のロゴは使い終わりにする。
 * 確かめの結果の登録とさかのぼる番組の検出（cm-detection.md §4.9）は、呼び出す側が積む`request-cm-logo`（publish）でcoordinatorが行う
 *
 * @param db DBの接続
 * @param id ロゴのID
 * @param now 現在時刻
 * @returns 成功なら`ok: true`、失敗は理由
 */
export async function activateLogo(db: Database, id: number, now: Date): Promise<StepResult> {
  return db.transaction(async (tx) => {
    const [logo] = await tx.select().from(cmLogos).where(eq(cmLogos.id, id)).for('update');
    if (logo === undefined) return { ok: false, error: 'not_found' };
    const allowed =
      (logo.status === 'ready' && canActivateCmLogo(logo.verdict)) || logo.status === 'retired';
    if (!allowed || logo.lgd === null || logo.frameWidth === null || logo.frameHeight === null) {
      return { ok: false, error: 'conflict' };
    }
    await tx
      .update(cmLogos)
      .set({ status: 'retired', retiredAt: now })
      .where(
        and(
          eq(cmLogos.channelId, logo.channelId),
          eq(cmLogos.frameWidth, logo.frameWidth),
          eq(cmLogos.frameHeight, logo.frameHeight),
          eq(cmLogos.status, 'active'),
        ),
      );
    await tx
      .update(cmLogos)
      .set({ status: 'active', activatedAt: now, retiredAt: null })
      .where(eq(cmLogos.id, logo.id));
    return { ok: true };
  });
}

/**
 * 局のCMを探すのをやめる（使用中のロゴを使い終わりにする）
 *
 * @param db DBの接続
 * @param channelId 局のID
 * @param now 現在時刻
 * @returns 使い終わりにしたロゴの数
 */
export async function stopChannel(db: Database, channelId: number, now: Date): Promise<number> {
  const rows = await db
    .update(cmLogos)
    .set({ status: 'retired', retiredAt: now })
    .where(and(eq(cmLogos.channelId, channelId), eq(cmLogos.status, 'active')))
    .returning({ id: cmLogos.id });
  return rows.length;
}

/**
 * 作業中・失敗・確かめ済み・使い終わったロゴを消す（使用中は消せない）
 *
 * @param db DBの接続
 * @param id ロゴのID
 * @returns 成功なら`ok: true`、失敗は理由
 */
export async function deleteLogo(db: Database, id: number): Promise<StepResult> {
  const [logo] = await db
    .select({ status: cmLogos.status })
    .from(cmLogos)
    .where(eq(cmLogos.id, id));
  if (logo === undefined) return { ok: false, error: 'not_found' };
  if (logo.status === 'active') return { ok: false, error: 'conflict' };
  await db.delete(cmLogos).where(and(eq(cmLogos.id, id), ne(cmLogos.status, 'active')));
  return { ok: true };
}

/**
 * 画像のパスを組み立てる。形式は`<保存先>/cm-logos/<局>/<ロゴ>/<名前>`で、名前は決まった形だけ
 *
 * @param db DBの接続
 * @param id ロゴのID
 * @param name 画像の名前
 * @returns パス。名前が決まった形でない、またはロゴ・保存先がなければnull
 */
export async function logoFilePath(db: Database, id: number, name: string): Promise<string | null> {
  if (!CM_LOGO_FILE_NAME.test(name)) return null;
  const [row] = await db
    .select({ channelId: cmLogos.channelId, path: storages.path })
    .from(cmLogos)
    .innerJoin(storages, eq(cmLogos.storageId, storages.id))
    .where(eq(cmLogos.id, id));
  if (row === undefined) return null;
  return `${row.path.replace(/\/+$/, '')}/cm-logos/${row.channelId}/${id}/${name}`;
}

/** 解析・確かめが始まらずに待っている理由（画面に出す形。ほかのロゴは局の名前にする）。 */
export type CmLogoWait =
  | { kind: 'logo'; channelName: string; step: 'logo-scan' | 'logo-check' }
  | { kind: 'urgent' }
  | { kind: 'update' };

/** 画面に渡すロゴ作りのジョブの状態 */
export interface CmLogoJobView {
  /** ジョブの状態 */
  state: string;
  /** 進み具合。まだ届いていなければnull */
  progress: CmLogoProgress | null;
  /** 待っている理由。待っていなければnull */
  waitingFor: CmLogoWait | null;
}

/**
 * ジョブの状態を、画面に渡す形にする
 *
 * @param db DBの接続
 * @param job ジョブの状態。なければnull
 * @returns 画面に渡す状態。ジョブがなければnull
 */
export async function toLogoJobView(
  db: Database,
  job: CmLogoJobState | null,
): Promise<CmLogoJobView | null> {
  if (job === null) return null;
  const { blocker } = job;
  let waitingFor: CmLogoWait | null = null;
  if (blocker?.kind === 'logo') {
    const [row] = await db
      .select({ name: channels.name })
      .from(cmLogos)
      .innerJoin(channels, eq(cmLogos.channelId, channels.id))
      .where(eq(cmLogos.id, blocker.logoId));
    waitingFor =
      row === undefined ? null : { kind: 'logo', channelName: row.name, step: blocker.step };
  } else if (blocker !== null) {
    waitingFor = blocker;
  }
  return { state: job.state, progress: job.progress, waitingFor };
}
