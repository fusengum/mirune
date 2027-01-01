/**
 * mirakc A（全録）とmirakc B（予約・視聴）の設定（config.yml）を、スナップショットから作る。
 *
 * 純粋な関数だけを置く。ファイルへの書き込みと反映はworkerが行う。設定ファイルはアプリが生成し、手書きしない。
 *
 * @see docs/design/skeleton.md §2.1
 * @module
 */
import { stringify } from 'yaml';
import {
  BAND_CHANNEL_TYPES,
  type ChannelType,
  type TunerBand,
  assignTuners,
  tunerChannelTypes,
  withLnbPower,
} from '../domain';
import { MirakcConfigError } from './errors';
import { RECORDER_PRIORITY, buildRingPlan } from './ring-plan';
import type {
  MirakcConfigOptions,
  MirakcSnapshot,
  SnapshotChannel,
  SnapshotHost,
  SnapshotTuner,
} from './snapshot';

export { MirakcConfigError } from './errors';

/** 設定を作る対象。mirakc_aは全録、mirakc_bは予約・視聴 */
export type MirakcTarget = 'mirakc_a' | 'mirakc_b';

/** mirakc A（全録）のコンテナの中の待ち受けポート。ホスト側で127.0.0.1に束ねる（compose） */
export const MIRAKC_A_PORT = 40772;
/** mirakc B（予約・視聴）のコンテナの中の待ち受けポート。ホスト側で127.0.0.1に束ねる（compose） */
export const MIRAKC_B_PORT = 40773;
const LISTEN: Record<MirakcTarget, string> = {
  mirakc_a: `0.0.0.0:${MIRAKC_A_PORT}`,
  mirakc_b: `0.0.0.0:${MIRAKC_B_PORT}`,
};
const EPG_CACHE_DIR = '/var/lib/mirakc/epg';
/**
 * 復号のフィルター（decode-filter）のコマンド。チューナーPCの設定の生成（deploy/tuner-pc/config.sh）も同じものを書く
 * （docs/design/tuner-pc-decode.md §3.3。一致は deploy/install/tuner-pc-config.test.ts で確かめる）
 */
export const DECODE_COMMAND = 'arib-b25-stream-test -v 0';
/**
 * 予約録画（B）のファイルを置くディレクトリの根（mirakcのrecording.basedir。1つしか置けない）。変換済みの保存先（archive）の
 * 親をコンテナにマウントした場所にし、どの保存先に録るかはcontentPathの先頭のディレクトリで選ぶ。
 * workerとwebがMIRUNE_ARCHIVE_ROOTとして見る場所と同じパス（composeがBにも同じ場所でマウントする）
 *
 * @see docs/design/reservation.md §3.1
 */
export const RECORDING_BASEDIR = '/srv/mirune/archive';

/** ネットワーク越しの受信を「止まった」とみなす速度（バイト毎秒）。放送波は1波あたり17Mbps以上なので2Mbps（256KB/秒）を下回ることはない */
export const REMOTE_STALL_BYTES_PER_SECOND = 262_144;
/** ネットワーク越しの受信が{@link REMOTE_STALL_BYTES_PER_SECOND}を下回ったまま続いたら止まったとみなす時間（秒） */
export const REMOTE_STALL_SECONDS = 20;
/** ネットワーク越しの受信で、相手につながるまで待つ時間（秒）。相手が落ちているときの待ちを短く切る */
export const REMOTE_CONNECT_TIMEOUT_SECONDS = 5;

/**
 * Bが番組情報を集める間隔。mirakcの既定は1日2回（08:21、20:21）で、全録していない局の番組表には粗すぎる。
 * 毎時41分にする（既定のscan-services 08:01・20:01、sync-clocks 08:11・20:11と時刻が重ならない。
 * チューナーは1本なので、重なると片方が「チューナーがない」で飛ばされる）。形はmirakcのcron（秒 分 時 日 月 曜 年）
 */
const B_UPDATE_SCHEDULES = '0 41 * * * * *';
/**
 * Bの番組情報のジョブのcommand（deploy/mirakc/collect-eits.sh）。電波ごとに、
 * ネットワーク越しのマシンの番組情報をコピーする・受ける・飛ばすを、workerが書いたファイルで決める。引数はmirakcの既定と同じ
 *
 * @see docs/design/epg-sources.md §2.2
 */
