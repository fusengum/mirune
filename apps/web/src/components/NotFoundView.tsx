/**
 * 存在しないページと、削除済みの番組の再生のアドレスを開いたときの画面。
 *
 * @module
 */

import { AppShell } from './AppShell';
import { LinkButton } from './LinkButton';
import styles from './NotFoundView.module.css';

/** 存在しないページの見出し */
export const NOT_FOUND_TITLE = 'ページが見つかりません';
/** 存在しないページの説明の文 */
export const NOT_FOUND_TEXT = 'このページは見つかりませんでした。アドレスを確認してください。';
/** 削除済みの番組の見出し */
export const PROGRAM_NOT_FOUND_TITLE = '番組が見つかりません';
/** 削除済みの番組の説明の文 */
export const PROGRAM_NOT_FOUND_TEXT =
  'この番組は見つかりませんでした。自動で削除された可能性があります。';
/** 録画一覧へ戻るボタンの文言 */
export const NOT_FOUND_BUTTON = '録画一覧へ';

/**
 * 存在しないページと、削除済みの番組の再生のアドレスを開いたときの画面。メニューを付けて、録画一覧へ戻れるようにする
 * （自動削除があるので、控えたアドレスや履歴から到達しうる）。
 */
export function NotFoundView({
  title = NOT_FOUND_TITLE,
  text = NOT_FOUND_TEXT,
}: {
  /** 見出し */
  title?: string;
  /** 説明の文 */
  text?: string;
}) {
  return (
    <AppShell active="">
      <main className={styles.page}>
        <h1 className={styles.heading}>{title}</h1>
        <p className={styles.text}>{text}</p>
        <LinkButton href="/programs" variant="primary">
          {NOT_FOUND_BUTTON}
        </LinkButton>
      </main>
    </AppShell>
  );
}
