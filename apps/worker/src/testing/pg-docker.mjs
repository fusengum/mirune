// テスト用：pg_dump・pg_restoreを、postgres:16のイメージの中のものに差し替える。
// postgresql-clientがない環境（macOSなど）でも動くよう、本物のコマンドをdocker runで動かす。
//   pg_dump --file=PATH …  → コンテナの標準出力をPATHに書く
//   pg_restore … PATH      → PATHをコンテナの標準入力に渡す（最後の引数がファイル）
// 接続先は環境変数（PGHOST、PGPORT、PGUSER、PGPASSWORD、PGDATABASE）から。ホストのポートに出ているPostgresへ
// host.docker.internal経由でつなぐ。
// 環境変数MIRUNE_TEST_PG_BINDIRがあれば、dockerを使わず、その置き場の本物のpg_dump・pg_restoreをそのまま動かす
// （CI：dockerが使えない入れ物にpostgresql-clientを入れて、servicesのPostgresにつなぐ）。
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { join } from 'node:path';

const [tool, ...args] = process.argv.slice(2);

const bindir = process.env.MIRUNE_TEST_PG_BINDIR;
if (bindir !== undefined && bindir !== '') {
  const direct = spawn(join(bindir, tool), args, { stdio: 'inherit' });
  direct.on('error', (error) => {
    console.error(error);
    process.exitCode = 127;
  });
  direct.on('close', (code) => {
    process.exitCode ??= code ?? 1;
  });
} else {
  runInDocker();
}

function runInDocker() {
  let outFile = null;
  let inFile = null;
  const rest = [];
  for (const [index, arg] of args.entries()) {
    if (arg.startsWith('--file=')) outFile = arg.slice('--file='.length);
    else if (tool === 'pg_restore' && index === args.length - 1 && !arg.startsWith('-'))
      inFile = arg;
    else rest.push(arg);
  }

  const env = process.env;
  const docker = spawn(
    'docker',
    [
      'run',
      '--rm',
      '-i',
      '--add-host=host.docker.internal:host-gateway',
      '-e',
      'PGHOST=host.docker.internal',
      ...['PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE'].flatMap((name) =>
        env[name] === undefined ? [] : ['-e', `${name}=${env[name]}`],
      ),
      'postgres:16',
      tool,
      ...rest,
    ],
    {
      stdio: [
        inFile === null ? 'ignore' : 'pipe',
        outFile === null ? 'inherit' : 'pipe',
        'inherit',
      ],
    },
  );
  if (inFile !== null) createReadStream(inFile).pipe(docker.stdin);
  if (outFile !== null) docker.stdout.pipe(createWriteStream(outFile));
  docker.on('close', (code) => {
    process.exitCode = code ?? 1;
  });
}
