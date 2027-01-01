/**
 * 番組（Mirakurun・mirakcの番組の形）を、mirakc-arib collect-eitsの出力と同じ形のEIT[schedule]のセクションにする。
 *
 * mirakc Bの番組情報のジョブに、ネットワーク越しのマシンの番組情報を渡すのに使う。副作用はない。
 *
 * 形はmirakc 3.4.92の`EitSection`（mirakc-core/src/epg/models.rs）に合わせる。mirakcとmirakc-aribの間の取り決めで、
 * 公開のAPIではないので、mirakcの版を上げるときに確かめる。mirakcが受け取るのはtable_idが0x50・0x51（基本）と
 * 0x58・0x59（拡張）のみ。表は「今日」（日本時間）からの4日ずつで、1日は3時間のセグメント8つ、セグメントは8つのセクション。
 * mirakcは届いたセグメントのみを置き換えるので、番組のないセグメントも空のセクションで出す（時刻が変わって別のセグメントに
 * 移った番組を、前のセグメントから消すため）。
 *
 * @see docs/design/epg-sources.md §2.2
 * @module
 */
import type { MirakcProgram } from './schema';
import { jstAt, jstDateKey } from '../domain/jst';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const SEGMENT_MS = 3 * HOUR_MS;
/** mirakcが受け取る日数（表0x50・0x51の8日分） */
export const EIT_DAYS = 8;
const SEGMENTS_PER_DAY = 8;
const SECTIONS_PER_SEGMENT = 8;
/** 表の最後のセグメントの先頭のセクションの番号（31×8）。mirakcは使わないが、放送と同じ値にする */
const LAST_SECTION_NUMBER = 0xf8;
const BASIC_TABLE_ID = 0x50;
const EXTENDED_TABLE_ID = 0x58;
/** 映像・音声の言語の既定（「jpn」） */
const JPN = languageCode('jpn');

/** mirakc-aribの記述子（`$type`で種類を分ける） */
export type EitDescriptorJson =
  | { $type: 'ShortEvent'; eventName?: string; text?: string }
  | {
      $type: 'Component';
      streamContent: number;
      componentType: number;
      componentTag: number;
      languageCode: number;
    }
  | {
      $type: 'AudioComponent';
      streamContent: number;
      componentType: number;
      componentTag: number;
      simulcastGroupTag: number;
      esMultiLingualFlag: boolean;
      mainComponentFlag: boolean;
      qualityIndicator: number;
      samplingRate: number;
      languageCode: number;
      languageCode2?: number;
    }
  | { $type: 'Content'; nibbles: [number, number, number, number][] }
  | {
      $type: 'Series';
      seriesId: number;
      repeatLabel: number;
      programPattern: number;
      expireDate?: number;
      episodeNumber: number;
      lastEpisodeNumber: number;
      seriesName?: string;
    }
  | {
      $type: 'EventGroup';
      groupType: number;
      events: { originalNetworkId?: number; serviceId: number; eventId: number }[];
    }
  | { $type: 'ExtendedEvent'; items: [string, string][] };

/** EITのイベント（1つの番組）のJSON */
export interface EitEventJson {
  eventId: number;
  /** UNIXのミリ秒 */
  startTime: number;
  /** ミリ秒 */
  duration: number;
  scrambled: boolean;
  descriptors: EitDescriptorJson[];
}

/** mirakc-aribが出すEITのセクションのJSON。mirakcの`EitSection`と同じ形 */
export interface EitSectionJson {
  originalNetworkId: number;
  /** 作る側は0にする（mirakcは使わない） */
  transportStreamId: number;
  serviceId: number;
  /** 0x50・0x51（基本）、0x58・0x59（拡張） */
  tableId: number;
  /** セクションの番号。セグメントの先頭は8の倍数 */
  sectionNumber: number;
  /** 表の最後のセグメントの先頭のセクションの番号 */
  lastSectionNumber: number;
  /** セグメントの最後のセクションの番号 */
  segmentLastSectionNumber: number;
  /** セクションの版（0〜31） */
  versionNumber: number;
  events: EitEventJson[];
}

