/*
 * 始まりの演出。アプリの演出（apps/web/src/components/setup/SetupIntro.tsx、ImmersiveIntro.tsx）と同じ絵と時間で、
 * サイトを開いた最初の1回（タブを閉じるまで）のみ表示する。画面を押すか、Enter・Space・Escでスキップできる。
 * <head>で同期して読み込む（本文が描画される前に、演出を出すかどうかを決定するため）
 */
(function () {
  var KEY = 'mirune-site-intro';
  var root = document.documentElement;
  try {
    if (sessionStorage.getItem(KEY)) return;
    sessionStorage.setItem(KEY, '1');
  } catch (e) {
    return;
  }
  root.setAttribute('data-intro', 'pending');

  var reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var HOLD = reduced ? 700 : 2000;
  var LEAVE = reduced ? 0 : 360;

  // 後ろに流すタイル（アプリと同じ並び。列の幅106、縦の繰り返し360）
  var COLUMN = 106;
  var PERIOD = 360;
  var GENRES = ['news', 'sports', 'music', 'variety', 'info', 'drama', 'anime'];
  var COLUMNS = [
    [-30, [60, 110, 80, 70]],
    [-70, [130, 50, 100, 40]],
    [-10, [40, 80, 60, 100, 30]],
    [-90, [90, 120, 50, 60]],
    [-40, [50, 70, 120, 80]],
    [-60, [110, 80, 90, 40]],
  ];
  function tiles() {
    var rects = '';
    COLUMNS.forEach(function (column, c) {
      var y = column[0];
      column[1].forEach(function (height, i) {
        var genre = GENRES[(c * 3 + i) % GENRES.length];
        [y, y + PERIOD].forEach(function (top) {
          rects +=
            '<rect x="' +
            c * COLUMN +
            '" y="' +
            top +
            '" width="' +
            (COLUMN - 10) +
            '" height="' +
            height +
            '" rx="8" style="fill:var(--intro-' +
            genre +
            ')"/>';
        });
        y += height + 10;
      });
    });
    return (
      '<svg class="intro-tiles" focusable="false"><defs><pattern id="intro-tiles" width="' +
      COLUMN * COLUMNS.length +
      '" height="' +
      PERIOD +
      '" patternUnits="userSpaceOnUse">' +
      rects +
      '</pattern></defs><rect width="100%" height="100%" fill="url(#intro-tiles)"/></svg>'
    );
  }

  var ICON =
    '<svg class="intro-icon" viewBox="0 0 512 512" aria-hidden="true" focusable="false">' +
    '<rect width="512" height="512" rx="113" fill="#2563eb"/>' +
    '<rect x="118" y="140" width="76" height="232" rx="22" fill="#ffffff"/>' +
    '<rect x="218" y="218" width="76" height="154" rx="22" fill="#c9d8fa"/>' +
    '<rect x="318" y="140" width="76" height="232" rx="22" fill="#ffffff"/>' +
    '<rect x="218" y="140" width="76" height="56" rx="22" fill="#e0a800"/></svg>';

  function start() {
    var name = 'Mirune'
      .split('')
      .map(function (letter, i) {
        return '<span class="intro-letter" style="--letter:' + i + '">' + letter + '</span>';
      })
      .join('');
    var intro = document.createElement('div');
    intro.className = 'intro';
    intro.setAttribute('aria-hidden', 'true');
    intro.innerHTML =
      tiles() +
      '<div class="intro-lockup">' +
      ICON +
      '<div class="intro-words"><span class="intro-name">' +
      name +
      '</span><span class="intro-tagline">レコーダーの全録体験を、PCでも。</span></div></div>';
    var others = Array.prototype.slice.call(document.body.children);
    others.forEach(function (el) {
      el.setAttribute('inert', '');
    });
    document.body.prepend(intro);
    root.setAttribute('data-intro', 'playing');

    var timer = null;
    var finished = false;
    function finish() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      window.removeEventListener('keydown', onKey);
      intro.remove();
      root.removeAttribute('data-intro');
    }
    function leave() {
      others.forEach(function (el) {
        el.removeAttribute('inert');
      });
      root.removeAttribute('data-intro');
      if (LEAVE === 0) return finish();
      intro.setAttribute('data-phase', 'leaving');
      timer = setTimeout(finish, LEAVE);
    }
    function onKey(event) {
      if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Escape') return;
      event.preventDefault();
      others.forEach(function (el) {
        el.removeAttribute('inert');
      });
      finish();
    }
    intro.addEventListener('click', function () {
      others.forEach(function (el) {
        el.removeAttribute('inert');
      });
      finish();
    });
    window.addEventListener('keydown', onKey);
    timer = setTimeout(leave, HOLD);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
