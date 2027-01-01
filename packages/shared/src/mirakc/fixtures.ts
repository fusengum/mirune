/**
 * テストで使うmirakcのスナップショットの例（配置パターンごと）。
 *
 * テストの素材なので、アドレスは文書用の`192.0.2.x`を使う。
 *
 * @module
 */
import type {
  MirakcSnapshot,
  SnapshotChannel,
  SnapshotHost,
  SnapshotStorage,
  SnapshotTuner,
} from './snapshot';

const storage: SnapshotStorage = {
  id: 1,
  name: 'ring-hdd',
  kind: 'ring',
  path: '/srv/mirune/ring/hdd0',
  enabled: true,
};

let nextId = 1;
const channel = (
  fields: Pick<SnapshotChannel, 'networkId' | 'serviceId' | 'name' | 'type' | 'channel'> &
    Partial<SnapshotChannel>,
): SnapshotChannel => {
  const id = nextId++;
  return {
    id,
    mirakcServiceId: fields.networkId * 100000 + fields.serviceId,
    transportGroup: `${fields.type}${fields.channel}`,
    sortOrder: id,
    timeshiftEnabled: true,
    ringDays: 2,
    ringStorageId: storage.id,
    measuredGbPerHour: null,
    ...fields,
  };
};

const local: SnapshotHost = {
  id: 1,
  name: 'local',
  kind: 'local',
  baseUrl: null,
  yieldToOthers: false,
  upstreamDecoded: false,
};
const tunerPc: SnapshotHost = {
  id: 2,
  name: 'tuner-pc',
  kind: 'mirakc',
  baseUrl: 'http://192.0.2.10:40772/',
  yieldToOthers: false,
  upstreamDecoded: false,
};
const mirakurun: SnapshotHost = {
  id: 3,
  name: 'bs-pc',
  kind: 'mirakurun',
  baseUrl: 'http://192.0.2.20:40772',
  yieldToOthers: false,
  upstreamDecoded: false,
};

const tuner = (
  fields: Pick<SnapshotTuner, 'id' | 'hostId' | 'name' | 'band' | 'role'> & Partial<SnapshotTuner>,
): SnapshotTuner => ({
  command: null,
  sortOrder: fields.id,
  ...fields,
});

const recdvb = (device: number) => `recdvb --dev ${device} {{{channel}}} {{{duration}}} -`;

const gr = () => [
  channel({ networkId: 32736, serviceId: 1024, name: 'NHK総合', type: 'GR', channel: '27' }),
  channel({ networkId: 32738, serviceId: 1040, name: '日テレ', type: 'GR', channel: '25' }),
  channel({
    networkId: 32742,
    serviceId: 1056,
    name: 'テレ朝',
    type: 'GR',
    channel: '24',
    timeshiftEnabled: false,
  }),
];

const bs = () => [
  channel({ networkId: 4, serviceId: 101, name: 'NHK BS', type: 'BS', channel: 'BS15_0' }),
  channel({
    networkId: 4,
    serviceId: 103,
    name: 'NHK BSプレミアム',
    type: 'BS',
    channel: 'BS15_0',
  }),
];

const options = { remoteTunerPriority: 0, upstreamDecoded: false };

/**
 * パターン1：一体構成。チューナーは録画サーバー自身
 *
 * @returns スナップショット
 */
export const pattern1 = (): MirakcSnapshot => ({
  hosts: [local],
  storages: [storage],
  channels: gr(),
  tuners: [
    tuner({ id: 1, hostId: 1, name: 'pt3-t1', band: 'gr', role: 'timeshift', command: recdvb(1) }),
    tuner({ id: 2, hostId: 1, name: 'pt3-t2', band: 'gr', role: 'timeshift', command: recdvb(2) }),
    tuner({ id: 3, hostId: 1, name: 'pt3-t3', band: 'gr', role: 'reserve', command: recdvb(3) }),
    tuner({ id: 4, hostId: 1, name: 'pt3-t4', band: 'gr', role: 'unused', command: recdvb(4) }),
  ],
  options: { ...options },
});

/**
 * パターン2：チューナーPCは配信だけ。全録も予約・視聴も録画サーバーのmirakcがそこから取る
 *
 * @returns スナップショット
 */
export const pattern2 = (): MirakcSnapshot => ({
  hosts: [tunerPc],
  storages: [storage],
  channels: gr(),
  tuners: [
    tuner({ id: 1, hostId: 2, name: 'pt3-t1', band: 'gr', role: 'timeshift' }),
    tuner({ id: 2, hostId: 2, name: 'pt3-t2', band: 'gr', role: 'timeshift' }),
    tuner({ id: 3, hostId: 2, name: 'pt3-t3', band: 'gr', role: 'reserve' }),
  ],
  options: { ...options },
});

