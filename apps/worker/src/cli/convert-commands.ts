/**
 * 変換の受け付けを止める・再開する・状況を見る管理コマンド。
 * 更新でworkerを入れ替える前に、変換中の番組を最後まで走らせるために使う。
 * シグナルはRedisのキー（redisKeys.convertDrain）。encoderが数秒おきに見て、置かれている間は新しい変換を取らない。
 * CMの解析（cm-logoのロゴの解析・確かめ、cm-detectの番組ごとの検出）も、シグナルが置かれている間は新しく始めない。
 * ただしdrain --waitはCMの解析の終わりを待たない：workerが止まるとき、encoderが動いているCMのツールを止めてジョブを待ちに戻し
 * （試行の回数は使わない）、新しいworkerが最初からやり直す。録画データが作業領域に残っていれば、コピーし直さずに使う。
 *
 * @example
 * ```sh
 * mirune admin convert drain --wait --timeout 60
 * mirune admin convert status
 * mirune admin convert resume
 * ```
 * @see docs/design/skeleton.md §2.5
 * @see docs/design/cm-detection.md §4.7
 * @see docs/design/cm-detection.md §4.22
 * @module
 */
import { inArray } from 'drizzle-orm';
import type { Job } from 'bullmq';
import type { Redis } from 'ioredis';
import { type Database, channels, programs } from '@mirune/shared/db';
import { TRANSCODES_POLL_MS } from '@mirune/shared/domain';
import {
  CONVERT_DRAIN_TTL_SECONDS,
  type CmDetectPayload,
  type CmLogoPayload,
  type ConvertPayload,
  type MiruneQueues,
  cmDetectProgressSchema,
  cmLogoProgressSchema,
  convertProgressSchema,
  redisKeys,
} from '@mirune/shared/queue';

/** 終了コードを決めて終わる。メッセージは標準エラーに出す */
export class CommandExit extends Error {
  /**
   * @param message - 標準エラーに出すメッセージ
   * @param code - プロセスの終了コード
   */
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
    this.name = 'CommandExit';
  }
}

/** drain --waitが時間切れ（変換中の番組が残った）になったときの終了コード（更新コマンドがこれで見分ける） */
export const EXIT_DRAIN_TIMEOUT = 3;
/** 変換中のマシンのencoderが更新のシグナルを知らない古いバージョンで、待っても変換が止まらないときの終了コード */
export const EXIT_DRAIN_UNSUPPORTED = 5;
/** drain --waitの途中で、シグナルが外された（resumeされた）ときの終了コード */
export const EXIT_DRAIN_RELEASED = 4;

/** 待っている間、状況を表示する間隔 */
export const DRAIN_POLL_MS = 30_000;
/**
 * シグナルを置いてから、「変換中が0」を信じるまでの最短の間。encoderはシグナルをTRANSCODES_POLL_MSおきに見るので、
 * その間に新しく取られた変換を見逃さないように、2回分より少し長く待つ
 */
export const DRAIN_SETTLE_MS = TRANSCODES_POLL_MS * 2 + 2_000;

/** `convert`コマンドの実行に使うもの */
export interface ConvertContext {
  /** シグナルの読み書きに使うRedis接続 */
  redis: Pick<Redis, 'set' | 'get' | 'del' | 'expire' | 'ttl' | 'exists'>;
  queues: Pick<
    MiruneQueues,
    'convert' | 'convertUrgent' | 'convertRing' | 'cmLogo' | 'cmLogoFrame' | 'cmDetect' | 'registry'
  >;
  /** 待つ間隔と時計。テストで差し替える */
  timing?: {
    /** 状況を表示する間隔（ミリ秒） */
    pollMs?: number;
    /** シグナルを置いてから「変換中が0」を信じるまでの最短の間（ミリ秒） */
    settleMs?: number;
    /** 現在時刻（エポックミリ秒）を返す関数 */
    now?: () => number;
    /** 指定のミリ秒だけ待つ関数 */
    sleep?: (ms: number) => Promise<void>;
  };
}

interface ActiveConvert {
  mediaId: number;
  programId: number;
  channelLabel: string;
  urgent: boolean;
  stage: 'extracting' | 'encoding' | 'verifying' | null;
  percent: number | null;
  etaSec: number | null;
  worker: string | null;
}

