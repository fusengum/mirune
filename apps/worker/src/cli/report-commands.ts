/**
 * 管理コマンド`report recording`。全録の録りこぼしと、変換が間に合わずに消えた番組を数える。
 * DBを読むだけで、全録にも変換にも影響しない。判定はsharedのbuildRecordingReport（純粋関数）で行い、
 * ここは入力を集めて、結果を出すだけ。出力は利用者向けのですます調。
 *
 * @example
 * ```sh
 * mirune admin report recording --from 2026-11-10 --to 2026-11-17 --json
 * ```
 * @see docs/design/recording-report.md §5.1
 * @module
 */
import { and, asc, eq, gt, gte, inArray, isNotNull, lt, ne, sql } from 'drizzle-orm';
import {
  type Database,
  channelHealth,
  channels,
  configRevisions,
  jobs,
  keeps,
  loadPinnedTuners,
  notifications,
  programMedia,
  programs,
  recordingEvents,
  recordings,
  tunerHosts,
  tuners,
  workers,
} from '@mirune/shared/db';
import {
  type RecordingReportInput,
  type ReportEvent,
  type ProgramSpan,
  type ReportBreak,
  type ReportProgram,
  type ReportRepair,
  assignTuners,
  buildRecordingReport,
  findBroadcastBreaks,
  formatRecordingReport,
} from '@mirune/shared/domain';
import type { AdminCommand } from './args';

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** `report recording`の実行に使うもの */
export interface ReportContext {
  /** DB接続 */
  db: Database;
  /** 1行を標準出力へ出す関数 */
  print: (line: string) => void;
  /** 現在時刻を返す関数。テストで差し替える。既定は現在時刻 */
  now?: () => Date;
}

type Command = Extract<AdminCommand, { kind: 'report.recording' }>;

/**
 * 期間を決める。省いた側は、終わりが今、始まりが終わりの7日前。
 *
 * @param command - 解析した引数（`from`・`to`は省略できる）
 * @param now - 現在時刻
 * @returns 期間の始まりと終わり（終わりは含まない）
 */
export function resolvePeriod(
  command: Pick<Command, 'from' | 'to'>,
  now: Date,
): { from: Date; to: Date } {
  const to = command.to ?? now;
  const from = command.from ?? new Date(to.getTime() - 7 * DAY_MS);
  return { from, to };
}

const recorderOf = (mirakcServiceId: number): string => `ch_${mirakcServiceId}`;

/**
 * 通知recording_repairedのpayload.resultsを読む。
 *
 * @param rows - 通知の行（IDとpayload）
 * @returns 読めた直しの記録。形が合わないものは除く
 */
function repairsOf(rows: { id: number; payload: unknown }[]): ReportRepair[] {
  const result: ReportRepair[] = [];
  for (const row of rows) {
    const payload = row.payload as { results?: unknown } | null;
    if (!Array.isArray(payload?.results)) continue;
    for (const item of payload.results as unknown[]) {
      const entry = item as { station?: unknown; method?: unknown; at?: unknown } | null;
      const station = typeof entry?.station === 'string' ? entry.station : null;
      const at = typeof entry?.at === 'number' ? entry.at : Number.NaN;
      if (station === null || !Number.isFinite(at)) continue;
      if (entry?.method !== 'restored' && entry?.method !== 'reset') continue;
      result.push({
        id: row.id,
        recorder: `ch_${station}`,
        at: new Date(at * 1000),
        method: entry.method,
      });
    }
  }
  return result;
}

function groupBy<T>(items: readonly T[], key: (item: T) => number): Map<number, T[]> {
  const groups = new Map<number, T[]>();
  for (const item of items) {
    const list = groups.get(key(item));
    if (list === undefined) groups.set(key(item), [item]);
    else list.push(item);
  }
  return groups;
}

/**
 * 全録する局と、その局を録っているネットワーク越しのマシンを集める（このマシンのチューナーはnull）。
 *
 * @param db - DB接続
 * @returns 局ごとの録画器の名前、局名、マシンのID
 */
