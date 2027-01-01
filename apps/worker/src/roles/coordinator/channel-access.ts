/**
 * 有料の局を見られるかの確かめ。
 *
 * BSとCSの中継器を1つずつ数秒受けて、SDTから有料の局（`free_CA_mode`）を記録し、有料の局の映像と音声に暗号が残るかを数える。
 * 暗号が残る局は、受けた数秒分を全録のmirakc Aに渡し、カードの復号器にかけて、契約のないECMになるかを確かめる
 * （`deploy/mirakc/contract-check.sh`）。結果は`channels.access`（ok／card／none）に書き、noneの局に「￥」を出す。
 *
 * 受ける経路は、予約・視聴用のmirakc B（空いているチューナー、Miruneがふだん受ける形）。Bで受けられなければ、
 * 相手のマシンへ直接、全録と同じか低い優先度で頼む（全録や予約録画からチューナーを奪わない。空いていなければ、
 * その中継器は次の回にする）。地デジは有料の局がないので受けない。
 * 復号はチューナーのあるマシンで行う（docs/design/tuner-pc-decode.md §5.1）。`card`は、録画サーバーで復号する受信で、録画サーバーのカードなら見られる局を表す。
 *
 * - キュー：`channel-access`（ペイロードは`@mirune/shared/queue`の`channelAccessPayloadSchema`）
 * - ジョブを積む側：局の取り込み（`import`）、毎週の確かめ（`weekly`）、設定の画面と管理コマンド（`manual`）、
 *   カードリーダーの確認（`card`。{@link noteCardReaderResult}）。ジョブのIDは固定なので、積まれていれば1つにまとまる
 * - 排他：Redisのロックで同時に1つだけ。局ロゴの収集とBのチューナーを取り合わないよう、そのロックも持つ
 * - 失敗：受けられなかった中継器は「確認できない」にして、次の回に確かめる。確かめ全体は上限の時間で終える
 *
 * @see docs/design/paid-channels-remote-card.md §2.2
 * @see docs/design/paid-channels-remote-card.md §2.3
 * @see docs/design/tuner-pc-decode.md §3.5
 * @module
 */
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { and, desc, eq } from 'drizzle-orm';
import {
  type ChannelAccess,
  type ScrambleCount,
  ServiceTableReader,
  cardFingerprint,
  decodePlaces,
  setupTaskResultSchema,
  hostDecodesUpstream,
  judgeArrival,
  judgeContract,
  nextAccess,
  readServiceTables,
  serviceKey,
  tunerChannelTypes,
} from '@mirune/shared/domain';
import { channels, setupTasks, tunerHosts, tuners } from '@mirune/shared/db';
import { remoteTunerPriorityOf } from '@mirune/shared/mirakc';
import { type ChannelAccessPayload, jobIds, redisKeys } from '@mirune/shared/queue';
import { openStream } from '../../adapters/http-download';
import type { Deps } from './deps';
import { abortableSleep } from './events';
import { usableForB } from './epg-import';
import { tryAcquireLock } from './lock';
import { overlapsBroadcastCollection } from './logo-schedule';
import { bJobActive } from './logos';

/** `channels`の1行 */
type Channel = typeof channels.$inferSelect;

/** 他局のSDTは最大10秒ごとに送られるので、それより長く受ける */
export const ACCESS_READ_MS = 12_000;
/** 受信を始めるまでの上限（Bや相手が選局して応答を返すまで） */
const OPEN_TIMEOUT_MS = 30_000;
/** 1つの中継器で読む上限（約30Mbpsの12秒分に余裕） */
const ACCESS_MAX_BYTES = 64 * 1024 * 1024;
/** カードで確かめるのに渡す量（数秒分。ECMが何度か入る） */
export const CARD_SAMPLE_BYTES = 16 * 1024 * 1024;
/** カードの結果を待つ上限 */
const CARD_TIMEOUT_MS = 90_000;
/** 1つの中継器（受信とカードの確かめ）の上限。超えたら、その中継器は「確認できない」にして次へ進む */
export const GROUP_LIMIT_MS = 3 * 60_000;
/** 確かめ全体の上限。超えたら、それまでの結果を書いて終える（次の回に続きを確かめる） */
export const JOB_LIMIT_MS = 30 * 60_000;
/** 相手のマシン（Mirakurun）のチューナーの一覧を読む上限 */
const TUNERS_TIMEOUT_MS = 5_000;
/** 確かめのロックの有効期間（ミリ秒）。この3分の1ごとに延長する */
const LOCK_TTL_MS = 60_000;
/** 局ロゴの収集（同じBのチューナーを使う）が終わるのを待つ上限 */
const LOGOS_WAIT_MS = 15 * 60_000;

