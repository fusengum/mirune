/**
 * 番組表の表（列と番組のセル）を組み立てる。副作用なし。
 *
 * @module
 */
import {
  bsMainServiceId,
  channelNumberLabel,
  describeGenres,
  displayText,
  distinctChannelNames,
} from '@mirune/shared/domain';
import { formatClock } from './format';
import {
  type GuideChannel,
  type GuideProgram,
  type GuideView,
  defaultGuideView,
  guideChannelTypes,
  guideTypeLabels,
} from './guide';
import type { GuideScope } from './guide-scope';
import {
  type GenreTone,
  type ProgramState,
  decideProgramState,
  genreTone,
  layoutColumn,
} from './guide-status';
import { hasDistinctProgramming } from './guide-sub';
import { type GuideDay, dayEnd, dayStart } from './guide-time';
import { type GuideReserveMark, guideReserveMark } from './reservation-messages';

/** 番組名の下に説明を出す、表の上での長さ（分）。これより短いセルの説明は、広げたときだけ出す */
export const DESCRIPTION_MIN_MINUTES = 60;
/** これより短いセルは「つぶれたセル」（分）。題名を1行の小さい字にし、最低限の高さを持たせる */
export const TINY_MINUTES = 15;

/** 表の番組1つ分のセル */
export interface GuideCell {
  /** 番組のID */
  programId: number;
  /** 画面に出す番組名 */
  name: string;
  /** 番組の説明。ない番組はnull */
  description: string | null;
  /** 説明をふだんから出す（セルが十分に長い）。falseなら、セルを広げたときだけ出す */
  showDescription: boolean;
  /** `5:30〜5:45`（番組そのものの時刻。日をまたいでいても切らない） */
  timeRange: string;
  /** 表の上での長さがTINY_MINUTESより短い */
  tiny: boolean;
  /** 開始の「分」2桁（セルの左上） */
  startMinute: string;
  /** 日の始まりからの分 */
  startMin: number;
  /** セルの長さ（分） */
  lengthMin: number;
  /** ジャンルの色 */
  tone: GenreTone;
  /** 主なジャンルの大分類（`アニメ・特撮`）。ジャンルのない番組はnull */
  genre: string | null;
  /** ジャンルのすべて（`アニメ・特撮 / 国内アニメ、映画 / アニメ`）。マウスを載せたときの説明 */
  genreTitle: string | null;
  /** 番組の状態 */
  state: ProgramState;
  /** 残してある（マーカー「残」）。自分が残したか、共通で残したか */
  kept: boolean;
  /** 自分が残した。共通で残しただけなら`kept`だけが`true` */
  keptMine: boolean;
  /**
   * 有効な予約の枠とマーカー。予約がなければnull
   *
   * @see docs/design/guide.md §10.3
   */
  reserve: GuideReserveMark | null;
}

/** 表の局1つ分の列 */
export interface GuideColumn {
  /** 局 */
  channel: GuideChannel;
  /** 列の見出し。丸いバッジのない局（BS・CS）が同じ名前で並ぶときのみ、3桁の番号を添えて見分ける */
  label: string;
  /** 見出しの丸いバッジに出す3桁の番号。分からない局はnull */
  number: string | null;
  /**
   * 全種類の表で、種別の変わり目の列なら、その種別の名前（「BS」「CS」）。左に区切りの線とラベルを出す。
   * 表の左端の列と、種別ごとの表はnull
   *
   * @see docs/design/guide.md §10.4
   */
  typeStart: string | null;
  /** 列の番組のセル（時刻順） */
  cells: GuideCell[];
}

/**
 * 列の見出しの名前を決める。地デジの同じ名前の局は3桁の番号（丸いバッジ）で見分けるので、名前のままにする。
 * 丸いバッジのない局（BS・CS）が同じ名前で並ぶときのみ、3桁の番号を添える（`NHK BS（102）`）。
 * 物理チャンネルのような内部の識別子は出さない。
 *
 * @param channels 表に出す局
 * @returns 局のIDから見出しの名前への対応
 */
export function channelLabels(channels: readonly GuideChannel[]): Map<number, string> {
  return distinctChannelNames(channels, (channel) =>
    channel.number === null && channel.type !== 'GR'
      ? channelNumberLabel(channel.type, null, channel.serviceId)
      : null,
  );
}

