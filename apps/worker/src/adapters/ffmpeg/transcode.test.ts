import { describe, expect, it } from 'vitest';
import {
  LIVE_INPUT_ARGS,
  cudaCacheEnv,
  hlsTranscodeInvocation,
  isAudioFormatFailure,
  mpegtsLiveOutputArgs,
  transcodeArgs,
  videoFilter,
  warmUpArgs,
} from './transcode';

const base = {
  encoder: 'nvenc',
  codec: 'h264',
  resolution: '1080p',
  sourceHeight: 1080,
  content: 'broadcast',
  input: { kind: 'pipe' },
} as const;

describe('videoFilter', () => {
  it('放送の1080p：インターレース解除のみ（縮小しない）', () => {
    expect(videoFilter(base)).toBe('bwdif_cuda=mode=send_field:parity=tff:deint=all');
  });

  it('放送の720p・480p：解除 → 縮小 → 画素を正方形に', () => {
    expect(videoFilter({ ...base, resolution: '720p' })).toBe(
      'bwdif_cuda=mode=send_field:parity=tff:deint=all,scale_cuda=1280:720,setsar=1',
    );
    expect(videoFilter({ ...base, resolution: '480p' })).toBe(
      'bwdif_cuda=mode=send_field:parity=tff:deint=all,scale_cuda=854:480,setsar=1',
    );
  });

  it('変換済み（プログレッシブ）は解除しない。縮小のみ', () => {
    expect(videoFilter({ ...base, content: 'converted', resolution: '720p' })).toBe(
      'scale_cuda=1280:720,setsar=1',
    );
    expect(videoFilter({ ...base, content: 'converted' })).toBe('');
  });

  it('CPUのエンコーダーはCPUのフィルターを使う', () => {
    expect(videoFilter({ ...base, encoder: 'software', resolution: '720p' })).toBe(
      'bwdif=mode=send_field:parity=tff:deint=all,scale=1280:720,setsar=1',
    );
  });
});

describe('transcodeArgs', () => {
  it('NVENC：復号もGPU、入力は標準入力、映像はh264_nvenc、音声はAACに変換し直す', () => {
    const args = transcodeArgs(base).join(' ');
    expect(args).toContain(
      '-hwaccel cuda -hwaccel_output_format cuda -probesize 2000000 -analyzeduration 1000000 -i pipe:0',
    );
    expect(args).toContain('-map 0:v:0 -map 0:a:0?');
    expect(args).toContain('-c:v h264_nvenc -profile:v high -preset p4 -tune hq');
    expect(args).toContain('-rc vbr -cq 24 -b:v 0 -maxrate 5000k -bufsize 10000k -g 120 -bf 2');
    expect(args).toContain('-c:a aac -b:a 192k -ar 48000 -ac 2');
    expect(args).not.toContain('libx264');
  });

  it('変換し直す音声は、受信の欠けで抜けた区間を無音で埋める（詰まった音声が映像より早くならないように）', () => {
    for (const audioChannels of [2, 6] as const) {
      const args = transcodeArgs({ ...base, audioChannels });
      expect(args[args.indexOf('-af') + 1]).toBe('aresample=async=1');
    }
    const dual = transcodeArgs({
      ...base,
      content: 'converted',
      audio: { index: 0, dualMono: 'main' },
    });
    expect(dual[dual.indexOf('-af') + 1]).toBe('aresample=async=1');
  });

  it('音声のフィルターを作り直さない指定は、入力の前に音声だけに付ける', () => {
    expect(transcodeArgs(base)).not.toContain('-reinit_filter:a');
    for (const input of [
      { kind: 'pipe' as const },
      { kind: 'file' as const, path: '/a.ts', seekSec: 30 },
    ]) {
      const args = transcodeArgs({ ...base, input, keepAudioFilters: true });
      const at = args.indexOf('-reinit_filter:a');
      expect(args[at + 1]).toBe('0');
      expect(at).toBeLessThan(args.indexOf('-i'));
    }
  });

  it('音声の形式の変化で止まったことを、標準エラーから見分ける（映像のフィルターの失敗は含めない）', () => {
    expect(
      isAudioFormatFailure(
        '[SWR @ 0x1] Rematrix is needed between 19 channels and stereo\n[af#0:1 @ 0x5590] Error reinitializing filters!\n',
      ),
    ).toBe(true);
    expect(
      isAudioFormatFailure(
        '[graph_0_in_0_1 @ 0x6] Changing audio frame properties on the fly is not supported.\n',
      ),
    ).toBe(true);
    expect(isAudioFormatFailure('[vf#0:0 @ 0x1] Error reinitializing filters!\n')).toBe(false);
    expect(isAudioFormatFailure('Conversion failed!')).toBe(false);
  });

  it('解像度に応じて画質の値が変わる', () => {
    expect(transcodeArgs({ ...base, resolution: '720p' }).join(' ')).toContain(
      '-cq 25 -b:v 0 -maxrate 3000k -bufsize 6000k',
    );
    expect(transcodeArgs({ ...base, resolution: '480p' }).join(' ')).toContain(
      '-cq 26 -b:v 0 -maxrate 1500k -bufsize 3000k',
    );
  });

  it('CPU（テスト・GPUのない環境）：libx264に差し替わり、GPUの引数は出ない', () => {
    const args = transcodeArgs({ ...base, encoder: 'software' }).join(' ');
    expect(args).toContain('-c:v libx264');
    expect(args).toContain('-g 120');
    expect(args).not.toContain('cuda');
    expect(args).not.toContain('nvenc');
  });

  it('ファイル入力：-ssは入力の前（フレームの精度で）。0なら付けない', () => {
    const seek = transcodeArgs({
      ...base,
      content: 'converted',
      resolution: '720p',
      input: { kind: 'file', path: '/a/b.ts', seekSec: 900 },
    });
    expect(seek.slice(seek.indexOf('-ss'), seek.indexOf('-ss') + 6)).toEqual([
      '-ss',
      '900.000',
      '-merge_pmt_versions',
      '1',
      '-i',
      '/a/b.ts',
    ]);
    const start = transcodeArgs({
      ...base,
      input: { kind: 'file', path: '/a/b.ts', seekSec: 0 },
    });
    expect(start).not.toContain('-ss');
  });
});

