/**
 * ネットワーク越しのチューナーのあるマシン（既存のMirakurunかmirakc）を、URLを足すだけで使うための読み取り。
 *
 * 録画サーバーのmirakc A/Bがcurlでストリームを取るので、相手にはMirakurun互換のAPI（/api/version、/api/tuners、
 * /api/channels/{type}/{channel}/stream）があればよく、Miruneは相手の設定を作らない。読むだけで、相手の設定は変えない。
 *
 * ここで読むもの
 * - どのソフトか（Mirakurun／mirakc）とバージョン：Mirakurunだけが持つ`/api/config/tuners`、mirakcだけが持つ`/api/config`で見分ける。
 * - チューナーの一覧：使えないもの（isAvailableがfalse、isFault）、Miruneが扱えない種類（SKYだけなど）を除く。
 * - 復号の場所：Mirakurunはチューナーの設定のdecoder、mirakcはfilters.decode-filterがあれば「相手が復号できる」。
 *   Miruneは録画サーバーで復号するのが基本で、相手の復号を使うのは配置パターン4のみ。
 *   ここで読んだ結果は、画面の案内と、パターン4を選んだのに相手が復号できない食い違いの検出に使う。
 * - 検出の時点でほかの利用者が使っているチューナー：Mirune以外の録画ソフト（EDCBなど）が同じマシンを使っているマーカー。
 *   同じMirakurunを取り合うと台数の検証が成り立たないので、画面で注意する。
 *
 * @see docs/design/tuner-pc.md §2
 * @module
 */
import { z } from 'zod';
import type { TunerBand } from '../domain/assign-tuners';
import {
  type HostDecodeDetectionValue,
  countScrambledPackets,
  judgeDecodeFromCount,
} from '../domain/host-decode';
import { bandFromTypes } from '../domain/tuner-command';
import { type MirakcTuner, channelSchema, tunerSchema, versionSchema } from './schema';

/** 相手のソフト。読み分けられなければunknown */
export type RemoteSoftware = 'mirakurun' | 'mirakc' | 'unknown';

/** 相手が復号できるか。upstream＝相手が復号器を持つ、server＝持たない（録画サーバーで復号する）、unknown＝読めなかった */
export type UpstreamDecode = 'upstream' | 'server' | 'unknown';

/** Mirakurunの /api/config/tuners（tuners.ymlの中身）。decoderがあればそのチューナーの出力を復号できる */
const mirakurunTunerConfigSchema = z.object({
  name: z.string(),
  types: z.array(z.string()).optional(),
  command: z.string().optional(),
  decoder: z.string().nullish(),
  isDisabled: z.boolean().optional(),
});

/** mirakcの /api/config のうち、ここで見る項目だけ */
const mirakcConfigSchema = z.object({
  filters: z
    .object({ 'decode-filter': z.object({ command: z.string().optional() }).optional() })
    .optional(),
  tuners: z.array(z.object({ name: z.string(), decoded: z.boolean().optional() })).optional(),
});

/**
 * 相手の復号の場所を、読めた設定から決める
 *
 * @param input 相手から読めた設定。Mirakurunの`/api/config/tuners`か、mirakcの`/api/config`のどちらか
 * @returns 復号の場所。どちらも読めなければunknown
 */
export function judgeUpstreamDecode(input: {
  mirakurunTuners?: unknown;
  mirakcConfig?: unknown;
}): UpstreamDecode {
  if (input.mirakurunTuners !== undefined) {
    const parsed = z.array(mirakurunTunerConfigSchema).safeParse(input.mirakurunTuners);
    if (!parsed.success) return 'unknown';
    const active = parsed.data.filter((t) => t.isDisabled !== true);
    if (active.length === 0) return 'unknown';
    return active.some((t) => typeof t.decoder === 'string' && t.decoder.trim() !== '')
      ? 'upstream'
      : 'server';
  }
  if (input.mirakcConfig !== undefined) {
    const parsed = mirakcConfigSchema.safeParse(input.mirakcConfig);
    if (!parsed.success) return 'unknown';
    const filter = parsed.data.filters?.['decode-filter']?.command;
    if (typeof filter === 'string' && filter.trim() !== '') return 'upstream';
    // mirakcはdecode-filterがなくても、チューナーごとにdecoded: trueなら復号済みのストリームを出す
    if (parsed.data.tuners?.some((t) => t.decoded === true)) return 'upstream';
    return 'server';
  }
  return 'unknown';
}

