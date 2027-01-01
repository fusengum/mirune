import { describe, expect, it } from 'vitest';
import { chapterExeArgs } from './chapter-exe';
import {
  CmOutputError,
  buildIndexArgs,
  indexPathOf,
  infoArgs,
  parseInfo,
  parseTrimPlan,
  trimPlanArgs,
} from './dtvindex';
import { joinLogoScpArgs, parseJlscp, parseTrimAvs } from './join-logo-scp';
import {
  logoMatchRate,
  logoframeArgs,
  parseLogoframeOutput,
  parseLogoframeStderr,
} from './logoframe';
import { lowPriority } from './priority';

// 出力は手で作ったもの（放送の録画からは作らない）。形はtobitti0の各リポジトリのソースとreadmeに合わせた

describe('dtvindex', () => {
  it('索引は入力の隣の<入力>.dtvi（chapter_exeとlogoframeが使い回す名前）', () => {
    expect(indexPathOf('/w/src.ts')).toBe('/w/src.ts.dtvi');
    expect(buildIndexArgs('/w/src.ts')).toEqual(['build', '/w/src.ts']);
    expect(infoArgs('/w/src.ts.dtvi')).toEqual(['info', '/w/src.ts.dtvi']);
  });

  it('trim-planは映像だけのグラフと区間の表を作る', () => {
    expect(
      trimPlanArgs({
        media: 'src.ts',
        index: 'src.ts.dtvi',
        trimAvs: 'cut.avs',
        filterGraph: 'trim.ffgraph',
        plan: 'plan.tsv',
      }),
    ).toEqual([
      'trim-plan',
      'src.ts',
      'src.ts.dtvi',
      'cut.avs',
      '-o',
      'trim.ffgraph',
      '--plan',
      'plan.tsv',
      '--video-only',
    ]);
  });

  it('infoの大きさ・フレーム数・フレームレートを読む', () => {
    const text = [
      'format_version\t1',
      'timeline_profile\tdtv-display-order-v2',
      'source_size\t3600000000',
      'stream_index\t0',
      'codec\tmpeg2video',
      'dimensions\t1440x1080',
      'field_order\ttt',
      'time_base\t1/90000',
      'frame_rate\t30000/1001',
      'start_time\t123456789',
      'duration\t161838000',
      'frame_count\t53769',
      'keyframe_count\t3600',
      '',
    ].join('\n');
    expect(parseInfo(text)).toEqual({
      width: 1440,
      height: 1080,
      frameCount: 53769,
      frameRate: { numerator: 30000, denominator: 1001 },
      timeBase: { numerator: 1, denominator: 90000 },
    });
  });

  it('infoに大きさがなければ読めない', () => {
    expect(() => parseInfo('frame_count\t10\n')).toThrow(CmOutputError);
  });

  it('plan.tsvの区間と原点を読む', () => {
    const text = [
      'DTVTRIM_PLAN\t1',
      'video_stream_index\t0',
      'audio_stream_index\t-1',
      'video_time_base\t1/90000',
      'timestamp_origin_pts\t8589930000',
      'segment_count\t2',
      'output_frame_count\t21720',
      'SEGMENTS',
      'segment\tfirst_frame\tlast_frame\tend_frame_exclusive\tframe_count\tstart_pts\tend_pts\tstart_seconds\tend_seconds',
      '0\t41\t4595\t4596\t4555\t123123\t13792779\t1.368033\t153.253100',
      '1\t6394\t23606\t23607\t17213\t19188169\t70845780\t213.201878\t787.175333',
      'END',
      '',
    ].join('\n');
    expect(parseTrimPlan(text)).toEqual({
      timeBase: { numerator: 1, denominator: 90000 },
      timestampOriginPts: 8589930000,
      segments: [
        { firstFrame: 41, lastFrame: 4595, startPts: 123123, endPts: 13792779 },
        { firstFrame: 6394, lastFrame: 23606, startPts: 19188169, endPts: 70845780 },
      ],
    });
  });

  it('plan.tsvが途中で切れていたり、数が合わなければ読めない', () => {
    const head =
      'DTVTRIM_PLAN\t1\nvideo_time_base\t1/90000\ntimestamp_origin_pts\t0\nsegment_count\t1\nSEGMENTS\nsegment\tfirst_frame\tlast_frame\tstart_pts\tend_pts\n';
    expect(() => parseTrimPlan(`${head}0\t0\t9\t0\t3003\n`)).toThrow(/END/);
    expect(() => parseTrimPlan(`${head}END\n`)).toThrow(/数が合わない/);
    expect(() => parseTrimPlan('something else\n')).toThrow(/形が違う/);
  });
});

