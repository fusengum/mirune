import { describe, expect, it } from 'vitest';
import { parseImageFeatures, usesMiruneTune } from './image-features';

describe('image-features', () => {
  it('印のファイルは1行1つ。ファイルがない（古いイメージ）・空なら何もない', () => {
    expect(parseImageFeatures('mirune-tune\n').has('mirune-tune')).toBe(true);
    expect(parseImageFeatures(null).size).toBe(0);
    expect(parseImageFeatures('').size).toBe(0);
  });

  it('設定の受信コマンドがmirune-tuneを使うか。recdvb・手入力・mirune-remote-streamは使わない', () => {
    const tune =
      'tuners:\n  - name: t1\n    command: mirune-tune /dev/pt3video0 {{{channel_type}}} {{{channel}}}\n';
    expect(usesMiruneTune(tune)).toBe(true);
    expect(usesMiruneTune(tune.replace('command: ', "command: '"))).toBe(true);
    expect(usesMiruneTune('    command: recdvb --dev 1 {{{channel}}} {{{duration}}} -\n')).toBe(
      false,
    );
    expect(usesMiruneTune('    command: mirune-remote-stream --type x\n')).toBe(false);
    expect(usesMiruneTune('    command: my-mirune-tune-wrapper {{{channel}}}\n')).toBe(false);
  });
});
