/**
 * 番組表の問い合わせ。
 *
 * 1日分の表は、番組・局・保存・変換版/DR（放送画質）を1回のSQLでまとめて取る（番組ごとの追加の問い合わせはしない）。
 * programs・channels・keeps・program_mediaなどを読むのみで、書き込みはしない。
 *
 * @see docs/design/guide.md
 * @module
 */
import { and, asc, eq, gte, inArray, isNull, lt, gt, max, min, or, sql } from 'drizzle-orm';
import {
  type KeepCopyState,
  bsMainServiceId,
  terrestrialChannelNumber,
} from '@mirune/shared/domain';
import {
  type Database,
  channels,
  keeps,
  listLikedProgramIds,
  programMedia,
  programs,
} from '@mirune/shared/db';
import type { GuideScope } from './guide-scope';
import { loadKeepOwnership, loadKeepOwnershipOf, ownershipOf } from './keep-owners';
import { type KeepOwnership, isKept } from './keep-ownership';
import type { GuideMedia } from './guide-status';
import { logoDisplayOrder, logoDisplayTypesSql } from './logos';
import { LIVE_BROADCAST, LIVE_CONVERTED } from './media-states';

/** 番組表の区分 */
export type GuideChannelType = 'GR' | 'BS' | 'CS';
/** 番組表の区分の一覧（地デジ・BS・CSの順） */
export const guideChannelTypes: readonly GuideChannelType[] = ['GR', 'BS', 'CS'];

/** 番組表の区分の表示名 */
export const guideTypeLabels: Record<GuideChannelType, string> = {
  GR: '地デジ',
  BS: 'BS',
  CS: 'CS',
};

/**
 * URLの`type`を区分として読む
 *
 * @param value URLの`type`の値
 * @returns 区分。知らない値・なしはnull
 */
export function parseGuideType(value: string | string[] | undefined): GuideChannelType | null {
  return typeof value === 'string' && (guideChannelTypes as readonly string[]).includes(value)
    ? (value as GuideChannelType)
    : null;
}

/**
 * 表の種別。地デジ・BS・CSのどれか1つ、または3つを並べる（`all`）。
 * `all`のラベルは「全種類」（局の範囲の「すべての局」と同じ語にしない）
 */
export type GuideView = GuideChannelType | 'all';

/** 表の種別の表示名 */
export const guideViewLabels: Record<GuideView, string> = {
  ...guideTypeLabels,
  all: '全種類',
};

/**
 * URLの`type`を表の種別として読む。`all`も受ける
 *
 * @param value URLの`type`の値
 * @returns 表の種別。知らない値・なしはnull
 */
export function parseGuideView(value: string | string[] | undefined): GuideView | null {
  return value === 'all' ? 'all' : parseGuideType(value);
}

/**
 * 局の範囲ごとの既定の種別を返す。全録の局のみは3つを並べ、すべての局は局が多いので地デジ
 *
 * @param scope 局の範囲
 * @returns 既定の表の種別
 */
export function defaultGuideView(scope: GuideScope): GuideView {
  return scope === 'timeshift' ? 'all' : 'GR';
}

/** 番組表の列になる局 */
export interface GuideChannel {
  id: number;
  name: string;
  type: GuideChannelType;
  /** 物理チャンネル（画面には出さない） */
  channel: string;
  /** 全録している局 */
  timeshift: boolean;
  /** 地デジの3桁のチャンネル番号（`051`）。リモコンのキーが分からない局と、BS・CSはnull */
  number: string | null;
  /** サブチャンネルか（地デジは3桁の番号の末尾が1でない。BSは同じネットワークに主チャンネルがあるサービス） */
  isSub: boolean;
  /** ネットワークID。サブチャンネルの主チャンネルを探すのに使う */
  networkId: number;
  /** サービスID */
  serviceId: number;
  /**
   * 番組表に出せる局ロゴのバージョン。nullはロゴがない（まだ集まっていない、ロゴのIDが分からない）。
   * 画像のURLに付けて、ロゴが差し替わったらブラウザに読み直させる
   */
  logoVersion: number | null;
  /** 契約していないため見られない有料の局（「￥」のマーカー。docs/design/paid-channels-remote-card.md §2.4） */
  unwatchable?: boolean;
}

