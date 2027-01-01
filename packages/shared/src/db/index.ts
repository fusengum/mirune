/**
 * DBの層の入口。接続、各表の問い合わせ、スキーマ、行の型をまとめて公開する。
 *
 * @module
 */
import type { InferSelectModel } from 'drizzle-orm';
import type * as schema from './schema';

export * from './broadcast-break';
export * from './channel-import';
export * from './client';
export * from './config-revisions';
export * from './detached';
export * from './export-targets';
export * from './keep-copy';
export * from './likes';
export * from './migrate';
export * from './playable-media';
export * from './programs';
export * from './reservations';
export * from './recommend';
export * from './recommend-hidden';
export * from './recommend-snapshot';
export * from './recommend-words';
export * from './recordings';
export * from './reset';
export * from './schema';
export * from './series';
export * from './seed';
export * from './settings';
export * from './snapshot';
export * from './telop-candidates';
export * from './transcript-candidates';
export * from './user-label';
export * from './viewers';

/** channelsの1行 */
export type Channel = InferSelectModel<typeof schema.channels>;
/** encode_profilesの1行 */
export type EncodeProfile = InferSelectModel<typeof schema.encodeProfiles>;
/** programsの1行 */
export type Program = InferSelectModel<typeof schema.programs>;
/** program_mediaの1行 */
export type ProgramMedia = InferSelectModel<typeof schema.programMedia>;
/** reservationsの1行 */
export type Reservation = InferSelectModel<typeof schema.reservations>;
/** reservation_rulesの1行 */
export type ReservationRule = InferSelectModel<typeof schema.reservationRules>;
/** storagesの1行 */
export type Storage = InferSelectModel<typeof schema.storages>;
/** tunersの1行 */
export type Tuner = InferSelectModel<typeof schema.tuners>;
/** tuner_hostsの1行 */
export type TunerHost = InferSelectModel<typeof schema.tunerHosts>;
/** usersの1行 */
export type User = InferSelectModel<typeof schema.users>;
/** setup_tasksの1行 */
export type SetupTask = InferSelectModel<typeof schema.setupTasks>;
/** workersの1行 */
export type Worker = InferSelectModel<typeof schema.workers>;
