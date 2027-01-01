import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CARD_READER_REQUEST,
  CARD_READER_RESULT,
  checkCardReader,
  parseCardReaderResult,
} from './card-reader';

const RESULT = (id: string, extra = '') =>
  `id=${id}\nat=1\ntool=1\nconfigured=1\nreaders=1\nreader=Fake Reader 00 00\ncard=present\n${extra}`;

describe('parseCardReaderResult', () => {
  it('結果の形に読み、カードを識別できる値は持たない', () => {
    const parsed = parseCardReaderResult(RESULT('a1'), 'a1');
    expect(parsed).toEqual({
      kind: 'check-card-reader',
      configured: true,
      readerCount: 1,
      readerNames: ['Fake Reader 00 00'],
      card: 'present',
    });
    expect(Object.keys(parsed ?? {}).sort()).toEqual([
      'card',
      'configured',
      'kind',
      'readerCount',
      'readerNames',
    ]);
  });

  it('idが違う結果、道具が使えなかった結果、読めない値はnull', () => {
    expect(parseCardReaderResult(RESULT('a1'), 'b2')).toBeNull();
    expect(parseCardReaderResult(RESULT('a1').replace('tool=1', 'tool=0'), 'a1')).toBeNull();
    expect(parseCardReaderResult(RESULT('a1').replace('card=present', 'card=x'), 'a1')).toBeNull();
    expect(parseCardReaderResult(RESULT('a1').replace('readers=1', 'readers=-2'), 'a1')).toBeNull();
  });

  it('前の版の行（remote、remote-state、remote-ready）があっても、結果に入れない', () => {
    const parsed = parseCardReaderResult(
      RESULT('a1', 'remote=192.0.2.10\nremote-state=attached\nremote-ready=1\n'),
      'a1',
    );
    expect(parsed).not.toHaveProperty('remote');
    expect(parsed).not.toHaveProperty('remoteReady');
  });

  it('デバイスを渡していない結果（configured=0）も読む', () => {
    const parsed = parseCardReaderResult(
      'id=a1\nat=1\ntool=1\nconfigured=0\nreaders=0\ncard=none\n',
      'a1',
    );
    expect(parsed).toMatchObject({
      configured: false,
      readerCount: 0,
      readerNames: [],
      card: 'none',
    });
  });
});

describe('checkCardReader', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mirune-card-check-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const deps = () => ({ mirakcStateDir: dir, now: () => new Date() });

  /** 要求のファイルを見て、結果を置く作り物のentrypoint */
  function fakeEntrypoint(make: (id: string) => string) {
    const timer = setInterval(() => {
      const request = join(dir, CARD_READER_REQUEST);
      if (!existsSync(request)) return;
      const id = /^id=(.+)$/m.exec(readFileSync(request, 'utf8'))?.[1];
      rmSync(request);
      if (id === undefined) return;
      // 本物のentrypointと同じく、別名で書いてから名前を変える
      writeFileSync(join(dir, '.result.tmp'), make(id));
      renameSync(join(dir, '.result.tmp'), join(dir, CARD_READER_RESULT));
    }, 10);
    return () => {
      clearInterval(timer);
    };
  }

  it('要求を置き、同じidの結果を読む。結果は片づける', async () => {
    const stop = fakeEntrypoint((id) => RESULT(id));
    try {
      const result = await checkCardReader(deps(), { pollMs: 10, timeoutMs: 3000 });
      expect(result.card).toBe('present');
      expect(existsSync(join(dir, CARD_READER_RESULT))).toBe(false);
    } finally {
      stop();
    }
  });

  it('前の結果が残っていても読み違えない', async () => {
    writeFileSync(join(dir, CARD_READER_RESULT), RESULT('old'));
    const stop = fakeEntrypoint((id) => RESULT(id).replace('card=present', 'card=absent'));
    try {
      const result = await checkCardReader(deps(), { pollMs: 10, timeoutMs: 3000 });
      expect(result.card).toBe('absent');
    } finally {
      stop();
    }
  });

  it('応答がなければ失敗にし、要求を取り下げる', async () => {
    await expect(checkCardReader(deps(), { pollMs: 10, timeoutMs: 100 })).rejects.toThrow(
      '録画の仕組みが応答しない',
    );
    expect(existsSync(join(dir, CARD_READER_REQUEST))).toBe(false);
  });

  it('状態ディレクトリがなければ失敗にする', async () => {
    await expect(checkCardReader({ now: () => new Date() })).rejects.toThrow();
  });

  it('確かめる道具が使えなかった結果は失敗にする', async () => {
    const stop = fakeEntrypoint((id) => RESULT(id).replace('tool=1', 'tool=0'));
    try {
      await expect(checkCardReader(deps(), { pollMs: 10, timeoutMs: 3000 })).rejects.toThrow(
        '確かめられなかった',
      );
    } finally {
      stop();
    }
  });
});