/**
 * 表の列になる局を、`sort_order`の順に読む。
 *
 * 範囲は全録の局だけか、登録されている全部の局。番組情報のない局も列にする（列の中で「番組情報がありません」と出す）。
 * 同じ名前の局（サブチャンネルや、地域ごとの放送局など）は、`network_id`と`service_id`が違う別の局なので、
 * 別の列のまま並べる（同じ組はchannelsの一意制約で1行にまとまっている）。見分けは3桁の番号で付ける。
 *
 * @param db DB接続
 * @param scope 局の範囲（全録の局のみか、すべての局か）
 * @returns 列になる局の一覧
 */
export async function listGuideChannels(db: Database, scope: GuideScope): Promise<GuideChannel[]> {
  const rows = await db
    .select({
      id: channels.id,
      name: channels.name,
      type: channels.type,
      channel: channels.channel,
      timeshift: channels.timeshiftEnabled,
      networkId: channels.networkId,
      serviceId: channels.serviceId,
      remoteControlKeyId: channels.remoteControlKeyId,
      access: channels.access,
      // 放送の局ロゴは (network_id, logo_id) で結びつく。0はNHKの正しいIDなので、nullだけを「なし」にする。
      // 1つの表の問い合わせではdrizzleが列に表の名前を付けないので、副問い合わせの列は別名（sl）で書く
      logoVersion: sql<number | null>`(
        select sl.logo_version from station_logos sl
        where sl.network_id = channels.network_id
          and sl.logo_id = channels.logo_id
          and sl.logo_type in (${logoDisplayTypesSql})
        order by ${logoDisplayOrder(sql.raw('sl.logo_type'))}
        limit 1
      )`,
    })
    .from(channels)
    .where(scope === 'timeshift' ? eq(channels.timeshiftEnabled, true) : undefined)
    .orderBy(asc(channels.sortOrder), asc(channels.id));
  // BSのサブチャンネル（末尾が2・3）は、同じ網に主チャンネル（末尾が1）があるときのみサブとして扱う
  const bsServices = new Set(
    rows.filter((row) => row.type === 'BS').map((row) => `${row.networkId}:${row.serviceId}`),
  );
  return rows.map(({ remoteControlKeyId, access, ...row }) => {
    const number =
      row.type === 'GR' ? terrestrialChannelNumber(remoteControlKeyId, row.serviceId) : null;
    const bsMain = row.type === 'BS' ? bsMainServiceId(row.serviceId) : null;
    const isSub =
      number?.isSub ?? (bsMain !== null && bsServices.has(`${row.networkId}:${bsMain}`));
    return { ...row, number: number?.label ?? null, isSub, unwatchable: access === 'none' };
  });
}

/** 日の範囲を決める2つの端 */
export interface GuideBounds {
  /** 全録している局の、録画が残っている（消えていない実体がある）いちばん古い番組の開始 */
  earliestRecordedStart: Date | null;
  /** 番組情報があるいちばん新しい番組の開始 */
  latestProgramStart: Date | null;
}

/**
 * 番組表で選べる日の範囲を決める2つの端を読む
 *
 * @param db DB接続
 * @returns 録画が残っているいちばん古い番組の開始と、番組情報があるいちばん新しい番組の開始。なければそれぞれnull
 */
export async function guideBounds(db: Database): Promise<GuideBounds> {
  const [earliest, latest] = await Promise.all([
    db
      .select({ at: min(programs.startAt) })
      .from(programMedia)
      .innerJoin(programs, eq(programs.id, programMedia.programId))
      .innerJoin(channels, eq(channels.id, programs.channelId))
      .where(
        and(
          // 過去の日は全録している局だけを出すので、範囲の端も全録している局の録画で決める
          eq(channels.timeshiftEnabled, true),
          isNull(programMedia.deletedAt),
          or(
            and(
              eq(programMedia.kind, 'converted'),
              inArray(programMedia.status, [...LIVE_CONVERTED]),
            ),
            and(
              eq(programMedia.kind, 'broadcast'),
              inArray(programMedia.status, [...LIVE_BROADCAST]),
            ),
          ),
        ),
      ),
    db.select({ at: max(programs.startAt) }).from(programs),
  ]);
  return {
    earliestRecordedStart: earliest[0]?.at ?? null,
    latestProgramStart: latest[0]?.at ?? null,
  };
}

