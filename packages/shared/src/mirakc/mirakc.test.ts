import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  MirakcApiError,
  MirakcConfigError,
  buildMirakcConfig,
  buildRingPlan,
  guideNeedsReserveTuner,
  previousRingsOf,
  createMirakcClient,
  fromMirakcChannelType,
  managedTargets,
  parseMirakcEvent,
  parseServerSentEvents,
  remoteTunerPriorityOf,
  ringPlanToTsv,
  subscribeMirakcEvents,
} from './index';
import {
  pattern1,
  pattern2,
  pattern3,
  pattern6,
  patternRemoteDecoded,
  patternSplitTuners,
} from './fixtures';
import type { MirakcSnapshot } from './snapshot';
import { ringChunks } from '../domain';

describe('buildMirakcConfig（スナップショット）', () => {
  it('パターン 1：全録', () => {
    expect(buildMirakcConfig('mirakc_a', pattern1())).toMatchSnapshot();
  });
  it('パターン 1：予約・視聴', () => {
    expect(buildMirakcConfig('mirakc_b', pattern1())).toMatchSnapshot();
  });
  it('パターン 2：全録', () => {
    expect(buildMirakcConfig('mirakc_a', pattern2())).toMatchSnapshot();
  });
  it('パターン 2：予約・視聴', () => {
    expect(buildMirakcConfig('mirakc_b', pattern2())).toMatchSnapshot();
  });
  it('パターン 3：全録（予約・視聴は生成しない）', () => {
    expect(buildMirakcConfig('mirakc_a', pattern3())).toMatchSnapshot();
  });
  it('パターン 6：全録', () => {
    expect(buildMirakcConfig('mirakc_a', pattern6())).toMatchSnapshot();
  });
  it('パターン 6：予約・視聴', () => {
    expect(buildMirakcConfig('mirakc_b', pattern6())).toMatchSnapshot();
  });
  it('パターン 4（上流が復号）：復号フィルターを空にして decode=1 で取る', () => {
    const snapshot = pattern2();
    snapshot.options.upstreamDecoded = true;
    expect(buildMirakcConfig('mirakc_a', snapshot)).toMatchSnapshot();
  });
  it('上流が復号する構成でも、録画サーバー自身のチューナーが混ざれば復号フィルターを残す', () => {
    const snapshot = pattern6();
    snapshot.options.upstreamDecoded = true;
    const config = parse(buildMirakcConfig('mirakc_a', snapshot)) as {
      tuners: { name: string; decoded?: boolean; command: string }[];
      filters?: { 'decode-filter': { command: string } };
    };
    expect(config.filters?.['decode-filter'].command).toBe('arib-b25-stream-test -v 0');
    const local = config.tuners.find((t) => t.name === 'local-pt3-t1');
    const remote = config.tuners.find((t) => t.name === 'tuner-pc-px-gr');
    expect(local).toMatchObject({ command: expect.stringContaining('recdvb') as string });
    expect(local?.decoded).toBeUndefined();
    expect(remote).toMatchObject({ decoded: true });
    expect(remote?.command).toContain('decode=1');
  });
  it('チューナー2本を分ける：全録は日テレだけ（A）、もう 1 本は予約・視聴（B）', () => {
    expect(buildMirakcConfig('mirakc_a', patternSplitTuners())).toMatchSnapshot();
  });
  it('チューナー2本を分ける：B は全部の地デジの局を持ち、復号と予約録画の置き場、番組情報を集めるジョブを持つ', () => {
    expect(buildMirakcConfig('mirakc_b', patternSplitTuners())).toMatchSnapshot();
  });
  it('同じ入力なら同じ文字列になる', () => {
    expect(buildMirakcConfig('mirakc_a', pattern6())).toBe(
      buildMirakcConfig('mirakc_a', pattern6()),
    );
  });
});

