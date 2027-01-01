import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { programs } from '@mirune/shared/db';
import { type World, startWorld } from '../testing/world';
import { parseAdminArgs } from './args';
import { runCommand } from './commands';

/*
 * 管理コマンドtimeshift checkの結合テスト：全録の状態（標準入力）を、番組情報の隙間（放送休止）で分ける。
 * 更新コマンドの最後の確認が使う（deploy/update/update.sh）。
 */

const RECORDER = 'ch_3273801040';
const at = (hhmm: string) => Date.parse(`2026-11-09T${hhmm}:00+09:00`);

let world: World;

beforeAll(async () => {
  world = await startWorld();
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
});

async function check(input: unknown, now: string): Promise<string[]> {
  const output: string[] = [];
  await runCommand(parseAdminArgs(['timeshift', 'check']), {
    db: world.db,
    mirakcADir: '/nonexistent/a',
    mirakcBDir: '/nonexistent/b',
    print: (line) => output.push(line),
    now: () => new Date(at(now)),
    readInput: () => (typeof input === 'string' ? input : JSON.stringify(input)),
  });
  return output;
}

async function addProgram(id: number, start: string, end: string) {
  await world.db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: 327380104010000 + id,
      mirakcProgramId: 327380104010000 + id,
      channelId: world.channelId,
      eventId: id,
      startAt: new Date(at(start)),
      endAt: new Date(at(end)),
      durationMs: at(end) - at(start),
      name: `番組${id}`,
    });
}

describe('timeshift check', () => {
  it('録画中でない局が放送休止なら、休止で止まっている局に数える', async () => {
    await addProgram(1, '03:00', '04:00');
    await addProgram(2, '04:59', '06:00');
    const out = await check([{ name: RECORDER, recording: false, numRecords: 3 }], '04:30');
    expect(out).toEqual(['0 1 1', '', '日テレ１']);
  });

  it('放送中の局が止まっていれば、休止以外で止まっている局に数える', async () => {
    await addProgram(1, '03:00', '06:00');
    const out = await check(
      [
        { name: RECORDER, recording: false },
        { name: 'ch_1', recording: true },
      ],
      '04:30',
    );
    expect(out).toEqual(['1 2 0', '日テレ１', '']);
  });

  it('番組情報がなければ休止とは見なさない。局名が分からないrecorderは名前のまま', async () => {
    const out = await check(
      [
        { name: RECORDER, recording: false },
        { name: 'ch_9', recording: false },
      ],
      '04:30',
    );
    expect(out).toEqual(['0 2 0', '日テレ１、ch_9', '']);
  });

  it('全部録画中なら、止まっている局はなし', async () => {
    expect(await check([{ name: RECORDER, recording: true }], '04:30')).toEqual(['1 1 0', '', '']);
  });

  it('標準入力が読めなければ失敗する', async () => {
    await expect(check('not json', '04:30')).rejects.toThrow('読めない');
    await expect(check({ a: 1 }, '04:30')).rejects.toThrow('読めない');
  });
});
