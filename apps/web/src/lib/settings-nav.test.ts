import { describe, expect, it } from 'vitest';
import {
  HOW_IT_WORKS_ICON_PATH,
  allSettingsGroups,
  buildNavModel,
  iconPathForHref,
} from './settings-nav';

describe('設定の目次', () => {
  it('概要、録画、状態、機器と保存先、そのほかの順で、概要には区画の見出しがない', () => {
    const { groups } = buildNavModel('overview');
    expect(groups.map((g) => g.group)).toEqual(['', '録画', '状態', '機器と保存先', 'そのほか']);
    expect(groups.map((g) => g.items.map((i) => i.label))).toEqual([
      ['概要'],
      ['全録の設定', '残す時間帯'],
      ['全録の状態', '処理の状況', 'Miruneの更新'],
      ['マシンとチューナー', '保存先と自動削除', '変換'],
      ['通知', 'ユーザーの管理'],
    ]);
  });

  it('標準ユーザーには「ユーザーの管理」を出さない。ユーザーごとの設定は設定の目次にない（右上のユーザーのメニューへ移した）', () => {
    const labels = (admin: boolean) =>
      buildNavModel('overview', admin).groups.flatMap((g) => g.items.map((i) => i.label));
    expect(labels(true)).toContain('ユーザーの管理');
    expect(labels(false)).not.toContain('ユーザーの管理');
    expect(labels(true)).toContain('Miruneの更新');
    expect(labels(false)).not.toContain('Miruneの更新');
    expect(labels(true)).not.toContain('再生と表示');
  });

  it('今いる項目に印を付け、概要の行き先は/settings', () => {
    const { groups } = buildNavModel('keep-hours');
    const current = groups.flatMap((g) => g.items).filter((i) => i.current);
    expect(current.map((i) => i.label)).toEqual(['残す時間帯']);
    expect(groups[0]?.items[0]?.href).toBe('/settings');
  });

  it('「全録の設定」の行き先は今のURLのまま', () => {
    const recording = buildNavModel('recording')
      .groups.flatMap((g) => g.items)
      .find((i) => i.id === 'recording');
    expect(recording).toMatchObject({ label: '全録の設定', href: '/settings/recording' });
  });

  it('「詳しい設定」は、その中の画面を開いているあいだのみ開いておく', () => {
    expect(buildNavModel('overview').detail.open).toBe(false);
    expect(buildNavModel('recording').detail.open).toBe(false);
    expect(buildNavModel('storage').detail.open).toBe(false);
    for (const id of [
      'rules',
      'cm-skip',
      'caption-search',
      'transcripts',
      'telops',
      'access',
      'licenses',
    ]) {
      const { detail } = buildNavModel(id);
      expect(detail.open).toBe(true);
      expect(detail.items.filter((i) => i.current).map((i) => i.id)).toEqual([id]);
    }
    expect(buildNavModel('overview').detail.items.map((i) => i.label)).toEqual([
      '番組ごとのルール',
      'CMスキップ',
      '字幕検索',
      '音声の文字起こし',
      'テロップの読み取り',
      'アクセス',
      'ライセンス',
    ]);
  });

  it('スマホの項目の一覧は、PCの目次と同じ区画と項目（概要を除く）', () => {
    const fromNav = buildNavModel('overview');
    const { groups, detail } = allSettingsGroups();
    expect(groups.map((g) => g.group)).toEqual(['録画', '状態', '機器と保存先', 'そのほか']);
    expect([...groups.flatMap((g) => g.links), ...detail.links].map((l) => l.href)).toEqual(
      [...fromNav.groups.flatMap((g) => g.items), ...fromNav.detail.items]
        .filter((i) => i.id !== 'overview')
        .map((i) => i.href),
    );
    expect(
      allSettingsGroups(false).groups.flatMap((g) => g.links.map((l) => l.label)),
    ).not.toContain('ユーザーの管理');
  });

  it('どの項目にも絵があり、同じ絵を2つに使わない。「よく行う変更」の行き先は項目の絵を引く', () => {
    const fromNav = buildNavModel('overview');
    const items = [...fromNav.groups.flatMap((g) => g.items), ...fromNav.detail.items];
    const paths = items.map((i) => i.iconPath);
    expect(paths.every((p) => p.length > 0)).toBe(true);
    expect(new Set([...paths, HOW_IT_WORKS_ICON_PATH]).size).toBe(paths.length + 1);
    expect(iconPathForHref('/settings/keep-hours')).toBe(
      items.find((i) => i.id === 'keep-hours')?.iconPath,
    );
    expect(iconPathForHref('/nowhere')).toBeNull();
  });
});