describe('mirakc B の設定の中身', () => {
  const parsed = (target: 'mirakc_a' | 'mirakc_b') =>
    parse(buildMirakcConfig(target, patternSplitTuners())) as {
      server: { addrs: { http: string }[] };
      channels: { type: string; channel: string; services: number[] }[];
      tuners: { name: string; types: string[] }[];
      filters?: unknown;
      timeshift?: { recorders: Record<string, unknown> };
      recording?: { basedir: string };
      jobs?: Record<string, { schedule?: string; command?: string }>;
    };

  it('A と B は別の口で待ち受ける', () => {
    expect(parsed('mirakc_a').server.addrs[0]?.http).toBe('0.0.0.0:40772');
    expect(parsed('mirakc_b').server.addrs[0]?.http).toBe('0.0.0.0:40773');
  });

  it('A のチューナーは全録用、B のチューナーは予約・視聴用だけ（同じチューナーを両方に入れない）', () => {
    expect(parsed('mirakc_a').tuners.map((t) => t.name)).toEqual(['local-pt3-t1']);
    expect(parsed('mirakc_b').tuners.map((t) => t.name)).toEqual(['local-pt3-t3']);
  });

  it('B は全録（timeshift）を持たず、予約録画の置き場（recording.basedir）と復号を持つ。A は全録の局だけで復号を付ける', () => {
    const b = parsed('mirakc_b');
    expect(b.timeshift).toBeUndefined();
    expect(b.recording).toEqual({ basedir: '/srv/mirune/archive' });
    expect(b.filters).toBeDefined();
    const a = parsed('mirakc_a');
    expect(a.recording).toBeUndefined();
    expect(Object.keys(a.timeshift?.recorders ?? {})).toEqual(['ch_3273801040']);
    expect(a.filters).toBeDefined();
    expect(a.channels.flatMap((c) => c.services)).toEqual([1040]);
  });

  it('B は受けられる種類（地デジ）の局を、全録の局も含めて全部持つ。BS は持たない', () => {
    const b = parsed('mirakc_b');
    expect(b.channels.map((c) => `${c.type}${c.channel}`)).toEqual(['GR27', 'GR25', 'GR24']);
    expect(b.channels.find((c) => c.channel === '27')?.services).toEqual([1024, 1025]);
  });

  it('B は番組情報を集めるジョブを毎時 41 分に動かす。command は Mirune のスクリプト（epg-sources.md §2.2）', () => {
    expect(parsed('mirakc_b').jobs?.['update-schedules']?.schedule).toBe('0 41 * * * * *');
    expect(parsed('mirakc_b').jobs?.['update-schedules']?.command).toBe(
      'mirune-collect-eits{{#sids}} --sids={{{.}}}{{/sids}}{{#xsids}} --xsids={{{.}}}{{/xsids}}',
    );
    expect(parsed('mirakc_a').jobs?.['update-schedules']).toBeUndefined();
  });

  it('A・B とも、局の確かめのジョブは Mirune のスクリプトで、時刻は mirakc の既定のまま', () => {
    for (const target of ['mirakc_a', 'mirakc_b'] as const) {
      const job = parsed(target).jobs?.['scan-services'];
      expect(job?.command).toBe(
        'mirune-scan-services{{#sids}} --sids={{{.}}}{{/sids}}{{#xsids}} --xsids={{{.}}}{{/xsids}}',
      );
      expect(job?.schedule).toBeUndefined();
    }
  });

  it('B のチューナーが BS・CS も受けられるなら、BS の局も持つ', () => {
    const snapshot = patternSplitTuners();
    snapshot.tuners = snapshot.tuners.map((t) => (t.id === 2 ? { ...t, band: 'any' as const } : t));
    const config = parse(buildMirakcConfig('mirakc_b', snapshot)) as {
      channels: { type: string }[];
      tuners: { types: string[] }[];
    };
    expect(config.channels.map((c) => c.type)).toContain('BS');
    expect(config.tuners[0]?.types).toEqual(['GR', 'BS', 'CS']);
  });
});