async function loadStations(db: Database): Promise<RecordingReportInput['stations']> {
  const [channelRows, tunerRows, hostRows, pinned] = await Promise.all([
    db.select().from(channels).where(eq(channels.timeshiftEnabled, true)).orderBy(asc(channels.id)),
    db.select().from(tuners),
    db.select().from(tunerHosts),
    loadPinnedTuners(db),
  ]);
  const { assignments } = assignTuners(
    channelRows.map((c) => ({
      mirakcServiceId: c.mirakcServiceId,
      type: c.type,
      transportGroup: c.transportGroup,
    })),
    tunerRows
      .filter((t) => t.role === 'timeshift')
      .map((t) => ({ id: t.id, band: t.band, sortOrder: t.sortOrder })),
    pinned,
  );
  const hostOfTuner = new Map(tunerRows.map((t) => [t.id, t.hostId]));
  const remoteHosts = new Set(hostRows.filter((h) => h.kind !== 'local').map((h) => h.id));
  const hostOfService = new Map<number, number>();
  for (const assignment of assignments) {
    const hostId = hostOfTuner.get(assignment.tunerId);
    if (hostId === undefined || !remoteHosts.has(hostId)) continue;
    for (const serviceId of assignment.mirakcServiceIds) hostOfService.set(serviceId, hostId);
  }
  return channelRows.map((c) => ({
    recorder: recorderOf(c.mirakcServiceId),
    name: c.name,
    hostId: hostOfService.get(c.mirakcServiceId) ?? null,
  }));
}

/** 前後に読む番組の範囲。この外にまたがる休止は、期間の中の部分も含めて休止とは見なさない */
const BREAK_LOOKAROUND_MS = 12 * 3_600_000;

/**
 * 全録する局の放送休止（番組情報に番組がない時間帯）のうち、期間と重なるものを集める。
 *
 * @param db - DB接続
 * @param from - 期間の始まり
 * @param to - 期間の終わり（含まない）
 * @returns 放送休止の一覧
 */
async function loadBreaks(db: Database, from: Date, to: Date): Promise<ReportBreak[]> {
  const rows = await db
    .select({
      serviceId: channels.mirakcServiceId,
      startAt: programs.startAt,
      endAt: programs.endAt,
    })
    .from(programs)
    .innerJoin(channels, eq(programs.channelId, channels.id))
    .where(
      and(
        eq(channels.timeshiftEnabled, true),
        lt(programs.startAt, new Date(to.getTime() + BREAK_LOOKAROUND_MS)),
        gt(programs.endAt, new Date(from.getTime() - BREAK_LOOKAROUND_MS)),
      ),
    );
  const spansBy = new Map<number, ProgramSpan[]>();
  for (const row of rows) {
    const list = spansBy.get(row.serviceId);
    if (list === undefined) spansBy.set(row.serviceId, [row]);
    else list.push(row);
  }
  // 切れ目の原因は前後2分の幅で突き合わせるので、期間の少し外の休止まで拾う
  const margin = 10 * MINUTE_MS;
  const searchFrom = new Date(from.getTime() - margin);
  const searchTo = new Date(to.getTime() + margin);
  return [...spansBy].flatMap(([serviceId, spans]) =>
    findBroadcastBreaks(spans, searchFrom, searchTo).map((b) => ({
      recorder: recorderOf(serviceId),
      from: b.from,
      to: b.to,
    })),
  );
}