/** 変換中と変換待ちの状況 */
export interface ConvertSnapshot {
  /** 変換中の番組 */
  active: ActiveConvert[];
  /** 待っている数（あとで取られるもの。遅延中の再試行も含む） */
  queued: number;
  /** そのうち、急ぎの変換（convert-urgentとconvert-ring）の待ちの数 */
  queuedUrgent: number;
}

const stageLabel = {
  extracting: '録画データの取り出し',
  encoding: '変換',
  verifying: '確認',
} as const;

/**
 * 残りの目安の文を作る。
 *
 * @param etaSec - 残りの秒数
 * @returns `約12分`、`約1時間5分`、`まもなく`のいずれか
 */
export function etaText(etaSec: number): string {
  if (etaSec < 60) return 'まもなく';
  const minutes = Math.round(etaSec / 60);
  if (minutes < 60) return `約${minutes}分`;
  const rest = minutes % 60;
  return rest === 0
    ? `約${Math.floor(minutes / 60)}時間`
    : `約${Math.floor(minutes / 60)}時間${rest}分`;
}

async function readQueue(
  queue: Pick<MiruneQueues['convert'], 'getActive' | 'getJobCounts'>,
  urgent: boolean,
): Promise<{ active: ActiveConvert[]; queued: number }> {
  const [jobs, counts] = await Promise.all([
    queue.getActive() as Promise<Job<ConvertPayload>[]>,
    queue.getJobCounts('waiting', 'prioritized', 'delayed'),
  ]);
  const active = jobs.map((job): ActiveConvert => {
    const progress = convertProgressSchema.safeParse(job.progress);
    return {
      mediaId: job.data.mediaId,
      programId: job.data.programId,
      channelLabel: job.data.channelLabel,
      urgent,
      stage: progress.success ? progress.data.stage : null,
      percent: progress.success ? (progress.data.percent ?? null) : null,
      etaSec: progress.success ? (progress.data.etaSec ?? null) : null,
      worker: progress.success ? (progress.data.worker ?? null) : null,
    };
  });
  const queued = (counts.waiting ?? 0) + (counts.prioritized ?? 0) + (counts.delayed ?? 0);
  return { active, queued };
}

/**
 * 変換中（BullMQで実行中のジョブ）と変換待ちの数を読む。実行中かどうかはencoderの持つキューが正。
 *
 * @param ctx - 実行に使うもの
 * @returns 変換中の番組と、待ちの数
 */
export async function readConvertSnapshot(ctx: ConvertContext): Promise<ConvertSnapshot> {
  const [normal, urgentOnly, ring] = await Promise.all([
    readQueue(ctx.queues.convert, false),
    readQueue(ctx.queues.convertUrgent, true),
    // 全録から外した局の録画の変換は、急ぎと同じに扱う
    readQueue(ctx.queues.convertRing, true),
  ]);
  const urgent = {
    active: [...urgentOnly.active, ...ring.active],
    queued: urgentOnly.queued + ring.queued,
  };
  return {
    active: [...urgent.active, ...normal.active],
    queued: normal.queued + urgent.queued,
    queuedUrgent: urgent.queued,
  };
}

/** CMの解析のジョブの種類（ロゴ作りのcm-logoと、番組ごとの検出のcm-detect） */
export type CmJobKind = CmLogoPayload['kind'] | 'cm-detect';

/** 実行中のCMの解析 */
export interface ActiveCmJob {
  /** ジョブの種類 */
  kind: CmJobKind;
  /** 局のID（`channels.id`） */
  channelId: number;
  /** 番組のID。ロゴ作りならnull */
  programId: number | null;
  /** ロゴのID（`cm_logos.id`） */
  logoId: number;
  /** 進み具合の段階。まだなければnull */
  stage: string | null;
  /** 進み具合の割合（0〜100）。まだなければnull */
  percent: number | null;
  /** 残りの目安（秒）。ロゴの解析は進み具合から、番組ごとの検出は番組の長さからの見込み */
  etaSec: number | null;
  /** 残りの目安が番組の長さからの見込み（「目安」と添える） */
  etaEstimated: boolean;
  /** 確かめ：何本目の録画か */
  recording: number | null;
  /** 確かめ：録画の本数 */
  recordings: number | null;
  /** 動いているマシンの名前。分からなければnull */
  worker: string | null;
}

