import { describe, expect, it } from 'vitest';
import { dataBroadcastPids, keepsDataBroadcast, stripDataBroadcast } from './strip-data-broadcast';

describe('dataBroadcastPids', () => {
  it('データ放送のES（0x0B・0x0C・0x0D）だけを昇順で選ぶ。映像・音声・字幕・文字スーパー（0x06）・番組表は選ばない', () => {
    const types = new Map<number, number>([
      [0x111, 0x24],
      [0x112, 0x0f],
      [0x116, 0x06],
      [0x117, 0x06],
      [0x160, 0x0d],
      [0x140, 0x0d],
      [0x150, 0x0b],
      [0x15e, 0x0c],
      [0x12, 0x05],
    ]);
    expect(dataBroadcastPids(types)).toEqual([0x140, 0x150, 0x15e, 0x160]);
  });

  it('データ放送がなければ空', () => {
    expect(dataBroadcastPids(new Map([[0x111, 0x24]]))).toEqual([]);
  });
});

describe('keepsDataBroadcast', () => {
  it('項目がない（古いジョブ）ときと、trueのときは残す。falseのときだけ除く', () => {
    expect(keepsDataBroadcast({})).toBe(true);
    expect(keepsDataBroadcast({ keepDataBroadcast: true })).toBe(true);
    expect(keepsDataBroadcast({ keepDataBroadcast: false })).toBe(false);
  });
});

describe('stripDataBroadcast', () => {
  it('除くPIDがない、またはtsreadexがないときは何もしない（ファイルにも触れない）', async () => {
    const none = await stripDataBroadcast({
      tsreadex: '/nonexistent/tsreadex',
      file: '/nonexistent/out.ts',
      streamTypes: new Map([[0x111, 0x24]]),
    });
    expect(none).toEqual([]);
    const missing = await stripDataBroadcast({
      tsreadex: null,
      file: '/nonexistent/out.ts',
      streamTypes: new Map([[0x140, 0x0d]]),
    });
    expect(missing).toEqual([]);
  });
});