/** カードで契約を確かめるように頼むファイルの名前。mirakc Aの状態ディレクトリに置く */
export const CONTRACT_REQUEST = 'check-contract';
/** 契約の確かめの結果が置かれるファイルの名前。mirakc Aの状態ディレクトリに置かれる */
export const CONTRACT_RESULT = 'contract.result';

/** 確かめる中継器 */
export interface AccessGroup {
  /** 中継器を表すキー（`channels.transportGroup`） */
  transportGroup: string;
  /** 放送の種類 */
  type: 'BS' | 'CS';
  /** 受信に使う物理チャンネル */
  channel: string;
  /** この中継器の局 */
  channels: Channel[];
}

/** 最後の確かめの結果（設定の画面が読む。`redisKeys.channelAccessLast`に保存する） */
export interface ChannelAccessSummary {
  /** 終わった時刻（UNIXミリ秒）。動いている間はnull */
  at: number | null;
  /** 確かめが動いているか */
  running: boolean;
  /** 見られるかが分かった有料の局の数 */
  checked: number;
  /** 契約していないため見られない局の数 */
  none: number;
  /** チューナーが空いていないなどで、確かめられなかった有料の局の数 */
  unavailable: number;
}

/**
 * BSとCSの局を、中継器ごとにまとめる。
 *
 * @param rows - 局の一覧
 * @returns 中継器ごとのまとまり。地デジなどBS・CS以外の局は含めない
 */
export function groupAccessChannels(rows: readonly Channel[]): AccessGroup[] {
  const groups = new Map<string, AccessGroup>();
  for (const row of rows) {
    if (row.type !== 'BS' && row.type !== 'CS') continue;
    let group = groups.get(row.transportGroup);
    if (group === undefined) {
      group = {
        transportGroup: row.transportGroup,
        type: row.type,
        channel: row.channel,
        channels: [],
      };
      groups.set(row.transportGroup, group);
    }
    group.channels.push(row);
  }
  return [...groups.values()];
}

/**
 * 毎週の確かめの時刻（cron）を作る。月曜の、メンテナンス時刻の30分後。
 *
 * @param maintenanceTime - メンテナンス時刻（日本時間の`HH:MM`）
 * @returns cronの式。30分後が日をまたぐときは火曜
 */
export function weeklyAccessCron(maintenanceTime: string): string {
  const [hour = '4', minute = '0'] = maintenanceTime.split(':');
  const total = (Number(hour) * 60 + Number(minute) + 30) % (24 * 60);
  // 30分後が日をまたぐ（23:30以降）ときは、火曜の早い時刻になる
  const day = Number(hour) * 60 + Number(minute) + 30 >= 24 * 60 ? 2 : 1;
  return `${total % 60} ${Math.floor(total / 60)} * * ${day}`;
}

/**
 * 契約の確かめの結果のファイル（`key=value`の行）を読む。
 *
 * @param text - 結果のファイルの内容
 * @param id - 頼んだときのid
 * @returns 確かめのツールが使えたか、カードが使えたか、契約のないECMの数（サービスIDごと）。頼んだidと違えば`null`
 */
