/*
 * トップの画面のカルーセル。ボタンで選択でき、操作するまでは一定の時間ごとに切り替える。
 * 動きを減らす設定では自動で切り替えない。ポインターかフォーカスがある間と、始まりの演出の間は待つ。
 */
(function () {
  var tour = document.querySelector('.tour');
  if (!tour) return;
  var INTERVAL = 6000;
  var track = tour.querySelector('.tour-track');
  var tabs = Array.prototype.slice.call(tour.querySelectorAll('.tour-tab'));
  var toggle = tour.querySelector('.tour-toggle');
  var reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var current = 0;
  var playing = !reduced;

  function mark(index) {
    current = index;
    tabs.forEach(function (tab, i) {
      if (i === index) tab.setAttribute('aria-current', 'true');
      else tab.removeAttribute('aria-current');
    });
  }

  function go(index) {
    mark(index);
    track.scrollTo({ left: index * track.clientWidth, behavior: reduced ? 'auto' : 'smooth' });
  }

  function setPlaying(next) {
    playing = next;
    toggle.toggleAttribute('data-stopped', !next);
    toggle.setAttribute('aria-label', next ? '自動の切り替えを停止' : '自動の切り替えを開始');
  }

  tabs.forEach(function (tab, i) {
    tab.addEventListener('click', function () {
      setPlaying(false);
      go(i);
    });
  });
  toggle.addEventListener('click', function () {
    setPlaying(!playing);
  });
  ['pointerdown', 'wheel'].forEach(function (type) {
    track.addEventListener(
      type,
      function (event) {
        if (type === 'pointerdown' || Math.abs(event.deltaX) > Math.abs(event.deltaY))
          setPlaying(false);
      },
      { passive: true },
    );
  });

  // 指で動かしたあとの位置に、ボタンの選択を合わせる（動いている途中の位置は拾わない）
  var settle = 0;
  track.addEventListener('scroll', function () {
    window.clearTimeout(settle);
    settle = window.setTimeout(function () {
      mark(Math.round(track.scrollLeft / track.clientWidth));
    }, 150);
  });
  window.addEventListener('resize', function () {
    track.scrollTo({ left: current * track.clientWidth, behavior: 'auto' });
  });

  // 画面に入ってから、最初の画面で数え始める。操作されていなければ、画面の外に出たら最初の画面に戻す
  var timer = 0;
  window.miruneInView(
    tour,
    function () {
      timer = window.setInterval(function () {
        if (!playing || document.hidden) return;
        if (tour.matches(':hover') || tour.matches(':focus-within')) return;
        go((current + 1) % tabs.length);
      }, INTERVAL);
    },
    function () {
      window.clearInterval(timer);
      if (!playing) return;
      mark(0);
      track.scrollTo({ left: 0, behavior: 'auto' });
    },
  );

  setPlaying(playing);
  tour.querySelector('.tour-controls').hidden = false;
})();
