/**
 * スマホのホームの上のバー。
 *
 * @module
 */

import Link from 'next/link';
import { AppIcon } from './AppIcon';
import { StatusBell } from './StatusBell';

/** スマホのホームの上の細いバー。共通のヘッダーはスマホでは隠れるので、名前と全録の状態のアイコンだけをここに置く */
export function HomeTopBar() {
  return (
    <div className="-mb-2 flex items-center justify-between px-4 pc:hidden">
      <Link
        href="/"
        className="inline-flex items-center gap-2 text-[length:var(--text-brand)] font-bold text-text! no-underline"
      >
        <AppIcon className="size-[1.5em] flex-none" />
        Mirune
      </Link>
      <StatusBell />
    </div>
  );
}
