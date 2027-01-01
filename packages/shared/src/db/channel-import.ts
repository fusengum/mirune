/**
 * mirakc / Mirakurunの`/api/services`の一覧をchannelsに取り込む。
 *
 * 管理コマンド（channel import）、初期設定ウィザードのチャンネルの検出、設定画面「マシンと保存先」の
 * 「局を取り込む」（coordinator）が同じものを使う。テレビの局（サービスの種類1）だけを取り込み、
 * 全録のオン・オフ、日数、保存先など利用者の設定は上書きしない。
 *
 * 並び順（sort_order）は、すでにある局の並びを変えない。新しい局は、いまの最大の次から、受信側の順
 * （リモコン番号、サービスID）で付ける。空の表への取り込みは1から振る（取り込むたびに1から振り直すと、
 * 一部の放送だけを足したときに既存の局と並び順がぶつかるため）。
 *
 * @module
 */
import { and, eq } from 'drizzle-orm';
import type { ChannelType } from '../domain/assign-tuners';
import { normalizeLogoId } from '../domain/station-logo';
import { PHYSICAL_CHANNEL_PATTERN, fromMirakcChannelType } from '../mirakc/config';
import type { MirakcService } from '../mirakc/schema';
import type { Queryable } from './keep-copy';
import { channels } from './schema';

/** 取り込んだ局1つ分の結果 */
export interface ImportedChannel {
  /** mirakcのサービスの`id`（ネットワークIDとサービスIDから決まる値） */
  mirakcServiceId: number;
  /** 局の名前 */
  name: string;
  /** 放送の種類 */
  type: ChannelType;
  /** 物理チャンネル（受信コマンドに渡す文字列） */
  channel: string;
  /** この取り込みで新しく入った局（すでにあった局はfalse） */
  isNew: boolean;
}

/** {@link importServices}の取り込み方 */
export interface ImportOptions {
  /**
   * すでにある局の扱い。update（既定）：名前、物理チャンネル、ロゴを一覧に合わせる。keep：何も変えない
   * （別のマシンから足すとき、そのマシンの一覧で既存の局の物理チャンネルなどを書き換えない）
   */
  existing?: 'update' | 'keep';
  /** 取り込む放送の種類。省けばすべて */
  types?: readonly ChannelType[];
}

/**
 * サービスの局の種類（Miruneの型）を返す。
 *
 * @param s mirakcのサービス
 * @returns 放送の種類。扱わない種類のときはnull
 */
export const serviceChannelType = (s: MirakcService): ChannelType | null =>
  s.channel === undefined ? null : fromMirakcChannelType(s.channel.type);

/**
 * テレビの局で、扱う放送の種類のものか。物理チャンネルの形は問わない。
 *
 * @param s mirakcのサービス
 * @returns 取り込む種類ならtrue
 */
const isTvService = (s: MirakcService): boolean => s.type === 1 && serviceChannelType(s) !== null;

/**
 * 物理チャンネルが受信コマンドに入れられる形か。ネットワーク越しのマシンが返す値なので確かめる。
 *
 * @param s mirakcのサービス
 * @returns 受信コマンドに渡せる形ならtrue
 */
const hasValidChannel = (s: MirakcService): boolean =>
  PHYSICAL_CHANNEL_PATTERN.test(s.channel?.channel ?? '');

/**
 * サービスの一覧から、取り込むテレビの局を選び、受信側の順（リモコン番号、サービスID）に並べる。
 *
 * @param services mirakcのサービスの一覧
 * @returns 取り込むテレビの局。物理チャンネルの形が正しくない局は含まない
 */
export function selectTvServices(services: readonly MirakcService[]): MirakcService[] {
  return services
    .filter((s) => isTvService(s) && hasValidChannel(s))
    .sort((a, b) => (a.remoteControlKeyId ?? 999) - (b.remoteControlKeyId ?? 999) || a.id - b.id);
}

const keyOf = (networkId: number, serviceId: number) => `${networkId}:${serviceId}`;