async function loadPrograms(db: Database, from: Date, to: Date): Promise<ReportProgram[]> {
  const inPeriod = and(
    eq(channels.timeshiftEnabled, true),
    gte(programs.endAt, from),
    lt(programs.endAt, to),
  );
  const [programRows, keepRows, broadcastRows, convertedRows] = await Promise.all([
    db
      .select({
        id: programs.id,
        name: programs.name,
        startAt: programs.startAt,
        endAt: programs.endAt,
        serviceId: channels.mirakcServiceId,
      })
      .from(programs)
      .innerJoin(channels, eq(programs.channelId, channels.id))
      .where(inPeriod),
    db
      .select({ programId: keeps.programId })
      .from(keeps)
      .innerJoin(programs, eq(keeps.programId, programs.id))
      .innerJoin(channels, eq(programs.channelId, channels.id))
      .where(inPeriod),
    // DR（放送画質）のまま残す番組の完了は、保存先へのコピー（keep_copyのジョブ、completed）の完了時刻（いちばん遅いもの）
    db
      .select({
        programId: programMedia.programId,
        status: programMedia.status,
        deletedAt: programMedia.deletedAt,
        skipReason: programMedia.convertSkipReason,
        copiedAt: sql<Date | null>`(select max(${jobs.finishedAt}) from ${jobs}
          where ${jobs.mediaId} = ${programMedia.id} and ${jobs.kind} = 'keep_copy'
          and ${jobs.state} = 'completed')`.mapWith((value: string | Date | null) =>
          value === null ? null : new Date(value),
        ),
      })
      .from(programMedia)
      .innerJoin(programs, eq(programMedia.programId, programs.id))
      .innerJoin(channels, eq(programs.channelId, channels.id))
      .where(and(inPeriod, eq(programMedia.kind, 'broadcast'))),
    // 変換の完了は、変換のジョブ（completed）の完了時刻。再試行で複数あれば、いちばん遅いものを使う（下で集める）
    db
      .select({
        mediaId: programMedia.id,
        programId: programMedia.programId,
        status: programMedia.status,
        finishedAt: jobs.finishedAt,
      })
      .from(programMedia)
      .innerJoin(programs, eq(programMedia.programId, programs.id))
      .innerJoin(channels, eq(programs.channelId, channels.id))
      .leftJoin(
        jobs,
        and(
          eq(jobs.mediaId, programMedia.id),
          eq(jobs.kind, 'convert'),
          eq(jobs.state, 'completed'),
        ),
      )
      .where(and(inPeriod, eq(programMedia.kind, 'converted'))),
  ]);

  const kept = new Set(keepRows.map((k) => k.programId));
  const broadcastBy = groupBy(broadcastRows, (r) => r.programId);
  // 変換済みの行（メディア）ごとに、完了の時刻の最大を取る
  const convertedMedia = new Map<
    number,
    { programId: number; status: string; finishedAt: Date | null }
  >();
  for (const row of convertedRows) {
    const found = convertedMedia.get(row.mediaId);
    const latest =
      found?.finishedAt != null && (row.finishedAt === null || found.finishedAt > row.finishedAt)
        ? found.finishedAt
        : row.finishedAt;
    convertedMedia.set(row.mediaId, {
      programId: row.programId,
      status: row.status,
      finishedAt: latest,
    });
  }
  const convertedBy = groupBy([...convertedMedia.values()], (r) => r.programId);
  return programRows.map((p) => ({
    id: p.id,
    recorder: recorderOf(p.serviceId),
    name: p.name,
    startAt: p.startAt,
    endAt: p.endAt,
    kept: kept.has(p.id),
    broadcast: (broadcastBy.get(p.id) ?? []).map((r) => ({
      status: r.status,
      deleted: r.deletedAt !== null,
      skipReason: r.skipReason,
      copiedAt: r.copiedAt,
    })),
    converted: (convertedBy.get(p.id) ?? []).map((r) => ({
      status: r.status,
      finishedAt: r.finishedAt,
    })),
  }));
}

/**
 * 判定に使うものをDBから集める。
 *
 * @param db - DB接続
 * @param options - `from`・`to`は期間、`now`は現在時刻、`gapMs`は切れ目として数える長さ（ミリ秒）
 * @returns 録りこぼしの判定の入力
 */