/** CMの解析の実行中と待ちの状況 */
export interface CmSnapshot {
  /** 実行中のCMの解析 */
  active: ActiveCmJob[];
  /** 待っているロゴ作り（遅延中を含む） */
  queuedLogo: number;
  /** CMの位置を調べる順番を待っている番組（遅延中を含む） */
  queuedDetect: number;
}

/**
 * 番組ごとの検出にかかる時間の見込み（番組の長さに対する割合）。docs/design/cm-detection.md §3.4の「番組の長さの1〜2割の
 * CPU時間」の多いほう。ツールが進み具合を出さないので、残りの目安はこれと経過から出す
 */
export const CM_DETECT_TIME_RATIO = 0.2;

/**
 * 番組ごとの検出の残りの目安（秒）を求める。見込みを過ぎていればnull（残りを出さない）。
 *
 * @param expectedDurationMs - 番組の長さ（ミリ秒）
 * @param processedOn - 処理を始めた時刻（エポックミリ秒）。まだなければundefined
 * @param now - 現在時刻（エポックミリ秒）
 * @returns 残りの秒数。出せないときはnull
 */
export function cmDetectEtaSec(
  expectedDurationMs: number,
  processedOn: number | undefined,
  now: number,
): number | null {
  if (expectedDurationMs <= 0 || processedOn === undefined) return null;
  const remain = Math.round(
    (expectedDurationMs * CM_DETECT_TIME_RATIO - Math.max(0, now - processedOn)) / 1000,
  );
  return remain > 0 ? remain : null;
}

const waitingCount = (counts: Record<string, number>): number =>
  (counts.waiting ?? 0) + (counts.prioritized ?? 0) + (counts.delayed ?? 0);

/**
 * CMの解析の実行中と待ちの数を読む。実行中かどうかはencoderの持つキューが正。
 *
 * @param ctx - 実行に使うもの
 * @param now - 現在時刻（エポックミリ秒）。既定は`Date.now()`
 * @returns CMの解析の状況
 */
export async function readCmSnapshot(
  ctx: ConvertContext,
  now: number = Date.now(),
): Promise<CmSnapshot> {
  const [logoJobs, detectJobs, logoCounts, detectCounts] = await Promise.all([
    ctx.queues.cmLogo.getActive() as Promise<Job<CmLogoPayload>[]>,
    ctx.queues.cmDetect.getActive() as Promise<Job<CmDetectPayload>[]>,
    ctx.queues.cmLogo.getJobCounts('waiting', 'prioritized', 'delayed'),
    ctx.queues.cmDetect.getJobCounts('waiting', 'prioritized', 'delayed'),
  ]);
  const logo = logoJobs.map((job): ActiveCmJob => {
    const parsed = cmLogoProgressSchema.safeParse(job.progress);
    const p = parsed.success ? parsed.data : null;
    return {
      kind: job.data.kind,
      channelId: job.data.channelId,
      programId: null,
      logoId: job.data.logoId,
      stage: p?.stage ?? null,
      percent: p?.percent ?? null,
      etaSec: p?.etaSec ?? null,
      etaEstimated: false,
      recording: p?.recording ?? null,
      recordings: p?.recordings ?? null,
      worker: p?.worker ?? null,
    };
  });
  const detect = detectJobs.map((job): ActiveCmJob => {
    const parsed = cmDetectProgressSchema.safeParse(job.progress);
    const p = parsed.success ? parsed.data : null;
    return {
      kind: 'cm-detect',
      channelId: job.data.channelId,
      programId: job.data.programId,
      logoId: job.data.logo.id,
      stage: p?.stage ?? null,
      percent: null,
      etaSec: cmDetectEtaSec(job.data.expectedDurationMs, job.processedOn, now),
      etaEstimated: true,
      recording: null,
      recordings: null,
      worker: p?.worker ?? null,
    };
  });
  return {
    active: [...logo, ...detect],
    queuedLogo: waitingCount(logoCounts),
    queuedDetect: waitingCount(detectCounts),
  };
}

const cmKindLabel: Record<CmJobKind, string> = {
  'logo-frames': '候補の場面',
  'logo-scan': 'ロゴの解析',
  'logo-check': 'ロゴの確かめ',
  'cm-detect': 'CMの位置',
};

/** ツールの段階（jobs/cm、adapters/cm/pipeline.tsのCmPipelineStage） */
const cmStageLabel: Record<string, string> = {
  extract: '録画データの取り出し',
  index: '索引',
  chapter: '無音と場面の区切り',
  logo: 'ロゴの検出',
  structure: 'CMの区間の組み立て',
  'all-frames': '全フレームで読み直し',
};