describe('chapter_exe', () => {
  it('無音の閾値8・4フレームで、入力と出力を渡す', () => {
    expect(chapterExeArgs({ media: 'src.ts', output: 'chapter.txt' })).toEqual([
      '-v',
      'src.ts',
      '-s',
      '8',
      '-e',
      '4',
      '-o',
      'chapter.txt',
    ]);
  });
});

describe('logoframe', () => {
  it('ロゴのデータを-logoで渡し、区間を-oaに書く', () => {
    expect(logoframeArgs({ media: 'src.ts', logo: 'logo.lgd', output: 'logoframe.txt' })).toEqual([
      'src.ts',
      '-logo',
      'logo.lgd',
      '-oa',
      'logoframe.txt',
    ]);
  });

  const output = [
    '    46 S 0 BTM     46     46',
    '  4589 E 0 TOP   4589   4589',
    '  6399 S 8 ALL   6395   6401',
    ' 23502 E 0 TOP  23502  23502',
    '',
  ].join('\r\n');

  it('-oaの開始と終了の組を読む', () => {
    expect(parseLogoframeOutput(output)).toEqual([
      { startFrame: 46, endFrame: 4589, fadeIn: 0, fadeOut: 0 },
      { startFrame: 6399, endFrame: 23502, fadeIn: 8, fadeOut: 0 },
    ]);
    expect(parseLogoframeOutput('')).toEqual([]);
  });

  it('組にならない出力は読めない', () => {
    expect(() => parseLogoframeOutput('  46 S 0 ALL 46 46\n')).toThrow(/開始で終わって/);
    expect(() => parseLogoframeOutput('  46 E 0 ALL 46 46\n')).toThrow(/開始がない/);
    expect(() => parseLogoframeOutput('  46 S 0 ALL 46 46\n  50 S 0 ALL 50 50\n')).toThrow(
      /開始が続いた/,
    );
    expect(() => parseLogoframeOutput('garbage\n')).toThrow(CmOutputError);
  });

  it('一致率はロゴが映っていたフレーム ÷ 録画のフレーム数（重なりは二重に数えない）', () => {
    const spans = parseLogoframeOutput(output);
    // (4589 − 46 + 1) + (23502 − 6399 + 1) = 4544 + 17104
    expect(logoMatchRate(spans, 30000)).toBeCloseTo((4544 + 17104) / 30000, 10);
    expect(
      logoMatchRate(
        [
          { startFrame: 0, endFrame: 99, fadeIn: 0, fadeOut: 0 },
          { startFrame: 50, endFrame: 149, fadeIn: 0, fadeOut: 0 },
        ],
        300,
      ),
    ).toBeCloseTo(150 / 300, 10);
    expect(logoMatchRate([], 300)).toBe(0);
    expect(logoMatchRate(spans, 0)).toBe(0);
    // 録画の外まで伸びた区間は、録画の中だけを数える
    expect(logoMatchRate([{ startFrame: 0, endFrame: 999, fadeIn: 0, fadeOut: 0 }], 100)).toBe(1);
  });

  it('標準エラーの見出し・入力・一致率・エラーを読む', () => {
    const stderr = [
      'logoframe 1.21',
      '  Input : AviSynth=disabled, dtvindex=enabled',
      '',
      'src.ts: 1920x1080, 30000/1001 fps, 53769 frames [yuv420p]',
      'managed logo: channel=BS11 latest=v0001 /w/logo/BS11-v0001.lgd',
      'managed logo: v0001 match=83.20% threshold=10%',
      'checking  53768/53768 ended.',
      'warning:no logo found(logo2)',
      'error: something failed',
    ].join('\n');
    expect(parseLogoframeStderr(stderr)).toEqual({
      version: '1.21',
      input: { width: 1920, height: 1080, frames: 53769 },
      match: 0.832,
      problems: ['warning:no logo found(logo2)', 'error: something failed'],
    });
    expect(parseLogoframeStderr('')).toEqual({
      version: null,
      input: null,
      match: null,
      problems: [],
    });
  });
});

