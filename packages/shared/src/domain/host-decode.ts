/**
 * ネットワーク越しのマシンの「復号する場所」。
 *
 * - 設定（decodeSetting）：auto（自動で判定する。既定）、upstream（マシン側で復号する）、server（録画サーバーで復号する）
 * - 自動の判定（decodeDetected）：マシンの検出で、無料の放送（地デジかBS）を数秒受け（decode=1）、映像と音声のパケットが
 *   暗号のままかを数えて決める。機器の側で復号するマシンは、マシン側になる。
 *   判定できなければnullで、録画サーバーで復号する。判定の結果がないまま、自動以外から自動へ変える保存は断る
 *   （{@link switchesToAutoWithoutDetection}）
 *
 * マシン側で復号するときは、mirakcのチューナーをdecoded: trueにし、受信のURLをdecode=1にする（decode-filterを通さない）。
 *
 * @module
 */
import { TSReader } from '../playback/ts-reader';
import { type ChannelType, type TunerBand, tunerChannelTypes } from './assign-tuners';

/** 復号する場所の設定。auto：自動で判定する、upstream：マシン側、server：録画サーバー */
export type HostDecodeSettingValue = 'auto' | 'upstream' | 'server';
/** 自動の判定の結果。upstream：マシン側で復号する、server：録画サーバーで復号する */
export type HostDecodeDetectionValue = 'upstream' | 'server';

/** 復号する場所の判断に使うマシンの情報 */
export interface HostDecodeInput {
  /** マシンの種類 */
  kind: 'local' | 'mirakc' | 'mirakurun';
  /** 設定 */
  decodeSetting: HostDecodeSettingValue;
  /** 自動の判定の結果。判定できなければnull */
  decodeDetected: HostDecodeDetectionValue | null;
}

/**
 * このマシンの受信をマシン側で復号済みとして扱うか。録画サーバー自身のチューナーはいつもfalseにする。
 *
 * @param host マシンの情報
 * @returns マシン側で復号済みならtrue
 */
export function hostDecodesUpstream(host: HostDecodeInput): boolean {
  if (host.kind === 'local') return false;
  if (host.decodeSetting === 'upstream') return true;
  if (host.decodeSetting === 'server') return false;
  return host.decodeDetected === 'upstream';
}

/**
 * 復号する場所の設定を変えると、判定の結果がないまま「自動で判定する」になるか。
 * 判定の結果がない（null）自動は録画サーバーで復号するので、チューナーのあるマシンで復号している（upstream）マシンを
 * 自動に変えると、録画サーバーにカードがなければ全録が止まる。そのため、自動以外から自動へ変える保存は、
 * 先に検出して判定の結果を得てから受け付ける。もとから自動のマシン（新しく追加したマシンの既定）は
 * 録画サーバーで復号し、この判断の対象にしない。録画サーバー自身のチューナーも対象にしない。
 *
 * @param host 保存してあるマシンの情報（変更の前の設定と、判定の結果）
 * @param next 保存しようとしている設定
 * @returns 判定の結果がないまま自動へ変える保存ならtrue（保存を断る）
 * @see docs/design/tuner-pc-decode.md §3.5
 */
export function switchesToAutoWithoutDetection(
  host: HostDecodeInput,
  next: HostDecodeSettingValue,
): boolean {
  return (
    host.kind !== 'local' &&
    next === 'auto' &&
    host.decodeSetting !== 'auto' &&
    host.decodeDetected === null
  );
}

/** 復号の場所を数えるチューナー */
export interface DecodePlaceTuner {
  /** チューナーのあるマシンのID */
  hostId: number;
  /** 受信できる放送 */
  band: TunerBand;
  /** 用途。`unused`（使わない）は数えない */
  role: 'timeshift' | 'reserve' | 'unused';
}