/**
 * 局ごとの列にする。番組情報のない局も列として残す（表が崩れないよう、空の列になる）。
 *
 * @param input 局、番組、種別、表示する日、現在の時刻
 * @returns 表の列（左から並べる順）
 */
export function buildGuideColumns(input: {
  channels: readonly GuideChannel[];
  programs: readonly GuideProgram[];
  type: GuideView;
  day: GuideDay;
  now: Date;
}): GuideColumn[] {
  const from = dayStart(input.day);
  const to = dayEnd(input.day);
  const byChannel = new Map<number, GuideProgram[]>();
  for (const program of input.programs) {
    const list = byChannel.get(program.channelId);
    if (list === undefined) byChannel.set(program.channelId, [program]);
    else list.push(program);
  }

  // すべては、地デジ→BS→CSの順に、それぞれ局の並びのまま
  const ofType =
    input.type === 'all'
      ? guideChannelTypes.flatMap((t) => input.channels.filter((channel) => channel.type === t))
      : input.channels.filter((channel) => channel.type === input.type);
  const labels = channelLabels(ofType);
  const columns = ofType.map((channel) => {
    const placed = layoutColumn(byChannel.get(channel.id) ?? [], from, to);
    const cells = placed.map(({ item, startMin, endMin }): GuideCell => {
      const lengthMin = endMin - startMin;
      const description = item.description?.trim() ?? '';
      const genres = describeGenres(item.genres);
      return {
        programId: item.id,
        name: displayText(item.name),
        description: description === '' ? null : displayText(description),
        showDescription: lengthMin >= DESCRIPTION_MIN_MINUTES,
        timeRange: `${formatClock(item.startAt)}〜${formatClock(item.endAt)}`,
        tiny: lengthMin < TINY_MINUTES,
        startMinute: formatClock(item.startAt).slice(3),
        startMin,
        lengthMin,
        tone: genreTone(item.genres),
        genre: genres[0]?.major ?? null,
        genreTitle: genres.length === 0 ? null : genres.map((g) => g.text).join('、'),
        state: decideProgramState({ media: item.media, startAt: item.startAt, now: input.now }),
        kept: item.kept,
        keptMine: item.keptMine,
        reserve: item.reservation == null ? null : guideReserveMark(item.reservation),
      };
    });
    return {
      channel,
      label: displayText(labels.get(channel.id) ?? channel.name),
      number: channel.number,
      typeStart: null,
      cells,
    };
  });
  // サブチャンネルは、その日に主チャンネルと違う番組を放送している時間があるときだけ出す
  // （主チャンネルは同じネットワークの、地デジはservice_idの下位3ビットを0にした局、BSは末尾を1にした局。
  // 表の対象にいなければ比べられない）
  const visible = columns.filter(({ channel }) => {
    if (!channel.isSub) return true;
    const mainServiceId =
      channel.type === 'BS'
        ? bsMainServiceId(channel.serviceId)
        : channel.serviceId - (channel.serviceId % 8);
    const main = input.channels.find(
      (c) =>
        c.type === channel.type &&
        c.networkId === channel.networkId &&
        c.serviceId === mainServiceId,
    );
    return hasDistinctProgramming(
      byChannel.get(channel.id) ?? [],
      main === undefined ? null : (byChannel.get(main.id) ?? []),
    );
  });
  return visible.map((column, index) => {
    const previous = visible[index - 1];
    return previous === undefined || previous.channel.type === column.channel.type
      ? column
      : { ...column, typeStart: guideTypeLabels[column.channel.type] };
  });
}

/**
 * `?day=...&type=...&program=...`つきの表のURLを作る。種別は、局の範囲の既定（全録の局のみは`all`、すべての局は地デジ）なら省く。
 *
 * @param input 表示する日、種別、局の範囲、選択中の番組（なければ省く）
 * @returns 表のURL
 */
export function guideHref(input: {
  day: GuideDay;
  type: GuideView;
  scope: GuideScope;
  programId?: number | null;
}): string {
  const params = new URLSearchParams({ day: input.day });
  if (input.type !== defaultGuideView(input.scope)) params.set('type', input.type);
  if (input.programId != null) {
    params.set('program', String(input.programId));
  }
  return `/guide?${params.toString()}`;
}
