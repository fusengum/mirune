/**
 * 有料の局を見られるかの判定。TSを読む純粋な関数のみで、副作用はない。
 *
 * 1. 有料の局か：SDT（自局0x42と他局0x46）のfree_CA_mode。無料の局も暗号はかかっているが、free_CA_modeは0
 *    （地デジ・BS・CSのいずれも同じ）。
 * 2. 見られるか：有料の局を数秒受けて、局の映像と音声に暗号が残るか。残れば、全録のmirakc Aのカードで
 *    契約のないECMになるかを確かめる（mirakc Aのentrypointのcheck-contract）。
 *
 * @see docs/design/paid-channels-remote-card.md §2.2
 * @module
 */
import { TSReader } from '../playback/ts-reader';
import { DECODE_PROBE_MIN_PACKETS, type ScrambleCount } from './host-decode';

/** 有料の局を見られるか。ok：暗号のない形で届く、card：カードで解ける、none：契約がなく見られない */
export type ChannelAccess = 'ok' | 'card' | 'none';

/**
 * network_idとservice_idの組のキーを作る。
 *
 * @param networkId network_id
 * @param serviceId service_id
 * @returns `network_id:service_id`の形の文字列
 */
export const serviceKey = (networkId: number, serviceId: number) => `${networkId}:${serviceId}`;

/** 受けたTSから読んだ、局の表 */
export interface ServiceTables {
  /** SDTに載った局の有料（free_CA_mode）。キーはserviceKey */
  paid: Map<string, boolean>;
  /** この中継器（PAT）の局ごとの、映像・音声などPMTに載ったPIDのパケットの数と暗号のままの数。キーはservice_id */
  scramble: Map<number, ScrambleCount>;
}

/**
 * 受けているTSを少しずつ読み、SDTの有料と、局ごとの暗号のままのパケットの数を数える。中継器の全体（約30Mbps）を
 * ためずに読むため、他局のSDT（送られるのは最大10秒ごと）が届くまで受けられる。
 * PATとPMTは最初に届いたものを使う。送信の誤り（TEI）のあるパケットとペイロードのないパケットは数えない。
 * 同期、セクションの組み立てとCRCの確かめ、PAT・PMT・SDTの読み取りはarib-mmt-tlv-tsのTSReaderに任せる。
 *
 * @see {@link readServiceTables}
 */
export class ServiceTableReader {
  private readonly paid = new Map<string, boolean>();
  private readonly total = new Map<number, number>();
  private readonly scrambled = new Map<number, number>();
  /** 番組番号 → PMTのPID（最初に届いたPATから） */
  private pmtPids: Map<number, number> | null = null;
  private readonly pmtByProgram = new Map<number, number[]>();
  private readonly reader = new TSReader();

  constructor() {
    this.reader.addEventListener('packet', ({ packet }) => {
      if (packet.transportErrorIndicator || (packet.adaptationFieldControl & 0x01) === 0) return;
      this.total.set(packet.pid, (this.total.get(packet.pid) ?? 0) + 1);
      if (packet.transportScramblingControl !== 0) {
        this.scrambled.set(packet.pid, (this.scrambled.get(packet.pid) ?? 0) + 1);
      }
    });
    this.reader.addEventListener('pat', ({ section }) => {
      if (this.pmtPids !== null) return;
      this.pmtPids = new Map();
      for (const program of section.programs) {
        if (program.type === 'program')
          this.pmtPids.set(program.programNumber, program.programMapPID);
      }
    });
    this.reader.addEventListener('sdt', ({ section }) => {
      for (const service of section.services) {
        this.paid.set(serviceKey(section.originalNetworkId, service.serviceId), service.freeCAMode);
      }
    });
    this.reader.addEventListener('pmt', ({ pid, section }) => {
      const program = section.programNumber;
      if (this.pmtPids?.get(program) === pid && !this.pmtByProgram.has(program)) {
        this.pmtByProgram.set(
          program,
          section.streams.map((stream) => stream.elementaryPID),
        );
      }
    });
  }

  /**
   * 受けたTSを読ませる。
   *
   * @param chunk TSのバイト列
   */
  push(chunk: Uint8Array): void {
    this.reader.push(chunk);
  }

  /**
   * ここまでに読んだ結果を返す。
   *
   * @returns SDTの有料と、局ごとの暗号のパケットの数
   */
  result(): ServiceTables {
    const scramble = new Map<number, ScrambleCount>();
    for (const [program, pids] of this.pmtByProgram) {
      const count: ScrambleCount = { packets: 0, scrambled: 0 };
      for (const pid of pids) {
        count.packets += this.total.get(pid) ?? 0;
        count.scrambled += this.scrambled.get(pid) ?? 0;
      }
      scramble.set(program, count);
    }
    return { paid: new Map(this.paid), scramble };
  }
}

