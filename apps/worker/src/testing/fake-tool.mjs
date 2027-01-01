// テスト用のtsreplace・nvencc・ffmpeg・ffprobe。fake-bin/ の同名のファイルがこれを読み込む。
// どの道具かは起動されたファイル名で決まる。呼び出しはFAKE_LOG（JSON Lines）に残す。
//
//   FAKE_TSREPLACE=ok|fail|fail-late|fail-batch|hang   fail-batchは一括（-e）だけ失敗する。hangは一括で、終わらずに待ち続ける
//                                       （変換の取り消しのテスト。子のプロセスも1つ起こす。FAKE_PID_FILEに、自分と子のpidを1行ずつ書く）
//   FAKE_IGNORE_TERM=1                  hangのとき、SIGTERMを無視する（SIGKILLでしか止まらない道具の代わり）
//   FAKE_TSREPLACE_KEEP_TEI=1           出力にTEIのパケットを残す
//   FAKE_FFPROBE_SRC / FAKE_FFPROBE_OUT ffprobeのJSON（ファイル名src.ts / out.tsごと。直接読みでは head.ts / tail.ts）
//   FAKE_FFMPEG_THUMB_FAIL=1            サムネイルを作らず失敗する
//   FAKE_STDERR_NOISE=1                 tsreplace・nvenccがNVEncCの「CHECKPTS: Not implmented yet!」を標準エラーに出す（終了コードは0）
//   FAKE_ENCODER_READ_FAIL=avsw         NVEncCの引数に --avswがあると、元の映像の読み取りで止まる（受信エラーの塊をavswが読めない）。
//                                       本物と同じく、理由の行（failed to send packet…、Error in reader、Break in task）のあとに統計の行が続き、終了コード1。
//                                       --avswがない（avhw）と通る
//   FAKE_ENCODER_READ_FAIL=avhw         逆に、--avswがない（avhw、既定）と、元の映像の読み取りで止まる（NVDECが読めない録画）。
//                                       理由の行はavcuvidの警告とError in reader / Break in task（avsw固有の行はない）。--avswがあると通る
//   FAKE_ENCODER_GPU_LOST=1             GPUを見失った状態（デバイスの許可が消えた）を真似る。NVEncCがcuInitで止まり、終了コード1。
//                                       理由の行のあとに統計の行が続く
//   FAKE_FFMPEG_ERRORS=3                全編デコードでエラーを3行出す
//   FAKE_LOGO_LINES_FILE=<path>         mirakc-arib collect-logosが、起動してすぐ、このファイルのJSONLを標準出力に出す
//                                       （実物は入力のTSを読みながら周回のたびに出す。ここでは起動直後に1回）。
//                                       そのあとは標準入力が終わるまで読み続け、終わったら終了コード0（実物と同じ。ライブ入力では終わらない）
//   FAKE_LOGO_EXIT=<code>               標準入力が終わったときの終了コード（既定0）
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

const tool = basename(process.argv[1] ?? '');
const argv = process.argv.slice(2);
if (process.env.FAKE_LOG) {
  appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ tool, argv })}\n`);
}

if (process.env.FAKE_STDERR_NOISE === '1' && (tool === 'tsreplace' || tool === 'nvencc')) {
  console.error('CHECKPTS: Not implmented yet!');
}

const arg = (flag) => argv[argv.indexOf(flag) + 1];

/** NVEncCの引数（tsreplaceの一括では -eの後ろ）の読み方がFAKE_ENCODER_READ_FAILと同じなら、読み取りで止まる */
function failIfReadStops() {
  if (process.env.FAKE_ENCODER_GPU_LOST === '1') {
    console.error('NVEncC (x64) 9.40 (fake)');
    console.error('Error: cuInit error:0x64 (CUDA_ERROR_NO_DEVICE).');
    console.error('Error: failed to initialize the CUDA device.');
    for (let i = 1; i <= 8; i += 1)
      console.error(`[stats] ${i * 100} frames: 500.00 fps, 2451 kb/s`);
    process.exit(1);
  }
  const mode = process.env.FAKE_ENCODER_READ_FAIL;
  const software = argv.includes('--avsw');
  if (mode === 'avsw' && software) {
    console.error('avsw: corrupt packet in video: Invalid data found when processing input.');
    console.error('[mpeg2video @ 0x1] slice below image (109 >= 68)');
    console.error(
      'avsw: failed to send packet to video decoder: Invalid data found when processing input.',
    );
  } else if (mode === 'avhw' && !software) {
    console.error('avcuvid: corrupt packet in video');
  } else {
    return;
  }
  console.error('INPUT: Error in reader: undefined behavior..');
  console.error('Break in task INPUT: undefined behavior..');
  for (let i = 1; i <= 8; i += 1) console.error(`[stats] ${i * 100} frames: 500.00 fps, 2451 kb/s`);
  process.exit(1);
}

/** 入力のTSを、映像のstream_typeをHEVC（0x24）にして書く。TEIのパケットは落とす（tsreplaceと同じ） */
function replaceVideo(input, output) {
  const data = readFileSync(input);
  const keep = process.env.FAKE_TSREPLACE_KEEP_TEI === '1';
  const out = [];
  for (let i = 0; i + 188 <= data.length; i += 188) {
    const packet = Buffer.from(data.subarray(i, i + 188));
    const pid = ((packet[1] & 0x1f) << 8) | packet[2];
    if ((packet[1] & 0x80) !== 0 && !keep) continue;
    if (pid !== 0 && (packet[1] & 0x40) !== 0 && packet[5] === 0x02) {
      // PMT：stream_type 0x02を0x24に（CRCは見ない）
      const infoLength = ((packet[15] & 0x0f) << 8) | packet[16];
      for (
        let p = 17 + infoLength;
        p + 5 <= 188 && packet[p] !== 0;
        p += 5 + (((packet[p + 3] & 0x0f) << 8) | packet[p + 4])
      ) {
        if (packet[p] === 0x02) packet[p] = 0x24;
      }
    }
    out.push(packet);
  }
  writeFileSync(output, Buffer.concat(out));
}

/**
 * 終わらずに待ち続ける。tsreplaceがエンコーダー（子のプロセス）を起こして待つ様子を真似る。
 * テストの実行が途中で打ち切られて片づけが走らなくても残り続けないよう、自分も子もHANG_MSで終わる
 */
const HANG_MS = 120_000;

function hang() {
  if (process.env.FAKE_IGNORE_TERM === '1') process.on('SIGTERM', () => undefined);
  const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${HANG_MS})`], {
    stdio: 'ignore',
  });
  if (process.env.FAKE_PID_FILE) {
    appendFileSync(process.env.FAKE_PID_FILE, `${process.pid}\n${child.pid}\n`);
  }
  console.error('[1.0%] 100 frames: 10.00 fps, remain 0:10:00');
  setTimeout(() => process.exit(1), HANG_MS);
}

