/*
 * 動きを、画面に入った時点で最初から始める。要素の6割（高い要素は、画面の半分の高さ）が表示されたらenter、
 * 完全に画面の外に出たらleaveを呼ぶ。始まりの演出とページの切り替えの間は待つ。
 * 動きを減らす設定と、対応していないブラウザでは何もしない（falseを返す）。
 */
(function () {
  var html = document.documentElement;
  var steps = [];
  for (var i = 0; i <= 20; i += 1) steps.push(i / 20);

  window.miruneInView = function (element, enter, leave) {
    if (
      window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
      !('IntersectionObserver' in window)
    )
      return false;
    var inside = false;
    var visible = false;
    function tryEnter() {
      if (inside || !visible) return;
      if (html.hasAttribute('data-intro') || html.hasAttribute('data-transition')) {
        window.setTimeout(tryEnter, 100);
        return;
      }
      inside = true;
      enter();
    }
    new IntersectionObserver(
      function (entries) {
        var entry = entries[entries.length - 1];
        var need = Math.min(entry.boundingClientRect.height * 0.6, window.innerHeight * 0.5);
        visible = entry.isIntersecting && entry.intersectionRect.height >= need;
        if (visible) tryEnter();
        else if (!entry.isIntersecting && inside) {
          inside = false;
          if (leave) leave();
        }
      },
      { threshold: steps },
    ).observe(element);
    return true;
  };

  // CSSで動く図：data-inviewの値（off：最初の状態で待つ、on：動かす）を切り替える
  document.querySelectorAll('.lanes, .gate, .res, .words').forEach(function (element) {
    var watched = window.miruneInView(
      element,
      function () {
        element.dataset.inview = 'on';
      },
      function () {
        element.dataset.inview = 'off';
      },
    );
    if (watched) element.dataset.inview = 'off';
  });

  // SNSの例：投稿を順に表示する（1回のみ）
  document.querySelectorAll('.sns').forEach(function (element) {
    var watched = window.miruneInView(element, function () {
      element.classList.remove('is-waiting');
    });
    if (watched) element.classList.add('is-waiting');
  });
})();
