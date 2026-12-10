/*
 * 右下のボタン：ページ内のリンクで移動したあとは「元の位置に戻る」、下へスクロールしたあとは「先頭へ戻る」を表示する。
 * 滑らかなスクロールは、CSSのscroll-behaviorで行う。
 */
(function () {
  var box = document.createElement('div');
  box.className = 'scroll-tools';
  box.innerHTML =
    '<button type="button" hidden>元の位置に戻る</button>' +
    '<button type="button" aria-label="先頭へ戻る" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6" /></svg></button>';
  document.body.appendChild(box);
  var back = box.children[0];
  var top = box.children[1];
  var from = 0;

  document.addEventListener('click', function (event) {
    var link = event.target.closest('a[href*="#"]');
    if (!link || link.pathname !== location.pathname || !link.hash) return;
    from = window.scrollY;
    back.hidden = false;
  });
  back.addEventListener('click', function () {
    back.hidden = true;
    window.scrollTo({ top: from });
  });
  top.addEventListener('click', function () {
    back.hidden = true;
    window.scrollTo({ top: 0 });
  });
  function update() {
    top.hidden = window.scrollY < window.innerHeight;
  }
  window.addEventListener('scroll', update, { passive: true });
  update();
})();
