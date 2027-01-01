import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  backfillSeries,
  channels,
  jobs,
  insertKeep,
  keepOwners,
  keeps,
  programMedia,
  programs,
  series,
  seriesRules,
  users,
  writeSetting,
} from '@mirune/shared/db';
import type { MirakcProgram } from '@mirune/shared/mirakc';
import { weekdayBit } from '@mirune/shared/domain';
import { jobIds } from '@mirune/shared/queue';
import { type World, startWorld } from '../../testing/world';
import { importEpg, judgePendingSeries } from './epg-import';
import { syncKeepCopies } from './keep-copy';
import { registerConverted } from './registry';
import { applyAlwaysKeeps } from './rules';
import { MockMirakc } from '../../testing/mock-mirakc';
import { createMirakcClient } from '@mirune/shared/mirakc';
import { withRecording } from '@mirune/shared/testing';

/*
 * シリーズの判定と「毎回残す」の結合テスト：
 *  - 番組情報の取り込みで、放送のシリーズがあればそれ、なければ番組名と局・曜日・時刻で同じシリーズにする
 *  - 「毎回残す」を付けたシリーズの新しい回は、登録（変換の完了）のときに残され、DR（放送画質）を残す流れに乗る
 */

let world: World;
const mock = new MockMirakc();
let url: string;

const MIN = 60_000;
const NETWORK = 32738;
const SERVICE_ID = 1040;
const MIRAKC_SERVICE_ID = NETWORK * 100000 + SERVICE_ID;
const RECORDER = 'ch_3273801040';

beforeAll(async () => {
  world = await startWorld();
  url = await mock.start();
}, 240_000);

afterAll(async () => {
  await mock.stop();
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  mock.reset();
  await writeSetting(world.db, 'keep_copy.start_delay_minutes', 5);
});

const jst = (text: string): number => Date.parse(`${text}:00+09:00`);

let eventSeq = 0;
const epgProgram = (
  name: string,
  start: string,
  over: Partial<MirakcProgram> = {},
): MirakcProgram => {
  eventSeq += 1;
  return {
    id: MIRAKC_SERVICE_ID * 100000 + eventSeq,
    eventId: eventSeq,
    serviceId: SERVICE_ID,
    networkId: NETWORK,
    startAt: jst(start),
    duration: 60 * MIN,
    name,
    ...over,
  };
};

const importPrograms = async (list: MirakcProgram[]) => {
  mock.addRecorder({
    name: RECORDER,
    serviceId: SERVICE_ID,
    networkId: NETWORK,
    mirakcServiceId: MIRAKC_SERVICE_ID,
    records: [],
  });
  mock.programs.set(MIRAKC_SERVICE_ID, list);
  const client = createMirakcClient({ baseUrl: url });
  await importEpg(world.deps({ client, mirakcABaseUrl: url }), null);
};

const seriesOf = async (name: string) => {
  const [row] = await world.db.select().from(programs).where(eq(programs.name, name));
  return row;
};

