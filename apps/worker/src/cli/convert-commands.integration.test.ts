import { Worker } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BULL_PREFIX,
  type CmDetectPayload,
  type CmLogoPayload,
  type ConvertPayload,
  queueNames,
  redisKeys,
} from '@mirune/shared/queue';
import { type World, startWorld } from '../testing/world';
import { parseAdminArgs } from './args';
import { runCommand } from './commands';
import {
  CommandExit,
  EXIT_DRAIN_RELEASED,
  EXIT_DRAIN_TIMEOUT,
  EXIT_DRAIN_UNSUPPORTED,
} from './convert-commands';

/*
 * 変換の受け付けの合図（convert drain / resume / status）の結合テスト：本物のPostgres・Redis（BullMQ）。
 * 変換中は、BullMQの実行中のジョブ（進み具合つき）で作る。時計と待ちは差し替えて、実際には待たない。
 */

let world: World;
let output: string[];
let clock: number;
let workers: Worker[] = [];

beforeAll(async () => {
  world = await startWorld();
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  output = [];
  clock = 1_000_000;
});

afterEach(async () => {
  await Promise.all(workers.map((w) => w.close(true)));
  workers = [];
});

type Sleep = (ms: number) => Promise<void>;

function run(argv: string[], sleep?: Sleep) {
  return runCommand(parseAdminArgs(argv), {
    db: world.db,
    mirakcADir: '/nonexistent/a',
    mirakcBDir: '/nonexistent/b',
    print: (line) => output.push(line),
    convert: {
      redis: world.redis,
      queues: world.queues,
      timing: {
        pollMs: 1_000,
        settleMs: 5_000,
        now: () => clock,
        sleep:
          sleep ??
          ((ms) => {
            clock += ms;
            return Promise.resolve();
          }),
      },
    },
  });
}

const payload = (mediaId: number, programId: number): ConvertPayload => ({
  mediaId,
  programId,
  recorder: 'ch_3273801040',
  recordId: 1_790_000_000 + mediaId,
  mirakcABaseUrl: 'http://127.0.0.1:9',
  expectedSizeBytes: 1,
  expectedDurationMs: 1,
  profileSnapshot: {
    id: 1,
    name: 'その他',
    fpsMode: 'cfr60',
    deinterlace: 'bwdif',
    qualityParams: { high: { qvbr: 32 }, standard: { qvbr: 36 }, long: { qvbr: 40 } },
    extraArgs: [],
  },
  quality: 'standard',
  targetStorage: { id: 1, path: '/srv/mirune/archive/x' },
  targetRelPath: 'a.ts',
  channelLabel: '日テレ１',
  attempt: 0,
});

/**
 * 変換中のジョブを1本作る（進み具合を書いて、releaseが呼ばれるまで終わらない）。
 * 戻り値のreleaseで終わらせる
 */
async function startActive(
  queueName: typeof queueNames.convert | typeof queueNames.convertUrgent,
  data: ConvertPayload,
  progress: { stage: string; percent?: number; etaSec?: number; worker?: string },
  /** falseなら、合図に対応している印を書かない（古いバージョンのencoder） */
  aware = true,
): Promise<() => void> {
  if (aware && progress.worker !== undefined) {
    await world.redis.set(redisKeys.convertDrainAware(progress.worker), '1', 'EX', 60);
  }
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started: () => void = () => undefined;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const worker = new Worker(
    queueName,
    async (job) => {
      await job.updateProgress(progress);
      started();
      await gate;
    },
    { connection: world.redis, prefix: BULL_PREFIX },
  );
  workers.push(worker);
  const queue =
    queueName === queueNames.convert ? world.queues.convert : world.queues.convertUrgent;
  await queue.add('convert', data, { jobId: `convert-${data.mediaId}` });
  await running;
  return release;
}

/** 番組ごとの検出（cm-detect）のペイロード。expectedDurationMsは番組の長さ（残りの目安に使う） */
const cmDetectPayload = (
  analysisId: number,
  programId: number,
  expectedDurationMs: number,
): CmDetectPayload => ({
  analysisId,
  attempt: 0,
  recorder: 'ch_3273801040',
  recordId: 1_790_100_000 + analysisId,
  programId,
  channelId: world.channelId,
  serviceId: 1040,
  mirakcABaseUrl: 'http://127.0.0.1:9',
  expectedSizeBytes: 1,
  expectedDurationMs,
  overwriteAtMs: null,
  logo: { id: 3, sha256: '0'.repeat(64), frameWidth: 1440, frameHeight: 1080 },
});

