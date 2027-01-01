/*
 * 全録に必要なHDDの容量の計算（必要なもののページ）。選択した条件から、種類ごとの容量と合計を計算式で表示し、
 * HDDの絵で使用する割合を示す。数字は「容量の目安」の表と同じ（地デジ1局あたり、DRは180 GB/日、変換済みは62 GB/日）。
 */
(function () {
  var root = document.querySelector('.hdd');
  if (!root) return;
  var DR_DAY = 180;
  var CONVERTED_DAY = 62;
  var CONVERTED_HOUR = 2.6;
  var FREE = 0.05;
  var CELLS = 120;
  var NS = 'http://www.w3.org/2000/svg';

  function $(name) {
    return root.querySelector('[data-hdd="' + name + '"]');
  }
  function value(name) {
    return Number(root.querySelector('[name="' + name + '"]').value);
  }

  // HDDの絵：ふたを外した3.5インチのHDD。円盤の1セルが容量の120分の1で、外側の列から内側へ使用する
  var SECTORS = 24;
  var RINGS = CELLS / SECTORS;
  var RIM = 105;
  var RING = 13;
  var CENTER = { x: 130, y: 134 };
  var PIVOT = { x: 212, y: 286 };
  var ARM = 150;
  var screw = function (x, y) {
    return (
      '<g class="hdd-screw" transform="translate(' +
      x +
      ' ' +
      y +
      ')"><circle r="7"/><path d="M-3.5 0h7M0-3.5v7"/></g>'
    );
  };
  var drive = $('drive');
  drive.innerHTML =
    '<rect class="hdd-case" x="1.5" y="1.5" width="257" height="369" rx="14"/>' +
    '<path class="hdd-rim" d="M28 12h204a16 16 0 0 1 16 16v300a32 32 0 0 1-32 32H44a32 32 0 0 1-32-32V28a16 16 0 0 1 16-16Z"/>' +
    screw(17, 17) +
    screw(243, 17) +
    screw(17, 355) +
    screw(243, 355) +
    '<circle class="hdd-platter" cx="130" cy="134" r="111"/>' +
    '<g data-hdd="cells"></g>' +
    '<g class="hdd-shine"><path d="M130 134 100 27a111 111 0 0 1 60 0ZM130 134 100 241a111 111 0 0 0 60 0Z"/></g>' +
    '<circle class="hdd-hub" cx="130" cy="134" r="34"/><circle class="hdd-hub-cap" cx="130" cy="134" r="23"/>' +
    [0, 60, 120, 180, 240, 300]
      .map(function (a) {
        var t = (a * Math.PI) / 180;
        return (
          '<circle class="hdd-dot-hole" cx="' +
          (130 + 14 * Math.cos(t)) +
          '" cy="' +
          (134 + 14 * Math.sin(t)) +
          '" r="2.6"/>'
        );
      })
      .join('') +
    '<path class="hdd-magnet" d="M166 306q44-20 78 2v28q0 16-16 16h-46q-16 0-16-16Z"/>' +
    '<g transform="translate(212 286)"><g class="hdd-arm" data-hdd="arm"><path d="M0-13 L132-4 L150-5 V5 L132 4 L0 13Z"/></g>' +
    '<circle class="hdd-pivot" r="19"/><circle class="hdd-pivot-cap" r="8"/></g>' +
    '<rect class="hdd-label" x="26" y="266" width="126" height="84" rx="5"/>' +
    '<path class="hdd-barcode" d="M38 322v18M42 322v18M48 322v18M51 322v18M57 322v18M63 322v18M66 322v18M72 322v18M78 322v18M81 322v18"/>' +
    '<text class="hdd-label-name" x="38" y="287">HDD</text><text class="hdd-label-size" x="38" y="313" data-hdd="label"></text>' +
    '<circle class="hdd-led" cx="138" cy="281" r="5"/>';

  var cells = [];
  function point(radius, sector) {
    var t = (sector / SECTORS) * 2 * Math.PI - Math.PI / 2;
    return (
      (CENTER.x + radius * Math.cos(t)).toFixed(2) +
      ' ' +
      (CENTER.y + radius * Math.sin(t)).toFixed(2)
    );
  }
  for (var i = 0; i < CELLS; i++) {
    var outer = RIM - Math.floor(i / SECTORS) * RING;
    var inner = outer - RING;
    var sector = i % SECTORS;
    var cell = document.createElementNS(NS, 'path');
    cell.setAttribute(
      'd',
      'M' +
        point(outer, sector) +
        'A' +
        outer +
        ' ' +
        outer +
        ' 0 0 1 ' +
        point(outer, sector + 1) +
        'L' +
        point(inner, sector + 1) +
        'A' +
        inner +
        ' ' +
        inner +
        ' 0 0 0 ' +
        point(inner, sector) +
        'Z',
    );
    cell.setAttribute('class', 'hdd-cell');
    cells.push($('cells').appendChild(cell));
  }

  // ヘッドを、番号のセルがある列の上に移動する（腕の長さと、軸から円盤の中心までの距離から角度を求める）
  function seek(index) {
    var ring = Math.min(RINGS - 1, Math.max(0, Math.floor(index / SECTORS)));
    var r = RIM - (ring + 0.5) * RING;
    var dx = CENTER.x - PIVOT.x;
    var dy = CENTER.y - PIVOT.y;
    var d = Math.sqrt(dx * dx + dy * dy);
    var turn = Math.acos((ARM * ARM + d * d - r * r) / (2 * ARM * d));
    $('arm').style.transform = 'rotate(' + ((Math.atan2(dy, dx) + turn) * 180) / Math.PI + 'deg)';
  }

  // 1 TB未満はGB、以上はTB。有効数字は2桁まで
  function size(gb) {
    if (gb < 995) return Math.round(gb / 10) * 10 + ' GB';
    var tb = gb / 1000;
    return (tb < 9.95 ? tb.toFixed(1).replace(/\.0$/, '') : Math.round(tb)) + ' TB';
  }

  // 1本の番組を視聴できる期間のバー：DRと変換済みの両方がある期間、片方のみの期間、削除のあと
  function drawSpan(drDays, retention) {
    var both = Math.min(drDays, retention);
    var all = Math.max(drDays, retention);
    $('span').textContent = '放送から' + all + '日間';
    $('now-span').textContent = '放送から' + all + '日間';
    $('span-both').textContent = 'DR・変換済み（' + both + '日間）';
    $('span-one').textContent =
      (drDays > retention ? 'DRのみ' : '変換済みのみ') + '（' + all + '日目まで）';
    $('span-one').hidden = both === all;
    $('span-one').dataset.kind = drDays > retention ? 'dr' : 'converted';
  }

  function update() {
    var stations = value('stations');
    var drDays = value('dr');
    var retention = value('retention');
    var hours = value('keep');
    var capacity = value('capacity') * 1000;
    var parts = [
      ['dr', stations * DR_DAY * drDays, stations + '局 × ' + drDays + '日 × ' + DR_DAY + ' GB'],
      [
        'converted',
        stations * CONVERTED_DAY * retention,
        stations + '局 × ' + retention + '日 × ' + CONVERTED_DAY + ' GB',
      ],
      ['kept', hours * CONVERTED_HOUR, hours + '時間 × ' + CONVERTED_HOUR + ' GB'],
    ];
    var total = 0;
    var index = 0;
    cells.forEach(function (cell) {
      cell.dataset.kind = '';
    });
    parts.forEach(function (part) {
      total += part[1];
      $(part[0]).textContent = size(part[1]);
      $(part[0] + '-formula').textContent = part[2];
      $('now-' + part[0]).style.width = (part[1] / capacity) * 100 + '%';
      var end = Math.min(CELLS, Math.round((total / capacity) * CELLS));
      for (; index < end; index++) cells[index].dataset.kind = part[0];
    });
    $('kept').closest('div').hidden = hours === 0;
    seek(Math.max(0, index - 1));
    root.querySelectorAll('[data-step]').forEach(function (button) {
      var select = button.parentNode.querySelector('select');
      var end = button.dataset.step === '1' ? select.length - 1 : 0;
      button.setAttribute('aria-disabled', String(select.selectedIndex === end));
    });
    drawSpan(drDays, retention);

    var limit = capacity * (1 - FREE);
    $('total').textContent = '約' + size(total);
    $('capacity').textContent = size(capacity);
    $('now-total').textContent = '約' + size(total);
    $('now-state').textContent =
      total > limit ? size(capacity) + 'では不足' : size(capacity) + 'に収まります';
    $('now-state').dataset.tone = total > limit ? 'warn' : '';
    $('label').textContent = size(capacity);
    var out = $('message');
    out.dataset.tone = total > limit ? 'warn' : '';
    out.textContent =
      total > limit
        ? size(capacity) +
          'では不足します。HDDを追加するか、期間を短縮してください。このままでも全録できますが、空きが少なくなると、期間の前に古い番組から自動で削除します。'
        : size(capacity) + 'に収まります。残りは約' + size(capacity - total) + 'です。';
  }

  root.querySelectorAll('select').forEach(function (select) {
    select.addEventListener('change', update);
  });
  // スマホでは、選択欄の両端のボタンで1つずつ変更する
  root.querySelectorAll('[data-step]').forEach(function (button) {
    button.addEventListener('click', function () {
      var select = button.parentNode.querySelector('select');
      var next = select.selectedIndex + Number(button.dataset.step);
      if (next < 0 || next >= select.length) return;
      select.selectedIndex = next;
      update();
    });
  });
  // 右下の「先頭へ戻る」が右端のボタンに重ならないように、計算を表示している間は隠す（スマホのみ。style.css）
  if (window.IntersectionObserver) {
    new IntersectionObserver(function (entries) {
      document.documentElement.classList.toggle('hdd-open', entries[0].isIntersecting);
    }).observe(root.querySelector('.hdd-controls'));
  }
  root.hidden = false;
  update();
})();
