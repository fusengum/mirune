/**
 * 設定の目次。
 *
 * 区画の並びと、「詳しい設定」を開いておく条件を、画面から切り離して持つ。副作用なし。
 *
 * @see docs/design/settings-rethink.md §4.1
 * @module
 */
import { ACCESS_TITLE } from './access-messages';
import { LICENSES_TITLE } from './license-messages';
import { UPDATE_TITLE } from './release-messages';
import { TELOP_TITLE } from './telop-messages';
import { TRANSCRIPT_TITLE } from './transcript-messages';
import { VIEWERS_SETTINGS_TITLE } from './viewer-messages';

/** 目次の先頭の項目「概要」の名前 */
export const OVERVIEW_TITLE = '概要';
/** 折りたたむ項目の見出し「詳しい設定」 */
export const DETAIL_TITLE = '詳しい設定';
/** 設定の各画面の「設定に戻る」の名前 */
export const SETTINGS_BACK_LABEL = '設定';
/** 目次のナビゲーションの読み上げ名 */
export const SETTINGS_NAV_LABEL = '設定の項目';

/** 目次の項目の定義 */
interface SectionDef {
  id: string;
  label: string;
  href: string;
  /** 24x24の線画のpath（上のメニューのnav.tsと同じ描き方） */
  iconPath: string;
  /** 管理者にだけ出す項目 */
  adminOnly?: boolean;
}

/** 目次の最後の「全録のしくみ」の絵（押すと図を開くので、行き先はない） */
export const HOW_IT_WORKS_ICON_PATH = 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v6M12 7.5h.01';

/** ふだん使う項目。区画の名前が空なら見出しを出さない */
const MAIN_GROUPS: readonly { group: string; sections: readonly SectionDef[] }[] = [
  {
    group: '',
    sections: [
      {
        id: 'overview',
        label: OVERVIEW_TITLE,
        href: '/settings',
        iconPath: 'M4 4h7v7H4zM13 4h7v4h-7zM13 11h7v9h-7zM4 14h7v6H4z',
      },
    ],
  },
  {
    group: '録画',
    sections: [
      {
        id: 'recording',
        label: '全録の設定',
        href: '/settings/recording',
        iconPath:
          'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z',
      },
      {
        id: 'keep-hours',
        label: '残す時間帯',
        href: '/settings/keep-hours',
        iconPath: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 3v9l6.4 6.4',
      },
    ],
  },
  {
    group: '状態',
    sections: [
      { id: 'status', label: '全録の状態', href: '/status', iconPath: 'M3 12h4l3-8 4 16 3-8h4' },
      // 変換、CMの位置を調べる処理、残した番組のDRのコピーの状況（旧URLはnext.config.tsで移す）
      {
        id: 'processing',
        label: '処理の状況',
        href: '/settings/processing',
        iconPath: 'M6 3h12M6 21h12M7 3v4l5 5 5-5V3M7 21v-4l5-5 5 5v4',
      },
      {
        id: 'update',
        label: UPDATE_TITLE,
        href: '/settings/update',
        iconPath: 'M20 11a8 8 0 1 0-2.3 6.3M20 4v7h-7',
        adminOnly: true,
      },
    ],
  },
  {
    group: '機器と保存先',
    sections: [
      {
        id: 'machines',
        label: 'マシンとチューナー',
        href: '/settings/machines',
        iconPath:
          'M4 4h16a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM4 13h16a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1zM7 7.5h.01M7 16.5h.01',
      },
      // 保存先の容量と追加、自動削除、バックアップ、全録を解除した局のDR（放送画質）
      {
        id: 'storage',
        label: '保存先と自動削除',
        href: '/settings/storage',
        iconPath:
          'M4 6c0-1.66 3.58-3 8-3s8 1.34 8 3v12c0 1.66-3.58 3-8 3s-8-1.34-8-3zM4 6c0 1.66 3.58 3 8 3s8-1.34 8-3M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3',
      },
      {
        id: 'encoding',
        label: '変換',
        href: '/settings/encoding',
        iconPath: 'M4 8h15M15 4l4 4-4 4M20 16H5M9 12l-4 4 4 4',
      },
    ],
  },
  {
    group: 'そのほか',
    sections: [
      {
        id: 'notify',
        label: '通知',
        href: '/settings/notify',
        iconPath: 'M6 16v-5a6 6 0 0 1 12 0v5l2 2H4zM10 21h4',
      },
      // ユーザーの追加・削除と管理者の指定（管理者にだけ出す。docs/design/users.md §20）。
      // 名前・PIN・再生と表示は、右上のユーザーのメニューの「個人設定」（`/user`）にある（docs/design/users.md §21）
      {
        id: 'users',
        label: VIEWERS_SETTINGS_TITLE,
        href: '/settings/users',
        iconPath: 'M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM4 20a8 8 0 0 1 16 0',
        adminOnly: true,
      },
    ],
  },
];

