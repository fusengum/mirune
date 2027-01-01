import { describe, expect, it } from 'vitest';
import type { ExportFolder } from '@mirune/shared/domain';
import {
  addFailedText,
  countsText,
  existingCopyText,
  folderNote,
  folderSelectable,
  programBackupLine,
  spaceText,
  stateKey,
} from './export-messages';

/* 「録画のバックアップ」の画面の文（docs/design/export.md §8.1・§8.2） */

const folder = (over: Partial<ExportFolder> = {}): ExportFolder => ({
  dir: 'nas1',
  state: 'ok',
  marker: 'none',
  sameFs: false,
  freeBytes: 1_200_000_000_000,
  totalBytes: 4_000_000_000_000,
  targetId: null,
  ...over,
});

describe('録画のバックアップの文', () => {
  it('本数と空き容量', () => {
    expect(countsText({ done: 128, waiting: 3, failed: 1 })).toBe(
      'バックアップ済み128本・待ち3本・失敗1本',
    );
    expect(spaceText(null, null)).toBe('未測定');
    expect(spaceText(1_200_000_000_000, 4_000_000_000_000)).toMatch(/^空き.+ TB／.+ TB$/);
  });

  it('一時停止は、状態より先に出す', () => {
    expect(stateKey({ enabled: false, state: 'missing' })).toBe('paused');
    expect(stateKey({ enabled: true, state: 'full' })).toBe('full');
  });

  it('追加の確認の本数（設計の例の形）', () => {
    expect(existingCopyText('kept', 128, 410_000_000_000)).toMatch(
      /^残した番組128本（約.+ GB）をバックアップ先へコピーします。$/,
    );
    expect(existingCopyText('all', 1520, 3_900_000_000_000)).toMatch(/^録画1,520本（約/);
    expect(existingCopyText('kept', 0, 0)).toContain('ありません');
  });

  it('フォルダーの選択肢：登録済み・応答のないものは選択できない', () => {
    expect(folderSelectable(folder())).toBe(true);
    expect(folderSelectable(folder({ targetId: 1 }))).toBe(false);
    expect(folderSelectable(folder({ state: 'timeout' }))).toBe(false);
    expect(folderNote(folder({ targetId: 1 }))).toBe('登録済み');
    expect(folderNote(folder({ state: 'timeout' }))).toBe('応答がありません');
    expect(folderNote(folder({ marker: 'other' }))).toContain('別のMirune');
    expect(folderNote(folder({ sameFs: true }))).toContain('マウントされていない');
  });

  it('追加の失敗は、種類ごとに文を変える', () => {
    expect(addFailedText('export_write')).toContain('書き込めませんでした');
    expect(addFailedText('export_registered')).toContain('すでに登録');
    expect(addFailedText(null)).toContain('追加できませんでした');
  });

  it('番組の詳細の1行：バックアップ先がない・対象でなければ出さない', () => {
    expect(programBackupLine(null)).toBeNull();
    expect(programBackupLine([])).toBeNull();
    expect(programBackupLine([{ targetName: 'NAS', state: 'done' }])).toBe(
      'バックアップ済み（NAS）',
    );
    expect(
      programBackupLine([
        { targetName: 'NAS', state: 'done' },
        { targetName: '別のNAS', state: 'waiting' },
        { targetName: '3台目', state: 'failed' },
      ]),
    ).toBe(
      'バックアップ済み（NAS）　バックアップ待ち（別のNAS）　バックアップに失敗しました（3台目）',
    );
  });
});