describe('取り込みでのシリーズの判定', () => {
  it('放送のシリーズがあればそれを使う（根拠はeit_series）。IDが同じでも局が違えば別', async () => {
    await importPrograms([
      epgProgram('連続ドラマ 第1話', '2026-11-05 21:00', {
        series: { id: 77, name: '連続ドラマ' },
      }),
      epgProgram('連続ドラマ 第2話', '2026-11-12 21:00', {
        series: { id: 77, name: '連続ドラマ' },
      }),
    ]);
    const first = await seriesOf('連続ドラマ 第1話');
    const second = await seriesOf('連続ドラマ 第2話');
    expect(first?.seriesBasis).toBe('eit_series');
    expect(first?.seriesId).toBe(second?.seriesId);
    const [row] = await world.db
      .select()
      .from(series)
      .where(eq(series.id, first?.seriesId ?? 0));
    expect(row).toMatchObject({ basis: 'eit_series', name: '連続ドラマ' });
    expect(row?.key).toBe(`eit:${world.channelId}:77`);
  });

  it('放送のシリーズがなければ、番組名と曜日・時刻で同じシリーズにする（根拠はtitle_slot）', async () => {
    await importPrograms([
      epgProgram('町中華めぐり[字]', '2026-11-05 21:00'),
      epgProgram('町中華めぐり #6', '2026-11-12 21:00'),
      epgProgram('町中華めぐり', '2026-11-19 21:10'),
      // 時刻が離れていれば別
      epgProgram('町中華めぐり', '2026-11-26 23:00'),
    ]);
    const rows = await world.db.select().from(programs).orderBy(programs.startAt);
    expect(rows.every((r) => r.seriesBasis === 'title_slot')).toBe(true);
    const ids = rows.map((r) => r.seriesId);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[0]).toBe(ids[2]);
    expect(ids[3]).not.toBe(ids[0]);
    expect(new Set(ids).size).toBe(2);
    const [row] = await world.db
      .select()
      .from(series)
      .where(eq(series.id, ids[0] ?? 0));
    expect(row).toMatchObject({
      basis: 'title_slot',
      name: '町中華めぐり',
      normName: '町中華めぐり',
      weekday: 4,
      weekdays: weekdayBit(4),
      slotMinute: 16 * 60,
    });
  });

  it('毎日同じ時刻の帯番組は、曜日が違っても1つのシリーズ。見た曜日が増えていく', async () => {
    // 11/2（月）から11/8（日）まで毎日18:00
    const list = [2, 3, 4, 5, 6, 7, 8].map((day) =>
      epgProgram('夕方ニュース', `2026-11-0${day} 18:00`),
    );
    await importPrograms(list);
    const rows = await world.db.select().from(programs);
    expect(new Set(rows.map((r) => r.seriesId)).size).toBe(1);
    const [row] = await world.db
      .select()
      .from(series)
      .where(eq(series.id, rows[0]?.seriesId ?? 0));
    // 最初の番組（月曜）が判定キーの曜日。そのあと見た曜日がすべて入る
    expect(row?.weekday).toBe(1);
    expect(row?.weekdays).toBe(0b1111111);

    // 平日だけの帯は、月〜金
    await world.reset();
    await importPrograms(
      [2, 3, 4, 5, 6].map((day) => epgProgram('朝のニュース', `2026-11-0${day} 07:00`)),
    );
    const [weekdayShow] = await world.db.select().from(series);
    expect(weekdayShow?.weekdays).toBe(0b0111110);
  });

  it('取り込みをやり直しても、同じシリーズに結びつき、シリーズの行は増えない', async () => {
    const list = [
      epgProgram('町中華めぐり', '2026-11-05 21:00'),
      epgProgram('町中華めぐり', '2026-11-12 21:00'),
    ];
    await importPrograms(list);
    const before = await world.db.select().from(series);
    await importPrograms(list);
    expect(await world.db.select().from(series)).toHaveLength(before.length);
    const rows = await world.db.select().from(programs);
    expect(new Set(rows.map((r) => r.seriesId)).size).toBe(1);
  });

  it('番組名がない番組は、シリーズを持たない（none）', async () => {
    await importPrograms([epgProgram('', '2026-11-05 21:00')]);
    const [row] = await world.db.select().from(programs);
    expect(row).toMatchObject({ seriesId: null, seriesBasis: 'none' });
  });

  it('録画の突き合わせが先に作った番組など、判定していない番組を拾う', async () => {
    const baseTime = new Date(jst('2026-11-05 21:00'));
    for (const [i, offset] of [0, 7].entries()) {
      await world.db
        .insert(programs)
        .overridingSystemValue()
        .values({
          id: 9_000_000_000_000 + i,
          mirakcProgramId: 9_000_000_000_000 + i,
          channelId: world.channelId,
          eventId: 900 + i,
          startAt: new Date(baseTime.getTime() + offset * 86_400_000),
          endAt: new Date(baseTime.getTime() + offset * 86_400_000 + 60 * MIN),
          durationMs: 60 * MIN,
          name: `夕方ニュース #${i}`,
        });
    }
    expect(await judgePendingSeries(world.deps())).toBe(2);
    const rows = await world.db.select().from(programs);
    expect(rows.every((r) => r.seriesBasis === 'title_slot')).toBe(true);
    expect(new Set(rows.map((r) => r.seriesId)).size).toBe(1);
    expect(await backfillSeries(world.db)).toBe(0);
  });
});