describe('HEVC（HEVCを再生できる端末に送る）', () => {
  const hevc = { ...base, codec: 'hevc' } as const;

  it('NVENC：hevc_nvenc、IDRで区切り、Bフレームなし（Pascal世代）、Safari用にhvc1の印。上限はH.264より低い', () => {
    const args = transcodeArgs(hevc).join(' ');
    expect(args).toContain('-c:v hevc_nvenc -profile:v main -preset p4 -tune hq');
    expect(args).toContain('-rc vbr -cq 27 -b:v 0 -maxrate 3000k -bufsize 6000k -g 120 -bf 0');
    expect(args).toContain('-forced-idr 1 -tag:v hvc1');
    expect(args).not.toContain('h264_nvenc');
  });

  it('解像度ごとの上限：1080p 3Mbps、720p 1.8Mbps、480p 0.9Mbps', () => {
    for (const [resolution, rate] of [
      ['1080p', '3000k'],
      ['720p', '1800k'],
      ['480p', '900k'],
    ] as const) {
      expect(transcodeArgs({ ...hevc, resolution }).join(' ')).toContain(`-maxrate ${rate}`);
    }
  });

  it('CPU（libx265）：上限はx265のvbv、閉じたGOP、hvc1の印', () => {
    const args = transcodeArgs({ ...hevc, encoder: 'software' }).join(' ');
    expect(args).toContain('-c:v libx265');
    expect(args).toContain('vbv-maxrate=3000:vbv-bufsize=6000:keyint=120:min-keyint=120');
    expect(args).toContain('open-gop=0');
    expect(args).toContain('-tag:v hvc1');
  });

  it('変換済みの元の解像度をH.264に変換するときは、縮小せず、GPUの復号からNVENCへ', () => {
    const args = transcodeArgs({
      ...base,
      content: 'converted',
      input: { kind: 'file', path: '/a.ts', seekSec: 0 },
    }).join(' ');
    expect(args).toContain('-hwaccel cuda');
    expect(args).not.toContain('-vf');
    expect(args).toContain('h264_nvenc');
  });
});