/**
 * CMの解析1本の表示を作る（種類、番組名かロゴと局、段階、割合、残りの目安、マシン）。
 *
 * @param item - 実行中のCMの解析
 * @param names - 番組名と局名。分からなければIDで表示する
 * @returns 表示する1行
 */
export function cmActiveLine(
  item: ActiveCmJob,
  names: { program?: string | undefined; channel?: string | undefined },
): string {
  const channel = names.channel ?? `局${item.channelId}`;
  const program = names.program ?? (item.programId === null ? '番組' : `番組${item.programId}`);
  const target =
    item.kind === 'cm-detect' ? `${program}（${channel}）` : `ロゴ#${item.logoId}（${channel}）`;
  const parts = [`${cmKindLabel[item.kind]}  ${target}`];
  if (item.recording !== null) {
    parts.push(`録画${item.recording}/${item.recordings ?? item.recording}`);
  }
  if (item.stage !== null) parts.push(cmStageLabel[item.stage] ?? item.stage);
  if (item.percent !== null) parts.push(`${Math.floor(item.percent)}%`);
  if (item.etaSec !== null) {
    parts.push(`残り${etaText(item.etaSec)}${item.etaEstimated ? '（目安）' : ''}`);
  }
  if (item.stage === null && item.percent === null) parts.push('始めたところ');
  if (item.worker !== null) parts.push(`マシン${item.worker}`);
  return parts.join('  ');
}

async function channelNames(db: Database, ids: number[]): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: channels.id, name: channels.name })
    .from(channels)
    .where(inArray(channels.id, ids));
  return new Map(rows.map((row) => [row.id, row.name]));
}

async function programNames(db: Database, ids: number[]): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: programs.id, name: programs.name })
    .from(programs)
    .where(inArray(programs.id, ids));
  return new Map(rows.map((row) => [row.id, row.name]));
}

/**
 * 変換中の番組1本の表示を作る（番組名、局、段階、割合、残りの目安、マシン）。
 *
 * @param item - 変換中の番組
 * @param name - 番組名。分からなければIDで表示する
 * @returns 表示する1行
 */
export function activeLine(item: ActiveConvert, name: string | undefined): string {
  const parts = [`${name ?? `番組${item.programId}`}（${item.channelLabel}）`];
  if (item.stage !== null) {
    // 取り出しの割合が100のあいだは、取り出しが済んで元の映像を確かめている
    const checking = item.stage === 'extracting' && (item.percent ?? 0) >= 100;
    parts.push(checking ? '録画データの確認' : stageLabel[item.stage]);
    if (!checking && item.percent !== null) parts.push(`${Math.floor(item.percent)}%`);
    if (!checking && item.etaSec !== null) parts.push(`残り${etaText(item.etaSec)}`);
  } else {
    parts.push('始めたところ');
  }
  if (item.worker !== null) parts.push(`マシン${item.worker}`);
  return parts.join('  ');
}

/** drain --waitでCMの解析に添える説明 */
const CM_NOT_WAITED =
  '終わりを待たない。workerを入れ替えると止まり、新しいworkerが最初からやり直す';

/**
 * 変換中・変換待ちと、CMの解析中・解析待ちを表示する。drainは、CMの解析を待たないことを添え、解析待ちの数は出さない
 * （シグナルの間は始まらない）。
 *
 * @param snapshot - 変換中と変換待ちの状況
 * @param cm - CMの解析の状況
 * @param db - DB接続（番組名と局名を引く）
 * @param print - 1行を標準出力へ出す関数
 * @param mode - `drain`ならCMの解析を待たないことを添える
 */