/**
 * パターン3：予約はチューナーPC側。mirakc Aだけを生成する（BはmanagedTargetsで外れる）
 *
 * @returns スナップショット
 */
export const pattern3 = (): MirakcSnapshot => ({
  hosts: [tunerPc],
  storages: [storage],
  channels: gr(),
  tuners: [
    tuner({ id: 1, hostId: 2, name: 'pt3-t1', band: 'gr', role: 'timeshift' }),
    tuner({ id: 2, hostId: 2, name: 'pt3-t2', band: 'gr', role: 'timeshift' }),
    tuner({ id: 3, hostId: 2, name: 'pt3-t3', band: 'gr', role: 'reserve' }),
  ],
  options: { ...options },
});

/**
 * パターン6：チューナーPCが複数。ローカルのチューナーとの混在、BSの同じ電波の複数局、共用チューナー
 *
 * @returns スナップショット
 */
export const pattern6 = (): MirakcSnapshot => ({
  hosts: [local, tunerPc, mirakurun],
  storages: [storage],
  channels: [...gr(), ...bs()],
  tuners: [
    tuner({ id: 1, hostId: 1, name: 'pt3-t1', band: 'gr', role: 'timeshift', command: recdvb(1) }),
    tuner({ id: 2, hostId: 2, name: 'px-gr', band: 'any', role: 'timeshift' }),
    tuner({ id: 3, hostId: 3, name: 'px-bs', band: 'bs_cs', role: 'timeshift' }),
    tuner({ id: 4, hostId: 3, name: 'px-bs2', band: 'bs_cs', role: 'reserve' }),
  ],
  options: { ...options },
});

/**
 * 地デジのチューナー2本のうち、1本を全録（日テレだけ）、もう1本を予約・視聴（B）にする。
 * Bは全録していない局の番組情報を集める。BSの局はBのチューナーでは受けられないので、Bの設定に入らない
 *
 * @returns スナップショット
 */
export const patternSplitTuners = (): MirakcSnapshot => ({
  hosts: [local],
  storages: [storage],
  channels: [
    channel({
      networkId: 32736,
      serviceId: 1024,
      name: 'NHK総合１',
      type: 'GR',
      channel: '27',
      timeshiftEnabled: false,
    }),
    channel({
      networkId: 32736,
      serviceId: 1025,
      name: 'NHK総合２',
      type: 'GR',
      channel: '27',
      timeshiftEnabled: false,
    }),
    channel({ networkId: 32738, serviceId: 1040, name: '日テレ１', type: 'GR', channel: '25' }),
    channel({
      networkId: 32738,
      serviceId: 1041,
      name: '日テレ２',
      type: 'GR',
      channel: '25',
      timeshiftEnabled: false,
    }),
    channel({
      networkId: 32742,
      serviceId: 1064,
      name: 'テレビ朝日',
      type: 'GR',
      channel: '24',
      timeshiftEnabled: false,
    }),
    ...bs().map((c) => ({ ...c, timeshiftEnabled: false })),
  ],
  tuners: [
    tuner({ id: 1, hostId: 1, name: 'pt3-t1', band: 'gr', role: 'timeshift', command: recdvb(1) }),
    tuner({ id: 2, hostId: 1, name: 'pt3-t3', band: 'gr', role: 'reserve', command: recdvb(3) }),
  ],
  options: { ...options },
});

/**
 * 録画サーバーのPT3（地デジ）を全録に、マシン側で復号するネットワーク越しのMirakurun（地デジ・BS・CS）を予約・視聴に使う
 *
 * @returns スナップショット
 */
export const patternRemoteDecoded = (): MirakcSnapshot => ({
  hosts: [
    local,
    {
      id: 4,
      name: 'remote',
      kind: 'mirakurun',
      baseUrl: 'http://192.0.2.30:40772',
      yieldToOthers: false,
      upstreamDecoded: true,
    },
  ],
  storages: [storage],
  channels: [...gr(), ...bs().map((c) => ({ ...c, timeshiftEnabled: false }))],
  tuners: [
    tuner({ id: 1, hostId: 1, name: 'pt3-t1', band: 'gr', role: 'timeshift', command: recdvb(1) }),
    tuner({ id: 2, hostId: 1, name: 'pt3-t2', band: 'gr', role: 'timeshift', command: recdvb(2) }),
    tuner({ id: 3, hostId: 4, name: 'T1', band: 'any', role: 'reserve' }),
  ],
  options: { ...options },
});