describe('毎回残す', () => {
  let alice = 0;
  let bob = 0;

  beforeEach(async () => {
    const [a, b] = await world.db
      .insert(users)
      .values([
        { login: 'alice@example.com', displayName: 'Alice' },
        { login: 'bob@example.com', displayName: 'Bob' },
      ])
      .returning({ id: users.id });
    alice = a?.id ?? 0;
    bob = b?.id ?? 0;
  });

  /** 取り込んだ番組2回分のうち、n回目に変換済みの行（queued）とDR（available）を付ける */
  async function setUpEpisodes() {
    await importPrograms([
      epgProgram('町中華めぐり #5', '2026-11-05 21:00'),
      epgProgram('町中華めぐり #6', '2026-11-12 21:00'),
    ]);
    const rows = await world.db.select().from(programs).orderBy(programs.startAt);
    const medias: number[] = [];
    for (const [i, program] of rows.entries()) {
      const recordId = 1_790_000_000 + i;
      await world.db.insert(programMedia).values(
        await withRecording(world.db, {
          programId: program.id,
          kind: 'broadcast',
          status: 'available',
          mirakcRecorder: RECORDER,
          mirakcRecordId: recordId,
          recordedFrom: program.startAt,
          recordedTo: program.endAt,
          durationMs: program.durationMs,
          sizeBytes: 1_000_000,
          estimatedOverwriteAt: new Date(Date.now() + 30 * 3_600_000),
        }),
      );
      const [converted] = await world.db
        .insert(programMedia)
        .values(
          await withRecording(world.db, {
            programId: program.id,
            kind: 'converted',
            status: 'queued',
            mirakcRecorder: RECORDER,
            mirakcRecordId: recordId,
            recordedFrom: program.startAt,
            recordedTo: program.endAt,
          }),
        )
        .returning({ id: programMedia.id });
      medias.push(converted?.id ?? 0);
    }
    return { rows, medias };
  }

  /** 番組の持ち主（人の番号。共通はnull） */
  const ownersOf = async (programId: number): Promise<(number | null)[]> =>
    (await world.db.select().from(keepOwners).where(eq(keepOwners.programId, programId))).map(
      (row) => row.userId,
    );

  const register = (mediaId: number) =>
    registerConverted(world.deps(), {
      kind: 'register-converted',
      mediaId,
      result: {
        storageId: world.archiveId,
        path: `${world.storageDir}/x-${mediaId}.ts`,
        sizeBytes: 1_000_000,
        durationMs: 3_500_000,
        probe: null,
        sha256: null,
        thumbnailPath: null,
        sourceTei: 0,
        sourceCcErrors: 0,
        metrics: {},
      },
    });

  it('付けたシリーズの回が登録されると残され、DR（放送画質）を残す流れが始まる', async () => {
    const { rows, medias } = await setUpEpisodes();
    const seriesId = rows[0]?.seriesId ?? 0;
    expect(rows[1]?.seriesId).toBe(seriesId);
    await world.db.insert(seriesRules).values({ seriesId, userId: alice });

    expect(await register(medias[1] ?? 0)).toBe('registered');
    // 変換済みができたので、ストーリーボードを作るジョブが積まれる（docs/design/storyboard.md §3）
    const storyboard = await world.queues.storyboard.getJob(jobIds.storyboard(medias[1] ?? 0));
    expect(storyboard?.data).toEqual({
      mediaId: medias[1],
      kind: 'converted',
      path: `${world.storageDir}/x-${medias[1] ?? 0}.ts`,
    });

    const [keep] = await world.db
      .select()
      .from(keeps)
      .where(eq(keeps.programId, rows[1]?.id ?? 0));
    // 付けた人が残した人。DRはまだ上書きされていないので、残す準備中（待ち）
    expect(keep).toMatchObject({ keepBroadcast: true, broadcastCopy: 'pending' });
    expect(await ownersOf(rows[1]?.id ?? 0)).toEqual([alice]);
    // 付けていない回は残さない
    expect(
      await world.db
        .select()
        .from(keeps)
        .where(eq(keeps.programId, rows[0]?.id ?? 0)),
    ).toEqual([]);

    // 5分待つ：すぐは積まず、待ち時間のあとにkeep-copyに積む
    const early = await syncKeepCopies(world.deps());
    expect(early).toMatchObject({ enqueued: 0, waiting: 1 });
    const later = await syncKeepCopies(world.deps({ now: () => new Date(Date.now() + 6 * MIN) }));
    expect(later.enqueued).toBe(1);
  });

  it('変換し直した番組の登録は、前の変換の履歴の行を書き換えない', async () => {
    const { rows, medias } = await setUpEpisodes();
    const mediaId = medias[0] ?? 0;
    const programId = rows[0]?.id ?? 0;
    const oldFinished = new Date(Date.UTC(2026, 10, 14, 0, 0));
    await world.db.insert(jobs).values({
      kind: 'convert',
      programId,
      mediaId,
      queue: 'convert',
      bullmqJobId: 'convert-old',
      state: 'completed',
      finishedAt: oldFinished,
      metrics: { encoder: 'nvenc' },
      createdAt: new Date(Date.UTC(2026, 10, 14)),
    });
    // 変換し直しの行（QueueEventsのcompletedが先に完了にしている）
    await world.db.insert(jobs).values({
      kind: 'convert',
      programId,
      mediaId,
      queue: 'convert',
      bullmqJobId: 'convert-new',
      state: 'completed',
      finishedAt: new Date(),
    });

    expect(await register(mediaId)).toBe('registered');

    const [old] = await world.db.select().from(jobs).where(eq(jobs.bullmqJobId, 'convert-old'));
    expect(old).toMatchObject({ finishedAt: oldFinished, metrics: { encoder: 'nvenc' } });
    const [latest] = await world.db.select().from(jobs).where(eq(jobs.bullmqJobId, 'convert-new'));
    expect(latest?.metrics).toEqual({});
  });

  it('付けていないシリーズの回は残さない', async () => {
    const { rows, medias } = await setUpEpisodes();
    expect(rows).toHaveLength(2);
    await register(medias[0] ?? 0);
    expect(await world.db.select().from(keeps)).toEqual([]);
  });

  it('付けたのが複数人なら、付けた人ごとに持ち主の行が付く。keepsは1番組1行', async () => {
    const { rows, medias } = await setUpEpisodes();
    const seriesId = rows[0]?.seriesId ?? 0;
    await world.db.insert(seriesRules).values({ seriesId, userId: bob });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await world.db.insert(seriesRules).values({ seriesId, userId: alice });
    await register(medias[1] ?? 0);
    const kept = await world.db.select().from(keeps);
    expect(kept).toHaveLength(1);
    expect((await ownersOf(rows[1]?.id ?? 0)).sort()).toEqual([alice, bob].sort());
  });

  it('毎回残すを外したシリーズ（always_keepがfalse）は残さない', async () => {
    const { rows, medias } = await setUpEpisodes();
    await world.db
      .insert(seriesRules)
      .values({ seriesId: rows[0]?.seriesId ?? 0, userId: alice, alwaysKeep: false });
    await register(medias[1] ?? 0);
    expect(await world.db.select().from(keeps)).toEqual([]);
  });

  it('シリーズをまだ判定していない番組でも、登録のときに判定して残す', async () => {
    const { rows, medias } = await setUpEpisodes();
    const seriesId = rows[0]?.seriesId ?? 0;
    await world.db.insert(seriesRules).values({ seriesId, userId: alice });
    // 2回目の判定を外す（番組情報の取り込みより先に録画が終わった状態）
    await world.db
      .update(programs)
      .set({ seriesId: null, seriesBasis: null })
      .where(eq(programs.id, rows[1]?.id ?? 0));
    await register(medias[1] ?? 0);
    expect(await world.db.select().from(keeps)).toHaveLength(1);
    const [after] = await world.db
      .select()
      .from(programs)
      .where(eq(programs.id, rows[1]?.id ?? 0));
    expect(after).toMatchObject({ seriesId, seriesBasis: 'title_slot' });
  });

  it('取りこぼした新しい回を拾い直す。付けた時刻より前に終わった回は残さない', async () => {
    const { rows, medias } = await setUpEpisodes();
    const seriesId = rows[0]?.seriesId ?? 0;
    // どちらも変換済みにする（登録のときは付けていなかった）
    await register(medias[0] ?? 0);
    await register(medias[1] ?? 0);
    expect(await world.db.select().from(keeps)).toEqual([]);

    // 1回目と2回目の間に、毎回残すを付ける（2回目は付けたあとに終わった回）
    const betweenAt = new Date((rows[0]?.endAt.getTime() ?? 0) + 60_000);
    await world.db
      .insert(seriesRules)
      .values({ seriesId, userId: alice, createdAt: betweenAt, updatedAt: betweenAt });
    expect(await applyAlwaysKeeps(world.deps())).toBe(1);
    const kept = await world.db.select().from(keeps);
    expect(kept.map((k) => k.programId)).toEqual([rows[1]?.id]);
    expect(kept[0]).toMatchObject({ keepBroadcast: true });
    expect(await ownersOf(rows[1]?.id ?? 0)).toEqual([alice]);
    // 何度かけても同じ
    expect(await applyAlwaysKeeps(world.deps())).toBe(0);
  });

  it('取りこぼしの拾い直しは人ごと：すでにほかの人が残していても、付けた人の行を足す。付けた時刻は人ごと', async () => {
    const { rows, medias } = await setUpEpisodes();
    const seriesId = rows[0]?.seriesId ?? 0;
    await register(medias[0] ?? 0);
    await register(medias[1] ?? 0);
    // 1回目と2回目の間にaliceが、2回目のあとにbobが付ける。2回目はaliceだけが残す。1回目はどちらも残さない
    const between = new Date((rows[0]?.endAt.getTime() ?? 0) + 60_000);
    const after = new Date((rows[1]?.endAt.getTime() ?? 0) + 60_000);
    await world.db
      .insert(seriesRules)
      .values({ seriesId, userId: alice, createdAt: between, updatedAt: between });
    await world.db
      .insert(seriesRules)
      .values({ seriesId, userId: bob, createdAt: after, updatedAt: after });
    // 2回目は、共通（番組ごとのルール）がすでに残している
    await insertKeep(world.db, { programId: rows[1]?.id ?? 0, userId: null });
    expect(await applyAlwaysKeeps(world.deps())).toBe(1);
    expect((await ownersOf(rows[1]?.id ?? 0)).sort()).toEqual([alice, null].sort());
    expect(await ownersOf(rows[0]?.id ?? 0)).toEqual([]);
    expect(await world.db.select().from(keeps)).toHaveLength(1);
  });

  it('DRがすでに上書きされていれば、変換済みの番組のみを残す（missed）', async () => {
    const { rows, medias } = await setUpEpisodes();
    await world.db.insert(seriesRules).values({ seriesId: rows[0]?.seriesId ?? 0, userId: alice });
    await world.db
      .update(programMedia)
      .set({ status: 'overwritten' })
      .where(and(eq(programMedia.programId, rows[1]?.id ?? 0), eq(programMedia.kind, 'broadcast')));
    await register(medias[1] ?? 0);
    const [keep] = await world.db
      .select()
      .from(keeps)
      .where(eq(keeps.programId, rows[1]?.id ?? 0));
    expect(keep?.broadcastCopy).toBe('missed');
  });
});

