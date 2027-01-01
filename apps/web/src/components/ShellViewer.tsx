/**
 * 画面の枠の、今のユーザーのメニュー（PCの上のメニューの右、スマホの下のタブの「その他」）。サーバーコンポーネント。
 *
 * @module
 */
import { getCurrentUser } from '../lib/current-user';
import { type ViewerInfo, loadViewers, toViewerInfo } from '../lib/viewers';
import { MoreTab } from './MoreTab';
import { ViewerMenu } from './viewers/ViewerMenu';

/**
 * 今のユーザーと、全員を読む（断片の中で読む。人の一覧は短く使い回している）。
 *
 * @returns 今のユーザー（いなければnull）と、全員
 */
async function loadShellViewers(): Promise<{
  current: ViewerInfo | null;
  all: ViewerInfo[];
}> {
  const [user, rows] = await Promise.all([getCurrentUser(), loadViewers()]);
  const all = rows.map(toViewerInfo);
  return { current: all.find((v) => v.id === user?.id) ?? null, all };
}

/** 上のメニューの右の、今のユーザー（PC） */
export async function ShellViewer({
  immersive = false,
}: {
  /** イマーシブの表示か */
  immersive?: boolean;
}) {
  const { current, all } = await loadShellViewers();
  // ユーザーが0人（最初の人を作る前）のときは出さない
  if (all.length === 0) return null;
  return <ViewerMenu current={current} viewers={all} immersive={immersive} />;
}

/** スマホの下のタブの「その他」。シートの先頭に今のユーザーの行を足す */
export async function ShellMoreTab({
  className,
  active,
  immersive = false,
}: {
  /** タブのボタンに付けるclass */
  className: string | undefined;
  /** 「その他」のタブを選択している状態か */
  active: boolean;
  /** イマーシブの表示か */
  immersive?: boolean;
}) {
  const { current, all } = await loadShellViewers();
  return (
    <MoreTab
      className={className}
      active={active}
      immersive={immersive}
      viewer={all.length === 0 ? null : { current, single: all.length === 1 }}
    />
  );
}