export const B_UPDATE_SCHEDULES_COMMAND =
  'mirune-collect-eits{{#sids}} --sids={{{.}}}{{/sids}}{{#xsids}} --xsids={{{.}}}{{/xsids}}';

/**
 * A・Bの局の確かめのジョブのcommand（deploy/mirakc/scan-services.sh）。何も受けられなかったときの「局なし」を出さず、
 * mirakcに前回の局を使い直させる（全録の局が消えて、次の確かめまで録らなくなるのを防ぐ）。引数はmirakcの既定と同じ。
 * 時刻（schedule）は書かず、mirakcの既定（08:01・20:01）のまま
 */
export const SCAN_SERVICES_COMMAND =
  'mirune-scan-services{{#sids}} --sids={{{.}}}{{/sids}}{{#xsids}} --xsids={{{.}}}{{/xsids}}';

/**
 * Miruneが設定を生成するmirakc。配置パターン3・4は予約・視聴側を持たない
 *
 * @param settings 配置パターン（未設定ならnull）と、mirakc Bを管理するか
 * @returns 設定を生成する対象
 */
export function managedTargets(settings: {
  pattern: number | null;
  manageMirakcB: boolean;
}): MirakcTarget[] {
  const hasB = settings.manageMirakcB && settings.pattern !== 3 && settings.pattern !== 4;
  return hasB ? ['mirakc_a', 'mirakc_b'] : ['mirakc_a'];
}

const byOrder = <T extends { sortOrder: number; id: number }>(a: T, b: T) =>
  a.sortOrder - b.sortOrder || a.id - b.id;

/**
 * mirakcの設定でのチューナーの名前（マシンの名前-チューナーの名前）
 *
 * @param host チューナーのあるマシン
 * @param tuner チューナー
 * @returns チューナーの名前
 */
export const mirakcTunerName = (
  host: Pick<SnapshotHost, 'name'>,
  tuner: Pick<SnapshotTuner, 'name'>,
) => `${host.name}-${tuner.name}`;
const tunerName = mirakcTunerName;

/** 「ほかの録画に譲る」のマシンへの受信の優先度。相手（EDCB、EPGStationなど）の既定の0より低い（docs/design/tuner-pc.md §5） */
export const YIELD_PRIORITY = -1;

/**
 * ネットワーク越しのマシンへの受信で付けるX-Mirakurun-Priority。ふだんは基準の値（既定0）で、
 * 「ほかの録画に譲る」のマシンはYIELD_PRIORITY（基準がそれより低ければ基準）。
 * 譲る設定を1つも入れていなければ、既定のまま同じ値になる（設定が変わると全録のmirakcの作り直しが要る）
 *
 * @param host 受信先のマシン
 * @param options 基準の優先度を持つ設定の項目
 * @returns X-Mirakurun-Priorityに付ける値
 */
export function remoteTunerPriorityOf(
  host: Pick<SnapshotHost, 'yieldToOthers'>,
  options: Pick<MirakcConfigOptions, 'remoteTunerPriority'>,
): number {
  return host.yieldToOthers
    ? Math.min(options.remoteTunerPriority, YIELD_PRIORITY)
    : options.remoteTunerPriority;
}

/**
 * 物理チャンネルとして受け付ける形（GRの`27`、BSの`BS15_0`、CSの`CS2`など）。受信コマンドの中にそのまま入るので、
 * 英数字と`_`・`-`のみ（先頭は英数字。オプションと取り違えない）
 */
export const PHYSICAL_CHANNEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

/**
 * mirakcのAPIが返す局の型をMiruneの型にする
 *
 * @param type mirakcの局の型（GR、BS、CSなど）
 * @returns Miruneの型。扱わない型はnull
 */
export function fromMirakcChannelType(type: string): ChannelType | null {
  switch (type) {
    case 'GR':
    case 'BS':
    case 'CS':
      return type;
    default:
      return null;
  }
}

/**
 * このマシンの受信をマシン側で復号済みとして扱うか（配置パターン4、またはマシンごとの「復号する場所」）
 *
 * @param host 受信先のマシン
 * @param options 配置パターンによる復号の設定
 * @returns マシン側で復号済みならtrue。このサーバー自身のチューナーは常にfalse
 */
export const isUpstreamDecoded = (
  host: Pick<SnapshotHost, 'kind' | 'upstreamDecoded'>,
  options: Pick<MirakcConfigOptions, 'upstreamDecoded'>,
): boolean => host.kind !== 'local' && (options.upstreamDecoded || host.upstreamDecoded);

