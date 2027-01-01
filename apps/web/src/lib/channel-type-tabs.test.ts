import { describe, expect, it } from 'vitest';
import {
  type ChannelType,
  type ChannelTypeMark,
  CHANNEL_TYPE_LABELS,
  MARK_ANNOUNCE,
  availableTypes,
  firstAlertType,
  parseChannelType,
  pickType,
  recordingCountText,
  statusHref,
  tabAriaLabel,
  typeMark,
  typeMarks,
} from './channel-type-tabs';

const ch = (type: ChannelType, over: Partial<Parameters<typeof typeMark>[0][number]> = {}) => ({
  type,
  timeshiftEnabled: true,
  recording: true,
  signalToday: null as unknown,
  ...over,
});

describe('種類の選び方', () => {
  it('局がある種類だけ、地デジ→BS→CSの順で出す', () => {
    expect(availableTypes([ch('CS'), ch('GR'), ch('CS')])).toEqual(['GR', 'CS']);
    expect(availableTypes([])).toEqual([]);
  });

  it('typeの指定を読む。存在しない値はnull', () => {
    expect(parseChannelType('BS')).toBe('BS');
    expect(parseChannelType('XX')).toBeNull();
    expect(parseChannelType(undefined)).toBeNull();
    expect(parseChannelType(['GR'])).toBeNull();
  });

  it('指定が局のある種類ならそれを選ぶ', () => {
    expect(pickType(['GR', 'BS'], 'BS')).toBe('BS');
  });

  it('指定がない、局のない種類、存在しない値なら、異常のある最初の種類。なければ最初の種類', () => {
    const marks = new Map<ChannelType, ChannelTypeMark | null>([
      ['GR', null],
      ['BS', 'warn'],
      ['CS', 'danger'],
    ]);
    expect(pickType(['GR', 'BS', 'CS'], null, marks)).toBe('BS');
    expect(pickType(['GR', 'BS'], 'CS', marks)).toBe('BS');
    expect(pickType(['GR', 'BS', 'CS'], parseChannelType('zz'))).toBe('GR');
    expect(pickType(['BS', 'CS'], null)).toBe('BS');
    expect(pickType([], 'GR')).toBeNull();
  });
});

describe('タブの印', () => {
  it('止まっている局があれば赤。全録しない局は数えない', () => {
    expect(typeMark([ch('GR', { recording: false })])).toBe('danger');
    expect(typeMark([ch('GR', { recording: false, timeshiftEnabled: false })])).toBeNull();
  });

  it('エラーがあれば注意。両方なら赤を優先', () => {
    const disturbed = ch('GR', { signalToday: { programs: 1 } });
    expect(typeMark([disturbed])).toBe('warn');
    expect(typeMark([disturbed, ch('GR', { recording: false })])).toBe('danger');
    expect(typeMark([ch('GR')])).toBeNull();
  });

  it('種類ごとに集める', () => {
    const marks = typeMarks([ch('GR'), ch('BS', { recording: false }), ch('CS')]);
    expect(marks.get('GR')).toBeNull();
    expect(marks.get('BS')).toBe('danger');
    expect(firstAlertType([ch('GR'), ch('BS', { recording: false })])).toBe('BS');
    expect(firstAlertType([ch('GR')])).toBeNull();
  });
});

describe('タブの文字', () => {
  it('全録の局の数', () => {
    expect(recordingCountText(2)).toBe('全録2局');
    expect(recordingCountText(0)).toBe('全録なし');
  });

  it('読み上げに印の文を足す', () => {
    expect(tabAriaLabel('地デジ', '全録2局', null)).toBe(
      `地デジ${String.fromCharCode(0x3000)}全録2局`,
    );
    expect(tabAriaLabel('BS', null, 'danger')).toBe('BS（録画が止まっている局があります）');
    expect(tabAriaLabel('CS', null, 'warn')).toContain('ドロップかエラーがある局があります');
  });

  it('行き先と内部用語', () => {
    expect(statusHref('CS')).toBe('/status?type=CS');
    expect(statusHref(null)).toBe('/status');
    const all = [
      ...Object.values(CHANNEL_TYPE_LABELS),
      ...Object.values(MARK_ANNOUNCE),
      recordingCountText(1),
    ].join('');
    expect(all).not.toMatch(/ring|TS|HEVC|mirakc/);
  });
});
