/*
 * 画面と通知の文字列に、使わない語（docs/design/ui-wording.md §2・§3）が入っていないかを見張る。
 *
 * TypeScriptのパーサーで、画面のファイルから文字列リテラル・テンプレート・JSXのテキストを取り出し、
 * 日本語を含むものだけを検査する。コメント、識別子、console・log・traceの引数、Errorの文は対象にしない。
 * 誤検出が出る語はEXCEPTIONSに理由つきで書く。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type Node,
  ScriptKind,
  ScriptTarget,
  createSourceFile,
  forEachChild,
  isCallExpression,
  isJsxText,
  isNewExpression,
  isNoSubstitutionTemplateLiteral,
  isStringLiteral,
  isTemplateExpression,
} from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

/** 画面の文字列を持つファイル。ログや内部の例外だけのファイル（APIのroute、streamerの呼び出しなど）は入れない */
const SCREEN_DIRS = ['apps/web/src/components', 'apps/web/src/app'];
const SCREEN_FILES = [
  'apps/web/src/lib/access-messages.ts',
  'apps/web/src/lib/channel-access-messages.ts',
  'apps/web/src/lib/caption-search-messages.ts',
  'apps/web/src/lib/cm-skip-flow.ts',
  'apps/web/src/lib/cm-skip-messages.ts',
  'apps/web/src/lib/convert-failure-messages.ts',
  'apps/web/src/lib/convert-status-messages.ts',
  'apps/web/src/lib/detached-messages.ts',
  'apps/web/src/lib/detect-messages.ts',
  'apps/web/src/lib/display-mode.ts',
  'apps/web/src/lib/disk-messages.ts',
  'apps/web/src/lib/download-messages.ts',
  'apps/web/src/lib/export-messages.ts',
  'apps/web/src/lib/format.ts',
  'apps/web/src/lib/guide-scope.ts',
  'apps/web/src/lib/license-messages.ts',
  'apps/web/src/lib/guide-status.ts',
  'apps/web/src/lib/guide-time.ts',
  'apps/web/src/lib/guide.ts',
  'apps/web/src/lib/how-it-works.ts',
  'apps/web/src/lib/home-messages.ts',
  'apps/web/src/lib/host-label.ts',
  'apps/web/src/lib/keep-expiry.ts',
  'apps/web/src/lib/keep-messages.ts',
  'apps/web/src/lib/like-messages.ts',
  'apps/web/src/lib/machines-messages.ts',
  'apps/web/src/lib/playback-messages.ts',
  'apps/web/src/lib/processing-status-messages.ts',
  'apps/web/src/lib/program-filter.ts',
  'apps/web/src/lib/program-list-messages.ts',
  'apps/web/src/lib/pwa.ts',
  'apps/web/src/lib/release-messages.ts',
  'apps/web/src/lib/update-plan.ts',
  'apps/web/src/lib/reservation-messages.ts',
  'apps/web/src/lib/rules-messages.ts',
  'apps/web/src/lib/search-messages.ts',
  'apps/web/src/lib/search-query.ts',
  'apps/web/src/lib/series-messages.ts',
  'apps/web/src/lib/settings-messages.ts',
  'apps/web/src/lib/settings-nav.ts',
  'apps/web/src/lib/settings-notify.ts',
  'apps/web/src/lib/settings-overview.ts',
  'apps/web/src/lib/settings-summary.ts',
  'apps/web/src/lib/signal-status-messages.ts',
  'apps/web/src/lib/setup-intro.ts',
  'apps/web/src/lib/setup-messages.ts',
  'apps/web/src/lib/storage-label.ts',
  'apps/web/src/lib/sub-channels.ts',
  'apps/web/src/lib/watch-messages.ts',
  'apps/web/src/lib/capture-player.ts',
  'apps/web/src/lib/channel-type-tabs.ts',
  'apps/web/src/lib/error-messages.ts',
  'apps/web/src/lib/immersive-guide.ts',
  'apps/web/src/lib/immersive-home.ts',
  'apps/web/src/lib/immersive-player.ts',
  'apps/web/src/lib/keep-ownership.ts',
  'apps/web/src/lib/live-messages.ts',
  'apps/web/src/lib/player-audio.ts',
  'apps/web/src/lib/player-catchup.ts',
  'apps/web/src/lib/player-options.ts',
  'apps/web/src/lib/player-types.ts',
  'apps/web/src/lib/series-next.ts',
  'apps/web/src/lib/status-view.ts',
  'apps/web/src/lib/thumb-marks.ts',
  'apps/web/src/lib/watch-source.ts',
  'packages/shared/src/domain/channel-number.ts',
  'packages/shared/src/domain/host-label.ts',
  'packages/shared/src/domain/notifications.ts',
  'packages/shared/src/domain/signal-messages.ts',
  'packages/shared/src/domain/storage-marker.ts',
  'packages/shared/src/domain/tuner-command.ts',
  'packages/shared/src/mirakc/image-features.ts',
  'packages/shared/src/mirakc/remote-host.ts',
];
/** SCREEN_FILESに入れると別の規則に当たる、利用者向けの文を持つファイル。和語の可能動詞のみ見る */
const POTENTIAL_ONLY_FILES = [
  'apps/web/src/lib/capture-messages.ts',
  'apps/web/src/lib/custom-command-messages.ts',
  'apps/web/src/lib/delete-reserved-messages.ts',
  'apps/web/src/lib/recommend-messages.ts',
  'apps/web/src/lib/setup.ts',
  'apps/web/src/lib/settings-caption-genres.ts',
  'apps/web/src/lib/settings-cm-genres.ts',
  'apps/web/src/lib/settings-machines.ts',
  'apps/web/src/lib/settings-telops.ts',
  'apps/web/src/lib/settings-transcripts.ts',
  'apps/web/src/lib/telop-messages.ts',
  'apps/web/src/lib/transcript-messages.ts',
  'apps/web/src/lib/viewer-messages.ts',
  'apps/worker/src/roles/coordinator/tuner-roles-settle.ts',
  'packages/shared/src/domain/quality-rules.ts',
  'packages/shared/src/domain/reservation-state.ts',
];
/** Discordの通知の本文を組み立てるworkerのファイル。ログはである調なので、ですます調の文だけを見る */
const NOTIFY_FILES = [
  'apps/worker/src/roles/coordinator/backup.ts',
  'apps/worker/src/roles/coordinator/detached.ts',
  'apps/worker/src/roles/coordinator/gpu-alerts.ts',
  'apps/worker/src/roles/coordinator/health.ts',
  'apps/worker/src/roles/coordinator/host-health.ts',
  'apps/worker/src/roles/coordinator/jobs-mirror.ts',
  'apps/worker/src/roles/coordinator/keep-copy.ts',
  'apps/worker/src/roles/coordinator/mirakc-config.ts',
  'apps/worker/src/roles/coordinator/notify-messages.ts',
  'apps/worker/src/roles/coordinator/registry.ts',
  'apps/worker/src/roles/coordinator/reservations/conflicts.ts',
  'apps/worker/src/roles/coordinator/reservations/import.ts',
  'apps/worker/src/roles/coordinator/reservations/sync.ts',
  'apps/worker/src/roles/coordinator/reservations/timeshift.ts',
  'apps/worker/src/roles/coordinator/retention.ts',
  'apps/worker/src/roles/coordinator/signal-digest.ts',
  'apps/worker/src/roles/coordinator/tuner-faults.ts',
];
/** 画面のディレクトリの中で見ないもの：APIのroute（ログと内部の例外）、Service Worker（JSのコードを文字列で持つ） */
const SKIP = [/\/app\/api\//, /\/service-worker\.ts$/];

interface Rule {
  pattern: RegExp;
  /** 使う語（ui-wording.md §2の「使う」の列、または直し方） */
  use: string;
}

/**
 * 和語の可能動詞（「選べません」「見られる」）。漢語＋「できる」にする（ui-wording.md §1）。
 * 設定の名前「さかのぼれる日数」も「DR（放送画質）で視聴できる日数」にする
 */
const POTENTIAL_VERB: Rule = {
  pattern:
    /さかのぼれ|選べ|選び直せ|探せ|消せ|戻せ|見られ|読め|使え|開け|直せ|変えられ|入れられ|聞け|止められ|書け|作れ|取れ|出せ|呼べ|押せ|残せ|付けられ|決められ|動かせ|切り替えられ|変えれ|分けられ|増やせ|減らせ|貼れ|入れれ|戻れ|始められ|受け付けられ|書き換えられ|見分けられ|続けられ|数えられ|伝えられ|やめられ|断れ|減らせ|渡せ|頼め|防げ|外せ/,
  use: '漢語＋「できる」（選択できる・視聴できる・利用できる・削除できる・検索できる・変更できる・復元できる・停止できる）',
};

/**
 * 和語の動詞（「使う」「決める」「選ぶ」）。漢語のサ変動詞にする（ui-wording.md §1.3）。
 * 「見る」「出す」「入れる」「直す」「付ける」「読む」「書く」は別の語に含まれて誤検知が出るため見ない（ui-wording.md §1.3「試験で見ないもの」）。
 */
const WAGO_VERB: Rule[] = [
  { pattern: /使[うっわ]|使い/, use: '使用する' },
  { pattern: /決め|決まっ|決まる/, use: '決定する' },
  { pattern: /選[ぶびば]|選ん/, use: '選択する（選択し直す）' },
  { pattern: /探[すしさ]/, use: '検索する' },
  { pattern: /作[るりっ]/, use: '作成する（作成し直す）' },
  { pattern: /始め/, use: '開始する（始めから→最初から）' },
  { pattern: /変え/, use: '変更する' },
  { pattern: /録[るっ]|録り/, use: '録画する' },
  { pattern: /送(?:る|りま)|送っ/, use: '送信する' },
  { pattern: /(?<!除)外[すし]/, use: '解除する・削除する' },
  { pattern: /答え[るたてま]/, use: '回答する' },
  { pattern: /届[いくか]/, use: '受信する・到着する' },
  { pattern: /見つけられ/, use: '検出できる・特定できる' },
  { pattern: /[差挿]し[てた]/, use: '挿入する・接続する' },
  { pattern: /集ま[るりっ]|集め/, use: '収集する' },
  { pattern: /向いてい/, use: '適している' },
  { pattern: /見え[るれま]/, use: '表示される' },
  { pattern: /起き[たま]/, use: '発生する' },
  // 「2本の指を広げる」は操作の説明のため数えない
  { pattern: /(?<!指を)広げ|狭め/, use: '拡大する・縮小する' },
  { pattern: /撮[っるり]/, use: 'キャプチャする・撮影する' },
  { pattern: /を見[るて]/, use: '表示する・視聴する' },
  { pattern: /やり直/, use: '再実行する' },
  { pattern: /分け[てたまるらよ]|分かれ/, use: '分割する・区分する・分類する' },
  // 画面の要素は「選択する」。キーボードのキーは押すもののため数えない
  {
    pattern: /(?<!(?:Alt|Ctrl|Shift|キー)を)押[すしさ]/,
    use: '選択する（やり直しは「もう一度お試しください」）',
  },
];

/** 使わない語（ui-wording.md §2）。語の表にない語も含む */
const FORBIDDEN: Rule[] = [
  { pattern: /小さな絵/, use: 'サムネイル' },
  { pattern: /位置のバー/, use: 'シークバー' },
  { pattern: /だけ/, use: 'のみ' },
  // docs/design/ui-wording.md §1。「家族」は数えない
  { pattern: /家(?!族)/, use: 'このMirune・LAN・外部の人' },
  { pattern: /全部/, use: 'すべて' },
  { pattern: /(?<![不満補])要[るり]/, use: '必要な・必要です' },
  { pattern: /確かめ/, use: '確認する' },
  {
    pattern: /(?<!取り|解)消[すしさせ]|(?<!取り|解)消え(?!る日が近い順)/,
    use: '削除する・表示されなくなる',
  },
  { pattern: /止め/, use: '停止する' },
  { pattern: /たちました|たっても/, use: '経過しました・経過しても' },
  { pattern: /(?:少し|しばらく)待って/, use: 'しばらくしてから' },
  { pattern: /守り/, use: '保護' },
  // 何が小さいのか分からない。変換の説明は「容量を抑えて」
  { pattern: /小さく(?:変換|して長く|した映像)/, use: '容量を抑えて変換・容量を抑えた映像' },
  // 「当たる番組」と言わない。「見当たりません」「割り当て」は別の語
  { pattern: /(?<![見割])当た[るりらっ]|当てはま|(?<!割り)当てて/, use: '該当する・一致する' },
  // 「2日を過ぎると古い順に削除されます。」
  { pattern: /たつと/, use: 'を過ぎると' },
  { pattern: /済ん[でだ]/, use: '完了する' },
  { pattern: /出ます|並びます/, use: '表示されます' },
  { pattern: /つな[ぐいが]/, use: '接続する' },
  { pattern: /ので[、。 ]|ので$/, use: 'ため' },
  { pattern: /いま[はのもにで、]/, use: '現在' },
  { pattern: /うまくいき/, use: '操作を完了できませんでした' },
  { pattern: /試しの通知/, use: 'テスト通知' },
  { pattern: /変換版/, use: '変換済みの番組・映像' },
  { pattern: /時間帯の外|の外で/, use: '〜以外・〜に関係なく' },
  { pattern: /動か[すせしさ]|動いてい/, use: '動作する・変換する（何をするかを書く）' },
  { pattern: /頼[めみむん]/, use: '始める・受け付ける（システムが「頼む」と言わない）' },
  { pattern: /溜ま/, use: 'たまる（ひらがな）・そろう' },
  { pattern: /(?<![不満補])足[すし]/, use: '追加する・加える' },
  { pattern: /回せ/, use: '変えられます' },
  { pattern: /(?<!相)手で/, use: '手動で' },
  { pattern: /録れ/, use: '録画できる' },
  POTENTIAL_VERB,
  // 録画の書き出しは、画面では「録画のバックアップ」（docs/design/export.md §8.1・ui-wording.md §4）。
  // 「エクスポート」はほかのソフトの操作の名前（CMスキップのロゴ）に使うので数えない
  { pattern: /書き出[しす]|ダビング/, use: '録画のバックアップ・バックアップ先・コピーする' },
  { pattern: /置き場(?!所)/, use: '保存先・録画先（「置き場所」はパスの欄の名前として可）' },
  { pattern: /かもしれ/, use: '場合があります' },
  { pattern: /のがよい/, use: 'おすすめします' },
  { pattern: /道具/, use: 'プログラム' },
  {
    pattern: /終わるまで|終わると、/,
    use: '完了するまで・完了すると（処理のとき。放送が終わるのはよい）',
  },
  {
    pattern: /Tailscaleの(内側|中)/,
    use: '同じTailscaleのネットワークにつないだ端末から',
  },
  // 管理者と標準ユーザーを分けたので、「管理者」は使う。Tailscaleは利用者の識別に使用しない
  // 「見る人」は「ユーザー」と書く
  { pattern: /見る人/, use: 'ユーザー' },
  // やり直すボタンは操作の名前にする。文の中の「もう一度お試しください」は対象外
  { pattern: /もう一度試す/, use: 'もう一度再生する・もう一度準備する（操作の名前）' },
  { pattern: /共通に移す/, use: '共通に移動する' },
  {
    pattern: /よく見る|最近見た|見ている番組/,
    use: 'よく視聴する・最近視聴した・視聴中のシリーズ',
  },
  { pattern: /人を替え|見る人を変更/, use: 'ユーザーを切り替える' },
  { pattern: /誰が見ますか/, use: 'ユーザーを選択してください' },
  { pattern: /Tailscaleに接続した状態で/, use: '（ログインにTailscaleを使わない）' },
  // 状態と進み具合は名詞の形（「解析中」「解析待ち」「準備中」）
  {
    pattern: /調べ/,
    use: 'CM解析・解析する・確認する・検出する（番組のCMは「CM解析」）',
  },
  { pattern: /を待っています|待ってい/, use: '〜待ちです・順番待ちです' },
  { pattern: /用意/, use: '準備中・準備する' },
  { pattern: /待機しています/, use: '待機中です' },
  // 録画の世界で一般的な言葉で呼ぶ。docs/design/ui-wording.md
  { pattern: /受信の誤り/, use: 'エラー' },
  { pattern: /データの欠け/, use: 'ドロップ' },
  // docs/design/ui-wording.md §1
  { pattern: /字体/, use: 'フォント' },
  { pattern: /録画の仕組み/, use: '予約録画（文脈に合わせる）' },
  { pattern: /おまかせ/, use: '標準の設定' },
  { pattern: /とば[すしさ]/, use: 'スキップ' },
  { pattern: /相手の/, use: '接続先の（マシン・ソフト）' },
  { pattern: /取り合/, use: '競合する' },
  { pattern: /効きません/, use: '有効になりません' },
  { pattern: /マシン側/, use: 'チューナーのあるマシン' },
  { pattern: /残す期間/, use: '変換済みの保持期間' },
  { pattern: /残す台数/, use: '確保する台数' },
  { pattern: /映像の大きさ/, use: '映像の解像度（容量なら「1時間あたりの容量」）' },
  { pattern: /条件を保存|保存した条件/, use: 'よく検索する条件' },
];

/** 内部用語（ui-wording.md §3）。「TSファイル」はダウンロードの形式として例外 */
const INTERNAL: Rule = {
  pattern:
    /\bring\b|\bTS\b(?!ファイル)|HEVC|mirakc|\bEPG\b|キュー|ジョブ|data-file|\bPID\b|ワーカー|\bworker\b|トランスコード|ストリーム|セッション|パケット|JSON|recorder|orphan|detached|NVENC|streamer|coordinator|hls\.js|ffmpeg|tsreplace|プロファイル|\bqvbr\b|\bbwdif\b|\bvfr\b|\bcfr\b|\bfps\b|品質ルール|quality rule|recdvb|recpt1|recisdb|ISDBScanner|\badapter\b/i,
  use: '利用者の言葉（「変換済み」「録画データ」「全録の仕組み」など）',
};

/** 日本語と英数字のあいだの半角の空白（ui-wording.md §1）。「Mirune を」「30 分」としない */
const JP_ASCII_SPACING: Rule = {
  pattern: /[぀-ヿ一-鿿、-〿！-･] [A-Za-z0-9]|[A-Za-z0-9] [぀-ヿ一-鿿、-〿！-･]/,
  use: '「Miruneを」「約1時間5分」のように空白を入れない',
};

/** 数と英字の単位のあいだの半角の空白（ui-wording.md §1）。「180 GB」「17 Mbps」 */
const UNIT_SPACING: Rule = {
  pattern: /\d(GB|MB|TB|KB|kbps|Mbps)\b/,
  use: '「180 GB」「17 Mbps」のように半角の空白で区切る',
};

/** 例外。文字列全体が一致するものは検査しない */
/** ホームの分類の名前（ui-wording.md §1.3の例外） */
const EXCEPTIONS = new Set<string>([
  '探す',
  // 録画のバックアップのフォルダーの形の例。実際のファイル名のとおり、日時・局名・番組名を半角の空白で区切る
  '例：シリーズ名/2026-12-08 21-00 局名 番組名',
  '例：局名/シリーズ名/2026-12-08 21-00 番組名',
  '例：2026-12-08 21-00 局名 番組名',
]);

const JAPANESE = /[぀-ヿ一-鿿]/;
const SENTENCE = /ます|です|ません|ください/;

interface Found {
  file: string;
  line: number;
  text: string;
}

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith('.d.ts'))
      out.push(path);
  }
}

