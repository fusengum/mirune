import { describe, expect, it } from 'vitest';
import type { DiskCandidate } from '@mirune/shared/domain';
import {
  diskConfirmMatches,
  diskConfirmTarget,
  diskFailureText,
  diskReasonText,
  diskRunText,
  diskSpecText,
} from './disk-messages';

const disk = (over: Partial<DiskCandidate> = {}): DiskCandidate => ({
  key: 'serial:wd-abc12345',
  device: '/dev/sdb',
  disk: 'sdb',
  model: 'WDC WD80EFZZ',
  serial: 'WD-ABC12345',
  sizeBytes: 8e12,
  media: 'hdd',
  virtual: false,
  transport: 'sata',
  state: 'blank',
  reason: null,
  fsType: null,
  fsUuid: null,
  ...over,
});

describe('ディスクの追加の文言', () => {
  it('一覧の行の説明は容量・種類・接続・シリアル番号の末尾4文字', () => {
    expect(diskSpecText(disk())).toMatch(/HDD・SATA・シリアル番号の末尾 2345$/);
    expect(diskSpecText(disk({ virtual: true, transport: '', serial: '' }))).toMatch(
      /仮想ディスク$/,
    );
  });

  it('確認の照合は前後の空白と大文字・小文字を区別しない。機種名がなければシリアル番号の全体', () => {
    expect(diskConfirmMatches(disk(), ' wdc wd80efzz ')).toBe(true);
    expect(diskConfirmMatches(disk(), 'WDC WD80EFZ')).toBe(false);
    expect(diskConfirmTarget(disk({ model: '' }))).toBe('WD-ABC12345');
    expect(diskConfirmMatches(disk({ model: '', serial: '' }), '')).toBe(false);
  });

  it('使用できない理由と失敗の文', () => {
    expect(diskReasonText('otherfs:ntfs')).toBe('ntfsのファイルシステムは、録画に使用できません');
    expect(diskReasonText('usb')).toContain('USB');
    expect(diskReasonText('unknown-x')).toBe('使用できない状態です');
    expect(diskFailureText('disk_not_blank')).toContain('フォーマットを中止しました');
    expect(diskFailureText(null)).toContain('ディスクを追加できませんでした');
    expect(diskRunText('work', { phase: 'formatting' })).toBe('フォーマット中…');
    expect(diskRunText('register', null)).toBe('登録中…');
  });
});
