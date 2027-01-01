/**
 * 検索の局の選択肢を作る（副作用なし）。
 *
 * 同じ放送網の同じ名前の局（サブチャンネル。テレビ朝日の051・052・053、NHK BSの101・102）は、選択肢を1つにまとめる。
 * 選ぶと、まとめた局のすべての番組を探す（`conditionClauses`のsameStation）。
 * まとめても同じ名前が残るとき（別の放送網の同じ名前の局）は、3桁の番号を添えて見分ける。内部の識別子は出さない。
 *
 * @module
 */
import { channelNumberLabel, distinctChannelNames } from '@mirune/shared/domain';

/** 選択肢の元になる、局1つ */
export interface SearchChannelRow {
  id: number;
  name: string;
  type: 'GR' | 'BS' | 'CS';
  networkId: number;
  serviceId: number;
  /** リモコンのキーの番号（3桁の番号の元）。ないときはnull */
  remoteControlKeyId: number | null;
}

/** 検索の局の選択肢 */
export interface SearchChannel {
  /** 選択肢の値（まとめた局のうち、番号がいちばん小さい局＝主チャンネル） */
  id: number;
  /** 選択肢の名前 */
  name: string;
  /** 放送の種類（選択肢を「地デジ」「BS」「CS」でまとめるのに使う） */
  type: SearchChannelRow['type'];
  /** まとめた局のすべてのid（URLに古いサブチャンネルのidが残っていても、同じ選択肢を選んだ形にする） */
  ids: number[];
}

/** 放送の種類でまとめた選択肢 */
export interface SearchChannelGroup {
  type: SearchChannelRow['type'];
  channels: SearchChannel[];
}

/**
 * 選択肢を放送の種類でまとめる（地デジ、BS、CSの順。中は元の並びのまま）。局が多いと、
 * 1列に並べた選択肢から探しにくいため。種類が1つのみのときも1組で返す（区切りを出すかは呼ぶ側が決める）
 *
 * @param channels - 選択肢
 * @returns 放送の種類ごとの選択肢。選択肢のない種類は含めない
 */
export function groupSearchChannels(channels: readonly SearchChannel[]): SearchChannelGroup[] {
  const order: readonly SearchChannelRow['type'][] = ['GR', 'BS', 'CS'];
  return order
    .map((type) => ({ type, channels: channels.filter((channel) => channel.type === type) }))
    .filter((group) => group.channels.length > 0);
}

/**
 * 局を選択肢にまとめる。サブチャンネルは1つにし、同じ名前が残れば番号を添える。
 *
 * @param rows - 局の一覧
 * @returns 選択肢。並びは、まとめた局の最初の1つの位置
 */
export function mergeSearchChannels(rows: readonly SearchChannelRow[]): SearchChannel[] {
  const groups = new Map<string, SearchChannelRow[]>();
  for (const row of rows) {
    const key = `${row.networkId}:${row.name}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [row]);
    else group.push(row);
  }
  // 並びは、まとめた局の最初の1つの位置。代表は主チャンネル（service_idがいちばん小さい局）
  const merged = [...groups.values()].map((group) => {
    const main = group.reduce((a, b) => (b.serviceId < a.serviceId ? b : a));
    return { main, ids: group.map((row) => row.id) };
  });
  const names = distinctChannelNames(
    merged.map(({ main }) => main),
    (row) => channelNumberLabel(row.type, row.remoteControlKeyId, row.serviceId),
  );
  return merged.map(({ main, ids }) => ({
    id: main.id,
    name: names.get(main.id) ?? main.name,
    type: main.type,
    ids,
  }));
}