/** ロゴの解析（cm-logoのlogo-scan）のペイロード */
const cmLogoScanPayload = (logoId: number): CmLogoPayload => ({
  kind: 'logo-scan',
  logoId,
  channelId: world.channelId,
  serviceId: 1040,
  attempt: 0,
  mirakcABaseUrl: 'http://127.0.0.1:9',
  targetStorage: { id: 1, path: '/srv/mirune/archive/x' },
  source: {
    recorder: 'ch_3273801040',
    recordId: 1_790_200_000,
    programId: null,
    expectedSizeBytes: 1,
    durationMs: 1_800_000,
  },
  frame: { width: 1440, height: 1080 },
  rect: { x: 10, y: 10, w: 100, h: 40 },
});

/** 実行中のジョブを1本作る（進み具合を書いて、戻り値のreleaseが呼ばれるまで終わらない） */
async function holdActive(
  queueName: string,
  add: () => Promise<unknown>,
  progress: Record<string, unknown>,
): Promise<() => void> {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started: () => void = () => undefined;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const worker = new Worker(
    queueName,
    async (job) => {
      await job.updateProgress(progress);
      started();
      await gate;
    },
    { connection: world.redis, prefix: BULL_PREFIX },
  );
  workers.push(worker);
  await add();
  await running;
  return release;
}

const startCmDetect = (data: CmDetectPayload, progress: Record<string, unknown>) =>
  holdActive(
    queueNames.cmDetect,
    () =>
      world.queues.cmDetect.add('cm-detect', data, {
        jobId: `cm-detect-${data.analysisId}-${data.attempt}`,
      }),
    progress,
  );

const startCmLogo = (data: CmLogoPayload, progress: Record<string, unknown>) =>
  holdActive(
    queueNames.cmLogo,
    () =>
      world.queues.cmLogo.add(data.kind, data, { jobId: `cm-logo-${data.logoId}-${data.kind}` }),
    progress,
  );