describe('マシン側で復号するマシン', () => {
  interface Config {
    channels: { name: string; type: string; channel: string; services: number[] }[];
    tuners: { name: string; types: string[]; command: string; decoded?: boolean }[];
    filters?: { 'decode-filter': { command: string } };
  }

  it('B：受信はmirune-remote-streamで、復号のフィルターを通さない', () => {
    const config = parse(buildMirakcConfig('mirakc_b', patternRemoteDecoded())) as Config;
    expect(config.tuners).toEqual([
      {
        name: 'remote-T1',
        types: ['GR', 'BS', 'CS'],
        command:
          "mirune-remote-stream --url 'http://192.0.2.30:40772' --priority 0 --decode 1 " +
          "--type {{{channel_type}}} --channel {{{channel}}} --mirakc 'http://127.0.0.1:40773'",
        decoded: true,
      },
    ]);
    expect(config.filters).toBeUndefined();
    expect(
      (parse(buildMirakcConfig('mirakc_b', pattern6())) as { server: object }).server,
    ).not.toHaveProperty('stream-time-limit');
  });

  it('このマシンのチューナーを全録に使うときは、curlで受ける', () => {
    const snapshot = patternRemoteDecoded();
    snapshot.tuners = snapshot.tuners.map((t) =>
      t.id === 3 ? { ...t, role: 'timeshift' as const } : { ...t, role: 'reserve' as const },
    );
    snapshot.channels = snapshot.channels.map((c) => ({
      ...c,
      timeshiftEnabled: c.type === 'BS' && c.serviceId === 101,
    }));
    const config = parse(buildMirakcConfig('mirakc_a', snapshot)) as Config;
    const remote = config.tuners.find((t) => t.name === 'remote-T1');
    expect(remote?.types).toEqual(['GR', 'BS', 'CS']);
    expect(remote?.command).toMatch(/^curl .*decode=1'$/);
    expect(remote?.decoded).toBe(true);
  });

  it('マシンごとの復号：マシン側で復号しないマシンは録画サーバーで復号する（decode=0、復号のフィルター）', () => {
    const snapshot = patternRemoteDecoded();
    snapshot.hosts = snapshot.hosts.map((h) => ({ ...h, upstreamDecoded: false }));
    const config = parse(buildMirakcConfig('mirakc_b', snapshot)) as Config;
    expect(config.tuners[0]?.command).toContain('--decode 0');
    expect(config.tuners[0]?.decoded).toBeUndefined();
    expect(config.filters?.['decode-filter'].command).toBe('arib-b25-stream-test -v 0');
  });

  it('録画サーバーのカードを通す指定（--card）は、もう付けない（docs/design/tuner-pc-decode.md §5.1）', () => {
    const snapshot = patternRemoteDecoded();
    const b = parse(buildMirakcConfig('mirakc_b', snapshot)) as Config;
    expect(b.tuners[0]?.command).toBe(
      "mirune-remote-stream --url 'http://192.0.2.30:40772' --priority 0 --decode 1 " +
        "--type {{{channel_type}}} --channel {{{channel}}} --mirakc 'http://127.0.0.1:40773'",
    );
    expect(b.tuners[0]?.decoded).toBe(true);
    const a = parse(buildMirakcConfig('mirakc_a', snapshot)) as Config;
    expect(a.tuners.every((t) => !t.command.includes('--card'))).toBe(true);
  });

  it('受信コマンドに入るマシンのURLは、引用符を含んでもシェルの1つの語のまま', () => {
    const snapshot = patternRemoteDecoded();
    snapshot.hosts = snapshot.hosts.map((h) =>
      h.kind === 'local' ? h : { ...h, baseUrl: "http://192.0.2.30:40772/'$(id)'" },
    );
    const b = parse(buildMirakcConfig('mirakc_b', snapshot)) as Config;
    expect(b.tuners[0]?.command).toContain(
      "--url 'http://192.0.2.30:40772/'\\''$(id)'\\''' --priority",
    );
    snapshot.tuners = snapshot.tuners.map((t) =>
      t.id === 3 ? { ...t, role: 'timeshift' as const } : { ...t, role: 'reserve' as const },
    );
    snapshot.channels = snapshot.channels.map((c) => ({
      ...c,
      timeshiftEnabled: c.type === 'BS' && c.serviceId === 101,
    }));
    const a = parse(buildMirakcConfig('mirakc_a', snapshot)) as Config;
    expect(a.tuners.find((t) => t.name === 'remote-T1')?.command).toMatch(
      /'http:\/\/192\.0\.2\.30:40772\/'\\''\$\(id\)'\\''\/api\/channels\/\{\{\{channel_type\}\}\}\/\{\{\{channel\}\}\}\/stream\?decode=1'$/,
    );
  });

  it('物理チャンネルの形が正しくない局があれば、設定を作らない', () => {
    const snapshot = patternRemoteDecoded();
    snapshot.channels = snapshot.channels.map((c, i) =>
      i === 0 ? { ...c, channel: '27;id', transportGroup: 'GR27;id' } : c,
    );
    expect(() => buildMirakcConfig('mirakc_b', snapshot)).toThrow(/物理チャンネルの形/);
  });

  it('mirakcのAPIの型をMiruneの型に戻す', () => {
    expect(fromMirakcChannelType('SKY')).toBeNull();
    expect(fromMirakcChannelType('GR')).toBe('GR');
    expect(fromMirakcChannelType('NW1')).toBeNull();
  });
});

describe('buildMirakcConfig（エラー）', () => {
  it('全録用のチューナーが足りなければ作らない', () => {
    const snapshot = pattern1();
    snapshot.tuners = snapshot.tuners.filter((t) => t.id !== 2);
    expect(() => buildMirakcConfig('mirakc_a', snapshot)).toThrow(/足りない/);
  });
  it('受信できる放送が合わないチューナーでは足りない', () => {
    const snapshot = pattern6();
    snapshot.tuners = snapshot.tuners.filter((t) => t.id !== 2);
    expect(() => buildMirakcConfig('mirakc_a', snapshot)).toThrow(MirakcConfigError);
  });
  it('ローカルのチューナーに受信コマンドがなければ作らない', () => {
    const snapshot = pattern1();
    snapshot.tuners[0] = { ...snapshot.tuners[0]!, command: null };
    expect(() => buildMirakcConfig('mirakc_a', snapshot)).toThrow(/受信コマンド/);
  });
  it('全録用のチューナーが 1 台もなければAは作らない', () => {
    const snapshot = pattern1();
    snapshot.tuners = [];
    expect(() => buildMirakcConfig('mirakc_a', snapshot)).toThrow(MirakcConfigError);
  });
  it('予約・視聴用のチューナーが 0 台でも、Bはチューナーなし・局なしの設定で作る', () => {
    const snapshot = pattern1();
    snapshot.tuners = snapshot.tuners.map((t) => ({ ...t, role: 'timeshift' as const }));
    const config = parse(buildMirakcConfig('mirakc_b', snapshot)) as Record<string, unknown>;
    expect(config.tuners).toEqual([]);
    expect(config.channels).toEqual([]);
    expect(config.filters).toBeUndefined();
    expect(config.recording).toBeDefined();
    expect(buildMirakcConfig('mirakc_b', snapshot)).toBe(buildMirakcConfig('mirakc_b', snapshot));
  });
  it('番組表への影響は、録画サーバー自身のチューナーで全録していない局があるときのみ', () => {
    const allOn = (s: MirakcSnapshot) => ({
      ...s,
      channels: s.channels.map((c) => ({ ...c, timeshiftEnabled: true })),
    });
    const oneOff = (s: MirakcSnapshot) => ({
      ...s,
      channels: s.channels.map((c, i) => ({ ...c, timeshiftEnabled: i !== 0 })),
    });
    expect(guideNeedsReserveTuner(oneOff(pattern1()))).toBe(true);
    expect(guideNeedsReserveTuner(allOn(pattern1()))).toBe(false);
    // ネットワーク越しのマシンだけなら、全録していない局があっても番組表はそのマシンから写す
    const remote = oneOff(pattern1());
    remote.hosts = remote.hosts.map((h) => ({ ...h, kind: 'mirakurun' as const }));
    expect(guideNeedsReserveTuner(remote)).toBe(false);
  });
});

describe('managedTargets', () => {
  it('パターン 3・4 と、管理しない設定では B を外す', () => {
    expect(managedTargets({ pattern: 1, manageMirakcB: true })).toEqual(['mirakc_a', 'mirakc_b']);
    expect(managedTargets({ pattern: null, manageMirakcB: true })).toEqual([
      'mirakc_a',
      'mirakc_b',
    ]);
    expect(managedTargets({ pattern: 3, manageMirakcB: true })).toEqual(['mirakc_a']);
    expect(managedTargets({ pattern: 4, manageMirakcB: true })).toEqual(['mirakc_a']);
    expect(managedTargets({ pattern: 2, manageMirakcB: false })).toEqual(['mirakc_a']);
  });
});

describe('ringPlanToTsv', () => {
  it('entrypoint が読む、1 行 1 局のタブ区切りにする', () => {
    const plan = buildRingPlan(pattern1());
    const lines = ringPlanToTsv(plan).trimEnd().split('\n');
    expect(lines).toHaveLength(plan.entries.length);
    const [tsFile, dataFile, size, chunkSize, maxChunks] = lines[0]!.split('\t');
    const entry = plan.entries[0]!;
    expect(tsFile).toBe(entry.tsFile);
    expect(dataFile).toBe(entry.dataFile);
    expect(Number(size)).toBe(entry.sizeBytes);
    // mirakcがdata-fileと突き合わせる値（max_chunksはnum-chunks − num-reserves）
    expect(Number(chunkSize)).toBe(entry.chunkSize);
    expect(Number(maxChunks)).toBe(entry.numChunks - entry.numReserves);
    expect(Number(size)).toBe(Number(chunkSize) * (Number(maxChunks) + entry.numReserves));
  });
});

describe('buildRingPlan', () => {
  it('全録の局だけを、大きさが chunk-size の倍数ぴったりで並べる', () => {
    const plan = buildRingPlan(pattern1());
    expect(plan).toMatchSnapshot();
    for (const entry of plan.entries) {
      expect(entry.sizeBytes).toBe(entry.chunkSize * entry.numChunks);
      expect(entry.dataFile.endsWith('.json')).toBe(true);
    }
  });
  it('すでにあるリング（前の版の計画にある同じts-file）は、作ったときのチャンクの大きさと間の数を引き継ぐ', () => {
    const fresh = buildRingPlan(pattern1());
    const [first, second] = fresh.entries;
    if (first === undefined || second === undefined) throw new Error('fixture');
    // 引き継ぐリング：1局目は154,009,600バイト、間1つ（新しく作る場合と違う大きさ）
    const previous = previousRingsOf({
      version: 1,
      entries: [{ ...first, chunkSize: 154_009_600, numReserves: 1 }],
    });
    const plan = buildRingPlan({ ...pattern1(), previousRings: previous });
    const [kept, created] = plan.entries;
    expect(kept?.chunkSize).toBe(154_009_600);
    expect(kept?.numReserves).toBe(1);
    expect(kept?.sizeBytes).toBe(154_009_600 * (kept?.numChunks ?? 0));
    // 前の版にないリングは、新しい大きさ（38,502,400バイト、間4つ）
    expect(created?.chunkSize).toBe(38_502_400);
    expect(created?.numReserves).toBe(4);
    expect(created).toEqual(second);
    // 形の合わない計画は読まない
    expect(previousRingsOf(null)).toEqual([]);
    expect(
      previousRingsOf({ entries: [{ tsFile: '/x.ts', chunkSize: 0, numReserves: 1 }] }),
    ).toEqual([]);
  });
  it('残す日数が同じなら、局の実測が変わってもチャンクの数を引き継ぐ（大きさを変えるとDRの過去分が消える）', () => {
    const before = buildRingPlan(pattern1());
    const previousRings = previousRingsOf(before);
    const measured = pattern1();
    measured.channels = measured.channels.map((c) => ({ ...c, measuredGbPerHour: 10 }));
    expect(buildRingPlan({ ...measured, previousRings }).entries).toEqual(before.entries);
    // 残す日数を変えたら、実測で作り直す
    const changed = { ...measured, previousRings };
    changed.channels = changed.channels.map((c) => ({ ...c, ringDays: 1 }));
    const [first] = buildRingPlan(changed).entries;
    expect(first?.numChunks).toBe(ringChunks({ ringDays: 1, gbPerHour: 10 }));
    // 日数のない古い版の計画も、換算値で数が合えば日数は変わっていないとみなす
    const legacy = previousRingsOf({
      entries: before.entries.map((entry) => ({ ...entry, ringDays: undefined })),
    });
    expect(buildRingPlan({ ...measured, previousRings: legacy }).entries).toEqual(before.entries);
  });
  it('録画先がない局があればエラーにする', () => {
    const snapshot = pattern1();
    snapshot.channels[0] = { ...snapshot.channels[0]!, ringStorageId: null };
    expect(() => buildRingPlan(snapshot)).toThrow(/録画先/);
  });
  it('使えない録画先もエラーにする', () => {
    const snapshot = pattern1();
    snapshot.storages = snapshot.storages.map((s) => ({ ...s, enabled: false }));
    expect(() => buildRingPlan(snapshot)).toThrow(MirakcConfigError);
  });
  it('実測のビットレートを使う', () => {
    const snapshot = pattern1();
    const base = buildRingPlan(snapshot).entries[0]!.numChunks;
    snapshot.channels[0] = { ...snapshot.channels[0]!, measuredGbPerHour: 3.75 };
    expect(buildRingPlan(snapshot).entries[0]!.numChunks).toBeLessThan(base);
  });
});

function* chunked(...parts: string[]) {
  for (const part of parts) yield part;
}

describe('SSE と events', () => {
  it('実機で受けたイベントを読む（途中で切れた塊も）', async () => {
    const events = [];
    for await (const e of parseServerSentEvents(
      chunked(
        ': keep-alive\n\nevent: timeshift.record-started\nda',
        'ta: {"recorder":"verify","recordId":1793986140}\n\n',
        'event: tuner.status-changed\r\ndata: {"tunerIndex":0}\r\n\r\n',
      ),
    )) {
      events.push(e);
    }
    expect(events).toEqual([
      { event: 'timeshift.record-started', data: '{"recorder":"verify","recordId":1793986140}' },
      { event: 'tuner.status-changed', data: '{"tunerIndex":0}' },
    ]);
  });

  it('知っているイベントだけを型付きで返し、壊れたものは捨てる', () => {
    expect(
      parseMirakcEvent({
        event: 'timeshift.record-started',
        data: '{"recorder":"verify","recordId":1793986140}',
      }),
    ).toEqual({
      name: 'timeshift.record-started',
      data: { recorder: 'verify', recordId: 1793986140 },
    });
    // 予約録画のイベント（予約・視聴用のB）も読む。failedは理由を持つ
    expect(parseMirakcEvent({ event: 'recording.started', data: '{"programId":1}' })).toEqual({
      name: 'recording.started',
      data: { programId: 1 },
    });
    expect(
      parseMirakcEvent({
        event: 'recording.failed',
        data: '{"programId":1,"reason":{"type":"start-recording-failed","message":"Tuner unavailable"}}',
      }),
    ).toEqual({
      name: 'recording.failed',
      data: {
        programId: 1,
        reason: { type: 'start-recording-failed', message: 'Tuner unavailable' },
      },
    });
    expect(parseMirakcEvent({ event: 'recording.unknown', data: '{"programId":1}' })).toBeNull();
    expect(parseMirakcEvent({ event: 'timeshift.started', data: '{' })).toBeNull();
    expect(parseMirakcEvent({ event: 'timeshift.started', data: '{}' })).toBeNull();
    expect(parseMirakcEvent({ event: 'toString', data: '{}' })).toBeNull();
  });

  it('subscribeMirakcEvents は /events を購読する', async () => {
    const body = new Response(
      'event: epg.programs-updated\ndata: {"serviceId":3273801040}\n\nevent: unknown.thing\ndata: {}\n\n',
    );
    let requested = '';
    const fakeFetch = ((input: URL | string) => {
      requested = String(input);
      return Promise.resolve(body);
    }) as typeof fetch;
    const got = [];
    for await (const e of subscribeMirakcEvents('http://127.0.0.1:40772', { fetch: fakeFetch })) {
      got.push(e);
    }
    expect(requested).toBe('http://127.0.0.1:40772/events');
    expect(got).toEqual([{ name: 'epg.programs-updated', data: { serviceId: 3273801040 } }]);
  });
});

describe('createMirakcClient', () => {
  const record = {
    id: 1793983367,
    program: {
      id: 327380104010752,
      eventId: 10752,
      serviceId: 1040,
      networkId: 32738,
      startAt: 1793982540000,
      duration: 3600000,
    },
    startTime: 1793983367000,
    duration: 152313,
    size: 308019200,
    recording: false,
  };
  const client = (respond: (url: string) => Response) =>
    createMirakcClient({
      baseUrl: 'http://127.0.0.1:40772',
      fetch: ((input: Request) => Promise.resolve(respond(input.url))) as typeof fetch,
    });

  it('records を zod で検証して返す', async () => {
    const urls: string[] = [];
    const c = client((url) => {
      urls.push(url);
      return Response.json([record]);
    });
    const records = await c.getRecords('ch_3273801040');
    expect(records[0]?.recording).toBe(false);
    expect(urls).toEqual(['http://127.0.0.1:40772/api/timeshift/ch_3273801040/records']);
  });

  it('形が違う応答は例外にする', async () => {
    const c = client(() => Response.json([{ ...record, size: 'x' }]));
    await expect(c.getRecords('ch_1')).rejects.toThrow();
  });

  it('パスの値は符号化し、予約の入力はJSONの本文で送る', async () => {
    const sent: { url: string; method: string; body: string }[] = [];
    const c = createMirakcClient({
      baseUrl: 'http://127.0.0.1:40772',
      fetch: (async (input: Request) => {
        sent.push({ url: input.url, method: input.method, body: await input.text() });
        return Response.json({}, { status: 201 });
      }) as typeof fetch,
    });
    await c.startRecording({ programId: 7, options: { contentPath: 'a/b.ts' } });
    await c.deleteRecordingRecorder(7);
    await c.getTimeshiftRecorder('a/b').catch(() => undefined);
    expect(sent).toEqual([
      {
        url: 'http://127.0.0.1:40772/api/recording/recorders',
        method: 'POST',
        body: '{"programId":7,"options":{"contentPath":"a/b.ts"}}',
      },
      { url: 'http://127.0.0.1:40772/api/recording/recorders/7', method: 'DELETE', body: '' },
      { url: 'http://127.0.0.1:40772/api/timeshift/a%2Fb', method: 'GET', body: '' },
    ]);
  });

  it('HTTP エラーは MirakcApiError', async () => {
    const c = client(() => new Response('', { status: 404 }));
    await expect(c.getRecord('ch_1', 1)).rejects.toBeInstanceOf(MirakcApiError);
  });

  it('開始・長さが未定（null）の番組も読める（mirakc は Option を null で返す）', async () => {
    const c = client(() =>
      Response.json([
        {
          id: 1,
          eventId: 1,
          serviceId: 1,
          networkId: 1,
          startAt: null,
          duration: null,
          isFree: true,
        },
      ]),
    );
    const [program] = await c.getServicePrograms(1);
    expect(program?.startAt).toBeNull();
  });

  it('mirakc 3.4 の番組の形（映像・音声・ジャンル・拡張・シリーズ。種類が null のものも）を読む', async () => {
    const c = client(() =>
      Response.json([
        {
          id: 3273801040 * 100000 + 1,
          eventId: 1,
          serviceId: 1040,
          networkId: 32738,
          startAt: 1793983367000,
          duration: 1_800_000,
          isFree: true,
          name: '番組',
          description: '説明',
          extended: { 番組内容: '本文', 出演者: '山田' },
          video: { type: 'mpeg2', resolution: '1080i', streamContent: 1, componentType: 179 },
          audio: { componentType: 3, isMain: true, samplingRate: 48000, langs: ['jpn'] },
          audios: [
            { componentType: 3, isMain: true, samplingRate: 48000, langs: ['jpn'] },
            { componentType: 2, isMain: false, samplingRate: -1, langs: ['jpn', 'eng'] },
          ],
          genres: [{ lv1: 7, lv2: 0, un1: 15, un2: 15 }],
          series: {
            id: 5,
            repeat: 1,
            pattern: 2,
            expireAt: -1,
            episode: 3,
            lastEpisode: 12,
            name: '',
          },
          relatedItems: [],
        },
        {
          id: 3273801040 * 100000 + 2,
          eventId: 2,
          serviceId: 1040,
          networkId: 32738,
          startAt: 1793983367000,
          duration: 1_800_000,
          isFree: true,
          video: { type: null, resolution: null, streamContent: 3, componentType: 1 },
        },
      ]),
    );
    const [first, second] = await c.getServicePrograms(1);
    expect(first?.video).toEqual({
      type: 'mpeg2',
      resolution: '1080i',
      streamContent: 1,
      componentType: 179,
    });
    expect(first?.audios).toHaveLength(2);
    expect(Object.keys(first?.extended ?? {})).toEqual(['番組内容', '出演者']);
    expect(first?.series?.episode).toBe(3);
    expect(second?.video?.resolution).toBeNull();
  });

  it('services を読む', async () => {
    const c = client(() =>
      Response.json([
        {
          id: 3273801040,
          serviceId: 1040,
          networkId: 32738,
          name: '日テレ１',
          type: 1,
          channel: { type: 'GR', channel: '25' },
        },
      ]),
    );
    expect((await c.getServices())[0]?.channel?.channel).toBe('25');
  });

  it('切り出し元の URL を返す', () => {
    const c = client(() => new Response(''));
    expect(c.recordStreamUrl('ch_1', 1793983367).pathname).toBe(
      '/api/timeshift/ch_1/records/1793983367/stream',
    );
  });
});

describe('ほかの録画に譲る（マシンごとの受信の優先度）', () => {
  interface Parsed {
    tuners: { name: string; command: string }[];
  }
  const commandOf = (yaml: string, name: string) =>
    (parse(yaml) as Parsed).tuners.find((t) => t.name === name)?.command;
  const withYield = (snapshot: MirakcSnapshot, hostName: string, value: boolean) => ({
    ...snapshot,
    hosts: snapshot.hosts.map((h) => (h.name === hostName ? { ...h, yieldToOthers: value } : h)),
  });

  it('既定（どのマシンも譲らない）では、受信コマンドの優先度は 0 のまま。文字列は従来と 1 バイトも変わらない', () => {
    expect(commandOf(buildMirakcConfig('mirakc_a', pattern2()), 'tuner-pc-pt3-t1')).toBe(
      "curl -fsSN --connect-timeout 5 --speed-limit 262144 --speed-time 20 -H 'X-Mirakurun-Priority: 0' 'http://192.0.2.10:40772/api/channels/{{{channel_type}}}/{{{channel}}}/stream?decode=0'",
    );
    expect(commandOf(buildMirakcConfig('mirakc_a', pattern6()), 'bs-pc-px-bs')).toBe(
      "curl -fsSN --connect-timeout 5 --speed-limit 262144 --speed-time 20 -H 'X-Mirakurun-Priority: 0' 'http://192.0.2.20:40772/api/channels/{{{channel_type}}}/{{{channel}}}/stream?decode=0'",
    );
  });

  it('yieldToOthers を false のまま明示しても、生成される設定は同じ', () => {
    for (const [target, snapshot] of [
      ['mirakc_a', pattern2()],
      ['mirakc_b', pattern2()],
      ['mirakc_a', pattern6()],
      ['mirakc_b', pattern6()],
    ] as const) {
      const explicit = {
        ...snapshot,
        hosts: snapshot.hosts.map((h) => ({ ...h, yieldToOthers: false })),
      };
      expect(buildMirakcConfig(target, explicit)).toBe(buildMirakcConfig(target, snapshot));
    }
  });

  it('譲るマシンへの受信だけ -1 になり、ほかのマシンは 0 のまま', () => {
    const yaml = buildMirakcConfig('mirakc_a', withYield(pattern6(), 'bs-pc', true));
    expect(commandOf(yaml, 'bs-pc-px-bs')).toContain("-H 'X-Mirakurun-Priority: -1' ");
    expect(commandOf(yaml, 'tuner-pc-px-gr')).toContain("-H 'X-Mirakurun-Priority: 0' ");
    // 優先度以外は変わらない
    const base = buildMirakcConfig('mirakc_a', pattern6());
    expect(yaml.replace("Priority: -1'", "Priority: 0'")).toBe(base);
  });

  it('予約・視聴（B）の受信コマンドにも同じ優先度が付く', () => {
    const yaml = buildMirakcConfig('mirakc_b', withYield(pattern6(), 'bs-pc', true));
    expect(commandOf(yaml, 'bs-pc-px-bs2')).toContain(' --priority -1 --decode 0 ');
  });

  it('Bのネットワーク越しのチューナーは、mirune-remote-streamで受け、B自身のURLを渡す（docs/design/epg-sources.md §2.6）', () => {
    expect(commandOf(buildMirakcConfig('mirakc_b', pattern6()), 'bs-pc-px-bs2')).toBe(
      "mirune-remote-stream --url 'http://192.0.2.20:40772' --priority 0 --decode 0 " +
        "--type {{{channel_type}}} --channel {{{channel}}} --mirakc 'http://127.0.0.1:40773'",
    );
    // A（全録）は番組情報のジョブで電波を開け閉めしないので、curl
    expect(commandOf(buildMirakcConfig('mirakc_a', pattern6()), 'bs-pc-px-bs')).toMatch(/^curl /);
  });

  it('基準の優先度（管理コマンドの --remote-priority）が負で、譲るより低ければ基準のまま', () => {
    expect(remoteTunerPriorityOf({ yieldToOthers: true }, { remoteTunerPriority: -5 })).toBe(-5);
    expect(remoteTunerPriorityOf({ yieldToOthers: true }, { remoteTunerPriority: 0 })).toBe(-1);
    expect(remoteTunerPriorityOf({ yieldToOthers: true }, { remoteTunerPriority: 3 })).toBe(-1);
    expect(remoteTunerPriorityOf({ yieldToOthers: false }, { remoteTunerPriority: 3 })).toBe(3);
    expect(remoteTunerPriorityOf({ yieldToOthers: false }, { remoteTunerPriority: -2 })).toBe(-2);
  });

  it('このマシン（録画サーバー自身）の受信コマンドは変わらない', () => {
    const snapshot = pattern6();
    const yielding = withYield(snapshot, 'local', true);
    expect(buildMirakcConfig('mirakc_a', yielding)).toBe(buildMirakcConfig('mirakc_a', snapshot));
  });
});
