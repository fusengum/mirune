/**
 * マシンの追加、チューナーの検出、保存先の確認と追加のAPIの先。
 *
 * 初期設定のAPI（`/api/setup/*`）は初期設定の完了後は受け付けないので、設定画面は専用のAPI
 * （`/api/settings/machines/*`）を使う。部品は初期設定と設定画面で共通で、どちらの画面かを`api`で受ける。
 *
 * @see docs/design/settings.md §10.6
 * @module
 */
/** APIの呼び先。`setup`は初期設定、`settings`は設定画面 */
export type MachineApi = 'setup' | 'settings';

/** 呼び先ごとのAPIのパスの先頭 */
const PREFIX: Record<MachineApi, string> = {
  setup: '/api/setup',
  settings: '/api/settings/machines',
};

/**
 * マシンの追加、チューナーの検出、保存先の確認と追加のAPIのパスを返す。
 *
 * @param api 初期設定か設定画面か
 * @returns マシン・検出・保存先・保存先の確認のパス。検出はマシンのIDから作る
 */
export const machineApiPaths = (api: MachineApi) => ({
  hosts: `${PREFIX[api]}/hosts`,
  detect: (hostId: number) => `${PREFIX[api]}/hosts/${hostId}/detect`,
  storages: `${PREFIX[api]}/storages`,
  probe: `${PREFIX[api]}/storages/probe`,
});

/**
 * 局の取り込み（設定画面のみ。初期設定のAPIにはない）のパスを返す。読むのと取り込むのは別のリクエスト。
 *
 * @param hostId 取り込み先のマシンのID
 * @returns 局を読むパスと、取り込むパス
 */
export const channelImportPaths = (hostId: number) => ({
  read: `${PREFIX.settings}/hosts/${hostId}/channels/read`,
  import: `${PREFIX.settings}/hosts/${hostId}/channels/import`,
});
