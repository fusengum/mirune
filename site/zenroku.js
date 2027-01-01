/*
 * トップの「予約のない全録」の番組表の図。現在の時刻の線が進むと、過ぎた番組が再生できるようになり、
 * 最後に、過ぎた番組を1本選択して再生する。画面に入ってから2回動かして、最後の状態で止める
 */
(function () {
  var body = document.querySelector('.epg-body');
  if (!body) return;
  var line = body.querySelector('.epg-now');
  var cells = Array.prototype.slice.call(body.querySelectorAll('.epg-cell'));
  var target = body.querySelector('[data-pick]');
  var LENGTH = 180;
  var FROM = 12;
  var TO = 140;

  function draw(now) {
    line.style.top = (now / LENGTH) * 100 + '%';
    cells.forEach(function (cell) {
      var past = Number(cell.dataset.to) <= now;
      cell.classList.toggle('past', past);
      cell.classList.toggle('live', !past && Number(cell.dataset.from) < now);
    });
  }
  function pick(on) {
    target.classList.toggle('picked', on);
    body.classList.toggle('is-picked', on);
  }
  // 途中で画面の外に出たら、進行中の動きを打ち切る（turnの番号が変わった動きは続けない）
  var turn = 0;
  var done = false;
  function run(times) {
    pick(false);
    var mine = turn;
    var begin = null;
    window.requestAnimationFrame(function frame(now) {
      if (mine !== turn) return;
      if (begin === null) begin = now;
      var progress = Math.min(1, (now - begin) / 5500);
      draw(FROM + (TO - FROM) * progress);
      if (progress < 1) {
        window.requestAnimationFrame(frame);
        return;
      }
      window.setTimeout(function () {
        if (mine !== turn) return;
        pick(true);
        done = times === 1;
      }, 600);
      if (times > 1)
        window.setTimeout(function () {
          if (mine === turn) run(times - 1);
        }, 4600);
    });
  }

  var watched = window.miruneInView(
    body,
    function () {
      if (!done) run(2);
    },
    function () {
      if (done) return;
      turn += 1;
      pick(false);
      draw(FROM);
    },
  );
  if (watched) {
    draw(FROM);
  } else {
    draw(TO);
    pick(true);
  }
})();
