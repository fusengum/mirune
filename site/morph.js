/*
 * イマーシブのページのヒーロー。通常のホームを画面いっぱいに表示し、部品が動いてイマーシブのホームに組み変わったあと、
 * その画面をぼかして背景にし、ページの見出しを表示する。
 * 部品ごとに、通常（n）とイマーシブ（i）の位置・大きさ・色を持つ。座標は、PCの画面が幅960、スマホの画面が幅390。
 * 番組と局は架空のもの（images/n-home.webp、im-home.webp、p-home.webp、imp-home.webpと同じ）。
 * 最初の描画の前に動かすため、ヒーローの直後で読み込む
 */
(function () {
  var root = document.querySelector('.morph');
  if (!root) return;
  var stage = root.querySelector('.morph-stage');
  var control = root.querySelector('.morph-control');
  var html = document.documentElement;
  var reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var INK = '#1a1d23';
  var SUB = '#5a6372';
  var WHITE = '#f2f4f8';
  var parts = [];

  // 部品を足す。nとiは {x, y, w, h, s（縮尺）, o（不透明度）, f（文字の大きさ）, c（文字の色）, bg, r（角丸）}
  function add(className, html, n, i, delay) {
    var el = document.createElement('div');
    el.className = 'morph-part ' + className;
    el.innerHTML = html;
    el.style.transitionDelay = (delay || 0) + 'ms';
    stage.appendChild(el);
    parts.push({ el: el, n: n, i: i });
  }
  function apply(part, state) {
    var v = part[state === 'n' ? 'n' : 'i'];
    var style = part.el.style;
    style.transform = 'translate(' + v.x + 'px,' + v.y + 'px) scale(' + (v.s || 1) + ')';
    if (v.w) style.width = v.w + 'px';
    if (v.h) style.height = v.h + 'px';
    style.opacity = v.o === undefined ? 1 : v.o;
    if (v.f) style.fontSize = v.f + 'px';
    if (v.c) style.color = v.c;
    if (v.bg) style.backgroundColor = v.bg;
    if (v.r !== undefined) style.borderRadius = v.r + 'px';
  }
  function icon(name) {
    return '<svg viewBox="0 0 24 24"><use href="images/icons.svg#' + name + '" /></svg>';
  }
  function tile(name, text, iconName, color) {
    return (
      '<i style="background:' +
      color +
      '">' +
      icon(iconName) +
      '</i><span><b>' +
      name +
      '</b>' +
      text +
      '</span>'
    );
  }

  // 続きから視聴の番組：名前、日時と局、ジャンル、ジャンルの色、残りの時間、再生した割合、局
  var ROWS = [
    [
      '連続ドラマ「ひだまりの家」 第7話',
      '12/6（日）21:00（1時間）　こもれびテレビ',
      'ドラマ',
      '#fbe1e7',
      '残り40分',
      33,
      'こもれびテレビ',
    ],
    [
      '深夜の映画「港の灯り」',
      '12/6（日）23:30（1時間10分）　みるね総合',
      '映画',
      '#ddf1f2',
      '残り27分',
      62,
      'みるね総合',
    ],
    [
      '週末の旅ガイド',
      '12/6（日）20:00（1時間）　こもれびテレビ',
      'バラエティ',
      '#fff3c4',
      '残り45分',
      25,
      'こもれびテレビ',
    ],
    [
      'ドキュメント 工場の朝',
      '12/6（日）20:00（1時間）　みずうみテレビ',
      'ドキュメンタリー',
      '#fce7d6',
      '残り19分',
      68,
      'みずうみテレビ',
    ],
  ];
  var LEAD =
    '<p><em>おすすめ</em>スキした社会・時事と同じジャンル</p><strong>ふるさと便り</strong><p>みるね総合　11/30（月）17:00（1時間10分）　ドキュメンタリー・教養</p><p>各地の放送局が、地域の話題をお届けします。</p><div><b>▶ 再生する</b><i>詳細</i></div>';
  function thumb(number, percent) {
    return (
      '<img src="images/morph-' + number + '.webp" alt="" /><u style="width:' + percent + '%"></u>'
    );
  }

  // PCの画面
  function desktop() {
    // 大きな画像：「おすすめ」のタイルが広がる
    add(
      'morph-hero',
      '<img src="images/im-art.webp" alt="" />',
      { x: 577, y: 95, w: 179, h: 67, bg: '#ffffff', r: 7 },
      { x: 0, y: 0, w: 960, h: 430, bg: '#0b0d12', r: 0 },
      150,
    );
    add(
      'morph-tile',
      tile('おすすめ', '好みに合う番組', 'star', '#e3ecff'),
      { x: 577, y: 95 },
      { x: 577, y: 95, o: 0 },
      60,
    );
    // 上のメニューのバーと、全録の状態
    add('morph-header', '', { x: 0, y: 0, w: 960, h: 38 }, { x: 0, y: -10, w: 960, h: 38, o: 0 });
    add(
      'morph-status',
      '全録　<b>7チャンネルを録画中</b>　　空き容量　<b>6.1 TB（76 %）</b>',
      { x: 16, y: 51, w: 928, h: 30 },
      { x: 16, y: -44, w: 928, h: 30, o: 0 },
    );
    // ほかのタイルは、メニューと右上のアイコンに収まる
    [
      ['番組表', '日付と局で選択', 'list', '#e3ecff', 16, 187, 10],
      ['録画一覧', '予約と残した番組', 'film', '#ece3fa', 203, 237, 10],
      ['検索', '番組名や出演者', 'search', '#ddf2e2', 390, 856, 10],
      ['設定', '各種の設定', 'sliders', '#eceff3', 765, 903, 10],
    ].forEach(function (t, k) {
      add(
        'morph-tile morph-box',
        tile(t[0], t[1], t[2], t[3]),
        { x: t[4], y: 95 },
        { x: t[5], y: t[6], s: 0.2, o: 0 },
        60 + k * 40,
      );
    });

    // 上のメニュー
    add(
      'morph-pill',
      '',
      { x: 95, y: 5, w: 46, h: 28, bg: '#e3ecff', r: 5 },
      { x: 138, y: 39, w: 33, h: 2, bg: '#3b82f6', r: 1 },
      80,
    );
    add(
      '',
      '<img src="images/icon.svg" alt="" />',
      { x: 16, y: 10, w: 18, h: 18 },
      { x: 32, y: 11, w: 20, h: 20 },
      80,
    );
    add(
      'morph-text morph-bold',
      'Mirune',
      { x: 39, y: 8, f: 14, c: INK },
      { x: 58, y: 10, f: 15, c: WHITE },
      80,
    );
    [
      ['ホーム', 103, 138, 1],
      ['番組表', 150, 187, 1],
      ['録画一覧', 197, 237, 1],
      ['検索', 255, 700, 0],
      ['予約', 292, 320, 0],
      ['キャプチャ', 329, 350, 0],
      ['設定', 396, 410, 0],
    ].forEach(function (m) {
      add(
        'morph-text' + (m[0] === 'ホーム' ? ' morph-bold' : ''),
        m[0],
        { x: m[1], y: 11, f: 10, c: INK },
        { x: m[2], y: 13, f: 11, c: WHITE, o: m[3] },
        80,
      );
    });
    add(
      'morph-icon',
      icon('search'),
      { x: 262, y: 11, w: 16, h: 16, o: 0, c: INK },
      { x: 859, y: 13, w: 17, h: 17, c: WHITE },
      120,
    );
    add(
      'morph-user',
      '',
      { x: 865, y: 5, w: 79, h: 28, r: 14 },
      { x: 903, y: 9, w: 25, h: 25, r: 13, o: 0 },
      80,
    );
    add(
      'morph-avatar',
      'ふ',
      { x: 868, y: 8, w: 22, h: 22, f: 11 },
      { x: 903, y: 9, w: 25, h: 25, f: 12 },
      80,
    );
    add(
      'morph-text',
      'ふうせん',
      { x: 895, y: 11, f: 10, c: INK },
      { x: 890, y: 13, f: 10, c: WHITE, o: 0 },
      0,
    );

    // 大きな画像の上の文字
    add('morph-lead', LEAD, { x: 32, y: 175, o: 0 }, { x: 32, y: 143 }, 760);

    // 続きから視聴：一覧の行が、カードの列になる
    add(
      'morph-list',
      '',
      { x: 16, y: 208, w: 928, h: 307 },
      { x: 16, y: 380, w: 928, h: 307, o: 0 },
      60,
    );
    add(
      'morph-text morph-bold',
      '続きから視聴',
      { x: 16, y: 178, f: 14, c: INK },
      { x: 32, y: 344, f: 13, c: WHITE },
      200,
    );
    ROWS.forEach(function (r, k) {
      var y = 208 + k * 76.7;
      var x = 32 + k * 164;
      var d = 240 + k * 70;
      add(
        'morph-thumb',
        thumb(k + 1, r[5]),
        { x: 27, y: y + 8, w: 107, h: 60, r: 3 },
        { x: x, y: 375, w: 157, h: 88, r: 7 },
        d,
      );
      add(
        'morph-text morph-bold',
        r[0],
        { x: 146, y: y + 10, f: 11.5, c: INK },
        { x: x, y: 467, f: 9.5, c: WHITE },
        d,
      );
      add(
        'morph-text',
        r[1],
        { x: 146, y: y + 30, f: 9.5, c: SUB },
        { x: x, y: 483, f: 8, c: SUB, o: 0 },
        d,
      );
      add(
        'morph-badge',
        r[2],
        { x: 146, y: y + 50, bg: r[3] },
        { x: x, y: 470, bg: r[3], o: 0 },
        d - 150,
      );
      add(
        'morph-text',
        r[4],
        { x: 146, y: y + 30, f: 8, c: '#a7b0bf', o: 0 },
        { x: x, y: 483, f: 8.5, c: '#a7b0bf' },
        d + 250,
      );
      add(
        'morph-button',
        '残す',
        { x: 790, y: y + 24, w: 60, h: 28, r: 4 },
        { x: x + 126, y: 381, w: 25, h: 14, r: 3, o: 0 },
        d - 100,
      );
      add(
        'morph-button',
        '視聴済み',
        { x: 858, y: y + 24, w: 70, h: 28, r: 4 },
        { x: x + 120, y: 400, w: 25, h: 14, r: 3, o: 0 },
        d - 100,
      );
    });

    // 新しく録画された番組 → おすすめの列
    add(
      'morph-list morph-list-next',
      '',
      { x: 16, y: 561, w: 928, h: 600 },
      { x: 16, y: 640, w: 928, h: 600, o: 0 },
      60,
    );
    add(
      'morph-text morph-bold',
      '新しく録画された番組',
      { x: 16, y: 531, f: 14, c: INK },
      { x: 32, y: 520, f: 13, c: WHITE, o: 0 },
      100,
    );
    add(
      'morph-text morph-bold',
      'おすすめ',
      { x: 16, y: 531, f: 14, c: INK, o: 0 },
      { x: 32, y: 520, f: 13, c: WHITE },
      350,
    );
    for (var j = 0; j < 6; j++) {
      add(
        'morph-thumb',
        '<img src="images/morph-' + (j + 5) + '.webp" alt="" />',
        { x: 27, y: 569 + j * 76.7, w: 107, h: 60, r: 3 },
        { x: 32 + j * 164, y: 549, w: 157, h: 88, r: 7 },
        340 + j * 60,
      );
    }
    add(
      'morph-text morph-bold',
      'クイズ「ことばの森」',
      { x: 146, y: 572, f: 11.5, c: INK },
      { x: 32, y: 600, f: 9.5, c: WHITE, o: 0 },
      60,
    );
  }

  // スマホの画面。Hは画面の高さ（下のタブの位置が変わる）
  function phone(H) {
    var TABS = [
      ['ホーム', '<path d="M4 11l8-7 8 7v9h-5v-6H9v6H4z"/>'],
      ['番組表', '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M4 10h16M9 5v14"/>'],
      ['録画一覧', '<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>'],
      ['検索', '<circle cx="11" cy="11" r="6.5"/><path d="m20.500 20.500-4.500-4.500"/>'],
      ['その他', '<path d="M5 12h.01M12 12h.01M19 12h.01"/>'],
    ];
    var rail = H - 242;

    add(
      'morph-list morph-panel',
      '',
      { x: 0, y: 425, w: 390, h: H },
      { x: 0, y: H - 100, w: 390, h: H, o: 0 },
      60,
    );
    add(
      'morph-hero morph-hero-sp',
      '<img src="images/im-art.webp" alt="" />',
      { x: 199, y: 231, w: 175, h: 100, bg: '#ffffff', r: 8 },
      { x: 0, y: 0, w: 390, h: H - 255, bg: '#0b0d12', r: 0 },
      150,
    );
    add(
      'morph-tile morph-tile-sp',
      tile('おすすめ', '好みに合う番組と、<br />よく視聴する<br />シリーズ', 'star', '#e3ecff'),
      { x: 199, y: 231 },
      { x: 199, y: 231, o: 0 },
      60,
    );
    add(
      'morph-status morph-status-sp',
      '全録　<b>7チャンネルを録画中</b><br />空き容量　<b>6.1 TB（76 %）</b>　変換待ち　<b>なし</b><br /><b>全録の状態　›</b>',
      { x: 16, y: 12, w: 358, h: 95 },
      { x: 16, y: -120, w: 358, h: 95, o: 0 },
    );
    [
      ['番組表', '日付とチャンネル<br />で選択する', 'list', '#e3ecff', 16, 123, 175, 100, 98],
      [
        '録画一覧',
        '予約で録画した番<br />組と残した番組',
        'film',
        '#ece3fa',
        199,
        123,
        175,
        100,
        176,
      ],
      ['検索', '番組名や出演者<br />から検索', 'search', '#ddf2e2', 16, 231, 175, 100, 254],
      ['設定', '全録の状態と各種の設定', 'sliders', '#eceff3', 16, 339, 358, 70, 332],
    ].forEach(function (t, k) {
      add(
        'morph-tile morph-tile-sp morph-box',
        tile(t[0], t[1], t[2], t[3]),
        { x: t[4], y: t[5], w: t[6], h: t[7] },
        { x: t[8], y: H - 56, w: t[6], h: t[7], s: 0.2, o: 0 },
        60 + k * 50,
      );
    });
    add(
      'morph-lead morph-lead-sp',
      LEAD,
      { x: 0, y: rail - 230, o: 0 },
      { x: 0, y: rail - 265 },
      760,
    );
    add(
      'morph-text morph-bold',
      '続きから視聴',
      { x: 16, y: 450, f: 16.5, c: INK },
      { x: 20, y: rail, f: 17, c: WHITE },
      200,
    );
    ROWS.forEach(function (r, k) {
      var y = 494 + k * 112;
      var x = 20 + k * 250;
      var d = 240 + k * 80;
      add(
        'morph-thumb',
        thumb(k + 1, r[5]),
        { x: 16, y: y + 11, w: 112, h: 63, r: 3 },
        { x: x, y: rail + 33, w: 240, h: 135, r: 12 },
        d,
      );
      add(
        'morph-text',
        r[0],
        { x: 140, y: y + 8, f: 14, c: INK },
        { x: x, y: rail + 150, f: 14, c: WHITE, o: 0 },
        d - 100,
      );
      add(
        'morph-text',
        r[1].replace('　', '<br />'),
        { x: 140, y: y + 32, f: 11.5, c: SUB },
        { x: x, y: rail + 150, f: 11.5, c: SUB, o: 0 },
        d - 100,
      );
      add(
        'morph-badge',
        r[2],
        { x: 140, y: y + 74, bg: r[3] },
        { x: x, y: rail + 130, bg: r[3], o: 0 },
        d - 150,
      );
      add(
        'morph-text morph-bold morph-shadow',
        r[6],
        { x: 16, y: y + 11, f: 10, c: WHITE, o: 0 },
        { x: x + 9, y: rail + 40, f: 12, c: WHITE },
        d + 250,
      );
      add(
        'morph-keep',
        '<svg viewBox="0 0 24 24"><use href="images/icons.svg#keep" /></svg>',
        { x: 350, y: y + 14, w: 22, h: 22 },
        { x: x + 205, y: rail + 38, w: 22, h: 22, o: 0 },
        d - 100,
      );
    });
    add(
      'morph-tabbar',
      '',
      { x: 0, y: H - 64, w: 390, h: 64, bg: '#ffffff' },
      { x: 0, y: H - 64, w: 390, h: 64, bg: '#151922' },
      80,
    );
    add(
      'morph-pill',
      '',
      { x: 4, y: H - 58, w: 70, h: 52, bg: '#ffffff', r: 14 },
      { x: 4, y: H - 58, w: 70, h: 52, bg: '#22314f', r: 14 },
      80,
    );
    TABS.forEach(function (t, k) {
      add(
        'morph-tab',
        '<svg viewBox="0 0 24 24">' + t[1].replace(/\.500/g, '.5') + '</svg>' + t[0],
        { x: k * 78, y: H - 54, c: k === 0 ? '#1d4ed8' : SUB },
        { x: k * 78, y: H - 54, c: k === 0 ? '#8ab4ff' : '#a7b0bf' },
        80,
      );
    });
  }

  // state：n＝通常、i＝イマーシブ、h＝イマーシブをぼかして、ページの見出しを表示
  function show(state) {
    root.dataset.state = state;
    html.classList.toggle('morph-playing', state !== 'h');
    control.textContent = state === 'h' ? 'もう一度再生' : 'スキップ';
    parts.forEach(function (part) {
      apply(part, state);
    });
  }

  // withoutMovingのあとの変更は、動かさずに反映する。moveFromNextFrameで、また動くようにする
  function withoutMoving() {
    root.classList.remove('is-ready');
    html.classList.remove('morph-ready');
  }
  function moveFromNextFrame() {
    stage.getBoundingClientRect();
    window.requestAnimationFrame(function () {
      root.classList.add('is-ready');
      html.classList.add('morph-ready');
    });
  }

  // 幅に合わせて部品を置き直す。動かさずに、今の状態にする
  var size = '';
  function build() {
    var now = root.clientWidth + 'x' + root.clientHeight;
    if (now === size) return;
    size = now;
    var base = root.clientWidth < 640 ? 390 : 960;
    var scale = root.clientWidth / base;
    var H = Math.round(root.clientHeight / scale);
    withoutMoving();
    stage.textContent = '';
    parts = [];
    stage.style.width = base + 'px';
    stage.style.height = H + 'px';
    stage.style.transform = 'scale(' + scale + ')';
    if (base === 390) phone(H);
    else desktop();
    show(root.dataset.state);
    moveFromNextFrame();
  }
  window.addEventListener('resize', build);

  var timers = [];
  function later(ms, run) {
    timers.push(window.setTimeout(run, ms));
  }
  function finish() {
    timers.forEach(window.clearTimeout);
    timers = [];
    show('h');
  }
  function play() {
    timers.forEach(window.clearTimeout);
    timers = [];
    window.scrollTo(0, 0);
    // もう一度再生するときは、巻き戻さずに、通常の画面から始める
    withoutMoving();
    show('n');
    moveFromNextFrame();
    later(reduced ? 1500 : 1400, function () {
      show('i');
      later(reduced ? 1500 : 2700, finish);
    });
  }
  // 始まりの演出とページの遷移（intro.js、transition.js）が終わってから動かす
  function start() {
    if (html.hasAttribute('data-intro') || html.hasAttribute('data-transition')) later(100, start);
    else play();
  }

  control.addEventListener('click', function () {
    if (root.dataset.state === 'h') play();
    else finish();
  });
  window.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && root.dataset.state !== 'h') finish();
  });

  // ページの途中を開いたときと、動きを減らす設定では、見出しを表示した状態から始める
  var auto = !reduced && !window.location.hash && window.scrollY < 10;
  root.dataset.state = auto ? 'n' : 'h';
  root.classList.add('has-morph');
  control.hidden = false;
  build();
  if (auto) start();
})();
