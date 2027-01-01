/**
 * 録りこぼしの確認の結果（RecordingReport）をMarkdownにする。
 *
 * 管理コマンドの出力なので、利用者向けのですます調。内部の用語はなるべく避け、根拠の列にだけ記録の場所を添える。
 *
 * @see docs/design/recording-report.md
 * @module
 */
import {
  type ClassifiedGap,
  type DelayedProgram,
  type MissingKind,
  type RecordingReport,
  causeInfo,
} from './recording-report';

const JST = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/**
 * 日本時間の`2026-11-10 04:30:00`
 *
 * @param date 時刻
 * @returns 日本時間の文字列
 */
export function formatJst(date: Date): string {
  return JST.format(date).replaceAll('/', '-');
}

/**
 * 日本時間の`2026-11-10 04:30`
 *
 * @param date 時刻
 * @returns 日本時間の文字列（分まで）
 */
export function formatJstMinute(date: Date): string {
  return formatJst(date).slice(0, 16);
}

/**
 * 時間の長さを「3.5秒」「2分10秒」「1時間5分」の形にする
 *
 * @param ms 長さ（ミリ秒）
 * @returns 文字列
 */
export function formatSpan(ms: number): string {
  if (ms < 60_000) {
    const seconds = Math.round(ms / 100) / 10;
    return `${Number.isInteger(seconds) ? seconds.toFixed(0) : seconds.toFixed(1)}秒`;
  }
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return minutes === 0 ? `${hours}時間` : `${hours}時間${minutes}分`;
  return seconds === 0 ? `${minutes}分` : `${minutes}分${seconds}秒`;
}

/**
 * 表のセルに入れられる文字列にする
 *
 * @param text セルの文字列
 * @returns `|`と改行をエスケープした文字列
 */
const cell = (text: string): string => text.replaceAll('|', '\\|').replaceAll('\n', ' ');

/**
 * Markdownの表の行を作る
 *
 * @param header 見出しの列
 * @param rows データの行
 * @returns 表の行
 */
