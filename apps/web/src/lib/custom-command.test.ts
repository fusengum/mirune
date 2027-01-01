import { describe, expect, it } from 'vitest';
import { commandsNotAllowed, decideCustomCommandPolicy } from './custom-command';
import { CUSTOM_COMMAND_NOTE, customCommandStatusText } from './custom-command-messages';

describe('decideCustomCommandPolicy', () => {
  const base = { envFlag: false, setting: false };

  it('許していなければ手入力できない', () => {
    expect(decideCustomCommandPolicy(base)).toEqual({ allowed: false, source: null });
  });

  it('インストーラーか管理コマンドで許すと手入力できる。両方なら印はインストーラー', () => {
    expect(decideCustomCommandPolicy({ ...base, envFlag: true })).toEqual({
      allowed: true,
      source: 'installer',
    });
    expect(decideCustomCommandPolicy({ ...base, setting: true })).toEqual({
      allowed: true,
      source: 'command',
    });
    expect(decideCustomCommandPolicy({ envFlag: true, setting: true }).source).toBe('installer');
  });
});

describe('commandsNotAllowed', () => {
  const existing = new Map<string, string | null>([['t1', 'legacy {{{channel}}}']]);

  it('手入力できるときは、何も断らない', () => {
    expect(
      commandsNotAllowed(
        { allowed: true },
        [{ name: 't9', command: 'anything {{{channel}}}' }],
        existing,
      ),
    ).toEqual([]);
  });

  it('できないときは、型どおりと今の値以外を断る。コマンドのない（ネットワーク越しの）行は見ない', () => {
    expect(
      commandsNotAllowed(
        { allowed: false },
        [
          { name: 't1', command: 'legacy {{{channel}}}' },
          {
            name: 't2',
            command: 'mirune-tune /dev/dvb/adapter2/frontend0 {{{channel_type}}} {{{channel}}}',
          },
          { name: 't3', command: 'other {{{channel}}}' },
          { name: 't4', command: null },
        ],
        existing,
      ),
    ).toEqual(['t3']);
  });
});

describe('案内の文', () => {
  it('ですます調で、内部の用語を出さない', () => {
    for (const text of [
      CUSTOM_COMMAND_NOTE,
      customCommandStatusText(true),
      customCommandStatusText(false),
    ]) {
      expect(text.endsWith('。')).toBe(true);
      expect(text).not.toMatch(/受信コマンド|mirakc|shell/);
    }
  });
});