describe('hlsTranscodeInvocation', () => {
  const inv = hlsTranscodeInvocation({ ...base, ffmpeg: '/usr/bin/ffmpeg', outDir: '/o/abc' });

  it('fMP4のHLS：断片は2秒、プレイリストはevent、出力はセッションのディレクトリの名前のみ', () => {
    const joined = inv.args.join(' ');
    expect(inv.cwd).toBe('/o/abc');
    expect(joined).toContain('-f hls -hls_segment_type fmp4 -hls_time 2 -hls_list_size 0');
    expect(joined).toContain('-hls_playlist_type event');
    expect(joined).toContain('independent_segments+temp_file');
    expect(joined).toContain('-master_pl_name master.m3u8');
    expect(inv.args.at(-1)).toBe('index.m3u8');
  });

  it('字幕のESがあれば、プレイリストのあとに字幕だけのTSの第2出力を足す', () => {
    const withCaptions = hlsTranscodeInvocation({
      ...base,
      ffmpeg: 'ffmpeg',
      outDir: '/o',
      captions: true,
    });
    const joined = withCaptions.args.join(' ');
    expect(joined).toContain(
      'index.m3u8 -map 0:s:0 -c:s copy -f mpegts -mpegts_copyts 1 -muxdelay 0 -muxpreload 0 -flush_packets 1 captions.ts',
    );
  });

  it('放送画質：音声は常にAAC（48kHzステレオ）に変換し直す（詰め替えない。壊れたフレームをブラウザに渡さない）', () => {
    const joined = inv.args.join(' ');
    expect(joined).toContain('-c:a aac -b:a 192k -ar 48000 -ac 2');
    expect(inv.args).not.toContain('copy');
    expect(inv.args).not.toContain('aac_adtstoasc');
    // 主音声をそのまま選ぶときは、復号器に二か国語の指定を渡さない
    expect(inv.args).not.toContain('-dual_mono_mode');
    const second = hlsTranscodeInvocation({
      ...base,
      ffmpeg: 'ffmpeg',
      outDir: '/o',
      audio: { index: 1 },
    });
    expect(second.args.join(' ')).toContain('-map 0:v:0 -map 0:a:1? ');
    expect(second.args.join(' ')).toContain('-c:a aac -b:a 192k -ar 48000 -ac 2');
  });

  it('番組の主音声が5.1ch：6ch・384kbpsで変換し直す（途中のステレオも6chに上げ、形を変えない）。変換済みも同じ', () => {
    const surround = hlsTranscodeInvocation({
      ...base,
      ffmpeg: 'ffmpeg',
      outDir: '/o',
      audioChannels: 6,
    });
    expect(surround.args.join(' ')).toContain('-c:a aac -b:a 384k -ar 48000 -ac 6');
    expect(surround.args).not.toContain('aac_adtstoasc');
    const converted = hlsTranscodeInvocation({
      ...base,
      content: 'converted',
      input: { kind: 'file', path: '/a.ts', seekSec: 0 },
      ffmpeg: 'ffmpeg',
      outDir: '/o',
      audioChannels: 6,
    });
    expect(converted.args.join(' ')).toContain(
      '-c:a aac -b:a 384k -ar 48000 -ac 6 -af aresample=async=1',
    );
  });

  it('二か国語の主／副を選んだとき：dual_mono_modeを入力の前に渡して、ステレオに変換し直す（5.1chの指定より優先）', () => {
    for (const content of ['broadcast', 'converted'] as const) {
      const sub = hlsTranscodeInvocation({
        ...base,
        content,
        audioChannels: 6,
        ffmpeg: 'ffmpeg',
        outDir: '/o',
        audio: { index: 0, dualMono: 'sub' },
      });
      expect(sub.args.indexOf('-dual_mono_mode')).toBeLessThan(sub.args.indexOf('-i'));
      expect(sub.args[sub.args.indexOf('-dual_mono_mode') + 1]).toBe('sub');
      expect(sub.args.join(' ')).toContain('-c:a aac -b:a 192k -ar 48000 -ac 2');
      expect(sub.args).not.toContain('aac_adtstoasc');
    }
  });

  it('変換済みを変換するとき：音声も変換し直して、欠けを無音で埋める（詰め替えない）', () => {
    const converted = hlsTranscodeInvocation({
      ...base,
      content: 'converted',
      input: { kind: 'file', path: '/a.ts', seekSec: 0 },
      ffmpeg: 'ffmpeg',
      outDir: '/o',
      audio: { index: 1 },
    });
    expect(converted.args.join(' ')).toContain('-map 0:v:0 -map 0:a:1? ');
    expect(converted.args.join(' ')).toContain(
      '-c:a aac -b:a 192k -ar 48000 -ac 2 -af aresample=async=1',
    );
    expect(converted.args).not.toContain('aac_adtstoasc');
  });

  it('PMTからPIDが分かっていれば、順番ではなくPIDで選ぶ（始める位置で順番が変わらないように）', () => {
    const byPid = hlsTranscodeInvocation({
      ...base,
      ffmpeg: 'ffmpeg',
      outDir: '/o',
      audio: { index: 1, pid: 0x113 },
    });
    expect(byPid.args.join(' ')).toContain('-map 0:v:0 -map 0:i:0x113? ');
  });
});