/** 使えないチューナーの理由。無効、故障、Miruneが扱えない種類のみ */
export type SkippedReason = 'disabled' | 'fault' | 'unsupported_types';

/** Miruneに登録できる相手のチューナー */
export interface UsableRemoteTuner {
  /** 相手の`/api/tuners`でのチューナーの番号 */
  index: number;
  /** チューナーの名前。同じ名前が重なるときは`名前 (index)` */
  name: string;
  /** 受けられる放送の種類（GR、BS、CS、SKY） */
  types: string[];
  /** 種類から決めたチューナーの区分 */
  band: TunerBand;
}

/** 登録できない相手のチューナー */
export interface SkippedRemoteTuner {
  /** 相手の`/api/tuners`でのチューナーの番号 */
  index: number;
  /** チューナーの名前。同じ名前が重なるときは`名前 (index)` */
  name: string;
  /** 登録できない理由 */
  reason: SkippedReason;
}

/** 検出の時点でほかの利用者が使っていたチューナー */
export interface BusyRemoteTuner {
  /** 相手の`/api/tuners`でのチューナーの番号 */
  index: number;
  /** チューナーの名前 */
  name: string;
  /** 使っている利用者。優先度は未設定なら0 */
  users: { id: string; priority: number }[];
}

/** 相手のチューナーの一覧を分けたもの */
export interface RemoteTunerSummary {
  /** 登録できるチューナー */
  usable: UsableRemoteTuner[];
  /** 登録できないチューナー */
  skipped: SkippedRemoteTuner[];
  /** 登録できるチューナーのうち、検出の時点でほかの利用者が使っていたもの */
  busy: BusyRemoteTuner[];
}

/**
 * /api/tuners の一覧を、Miruneに登録できるもの・できないもの・使用中のものに分ける。
 * 同じ名前が重なるときはindexを添えて区別する（Mirakurunはチューナー名の重複を許す）。
 *
 * @param tuners 相手の`/api/tuners`の一覧
 * @returns 登録できるもの・できないもの・使用中のもの
 */
export function summarizeRemoteTuners(tuners: readonly MirakcTuner[]): RemoteTunerSummary {
  const nameCount = new Map<string, number>();
  for (const t of tuners) nameCount.set(t.name, (nameCount.get(t.name) ?? 0) + 1);
  const displayName = (t: MirakcTuner) =>
    (nameCount.get(t.name) ?? 0) > 1 ? `${t.name} (${t.index})` : t.name;

  const summary: RemoteTunerSummary = { usable: [], skipped: [], busy: [] };
  for (const t of [...tuners].sort((a, b) => a.index - b.index)) {
    const name = displayName(t);
    if (t.isAvailable === false) {
      summary.skipped.push({ index: t.index, name, reason: 'disabled' });
      continue;
    }
    if (t.isFault === true) {
      summary.skipped.push({ index: t.index, name, reason: 'fault' });
      continue;
    }
    const band = bandFromTypes(t.types);
    if (band === null) {
      summary.skipped.push({ index: t.index, name, reason: 'unsupported_types' });
      continue;
    }
    summary.usable.push({ index: t.index, name, types: t.types, band });
    const users = (t.users ?? []).map((u) => ({ id: u.id, priority: u.priority ?? 0 }));
    if (users.length > 0) summary.busy.push({ index: t.index, name, users });
  }
  return summary;
}

