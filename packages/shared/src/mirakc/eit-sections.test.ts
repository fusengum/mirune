import { describe, expect, it } from 'vitest';
import { buildEitSections, jstDate, jstMidnight, languageCode } from './eit-sections';
import type { MirakcProgram } from './schema';

/* 番組をmirakc-aribの出力と同じ形のEITのセクションにする（docs/design/epg-sources.md §2.2） */

const MIN = 60_000;
const HOUR = 60 * MIN;
const TODAY = '2026-11-12';
const midnight = jstMidnight(TODAY);

const program = (eventId: number, startAt: number, extra: Partial<MirakcProgram> = {}) =>
  ({
    id: 11 * 10 ** 10 + 101 * 10 ** 5 + eventId,
    eventId,
    serviceId: 101,
    networkId: 11,
    startAt,
    duration: 30 * MIN,
    isFree: true,
    name: `番組${eventId}`,
    ...extra,
  }) satisfies MirakcProgram;

const build = (programs: MirakcProgram[]) =>
  buildEitSections({ networkId: 11, serviceId: 101, programs, today: TODAY });

describe('buildEitSections', () => {
  it('8日分の区切り（1日8つ）ごとに、基本と拡張のセクションを1つずつ出す。番組のない区切りも空で出す', () => {
    const sections = build([]);
    expect(sections).toHaveLength(8 * 8 * 2);
    expect(new Set(sections.map((s) => s.tableId))).toEqual(new Set([0x50, 0x51, 0x58, 0x59]));
    expect(sections.every((s) => s.events.length === 0)).toBe(true);
    expect(sections.every((s) => s.originalNetworkId === 11 && s.serviceId === 101)).toBe(true);
  });

  it('番組は開始の時刻の区切りに入る。表（4日ずつ）、区切りの番号（×8）、区切りの最後のセクションの番号', () => {
    const sections = build([
      program(1, midnight + 4 * HOUR), // 0日目の2つ目の区切り
      program(2, midnight + 5 * 24 * HOUR + 22 * HOUR), // 5日目の最後の区切り
    ]);
    const withEvents = sections.filter((s) => s.tableId < 0x58 && s.events.length > 0);
    expect(withEvents.map((s) => [s.tableId, s.sectionNumber, s.segmentLastSectionNumber])).toEqual(
      [
        [0x50, 8, 8],
        [0x51, (1 * 8 + 7) * 8, (1 * 8 + 7) * 8],
      ],
    );
    // mirakcの日の番号（table_id % 8 × 4 ＋ 区切りの番号 / 8）と区切りの中の番号が、開始の日と時刻に合う
    const unit = (s: { tableId: number; sectionNumber: number }) =>
      (s.tableId % 8) * 4 + Math.floor(s.sectionNumber / 8 / 8);
    expect(withEvents.map(unit)).toEqual([0, 5]);
  });

  it('今日より前と8日より先、開始や長さが未定の番組は入れない', () => {
    const sections = build([
      program(1, midnight - 30 * MIN),
      program(2, midnight + 8 * 24 * HOUR),
      { ...program(3, midnight + HOUR), duration: null },
      { ...program(4, midnight + HOUR), startAt: null },
    ]);
    expect(sections.flatMap((s) => s.events)).toEqual([]);
  });

  it('番組情報を記述子にする（mirakcが番組の項目に戻せる形）', () => {
    const [basic, extended] = build([
      program(5, midnight + 10 * MIN, {
        description: '説明',
        extended: { 番組内容: 'あらすじ', 出演者: '山田' },
        video: { type: 'mpeg2', resolution: '1080i', streamContent: 1, componentType: 0xb3 },
        audios: [
          {
            componentType: 3,
            componentTag: 16,
            isMain: true,
            samplingRate: 48000,
            langs: ['jpn', 'eng'],
          },
        ],
        genres: [{ lv1: 7, lv2: 0, un1: 15, un2: 15 }],
        series: {
          id: 77,
          repeat: 1,
          pattern: 2,
          expireAt: -1,
          episode: 3,
          lastEpisode: 12,
          name: '',
        },
        relatedItems: [
          { type: 'shared', serviceId: 101, eventId: 5 },
          { type: 'shared', serviceId: 102, eventId: 5 },
        ],
        isFree: false,
      }),
    ]);
    expect(basic?.events[0]).toMatchObject({
      eventId: 5,
      startTime: midnight + 10 * MIN,
      duration: 30 * MIN,
      scrambled: true,
    });
    expect(basic?.events[0]?.descriptors).toEqual([
      { $type: 'ShortEvent', eventName: '番組5', text: '説明' },
      {
        $type: 'Component',
        streamContent: 1,
        componentType: 0xb3,
        componentTag: 0,
        languageCode: languageCode('jpn'),
      },
      {
        $type: 'AudioComponent',
        streamContent: 2,
        componentType: 3,
        componentTag: 16,
        simulcastGroupTag: 0xff,
        esMultiLingualFlag: true,
        mainComponentFlag: true,
        qualityIndicator: 1,
        samplingRate: 7,
        languageCode: languageCode('jpn'),
        languageCode2: languageCode('eng'),
      },
      { $type: 'Content', nibbles: [[7, 0, 15, 15]] },
      {
        $type: 'Series',
        seriesId: 77,
        repeatLabel: 1,
        programPattern: 2,
        episodeNumber: 3,
        lastEpisodeNumber: 12,
      },
      {
        $type: 'EventGroup',
        groupType: 1,
        events: [
          { serviceId: 101, eventId: 5 },
          { serviceId: 102, eventId: 5 },
        ],
      },
    ]);
    expect(extended?.tableId).toBe(0x58);
    expect(extended?.events[0]?.descriptors).toEqual([
      {
        $type: 'ExtendedEvent',
        items: [
          ['番組内容', 'あらすじ'],
          ['出演者', '山田'],
        ],
      },
    ]);
  });

  it('映像の種類などがnullの番組は、映像の記述子を出さない', () => {
    const [basic] = build([
      program(6, midnight, {
        video: { type: null, resolution: '1080i', streamContent: null, componentType: null },
      }),
    ]);
    expect(basic?.events[0]?.descriptors.map((d) => d.$type)).toEqual(['ShortEvent']);
  });

  it('日本時間の日付と0時', () => {
    expect(jstDate(new Date('2026-11-11T15:00:00Z'))).toBe('2026-11-12');
    expect(jstDate(new Date('2026-11-11T14:59:59Z'))).toBe('2026-11-11');
    expect(new Date(midnight).toISOString()).toBe('2026-11-11T15:00:00.000Z');
    expect(languageCode('jpn')).toBe(0x6a706e);
  });
});
