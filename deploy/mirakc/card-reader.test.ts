import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTree } from './test-helpers';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'card-reader.sh');

/** 作り物のカードのATR。結果のどこにも出てはならない */
const FAKE_ATR = '3B 5F 96 00 11 22 33 44 55 66';

let root: string;
let state: string;
let usb: string;
let fakeScan: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-card-reader-'));
  state = join(root, 'state');
  usb = join(root, 'usb');
  fakeScan = join(root, 'pcsc_scan');
  mkdirSync(state, { recursive: true });
  mkdirSync(usb, { recursive: true });
});

afterEach(() => {
  removeTree(root);
});

/** 作り物のpcsc_scan。本物と同じ形（読み手の一覧、カードの状態、ATRの行）を出す。出力の本文を引数のファイルから読む */
function setScanOutput(...outputs: string[]) {
  // 呼ばれるたびに、次の出力に進む（最後の出力は繰り返す）
  outputs.forEach((text, i) => {
    writeFileSync(join(root, `scan-${i + 1}.txt`), text);
  });
  writeFileSync(
    fakeScan,
    `#!/bin/sh
n=$(cat "${root}/count" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" >"${root}/count"
f="${root}/scan-$n.txt"
[ -f "$f" ] || f="${root}/scan-${outputs.length}.txt"
cat "$f"
`,
  );
  chmodSync(fakeScan, 0o755);
}

const scanCount = () =>
  Number(existsSync(join(root, 'count')) ? readFileSync(join(root, 'count'), 'utf8') : 0);

const NO_READER =
  "Using reader plug'n play mechanism\nScanning present readers...\nWaiting for the first reader...\n";
/** リーダーの行の形（Identive CLOUD 2700 R）。かっこの中はリーダーの製造番号 */
const REAL_READER_LINE = (serial: string) =>
  `Identive CLOUD 2700 R Smart Card Reader [CCID Interface] (${serial}) 00 00`;
const WITH_REAL_READER = (serial: string) =>
  `Using reader plug'n play mechanism\nScanning present readers...\n0: ${REAL_READER_LINE(serial)}\n\nWed Nov 11 09:29:32 2026\n Reader 0: ${REAL_READER_LINE(serial)}\n  Event number: 0\n  Card state: Card inserted, Shared Mode, \n  ATR: ${FAKE_ATR}\n`;
const WITH_READER = (card: string) =>
  `Using reader plug'n play mechanism\nScanning present readers...\n0: Alcor Micro AU9540 00 00\n\nSat Nov 11 10:00:00 2026\n Reader 0: Alcor Micro AU9540 00 00\n  Event number: 0\n  Card state: ${card}\n${
    card.includes('Card inserted') && !card.includes('Unresponsive')
      ? `  Card inserted\n  ATR: ${FAKE_ATR}\n`
      : ''
  }`;

/** card-reader.sh を読み込み、要求を処理する。pcscdの起動し直しは作り物（回数を数える） */
function handle(id: string, env: Record<string, string> = {}) {
  writeFileSync(join(state, 'check-card-reader'), `id=${id}\n`);
  execFileSync(
    'sh',
    [
      '-c',
      `restart_pcscd() { echo x >>"${root}/restarts"; }; . "${script}"; handle_card_reader_request`,
    ],
    {
      env: {
        PATH: process.env.PATH ?? '',
        STATE_DIR: state,
        CARD_USB_DIR: usb,
        PCSC_SCAN: fakeScan,
        PCSC_SCAN_SECONDS: '1',
        ...env,
      },
      stdio: 'ignore',
    },
  );
  const text = existsSync(join(state, 'card-reader.result'))
    ? readFileSync(join(state, 'card-reader.result'), 'utf8')
    : '';
  const field = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(text)?.[1];
  return { text, field, readers: [...text.matchAll(/^reader=(.*)$/gm)].map((m) => m[1]) };
}

const restarts = () =>
  existsSync(join(root, 'restarts'))
    ? readFileSync(join(root, 'restarts'), 'utf8').split('\n').filter(Boolean).length
    : 0;