/** 相手のマシンを読んだ結果 */
export interface RemoteHostProbe {
  /** 相手のソフト */
  software: RemoteSoftware;
  /** /api/version のcurrent。読めなければnull */
  version: string | null;
  /** チューナーの一覧 */
  tuners: RemoteTunerSummary;
  /** 相手が復号できるか */
  decode: UpstreamDecode;
}

/** {@link probeRemoteHost}の引数 */
export interface ProbeOptions {
  /** 要求に使うfetch。省略すると標準のfetch（テストで差し替える） */
  fetch?: typeof fetch;
  /** 1回の要求を待つ時間（ミリ秒）。省略すると15秒 */
  timeoutMs?: number;
}

/** 相手のマシンに接続できない、または相手がMirakurunでもmirakcでもないときの例外 */
export class RemoteHostError extends Error {
  /**
   * @param message 利用者に見せる理由
   * @param cause 元の例外
   */
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'RemoteHostError';
  }
}

/**
 * URLだけから、相手のソフト・バージョン・チューナー・復号の場所を読む。/api/tuners が読めなければ失敗（それ以外は読めなくてもよい）。
 * 相手の設定は変えない（読むだけ）。
 *
 * @param baseUrl 相手のURL
 * @param options fetchと待つ時間
 * @returns 読んだ結果
 * @throws {@link RemoteHostError} /api/tuners に接続できない、または形が違うとき
 */