/** 「詳しい設定」にたたむ項目（docs/design/settings-rethink.md §4.1） */
const DETAIL_SECTIONS: readonly SectionDef[] = [
  {
    id: 'rules',
    label: '番組ごとのルール',
    href: '/settings/rules',
    iconPath: 'M4 7h10M18 7h2M4 17h2M10 17h10M16 5v4M8 15v4',
  },
  // 透かしロゴのデータを局ごとに作る画面（docs/design/cm-detection.md §9の1）
  {
    id: 'cm-skip',
    label: 'CMスキップ',
    href: '/settings/cm-skip',
    iconPath: 'M5 5v14l10-7zM19 5v14',
  },
  // 字幕を取り出すジャンルを選ぶ画面（docs/design/caption-search.md §2.6）
  {
    id: 'caption-search',
    label: '字幕検索',
    href: '/settings/caption-search',
    iconPath:
      'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM7 12h4M13 12h4M7 15.5h2M12 15.5h5',
  },
  // 番組の音声を文字にして検索で探せるようにする画面（docs/design/transcript-search.md §7.12）
  {
    id: 'transcripts',
    label: TRANSCRIPT_TITLE,
    href: '/settings/transcripts',
    iconPath:
      'M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM6 11a6 6 0 0 0 12 0M12 17v4M9 21h6',
  },
  // 番組の画面に出るテロップを読み取って検索で探せるようにする画面（docs/design/transcript-search.md §8.6）。アイコンは検索の「テロップから」と同じ
  {
    id: 'telops',
    label: TELOP_TITLE,
    href: '/settings/telops',
    iconPath:
      'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM8 9h8M12 9v7',
  },
  {
    id: 'access',
    label: ACCESS_TITLE,
    href: '/settings/access',
    iconPath:
      'M6 11h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1zM8 11V8a4 4 0 0 1 8 0v3',
  },
  // Mirune自身のMITと、第三者のソフトウェアのライセンス（配布の条件の表示）
  {
    id: 'licenses',
    label: LICENSES_TITLE,
    href: '/settings/licenses',
    iconPath: 'M6 3h9l4 4v14H6zM14 3v5h5M9 13h7M9 17h7',
  },
];

/** 設定の項目の識別子 */
export type SettingsSectionId =
  | 'overview'
  | 'recording'
  | 'keep-hours'
  | 'status'
  | 'processing'
  | 'update'
  | 'notify'
  | 'users'
  | 'machines'
  | 'encoding'
  | 'rules'
  | 'cm-skip'
  | 'caption-search'
  | 'transcripts'
  | 'telops'
  | 'storage'
  | 'access'
  | 'licenses';

/** 目次の項目1つ */
export interface NavItem {
  id: string;
  label: string;
  href: string;
  iconPath: string;
  /** 今開いている項目か */
  current: boolean;
}

/** 目次の中身 */
export interface NavModel {
  groups: { group: string; items: NavItem[] }[];
  /** 折りたたむ「詳しい設定」。`open`は開いておくか */
  detail: { label: string; items: NavItem[]; open: boolean };
}

/**
 * 目次の中身を作る。今いる項目を現在の項目にし、「詳しい設定」は、その中の画面を開いているあいだ開いておく。
 *
 * @param active - 今開いている項目の識別子
 * @param admin - 管理者か。管理者以外には管理者だけの項目を出さない
 * @returns 目次の中身
 */
export function buildNavModel(active: string, admin = true): NavModel {
  const item = (s: SectionDef): NavItem => ({ ...s, current: s.id === active });
  const shown = (s: SectionDef): boolean => admin || s.adminOnly !== true;
  const detailItems = DETAIL_SECTIONS.map(item);
  return {
    groups: MAIN_GROUPS.map((g) => ({ group: g.group, items: g.sections.filter(shown).map(item) })),
    detail: {
      label: DETAIL_TITLE,
      items: detailItems,
      open: detailItems.some((i) => i.current),
    },
  };
}

/** スマホの概要の項目の一覧（目次の代わり）の1区画 */
export interface SettingsLinkGroup {
  group: string;
  links: { label: string; href: string; iconPath: string }[];
}

/**
 * スマホの概要の項目の一覧（目次の代わり）を作る。PCの目次と同じ区画と項目で、概要を除く。
 *
 * @param admin - 管理者か。管理者以外には管理者だけの項目を出さない
 * @returns 区画ごとの項目と、「詳しい設定」の項目
 */
export function allSettingsGroups(admin = true): {
  groups: SettingsLinkGroup[];
  detail: SettingsLinkGroup;
} {
  const link = ({ label, href, iconPath }: SectionDef) => ({ label, href, iconPath });
  const shown = (s: SectionDef) => s.id !== 'overview' && (admin || s.adminOnly !== true);
  return {
    groups: MAIN_GROUPS.map((g) => ({
      group: g.group,
      links: g.sections.filter(shown).map(link),
    })).filter((g) => g.links.length > 0),
    detail: { group: DETAIL_TITLE, links: DETAIL_SECTIONS.filter(shown).map(link) },
  };
}

/**
 * 項目の画面のパスを返す。
 *
 * @param id - 項目の識別子
 * @returns パス。見つからなければ`/settings`
 */
export function sectionHref(id: SettingsSectionId): string {
  const all = [...MAIN_GROUPS.flatMap((g) => g.sections), ...DETAIL_SECTIONS];
  return all.find((s) => s.id === id)?.href ?? '/settings';
}

/**
 * 目次の上から数えた項目の位置を返す（概要が0）。設定の中身の入れ替わりの向きに使う（`settings-motion.ts`）。
 *
 * @param id - 項目の識別子
 * @returns 位置。見つからなければ-1
 */
export function sectionIndex(id: string): number {
  return [...MAIN_GROUPS.flatMap((g) => g.sections), ...DETAIL_SECTIONS].findIndex(
    (s) => s.id === id,
  );
}

/**
 * 概要の「よく行う変更」の行に付ける、行き先の項目のアイコンを返す。
 *
 * @param href - 行き先のパス
 * @returns アイコンのpath。目次にない行き先ならnull
 */
export function iconPathForHref(href: string): string | null {
  const all = [...MAIN_GROUPS.flatMap((g) => g.sections), ...DETAIL_SECTIONS];
  return all.find((s) => s.href === href)?.iconPath ?? null;
}
