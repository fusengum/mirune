import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  MirakcProgram,
  MirakcRecordingRecorder,
  MirakcRecordingSchedule,
  MirakcService,
  MirakcTimeshiftRecord,
} from '@mirune/shared/mirakc';

/**
 * テスト用のmirakc。records API・recorder一覧・番組情報・/events（SSE）を、本物のmirakcと同じ形で返す。
 * 接続を切る、イベントを押し出す、/events を拒否する、を操作できる。
 */
export interface MockRecorder {
  name: string;
  serviceId: number;
  networkId: number;
  /** mirakcのサービスID（network_id × 100000 + service_id） */
  mirakcServiceId: number;
  records: MirakcTimeshiftRecord[];
  /** 指定すると、recorderのrecordingをこの値にする（未指定なら最後の記録の状態） */
  recording?: boolean;
  /** 指定すると、recorderのnumRecordsをこの値にする（未指定なら記録の数） */
  numRecords?: number;
}

export class MockMirakc {
  readonly recorders = new Map<string, MockRecorder>();
  readonly programs = new Map<number, MirakcProgram[]>();
  /** /api/services で返す局の一覧 */
  services: MirakcService[] = [];
  /** /api/tuners で返すチューナーの一覧（Mirakurun互換） */
  tuners: {
    index: number;
    name: string;
    types: string[];
    isAvailable?: boolean;
    isFault?: boolean;
    users?: { id: string; priority: number }[];
  }[] = [];
  /** Mirakurunの /api/config/tuners（tuners.yml）。nullなら404（mirakcのふるまい） */
  tunerConfigs: unknown[] | null = null;
  /** /api/services/{id}/programs が読まれた、mirakcのサービスID（読まれた順） */
  programsRequested: number[] = [];
  /** /api/programs（全局の番組。ネットワーク越しのマシンのMirakurunのつもり）が読まれた回数 */
  allProgramsRequests = 0;
  /** `<recorder>/<recordId>` → 切り出しで返すTS */
  readonly streams = new Map<string, Buffer>();
  streamRequests = 0;
  /** 記録のstreamの要求の`Range`ヘッダー（なければnull）。読まれた順 */
  streamRanges: (string | null)[] = [];
  /**
   * `<type>/<channel>`（例GR/24）→ 局の受信（/api/channels/{type}/{channel}/stream）の応え。
   * statusが200以外ならそのまま返す（503はチューナーを取れない）。200はbodyを送り、
   * hangなら閉じずに待つ（ライブの受信と同じ。読み手が切るとchannelStreamClosedに残る）
   */
  readonly channelStreams = new Map<string, { status?: number; body?: Buffer; hang?: boolean }>();
  /** 受信の要求の記録（`GR/24?decode=0`の形） */
  channelStreamRequests: string[] = [];
  channelStreamClosed = 0;
  /**
   * 局のID → 局の受信（/api/services/{id}/stream）の応え。形はchannelStreamsと同じ。
   * hangなら閉じずに待つ（読み手が切るまで）
   */
  readonly serviceStreams = new Map<number, { status?: number; body?: Buffer; hang?: boolean }>();
  /** 局の受信の要求の記録（`<局のID>?decode=1 priority=<X-Mirakurun-Priority>`の形） */
  serviceStreamRequests: string[] = [];
  /** これまでに /events がつながった回数 */
  connections = 0;
  /** trueの間、/events は503を返す */
  eventsDown = false;
  /** /events を503で断った回数（つなぎ直しの試行を、待たずに数えて確かめるため） */
  eventsRefused = 0;
  /** trueの間、/api は503を返す（mirakcが起動しない・落ちている状態） */
  apiDown = false;
  recordsRequests = 0;
  /**
   * 予約録画（recording API。予約・視聴用のmirakc Bのつもり）。番組ID → 予約。POSTは、番組が`programs`（どの局でも）に
   * あるときだけ受ける（BのEPGにない番組は404。同じ番組の予約があれば400）。状態の変化（録画中、終了）は試験が書き換える
   */
  readonly recordingSchedules = new Map<number, MirakcRecordingSchedule>();
  /** 録画中の予約（/api/recording/recorders） */
  recordingRecorders: MirakcRecordingRecorder[] = [];
  /** recording APIへの変更の要求の記録（`POST schedules 1234`、`DELETE schedules 1234`、`DELETE recorders 1234`、`POST recorders 1234`） */
  recordingRequests: string[] = [];
  /** trueの間、「今すぐ録る」（POST recorders）はチューナーが取れずに失敗する */
  tunerUnavailable = false;