/**
 * 局の一覧のうち、放送の種類ごとの数と、まだchannelsにない数を数える。DBには何も書かない。
 *
 * @param db 問い合わせ先のDB
 * @param services mirakcのサービスの一覧
 * @returns 放送の種類ごとの、取り込める局の数（`total`）とそのうち新しい局の数（`added`）
 */
export async function countImportable(
  db: Queryable,
  services: readonly MirakcService[],
): Promise<{ total: Record<ChannelType, number>; added: Record<ChannelType, number> }> {
  const known = new Set(
    (await db.select({ n: channels.networkId, s: channels.serviceId }).from(channels)).map((r) =>
      keyOf(r.n, r.s),
    ),
  );
  const total = { GR: 0, BS: 0, CS: 0 };
  const added = { GR: 0, BS: 0, CS: 0 };
  for (const s of selectTvServices(services)) {
    const type = serviceChannelType(s);
    if (type === null) continue;
    total[type] += 1;
    if (!known.has(keyOf(s.networkId, s.serviceId))) added[type] += 1;
  }
  return { total, added };
}

/**
 * 局の一覧をchannelsに取り込み、取り込んだ局を返す。
 *
 * 物理チャンネルの形が正しくない局は取り込まず、警告を出す。ringStorageIdは新しい行にのみ入れる
 * （既存の行の録画先は変えない）。
 *
 * @param db 書き込み先のDB
 * @param services mirakcのサービスの一覧
 * @param ringStorageId 新しい局の録画先の保存先のid。省略時はnull
 * @param options 既存の局の扱いと、取り込む放送の種類
 * @returns 取り込んだ局（すでにあった局を含む）
 */
export async function importServices(
  db: Queryable,
  services: readonly MirakcService[],
  ringStorageId: number | null = null,
  options: ImportOptions = {},
): Promise<ImportedChannel[]> {
  const rejected = services.filter((s) => isTvService(s) && !hasValidChannel(s));
  if (rejected.length > 0) {
    console.warn(
      `物理チャンネルの形が正しくない局を取り込まない: ${rejected.map((s) => `${s.networkId}-${s.serviceId}`).join(', ')}`,
    );
  }
  const types = options.types === undefined ? null : new Set(options.types);
  const keepExisting = options.existing === 'keep';
  const tv = selectTvServices(services).filter(
    (s) => types === null || types.has(serviceChannelType(s) ?? 'GR'),
  );
  const rows = await db
    .select({ n: channels.networkId, s: channels.serviceId, order: channels.sortOrder })
    .from(channels);
  const known = new Set(rows.map((r) => keyOf(r.n, r.s)));
  let order = rows.reduce((max, r) => Math.max(max, r.order), 0);
  const imported: ImportedChannel[] = [];
  for (const s of tv) {
    const type = serviceChannelType(s);
    if (type === null) continue;
    const channel = s.channel?.channel ?? '';
    const key = keyOf(s.networkId, s.serviceId);
    const isNew = !known.has(key);
    const values = {
      networkId: s.networkId,
      serviceId: s.serviceId,
      mirakcServiceId: s.id,
      name: s.name ?? `${s.networkId}-${s.serviceId}`,
      type,
      channel,
      transportGroup: `${type}${channel}`,
      remoteControlKeyId: s.remoteControlKeyId ?? null,
      logoId: normalizeLogoId(s.logoId),
    };
    if (isNew) {
      await db
        .insert(channels)
        .values({ ...values, sortOrder: ++order, ringStorageId })
        .onConflictDoNothing({ target: [channels.networkId, channels.serviceId] });
      known.add(key);
    } else if (!keepExisting) {
      // 並び順（sort_order）は変えない
      await db
        .update(channels)
        .set({
          name: values.name,
          channel,
          transportGroup: values.transportGroup,
          remoteControlKeyId: values.remoteControlKeyId,
          // 一覧に値がないときは、すでに入っている値を残す
          ...(values.logoId === null ? {} : { logoId: values.logoId }),
        })
        .where(and(eq(channels.networkId, s.networkId), eq(channels.serviceId, s.serviceId)));
    }
    imported.push({ mirakcServiceId: s.id, name: values.name, type, channel, isNew });
  }
  return imported;
}