/** Bのネットワーク越しのチューナーの受信コマンド（deploy/mirakc/remote-stream.sh。mirakcのイメージの中） */
export const REMOTE_STREAM_COMMAND = 'mirune-remote-stream';

/**
 * シェルの1つの語にする（全体を'で囲み、中の'は'\''にする）。受信コマンドはmirakcがシェルで実行する
 *
 * @param value 語にする文字列
 * @returns シェルが1つの語として読む文字列
 */
const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

function tunerCommand(
  host: SnapshotHost,
  tuner: SnapshotTuner,
  snapshot: MirakcSnapshot,
  target: MirakcTarget,
): string {
  if (host.kind === 'local') {
    if (tuner.command === null || tuner.command.trim() === '') {
      throw new MirakcConfigError([`${tunerName(host, tuner)}：受信コマンドがない`]);
    }
    return withLnbPower(tuner.command, tuner.lnbPower === true);
  }
  const baseUrl = (host.baseUrl ?? '').replace(/\/+$/, '');
  const decode = isUpstreamDecoded(host, snapshot.options) ? 1 : 0;
  const priority = remoteTunerPriorityOf(host, snapshot.options);
  if (target === 'mirakc_b') {
    // 復号はチューナーのあるマシンで行うので、録画サーバーのカードで解き直す指定は付けない（docs/design/tuner-pc-decode.md §5.1）。
    // Bのネットワーク越しのチューナーは、どれもこのコマンドで受ける。番組情報のジョブが受信の要らない電波を開けたとき、
    // 相手のマシンのチューナーを開けないように、コマンドがB自身の/api/tunersを見る（docs/design/epg-sources.md §2.6）
    return (
      `${REMOTE_STREAM_COMMAND} --url ${shellQuote(baseUrl)} --priority ${priority} --decode ${decode} ` +
      `--type {{{channel_type}}} --channel {{{channel}}} --mirakc 'http://127.0.0.1:${MIRAKC_B_PORT}'`
    );
  }
  // ネットワーク越しの受信（docs/design/tuner-pc.md §3）。
  // -N：受け取った分をすぐ流す（curlの出力の溜め込みでmirakc側の遅れを作らない）。
  // --connect-timeout：相手が落ちているとき、つながらない待ちを短く切る。
  // --speed-limit/--speed-time：相手が止まったのにTCPが切れない（データが来ないまま待ち続ける）のを、1放送波は
  // 常に数Mbps以上あることを使って切る。切れるとmirakcが録画を止めて録り直す（約36秒後に再開）。
  // --retryは付けない：途中から黙ってつなぎ直すと、記録の中に切れ目ができたことがMiruneから見えなくなる。
  return (
    `curl -fsSN --connect-timeout ${REMOTE_CONNECT_TIMEOUT_SECONDS} ` +
    `--speed-limit ${REMOTE_STALL_BYTES_PER_SECOND} --speed-time ${REMOTE_STALL_SECONDS} ` +
    `-H 'X-Mirakurun-Priority: ${priority}' ` +
    shellQuote(`${baseUrl}/api/channels/{{{channel_type}}}/{{{channel}}}/stream?decode=${decode}`)
  );
}

function tunersFor(role: SnapshotTuner['role'], snapshot: MirakcSnapshot) {
  return snapshot.tuners
    .filter((tuner) => tuner.role === role)
    .sort(byOrder)
    .map((tuner) => {
      const host = snapshot.hosts.find((h) => h.id === tuner.hostId);
      if (host === undefined) {
        throw new MirakcConfigError([`${tuner.name}：チューナーのあるマシンが登録されていない`]);
      }
      return { tuner, host };
    });
}

/**
 * 同じ電波のまとまり（transport_group）ごとに1エントリにする
 *
 * @param channels 設定に載る局
 * @returns mirakcのchannelsの項目
 * @throws {@link MirakcConfigError} 物理チャンネルの形が正しくない、または同じまとまりで種類か物理チャンネルが違うとき
 */
