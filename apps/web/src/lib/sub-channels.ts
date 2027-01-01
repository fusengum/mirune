/**
 * サブチャンネル（地デジの3桁の番号の末尾が1でない局。例：日テレ２042）を、同じ電波の主チャンネルの下にまとめる。
 *
 * 番組表と同じく既定では折りたたむ。BS・CSと、番号の分からない局は主チャンネルとして扱う。
 *
 * @module
 */

/** サブチャンネルのまとめの対象になる局の最小の形 */
export interface SubGroupable {
  id: number;
  /** 同じ電波（トランスポートストリーム）を示すキー。同じ値の局が主とサブになる */
  transportGroup: string;
  /** サブチャンネルか */
  isSub: boolean;
}

/** 主チャンネル1つと、その下のサブチャンネル */
export interface ChannelGroup<T extends SubGroupable> {
  main: T;
  subs: T[];
}

/**
 * 並び順のまま、サブチャンネルを直前の同じ電波の主チャンネルに付ける。付け先がなければ主チャンネルとして出す
 *
 * @param channels 並び順どおりの局
 * @returns 主チャンネルごとのグループ（並び順は主チャンネルの順）
 */
export function groupSubChannels<T extends SubGroupable>(
  channels: readonly T[],
): ChannelGroup<T>[] {
  const groups: ChannelGroup<T>[] = [];
  const lastMainOf = new Map<string, ChannelGroup<T>>();
  for (const channel of channels) {
    const parent = channel.isSub ? lastMainOf.get(channel.transportGroup) : undefined;
    if (parent !== undefined) {
      parent.subs.push(channel);
      continue;
    }
    const group = { main: channel, subs: [] };
    groups.push(group);
    lastMainOf.set(channel.transportGroup, group);
  }
  return groups;
}

/**
 * サブチャンネルを開くボタンのラベル
 *
 * @param count 隠れているサブチャンネルの数
 * @returns ラベルの文字列
 */
export const subChannelsLabel = (count: number) => `サブチャンネルを表示（${count}）`;
/**
 * サブチャンネルを閉じるボタンのラベル
 *
 * @param count 表示しているサブチャンネルの数
 * @returns ラベルの文字列
 */
export const subChannelsOpenLabel = (count: number) => `サブチャンネルを隠す（${count}）`;
