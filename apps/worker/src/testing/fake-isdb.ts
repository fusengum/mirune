import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pollSerially, writeAtomically } from './serial-poll';

/*
 * 試験用のISDBScanner（entrypointのscan.shの代わり）。状態ディレクトリの要求（isdb-scan）を受けて、isdb-scan.d/ に結果を置く。
 * 出力の試料は、ISDBScannerの--list-tuners（本物の出力の形）とChannels.jsonの形。機種の名前は公開されているもの。個人の環境の値は入れない。
 */

/** ISDBScannerの出力の試料（機種の名前は公開されているもの。個人の環境の値は入れない） */
export const TUNERS_TXT = [
  '==== ISDBScanner version 1.3.3 ====',
  'Available ISDB-T tuners:',
  '  [V4L-DVB] Earthsoft PT3 (Terrestrial) #1 (/dev/dvb/adapter1/frontend0) ',
  '  [V4L-DVB] Earthsoft PT3 (Terrestrial) #2 (/dev/dvb/adapter3/frontend0) ',
  '========',
  'Available ISDB-S tuners:',
  '  [V4L-DVB] Earthsoft PT3 (Satellite) #1 (/dev/dvb/adapter0/frontend0) ',
  '========',
  'Available ISDB-T/ISDB-S multi tuners:',
  '========',
  '',
].join('\n');
export const BUSY_TUNERS_TXT = TUNERS_TXT.replaceAll(') \n', ') (Busy)\n');
export const NO_TUNERS_TXT = [
  '==== ISDBScanner version 1.3.3 ====',
  'Available ISDB-T tuners:',
  '========',
  'Available ISDB-S tuners:',
  '========',
  'Available ISDB-T/ISDB-S multi tuners:',
  '========',
  '',
].join('\n');

const ts = (
  physical: string,
  network: number,
  key: number | null,
  services: [number, number, string][],
) => ({
  physical_channel: physical,
  transport_stream_id: network + 1,
  network_id: network,
  remote_control_key_id: key,
  services: services.map(([id, type, name]) => ({
    service_id: id,
    service_type: type,
    service_name: name,
  })),
});
export const CHANNELS_JSON = {
  Terrestrial: [
    ts('T27', 32736, 1, [
      [1024, 1, 'NHK総合１'],
      [1025, 1, 'NHK総合２'],
    ]),
    ts('T25', 32738, 4, [
      [1040, 1, '日テレ１'],
      [1400, 192, 'データ'],
    ]),
  ],
  BS: [
    ts('BS15/TS0', 4, null, [
      [101, 1, 'ＮＨＫ'],
      [102, 1, '別のＢＳ'],
    ]),
  ],
  CS: [ts('ND02', 6, null, [[55, 1, 'ＣＳの局']])],
};

export interface FakeIsdb {
  tuners?: string;
  /** scan：Channels.jsonを置く（ok）、置かない（fail）、受けるだけで結果を出さない（hang）、結果を出さず要求も受けない（deaf） */
  scan?: 'ok' | 'fail' | 'hang';
  /** 一覧の結果：doneのときtuners.txtを置く。failedなら読めない出力を置く */
  list?: 'ok' | 'failed' | 'deaf';
  /** スキャンの結果（Channels.json）。省けば試料 */
  channels?: unknown;
  requests: string[];
}

/** entrypoint（scan.sh）の代わり：isdb-scanの要求を受けて、isdb-scan.d/ に結果を置く */
export function fakeIsdb(
  stateDir: string,
  options: Omit<FakeIsdb, 'requests'> = {},
): FakeIsdb & { stop: () => void } {
  const state: FakeIsdb = { requests: [], ...options };
  const dir = join(stateDir, 'isdb-scan.d');
  // 本物（scan.sh）と同じく、1つずつ受けて、結果は別名で書いてから名前を変える
  const stop = pollSerially(30, async () => {
    const req = await readFile(join(stateDir, 'isdb-scan'), 'utf8').catch(() => null);
    if (req === null) return;
    const id = /^id=(.+)$/m.exec(req)?.[1];
    const mode = /^mode=(.+)$/m.exec(req)?.[1];
    if (id === undefined || (mode !== 'list' && mode !== 'scan')) return;
    if (mode === 'list' && state.list === 'deaf') return;
    await rm(join(stateDir, 'isdb-scan'), { force: true });
    state.requests.push(mode);
    await mkdir(dir, { recursive: true });
    const at = Math.floor(Date.now() / 1000);
    const writeResult = (lines: string[]) =>
      writeAtomically(join(dir, 'result'), `${lines.join('\n')}\n`);
    if (mode === 'list') {
      await writeAtomically(
        join(dir, 'tuners.txt'),
        state.list === 'failed'
          ? 'Traceback (most recent call last):\n'
          : (state.tuners ?? TUNERS_TXT),
      );
      await writeResult([
        `id=${id}`,
        `at=${at}`,
        'mode=list',
        `status=${state.list === 'failed' ? 'failed' : 'done'}`,
        'by=web',
      ]);
      return;
    }
    if (state.scan === 'hang') return;
    await writeAtomically(join(dir, 'tuners.txt'), state.tuners ?? TUNERS_TXT);
    if (state.scan === 'fail') {
      await writeResult([`id=${id}`, `at=${at}`, 'mode=scan', 'status=failed', 'by=web']);
      return;
    }
    await writeAtomically(
      join(dir, 'Channels.json'),
      JSON.stringify(state.channels ?? CHANNELS_JSON),
    );
    const lines = [
      `id=${id}`,
      `at=${at}`,
      'mode=scan',
      'status=done',
      'by=web',
      'gr=3',
      'bs=2',
      'cs=1',
    ];
    await writeResult(lines);
    await writeAtomically(join(dir, 'scan-result'), `${lines.join('\n')}\n`);
  });
  return Object.assign(state, { stop });
}