/** 受信に使うチューナーの、復号する場所の内訳 */
export interface DecodePlaces {
  /** 録画サーバーのカードで復号するチューナーがある（このマシンのチューナーか、録画サーバーで復号するネットワーク越しのマシン） */
  server: boolean;
  /** マシン側で復号するマシンのID（重複なし、マシンの並びの順） */
  upstreamHostIds: number[];
}

/**
 * 受信に使うチューナー（用途が「使わない」のものを除く）を、復号する場所で分ける。
 * カードリーダーの欄（録画サーバーのカードが要るか）、暗号が残ったときの案内、有料の局の判定に使う
 * （docs/design/tuner-pc-decode.md §3.5）。
 *
 * @param hosts マシン（IDと復号の設定）
 * @param tunerList チューナー
 * @param type 放送の種類。指定すると、その種類を受けられるチューナーのみを数える
 * @returns 復号する場所の内訳
 */
export function decodePlaces(
  hosts: readonly (HostDecodeInput & { id: number })[],
  tunerList: readonly DecodePlaceTuner[],
  type?: ChannelType,
): DecodePlaces {
  let server = false;
  const upstream = new Set<number>();
  for (const tuner of tunerList) {
    if (tuner.role === 'unused') continue;
    if (type !== undefined && !tunerChannelTypes(tuner).includes(type)) continue;
    const host = hosts.find((h) => h.id === tuner.hostId);
    if (host === undefined) continue;
    if (hostDecodesUpstream(host)) upstream.add(host.id);
    else server = true;
  }
  return { server, upstreamHostIds: hosts.filter((h) => upstream.has(h.id)).map((h) => h.id) };
}

const NULL_PID = 0x1fff;

/** 暗号のままのパケットの数 */
export interface ScrambleCount {
  /** 数えたパケット（ヌルパケットとPATなどの表のPIDを除く、PESを運ぶPID） */
  packets: number;
  /** そのうち暗号のまま（transport_scrambling_controlが0以外）のパケット */
  scrambled: number;
}

/**
 * MPEG-TSのパケットのうち、暗号のままのものを数える。表（PAT、CAT、NIT、SDT、EIT など、PID 0x0000〜0x002F）と
 * ヌルパケットは、暗号のかからないものなので数えない。同期とパケットのヘッダーはarib-mmt-tlv-tsのTSReaderが読む。
 *
 * @param data MPEG-TSのバイト列
 * @returns 数えたパケットと、暗号のままのパケットの数
 */
export function countScrambledPackets(data: Uint8Array): ScrambleCount {
  const count: ScrambleCount = { packets: 0, scrambled: 0 };
  const reader = new TSReader();
  reader.addEventListener('packet', ({ packet }) => {
    // 送信の誤り（TEI）のあるパケットと、ペイロードのないパケット（適応フィールドのみ。暗号がかからない）は数えない
    if (packet.transportErrorIndicator || (packet.adaptationFieldControl & 0x01) === 0) return;
    if (packet.pid === NULL_PID || packet.pid < 0x0030) return;
    count.packets += 1;
    if (packet.transportScramblingControl !== 0) count.scrambled += 1;
  });
  reader.push(data);
  return count;
}

/** 判定に足りるパケットの数（約1.5MB。地デジの数秒分） */
export const DECODE_PROBE_MIN_PACKETS = 8_000;

/**
 * 暗号のままのパケットの割合から、マシン側で復号できるかを決める。少なすぎる・中間（一部の局だけ解けないなど）は判定しない（null）。
 * 復号済みの録画でも、復号の漏れで0.1%ほどは暗号のまま残ることがある。
 *
 * @param count 暗号のままのパケットの数
 * @returns 判定。判定できなければnull
 */
export function judgeDecodeFromCount(count: ScrambleCount): HostDecodeDetectionValue | null {
  if (count.packets < DECODE_PROBE_MIN_PACKETS) return null;
  const ratio = count.scrambled / count.packets;
  if (ratio <= 0.01) return 'upstream';
  if (ratio >= 0.5) return 'server';
  return null;
}
