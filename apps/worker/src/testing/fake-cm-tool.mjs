// テスト用のCMの道具（dtvindex、chapter_exe、logoframe、join_logo_scp）。fake-cm-bin/ の同名のファイルがこれを読み込む。
// 出力の形は、workerのイメージの中の本物の道具が合成の録画に出したものと同じにしてある。呼び出しはFAKE_LOG（JSON Lines）に残す。
//
//   FAKE_CM_SIZE=640x360          dtvindex infoの大きさ
//   FAKE_CM_FRAMES=3597           dtvindex infoのフレーム数（29.97fps）
//   FAKE_CM_ORIGIN=129003         trim-planの区間のPTSの原点（timestamp_origin_pts）
//   FAKE_CM_LOGO=0-1198,2098-3596 logoframeが出すロゴの表示の区間（フレーム、両端を含む）
//   FAKE_CM_TRIM=0-1198,2098-3596 join_logo_scpが出す番組の範囲（Trim式）。空ならTrimなし
//   FAKE_CM_FAIL=<道具の名前>      その道具だけ終了コード1で終わる
//   FAKE_CM_HANG=<道具の名前>      その道具だけ、止められるまで終わらない（workerの停止の試験）。FAKE_CM_PIDにプロセスの番号を書く
//   FAKE_CM_IGNORE_TERM=1          FAKE_CM_HANGのとき、SIGTERMを無視する（SIGKILLでしか止まらない道具の代わり）
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

const tool = basename(process.argv[1] ?? '');
const argv = process.argv.slice(2);
if (process.env.FAKE_LOG)
  appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ tool, argv })}\n`);
if (process.env.FAKE_CM_FAIL === tool) {
  console.error(`error: ${tool} failed`);
  process.exit(1);
}
if (process.env.FAKE_CM_HANG === tool) {
  if (process.env.FAKE_CM_IGNORE_TERM === '1') process.on('SIGTERM', () => undefined);
  if (process.env.FAKE_CM_PID) writeFileSync(process.env.FAKE_CM_PID, String(process.pid));
  setInterval(() => undefined, 1_000);
  await new Promise(() => undefined);
}

const arg = (flag) => argv[argv.indexOf(flag) + 1];
const ranges = (text) =>
  (text ?? '')
    .split(',')
    .filter((part) => part !== '')
    .map((part) => part.split('-').map(Number));
const FRAME_PTS = 3003;
const pad = (value, width) => String(value).padStart(width);

switch (tool) {
  case 'dtvindex': {
    const [command] = argv;
    if (command === 'build') {
      writeFileSync(`${argv[1]}.dtvi`, 'DTVI');
    } else if (command === 'info') {
      const frames = Number(process.env.FAKE_CM_FRAMES ?? 3597);
      process.stdout.write(
        [
          'format_version\t1',
          'codec\tmpeg2video',
          `dimensions\t${process.env.FAKE_CM_SIZE ?? '640x360'}`,
          'time_base\t1/90000',
          'frame_rate\t30000/1001',
          `frame_count\t${frames}`,
          '',
        ].join('\n'),
      );
    } else if (command === 'trim-plan') {
      const avs = readFileSync(argv[3], 'utf8');
      const segments = [...avs.matchAll(/Trim\((\d+),(\d+)\)/g)].map((m) => [
        Number(m[1]),
        Number(m[2]),
      ]);
      const lines = [
        'DTVTRIM_PLAN\t1',
        'video_stream_index\t0',
        'audio_stream_index\t-1',
        'video_time_base\t1/90000',
        `timestamp_origin_pts\t${process.env.FAKE_CM_ORIGIN ?? 129003}`,
        `segment_count\t${segments.length}`,
        'output_frame_count\t0',
        'SEGMENTS',
        'segment\tfirst_frame\tlast_frame\tend_frame_exclusive\tframe_count\tstart_pts\tend_pts\tstart_seconds\tend_seconds',
        ...segments.map(
          ([first, last], i) =>
            `${i}\t${first}\t${last}\t${last + 1}\t${last + 1 - first}\t${first * FRAME_PTS}\t${(last + 1) * FRAME_PTS}\t0\t0`,
        ),
        'END',
        '',
      ];
      writeFileSync(arg('--plan'), lines.join('\n'));
      writeFileSync(arg('-o'), '[0:0]trim[vout]\n');
    }
    break;
  }
  case 'chapter_exe':
    writeFileSync(arg('-o'), 'CHAPTER01=00:00:00.000\nCHAPTER01NAME=1フレーム  SCPos:0 0\n');
    break;
  case 'logoframe': {
    console.error('logoframe 1.21');
    const spans = ranges(process.env.FAKE_CM_LOGO ?? '0-1198,2098-3596');
    const lines = spans.flatMap(([start, end]) => [
      `${pad(start, 6)} S 0 ALL ${pad(start, 6)} ${pad(start, 6)}`,
      `${pad(end, 6)} E 0 ALL ${pad(end, 6)} ${pad(end, 6)}`,
    ]);
    writeFileSync(arg('-oa'), lines.length === 0 ? '' : `${lines.join('\n')}\n`);
    break;
  }
  case 'join_logo_scp': {
    const trim = ranges(process.env.FAKE_CM_TRIM ?? '0-1198,2098-3596');
    writeFileSync(arg('-o'), `${trim.map(([a, b]) => `Trim(${a},${b})`).join(' ++ ')}\n`);
    const rows = [];
    let cursor = 0;
    for (const [a, b] of trim) {
      if (a > cursor) rows.push(`${pad(cursor, 6)} ${pad(a - 1, 6)}   30   0    0 :CM`);
      rows.push(`${pad(a, 6)} ${pad(b, 6)}   40   0   40 :L`);
      cursor = b + 1;
    }
    writeFileSync(arg('-oscp'), `${rows.join('\n')}\n`);
    break;
  }
  default:
    console.error(`unknown fake tool ${tool}`);
    process.exit(2);
}