describe('card-reader.sh（カードリーダーの確認）', () => {
  it('リーダーが見え、カードが応答すれば card=present。要求は消し、ATRは結果に出さない', () => {
    setScanOutput(WITH_READER('Card inserted, '));
    const r = handle('abc-123');
    expect(r.field('id')).toBe('abc-123');
    expect(r.field('tool')).toBe('1');
    expect(r.field('configured')).toBe('1');
    expect(r.field('readers')).toBe('1');
    expect(r.readers).toEqual(['Alcor Micro AU9540']);
    expect(r.field('card')).toBe('present');
    expect(existsSync(join(state, 'check-card-reader'))).toBe(false);
    expect(r.text).not.toContain('3B');
    expect(r.text).not.toContain('ATR');
    expect(restarts()).toBe(0);
  });

  it('リーダーの行の形：リーダーの製造番号とスロットの番号は記録せず、「Shared Mode」つきの状態も応答ありとみなす', () => {
    setScanOutput(WITH_REAL_READER('55001122334455'));
    const r = handle('real-1');
    expect(r.readers).toEqual(['Identive CLOUD 2700 R Smart Card Reader [CCID Interface]']);
    expect(r.field('card')).toBe('present');
    expect(r.text).not.toContain('55001122334455');
    expect(r.text).not.toContain('ATR');
  });

  it('カードが差してなければ card=absent（pcscdは起動し直さない）', () => {
    setScanOutput(WITH_READER('Card removed, '));
    const r = handle('id1');
    expect(r.field('readers')).toBe('1');
    expect(r.field('card')).toBe('absent');
    expect(restarts()).toBe(0);
  });

  it('差してあっても応答がなければ card=unresponsive', () => {
    setScanOutput(WITH_READER('Card inserted, Unresponsive card, '));
    expect(handle('id1').field('card')).toBe('unresponsive');
  });

  it('リーダーが見えないときは、pcscdを起動し直してもう一度見る。それでも見えなければ readers=0', () => {
    setScanOutput(NO_READER);
    const r = handle('id1');
    expect(r.field('readers')).toBe('0');
    expect(r.field('card')).toBe('none');
    expect(r.readers).toEqual([]);
    expect(restarts()).toBe(1);
    expect(scanCount()).toBe(2);
  });

  it('起動し直したあとにリーダーが見えれば、その結果を返す（後から挿したリーダー）', () => {
    setScanOutput(NO_READER, WITH_READER('Card inserted, '));
    const r = handle('id1');
    expect(r.field('readers')).toBe('1');
    expect(r.field('card')).toBe('present');
    expect(restarts()).toBe(1);
  });

  it('デバイスの置き場がなければ configured=0（確かめない）', () => {
    setScanOutput(WITH_READER('Card inserted, '));
    const r = handle('id1', { CARD_USB_DIR: join(root, 'none') });
    expect(r.field('configured')).toBe('0');
    expect(r.field('readers')).toBe('0');
    expect(scanCount()).toBe(0);
  });

  it('pcsc_scan がなければ tool=0', () => {
    const r = handle('id1', { PCSC_SCAN: join(root, 'missing') });
    expect(r.field('tool')).toBe('0');
  });

  it('pcscdを持たない構成（PCSCD=0）は configured=0 を返す', () => {
    setScanOutput(WITH_READER('Card inserted, '));
    const r = handle('id1', { PCSCD: '0' });
    expect(r.field('configured')).toBe('0');
    expect(scanCount()).toBe(0);
  });

  it('id に使えない文字がある要求は、何もせず消す', () => {
    setScanOutput(WITH_READER('Card inserted, '));
    const r = handle('a;b c');
    expect(r.text).toBe('');
    expect(existsSync(join(state, 'check-card-reader'))).toBe(false);
  });

  it('LAN越しのカードリーダーの行は出さない（設定が残っていても）', () => {
    setScanOutput(WITH_READER('Card inserted, '));
    writeFileSync(join(state, 'card-remote.conf'), 'address=192.0.2.10\n');
    writeFileSync(join(state, 'card-usbip.ready'), '');
    const r = handle('r1');
    expect(r.field('remote')).toBeUndefined();
    expect(r.field('remote-state')).toBeUndefined();
    expect(r.field('remote-ready')).toBeUndefined();
  });
});