export function parseContractResult(
  text: string,
  id: string,
): { tool: boolean; card: boolean; unpurchased: Map<number, number> } | null {
  const lines = text.split('\n');
  const get = (key: string) => lines.find((l) => l.startsWith(`${key}=`))?.slice(key.length + 1);
  if (get('id') !== id) return null;
  const unpurchased = new Map<number, number>();
  for (const line of lines) {
    const m = /^unpurchased=(\d+):(\d+)$/.exec(line);
    if (m !== null) unpurchased.set(Number(m[1]), Number(m[2]));
  }
  return { tool: get('tool') === '1', card: get('card') === 'ok', unpurchased };
}

/** 1つの中継器を受けた結果 */
interface ReadResult {
  /** 有料かどうか（`serviceKey`ごと） */
  paid: Map<string, boolean>;
  /** 暗号が残る映像・音声の数（サービスIDごと） */
  scramble: Map<number, ScrambleCount>;
  /** カードで確かめるために渡す、受けた数秒分 */
  sample: Buffer;
}

/**
 * 1つの中継器を数秒受ける。
 *
 * @param url - 受信のURL
 * @param headers - 受信のリクエストのヘッダー
 * @param stop - 中断のシグナル
 * @returns 受けた結果。つながらない、ふさがっている（503など）、何も届かなければ`null`
 */
async function readGroup(
  url: URL,
  headers: Record<string, string>,
  stop: AbortSignal,
): Promise<ReadResult | null> {
  const controller = new AbortController();
  const onStop = () => {
    controller.abort();
  };
  stop.addEventListener('abort', onStop);
  let timer = setTimeout(onStop, OPEN_TIMEOUT_MS);
  let response: IncomingMessage | null = null;
  const reader = new ServiceTableReader();
  const sample: Buffer[] = [];
  let sampleBytes = 0;
  let total = 0;
  try {
    response = await openStream(url, controller.signal, headers);
    clearTimeout(timer);
    timer = setTimeout(onStop, ACCESS_READ_MS);
    for await (const chunk of response as AsyncIterable<Buffer>) {
      reader.push(chunk);
      if (sampleBytes < CARD_SAMPLE_BYTES) {
        sample.push(chunk);
        sampleBytes += chunk.length;
      }
      total += chunk.length;
      if (total >= ACCESS_MAX_BYTES) break;
    }
  } catch {
    // つながらない、時間切れで切った。読めた分で判定する
  } finally {
    clearTimeout(timer);
    stop.removeEventListener('abort', onStop);
    controller.abort();
    response?.destroy();
  }
  if (total === 0) return null;
  return { ...reader.result(), sample: Buffer.concat(sample) };
}

/** 相手のマシン（Mirakurun）のチューナー */
interface HostTuner {
  /** 受けられる放送の種類 */
  types: string[];
  /** 使っている利用者。`url`は受けている電波（`/api/channels/<型>/<物理チャンネル>/stream`） */
  users: { priority: number; url: string }[];
}

/**
 * 相手のマシンのチューナーの一覧を読む（Mirakurunの`/api/tuners`）。
 * Mirakurunは、ふさがっているチューナーへの同じ優先度の頼みに、十数秒待たせてから503を返す。
 * 電波の数だけ待たないよう、先に一覧を見て、受けられない電波には頼まない。
 *
 * @param baseUrl - 相手のマシンのベースURL
 * @returns チューナーの一覧。読めなければ`null`（mirakcは利用者のURLを返さないので、そのときも`null`）
 */