/** {@link buildEitSections}の引数 */
export interface BuildEitSectionsInput {
  /** 局のネットワークID */
  networkId: number;
  /** 局のサービスID */
  serviceId: number;
  /** その局の番組。開始・長さが未定の番組と、8日の外の番組は使わない */
  programs: readonly MirakcProgram[];
  /** 「今日」（日本時間の日付。`YYYY-MM-DD`）。mirakcがジョブを動かす日と同じにする */
  today: string;
  /** セクションの版（0〜31）。mirakcは比べないが、放送と同じ範囲にする */
  versionNumber?: number;
}

/**
 * 3文字の言語コード（ISO 639-2）を、記述子の24ビットの値にする。3文字でなければ「jpn」
 *
 * @param code 言語コード（例 `jpn`）
 * @returns 24ビットの値
 */
export function languageCode(code: string): number {
  if (!/^[\x20-\x7e]{3}$/.test(code)) return languageCode('jpn');
  return (code.charCodeAt(0) << 16) | (code.charCodeAt(1) << 8) | code.charCodeAt(2);
}

/** 標本化周波数（Hz）を、音声コンポーネント記述子の値にする（mirakcの`convert_sampling_rate`の逆） */
const SAMPLING_RATE_CODES: Record<number, number> = {
  16_000: 1,
  22_050: 2,
  24_000: 3,
  32_000: 5,
  44_100: 6,
  48_000: 7,
};

/** 関連する番組の種類（Mirakurunの文字列）を、イベントグループ記述子のgroup_typeにする（mirakcの逆） */
const GROUP_TYPES: Record<string, number> = { shared: 1, relay: 2, movement: 3 };

/**
 * 「今日」の日本時間の0時（UNIXのミリ秒）
 *
 * @param today 日本時間の日付（`YYYY-MM-DD`）
 * @returns その日の日本時間の0時（UNIXのミリ秒）
 * @throws 日付の形が違うとき
 */
export function jstMidnight(today: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(today);
  if (match === null) throw new Error(`日付の形が違う: ${today}`);
  return jstAt(Number(match[1]), Number(match[2]), Number(match[3])).getTime();
}

/** 日本時間の日付（`YYYY-MM-DD`） */
export const jstDate = jstDateKey;

function basicDescriptors(program: MirakcProgram): EitDescriptorJson[] {
  const descriptors: EitDescriptorJson[] = [];
  if (program.name !== undefined || program.description !== undefined) {
    descriptors.push({
      $type: 'ShortEvent',
      ...(program.name === undefined ? {} : { eventName: program.name }),
      ...(program.description === undefined ? {} : { text: program.description }),
    });
  }
  const video = program.video;
  if (
    video !== undefined &&
    typeof video.streamContent === 'number' &&
    typeof video.componentType === 'number'
  ) {
    descriptors.push({
      $type: 'Component',
      streamContent: video.streamContent,
      componentType: video.componentType,
      componentTag: 0,
      languageCode: JPN,
    });
  }
  (program.audios ?? []).forEach((audio, index) => {
    const langs = audio.langs ?? [];
    const second = langs[1];
    descriptors.push({
      $type: 'AudioComponent',
      streamContent: 2,
      componentType: audio.componentType ?? 3,
      componentTag: audio.componentTag ?? 0x10 + index,
      simulcastGroupTag: 0xff,
      esMultiLingualFlag: second !== undefined,
      mainComponentFlag: audio.isMain ?? index === 0,
      qualityIndicator: 1,
      samplingRate: SAMPLING_RATE_CODES[audio.samplingRate ?? 48_000] ?? 7,
      languageCode: languageCode(langs[0] ?? 'jpn'),
      ...(second === undefined ? {} : { languageCode2: languageCode(second) }),
    });
  });
  if (program.genres !== undefined && program.genres.length > 0) {
    descriptors.push({
      $type: 'Content',
      nibbles: program.genres.map((g) => [g.lv1, g.lv2, g.un1 ?? 0xf, g.un2 ?? 0xf]),
    });
  }
  const series = program.series;
  if (series !== undefined) {
    descriptors.push({
      $type: 'Series',
      seriesId: series.id,
      repeatLabel: series.repeat ?? 0,
      programPattern: series.pattern ?? 0,
      ...(series.expireAt === undefined || series.expireAt < 0
        ? {}
        : { expireDate: series.expireAt }),
      episodeNumber: series.episode ?? 0,
      lastEpisodeNumber: series.lastEpisode ?? 0,
      ...(series.name === undefined || series.name === '' ? {} : { seriesName: series.name }),
    });
  }
  const related = program.relatedItems ?? [];
  const first = related[0];
  const groupType = first?.type === undefined ? undefined : GROUP_TYPES[first.type];
  if (groupType !== undefined) {
    descriptors.push({
      $type: 'EventGroup',
      groupType,
      events: related.map((item) => ({
        ...(typeof item.networkId === 'number' ? { originalNetworkId: item.networkId } : {}),
        serviceId: item.serviceId,
        eventId: item.eventId,
      })),
    });
  }
  return descriptors;
}

