# 紹介ページ

Miruneを紹介する静的なページ（HTMLとCSSのみ。ビルドは不要）。公開先はGitHub Pages（<https://fusengum.github.io/mirune/>）。GitHubでは`.github/workflows/pages.yml`が、mainへのpushのたびに配備する（リポジトリの設定「Pages」の配備元を「GitHub Actions」にする）。配備元を切り替えるまでは、このフォルダーの中身を`gh-pages`ブランチに手作業で反映する。GitLabでは、`.gitlab-ci.yml`の`pages`ジョブがmainでこのフォルダーをGitLab Pagesに配備する（確認用）。

| ファイル           | 中身                                                                                                                                           |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.html`       | トップ                                                                                                                                         |
| `features.html`    | 機能                                                                                                                                           |
| `immersive.html`   | 画面の表示「イマーシブ」（ダーク）                                                                                                             |
| `screens.html`     | 画面の紹介                                                                                                                                     |
| `environment.html` | 必要なもの（動作環境・ハードディスク・対応チューナー・構成・使用しているソフトウェア）                                                         |
| `install.html`     | 導入の流れ                                                                                                                                     |
| `notice.html`      | 注意事項                                                                                                                                       |
| `faq.html`         | よくある質問                                                                                                                                   |
| `ai.html`          | AIを使用した開発について                                                                                                                       |
| `tour.js`          | トップの「Miruneとは」の画面のカルーセル                                                                                                       |
| `zenroku.js`       | トップの「予約のない全録」の番組表の図                                                                                                         |
| `display.js`       | 機能の「画面の表示」の画像の切り替え                                                                                                           |
| `morph.js`         | イマーシブの、通常の表示から組み変わる演出                                                                                                     |
| `hdd.js`           | 必要なものの、HDDの容量の計算                                                                                                                  |
| `inview.js`        | 図の動きを、画面に入ってから始める                                                                                                             |
| `scroll.js`        | 「元の位置に戻る」「先頭へ戻る」のボタン                                                                                                       |
| `theme.js`         | ライト・ダークを端末の設定に合わせる（イマーシブのページは、いつもダーク）                                                                     |
| `intro.js`         | 開いた最初の1回の始まりの演出（アプリの`SetupIntro`と同じ絵と時間）                                                                            |
| `transition.js`    | ページ間の遷移。タイルの列が画面を覆って次のページで抜ける。イマーシブのページへは、周りから暗くなって暗闇に入る。動きを減らす設定では行わない |

- 文言は`docs/design/ui-wording.md`に従う。色はアプリのトークン（`apps/web/src/styles/tokens.css`）に合わせる
- `images/`の画面は、架空の局・番組を入れたMiruneを手元で起動して撮影したもの。実在の番組・局・映像は使用していない
- 手元で確認するとき：`python3 -m http.server --directory site`
- `install.html`は流れの紹介にとどめ、手順の細部は手順書（`docs/runbook/`）へのリンクに任せる