/** 番組の詳細に出す、放送の番組情報（拡張形式・映像・音声・ジャンル・シリーズ・字幕）。保存してある形のまま */
export interface StoredProgramInfo {
  /** 放送の拡張形式の説明 */
  extended: unknown;
  /** ジャンル */
  genres: unknown;
  /** 映像の情報 */
  video: unknown;
  /** 音声の情報 */
  audios: unknown;
  /** 放送のシリーズの情報 */
  series: unknown;
  /** 字幕があるか。不明ならnull */
  hasCaption: boolean | null;
  /** 番組名（[字]・[解]・[二] の記号を読む） */
  name: string;
}

/**
 * 選んだ番組1本の番組情報を読む。1日分の表（`listGuideDay`）には載せない（拡張形式は長く、番組の数だけ重くなるため）
 *
 * @param db DB接続
 * @param programId 番組の番号
 * @returns 番組情報。番組がなければnull
 */
export async function getProgramInfo(
  db: Database,
  programId: number,
): Promise<StoredProgramInfo | null> {
  const [row] = await db
    .select({
      extended: programs.extended,
      genres: programs.genres,
      video: programs.video,
      audios: programs.audios,
      series: programs.eitSeries,
      hasCaption: programs.hasCaption,
      name: programs.name,
    })
    .from(programs)
    .where(eq(programs.id, programId));
  return row ?? null;
}

/** 番組表のセルと詳細のカードに出す番組 */
export interface GuideProgram {
  id: number;
  channelId: number;
  startAt: Date;
  endAt: Date;
  name: string;
  /** 番組の説明。ない番組はnull */
  description: string | null;
  genres: unknown;
  /** 自分が残したか、共通で残した（マーカー「削除対象外」「共通」） */
  kept: boolean;
  /** 持ち主の内訳（docs/design/users.md §6）。自分が残した */
  keptMine: boolean;
  /** 共通で残した */
  keptCommon: boolean;
  /** ほかの人が残した（その人たちの名前） */
  keptOthers: string[];
  /** 自分がスキを付けている（番組の詳細で読むときのみ。`getGuideProgram`） */
  liked?: boolean;
  /** 残した番組のDR（放送画質）のコピーの状態。残していない番組、DR（放送画質）を残さない番組はnull */
  broadcastCopy: KeepCopyState | null;
  /** 進行中（copying）の進み具合（0〜100）。それ以外はnull */
  broadcastCopyPercent: number | null;
  /** 番組にぶら下がる実体（変換済み・DR（放送画質）） */
  media: GuideMedia[];
  /** 有効な予約（番組表のセルのマーカー「予約」に使う。docs/design/reservation.md §8.1）。なければnull。省けば予約を読んでいない */
  reservation?: { status: string; conflict: boolean; fromRule: boolean } | null;
}

/** 番組の有効な予約の状態（1本まで）。番組表と検索の結果が同じ副問い合わせを使う */
const reservationStatusSql = sql<string | null>`(
        select r.status from reservations r
        where r.program_id = ${programs.id}
          and r.status in ('pending', 'waiting_epg', 'scheduled', 'rescheduling', 'recording')
        limit 1
      )`;
const reservationConflictSql = sql<boolean | null>`(
        select r.conflict from reservations r
        where r.program_id = ${programs.id}
          and r.status in ('pending', 'waiting_epg', 'scheduled', 'rescheduling', 'recording')
        limit 1
      )`;

/** 毎回予約の規則から作った予約か（番組表のセルのマーカー「毎回予約」。docs/design/guide.md §10.3） */
const reservationFromRuleSql = sql<boolean | null>`(
        select r.rule_id is not null from reservations r
        where r.program_id = ${programs.id}
          and r.status in ('pending', 'waiting_epg', 'scheduled', 'rescheduling', 'recording')
        limit 1
      )`;