export async function readHostTuners(baseUrl: string): Promise<HostTuner[] | null> {
  try {
    const response = await fetch(new URL('/api/tuners', baseUrl), {
      signal: AbortSignal.timeout(TUNERS_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = await response.json();
    if (!Array.isArray(body)) return null;
    const list: HostTuner[] = [];
    for (const t of body as Record<string, unknown>[]) {
      if (!Array.isArray(t.types) || !Array.isArray(t.users)) return null;
      const users: HostTuner['users'] = [];
      for (const u of t.users as Record<string, unknown>[]) {
        if (typeof u.url !== 'string') return null;
        users.push({ priority: typeof u.priority === 'number' ? u.priority : 0, url: u.url });
      }
      list.push({ types: t.types.filter((x): x is string => typeof x === 'string'), users });
    }
    return list;
  } catch {
    return null;
  }
}

/**
 * この電波を、この優先度で受けられる見込みがあるか判定する。空いているチューナーがある、同じ電波を受けている（相乗りできる）、
 * または使っている利用者がみな低い優先度なら受けられる。一覧が分からなければ、頼んでみる。
 *
 * @param tunersList - 相手のマシンのチューナーの一覧。分からなければ`null`
 * @param type - 放送の種類
 * @param channel - 物理チャンネル
 * @param priority - 頼む優先度
 * @returns 受けられる見込みがあれば`true`
 */
export function hostCanReceive(
  tunersList: readonly HostTuner[] | null,
  type: string,
  channel: string,
  priority: number,
): boolean {
  if (tunersList === null) return true;
  const path = `/api/channels/${type}/${channel}/`;
  return tunersList
    .filter((t) => t.types.includes(type))
    .some(
      (t) =>
        t.users.length === 0 ||
        t.users.some((u) => u.url.includes(path)) ||
        t.users.every((u) => u.priority < priority),
    );
}

/** 有料の局を確かめるために受ける経路の候補 */
interface AccessSource {
  /** 受けるURL */
  url: URL;
  /** 付けるヘッダー */
  headers: Record<string, string>;
  /** ログ用のラベル */
  label: string;
  /**
   * マシン側で復号した受信か。暗号が残れば、そのマシンのカードで見られない局なので、録画サーバーのカードで確かめずに
   * 「見られない」とする（docs/design/tuner-pc-decode.md §3.5）
   */
  upstream: boolean;
}

/**
 * 受ける経路の候補を作る。先にB、次に相手のマシン（全録と同じか低い優先度）。
 *
 * @param deps - coordinatorの依存
 * @param group - 確かめる中継器
 * @param priorityOverride - 相手のマシンへ頼む優先度。`undefined`なら全録と同じ
 * @param hostTuners - 相手のマシンのチューナーの一覧のキャッシュ（確かめの1回の中で、マシンごとに1度だけ読む）
 * @returns 試す順の候補（URL、ヘッダー、ログ用のラベル、マシン側で復号した受信か）
 */
async function sourcesFor(
  deps: Deps,
  group: AccessGroup,
  priorityOverride: number | undefined,
  hostTuners: Map<number, HostTuner[] | null>,
): Promise<AccessSource[]> {
  const list: AccessSource[] = [];
  const first = group.channels[0];
  const { clientB } = deps;
  const hosts = await deps.db.select().from(tunerHosts);
  const tunerRows = await deps.db
    .select({ hostId: tuners.hostId, band: tuners.band, role: tuners.role })
    .from(tuners);
  // Bの予約・視聴用のチューナーが、この種類をすべてマシン側で復号するマシンにあれば、Bの受信もマシン側で復号済み
  const reservePlaces = decodePlaces(
    hosts,
    tunerRows.filter((t) => t.role === 'reserve'),
    group.type,
  );
  if (
    clientB !== undefined &&
    first !== undefined &&
    !overlapsBroadcastCollection(deps.now(), OPEN_TIMEOUT_MS + ACCESS_READ_MS) &&
    (await usableForB(deps, [first])).length > 0 &&
    !(await bJobActive(deps))
  ) {
    list.push({
      url: clientB.channelStreamUrl(group.type, group.channel, {
        decode: true,
      }),
      headers: {},
      label: 'reserve',
      upstream: !reservePlaces.server && reservePlaces.upstreamHostIds.length > 0,
    });
  }
  for (const host of hosts) {
    if (host.kind === 'local' || host.baseUrl === null) continue;
    if (!tunerRows.some((t) => t.hostId === host.id && tunerChannelTypes(t).includes(group.type)))
      continue;
    const upstream = hostDecodesUpstream(host);
    // 全録と同じ優先度（「ほかの録画に譲る」のマシンは低い値）。同じ優先度の利用者からはチューナーを奪わない
    const priority = priorityOverride ?? remoteTunerPriorityOf(host, { remoteTunerPriority: 0 });
    const base = host.baseUrl.replace(/\/+$/, '');
    if (host.kind === 'mirakurun') {
      // 一覧は確かめの1回の中で1度だけ読む（その間、全録と予約録画の使い方は変わらない見込み）
      if (!hostTuners.has(host.id)) hostTuners.set(host.id, await readHostTuners(base));
      if (!hostCanReceive(hostTuners.get(host.id) ?? null, group.type, group.channel, priority)) {
        continue;
      }
    }
    list.push({
      url: new URL(
        `${base}/api/channels/${encodeURIComponent(group.type)}/${encodeURIComponent(group.channel)}/stream?decode=${upstream ? 1 : 0}`,
      ),
      headers: { 'X-Mirakurun-Priority': String(priority) },
      label: `host:${host.id}`,
      upstream,
    });
  }
  return list;
}

/**
 * 受けた数秒分をmirakc Aのカードの復号器にかける。
 *
 * @param deps - coordinatorの依存
 * @param sample - 受けた数秒分
 * @param stop - 中断のシグナル
 * @returns 契約のないECMの数と、復号後の暗号の数（サービスIDごと）。カードを使えない、応答がなければ`null`
 */
async function checkWithCard(
  deps: Deps,
  sample: Buffer,
  stop: AbortSignal,
): Promise<{ unpurchased: Map<number, number>; after: Map<number, ScrambleCount> } | null> {
  const stateDir = deps.mirakcStateDir;
  if (stateDir === undefined) return null;
  const id = randomUUID();
  const input = join(stateDir, `contract-${id}.ts`);
  const output = join(stateDir, `contract-${id}.out.ts`);
  const resultPath = join(stateDir, CONTRACT_RESULT);
  const requestPath = join(stateDir, CONTRACT_REQUEST);
  try {
    await writeFile(`${input}.tmp`, sample);
    await rename(`${input}.tmp`, input);
    await rm(resultPath, { force: true });
    await writeFile(`${requestPath}.${id}.tmp`, `id=${id}\n`);
    await rename(`${requestPath}.${id}.tmp`, requestPath);
    const deadline = Date.now() + CARD_TIMEOUT_MS;
    while (!stop.aborted && Date.now() < deadline) {
      const text = await readFile(resultPath, 'utf8').catch(() => null);
      const parsed = text === null ? null : parseContractResult(text, id);
      if (parsed !== null) {
        if (!parsed.tool || !parsed.card) {
          deps.log.warn('有料の局をカードで確かめられなかった（カードを使えない）');
          return null;
        }
        const after = readServiceTables(await readFile(output)).scramble;
        return { unpurchased: parsed.unpurchased, after };
      }
      await abortableSleep(500, stop);
    }
    deps.log.warn('有料の局のカードの確かめに、全録の仕組みが応答しなかった');
    return null;
  } catch (error) {
    deps.log.warn({ err: error }, '有料の局をカードで確かめられなかった');
    return null;
  } finally {
    await rm(input, { force: true }).catch(() => undefined);
    await rm(`${input}.tmp`, { force: true }).catch(() => undefined);
    await rm(output, { force: true }).catch(() => undefined);
    await rm(resultPath, { force: true }).catch(() => undefined);
  }
}

/** {@link checkChannelAccess}の結果 */
export interface AccessCheckOutcome {
  /** 確かめの結果の要約 */
  summary: ChannelAccessSummary;
}

/**
 * 中継器を順に確かめ、`channels`に書く。ロックは呼び出し側が持つ。
 *
 * @param deps - coordinatorの依存
 * @param stop - 中断のシグナル（確かめ全体の上限を含む）
 * @param priorityOverride - 相手のマシンへ頼む優先度。省けば全録と同じ
 * @param newCard - 前の確かめのあとに、カードかカードリーダーが変わったか。変わっていれば、前のカードの「見られない」を引き継がない
 * @returns 確かめの結果の要約と、カードを通す中継器の変化
 */
export async function checkChannelAccess(
  deps: Deps,
  stop: AbortSignal,
  priorityOverride?: number,
  newCard = false,
): Promise<AccessCheckOutcome> {
  const { db, log } = deps;
  const rows = await db.select().from(channels);
  const groups = groupAccessChannels(rows);
  // この回で分かった有料（他局のSDTで、まだ受けていない中継器の局も分かる）
  const paid = new Map<string, boolean>();
  for (const r of rows) if (r.paid !== null) paid.set(serviceKey(r.networkId, r.serviceId), r.paid);
  const isPaid = (c: Channel) => paid.get(serviceKey(c.networkId, c.serviceId));
  const read = new Set<string>();
  const results = new Map<number, ChannelAccess | null>();
  const unreadable = new Set<string>();

  // 有料が分かっていない局、有料の局がある中継器を受ける。受けるたびに他局のSDTで分かることが増えるので、毎回選び直す
  const hostTuners = new Map<number, HostTuner[] | null>();
  // 1つの中継器：受けて、有料の局の暗号を数え、残ればカードで確かめる。結果はresultsとpaidに書く
  const checkGroup = async (group: AccessGroup, signal: AbortSignal): Promise<string> => {
    let got: ReadResult | null = null;
    let source = 'none';
    let upstream = false;
    for (const candidate of await sourcesFor(deps, group, priorityOverride, hostTuners)) {
      if (signal.aborted) break;
      got = await readGroup(candidate.url, candidate.headers, signal);
      if (got !== null) {
        source = candidate.label;
        upstream = candidate.upstream;
        break;
      }
    }
    if (got === null) {
      unreadable.add(group.transportGroup);
      return 'unavailable';
    }
    for (const [key, value] of got.paid) paid.set(key, value);
    const scrambled: Channel[] = [];
    for (const c of group.channels) {
      if (isPaid(c) !== true) continue;
      const arrival = judgeArrival(got.scramble.get(c.serviceId));
      if (arrival === 'ok') results.set(c.id, 'ok');
      else if (arrival === 'scrambled') scrambled.push(c);
      else results.set(c.id, null);
    }
    if (scrambled.length > 0 && upstream) {
      // マシン側で復号した受信に暗号が残った：そのマシンのカードで見られない。録画サーバーのカードでは確かめない
      for (const c of scrambled) results.set(c.id, 'none');
      return `${source}+upstream`;
    }
    if (scrambled.length > 0) {
      const card = await checkWithCard(deps, got.sample, signal);
      for (const c of scrambled) {
        results.set(
          c.id,
          card === null
            ? null
            : judgeContract(card.unpurchased.get(c.serviceId) ?? 0, card.after.get(c.serviceId)),
        );
      }
    }
    return `${source}${scrambled.length > 0 ? '+card' : ''}`;
  };

  // 有料が分かっていない局、有料の局がある中継器を受ける。受けるたびに他局のSDTで分かることが増えるので、毎回選び直す。
  // 中継器ごとに上限を付け、上限を過ぎたら止めて次へ進む（どこで待っても、確かめ全体が終わるように）
  for (;;) {
    if (stop.aborted) break;
    const next = groups.find(
      (g) =>
        !read.has(g.transportGroup) &&
        !unreadable.has(g.transportGroup) &&
        g.channels.some((c) => isPaid(c) !== false),
    );
    if (next === undefined) break;
    read.add(next.transportGroup);
    const startedAt = Date.now();
    const groupStop = AbortSignal.any([stop, AbortSignal.timeout(GROUP_LIMIT_MS)]);
    let outcome: string;
    try {
      outcome = await Promise.race([
        checkGroup(next, groupStop),
        new Promise<string>((resolve) => {
          groupStop.addEventListener('abort', () => {
            resolve('timeout');
          });
        }),
      ]);
    } catch (error) {
      log.warn({ err: error, group: next.transportGroup }, '有料の局の中継器を確かめられなかった');
      outcome = 'error';
    }
    if (outcome === 'timeout' || outcome === 'error') unreadable.add(next.transportGroup);
    log.info(
      { group: next.transportGroup, outcome, ms: Date.now() - startedAt },
      '有料の局の中継器を確かめた',
    );
  }

  // 書く：有料（分かった局のみ）と、見られるか（無料の局は消す）
  const at = deps.now();
  const after: Channel[] = [];
  for (const row of rows) {
    const nextPaid = isPaid(row) ?? row.paid;
    const result = results.get(row.id);
    const access = nextPaid === false ? null : nextAccess(row.access, result, newCard);
    const checkedAt = result !== undefined && result !== null ? at : row.accessCheckedAt;
    after.push({ ...row, paid: nextPaid, access, accessCheckedAt: checkedAt });
    if (nextPaid === row.paid && access === row.access && checkedAt === row.accessCheckedAt)
      continue;
    await db
      .update(channels)
      .set({ paid: nextPaid, access, accessCheckedAt: checkedAt })
      .where(eq(channels.id, row.id));
  }

  const paidRows = after.filter((r) => r.paid === true);
  const summary: ChannelAccessSummary = {
    at: at.getTime(),
    running: false,
    checked: paidRows.filter((r) => {
      const result = results.get(r.id);
      return result !== undefined && result !== null;
    }).length,
    none: paidRows.filter((r) => r.access === 'none').length,
    unavailable: paidRows.filter((r) => {
      const result = results.get(r.id);
      return result === undefined || result === null;
    }).length,
  };
  log.info(summary, '有料の局を見られるかを確かめた');
  return { summary };
}

/**
 * 確かめの結果の要約をRedisに書く。
 *
 * @param deps - coordinatorの依存
 * @param summary - 書く要約
 */
async function writeSummary(deps: Deps, summary: ChannelAccessSummary): Promise<void> {
  await deps.redis.set(redisKeys.channelAccessLast, JSON.stringify(summary));
}

/**
 * 最後の確かめの結果を読む。
 *
 * @param redis - Redisのクライアント
 * @returns 最後の確かめの結果。まだなければ、または読めなければ`null`
 */
export async function readChannelAccessSummary(
  redis: Deps['redis'],
): Promise<ChannelAccessSummary | null> {
  const raw = await redis.get(redisKeys.channelAccessLast);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as ChannelAccessSummary;
  } catch {
    return null;
  }
}

/**
 * 有料の局の確かめのジョブ（`channel-access`キュー）を処理する。同時に1つだけ。局ロゴの収集とBのチューナーを取り合わないよう、
 * そのロックも持つ（収集が終わらなければ、確かめを次の回にする）。確かめている間は、ロックを定期的に延長する。
 *
 * @param deps - coordinatorの依存
 * @param payload - ジョブのペイロード
 * @returns 確かめの結果。別の処理が動いている、または局ロゴの収集が終わらずに飛ばしたときは`null`
 * @throws 確かめが失敗したとき、その例外（要約の`running`は`false`に戻してから投げる）
 */
export async function runChannelAccessJob(
  deps: Deps,
  payload: ChannelAccessPayload,
): Promise<AccessCheckOutcome | null> {
  const { redis, log } = deps;
  const lock = await tryAcquireLock(
    redis,
    'channel-access',
    LOCK_TTL_MS,
    redisKeys.channelAccessLock,
  );
  if (lock === null) {
    log.debug('有料の局の確かめは別の処理が動いているので飛ばした');
    return null;
  }
  const controller = new AbortController();
  const stop = deps.stopSignal;
  const onStop = () => {
    controller.abort();
  };
  stop?.addEventListener('abort', onStop);
  let logosLock: Awaited<ReturnType<typeof tryAcquireLock>> = null;
  const renewer = setInterval(() => {
    for (const held of [lock, logosLock]) {
      held
        ?.renew()
        .then((kept) => {
          if (!kept) controller.abort();
        })
        .catch(() => {
          controller.abort();
        });
    }
  }, LOCK_TTL_MS / 3);
  const previous = await readChannelAccessSummary(redis);
  try {
    const waitUntil = Date.now() + LOGOS_WAIT_MS;
    for (;;) {
      logosLock = await tryAcquireLock(redis, 'channel-access', LOCK_TTL_MS, redisKeys.logosLock);
      if (logosLock !== null || controller.signal.aborted || Date.now() > waitUntil) break;
      await abortableSleep(10_000, controller.signal);
    }
    if (logosLock === null) {
      log.info('局ロゴの収集が終わらないので、有料の局の確かめを次の回にした');
      return null;
    }
    await writeSummary(deps, {
      ...(previous ?? { at: null, checked: 0, none: 0, unavailable: 0 }),
      running: true,
    });
    const card = await lastCardFingerprint(deps);
    const cardBeforeCheck = await redis.get(redisKeys.channelAccessCard);
    // 前の確かめのあとに、カードかカードリーダーが変わった（前のカードの「見られない」を引き継がない）
    const newCard = card !== null && cardBeforeCheck !== null && card !== cardBeforeCheck;
    log.info({ reason: payload.reason, newCard }, '有料の局を見られるかを確かめる');
    const outcome = await checkChannelAccess(
      deps,
      AbortSignal.any([controller.signal, AbortSignal.timeout(JOB_LIMIT_MS)]),
      payload.priority,
      newCard,
    );
    await writeSummary(deps, outcome.summary);
    if (card !== null) await redis.set(redisKeys.channelAccessCard, card);
    return outcome;
  } catch (error) {
    await writeSummary(deps, {
      ...(previous ?? { at: null, checked: 0, none: 0, unavailable: 0 }),
      running: false,
    }).catch(() => undefined);
    throw error;
  } finally {
    clearInterval(renewer);
    stop?.removeEventListener('abort', onStop);
    await logosLock?.release().catch(() => undefined);
    await lock.release().catch(() => undefined);
  }
}

/**
 * 最後に終わったカードリーダーの確認の結果から、カードのフィンガープリントを作る。
 *
 * @param deps - DB
 * @returns フィンガープリント。カードが応答していなければ`null`
 */
async function lastCardFingerprint(deps: Pick<Deps, 'db'>): Promise<string | null> {
  const [row] = await deps.db
    .select({ result: setupTasks.result })
    .from(setupTasks)
    .where(and(eq(setupTasks.kind, 'check-card-reader'), eq(setupTasks.status, 'done')))
    .orderBy(desc(setupTasks.id))
    .limit(1);
  const parsed = setupTaskResultSchema.safeParse(row?.result);
  return parsed.success && parsed.data.kind === 'check-card-reader'
    ? cardFingerprint(parsed.data)
    : null;
}

/**
 * カードリーダーの確認が終わったときに呼ぶ。カードが応答していて、最後に有料の局を確かめたときのカードの
 * フィンガープリントと違えば（このマシン⇔LAN越し、LAN越しの相手、リーダーを替えた）、確かめを積む。
 * 契約のあるカードに替えても、毎週の確かめまで「￥」が残らないようにするため。
 *
 * @param deps - キュー、ログ、Redis
 * @param result - カードリーダーの確認の結果
 */
export async function noteCardReaderResult(
  deps: Pick<Deps, 'queues' | 'log' | 'redis'>,
  result: { card: string; readerNames: readonly string[]; remote?: string | null },
): Promise<void> {
  const card = cardFingerprint(result);
  if (card === null) return;
  const before = await deps.redis.get(redisKeys.channelAccessCard);
  if (before === card) return;
  deps.log.info('カードかカードリーダーが変わったので、有料の局の確かめを積む');
  await enqueueChannelAccess(deps, 'card');
}

/**
 * 有料の局の確かめをキューに積む（すでに積まれていれば1つにまとまる）。積めなくても例外にはしない。
 *
 * @param deps - キューとログ
 * @param reason - 確かめのきっかけ
 */
export async function enqueueChannelAccess(
  deps: Pick<Deps, 'queues' | 'log'>,
  reason: ChannelAccessPayload['reason'],
): Promise<void> {
  try {
    await deps.queues.channelAccess.add(
      'channel-access',
      { reason },
      { jobId: jobIds.channelAccess },
    );
  } catch (error) {
    deps.log.warn({ err: error }, '有料の局の確かめを積めなかった');
  }
}