/** console・log・logger・trace（mark／note）の引数と、Errorの文は画面に出ない */
function isInternalCall(node: Node): boolean {
  if (isNewExpression(node)) return node.expression.getText().endsWith('Error');
  if (!isCallExpression(node)) return false;
  const callee = node.expression.getText();
  return (
    /^(console|log|logger)\./.test(callee) || /\.(mark|note|debug|info|warn|error)$/.test(callee)
  );
}

function collect(file: string, sentencesOnly: boolean): Found[] {
  const text = readFileSync(file, 'utf8');
  const source = createSourceFile(
    file,
    text,
    ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ScriptKind.TSX : ScriptKind.TS,
  );
  const found: Found[] = [];
  const push = (node: Node, raw: string): void => {
    const value = raw.replace(/\s+/g, ' ').trim();
    if (value === '' || !JAPANESE.test(value)) return;
    if (sentencesOnly && !SENTENCE.test(value)) return;
    found.push({
      file: relative(ROOT, file),
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      text: value,
    });
  };
  const visit = (node: Node): void => {
    if (isInternalCall(node)) return;
    if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) push(node, node.text);
    else if (isTemplateExpression(node)) {
      // 埋め込みは「…」に置き換えて、地の文だけを見る
      push(
        node,
        node.head.text + node.templateSpans.map((span) => `…${span.literal.text}`).join(''),
      );
    } else if (isJsxText(node)) push(node, node.text);
    forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function screenStrings(): Found[] {
  const files: string[] = [];
  for (const dir of SCREEN_DIRS) walk(join(ROOT, dir), files);
  for (const file of SCREEN_FILES) files.push(join(ROOT, file));
  const all = files
    .filter((file) => !SKIP.some((re) => re.test(file)))
    .flatMap((file) => collect(file, false));
  for (const file of NOTIFY_FILES) all.push(...collect(join(ROOT, file), true));
  return all.filter((found) => !EXCEPTIONS.has(found.text));
}

function violations(strings: Found[], rule: Rule): string[] {
  return strings
    .filter((found) => rule.pattern.test(found.text))
    .map((found) => `${found.file}:${found.line}「${found.text}」`);
}

describe('画面と通知の文字列（ui-wording.md）', () => {
  const strings = screenStrings();

  it('文字列を集められている（パーサーの不具合で空にならない）', () => {
    expect(strings.length).toBeGreaterThan(500);
    expect(strings.some((found) => found.text === '番組表')).toBe(true);
    expect(strings.some((found) => found.text.includes('バックアップに失敗しました'))).toBe(true);
  });

  for (const rule of FORBIDDEN) {
    it(`使わない語${rule.pattern.source} → ${rule.use}`, () => {
      expect(violations(strings, rule)).toEqual([]);
    });
  }

  it('和語の可能動詞を使わない（そのほかの利用者向けの文）', () => {
    // 通知は「…ました。」で終わる文も見る（screenStringsは「ます・です」の文のみ）
    const files = [
      ...POTENTIAL_ONLY_FILES.map((f) => join(ROOT, f)),
      ...NOTIFY_FILES.map((f) => join(ROOT, f)),
    ];
    const extras = files.flatMap((file) => collect(file, false));
    expect(violations(extras, POTENTIAL_VERB)).toEqual([]);
  });

  it('和語の動詞を使わず、漢語の動詞にする（ui-wording.md §1.3）', () => {
    const files = [
      ...POTENTIAL_ONLY_FILES.map((f) => join(ROOT, f)),
      ...NOTIFY_FILES.map((f) => join(ROOT, f)),
    ];
    const all = [...strings, ...files.flatMap((file) => collect(file, false))].filter(
      (found) => !EXCEPTIONS.has(found.text),
    );
    const found = WAGO_VERB.flatMap((rule) =>
      violations(all, rule).map((v) => `${v}（→${rule.use}）`),
    );
    expect(found).toEqual([]);
  });

  it('内部用語を出さない（ui-wording.md §3）', () => {
    expect(violations(strings, INTERNAL)).toEqual([]);
  });

  it('日本語と英数字のあいだに半角の空白を入れない（ui-wording.md §1）', () => {
    expect(violations(strings, JP_ASCII_SPACING)).toEqual([]);
  });

  it('数と英字の単位のあいだは半角の空白で区切る（ui-wording.md §1）', () => {
    expect(violations(strings, UNIT_SPACING)).toEqual([]);
  });
});

describe('CHANGELOGとREADME（ui-wording.md §1.3・§1.5）', () => {
  // 「」の画面の文言と、`…`のコード・コマンドは書き換えないので見ない
  const lines = ['CHANGELOG.md', 'README.md'].flatMap((name) =>
    readFileSync(join(ROOT, name), 'utf8')
      .split('\n')
      .map((text, i) => ({
        file: name,
        line: i + 1,
        text: text.replace(/「[^」]*」/g, '').replace(/`[^`]*`/g, ''),
      })),
  );

  it('和語の動詞と、使わない語（小さな絵・位置のバー）を使わない', () => {
    const rules = [
      ...WAGO_VERB,
      ...FORBIDDEN.filter((r) => /小さな絵|位置のバー/.test(r.pattern.source)),
    ];
    const found = rules.flatMap((rule) =>
      violations(lines, rule).map((v) => `${v}（→${rule.use}）`),
    );
    expect(found).toEqual([]);
  });
});
