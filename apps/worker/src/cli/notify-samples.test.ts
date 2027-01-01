import { describe, expect, it } from 'vitest';
import { notificationTitle, testableNotificationKinds } from '@mirune/shared/domain';
import { TEST_MESSAGE_PREFIX, TEST_TITLE_PREFIX, sampleNotification } from './notify-samples';

const NOW = new Date('2026-11-10T03:00:00Z');

/** 内部用語（docs/design/ui-wording.md §3）。通知の本文にも出さない */
const INTERNAL =
  /\bring\b|\bTS\b|HEVC|mirakc|EPG|セッション|ストリーム|キュー|ジョブ|recorder|TEI|\bCC|パケット|乱れ|受信の誤り|データの欠け/i;

describe('notify-testの見本', () => {
  it.each(testableNotificationKinds)(
    '%s：本物と同じ作りの本文で、ですます調の文末と内部用語なし',
    (kind) => {
      const sample = sampleNotification(kind, NOW);
      expect(sample.message.endsWith('。')).toBe(true);
      expect(sample.message).not.toMatch(INTERNAL);
      expect(notificationTitle(kind)).not.toBe(kind);
    },
  );

  it('重さ（severity）は本物の通知と同じ', () => {
    expect(sampleNotification('signal_errors').severity).toBe('warning');
    expect(sampleNotification('convert_failed').severity).toBe('error');
    expect(sampleNotification('overwrite_risk').severity).toBe('warning');
    expect(sampleNotification('fallback_copy_missed').severity).toBe('warning');
    expect(sampleNotification('fallback_copy_failed').severity).toBe('error');
    expect(sampleNotification('dr_store_risk').severity).toBe('warning');
    expect(sampleNotification('dr_store_missed').severity).toBe('warning');
    expect(sampleNotification('dr_store_failed').severity).toBe('error');
    expect(sampleNotification('recording_lag').severity).toBe('warning');
    expect(sampleNotification('low_space').severity).toBe('warning');
    expect(sampleNotification('low_space_shortfall').severity).toBe('error');
    expect(sampleNotification('recording_recovered').severity).toBe('info');
    expect(sampleNotification('host_down').severity).toBe('error');
    expect(sampleNotification('host_recovered').severity).toBe('info');
    expect(sampleNotification('export_target_missing').severity).toBe('warning');
    expect(sampleNotification('export_target_recovered').severity).toBe('info');
    expect(sampleNotification('export_target_full').severity).toBe('warning');
    expect(sampleNotification('export_files_lost').severity).toBe('warning');
    expect(sampleNotification('export_failed').severity).toBe('error');
  });

  it('文面は本物と同じ関数の出力（例：映像の乱れ、容量不足、マシンの停止・復帰）', () => {
    expect(sampleNotification('signal_errors', NOW).message).toBe(
      '11/9（月）のサンプル局で、エラーが多い番組が3本ありました。' +
        'いちばん多かったのは「サンプル番組」で、エラー（電波の弱さなど）4500、ドロップ1800でした（1分あたり53）。' +
        '再生すると、映像がブロック状に崩れたり、音が途切れたりする場合があります。' +
        'アンテナ、分配器、受信の設定を確認してください。',
    );
    expect(sampleNotification('low_space').message).toContain(
      '保存先の空き容量が8.0%（80.0GB）になり、しきい値の10% を下回りました。',
    );
    expect(sampleNotification('host_down').message).toContain(
      '「サンプルのマシン」が応答しなくなってから',
    );
    expect(sampleNotification('host_recovered').message).toContain(
      '「サンプルのマシン」が応答するようになりました。',
    );
  });

  it('テストと分かる断りがある', () => {
    expect(TEST_TITLE_PREFIX).toBe('【テスト】');
    expect(TEST_MESSAGE_PREFIX).toContain('実際の出来事ではありません');
  });
});