export async function loadRecordingReportInput(
  db: Database,
  options: { from: Date; to: Date; now: Date; gapMs: number },
): Promise<RecordingReportInput> {
  const { from, to, now, gapMs } = options;
  const stations = await loadStations(db);
  const recorders = stations.map((s) => s.recorder);

  const records =
    recorders.length === 0
      ? []
      : await db
          .select({
            recorder: recordings.mirakcRecorder,
            recordedFrom: programMedia.recordedFrom,
            recordedTo: programMedia.recordedTo,
            status: programMedia.status,
          })
          .from(programMedia)
          .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
          .where(
            and(
              eq(programMedia.kind, 'broadcast'),
              inArray(recordings.mirakcRecorder, recorders),
              isNotNull(programMedia.recordedFrom),
              isNotNull(programMedia.recordedTo),
              lt(programMedia.recordedFrom, to),
              gte(programMedia.recordedTo, from),
            ),
          );

  // 出来事は、期間の1日前から（マシンの停止など、前から続く区間の始まりを拾う）。record_startedは原因の判定に使わない
  const eventRows = await db
    .select()
    .from(recordingEvents)
    .where(
      and(
        gte(recordingEvents.at, new Date(from.getTime() - DAY_MS)),
        lt(recordingEvents.at, new Date(to.getTime() + 10 * MINUTE_MS)),
        ne(recordingEvents.kind, 'record_started'),
      ),
    )
    .orderBy(asc(recordingEvents.at), asc(recordingEvents.id));

  // 記録の立て直しの通知は数が少ないので、種類だけで集める（時刻はpayloadのatで、判定のときに突き合わせる）
  const repairRows = await db
    .select({ id: notifications.id, payload: notifications.payload })
    .from(notifications)
    .where(eq(notifications.kind, 'recording_repaired'));

  const reloadRows = await db
    .select({ id: configRevisions.id, appliedAt: configRevisions.appliedAt })
    .from(configRevisions)
    .where(
      and(
        eq(configRevisions.target, 'mirakc_a'),
        eq(configRevisions.status, 'applied'),
        gte(configRevisions.appliedAt, new Date(from.getTime() - 10 * MINUTE_MS)),
        lt(configRevisions.appliedAt, new Date(to.getTime() + 10 * MINUTE_MS)),
      ),
    );

  const healthRows = await db
    .select({
      serviceId: channels.mirakcServiceId,
      tei: channelHealth.tei,
      ccErrors: channelHealth.ccErrors,
      scrambled: channelHealth.scrambled,
      access: channels.access,
    })
    .from(channelHealth)
    .innerJoin(channels, eq(channelHealth.channelId, channels.id))
    .where(and(gte(channelHealth.at, from), lt(channelHealth.at, to)));

  return {
    from,
    to,
    now,
    gapMs,
    stations,
    breaks: await loadBreaks(db, from, to),
    records: records.flatMap((r) =>
      r.recorder === null || r.recordedFrom === null || r.recordedTo === null
        ? []
        : [
            {
              recorder: r.recorder,
              recordedFrom: r.recordedFrom,
              recordedTo: r.recordedTo,
              recording: r.status === 'recording',
            },
          ],
    ),
    events: eventRows.map((e): ReportEvent => ({
      id: e.id,
      at: e.at,
      kind: e.kind,
      recorder: e.recorder,
      hostId: e.hostId,
      payload: (e.payload ?? {}) as Record<string, unknown>,
    })),
    repairs: repairsOf(repairRows),
    reloads: reloadRows.flatMap((r) =>
      r.appliedAt === null ? [] : [{ id: r.id, appliedAt: r.appliedAt }],
    ),
    health: healthRows.map((h) => ({
      recorder: recorderOf(h.serviceId),
      tei: h.tei,
      ccErrors: h.ccErrors,
      // 契約していない局は録画全体が暗号のままなので、数を出さない
      scrambled: h.access === 'none' ? 0 : h.scrambled,
    })),
    programs: await loadPrograms(db, from, to),
  };
}

/**
 * 変換する時間帯の設定を、注記として読む（24時間を超える原因が設定の結果かを判断するため）。
 *
 * @param db - DB接続
 * @returns 注記の文
 */
export async function workerWindowNotes(db: Database): Promise<string[]> {
  const rows = await db
    .select({ start: workers.encodeWindowStart, end: workers.encodeWindowEnd })
    .from(workers);
  const narrowed = rows.filter((r) => r.start !== null && r.end !== null);
  if (narrowed.length === 0) {
    return ['変換する時間帯は絞られていません（変換はいつでも行われます）。'];
  }
  const windows = [...new Set(narrowed.map((r) => `${r.start ?? 0}時〜${r.end ?? 0}時`))];
  return [
    `変換する時間帯を絞っている変換ワーカーが${narrowed.length}台あります（${windows.join('、')}）。24時間を超えて変換した番組があっても、それが時間帯を絞った設定の結果なら不具合ではありません。その場合は注記のうえで、利用者が判断してください。`,
  ];
}

/**
 * report recording：期間を決め、集めて、判定して、出力する。
 *
 * @param command - 解析した引数
 * @param ctx - 実行に使うもの
 * @throws 期間の始まりが終わり以降のとき
 */
export async function reportRecording(command: Command, ctx: ReportContext): Promise<void> {
  const now = (ctx.now ?? (() => new Date()))();
  const { from, to } = resolvePeriod(command, now);
  if (from.getTime() >= to.getTime()) {
    throw new Error('期間の始まりが終わり以降になっている。--fromと --toを確かめる');
  }
  const input = await loadRecordingReportInput(ctx.db, {
    from,
    to,
    now,
    gapMs: Math.round(command.gapSeconds * 1000),
  });
  const report = buildRecordingReport(input);
  if (command.json) {
    ctx.print(JSON.stringify(report, null, 2));
    return;
  }
  ctx.print(formatRecordingReport(report, { extraNotes: await workerWindowNotes(ctx.db) }));
}
