/**
 * 局の3桁のチャンネル番号（リモコンで押す番号）。
 *
 * 地デジは「リモコンキー × 10＋ （service_idの下位3ビット）＋1」で、例はテレビ朝日（キー5）の
 * service_id 1064 → 051、1065 → 052。service_idの下位3ビットは同じ局のサブチャンネルの並びで、
 * 0が主チャンネル（末尾が1）。BS・CSの番号は決め方が違い、service_idそのものを使う。
 *
 * @module
 */

/** リモコンキーは1〜12（地デジのリモコンのボタン） */
const MIN_KEY = 1;
const MAX_KEY = 12;

/** 地デジの3桁のチャンネル番号 */
export interface TerrestrialChannelNumber {
  /** `051`のような3桁の文字列 */
  label: string;
  /** サブチャンネル（末尾が1でない）か */
  isSub: boolean;
}

/**
 * 地デジの3桁のチャンネル番号を作る。
 *
 * @param remoteControlKeyId リモコンキー（1〜12）
 * @param serviceId service_id
 * @returns 番号。リモコンキーが分からない、または地デジの範囲の外ならnull
 */
export function terrestrialChannelNumber(
  remoteControlKeyId: number | null | undefined,
  serviceId: number,
): TerrestrialChannelNumber | null {
  if (remoteControlKeyId == null) return null;
  if (!Number.isInteger(remoteControlKeyId) || !Number.isInteger(serviceId)) return null;
  if (remoteControlKeyId < MIN_KEY || remoteControlKeyId > MAX_KEY || serviceId < 0) return null;
  const branch = serviceId & 0b111;
  return {
    label: String(remoteControlKeyId * 10 + branch + 1).padStart(3, '0'),
    isSub: branch !== 0,
  };
}

/**
 * BSのサブチャンネルの主チャンネルのservice_id。BSの番号はservice_idそのもの（101、141…）で、同じ局のサブチャンネルは
 * 末尾が2・3（NHK BSの102、BS日テレの142・143）、主チャンネルは末尾が1。サブチャンネルは、主チャンネルと同じ放送の
 * 時間に、番組名のない番組（イベント共有。主チャンネルの番組を指すのみ）を送る。末尾が2・3でなければnull。
 * 末尾が2・3でも別の局のことがある（WOWOWライブ192など）。その局は自分の番組名を持つので、番組表では出し続ける。
 *
 * @param serviceId BSのservice_id
 * @returns 主チャンネルのservice_id。末尾が2・3でなければnull
 */
export function bsMainServiceId(serviceId: number): number | null {
  if (!Number.isInteger(serviceId) || serviceId < 0) return null;
  const last = serviceId % 10;
  return last === 2 || last === 3 ? serviceId - last + 1 : null;
}

/**
 * 局の3桁の番号（利用者がテレビやレコーダーで見る番号）。地デジはリモコンキーから作る番号、BS・CSは
 * service_idそのもの（NHK BSの101、サブチャンネルの102）。同じ名前の局を画面で見分けるのに使う
 * （物理チャンネルのような内部の識別子は出さない）。
 *
 * @param type 局の種類
 * @param remoteControlKeyId リモコンキー（地デジのみ）
 * @param serviceId service_id
 * @returns 3桁の番号。分からない局と、3桁に収まらない局はnull
 */
export function channelNumberLabel(
  type: 'GR' | 'BS' | 'CS',
  remoteControlKeyId: number | null | undefined,
  serviceId: number,
): string | null {
  if (type === 'GR') return terrestrialChannelNumber(remoteControlKeyId, serviceId)?.label ?? null;
  if (!Number.isInteger(serviceId) || serviceId < 1 || serviceId > 999) return null;
  return String(serviceId).padStart(3, '0');
}

/**
 * 同じ名前の局が並ぶときに、3桁の番号を添えて見分ける名前（`NHK BS（102）`）。名前が重ならない局と、
 * 番号の分からない局は、名前のまま。
 *
 * @param channels 局の一覧
 * @param numberOf 局の3桁の番号を返す関数。分からなければnull
 * @returns 局のIDごとの表示名
 */
export function distinctChannelNames<T extends { id: number; name: string }>(
  channels: readonly T[],
  numberOf: (channel: T) => string | null,
): Map<number, string> {
  const counts = new Map<string, number>();
  for (const channel of channels) counts.set(channel.name, (counts.get(channel.name) ?? 0) + 1);
  return new Map(
    channels.map((channel) => {
      const number = (counts.get(channel.name) ?? 0) > 1 ? numberOf(channel) : null;
      return [channel.id, number === null ? channel.name : `${channel.name}（${number}）`];
    }),
  );
}