/**
 * 副問い合わせの3列を、番組の予約の形にまとめる
 *
 * @param row 予約の状態・競合・規則由来かの3列
 * @returns 予約の状態。有効な予約がなければnull
 */
function reservationOf(row: {
  reservationStatus: string | null;
  reservationConflict: boolean | null;
  reservationFromRule: boolean | null;
}): { status: string; conflict: boolean; fromRule: boolean } | null {
  return row.reservationStatus === null
    ? null
    : {
        status: row.reservationStatus,
        conflict: row.reservationConflict === true,
        fromRule: row.reservationFromRule === true,
      };
}

/**
 * 番組が放送される時間の最大の長さ。これより長い番組は、日の始まりをまたいでも拾えないことがある
 * （索引（局, 開始）で範囲を絞るための下限に使う）
 */
const MAX_PROGRAM_SPAN_MS = 24 * 3_600_000;

/**
 * 番組にぶら下がる実体（変換済み・DR（放送画質））を、番組ごとのJSONにまとめる副問い合わせ。
 * 番組の数だけ問い合わせを増やさないために、番組表と検索が同じものを使う
 */
export const guideMediaSql = sql<string | GuideMediaJson[]>`coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', m.id,
            'kind', m.kind,
            'status', m.status,
            'deleted', m.deleted_at is not null,
            'hasPath', m.path is not null,
            'expiresAt', m.expires_at,
            'origin', (select rec.origin from recordings rec where rec.id = m.recording_id),
            'fallbackCopy', m.fallback_copy_at is not null,
            'skipReason', m.convert_skip_reason
          )
          order by m.recorded_from nulls last, m.id
        )
        from program_media m
        where m.program_id = ${programs.id}
      ), '[]'::jsonb)`;

/**
 * 1日分（`from`から`to`の間に重なる番組）を、種別（地デジ・BS・CS。`all`は3つとも）の全局ぶん読む。
 * 実体は番組ごとにまとめたJSON（`media`）で受け取り、番組の数だけ問い合わせを増やさない。
 *
 * @param db DB接続
 * @param options 種別（`type`）、範囲の始まりと終わり（`from`・`to`）、局の範囲（`scope`）
 * @param userId 残した番組の持ち主を見分けるユーザー。なければnull
 * @returns 局ごと・開始の順の番組の一覧
 */
export async function listGuideDay(
  db: Database,
  options: { type: GuideView; from: Date; to: Date; scope: GuideScope },
  userId: number | null = null,
): Promise<GuideProgram[]> {
  const rows = await db
    .select({
      id: programs.id,
      channelId: programs.channelId,
      startAt: programs.startAt,
      endAt: programs.endAt,
      name: programs.name,
      description: programs.description,
      genres: programs.genres,
      hasKeep: sql<boolean>`${keeps.programId} is not null`,
      broadcastCopy: keeps.broadcastCopy,
      broadcastCopyPercent: keeps.broadcastCopyPercent,
      media: guideMediaSql,
      reservationStatus: reservationStatusSql,
      reservationConflict: reservationConflictSql,
      reservationFromRule: reservationFromRuleSql,
    })
    .from(programs)
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .leftJoin(keeps, eq(keeps.programId, programs.id))
    .where(
      and(
        options.type === 'all' ? undefined : eq(channels.type, options.type),
        options.scope === 'timeshift' ? eq(channels.timeshiftEnabled, true) : undefined,
        gte(programs.startAt, new Date(options.from.getTime() - MAX_PROGRAM_SPAN_MS)),
        lt(programs.startAt, options.to),
        gt(programs.endAt, options.from),
      ),
    )
    .orderBy(asc(programs.channelId), asc(programs.startAt), asc(programs.id));

  // 持ち主は、残している番組（keepsの行がある番組）だけ引く
  const owners = await loadKeepOwnership(
    db,
    rows.filter((row) => row.hasKeep).map((row) => row.id),
    userId,
  );
  return rows.map((row) => ({
    id: row.id,
    channelId: row.channelId,
    startAt: row.startAt,
    endAt: row.endAt,
    name: row.name,
    description: row.description,
    genres: row.genres,
    ...guideKeepFields(ownershipOf(owners, row.id), row),
    media: parseGuideMedia(row.media),
    reservation: reservationOf(row),
  }));
}

