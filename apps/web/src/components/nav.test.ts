import { describe, expect, it } from 'vitest';
import {
  USER_TAB_ICON_PATH,
  immersiveMenuItems,
  immersiveTopItems,
  isMoreItemCurrent,
  isMoreTabActive,
  moreItems,
  navItems,
  tabItems,
} from './nav';

describe('上のメニューとスマホの下のタブ', () => {
  it('PCの上のメニューは7つ', () => {
    expect(navItems.map((item) => item.label)).toEqual([
      'ホーム',
      '番組表',
      '録画一覧',
      '検索',
      '予約',
      'キャプチャ',
      '設定',
    ]);
  });

  it('スマホの下のタブは5つ（先頭の4つと、右端の今のユーザー）', () => {
    expect(tabItems.map((item) => item.label)).toEqual(['ホーム', '番組表', '録画一覧', '検索']);
    expect(USER_TAB_ICON_PATH).not.toBe('');
  });

  it('ユーザーのメニューの下の行き先は、予約・キャプチャ・設定・全録の状態', () => {
    expect(moreItems.map((item) => [item.label, item.href])).toEqual([
      ['予約', '/reservations'],
      ['キャプチャ', '/captures'],
      ['設定', '/settings'],
      ['全録の状態', '/status'],
    ]);
  });

  it('上のメニューの項目は、タブかシートのどちらかに必ずある（スマホで行けない画面を作らない）', () => {
    const all = [...tabItems, ...moreItems];
    const reachable = new Set(all.map((item) => item.href));
    for (const item of navItems) expect(reachable.has(item.href)).toBe(true);
    expect(new Set(all.map((item) => item.id)).size).toBe(all.length);
  });

  it('予約・設定（全録の状態を含む）・個人設定の画面では、右端のユーザーのタブを選んでいる印にする', () => {
    expect(isMoreTabActive('user')).toBe(true);
    expect(isMoreTabActive('reservations')).toBe(true);
    expect(isMoreTabActive('captures')).toBe(true);
    expect(isMoreTabActive('settings')).toBe(true);
    for (const id of ['home', 'guide', 'programs', 'search', '']) {
      expect(isMoreTabActive(id)).toBe(false);
    }
  });

  it('シートの行の印は、URLのパスで決める（設定の中の画面は「設定」、全録の状態は「全録の状態」）', () => {
    const [reservations, , settings, status] = moreItems;
    if (reservations === undefined || settings === undefined || status === undefined) {
      throw new Error('行がない');
    }
    expect(isMoreItemCurrent(reservations, '/reservations/rules')).toBe(true);
    expect(isMoreItemCurrent(settings, '/settings')).toBe(true);
    expect(isMoreItemCurrent(settings, '/settings/recording')).toBe(true);
    expect(isMoreItemCurrent(settings, '/status')).toBe(false);
    expect(isMoreItemCurrent(status, '/status')).toBe(true);
    expect(isMoreItemCurrent(status, '/settings')).toBe(false);
    expect(isMoreItemCurrent(settings, '/settings-old')).toBe(false);
  });

  it('イマーシブの上のメニューは3つ。外した行き先は、ユーザーのメニューに全部ある', () => {
    expect(immersiveTopItems.map((item) => item.label)).toEqual(['ホーム', '番組表', '録画一覧']);
    expect(immersiveMenuItems.map((item) => [item.label, item.href])).toEqual([
      ['予約一覧', '/reservations'],
      ['気になるキーワード', '/recommendations/keywords'],
      ['キャプチャ', '/captures'],
      ['全録の状態', '/status'],
      ['設定', '/settings'],
    ]);
    const reachable = new Set([...tabItems, ...immersiveMenuItems].map((item) => item.href));
    for (const item of navItems) expect(reachable.has(item.href)).toBe(true);
  });
});