describe('ライブ視聴に使い回す部品', () => {
  it('MPEG-TSの出力と、入力を待たずに立ち上げる引数を別に持つ（変換の引数は共通）', () => {
    expect(mpegtsLiveOutputArgs()).toEqual(['-f', 'mpegts', 'pipe:1']);
    expect(LIVE_INPUT_ARGS).toContain('nobuffer');
    const live = [...transcodeArgs(base), ...mpegtsLiveOutputArgs()].join(' ');
    expect(live).toContain('h264_nvenc');
    expect(live).not.toContain('-f hls');
  });
});

describe('開始を速くするための部品', () => {
  it('ウォームアップは、再生と同じCUDAのフィルターとNVENCを通す', () => {
    const joined = warmUpArgs().join(' ');
    expect(joined).toContain('-init_hw_device cuda=warm');
    expect(joined).toContain('bwdif_cuda=mode=send_field:parity=tff:deint=all');
    expect(joined).toContain('scale_cuda=1280:720');
    expect(joined).toContain('-c:v h264_nvenc');
    expect(joined).toContain('-f null -');
  });

  it('CUDAのJITキャッシュの置き場と大きさを環境変数で渡す', () => {
    expect(cudaCacheEnv('/var/lib/mirune/work/cuda-cache')).toEqual({
      CUDA_CACHE_PATH: '/var/lib/mirune/work/cuda-cache',
      CUDA_CACHE_MAXSIZE: String(1024 * 1024 * 1024),
    });
  });

  it('ffmpegのログをinfoにする（開始の内訳にInput #0とOutput #0の行を使う）。進み具合の行は出さない', () => {
    const args = transcodeArgs(base);
    expect(args.slice(0, 6)).toEqual(['-nostdin', '-y', '-hide_banner', '-nostats', '-v', 'info']);
  });
});

describe('VA-API（IntelとAMDのGPU）', () => {
  const vaapi = { ...base, encoder: 'vaapi', vaapiDevice: '/dev/dri/renderD129' } as const;

  it('放送の1080p：CPUで読んでGPUに上げ、deinterlace_vaapiで59.94fpsにする', () => {
    expect(videoFilter(vaapi)).toBe('format=nv12,hwupload,deinterlace_vaapi=rate=field');
  });

  it('放送の720p：解除 → scale_vaapi → 画素を正方形に。変換済みは解除しない', () => {
    expect(videoFilter({ ...vaapi, resolution: '720p' })).toBe(
      'format=nv12,hwupload,deinterlace_vaapi=rate=field,scale_vaapi=w=1280:h=720:format=nv12,setsar=1',
    );
    expect(videoFilter({ ...vaapi, content: 'converted', resolution: '480p' })).toBe(
      'format=nv12,hwupload,scale_vaapi=w=854:h=480:format=nv12,setsar=1',
    );
  });

  it('H.264：レンダーノードを-vaapi_deviceで渡し、h264_vaapi、VBR。GPUの復号（hwaccel）は付けない', () => {
    const args = transcodeArgs(vaapi).join(' ');
    expect(args).toContain('-vaapi_device /dev/dri/renderD129 -probesize 2000000');
    expect(args).not.toContain('-hwaccel');
    expect(args).toContain('-c:v h264_vaapi -profile:v high');
    expect(args).toContain('-rc_mode VBR -b:v 3500k -maxrate 5000k -bufsize 10000k -g 120 -bf 0');
    expect(args).not.toContain('nvenc');
  });

  it('HEVC：hevc_vaapi、Safari用にhvc1の印。ノードの指定がなければ既定のノード', () => {
    const args = transcodeArgs({ ...base, encoder: 'vaapi', codec: 'hevc' }).join(' ');
    expect(args).toContain('-vaapi_device /dev/dri/renderD128');
    expect(args).toContain('-c:v hevc_vaapi -profile:v main');
    expect(args).toContain('-tag:v hvc1');
  });
});