/**
 * 番組表・検索の項目の、残した番組の部分を作る。DR（放送画質）のコピーの状態は、自分と共通の番組のみ出す
 *
 * @param owners 残した番組の持ち主
 * @param row DR（放送画質）のコピーの状態と進み具合
 * @returns 残したか、持ち主の内訳、コピーの状態
 */
export function guideKeepFields(
  owners: KeepOwnership,
  row: { broadcastCopy: KeepCopyState | null; broadcastCopyPercent: number | null },
) {
  const kept = isKept(owners);
  return {
    kept,
    keptMine: owners.keptMine,
    keptCommon: owners.keptCommon,
    keptOthers: owners.keptOthers,
    broadcastCopy: kept ? row.broadcastCopy : null,
    broadcastCopyPercent: kept ? row.broadcastCopyPercent : null,
  };
}

/**
 * 番組1本を、番組表の詳細のカードに出す形で読む。検索の結果から詳細を開くときに使う
 *
 * @param db DB接続
 * @param programId 番組の番号
 * @param userId 残した番組の持ち主とスキを見分けるユーザー。なければnull
 * @returns 番組。なければnull
 */
export async function getGuideProgram(
  db: Database,
  programId: number,
  userId: number | null = null,
): Promise<GuideProgram | null> {
  const [row] = await db
    .select({
      id: programs.id,
      channelId: programs.channelId,
      startAt: programs.startAt,
      endAt: programs.endAt,
      name: programs.name,
      description: programs.description,
      genres: programs.genres,
      broadcastCopy: keeps.broadcastCopy,
      broadcastCopyPercent: keeps.broadcastCopyPercent,
      media: guideMediaSql,
      reservationStatus: reservationStatusSql,
      reservationConflict: reservationConflictSql,
      reservationFromRule: reservationFromRuleSql,
    })
    .from(programs)
    .leftJoin(keeps, eq(keeps.programId, programs.id))
    .where(eq(programs.id, programId));
  if (row === undefined) return null;
  const owners = await loadKeepOwnershipOf(db, programId, userId);
  const liked = userId !== null && (await listLikedProgramIds(db, userId, [programId])).length > 0;
  return {
    ...row,
    liked,
    ...guideKeepFields(owners, row),
    media: parseGuideMedia(row.media),
    reservation: reservationOf(row),
  };
}

/** `guideMediaSql`が返す、実体のJSON */
export interface GuideMediaJson {
  id: number;
  /** DR（放送画質）なら`broadcast`、変換済みなら`converted` */
  kind: 'broadcast' | 'converted';
  status: string;
  /** 実体が削除済みか */
  deleted: boolean;
  /** ファイルのパスがあるか */
  hasPath: boolean;
  /** 自動削除の期限（ISO 8601の文字列）。なければnull */
  expiresAt: string | null;
  /** どの仕組みで録ったか（timeshift／reservation／edcb）。ないときはtimeshift */
  origin?: string;
  /** 変換の代わりにDR（放送画質）を残したコピーである */
  fallbackCopy?: boolean;
  /** 変換しない理由（`convert_skip_reason`）。DRの行のみ。なければnull */
  skipReason?: string | null;
}

/**
 * 副問い合わせのJSONを実体の形に読む。ドライバーによってはJSONが文字列で届くので、どちらでも読む
 *
 * @param value 実体のJSON、またはそのJSON文字列
 * @returns 実体の一覧（期限は`Date`に直す）
 */
export function parseGuideMedia(value: string | GuideMediaJson[]): GuideMedia[] {
  const list = typeof value === 'string' ? (JSON.parse(value) as GuideMediaJson[]) : value;
  return list.map((m) => ({
    id: m.id,
    kind: m.kind,
    status: m.status,
    deleted: m.deleted,
    hasPath: m.hasPath,
    expiresAt: m.expiresAt === null ? null : new Date(m.expiresAt),
    origin: m.origin ?? 'timeshift',
    fallbackCopy: m.fallbackCopy === true,
    skipReason: m.skipReason ?? null,
  }));
}
