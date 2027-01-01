/**
 * 番組の詳細の窓（`@modal`の`/programs`配下）の外枠。
 *
 * @see docs/design/immersive-mode.md §13.2
 * @module
 */
import type { ReactNode } from 'react';
import { DetailFrame } from '../../../components/immersive/DetailFrame';
import { ReloadAsPage } from '../../../components/immersive/ReloadAsPage';
import { getDisplayMode } from '../../../lib/display-mode-server';

/**
 * 番組の詳細の窓の外枠。イマーシブのみ。
 * この階層に置くので、窓の中で同じシリーズの回へ移動しても外枠は作り直さず、中身だけ入れ替わる。
 * イマーシブでないとき（表示を切り替えたあとの戻る・進むなど）は、1枚の画面として開き直す
 */
export default async function ProgramModalLayout({
  children,
}: {
  /** 窓の中身（番組の詳細） */
  children: ReactNode;
}) {
  if ((await getDisplayMode()) !== 'immersive') return <ReloadAsPage />;
  return <DetailFrame overlay>{children}</DetailFrame>;
}