/**
 * 1つの局の番組を、8日分（基本と拡張、それぞれ64のセグメント）のセクションにする。セグメントの順に並べる。
 * セグメントは番組の開始の時刻で決める（放送と同じ）
 *
 * @param input 局のID、番組、「今日」、セクションの版
 * @returns セクションの並び（セグメントごとに、基本と拡張の順）
 */
export function buildEitSections(input: BuildEitSectionsInput): EitSectionJson[] {
  const midnight = jstMidnight(input.today);
  const end = midnight + EIT_DAYS * DAY_MS;
  const bySegment = new Map<number, MirakcProgram[]>();
  for (const program of input.programs) {
    if (program.startAt === null || program.duration === null) continue;
    if (program.startAt < midnight || program.startAt >= end) continue;
    const index = Math.floor((program.startAt - midnight) / SEGMENT_MS);
    const list = bySegment.get(index);
    if (list === undefined) bySegment.set(index, [program]);
    else list.push(program);
  }

  const versionNumber = input.versionNumber ?? 0;
  const sections: EitSectionJson[] = [];
  for (let index = 0; index < EIT_DAYS * SEGMENTS_PER_DAY; index += 1) {
    const day = Math.floor(index / SEGMENTS_PER_DAY);
    const segmentInTable = (day % 4) * SEGMENTS_PER_DAY + (index % SEGMENTS_PER_DAY);
    const sectionNumber = segmentInTable * SECTIONS_PER_SEGMENT;
    const programs = [...(bySegment.get(index) ?? [])].sort(
      (a, b) => (a.startAt ?? 0) - (b.startAt ?? 0) || a.eventId - b.eventId,
    );
    const base = {
      originalNetworkId: input.networkId,
      transportStreamId: 0,
      serviceId: input.serviceId,
      sectionNumber,
      lastSectionNumber: LAST_SECTION_NUMBER,
      segmentLastSectionNumber: sectionNumber,
      versionNumber,
    };
    const event = (program: MirakcProgram, descriptors: EitDescriptorJson[]): EitEventJson => ({
      eventId: program.eventId,
      startTime: program.startAt ?? 0,
      duration: program.duration ?? 0,
      scrambled: program.isFree === false,
      descriptors,
    });
    sections.push({
      ...base,
      tableId: BASIC_TABLE_ID + Math.floor(day / 4),
      events: programs.map((program) => event(program, basicDescriptors(program))),
    });
    sections.push({
      ...base,
      tableId: EXTENDED_TABLE_ID + Math.floor(day / 4),
      events: programs
        .filter((program) => Object.keys(program.extended ?? {}).length > 0)
        .map((program) =>
          event(program, [
            { $type: 'ExtendedEvent', items: Object.entries(program.extended ?? {}) },
          ]),
        ),
    });
  }
  return sections;
}