/**
 * TSをまとめて読む。試験と、読み終えたTSのために使う。
 *
 * @param data TSのバイト列
 * @returns SDTの有料と、局ごとの暗号のパケットの数
 */
export function readServiceTables(data: Uint8Array): ServiceTables {
  const reader = new ServiceTableReader();
  reader.push(data);
  return reader.result();
}

/**
 * 1局の判定に足りるパケットの数。中継器の数秒を局で分けるので、
 * マシンの判定（DECODE_PROBE_MIN_PACKETS）の1/8にする
 */
export const ACCESS_PROBE_MIN_PACKETS = DECODE_PROBE_MIN_PACKETS / 8;

/**
 * 届いた局の暗号の割合から判定する。
 *
 * @param count 局の映像・音声のパケットの数と、暗号のままの数
 * @returns 届いた時点で解けていれば`ok`、暗号のままなら`scrambled`（カードで確かめる）。
 * パケットが少ないか割合が中間ならundefined
 */
export function judgeArrival(count: ScrambleCount | undefined): 'ok' | 'scrambled' | undefined {
  if (count === undefined || count.packets < ACCESS_PROBE_MIN_PACKETS) return undefined;
  const ratio = count.scrambled / count.packets;
  if (ratio <= 0.01) return 'ok';
  if (ratio >= 0.5) return 'scrambled';
  return undefined;
}

/**
 * 暗号のまま届いた有料の局の、カードで確かめた結果からの判定（mirakc Aのcheck-contract）。
 * 契約のないECMがあればnone（「￥」）、通したあとに解けていればcard、どちらでもなければnull（分からない）。
 *
 * @param unpurchased その局の契約のないECMの数。復号器は契約のない局のみを出すので、出なければ0
 * @param after 復号器を通したあとの、その局の暗号のパケットの数
 * @returns 判定。分からなければnull
 */
export function judgeContract(
  unpurchased: number,
  after: ScrambleCount | undefined,
): 'card' | 'none' | null {
  if (unpurchased > 0) return 'none';
  return judgeArrival(after) === 'ok' ? 'card' : null;
}

/**
 * 今回の結果と前の値から、記録する値を決める。届いた時点で解けた（ok）が、前の値がcardなら、cardのままにする。
 * 前の値がcardでもokでもなければ、okにしない（無料の放送の時間帯と見分けられないため）。
 * cardの中継器は受信コマンドの中でカードを通すので、届いた時点で解けて見える
 * （docs/design/paid-channels-remote-card.md §3.6）。
 * 分からなければ前の値のまま。ただし、カードかカードリーダーが変わったあと（cardChanged）は、前のカードの「見られない」（none）を
 * 引き継がず、分からない（null）にする。cardは引き継ぐ（受信コマンドでカードを通している中継器の設定を、確かめられなかっただけで
 * 外さないため。新しいカードで見られなければ、次に確かめたときにnoneになる）。
 *
 * @param previous 前に記録した値
 * @param result 今回の判定。分からなければnullかundefined
 * @param cardChanged カードかカードリーダーが変わったか
 * @returns 記録する値
 */
export function nextAccess(
  previous: ChannelAccess | null,
  result: ChannelAccess | null | undefined,
  cardChanged = false,
): ChannelAccess | null {
  if (result === null || result === undefined) {
    return cardChanged && previous === 'none' ? null : previous;
  }
  if (result === 'ok') {
    // 暗号のない形で届いたのは、無料の放送の時間帯かもしれない。カードで見られる根拠にしない。
    // cardとokは引き継ぎ、noneは（cardChangedでなければ）そのまま、前の値がなければ分からない（null）にする
    if (previous === 'card' || previous === 'ok') return previous;
    return cardChanged && previous === 'none' ? null : previous;
  }
  return result;
}

/**
 * カードリーダーの確認の結果から、カードのマーカーを作る。有料の局の確かめを積み直すかの判定に使う。
 *
 * リーダーの名前と、LAN越しの相手のアドレスでできていて、カードの番号やATRは使わない（持たない）。
 * そのため、同じリーダーでカードだけを差し替えたことは、間にカードがない状態の確認がなければ分からない。
 *
 * @param result カードリーダーの確認の結果
 * @returns マーカーの文字列。カードが応答していないときはnull
 */
export function cardFingerprint(result: {
  /** カードの状態。`present`のときのみマーカーを作る */
  card: string;
  /** リーダーの名前 */
  readerNames: readonly string[];
}): string | null {
  if (result.card !== 'present') return null;
  // remoteは常にnull。記録済みのマーカーと同じ形にするために残す
  // （キーを除くと、更新しただけで「カードが変わった」と扱う）
  return JSON.stringify({ remote: null, readers: [...result.readerNames].sort() });
}