  private server: Server | undefined;
  private readonly clients = new Set<ServerResponse>();

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      this.handle(req, res);
    });
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    this.dropConnections();
    await new Promise<void>((resolve) => {
      this.server?.close(() => {
        resolve();
      });
      this.server?.closeAllConnections();
    });
  }

  reset(): void {
    this.recorders.clear();
    this.programs.clear();
    this.services = [];
    this.tuners = [];
    this.tunerConfigs = null;
    this.programsRequested = [];
    this.allProgramsRequests = 0;
    this.streams.clear();
    this.streamRequests = 0;
    this.streamRanges = [];
    this.channelStreams.clear();
    this.channelStreamRequests = [];
    this.channelStreamClosed = 0;
    this.serviceStreams.clear();
    this.serviceStreamRequests = [];
    this.eventsDown = false;
    this.eventsRefused = 0;
    this.apiDown = false;
    this.recordsRequests = 0;
    this.recordingSchedules.clear();
    this.recordingRecorders = [];
    this.recordingRequests = [];
    this.tunerUnavailable = false;
  }

  /** 予約を録画中にする（recorderを足し、stateをrecordingにし、startedを送る）。本物のmirakcの流れを真似る */
  startRecording(programId: number, startedAt: number): void {
    const schedule = this.recordingSchedules.get(programId);
    if (schedule === undefined) throw new Error(`予約がない: ${programId}`);
    this.recordingSchedules.set(programId, { ...schedule, state: 'recording' });
    this.recordingRecorders = [
      ...this.recordingRecorders.filter((r) => r.programId !== programId),
      { programId, startedAt },
    ];
    this.emit('recording.started', { programId });
  }

  /** 録画を終える（recorderを外し、stateをfinished／failedにし、stoppedを送る） */
  stopRecording(
    programId: number,
    result: { state: 'finished' } | { state: 'failed'; reason: { type: string; message?: string } },
  ): void {
    const schedule = this.recordingSchedules.get(programId);
    if (schedule === undefined) throw new Error(`予約がない: ${programId}`);
    this.recordingSchedules.set(programId, {
      ...schedule,
      state: result.state,
      ...(result.state === 'failed' ? { failedReason: result.reason } : { failedReason: null }),
    });
    this.recordingRecorders = this.recordingRecorders.filter((r) => r.programId !== programId);
    this.emit('recording.stopped', { programId });
  }

  private findProgram(programId: number): MirakcProgram | undefined {
    for (const list of this.programs.values()) {
      const found = list.find((p) => p.id === programId);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  /** recording API（GET・POST・DELETE） */
  private recordingRoute(
    method: string,
    path: string,
    body: string,
  ): { status: number; body: unknown } {
    const ok = (payload: unknown, status = 200) => ({ status, body: payload });
    const notFound = { status: 404, body: { code: 404 } };
    if (path === '/api/recording/schedules') {
      if (method === 'GET') return ok([...this.recordingSchedules.values()]);
      if (method === 'POST') {
        const input = JSON.parse(body) as {
          programId: number;
          options: { contentPath: string; priority?: number };
          tags?: string[];
        };
        this.recordingRequests.push(`POST schedules ${input.programId}`);
        const program = this.findProgram(input.programId);
        if (program === undefined) return notFound;
        if (this.recordingSchedules.has(input.programId)) {
          return { status: 400, body: 'AlreadyExists' };
        }
        if (input.options.contentPath.startsWith('/') || input.options.contentPath.includes('..')) {
          return { status: 400, body: 'InvalidPath' };
        }
        const schedule: MirakcRecordingSchedule = {
          state: 'scheduled',
          program,
          options: {
            contentPath: input.options.contentPath,
            priority: input.options.priority ?? 0,
          },
          tags: input.tags ?? [],
          failedReason: null,
        };
        this.recordingSchedules.set(input.programId, schedule);
        return ok(schedule, 201);
      }
    }
    const one = /^\/api\/recording\/schedules\/(\d+)$/.exec(path);
    if (one?.[1] !== undefined) {
      const programId = Number(one[1]);
      const schedule = this.recordingSchedules.get(programId);
      if (method === 'GET') return schedule === undefined ? notFound : ok(schedule);
      if (method === 'DELETE') {
        this.recordingRequests.push(`DELETE schedules ${programId}`);
        this.recordingSchedules.delete(programId);
        this.recordingRecorders = this.recordingRecorders.filter((r) => r.programId !== programId);
        return ok({});
      }
    }
    if (path === '/api/recording/recorders') {
      if (method === 'GET') return ok(this.recordingRecorders);
      if (method === 'POST') {
        // 今すぐ録る：チューナーが取れれば、予約をrecordingで作り直してrecorderを足す（本物のmirakcの流れ）
        const input = JSON.parse(body) as {
          programId: number;
          options: { contentPath: string; priority?: number };
          tags?: string[];
        };
        this.recordingRequests.push(`POST recorders ${input.programId}`);
        const program = this.findProgram(input.programId);
        if (program === undefined) return notFound;
        if (this.tunerUnavailable) return { status: 500, body: 'Tuner unavailable' };
        this.recordingSchedules.set(input.programId, {
          state: 'recording',
          program,
          options: {
            contentPath: input.options.contentPath,
            priority: input.options.priority ?? 0,
          },
          tags: input.tags ?? [],
          failedReason: null,
        });
        this.recordingRecorders = [
          ...this.recordingRecorders.filter((r) => r.programId !== input.programId),
          { programId: input.programId, startedAt: Date.now() },
        ];
        return ok({}, 201);
      }
    }
    const recorder = /^\/api\/recording\/recorders\/(\d+)$/.exec(path);
    if (recorder?.[1] !== undefined && method === 'DELETE') {
      const programId = Number(recorder[1]);
      this.recordingRequests.push(`DELETE recorders ${programId}`);
      this.recordingRecorders = this.recordingRecorders.filter((r) => r.programId !== programId);
      return ok({});
    }
    return notFound;
  }

  addRecorder(
    recorder: Omit<MockRecorder, 'records'> & { records?: MirakcTimeshiftRecord[] },
  ): void {
    this.recorders.set(recorder.name, { ...recorder, records: recorder.records ?? [] });
  }

  /** SSEでイベントを送る（mirakcの書式） */
  emit(name: string, data: unknown): void {
    for (const res of this.clients) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  get sseClients(): number {
    return this.clients.size;
  }

  /** つながっている /events をすべて切る（mirakcの再起動やネットワーク断のつもり） */
  dropConnections(): void {
    for (const res of this.clients) res.destroy();
    this.clients.clear();
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const path = new URL(req.url ?? '/', 'http://mock').pathname;

    if (path === '/events') {
      if (this.eventsDown) {
        this.eventsRefused += 1;
        res.writeHead(503).end();
        return;
      }
      this.connections += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(': connected\n\n');
      this.clients.add(res);
      res.on('close', () => this.clients.delete(res));
      return;
    }

    const stream = /^\/api\/timeshift\/([^/]+)\/records\/(\d+)\/stream$/.exec(path);
    if (stream?.[1] !== undefined && stream[2] !== undefined) {
      this.streamRequests += 1;
      this.streamRanges.push(req.headers.range ?? null);
      const key = `${decodeURIComponent(stream[1])}/${stream[2]}`;
      const data = this.streams.get(key);
      if (data === undefined) {
        res.writeHead(204).end();
        return;
      }
      // 本物のmirakcと同じく、Rangeは開始のバイトだけが効き、終端は無視される。
      // 録画中の記録は、いまのsizeまでしか流さない（書き込み済みの分だけで終わる）
      const record = this.recorders
        .get(decodeURIComponent(stream[1]))
        ?.records.find((r) => r.id === Number(stream[2]));
      const limit = record?.recording === true ? Math.min(data.length, record.size) : data.length;
      const range = /^bytes=(\d+)-/.exec(req.headers.range ?? '');
      if (range?.[1] === undefined) {
        res.writeHead(200, { 'content-type': 'video/MP2T', 'content-length': limit });
        res.end(data.subarray(0, limit));
        return;
      }
      const start = Number(range[1]);
      if (start >= limit) {
        res.writeHead(416, { 'content-range': `bytes */${limit}` }).end();
        return;
      }
      res.writeHead(206, {
        'content-type': 'video/MP2T',
        'accept-ranges': 'bytes',
        'content-range': `bytes ${start}-${limit - 1}/${limit}`,
        'content-length': limit - start,
      });
      res.end(data.subarray(start, limit));
      return;
    }

    const channelStream = /^\/api\/channels\/([^/]+)\/([^/]+)\/stream$/.exec(path);
    if (channelStream?.[1] !== undefined && channelStream[2] !== undefined) {
      const key = `${decodeURIComponent(channelStream[1])}/${decodeURIComponent(channelStream[2])}`;
      this.channelStreamRequests.push(`${key}${new URL(req.url ?? '/', 'http://mock').search}`);
      const config = this.channelStreams.get(key);
      if (config === undefined) {
        res.writeHead(404).end();
        return;
      }
      if ((config.status ?? 200) !== 200) {
        res.writeHead(config.status ?? 503).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'video/MP2T' });
      res.on('close', () => {
        this.channelStreamClosed += 1;
      });
      if (config.hang === true) res.write(config.body ?? Buffer.alloc(188));
      else res.end(config.body ?? Buffer.alloc(188));
      return;
    }

    const serviceStream = /^\/api\/services\/(\d+)\/stream$/.exec(path);
    if (serviceStream?.[1] !== undefined) {
      const search = new URL(req.url ?? '/', 'http://mock').search;
      const priority = String(req.headers['x-mirakurun-priority'] ?? '');
      this.serviceStreamRequests.push(`${serviceStream[1]}${search} priority=${priority}`);
      const config = this.serviceStreams.get(Number(serviceStream[1]));
      if (config === undefined || (config.status ?? 200) !== 200) {
        res.writeHead(config?.status ?? 404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'video/MP2T' });
      if (config.hang === true) res.write(config.body ?? Buffer.alloc(188));
      else res.end(config.body ?? Buffer.alloc(188));
      return;
    }

    if (this.apiDown) {
      res.writeHead(503).end();
      return;
    }
    if (path.startsWith('/api/recording/')) {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const { status, body } = this.recordingRoute(
          req.method ?? 'GET',
          path,
          Buffer.concat(chunks).toString('utf8'),
        );
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      });
      return;
    }
    const { status, body } = this.route(path);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private route(path: string): { status: number; body: unknown } {
    const ok = (body: unknown) => ({ status: 200, body });
    const notFound = { status: 404, body: { code: 404 } };

    if (path === '/api/version') return ok({ current: '3.4.92', latest: '3.4.92' });
    if (path === '/api/services') return ok(this.services);
    if (path === '/api/tuners') return ok(this.tuners);
    if (path === '/api/config/tuners') {
      return this.tunerConfigs === null ? notFound : ok(this.tunerConfigs);
    }
    if (path === '/api/timeshift') {
      return ok([...this.recorders.values()].map((r) => this.recorderJson(r)));
    }

    const recorderMatch = /^\/api\/timeshift\/([^/]+)(?:\/records(?:\/(\d+))?)?$/.exec(path);
    if (recorderMatch?.[1] !== undefined) {
      const recorder = this.recorders.get(decodeURIComponent(recorderMatch[1]));
      if (recorder === undefined) return notFound;
      if (!path.includes('/records')) return ok(this.recorderJson(recorder));
      this.recordsRequests += 1;
      if (recorderMatch[2] === undefined) return ok(recorder.records);
      const record = recorder.records.find((r) => r.id === Number(recorderMatch[2]));
      return record === undefined ? notFound : ok(record);
    }

    if (path === '/api/programs') {
      this.allProgramsRequests += 1;
      return ok([...this.programs.values()].flat());
    }
    const programsMatch = /^\/api\/services\/(\d+)\/programs$/.exec(path);
    if (programsMatch?.[1] !== undefined) {
      this.programsRequested.push(Number(programsMatch[1]));
      const list = this.programs.get(Number(programsMatch[1]));
      return list === undefined ? notFound : ok(list);
    }
    return notFound;
  }

  private recorderJson(recorder: MockRecorder) {
    const last = recorder.records.at(-1);
    return {
      name: recorder.name,
      service: {
        id: recorder.mirakcServiceId,
        serviceId: recorder.serviceId,
        networkId: recorder.networkId,
        type: 1,
        name: '',
        channel: { type: 'GR', channel: '' },
      },
      startTime: recorder.records[0]?.startTime ?? null,
      endTime: last === undefined ? null : last.startTime + last.duration,
      duration: recorder.records.reduce((sum, r) => sum + r.duration, 0),
      numRecords: recorder.numRecords ?? recorder.records.length,
      pipeline: [],
      recording: recorder.recording ?? last?.recording ?? false,
      currentRecordId: last?.recording === true ? last.id : null,
    };
  }
}