export async function probeRemoteHost(
  baseUrl: string,
  { fetch: doFetch = fetch, timeoutMs = 15_000 }: ProbeOptions = {},
): Promise<RemoteHostProbe> {
  const get = async (path: string): Promise<{ status: number; body: unknown } | null> => {
    try {
      const response = await doFetch(new URL(path, baseUrl), {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) return { status: response.status, body: null };
      return { status: response.status, body: await response.json() };
    } catch (error) {
      if (path === '/api/tuners') {
        throw new RemoteHostError(
          `マシンに接続できなかった（${error instanceof Error ? error.message : String(error)}）`,
          error,
        );
      }
      return null;
    }
  };

  const tunersResponse = await get('/api/tuners');
  if (tunersResponse === null || tunersResponse.body === null) {
    throw new RemoteHostError(`マシンに接続できなかった（HTTP ${tunersResponse?.status ?? '-'}）`);
  }
  const tuners = z.array(tunerSchema).safeParse(tunersResponse.body);
  if (!tuners.success) {
    throw new RemoteHostError('チューナーの一覧の形が違う（Mirakurunまたはmirakcではない）');
  }

  const [versionResponse, mirakurunTuners, mirakcConfig] = await Promise.all([
    get('/api/version'),
    get('/api/config/tuners'),
    get('/api/config'),
  ]);
  const version = versionSchema.safeParse(versionResponse?.body);

  let software: RemoteSoftware = 'unknown';
  let decode: UpstreamDecode = 'unknown';
  if (mirakurunTuners?.body !== null && mirakurunTuners?.body !== undefined) {
    software = 'mirakurun';
    decode = judgeUpstreamDecode({ mirakurunTuners: mirakurunTuners.body });
  } else if (mirakcConfig?.body !== null && mirakcConfig?.body !== undefined) {
    software = 'mirakc';
    decode = judgeUpstreamDecode({ mirakcConfig: mirakcConfig.body });
  }

  return {
    software,
    version: version.success ? version.data.current : null,
    tuners: summarizeRemoteTuners(tuners.data),
    decode,
  };
}

/** {@link probeStreamDecode}の結果 */
export interface DecodeProbeResult {
  /** 判定。判定できなければunknown */
  result: HostDecodeDetectionValue | 'unknown';
  /** 判定に受けた局（例：GR 27）。どこも受けられなければnull */
  channel: string | null;
}

/** {@link probeStreamDecode}の引数 */
export interface DecodeProbeOptions {
  /** 要求に使うfetch。省略すると標準のfetch（テストで差し替える） */
  fetch?: typeof fetch;
  /** X-Mirakurun-Priority（ほかの録画に譲るマシンは-1）。省略すると0 */
  priority?: number;
  /** 1つの局を受ける時間の上限（ミリ秒。選局の待ちを含む）。省略すると15秒 */
  timeoutMs?: number;
  /** 1つの局から読む量の上限（バイト）。省略すると{@link DECODE_PROBE_MAX_BYTES} */
  maxBytes?: number;
  /** 試す局の数の上限。省略すると2 */
  maxChannels?: number;
  /**
   * 先に試す電波（Miruneがこのマシンで全録している電波）。Mirakurunもmirakcも、同じ電波の受信はチューナーを分け合うので、
   * チューナーが全録でふさがっていても受けられる。無料の放送（GR・BS）で、相手が持つ電波のみ使う
   */
  preferChannels?: readonly { type: string; channel: string }[];
}

/** 判定に読む量（バイト。地デジで約2秒、BSで約1秒） */
export const DECODE_PROBE_MAX_BYTES = 4 * 1024 * 1024;

/**
 * 復号する場所の自動の判定。無料の放送（地デジ、なければBS）を`decode=1`で数秒受け、
 * 映像と音声のパケットが暗号のままかを数える。暗号がなければ、マシン側で復号できる（相手の復号器、または機器の側の復号）。
 * 契約のない有料のCSは、機器の側でも解けないので使わない。
 * チューナーがふさがっている（503）、局がないなどで判定できなければunknown。相手の設定は変えない。
 *
 * @param baseUrl 相手のURL
 * @param options fetch、優先度、待つ時間、読む量、試す局
 * @returns 判定と、判定に受けた局
 */
export async function probeStreamDecode(
  baseUrl: string,
  {
    fetch: doFetch = fetch,
    priority = 0,
    timeoutMs = 15_000,
    maxBytes = DECODE_PROBE_MAX_BYTES,
    maxChannels = 2,
    preferChannels = [],
  }: DecodeProbeOptions = {},
): Promise<DecodeProbeResult> {
  let list: { type: string; channel: string }[];
  try {
    const response = await doFetch(new URL('/api/channels', baseUrl), {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { result: 'unknown', channel: null };
    const parsed = z.array(channelSchema).safeParse(await response.json());
    if (!parsed.success) return { result: 'unknown', channel: null };
    list = parsed.data;
  } catch {
    return { result: 'unknown', channel: null };
  }
  const free = (c: { type: string }) => c.type === 'GR' || c.type === 'BS';
  const preferred = list.filter(
    (c) => free(c) && preferChannels.some((p) => p.type === c.type && p.channel === c.channel),
  );
  const candidates = [
    ...preferred,
    ...list.filter((c) => c.type === 'GR' && !preferred.includes(c)),
    ...list.filter((c) => c.type === 'BS' && !preferred.includes(c)),
  ].slice(0, maxChannels);

  for (const candidate of candidates) {
    const label = `${candidate.type} ${candidate.channel}`;
    const data = await readStreamHead(
      doFetch,
      new URL(
        `/api/channels/${encodeURIComponent(candidate.type)}/${encodeURIComponent(candidate.channel)}/stream?decode=1`,
        baseUrl,
      ),
      { priority, timeoutMs, maxBytes },
    );
    if (data === null) continue;
    const result = judgeDecodeFromCount(countScrambledPackets(data));
    if (result !== null) return { result, channel: label };
  }
  return { result: 'unknown', channel: null };
}

/**
 * ストリームの先頭を読む。上限か時間に達したら切る
 *
 * @param doFetch 要求に使うfetch
 * @param url ストリームのURL
 * @param options X-Mirakurun-Priorityの値、待つ時間（ミリ秒）、読む量の上限（バイト）
 * @returns 読めた先頭。つながらない、ふさがっている（503など）ならnull
 */
async function readStreamHead(
  doFetch: typeof fetch,
  url: URL,
  { priority, timeoutMs, maxBytes }: { priority: number; timeoutMs: number; maxBytes: number },
): Promise<Uint8Array | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  try {
    const response = await doFetch(url, {
      headers: { 'X-Mirakurun-Priority': String(priority) },
      signal: controller.signal,
    });
    if (!response.ok || response.body === null) return null;
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      // ReadableStreamは非同期に繰り返せる（Node 18以降）。型の上は別の形なので、繰り返しの形として読む
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        chunks.push(chunk);
        size += chunk.byteLength;
        if (size >= maxBytes) break;
      }
    } catch {
      // 時間切れで切った。読めた分で判定する
    } finally {
      controller.abort();
    }
    const data = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      data.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return data;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 注意の種類 */
export type RemoteHostNoticeKind =
  /** 登録しようとした本数が、相手にある本数より多い（登録できない） */
  | 'more_than_detected'
  /** Miruneが相手のチューナーをすべて使う。ほかの録画ソフトが同じマシンを使うと取り合いになる */
  | 'all_tuners'
  /** 検出の時点でほかの利用者が使っていた */
  | 'others_using'
  /** 配置パターン4（相手が復号する）なのに、相手に復号器がない */
  | 'pattern4_without_decoder'
  /**
   * 相手が復号しない（録画サーバーのカードで復号する）。動かし続け、チューナーのあるマシンで復号するよう警告する
   * （docs/design/tuner-pc-decode.md §2、§3.5）
   */
  | 'server_decode';

/** 利用者に見せる注意 */
export interface RemoteHostNotice {
  kind: RemoteHostNoticeKind;
  level: 'error' | 'warning' | 'info';
  /** 画面に出す文（ですます調） */
  message: string;
}

/** 注意の文を決めるのに読む項目。検出の結果（setup_tasks.result）からも作れるよう、必要な項目のみにした */
export interface RemoteHostNoticeProbe {
  /** チューナーの一覧（本数と使用中のものだけを使う） */
  tuners: {
    usable: readonly unknown[];
    skipped?: readonly unknown[];
    busy: readonly BusyRemoteTuner[];
  };
  decode: UpstreamDecode;
}

/** {@link remoteHostNotices}の引数 */
export interface RemoteHostNoticeInput {
  /** 相手を読んだ結果 */
  probe: RemoteHostNoticeProbe;
  /** このマシンのチューナーのうち、Miruneが使う（全録か予約・視聴にする）本数 */
  forMirune: number;
  /** 配置パターン（deployment.pattern）。4のときだけ相手の復号を使う */
  pattern: number | null;
}

const softwareLabel = (software: RemoteSoftware) =>
  software === 'mirakurun'
    ? 'Mirakurun'
    : software === 'mirakc'
      ? 'Mirakurun互換のソフト'
      : 'Mirakurunまたは互換のソフト';

/**
 * 画面に出す呼び名。Mirakurunは利用者が入れる製品の名前なのでそのまま出す。mirakcは内部用語なので出さず、
 * 「Mirakurun互換のソフト」と呼ぶ（docs/design/ui-wording.md §3）。Mirakurunは「Mirakurun 4.3.0」、それ以外は「…（バージョン3.4.92）」
 *
 * @param probe 相手のソフトとバージョン
 * @returns 画面に出す呼び名
 */
export function remoteSoftwareLabel(probe: Pick<RemoteHostProbe, 'software' | 'version'>): string {
  const name = softwareLabel(probe.software);
  if (probe.version === null) return name;
  return probe.software === 'mirakurun'
    ? `${name} ${probe.version}`
    : `${name}（バージョン${probe.version}）`;
}

/**
 * 録画サーバーで復号するネットワーク越しのマシンへの警告の文。検出の注意と、設定「マシンとチューナー」の復号の欄で使う
 * （docs/design/tuner-pc-decode.md §3.5）。
 */
export const SERVER_DECODE_WARNING =
  'このマシンは復号しません。チューナーPCにカードリーダーを接続して、チューナーPCで復号してください。';

/**
 * URLを足したマシンについての注意（設定画面とウィザードが出す。文はですます調、`docs/design/ui-wording.md`）。
 * 台数の検証（assignTuners）はMiruneに登録した本数で行うので、相手をMiruneだけが使うときにのみ厳密に成り立つ。
 *
 * @param input 相手を読んだ結果、Miruneが使う本数、配置パターン
 * @returns 注意の並び（なければ空）
 */
export function remoteHostNotices({
  probe,
  forMirune,
  pattern,
}: RemoteHostNoticeInput): RemoteHostNotice[] {
  const notices: RemoteHostNotice[] = [];
  const detected = probe.tuners.usable.length;
  if (forMirune > detected) {
    notices.push({
      kind: 'more_than_detected',
      level: 'error',
      message: `このマシンで使用できるチューナーは${detected}本です。Miruneが使用する本数を${detected}本以下にしてください。`,
    });
  } else if (detected > 0 && forMirune === detected) {
    notices.push({
      kind: 'all_tuners',
      level: 'warning',
      message:
        'このマシンのチューナーをすべてMiruneが使用します。ほかの録画ソフトも同じマシンを使用する場合は、Miruneが使用する本数を減らしてください。競合すると、全録またはほかの録画ソフトの録画が中断します。',
    });
  }
  if (probe.tuners.busy.length > 0) {
    const names = probe.tuners.busy.map((t) => t.name).join('、');
    notices.push({
      kind: 'others_using',
      level: 'warning',
      message: `現在、ほかのソフトがチューナーを使用しています（${names}）。同じマシンをほかの録画ソフトと共用する場合、Miruneが使用する本数は、ほかの録画ソフトが同時に使用する本数を除いた数にしてください。`,
    });
  }
  if (pattern === 4 && probe.decode === 'server') {
    notices.push({
      kind: 'pattern4_without_decoder',
      level: 'error',
      message:
        'このマシンにはB-CASカードの復号の設定がありません。既存のMirakurunを共用する構成では、このマシンで復号する必要があります。このマシンに復号を設定するか、構成を選択し直してください。',
    });
  } else if (pattern !== 4 && probe.decode === 'server' && forMirune > 0) {
    notices.push({
      kind: 'server_decode',
      level: 'warning',
      message: SERVER_DECODE_WARNING,
    });
  }
  return notices;
}

/** チューナーPCのインストーラーが`/mirune/version.json`で公開する内容 */
export const tunerPcVersionSchema = z.object({
  version: z.string().max(100),
  tunerPcHash: z.string().regex(/^[0-9a-f]{64}$/),
});
/** チューナーPCのバージョンと指紋 */
export type TunerPcVersion = z.infer<typeof tunerPcVersionSchema>;

/**
 * Miruneのインストーラーで用意したチューナーPCの、バージョンと指紋を読む。
 *
 * @param baseUrl - マシンの接続先
 * @param options - fetchと待つ時間
 * @returns 内容。公開していないマシン（404、形が違う）は`null`。通信の失敗など、今回は分からないときは`undefined`
 */
export async function readTunerPcVersion(
  baseUrl: string,
  { fetch: doFetch = fetch, timeoutMs = 8_000 }: ProbeOptions = {},
): Promise<TunerPcVersion | null | undefined> {
  try {
    const response = await doFetch(new URL('/mirune/version.json', baseUrl), {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 404) return null;
    if (!response.ok) return undefined;
    const body: unknown = await response.json().catch(() => null);
    const parsed = tunerPcVersionSchema.safeParse(body);
    return parsed.success ? parsed.data : null;
  } catch {
    return undefined;
  }
}