async function printSnapshot(
  snapshot: ConvertSnapshot,
  cm: CmSnapshot,
  db: Database,
  print: (line: string) => void,
  mode: 'status' | 'drain' = 'status',
): Promise<void> {
  print(`変換中：${snapshot.active.length}本`);
  const [names, cmPrograms, cmChannels] = await Promise.all([
    programNames(
      db,
      snapshot.active.map((item) => item.programId),
    ),
    programNames(
      db,
      cm.active.flatMap((item) => (item.programId === null ? [] : [item.programId])),
    ),
    channelNames(db, [...new Set(cm.active.map((item) => item.channelId))]),
  ]);
  for (const item of snapshot.active) print(`  ${activeLine(item, names.get(item.programId))}`);
  print(
    `変換待ち：${snapshot.queued}本${snapshot.queuedUrgent > 0 ? `（うち急ぎ${snapshot.queuedUrgent}本）` : ''}`,
  );
  if (mode === 'drain') {
    if (cm.active.length === 0) return;
    print(`CMの解析中：${cm.active.length}本（${CM_NOT_WAITED}）`);
  } else {
    print(`CMの解析中：${cm.active.length}本`);
  }
  for (const item of cm.active) {
    const line = cmActiveLine(item, {
      program: item.programId === null ? undefined : cmPrograms.get(item.programId),
      channel: cmChannels.get(item.channelId),
    });
    print(`  ${line}`);
  }
  if (mode === 'status') print(`CMの解析待ち：ロゴ${cm.queuedLogo}本、番組${cm.queuedDetect}本`);
}

/**
 * 変換中のマシンのうち、更新のシグナルに対応していないバージョンのもの。進み具合に変換のマシンの名前を添えるのは、
 * シグナルに対応したバージョンのencoder（その名前のマーカーも書く）。進み具合があるのに名前がない、または名前の印がなければ古いバージョン。
 * 進み具合がまだない（始めたところ）は分からないので、含めない。
 *
 * @param ctx - 実行に使うもの
 * @param snapshot - 変換中と変換待ちの状況
 * @returns 古いバージョンのマシンの名前
 */
async function unawareMachines(ctx: ConvertContext, snapshot: ConvertSnapshot): Promise<string[]> {
  const unaware = new Set<string>();
  for (const item of snapshot.active) {
    if (item.stage === null) continue;
    if (item.worker === null) {
      unaware.add('（名前不明）');
      continue;
    }
    if ((await ctx.redis.exists(redisKeys.convertDrainAware(item.worker))) === 0) {
      unaware.add(item.worker);
    }
  }
  return [...unaware];
}

/**
 * 秒数を`○秒`か`○分`の形にする。
 *
 * @param seconds - 秒数
 * @returns 表示する文字列
 */
function minutesText(seconds: number): string {
  return seconds < 60 ? `${seconds}秒` : `${Math.round(seconds / 60)}分`;
}

/**
 * 変換とCMの解析の受け付けを止めるシグナルを置く。置いたあとも、動いている変換とCMの解析は続く。
 * --waitなら、変換中が0になるまで待つ（シグナルの期限を置き直しながら）。CMの解析は待たない（動いていれば表示だけする）。
 * 時間切れはCommandExit（EXIT_DRAIN_TIMEOUT）。
 *
 * @param command - `wait`は変換中がなくなるまで待つか、`timeoutMinutes`は待つ上限とシグナルの期限（分）
 * @param ctx - 実行に使うもの
 * @param db - DB接続
 * @param print - 1行を標準出力へ出す関数
 * @throws {@link CommandExit} 時間切れ、古いバージョンのencoderで変換が止まらない、またはシグナルが外されたとき
 */
