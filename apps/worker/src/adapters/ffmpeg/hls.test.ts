import { describe, expect, it } from 'vitest';
import { hlsInvocation } from './hls';

describe('hlsInvocation', () => {
  const inv = hlsInvocation({
    ffmpeg: '/usr/bin/ffmpeg',
    input: '/srv/mirune/archive/server1/2026/11/1.ts',
    outDir: '/var/lib/mirune/hls/abc',
  });

  it('入力は -iの1か所だけで、出力はセッションのディレクトリの中の名前だけを使う', () => {
    expect(inv.command).toBe('/usr/bin/ffmpeg');
    expect(inv.cwd).toBe('/var/lib/mirune/hls/abc');
    expect(inv.args.filter((a) => a === '-i')).toHaveLength(1);
    expect(inv.args[inv.args.indexOf('-i') + 1]).toBe('/srv/mirune/archive/server1/2026/11/1.ts');
    expect(inv.args.at(-1)).toBe('index.m3u8');
    expect(inv.args[inv.args.indexOf('-hls_segment_filename') + 1]).toBe('seg_%05d.m4s');
    // マスターのプレイリスト（CODECSつき）も書かせる。iOS 27は、これがないと断片を取り込まない
    expect(inv.args[inv.args.indexOf('-master_pl_name') + 1]).toBe('master.m3u8');
  });

  it('音声のフィルターを作り直さない指定は、入力の前（-ssより前）に音声だけに付ける', () => {
    expect(inv.args).not.toContain('-reinit_filter:a');
    const { args } = hlsInvocation({
      ffmpeg: '/usr/bin/ffmpeg',
      input: '/srv/mirune/archive/server1/2026/11/1.ts',
      outDir: '/var/lib/mirune/hls/abc',
      seekSec: 1430,
      keepAudioFilters: true,
    });
    const at = args.indexOf('-reinit_filter:a');
    expect(args[at + 1]).toBe('0');
    expect(at).toBeLessThan(args.indexOf('-ss'));
  });

  it('映像は詰め替え、主音声は変換し直して欠けを無音で埋め、HEVCにhvc1の印を付け、fMP4のHLSにする', () => {
    const joined = inv.args.join(' ');
    expect(joined).toContain('-map 0:v:0 -map 0:a:0?');
    expect(joined).toContain(
      '-c:v copy -b:v 8000k -c:a aac -b:a 192k -ar 48000 -ac 2 -af aresample=async=1',
    );
    expect(inv.args).not.toContain('aac_adtstoasc');
    expect(joined).toContain('-tag:v hvc1');
    expect(joined).toContain('-f hls -hls_segment_type fmp4');
    expect(joined).toContain('-hls_segment_options movflags=+frag_discont');
  });

  it('断片は書き終えてから見せる（temp_file）', () => {
    expect(inv.args[inv.args.indexOf('-hls_flags') + 1]).toContain('temp_file');
  });

  it('字幕のESがなければ第2出力を付けない（付けるとffmpegが止まる）', () => {
    expect(inv.args).not.toContain('captions.ts');
    expect(inv.args.at(-1)).toBe('index.m3u8');
  });
});

describe('hlsInvocation（字幕と音声）', () => {
  it('字幕があれば、プレイリストのあとに字幕だけのTSの出力を足す（PTSは断片と同じ時間軸、すぐ書き出す）', () => {
    const inv = hlsInvocation({ ffmpeg: 'ffmpeg', input: '/a.ts', outDir: '/o', captions: true });
    const joined = inv.args.join(' ');
    expect(joined).toContain(
      'index.m3u8 -map 0:s:0 -c:s copy -f mpegts -mpegts_copyts 1 -muxdelay 0 -muxpreload 0 -flush_packets 1 captions.ts',
    );
    // 第1出力の -c copyは字幕に及ばない（-c:vと -c:aに分けてある）
    expect(inv.args.filter((a) => a === '-c')).toHaveLength(0);
  });

  it('番組の主音声が5.1ch：6ch・384kbpsで変換し直す', () => {
    const inv = hlsInvocation({ ffmpeg: 'ffmpeg', input: '/a.ts', outDir: '/o', audioChannels: 6 });
    expect(inv.args.join(' ')).toContain(
      '-c:a aac -b:a 384k -ar 48000 -ac 6 -af aresample=async=1',
    );
  });

  it('副音声（別のES）：-mapで選び、ステレオに変換し直す', () => {
    const inv = hlsInvocation({
      ffmpeg: 'ffmpeg',
      input: '/a.ts',
      outDir: '/o',
      audio: { index: 1 },
    });
    const joined = inv.args.join(' ');
    expect(joined).toContain(
      '-map 0:v:0 -map 0:a:1? -c:v copy -b:v 8000k -c:a aac -b:a 192k -ar 48000 -ac 2 -af aresample=async=1',
    );
    expect(inv.args).not.toContain('-dual_mono_mode');
  });

  it('二か国語の副（dual monoの右）：復号器にdual_mono_modeを渡してAACに変換し直す。ADTSの詰め替えはしない', () => {
    const inv = hlsInvocation({
      ffmpeg: 'ffmpeg',
      input: '/a.ts',
      outDir: '/o',
      audio: { index: 0, dualMono: 'sub' },
    });
    const joined = inv.args.join(' ');
    expect(inv.args.indexOf('-dual_mono_mode')).toBeLessThan(inv.args.indexOf('-i'));
    expect(inv.args[inv.args.indexOf('-dual_mono_mode') + 1]).toBe('sub');
    expect(joined).toContain(
      '-c:v copy -b:v 8000k -c:a aac -b:a 192k -ar 48000 -ac 2 -af aresample=async=1 -tag:v hvc1',
    );
    expect(inv.args).not.toContain('aac_adtstoasc');
  });
});

describe('hlsInvocation（途中から）', () => {
  it('seekSecが0より大きければ、入力の前に -ssを置く。音声も映像と同じ位置（キーフレーム）から始める', () => {
    const inv = hlsInvocation({ ffmpeg: 'ffmpeg', input: '/a.ts', outDir: '/o', seekSec: 905.5 });
    const ss = inv.args.indexOf('-ss');
    expect(inv.args[ss + 1]).toBe('905.500');
    expect(ss).toBeLessThan(inv.args.indexOf('-i'));
    expect(inv.args.indexOf('-noaccurate_seek')).toBeLessThan(inv.args.indexOf('-i'));
    const none = hlsInvocation({ ffmpeg: 'ffmpeg', input: '/a.ts', outDir: '/o' });
    expect(none.args).not.toContain('-ss');
    expect(none.args).not.toContain('-noaccurate_seek');
  });
});