describe('convert drain', () => {
  it('合図を置く（待たないときは --timeout分の期限つき）。resumeで外れる', async () => {
    await run(['convert', 'drain', '--timeout', '45']);
    expect(output.join('\n')).toContain('変換とCMの解析の受け付けを止めた');
    expect(await world.redis.exists(redisKeys.convertDrain)).toBe(1);
    const ttl = await world.redis.ttl(redisKeys.convertDrain);
    expect(ttl).toBeGreaterThan(44 * 60);
    expect(ttl).toBeLessThanOrEqual(45 * 60);

    output.length = 0;
    await run(['convert', 'resume']);
    expect(output).toEqual(['変換とCMの解析の受け付けを再開した']);
    expect(await world.redis.exists(redisKeys.convertDrain)).toBe(0);
    output.length = 0;
    await run(['convert', 'resume']);
    expect(output).toEqual(['変換とCMの解析の受け付けは止めていない']);
  });

  it('--wait：変換中がなければ、合図を置いてから少し置いて（見逃しを避けて）終わる。期限は短く置く', async () => {
    await run(['convert', 'drain', '--wait']);
    expect(output).toContain('変換中の番組はなくなった');
    // 合図を置いた直後には終わらない（settleMsの分だけ待った）
    expect(clock - 1_000_000).toBeGreaterThanOrEqual(5_000);
    expect(await world.redis.ttl(redisKeys.convertDrain)).toBeLessThanOrEqual(20 * 60);
  });

  it('--wait：変換中の番組名・段階・割合・残りの目安を表示し、終わったら戻る', async () => {
    const media = await world.addConverted({ name: 'バズリズム０２', status: 'queued' });
    const release = await startActive(queueNames.convert, payload(media.mediaId, media.programId), {
      stage: 'encoding',
      percent: 45.6,
      etaSec: 755,
      worker: 'recording-server',
    });
    let polls = 0;
    await run(['convert', 'drain', '--wait'], (ms) => {
      clock += ms;
      polls += 1;
      // 3回目の待ちのあとで変換が終わる
      if (polls === 3) release();
      return new Promise((resolve) => setTimeout(resolve, polls === 3 ? 300 : 0));
    });
    const text = output.join('\n');
    expect(text).toContain('変換中：1本');
    expect(text).toContain(
      'バズリズム０２（日テレ１）  変換  45%  残り約13分  マシンrecording-server',
    );
    expect(text).toContain('変換中の番組はなくなった');
    expect(polls).toBeGreaterThanOrEqual(3);
  });

  it('--wait：時間切れなら、終了コード3のCommandExitで知らせ、合図は置いたままにする', async () => {
    const media = await world.addConverted({ name: '長い番組', status: 'queued' });
    await startActive(queueNames.convertUrgent, payload(media.mediaId, media.programId), {
      stage: 'extracting',
      percent: 20,
      worker: 'recording-server',
    });
    const error = await run(['convert', 'drain', '--wait', '--timeout', '1']).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(CommandExit);
    expect((error as CommandExit).code).toBe(EXIT_DRAIN_TIMEOUT);
    expect((error as CommandExit).message).toContain('1本残っている');
    expect(await world.redis.exists(redisKeys.convertDrain)).toBe(1);
    expect(output.join('\n')).toContain('長い番組（日テレ１）  録画データの取り出し  20%');
  });

  it('--wait：残りの目安が上限より先なら、目安の1.5倍＋10分まで待ってから時間切れにする', async () => {
    const media = await world.addConverted({ name: '遅い変換', status: 'queued' });
    await startActive(queueNames.convert, payload(media.mediaId, media.programId), {
      stage: 'encoding',
      percent: 20,
      etaSec: 3_600,
      worker: 'recording-server',
    });
    const start = clock;
    const error = await run(['convert', 'drain', '--wait', '--timeout', '1'], (ms) => {
      clock += ms * 60;
      return Promise.resolve();
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect((error as CommandExit).code).toBe(EXIT_DRAIN_TIMEOUT);
    expect(clock - start).toBeGreaterThanOrEqual(3_600 * 1_500 + 600_000);
    expect(clock - start).toBeLessThan(3_600 * 1_500 + 600_000 + 120_000);
  });

  it('--wait：待っている間にresumeされたら、待つのをやめる（終了コード4）', async () => {
    const media = await world.addConverted({ status: 'queued' });
    await startActive(queueNames.convert, payload(media.mediaId, media.programId), {
      stage: 'encoding',
      percent: 5,
      worker: 'recording-server',
    });
    const error = await run(['convert', 'drain', '--wait'], async (ms) => {
      clock += ms;
      await world.redis.del(redisKeys.convertDrain);
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(CommandExit);
    expect((error as CommandExit).code).toBe(EXIT_DRAIN_RELEASED);
  });

  it('--wait：待っている間は、合図の期限を置き直す', async () => {
    const media = await world.addConverted({ status: 'queued' });
    const release = await startActive(queueNames.convert, payload(media.mediaId, media.programId), {
      stage: 'encoding',
      percent: 5,
      worker: 'recording-server',
    });
    let seen = -1;
    let polls = 0;
    await run(['convert', 'drain', '--wait'], async (ms) => {
      clock += ms;
      polls += 1;
      if (polls === 1) {
        // 期限を縮めておき、次の確認で置き直されることを見る
        await world.redis.expire(redisKeys.convertDrain, 30);
      } else if (polls === 2) {
        seen = await world.redis.ttl(redisKeys.convertDrain);
        release();
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    });
    expect(seen).toBeGreaterThan(60);
  });
});

describe('convert drain：CMの解析は待たない', () => {
  it('--wait：番組ごとの検出が動いていても待たずに終わり、待たないことを表示する', async () => {
    const media = await world.addConverted({ name: 'アニメ', status: 'queued' });
    // 30分の番組：見込みは番組の長さの2割（6分）。BullMQが始めた時刻（processedOn）は本物の時計
    await startCmDetect(cmDetectPayload(60, media.programId, 30 * 60_000), {
      stage: 'logo',
      worker: 'recording-server',
    });
    clock = Date.now();
    const placed = clock;
    await run(['convert', 'drain', '--wait']);
    const text = output.join('\n');
    expect(text).toContain(
      '変換中の番組が終わるのを待つ（上限60分。残りの目安が長ければ延ばす。CMの解析は待たない）',
    );
    expect(text).toContain(
      'CMの解析が1本動いている（終わりを待たない。workerを入れ替えると止まり、新しいworkerが最初からやり直す）',
    );
    expect(output.at(-1)).toBe('変換中の番組はなくなった');
    // 見逃しを避ける間（settleMs）だけ置いて終わる。CMの解析の終わりは待っていない
    expect(clock - placed).toBeLessThan(10_000);
    expect(await world.queues.cmDetect.getActiveCount()).toBe(1);
    // 合図は置いたまま（新しいCMの解析も始まらない）
    expect(await world.redis.exists(redisKeys.convertDrain)).toBe(1);
  });

  it('--wait：変換を待つ間は、動いているCMの解析も待たないものとして表示する', async () => {
    const media = await world.addConverted({ name: 'バズリズム０２', status: 'queued' });
    const release = await startActive(queueNames.convert, payload(media.mediaId, media.programId), {
      stage: 'encoding',
      percent: 45.6,
      etaSec: 755,
      worker: 'recording-server',
    });
    await startCmLogo(cmLogoScanPayload(5), {
      kind: 'logo-scan',
      percent: 42.5,
      etaSec: 200,
      worker: 'recording-server',
    });
    let polls = 0;
    await run(['convert', 'drain', '--wait'], (ms) => {
      clock += ms;
      polls += 1;
      // 変換が終われば、ロゴの解析が動いたままでも終わる
      if (polls === 2) release();
      return new Promise((resolve) => setTimeout(resolve, polls === 2 ? 300 : 0));
    });
    const text = output.join('\n');
    expect(text).toContain(
      'CMの解析中：1本（終わりを待たない。workerを入れ替えると止まり、新しいworkerが最初からやり直す）',
    );
    expect(text).toContain(
      'ロゴの解析  ロゴ#5（日テレ１）  42%  残り約3分  マシンrecording-server',
    );
    // drainは解析待ちの数を出さない（合図の間は始まらない）
    expect(text).not.toContain('CMの解析待ち');
    expect(output.at(-1)).toBe('変換中の番組はなくなった');
    expect(await world.queues.cmLogo.getActiveCount()).toBe(1);
  });

  it('--wait：時間切れの知らせは変換中の番組のみを数え、CMの解析は数えない', async () => {
    const media = await world.addConverted({ name: '長い番組', status: 'queued' });
    await startActive(queueNames.convert, payload(media.mediaId, media.programId), {
      stage: 'encoding',
      percent: 10,
      worker: 'recording-server',
    });
    await startCmLogo(cmLogoScanPayload(6), { kind: 'logo-check', recording: 2, recordings: 3 });
    const error = await run(['convert', 'drain', '--wait', '--timeout', '1']).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(CommandExit);
    expect((error as CommandExit).code).toBe(EXIT_DRAIN_TIMEOUT);
    expect((error as CommandExit).message).toContain('変換中の番組が1本残っている');
    expect((error as CommandExit).message).not.toContain('CMの解析');
  });

  it('CMの解析が動いていなければ、CMの解析の行を出さない', async () => {
    await world.queues.cmDetect.add('cm-detect', cmDetectPayload(61, 9_999, 60_000), {
      jobId: 'cm-detect-61-0',
    });
    await run(['convert', 'drain', '--wait']);
    expect(output.join('\n')).not.toContain('CMの解析が');
    expect(output.at(-1)).toBe('変換中の番組はなくなった');
  });
});

describe('古いバージョンのencoder（更新の合図を知らない）', () => {
  it('--wait：変換中のマシンが合図に対応した印を持たなければ、待たずに終了コード5で知らせる', async () => {
    const media = await world.addConverted({ name: '古いバージョンの変換', status: 'queued' });
    await startActive(
      queueNames.convert,
      payload(media.mediaId, media.programId),
      { stage: 'encoding', percent: 10, worker: 'old-machine' },
      false,
    );
    const error = await run(['convert', 'drain', '--wait']).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(CommandExit);
    expect((error as CommandExit).code).toBe(EXIT_DRAIN_UNSUPPORTED);
    expect((error as CommandExit).message).toContain('old-machine');
    // 合図は置いたまま（更新コマンドが、入れ替えのあとresumeする）
    expect(await world.redis.exists(redisKeys.convertDrain)).toBe(1);
  });

  it('--wait：進み具合にマシンの名前がない（もっと古いバージョン）変換中も、古いバージョンとして知らせる', async () => {
    const media = await world.addConverted({ status: 'queued' });
    await startActive(queueNames.convert, payload(media.mediaId, media.programId), {
      stage: 'encoding',
      percent: 10,
    });
    const error = await run(['convert', 'drain', '--wait']).then(
      () => null,
      (e: unknown) => e,
    );
    expect((error as CommandExit).code).toBe(EXIT_DRAIN_UNSUPPORTED);
  });

  it('--wait：始めたところ（進み具合がまだない）は、古いバージョンと決めずに待つ', async () => {
    // 進み具合を書かないまま実行中のジョブ
    let released = false;
    const worker = new Worker(
      queueNames.convert,
      async () => {
        await new Promise<void>((resolve) => {
          const timer = setInterval(() => {
            if (released) {
              clearInterval(timer);
              resolve();
            }
          }, 20);
        });
      },
      { connection: world.redis, prefix: BULL_PREFIX },
    );
    workers.push(worker);
    await world.queues.convert.add('convert', payload(950, 9950), { jobId: 'convert-950' });
    await until(async () => (await world.queues.convert.getActiveCount()) === 1);
    let polls = 0;
    await run(['convert', 'drain', '--wait'], (ms) => {
      clock += ms;
      polls += 1;
      if (polls === 2) released = true;
      return new Promise((resolve) => setTimeout(resolve, polls === 2 ? 300 : 0));
    });
    expect(output).toContain('変換中の番組はなくなった');
  });
});

async function until(check: () => Promise<boolean>): Promise<void> {
  const limit = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > limit) throw new Error('待ち時間を超えた');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('convert status', () => {
  it('合図が置かれていなければ受け付けている。変換中・変換待ちの数を出す', async () => {
    const media = await world.addConverted({ name: '変換中の番組', status: 'queued' });
    await startActive(queueNames.convert, payload(media.mediaId, media.programId), {
      stage: 'verifying',
      worker: 'recording-server',
    });
    // 待ちを2本（うち1本は急ぎ）
    await world.queues.convert.add('convert', payload(900, 9001), { jobId: 'convert-900' });
    await world.queues.convertUrgent.add('convert', payload(901, 9002), { jobId: 'convert-901' });
    await run(['convert', 'status']);
    expect(output[0]).toBe('変換とCMの解析の受け付け：受け付けている');
    expect(output).toContain('変換中：1本');
    expect(output.join('\n')).toContain('変換中の番組（日テレ１）  確認');
    expect(output).toContain('変換待ち：2本（うち急ぎ1本）');
  });

  it('合図が置かれていれば、止めていることと自動で外れるまでの時間を出す', async () => {
    await run(['convert', 'drain', '--timeout', '30']);
    output.length = 0;
    await run(['convert', 'status']);
    expect(output[0]).toMatch(/^変換とCMの解析の受け付け：止めている.*あと30分で自動で外れる/);
    expect(output).toContain('変換中：0本');
    expect(output).toContain('CMの解析中：0本');
    expect(output).toContain('CMの解析待ち：ロゴ0本、番組0本');
  });

  it('CMの解析中・解析待ちの数を出す', async () => {
    const media = await world.addConverted({ name: 'ドラマ', status: 'queued' });
    await startCmDetect(cmDetectPayload(70, media.programId, 30 * 60_000), {
      stage: 'chapter',
      worker: 'recording-server',
    });
    await world.queues.cmDetect.add('cm-detect', cmDetectPayload(71, media.programId, 60_000), {
      jobId: 'cm-detect-71-0',
    });
    await world.queues.cmLogo.add('logo-scan', cmLogoScanPayload(9), { jobId: 'cm-logo-9-scan' });
    await run(['convert', 'status']);
    expect(output).toContain('CMの解析中：1本');
    expect(output.join('\n')).toContain('CMの位置  ドラマ（日テレ１）  無音と場面の区切り');
    expect(output).toContain('CMの解析待ち：ロゴ1本、番組1本');
  });
});

describe('REDIS_URLがないとき', () => {
  it('convertのコマンドは使えないと伝える', async () => {
    await expect(
      runCommand(parseAdminArgs(['convert', 'status']), {
        db: world.db,
        mirakcADir: '/x',
        mirakcBDir: '/y',
        print: () => undefined,
      }),
    ).rejects.toThrow(/REDIS_URL/);
  });
});
