import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/*
 * インストーラー・更新・初期化・アンインストールのコマンドが利用者に出す文に、和語の動詞が入っていないかを見張る
 * （docs/design/ui-wording.md §1.3）。
 * コメント行を除くすべての行を検査する（文は say・warn・fail・ask・printf・echo・ヘルプ・.envの説明などに散らばるため）。
 * 誤検出する行はEXCEPTIONSに理由つきで書く。
 */

const DEPLOY = join(dirname(fileURLToPath(import.meta.url)), '..');
const FILES = [
  'install/install.sh',
  'install/lib.sh',
  'lib/disks.sh',
  'install/tuner-pc.sh',
  'tuner-pc/config.sh',
  'tuner-pc/host-sync.sh',
  'install/uninstall.sh',
  'update/update.sh',
  'update/self-update.sh',
  'update/lib.sh',
  'reset/reset.sh',
  'reset/lib.sh',
];

/** 使わない語（docs/design/ui-wording.md §1.3の表の和語の動詞と、その活用。§2の「置き場」と、§1.5の「見える」「入っている」「（オプションを）付ける」） */
const BANNED =
  /使う|使っ|使い|決め|決まる|選ぶ|選び|選べ|確かめ|調べ|直し|直す|作る|作り|作っ|変える|変え|消す|消し|始め|つなぎ|つなぐ|つなが|足りな|入れる|入れま|入れて|入れた|入れず|聞きます|聞く|読み直|置き場(?!所)|見えま|見えな|が入って|を付けて/;

/** 行の一部を取り除いてから検査する。理由つき */
const EXCEPTIONS: { pattern: RegExp; reason: string }[] = [
  {
    pattern: /やり直し/,
    reason: '名詞の「やり直し」は§1.3で残す（「最初からやり直しになります」）',
  },
  {
    pattern: /インストーラーが足しました/,
    reason: '/etc/fstabに書く印の文字列。すでに書かれた行と照合するため変えない',
  },
  {
    pattern: /同じディスクに置く/,
    reason: '利用者が入力する答えの文字列。「置く」は§1.3の表にない',
  },
  {
    pattern: /取り消し/,
    reason: '「取り消す」は§1.3の例外（ボタンの動作で漢語にすると不自然）',
  },
  {
    pattern: /入れ替え/,
    reason: '名詞の「入れ替え」は§1.3の試験対象外',
  },
];

function lines(file: string): { no: number; text: string }[] {
  return readFileSync(join(DEPLOY, file), 'utf8')
    .split('\n')
    .map((text, i) => ({ no: i + 1, text }))
    .filter((l) => !l.text.trimStart().startsWith('#'));
}

describe('コマンドの出力の言葉', () => {
  for (const file of FILES) {
    it(`${file}に、和語の動詞（§1.3）がない`, () => {
      const hits: string[] = [];
      for (const { no, text } of lines(file)) {
        let t = text;
        for (const e of EXCEPTIONS) t = t.replace(new RegExp(e.pattern, 'g'), '');
        if (BANNED.test(t)) hits.push(`${file}:${no}: ${text.trim().slice(0, 100)}`);
      }
      expect(hits).toEqual([]);
    });
  }

  it('例外には理由がある', () => {
    for (const e of EXCEPTIONS) expect(e.reason.length).toBeGreaterThan(5);
  });
});