describe('局のデータの整合', () => {
  it('局を使い回さず、チャンネルごとのシリーズの行を持つ', async () => {
    const [other] = await world.db
      .insert(channels)
      .values({
        networkId: NETWORK,
        serviceId: 1041,
        mirakcServiceId: NETWORK * 100000 + 1041,
        name: '別の局',
        type: 'GR',
        channel: '25',
        transportGroup: 'GR25',
        timeshiftEnabled: true,
      })
      .returning({ id: channels.id });
    // 同じ番組名・曜日・時刻でも、局が違えば別のシリーズ
    await world.db
      .insert(programs)
      .overridingSystemValue()
      .values([
        {
          id: 9_100_000_000_001,
          mirakcProgramId: 9_100_000_000_001,
          channelId: world.channelId,
          eventId: 1,
          startAt: new Date(jst('2026-11-05 21:00')),
          endAt: new Date(jst('2026-11-05 22:00')),
          durationMs: 60 * MIN,
          name: '同じ名前の番組',
        },
        {
          id: 9_100_000_000_002,
          mirakcProgramId: 9_100_000_000_002,
          channelId: other?.id ?? 0,
          eventId: 2,
          startAt: new Date(jst('2026-11-05 21:00')),
          endAt: new Date(jst('2026-11-05 22:00')),
          durationMs: 60 * MIN,
          name: '同じ名前の番組',
        },
      ]);
    await backfillSeries(world.db);
    const rows = await world.db.select().from(programs);
    expect(new Set(rows.map((r) => r.seriesId)).size).toBe(2);
  });
});
