/*
 * 端末の設定（ライト・ダーク）に、ページの配色を合わせる。色はstyle.cssの`html.dark`。
 * <head>で同期して読み込む（最初の描画で、ライトの色が一瞬表示されるのを防ぐため）
 */
(function () {
  var query = window.matchMedia('(prefers-color-scheme: dark)');
  function apply() {
    document.documentElement.classList.toggle('dark', query.matches);
  }
  apply();
  query.addEventListener('change', apply);
})();