describe('join_logo_scp', () => {
  it('ロゴの区間と無音・場面を渡し、JLの標準のスクリプトでTrim式と構成を書く', () => {
    expect(
      joinLogoScpArgs({
        logoframe: 'logoframe.txt',
        chapter: 'chapter.txt',
        jlDir: '/usr/local/share/join_logo_scp/JL',
        script: 'JL_標準.txt',
        trimAvs: 'cut.avs',
        jlscp: 'jlscp.txt',
      }),
    ).toEqual([
      '-inlogo',
      'logoframe.txt',
      '-inscp',
      'chapter.txt',
      '-incmd',
      '/usr/local/share/join_logo_scp/JL/JL_標準.txt',
      '-o',
      'cut.avs',
      '-oscp',
      'jlscp.txt',
    ]);
  });

  it('構成の行（jlscp.txt）を読む', () => {
    const text = [
      '     0     40    1  11    0 :Nologo',
      '    41   1600   52   2   52 :L',
      '  4297   4595   10  -1   10 :Sponsor(add)',
      '  4596   5045   15   0    0 :CM',
      '  5046   5944   30   0    0',
      '',
    ].join('\r\n');
    expect(parseJlscp(text)).toEqual([
      { startFrame: 0, endFrame: 40, seconds: 1, errorFrames: 11, logoSeconds: 0, label: 'Nologo' },
      { startFrame: 41, endFrame: 1600, seconds: 52, errorFrames: 2, logoSeconds: 52, label: 'L' },
      {
        startFrame: 4297,
        endFrame: 4595,
        seconds: 10,
        errorFrames: -1,
        logoSeconds: 10,
        label: 'Sponsor(add)',
      },
      {
        startFrame: 4596,
        endFrame: 5045,
        seconds: 15,
        errorFrames: 0,
        logoSeconds: 0,
        label: 'CM',
      },
      { startFrame: 5046, endFrame: 5944, seconds: 30, errorFrames: 0, logoSeconds: 0, label: '' },
    ]);
    expect(() => parseJlscp('x y z\n')).toThrow(CmOutputError);
  });

  it('Trim式から番組の範囲を読む（コメントは除く）', () => {
    expect(parseTrimAvs('Trim(41,4595) ++ Trim(6394,23606) ++ Trim(25405,48591)\n')).toEqual([
      { firstFrame: 41, lastFrame: 4595 },
      { firstFrame: 6394, lastFrame: 23606 },
      { firstFrame: 25405, lastFrame: 48591 },
    ]);
    expect(parseTrimAvs('# Trim(0,1)\n/* Trim(2,3) */ trim( 10 , 20 ) // Trim(4,5)\n')).toEqual([
      { firstFrame: 10, lastFrame: 20 },
    ]);
    expect(parseTrimAvs('\n')).toEqual([]);
    expect(() => parseTrimAvs('Trim(20,10)')).toThrow(/逆/);
  });
});

describe('低い優先度', () => {
  it('ioniceとniceがあれば両方で包み、なければそのまま', () => {
    expect(
      lowPriority({ ionice: '/usr/bin/ionice', nice: '/usr/bin/nice' }, 'logoframe', ['a']),
    ).toEqual({
      command: '/usr/bin/ionice',
      args: ['-c3', '/usr/bin/nice', '-n', '19', 'logoframe', 'a'],
    });
    expect(lowPriority({ ionice: null, nice: '/usr/bin/nice' }, 'logoframe', ['a'])).toEqual({
      command: '/usr/bin/nice',
      args: ['-n', '19', 'logoframe', 'a'],
    });
    expect(lowPriority({ ionice: null, nice: null }, 'logoframe', ['a'])).toEqual({
      command: 'logoframe',
      args: ['a'],
    });
  });

  it('ロゴ作り（interactive）は、番組ごとの検出より上、変換・視聴より下の優先度', () => {
    expect(
      lowPriority(
        { ionice: '/usr/bin/ionice', nice: '/usr/bin/nice', level: 'interactive' },
        'ffmpeg',
        ['a'],
      ),
    ).toEqual({
      command: '/usr/bin/ionice',
      args: ['-c2', '-n7', '/usr/bin/nice', '-n', '10', 'ffmpeg', 'a'],
    });
  });
});
