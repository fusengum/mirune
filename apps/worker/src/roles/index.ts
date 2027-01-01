/**
 * ロール名から、起動する関数への対応。
 *
 * `MIRUNE_ROLES`に挙げたロールをmain.tsがこの表で起動する。
 *
 * @see docs/design/skeleton.md §2
 * @module
 */
import type { WorkerRole } from '@mirune/shared/env';
import { startCoordinator } from './coordinator';
import { startEncoder } from './encoder';
import { startStreamer } from './streamer';
import type { RoleContext, RunningRole } from './types';

export type { RoleContext, RunningRole } from './types';

/** ロール名ごとの、起動する関数 */
export const roleStarters: Record<WorkerRole, (context: RoleContext) => Promise<RunningRole>> = {
  coordinator: startCoordinator,
  encoder: startEncoder,
  streamer: startStreamer,
};