function table(header: string[], rows: string[][]): string[] {
  return [
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`),
  ];
}

const sideLabel = (side: 'app' | 'other'): string => (side === 'app' ? 'アプリ側' : 'アプリ以外');

const missingLabel: Record<MissingKind, string> = {
  late: '変換が間に合わなかった',
  failed: '変換に失敗した',
  not_queued: '変換を積めなかった（設定の不備）',
};

const convertStatusLabel = (status: string | null): string => {
  switch (status) {
    case null:
      return '変換を始める前に上書きされた';
    case 'queued':
      return '変換待ちのまま上書きされた';
    case 'failed':
      return '変換に失敗した';
    default:
      return '変換の途中で上書きされた';
  }
};

/** {@link formatRecordingReport}の設定 */
export interface FormatOptions {
  /** 表の行数の上限（これを超えたぶんは件数だけ示す） */
  maxRows?: number;
  /** 注記の最後に足す文（変換する時間帯の設定など。DBから読んだ事実） */
  extraNotes?: string[];
}

const MAX_ROWS = 300;
const TOP_DELAYED = 10;

/**
 * 切れ目の一覧の表の行を作る
 *
 * @param gaps 切れ目
 * @param incidentOf 切れ目ごとの出来事の番号
 * @returns 表の行
 */
function gapRows(gaps: readonly ClassifiedGap[], incidentOf: Map<ClassifiedGap, number>) {
  return gaps.map((gap) => [
    String(incidentOf.get(gap) ?? ''),
    formatJst(gap.from),
    gap.station,
    formatSpan(gap.ms),
    causeInfo[gap.cause].label,
    sideLabel(gap.side),
    gap.position === 'whole'
      ? '期間の全体で記録がありません'
      : gap.position === 'start'
        ? '期間の始まりから'
        : gap.position === 'end'
          ? '期間の終わりまで記録が止まっています'
          : gap.evidence
              .map((e) => `${formatJst(e.at).slice(11)} ${e.text}（${e.ref}）`)
              .join('、'),
  ]);
}

/**
 * 遅れた番組の表の行を作る
 *
 * @param list 遅れた番組
 * @returns 表の行
 */
function delayedRows(list: readonly DelayedProgram[]): string[][] {
  return list.map((p) => [
    formatJstMinute(p.endAt),
    p.station,
    p.name,
    p.completedAt === null ? '未変換' : formatJstMinute(p.completedAt),
    formatSpan(p.elapsedMs),
  ]);
}

/**
 * 結果をMarkdownにする
 *
 * @param report 録りこぼしの確認の結果
 * @param options 表の行数の上限など
 * @returns Markdown
 */
export function formatRecordingReport(
  report: RecordingReport,
  options: FormatOptions = {},
): string {
  const maxRows = options.maxRows ?? MAX_ROWS;
  const lines: string[] = [];
  const out = (...texts: string[]) => lines.push(...texts);
  const { summary, verdict } = report;
  const appSide = report.causes.filter((c) => c.side === 'app');

  out('# 全録の録りこぼしと消えた番組の確認', '');
  out(`- 期間：${formatJst(report.from)}〜${formatJst(report.to)}（日本時間。終わりは含みません）`);
  if (report.countedUntil.getTime() < report.to.getTime()) {
    out(
      `- 数えた範囲：${formatJst(report.countedUntil)}まで（期間の終わりがまだ来ていないので、いままでを数えました）`,
    );
  }
  out(
    `- 全録の局：${report.stations.length}局${report.stations.length === 0 ? '' : `（${report.stations.map((s) => s.name).join('、')}）`}`,
  );
  out(`- 切れ目として数える長さ：${formatSpan(report.gapMs)}以上`);
  out(`- 確認した時刻：${formatJst(report.now)}`, '');

  out('## 要約', '');
  const appLine =
    appSide.length === 0
      ? ''
      : `。内訳：${appSide
          .filter((c) => c.gaps > 0)
          .map((c) => `${causeInfo[c.cause].label} ${c.incidents}回`)
          .join('、')}`;
  const problems = [
    `消えた番組${report.missing.length}本`,
    `24時間を超えて変換できた番組${report.delayed.length}本`,
    `24時間を過ぎても変換できていない番組${report.pending.length}本`,
  ];
  out(
    ...table(
      ['完了条件', '判定', '内訳'],
      [
        [
          '1. アプリ側の原因による録りこぼしが0件',
          verdict.condition1 ? '**満たしています**' : '**満たしていません**',
          `切れ目の出来事は${summary.incidents}回（局ごとに数えると${summary.gaps}件、合わせて${formatSpan(summary.totalGapMs)}）。うちアプリ側の原因は **${summary.appSideIncidents}回**（局ごとに数えると **${summary.appSideGaps}件**）${summary.appSideGaps > 0 ? appLine : ''}`,
        ],
        [
          '2. 消えた番組が0本で、すべて放送終了から24時間以内に変換',
          verdict.condition2 ? '**満たしています**' : '**満たしていません**',
          `変換の対象だった番組${summary.targetPrograms}本のうち、24時間以内に変換できた番組${summary.inTime}本。${problems.join('、')}。猶予の内（放送終了から24時間がまだ過ぎていない）で変換を待っている番組${summary.withinGrace}本、取り消した変換${report.cancelled.length}本（数えません）${summary.unknownTime > 0 ? `、完了の時刻が分からない番組${summary.unknownTime}本` : ''}`,
        ],
      ],
    ),
    '',
  );

  out('## 録りこぼしの原因別', '');
  out(
    ...table(
      ['原因', '区分', '出来事', '局ごとの切れ目', '合わせた長さ'],
      report.causes.map((c) => [
        causeInfo[c.cause].label,
        sideLabel(c.side),
        String(c.incidents),
        String(c.gaps),
        c.gaps === 0 ? '—' : formatSpan(c.totalMs),
      ]),
    ),
    '',
  );
  out('切れ目の長さの分布：', '');
  out(
    ...table(
      ['長さ', '切れ目の数'],
      report.lengths.map((b) => [b.label, String(b.gaps)]),
    ),
    '',
  );

  out('## 切れ目の一覧', '');
  if (report.gaps.length === 0) {
    out('切れ目はありませんでした。', '');
  } else {
    const incidentOf = new Map<ClassifiedGap, number>();
    report.incidents.forEach((incident, index) => {
      for (const gap of incident.gaps) incidentOf.set(gap, index + 1);
    });
    const shown = report.gaps.slice(0, maxRows);
    out(
      ...table(
        ['出来事', '始まり', '局', '長さ', '原因', '区分', '根拠'],
        gapRows(shown, incidentOf),
      ),
      '',
    );
    if (report.gaps.length > shown.length) {
      out(`ほか${report.gaps.length - shown.length}件は省きました（--jsonで全件を出せます）。`, '');
    }
  }

  out('## 消えた番組（変換が間に合わずに放送画質が消えた番組）', '');
  if (report.missing.length === 0) {
    out('ありませんでした。', '');
  } else {
    out(
      ...table(
        ['放送日時', '局', '番組名', '消えたときの状態', '分類', '区分'],
        report.missing
          .slice(0, maxRows)
          .map((p) => [
            formatJstMinute(p.startAt),
            p.station,
            p.name,
            convertStatusLabel(p.convertStatus),
            missingLabel[p.kind],
            'アプリ側',
          ]),
      ),
      '',
    );
    if (report.missing.length > maxRows) {
      out(`ほか${report.missing.length - maxRows}本は省きました（--jsonで全件を出せます）。`, '');
    }
  }

  const delayedHeader = ['放送終了', '局', '番組名', '変換の完了', '放送終了から'];
  out('## 24時間を超えて変換できた番組', '');
  if (report.delayed.length === 0) {
    out('ありませんでした。', '');
  } else {
    out(
      `全部で${report.delayed.length}本です。遅れの大きい順に${Math.min(TOP_DELAYED, report.delayed.length)}本を示します。最も遅いものは放送終了から${formatSpan(report.delayed[0]?.elapsedMs ?? 0)}かかりました。`,
      '',
    );
    out(...table(delayedHeader, delayedRows(report.delayed.slice(0, TOP_DELAYED))), '');
  }

  out('## 24時間を過ぎても変換できていない番組', '');
  if (report.pending.length === 0) {
    out('ありませんでした。', '');
  } else {
    out(
      `全部で${report.pending.length}本です（放送画質はまだ残っています）。経過の長い順に${Math.min(TOP_DELAYED, report.pending.length)}本を示します。`,
      '',
    );
    out(...table(delayedHeader, delayedRows(report.pending.slice(0, TOP_DELAYED))), '');
  }

  out('## 取り消した変換', '');
  if (report.cancelled.length === 0) {
    out('ありませんでした。', '');
  } else {
    out(
      `利用者が変換を取り消した番組が${report.cancelled.length}本ありました。利用者の操作なので、消えた番組には数えていません。`,
      '',
    );
    out(
      ...table(
        ['放送終了', '局', '番組名'],
        report.cancelled
          .slice(0, TOP_DELAYED)
          .map((p) => [formatJstMinute(p.endAt), p.station, p.name]),
      ),
      '',
    );
  }

  out('## 受信の乱れ（参考）', '');
  out(
    '放送の電波の乱れです。録画は続いているので切れ目には数えません（アプリ側の原因ではありません）。',
    '',
  );
  out(
    ...table(
      ['局', '乱れの数', 'スクランブルの数', '乱れのあった記録', '調べた記録'],
      report.disturbances.map((d) => [
        d.station,
        String(d.errors),
        String(d.scrambled),
        String(d.recordsWithErrors),
        String(d.records),
      ]),
    ),
    '',
  );

  out('## 注記', '');
  const notes = [
    '切れ目は、放送画質の記録の終わりと次の記録の始まりの差から求めています。記録の終わりは5分ごとの突き合わせで更新されるので、最大5分の遅れがあります。番組が複数の記録に分かれていること自体は、切れ目がなければ録りこぼしではありません。',
    `同じ時刻（${formatSpan(10_000)}以内）に始まる切れ目は、1つの出来事にまとめています。「局ごとの切れ目」は、局ごとに数えた件数です。`,
    '原因は、切れ目の前後2分以内の記録（設定の反映、更新、録画の仕組みの再起動、チューナーのあるマシンの応答、受信の途切れ、録画データの修復）と突き合わせて、先に当たったものに決めています。どれにも当たらない切れ目は、見逃さないように「原因不明」としてアプリ側に数えています。',
    `「${causeInfo.inconsistent_restart.label}」は、${causeInfo.inconsistent_restart.note}ため、アプリ以外に分けています。件数は上の表のとおり、別に数えています。同じ局の録画データの修復があるときは、修復のほうを原因にします。`,
    '設定の反映と更新のコマンドによる作り直しは、利用者の操作なのでアプリ以外に分けています。',
    `「${causeInfo.broadcast_break.label}」は、その局の番組情報に番組がない時間帯に入る切れ目です。放送そのものがないので、${causeInfo.broadcast_break.side === 'other' ? 'アプリ以外' : 'アプリ側'}に分けています。休止が明けてから録画が戻るまでの少しの間（前後2分以内）も含めます。番組情報がない局や、前後の番組が分からない時間帯は、休止とは見なしません。`,
    '消えた番組は、変換の対象だった番組（残す時間帯に重なる、または残した番組）のうち、放送画質がすべて上書きされ、変換済みが1本もできなかったものです。変換に失敗して放送画質が上書きされた番組も含めています。取り消した変換と、5秒未満の記録だけの番組は除いています。',
    '24時間は、放送終了から変換の完了までです。番組が複数の記録に分かれているときは、すべての記録の変換が終わった時刻で数えます。',
    'DR（放送画質）のまま残す番組は、変換を行わないため、DR（放送画質）を残す処理（保存先へのコピー）の完了を変換の完了として数えます。DR（放送画質）を残す前に上書きされた番組は、消えた番組に数えます。',
    '「変換しないと決めた理由」を記録する前の放送画質は、理由が分かりません。そのため、この機能を入れる前に放送が終わった番組は、残す時間帯の外の番組も消えた番組に数えることがあります。',
  ];
  if (report.gaps.some((g) => g.position === 'start' || g.position === 'whole')) {
    notes.push(
      '期間の始まりから最初の記録までは、切れ目に数えています。全録を始めた時刻より前から数えていないか、期間の始まりを確かめてください（`--from` には日付のほか、`2026-11-10T10:30` のように時刻も書けます）。',
    );
  }
  if (report.gaps.some((g) => g.position === 'end')) {
    notes.push(
      '期間の終わりまで記録が止まっている局があります。止まったままか、確認の直前に起きた切れ目かを、全録の状態の画面で確かめてください。',
    );
  }
  notes.push(...(options.extraNotes ?? []));
  for (const note of notes) out(`- ${note}`);
  out('');

  return lines.join('\n');
}
