/*
 * ページ間の遷移。始まりの演出（intro.js）と同じ番組表のタイルの列が、下から上へ流れて画面を覆い、
 * 次のページでそのまま上へ抜ける。<head>で同期して読み込む（次のページの最初の描画の前に、覆いを出すため）。
 * 動きを減らす設定では何もしない
 */
(function () {
  var KEY = 'mirune-site-transition';
  var root = document.documentElement;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  var IN_MS = 420;
  var DIVE_MS = 640;
  var STAGGER = 28;
  var COLUMN = 106;
  var GENRES = ['news', 'sports', 'music', 'variety', 'info', 'drama', 'anime'];
  var HEIGHTS = [
    [60, 110, 80, 70],
    [130, 50, 100, 40],
    [40, 80, 60, 100, 30],
    [90, 120, 50, 60],
    [50, 70, 120, 80],
    [110, 80, 90, 40],
  ];

  function read() {
    try {
      var value = sessionStorage.getItem(KEY);
      sessionStorage.removeItem(KEY);
      return value;
    } catch (e) {
      return null;
    }
  }

  // タイルの列を並べた覆い
  function curtain(phase) {
    var el = document.createElement('div');
    el.className = 'tr';
    el.setAttribute('aria-hidden', 'true');
    el.setAttribute('data-phase', phase);
    var count = Math.ceil(window.innerWidth / COLUMN) + 1;
    var html = '';
    for (var c = 0; c < count; c++) {
      var heights = HEIGHTS[c % HEIGHTS.length];
      var tiles = '';
      var total = 0;
      for (var i = 0; total < window.innerHeight + 200; i++) {
        var h = heights[i % heights.length];
        tiles +=
          '<i style="height:' +
          h +
          'px;background:var(--tr-' +
          GENRES[(c * 3 + i) % GENRES.length] +
          ')"></i>';
        total += h + 10;
      }
      html +=
        '<div class="tr-col" style="--col:' +
        c +
        ';margin-top:' +
        -((c * 37) % 90) +
        'px">' +
        tiles +
        '</div>';
    }
    el.innerHTML = html;
    return el;
  }

  // 暗闇の覆い（周りから暗くなる）
  function dive(phase) {
    var el = document.createElement('div');
    el.className = 'tr-dive';
    el.setAttribute('aria-hidden', 'true');
    el.setAttribute('data-phase', phase);
    return el;
  }

  // 次のページ：覆った状態から始めて、タイルを上へ抜く。イマーシブ（dive）は、暗闇から浮かび上がる
  var arrived = read();
  if (arrived) {
    root.setAttribute('data-transition', arrived);
    var reveal = function () {
      var el = arrived === 'dive' ? dive('cover') : curtain('cover');
      document.body.appendChild(el);
      root.removeAttribute('data-transition');
      if (arrived === 'dive') root.setAttribute('data-emerge', '');
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          el.setAttribute('data-phase', 'out');
        });
      });
      var done = function () {
        el.remove();
        root.removeAttribute('data-emerge');
      };
      // 最後の列が抜けきったら取り除く（念のため時刻でも取り除く）
      var last = el.lastElementChild;
      if (last) last.addEventListener('transitionend', done);
      el.addEventListener('transitionend', function (event) {
        if (event.target === el) done();
      });
      setTimeout(done, (arrived === 'dive' ? 900 : IN_MS) + STAGGER * el.children.length + 200);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', reveal);
    else reveal();
  }

  // 戻る・進むでキャッシュから表示したときは、覆いを残さない
  window.addEventListener('pageshow', function (event) {
    if (!event.persisted) return;
    root.removeAttribute('data-diving');
    root.removeAttribute('data-emerge');
    var left = document.querySelectorAll('.tr, .tr-dive');
    for (var i = 0; i < left.length; i++) left[i].remove();
  });

  document.addEventListener('click', function (event) {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    var link = event.target.closest && event.target.closest('a[href]');
    if (!link || link.target || link.hasAttribute('download')) return;
    var url = new URL(link.href, location.href);
    if (url.origin !== location.origin || !/\.html$/.test(url.pathname)) return;
    if (url.pathname === location.pathname) return;
    event.preventDefault();
    // イマーシブのページへは、周りから暗くなって暗闇に入る。ほかのページへは、タイルの列で覆う
    var kind = /immersive\.html$/.test(url.pathname) ? 'dive' : 'tiles';
    try {
      sessionStorage.setItem(KEY, kind);
    } catch (e) {
      location.href = url.href;
      return;
    }
    var el = kind === 'dive' ? dive('in') : curtain('in');
    document.body.appendChild(el);
    if (kind === 'dive') root.setAttribute('data-diving', '');
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        el.setAttribute('data-phase', 'cover');
      });
    });
    var wait = kind === 'dive' ? DIVE_MS : IN_MS + STAGGER * el.children.length;
    setTimeout(function () {
      location.href = url.href;
    }, wait);
  });
})();
