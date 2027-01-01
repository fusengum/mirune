import { describe, expect, it } from 'vitest';
import {
  bandFromTypes,
  isCustomCommandEnvFlag,
  isDetectedDevicePath,
  isDetectedTunerCommand,
  isValidTunerCommand,
  isValidTunerName,
  localTunerCommand,
  revertTunerCommand,
  withLnbPower,
} from './tuner-command';

describe('withLnbPower', () => {
  it('検出したチューナーの形にだけ--lnbを付ける', () => {
    const detected = localTunerCommand('/dev/px4video2');
    expect(withLnbPower(detected, true)).toBe(
      'mirune-tune --lnb /dev/px4video2 {{{channel_type}}} {{{channel}}}',
    );
    expect(withLnbPower(detected, false)).toBe(detected);
    const custom = 'recpt1 --device /dev/px4video2 {{{channel}}} - -';
    expect(withLnbPower(custom, true)).toBe(custom);
  });
});

describe('検査', () => {
  it('チューナーの名前は英数字と記号のみ', () => {
    expect(isValidTunerName('pt3-t1')).toBe(true);
    expect(isValidTunerName('t 1')).toBe(false);
    expect(isValidTunerName('')).toBe(false);
    expect(isValidTunerName('チューナー')).toBe(false);
  });
  it('受信コマンドは {{{channel}}} を含み、改行を含まない', () => {
    expect(isValidTunerCommand('recdvb --dev 1 {{{channel}}} {{{duration}}} -')).toBe(true);
    expect(isValidTunerCommand('recdvb --dev 1')).toBe(false);
    expect(isValidTunerCommand('recdvb {{{channel}}}\nrm -rf /')).toBe(false);
  });
  it('Mirakurunのtypesから受信できる放送を決める', () => {
    expect(bandFromTypes(['GR'])).toBe('gr');
    expect(bandFromTypes(['BS', 'CS'])).toBe('bs_cs');
    expect(bandFromTypes(['GR', 'BS', 'CS'])).toBe('any');
    expect(bandFromTypes(['SKY'])).toBeNull();
  });
});

describe('isCustomCommandEnvFlag', () => {
  it('1・yes・true・onで許す。それ以外と未指定は許さない', () => {
    for (const value of ['1', 'yes', 'YES', ' true ', 'on'])
      expect(isCustomCommandEnvFlag(value)).toBe(true);
    for (const value of ['', 'no', '0', 'false', 'off', undefined]) {
      expect(isCustomCommandEnvFlag(value)).toBe(false);
    }
  });
});

describe('mirune-tuneの形（検出したチューナー）', () => {
  it('検出したデバイスから作る受信コマンドは、検出の形で、{{{channel}}}を含む', () => {
    for (const device of [
      '/dev/dvb/adapter0/frontend0',
      '/dev/pt3video2',
      '/dev/pxmlt8video7',
      '/dev/px4video0',
    ]) {
      expect(isDetectedTunerCommand(localTunerCommand(device))).toBe(true);
      expect(isValidTunerCommand(localTunerCommand(device))).toBe(true);
      expect(isDetectedDevicePath(device)).toBe(true);
    }
    expect(localTunerCommand('/dev/pt3video2')).toBe(
      'mirune-tune /dev/pt3video2 {{{channel_type}}} {{{channel}}}',
    );
  });

  it('isDetectedTunerCommand：一字でも違うもの、決まった形でないデバイスは断る', () => {
    for (const command of [
      'mirune-tune /dev/dvb/adapter0/frontend0 {{{channel_type}}} {{{channel}}} ; id',
      'mirune-tune /dev/dvb/adapter0/frontend0 {{{channel}}} {{{channel_type}}}',
      'mirune-tune /dev/../etc/passwd {{{channel_type}}} {{{channel}}}',
      'mirune-tune /dev/dvb/adapterx/frontend0 {{{channel_type}}} {{{channel}}}',
      'mirune-tune /tmp/pt3video0 {{{channel_type}}} {{{channel}}}',
      'mirune-tune  /dev/pt3video0 {{{channel_type}}} {{{channel}}}',
      'recdvb --dev 1 {{{channel}}} {{{duration}}} -',
    ])
      expect(isDetectedTunerCommand(command)).toBe(false);
  });

  it('revertTunerCommand：マイグレーションが書き換えた型は移行前の形に戻し、それ以外はnull', () => {
    expect(
      revertTunerCommand(
        'mirune-tune /dev/dvb/adapter3/frontend0 {{{channel_type}}} {{{channel}}}',
      ),
    ).toBe('recdvb --dev 3 {{{channel}}} {{{duration}}} -');
    expect(
      revertTunerCommand('mirune-tune /dev/pxmlt8video5 {{{channel_type}}} {{{channel}}}'),
    ).toBe('recpt1 --device /dev/pxmlt8video5 {{{channel}}} {{{duration}}} -');
    expect(revertTunerCommand('mirune-tune /dev/pt3video0 {{{channel_type}}} {{{channel}}}')).toBe(
      'recpt1 --device /dev/pt3video0 {{{channel}}} {{{duration}}} -',
    );
    expect(
      revertTunerCommand(
        'mirune-tune /dev/dvb/adapter0/frontend1 {{{channel_type}}} {{{channel}}}',
      ),
    ).toBeNull();
    expect(
      revertTunerCommand('mirune-tune /dev/pxs1urvideo0 {{{channel_type}}} {{{channel}}}'),
    ).toBeNull();
    expect(revertTunerCommand('recdvb --dev 3 {{{channel}}} {{{duration}}} -')).toBeNull();
  });
});
