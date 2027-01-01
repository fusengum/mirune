/* 画面の表示（機能のページ）：項目にポインターを重ねるか選択すると、その表示の画像に切り替える */
(function () {
  document.querySelectorAll('[data-switch]').forEach(function (root) {
    var buttons = Array.prototype.slice.call(root.querySelectorAll('.switch button'));
    var images = Array.prototype.slice.call(root.querySelectorAll('.switch-shots img'));
    // 切り替えたときに待たないように、最初の項目に触れる前に読み込む
    images.forEach(function (image) {
      image.loading = 'eager';
    });

    function select(index) {
      buttons.forEach(function (button, i) {
        button.setAttribute('aria-pressed', String(i === index));
      });
      images.forEach(function (image, i) {
        image.classList.toggle('current', i === index);
        image.setAttribute('aria-hidden', String(i !== index));
      });
    }

    buttons.forEach(function (button, index) {
      ['click', 'focus'].forEach(function (type) {
        button.addEventListener(type, function () {
          select(index);
        });
      });
      button.addEventListener('pointerenter', function (event) {
        if (event.pointerType === 'mouse') select(index);
      });
    });
  });
})();