function channelEntries(channels: SnapshotChannel[]) {
  const groups = new Map<string, SnapshotChannel[]>();
  for (const channel of [...channels].sort(byOrder)) {
    groups.set(channel.transportGroup, [...(groups.get(channel.transportGroup) ?? []), channel]);
  }
  const issues: string[] = [];
  const entries = [...groups.values()].map((members) => {
    const [first, ...rest] = members as [SnapshotChannel, ...SnapshotChannel[]];
    if (!PHYSICAL_CHANNEL_PATTERN.test(first.channel)) {
      issues.push(`${first.name}：物理チャンネルの形が正しくない`);
    }
    for (const other of rest) {
      if (other.type !== first.type || other.channel !== first.channel) {
        issues.push(`${other.name}：同じ電波のまとまりなのに放送の種類か物理チャンネルが違う`);
      }
    }
    return {
      name: first.name,
      type: first.type,
      channel: first.channel,
      services: members.map((m) => m.serviceId).sort((a, b) => a - b),
    };
  });
  if (issues.length > 0) throw new MirakcConfigError(issues);
  return entries;
}

function timeshiftSection(snapshot: MirakcSnapshot) {
  const plan = buildRingPlan(snapshot);
  const channels = snapshot.channels.filter((channel) => channel.timeshiftEnabled);
  const timeshiftTuners = tunersFor('timeshift', snapshot);

  // 台数の厳密な検証。足りなければ設定を作らない
  const { assignments, shortages } = assignTuners(
    channels,
    timeshiftTuners.map(({ tuner }) => tuner),
    snapshot.pinnedTuners ?? [],
  );
  if (shortages.length > 0) {
    throw new MirakcConfigError(
      shortages.map(
        (s) =>
          `${s.transportGroup}：全録用のチューナーが足りない（${s.mirakcServiceIds.length} 局）`,
      ),
    );
  }
  const tunerByGroup = new Map(assignments.map((a) => [a.transportGroup, a.tunerId]));

  const recorders = Object.fromEntries(
    plan.entries.map((entry) => {
      const channel = channels.find((c) => c.mirakcServiceId === entry.mirakcServiceId);
      if (channel === undefined) throw new Error('リング計画と局が対応しない');
      // mirakcはusesの3項目（tuner、channel-type、channel）が必須
      const pinned = timeshiftTuners.find(
        ({ tuner }) => tuner.id === tunerByGroup.get(channel.transportGroup),
      );
      if (pinned === undefined) throw new Error('割り当てたチューナーが見つからない');
      return [
        entry.recorder,
        {
          'service-id': entry.mirakcServiceId,
          'ts-file': entry.tsFile,
          'data-file': entry.dataFile,
          'chunk-size': entry.chunkSize,
          'num-chunks': entry.numChunks,
          'num-reserves': entry.numReserves,
          priority: RECORDER_PRIORITY,
          uses: {
            tuner: tunerName(pinned.host, pinned.tuner),
            'channel-type': channel.type,
            channel: channel.channel,
          },
        },
      ];
    }),
  );
  return { recorders };
}

/** 待ち受けと番組情報のディレクトリの上書き。全録のチューナー別のmirakc（shards.ts）が、チューナー別のmirakcごとのポートとディレクトリを渡す */
export interface MirakcConfigOverrides {
  /** server.addrsのhttp（例：0.0.0.0:40780） */
  listen?: string;
  /** epg.cache-dir */
  epgCacheDir?: string;
}

/**
 * 予約・視聴用のチューナーがないとき、番組表にも影響するか。録画サーバー自身のチューナーで受ける放送に
 * 全録していない局があれば、その局の番組表はBが集めるので更新されなくなる。ネットワーク越しのマシンの局の番組表は、
 * そのマシンからコピーするのでBは要らない（docs/design/epg-sources.md §2.1）
 *
 * @param snapshot 全チューナー・マシン・局のうち、判定に使う項目
 * @returns 影響する（Bが集めないと番組表が更新されない局がある）ならtrue
 */
export function guideNeedsReserveTuner(snapshot: {
  tuners: readonly { hostId: number; band: TunerBand }[];
  hosts: readonly { id: number; kind: string }[];
  channels: readonly { type: ChannelType; timeshiftEnabled: boolean }[];
}): boolean {
  const localTypes = new Set<ChannelType>(
    snapshot.tuners
      .filter((tuner) => snapshot.hosts.some((h) => h.id === tuner.hostId && h.kind === 'local'))
      .flatMap((tuner) => BAND_CHANNEL_TYPES[tuner.band]),
  );
  return snapshot.channels.some(
    (channel) => localTypes.has(channel.type) && !channel.timeshiftEnabled,
  );
}