export async function convertDrain(
  command: { wait: boolean; timeoutMinutes: number },
  ctx: ConvertContext,
  db: Database,
  print: (line: string) => void,
): Promise<void> {
  const now = ctx.timing?.now ?? Date.now;
  const sleep = ctx.timing?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = ctx.timing?.pollMs ?? DRAIN_POLL_MS;
  const settleMs = ctx.timing?.settleMs ?? DRAIN_SETTLE_MS;
  const key = redisKeys.convertDrain;
  // 待たないときは、期限がシグナルの長さを決める（--timeout分）。待つときは短い期限を置き直す
  const ttl = command.wait ? CONVERT_DRAIN_TTL_SECONDS : command.timeoutMinutes * 60;

  const placedAt = now();
  await ctx.redis.set(key, new Date(placedAt).toISOString(), 'EX', ttl);
  print('変換とCMの解析の受け付けを止めた（動いているものは最後まで続ける）');
  if (!command.wait) {
    print(
      `合図は${command.timeoutMinutes}分で自動で外れる。待つならdrain --wait、すぐ再開するならresume`,
    );
    return;
  }

  let deadline = placedAt + command.timeoutMinutes * 60_000;
  const extended = new Set<number>();
  print(
    `変換中の番組が終わるのを待つ（上限${command.timeoutMinutes}分。残りの目安が長ければ延ばす。CMの解析は待たない）`,
  );
  for (;;) {
    // シグナルの期限を置き直す。外されていたら（resumeされた）待つのをやめる
    const refreshed = await ctx.redis.expire(key, ttl);
    if (refreshed === 0) {
      throw new CommandExit('合図が外されたので、待つのをやめた', EXIT_DRAIN_RELEASED);
    }
    const [snapshot, cm] = await Promise.all([
      readConvertSnapshot(ctx),
      readCmSnapshot(ctx, now()),
    ]);
    const elapsed = now() - placedAt;
    // 変換中のマシンがシグナルに対応していない（古いバージョン）なら、待っても止まらない
    const unaware = await unawareMachines(ctx, snapshot);
    if (unaware.length > 0) {
      throw new CommandExit(
        `マシン${unaware.join('、')}の変換は、更新の合図に対応していないバージョンが行っているので、待っても止まらない。` +
          '合図は置いたまま（外すならconvert resume）',
        EXIT_DRAIN_UNSUPPORTED,
      );
    }
    if (snapshot.active.length === 0 && elapsed >= settleMs) {
      if (cm.active.length > 0) {
        print(`CMの解析が${cm.active.length}本動いている（${CM_NOT_WAITED}）`);
      }
      print('変換中の番組はなくなった');
      return;
    }
    await printSnapshot(snapshot, cm, db, print, 'drain');
    // 残りの目安が上限より先なら、その分だけ待つ（CPUで変換するマシンなど、1本に時間がかかる環境のため）。
    // 番組ごとに目安が最初に見えたときに1回だけ延ばす（止まった変換を待ち続けない）。目安のずれに1.5倍＋10分を見込む
    for (const job of snapshot.active) {
      if (job.etaSec === null || extended.has(job.mediaId)) continue;
      extended.add(job.mediaId);
      deadline = Math.max(deadline, now() + job.etaSec * 1_500 + 600_000);
    }
    if (now() >= deadline) {
      throw new CommandExit(
        `${minutesText(Math.round(elapsed / 1000))}待ったが、変換中の番組が${snapshot.active.length}本残っている。` +
          `合図は置いたままで、${CONVERT_DRAIN_TTL_SECONDS / 60}分以内に自動で外れる（外すならconvert resume）`,
        EXIT_DRAIN_TIMEOUT,
      );
    }
    print(`  （経過${minutesText(Math.round(elapsed / 1000))}）`);
    await sleep(pollMs);
  }
}

/**
 * 変換の受け付けを再開する（シグナルを外す）。
 *
 * @param ctx - 実行に使うもの
 * @param print - 1行を標準出力へ出す関数
 */
export async function convertResume(
  ctx: ConvertContext,
  print: (line: string) => void,
): Promise<void> {
  const removed = await ctx.redis.del(redisKeys.convertDrain);
  print(
    removed > 0 ? '変換とCMの解析の受け付けを再開した' : '変換とCMの解析の受け付けは止めていない',
  );
}

/**
 * シグナルの状態と、変換中・変換待ち、CMの解析中・解析待ちの数を出力する。
 *
 * @param ctx - 実行に使うもの
 * @param db - DB接続
 * @param print - 1行を標準出力へ出す関数
 * @param now - 現在時刻（エポックミリ秒）。既定は`Date.now()`
 */
export async function convertStatus(
  ctx: ConvertContext,
  db: Database,
  print: (line: string) => void,
  now: number = Date.now(),
): Promise<void> {
  const [placed, ttl, snapshot, cm] = await Promise.all([
    ctx.redis.get(redisKeys.convertDrain),
    ctx.redis.ttl(redisKeys.convertDrain),
    readConvertSnapshot(ctx),
    readCmSnapshot(ctx, now),
  ]);
  if (placed === null) {
    print('変換とCMの解析の受け付け：受け付けている');
  } else {
    const since = Date.parse(placed);
    const elapsed = Number.isNaN(since)
      ? ''
      : `、${minutesText(Math.max(0, Math.round((now - since) / 1000)))}前から`;
    const remain = ttl > 0 ? `、あと${minutesText(ttl)}で自動で外れる` : '';
    print(`変換とCMの解析の受け付け：止めている${elapsed}${remain}`);
  }
  await printSnapshot(snapshot, cm, db, print);
}