switch (tool) {
  case 'mirakc-arib': {
    if (argv[0] === '--version') {
      console.log('mirakc-arib 0.24.40 (fake)');
      break;
    }
    if (argv[0] !== 'collect-logos') {
      console.error(`mirakc-arib（fake）：未対応のサブコマンド${argv[0]}`);
      process.exit(2);
    }
    if (process.env.FAKE_LOGO_LINES_FILE) {
      process.stdout.write(readFileSync(process.env.FAKE_LOGO_LINES_FILE));
    }
    process.stdin.resume();
    process.stdin.on('end', () => {
      process.exit(Number(process.env.FAKE_LOGO_EXIT ?? 0));
    });
    break;
  }
  case 'tsreplace': {
    if (argv[0] === '--version') {
      console.log('tsreplace 0.22 (fake)');
      break;
    }
    const mode = process.env.FAKE_TSREPLACE ?? 'ok';
    const batch = argv.includes('-e');
    if (mode === 'fail' || (mode === 'fail-batch' && batch)) {
      console.error('tsreplace: エンコーダーが失敗した（fake）');
      process.exit(1);
    }
    if (mode === 'hang') {
      hang();
      break;
    }
    if (mode === 'fail-late') {
      // 入力を最後まで読んでから、エンコーダーの失敗で落ちる（流し込みの検査が、全体を見たあとの形）
      readFileSync(arg('-i'));
      console.error('tsreplace: エンコーダーが途中で落ちた（fake）');
      process.exit(1);
    }
    if (batch) failIfReadStops();
    // 一括（-e）のとき、エンコーダーの進み具合の行（長さが分からない入力なので割合は付かない）
    if (batch && process.env.FAKE_BATCH_PROGRESS_LINE) {
      console.error(process.env.FAKE_BATCH_PROGRESS_LINE);
    }
    replaceVideo(arg('-i'), arg('-o'));
    break;
  }
  case 'nvencc': {
    if (argv[0] === '--version') {
      console.log('NVEncC (x64) 9.40 (fake)');
      break;
    }
    failIfReadStops();
    // 2段階の1段目：映像だけのファイル
    writeFileSync(arg('-o'), Buffer.from('fake hevc'));
    console.error('[50.0%] 100 frames: 500.00 fps');
    break;
  }
  case 'ffprobe': {
    const file = argv[argv.length - 1] ?? '';
    const key = `FAKE_FFPROBE_${basename(file)
      .replace(/\.\w+$/, '')
      .toUpperCase()}`;
    const json = process.env[key];
    if (json === undefined) {
      console.error(`ffprobe（fake）：${key}がない`);
      process.exit(1);
    }
    console.log(json);
    break;
  }
  case 'ffmpeg': {
    if (argv[0] === '-version') {
      console.log('ffmpeg version fake');
      break;
    }
    if (argv.includes('null')) {
      for (let i = 0; i < Number(process.env.FAKE_FFMPEG_ERRORS ?? 0); i += 1) {
        console.error('[hevc] fake decode error');
      }
      break;
    }
    if (process.env.FAKE_FFMPEG_THUMB_FAIL === '1') {
      console.error('ffmpeg（fake）：サムネイルを作れない');
      process.exit(1);
    }
    writeFileSync(argv[argv.length - 1], Buffer.from('fake jpeg'));
    break;
  }
  default:
    console.error(`未知の道具: ${tool}`);
    process.exit(2);
}