/**
 * mirakc A（全録）とB（予約・視聴）のconfig.ymlを作る。同じスナップショットなら同じ文字列になる
 *
 * @param target 作る対象
 * @param snapshot 設定の元になるスナップショット
 * @param overrides 待ち受けと番組情報のディレクトリの上書き
 * @returns config.ymlの文字列
 * @throws {@link MirakcConfigError} Aの全録用のチューナーがない、チューナーが足りない、受信コマンドがないなど、設定を作れないとき
 */
export function buildMirakcConfig(
  target: MirakcTarget,
  snapshot: MirakcSnapshot,
  overrides: MirakcConfigOverrides = {},
): string {
  const role = target === 'mirakc_a' ? 'timeshift' : 'reserve';
  // Aはチューナーをidの順に並べる。順番（sortOrder）は新しく割り当てるときの順にだけ効き、入れ替えても全録の設定を
  // 変えない（変えると反映で全録が途切れる。docs/design/timeshift-hot-change.md §4.2）。Bは順番のまま（mirakcが選ぶ順）
  const tuners =
    target === 'mirakc_a'
      ? tunersFor(role, snapshot).sort((a, b) => a.tuner.id - b.tuner.id)
      : tunersFor(role, snapshot);
  // Bはチューナー0台でも、チューナーなし・局なしの設定で動かしたままにする
  if (tuners.length === 0 && target === 'mirakc_a') {
    throw new MirakcConfigError(['全録用のチューナーがない']);
  }
  // Aは全録の局だけ。Bは予約・視聴用のチューナーで受けられる種類の局を全部（全録の局も、視聴のために含める）
  const receivable = new Set(tuners.flatMap(({ tuner }) => tunerChannelTypes(tuner)));
  const channels =
    target === 'mirakc_a'
      ? snapshot.channels.filter((channel) => channel.timeshiftEnabled)
      : snapshot.channels.filter((channel) => receivable.has(channel.type));

  // 上流（Mirakurun）が復号する構成（パターン4）でも、録画サーバー自身のチューナー（local）は復号されていない。
  // mirakcはdecoded: trueのチューナーにはdecode-filterを通さないので、復号されていないチューナーが1本でもあれば
  // フィルターを付ける（混在しても正しく録れる）
  const tunerEntries = tuners.map(({ tuner, host }) => {
    const decoded = isUpstreamDecoded(host, snapshot.options);
    return {
      name: tunerName(host, tuner),
      types: tunerChannelTypes(tuner),
      command: tunerCommand(host, tuner, snapshot, target),
      ...(decoded ? { decoded: true } : {}),
    };
  });
  const needsDecodeFilter = tunerEntries.some((t) => !('decoded' in t));

  const config = {
    server: {
      addrs: [{ http: overrides.listen ?? LISTEN[target] }],
    },
    epg: { 'cache-dir': overrides.epgCacheDir ?? EPG_CACHE_DIR },
    channels: channelEntries(channels),
    tuners: tunerEntries,
    // 復号。Bは予約録画で先に要る（docs/design/reservation.md §3.1。復号しなければ再生も変換もできない）。
    // カードリーダーはAのコンテナのpcscdが持ち、そのソケット（/run/pcscd）をBにもマウントして使う（docs/design/skeleton.md §2.1.1）。
    // 上流（Mirakurun）が復号する構成（パターン4）では付けない
    ...(needsDecodeFilter ? { filters: { 'decode-filter': { command: DECODE_COMMAND } } } : {}),
    ...(target === 'mirakc_a'
      ? {
          timeshift: timeshiftSection(snapshot),
          jobs: { 'scan-services': { command: SCAN_SERVICES_COMMAND } },
        }
      : {
          // 予約録画（docs/design/reservation.md §3.1）。予約はbasedir/schedules.jsonに保存され、再起動後も読み直される
          recording: { basedir: RECORDING_BASEDIR },
          // 番組情報を集めるジョブ。予約録画中はチューナーが取れず、その回の局が飛ぶ（docs/design/reservation.md §13.1の3）
          jobs: {
            'scan-services': { command: SCAN_SERVICES_COMMAND },
            'update-schedules': {
              command: B_UPDATE_SCHEDULES_COMMAND,
              schedule: B_UPDATE_SCHEDULES,
            },
          },
        }),
  };
  return stringify(config, { lineWidth: 0, aliasDuplicateObjects: false });
}
