/* =========================================================
   바이브 코딩 특강 · 슬라이드 동작
   - 챕터 페이지의 슬라이드 카드 목록을 슬라이드 제목에서 자동 생성
   - 주소 끝이 #3 이면 3번 슬라이드부터 발표 모드로 열림
   - ←/→ · PageUp/PageDown(프레젠터 리모컨) · Space 이동, Esc 목록, F 전체 화면
   ========================================================= */
(function () {
  var deck = document.querySelector('.deck');
  if (!deck) return;

  var slides = Array.prototype.slice.call(deck.children).filter(function (el) {
    return el.classList.contains('slide');
  });
  var deckTitle = deck.getAttribute('data-title') || document.title;
  var cur = 0;

  // 큰 화면에서 슬라이드가 차지하는 비율. 1이면 화면에 꽉 차고, 작을수록 둘레에 여백이 생긴다
  var FILL = 0.75;

  function titleOf(slide) {
    if (slide.dataset.title) return slide.dataset.title;
    var h = slide.querySelector('h1, h2');
    return h ? h.textContent.replace(/\s+/g, ' ').trim() : '';
  }

  // 소주제: data-section이 붙은 슬라이드부터 다음 data-section 전까지
  var section = '';
  var sectionOf = slides.map(function (slide) {
    if (slide.dataset.section) section = slide.dataset.section;
    return section;
  });

  // 화면 맨 아래 꼬리말(챕터 · 소주제 · 쪽 번호)
  var foot = document.createElement('div');
  foot.className = 'deck-foot';
  var footLeft = document.createElement('span');
  var footRight = document.createElement('span');
  footRight.className = 'no';
  foot.append(footLeft, footRight);

  // 챕터 페이지의 슬라이드 카드
  var grid = document.querySelector('[data-slide-grid]');
  if (grid) {
    slides.forEach(function (slide, i) {
      var a = document.createElement('a');
      a.className = 'slide-card';
      a.href = '#' + (i + 1);
      var n = document.createElement('span');
      n.className = 'n';
      n.textContent = String(i + 1).padStart(2, '0');
      var t = document.createElement('span');
      t.className = 't';
      t.textContent = titleOf(slide);
      a.append(n, t);
      grid.appendChild(a);
    });
  }
  document.querySelectorAll('[data-slide-count]').forEach(function (el) {
    el.textContent = slides.length;
  });

  // 발표 화면 조작 막대
  var bar = document.createElement('div');
  bar.className = 'deck-bar';
  bar.innerHTML =
    '<button type="button" data-act="prev" title="이전 (←)">←</button>' +
    '<span class="deck-count"></span>' +
    '<button type="button" data-act="next" title="다음 (→)">→</button>' +
    '<button type="button" data-act="list" title="목록 (Esc)">목록</button>' +
    '<button type="button" data-act="full" title="전체 화면 (F)">전체 화면</button>';
  var progress = document.createElement('div');
  progress.className = 'deck-progress';
  deck.append(foot, bar, progress);
  var count = bar.querySelector('.deck-count');

  function presenting() { return document.body.classList.contains('presenting'); }

  function fit() {
    var full = Math.min(window.innerWidth / 1280, window.innerHeight / 720);
    // 1280×720보다 작은 창에서는 꽉 채워 글자 크기를 지키고, 큰 화면에서는 FILL만큼만 키운다
    deck.style.setProperty('--scale', full <= 1 ? full : Math.max(1, full * FILL));
  }

  function show(i) {
    cur = Math.max(0, Math.min(slides.length - 1, i));
    slides.forEach(function (slide, j) { slide.classList.toggle('active', j === cur); });
    count.textContent = footRight.textContent = (cur + 1) + ' / ' + slides.length;
    footLeft.textContent = sectionOf[cur] ? deckTitle + ' · ' + sectionOf[cur] : deckTitle;
    progress.style.width = ((cur + 1) / slides.length) * 100 + '%';
    if (location.hash !== '#' + (cur + 1)) history.replaceState(null, '', '#' + (cur + 1));
  }

  function open(i) {
    document.body.classList.add('presenting');
    fit();
    show(i);
  }

  function close() {
    document.body.classList.remove('presenting');
    if (document.fullscreenElement) document.exitFullscreen();
    history.replaceState(null, '', location.pathname + location.search);
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen().catch(function () {});
  }

  function fromHash() {
    var m = /^#(\d+)$/.exec(location.hash);
    if (m) open(parseInt(m[1], 10) - 1);
    else if (presenting()) close();
  }

  window.addEventListener('hashchange', fromHash);
  window.addEventListener('resize', fit);

  document.addEventListener('keydown', function (e) {
    if (!presenting() || e.altKey || e.ctrlKey || e.metaKey) return;
    switch (e.key) {
      case 'ArrowRight': case 'ArrowDown': case 'PageDown': case ' ': case 'Enter':
        show(cur + 1); break;
      case 'ArrowLeft': case 'ArrowUp': case 'PageUp': case 'Backspace':
        show(cur - 1); break;
      case 'Home': show(0); break;
      case 'End': show(slides.length - 1); break;
      case 'Escape': close(); break;
      case 'f': case 'F': toggleFullscreen(); break;
      default: return;
    }
    e.preventDefault();
  });

  bar.addEventListener('click', function (e) {
    var act = e.target.getAttribute('data-act');
    if (act === 'prev') show(cur - 1);
    else if (act === 'next') show(cur + 1);
    else if (act === 'list') close();
    else if (act === 'full') toggleFullscreen();
  });

  // 마우스를 움직일 때만 조작 막대 표시
  var hideTimer;
  deck.addEventListener('mousemove', function () {
    deck.classList.add('show-ui');
    clearTimeout(hideTimer);
    hideTimer = setTimeout(function () { deck.classList.remove('show-ui'); }, 1800);
  });

  fromHash();
})();
