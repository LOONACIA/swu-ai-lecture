// 강의용 컴퓨터: 올라온 앱 목록, 발표자 · 다음 순서 추첨, 앱 실행
// 순서를 한꺼번에 정하지 않는다. 늘 '지금 발표'와 '다음 순서' 두 사람만 정해 두고,
// 한 사람이 끝날 때마다 남은 사람 중에서 다음 순서를 새로 뽑는다.
import {
  BASE, KEEP_PREFIX, GitHub, loadConfig, decryptToken, normalizeCode, savedCode, saveCode,
  listApps, prepareRun, ensureWorker, pickRandom, formatTime, sleep, h, fill,
} from './core.js';

const POLL_MS = 8000;
const $ = (id) => document.getElementById(id);

let cfg = null;
let gh = null;
let classCode = '';
const items = new Map();   // id → 앱
const memo = new Map();    // 커밋 sha → 앱 (목록 갱신 때 다시 묻지 않기)
let stateKey = '';
let state = emptyState();
let polling = false;
const spinning = new Set(); // 이름이 돌고 있는 칸: 'now' | 'next'

// 실행 화면
let stageMode = null;      // 'turn' = 지금 발표, 'view' = 목록에서 눌러 보기
let runningId = null;
let runningUrl = null;
let lastRunId = null;
let timerId = null;
let startedAt = 0;

init();

function emptyState() {
  // later: '나중에'를 누른 사람. 남은 사람이 모두 끝난 뒤 누른 순서대로 다시 차례가 온다.
  return { current: null, next: null, done: [], later: [] };
}

async function init() {
  ensureWorker().catch((err) => console.warn(err));
  try {
    cfg = await loadConfig();
  } catch (err) {
    $('fatal').hidden = false;
    fill($('fatal').firstElementChild, h('b', null, err.message), err.detail ? h('p', null, err.detail) : null);
    return;
  }
  $('brand').textContent = cfg.title;
  document.title = `발표 화면 · ${cfg.title}`;
  stateKey = `${KEEP_PREFIX}present2:${cfg.owner}/${cfg.repo}`;
  state = loadState();
  wire();

  const saved = savedCode();
  if (!(saved && (await unlock(saved)))) $('lock').hidden = false;
}

async function unlock(code) {
  if (gh) return true;
  try {
    const token = await decryptToken(cfg, code);
    classCode = normalizeCode(code);
    saveCode(classCode);
    gh = new GitHub(cfg, token);
  } catch (err) {
    $('lock-msg').textContent = err.message;
    return false;
  }
  $('lock').hidden = true;
  $('board').hidden = false;
  const url = BASE.href.replace(/^https?:\/\//, '').replace(/\/$/, '');
  $('where-url').textContent = url;
  $('empty-url').textContent = url;
  await poll();
  setInterval(poll, POLL_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
  return true;
}

function wire() {
  $('lock-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('lock-msg').textContent = '';
    await unlock($('lock-code').value);
  });
  $('where-toggle').addEventListener('click', () => {
    const shown = $('where-toggle').textContent === '숨기기';
    $('where-code').textContent = shown ? '••••••' : classCode;
    $('where-toggle').textContent = shown ? '보이기' : '숨기기';
  });
  $('reset').addEventListener('click', () => {
    if (!confirm('발표자 · 다음 순서와 발표 끝 표시를 모두 지우고 처음부터 추첨할까요?')) return;
    state = emptyState();
    saveState();
    render();
  });
  $('fs').addEventListener('click', toggleFullscreen);
  $('st-fs').addEventListener('click', toggleFullscreen);
  document.addEventListener('fullscreenchange', () => {
    const label = document.fullscreenElement ? '전체 화면 끄기' : '전체 화면';
    $('fs').textContent = label;
    $('st-fs').textContent = label;
  });

  $('begin').addEventListener('click', begin);
  $('start').addEventListener('click', () => { if (state.current && !spinning.size) launch(state.current, 'turn'); });
  $('later').addEventListener('click', () => { if (!spinning.size) defer(); });

  $('st-done').addEventListener('click', () => { closeStage(); finish(); });
  $('st-later').addEventListener('click', () => { closeStage(); defer(); });
  $('st-close').addEventListener('click', closeStage);
  $('st-reload').addEventListener('click', () => {
    if (!runningUrl) return;
    try { $('frame').contentWindow.location.reload(); } catch { $('frame').src = runningUrl; }
  });
  $('st-tab').addEventListener('click', () => { if (runningUrl) window.open(runningUrl, '_blank'); });
  $('frame').addEventListener('load', () => {
    if ($('frame').src.startsWith('about:')) return;
    $('st-cover').hidden = true;
  });

  // 목록 화면에서 Enter · → · PageDown(프레젠터 리모컨)으로 발표 시작
  document.addEventListener('keydown', (e) => {
    if (!$('stage').hidden || $('board').hidden || spinning.size) return;
    if (e.target.closest?.('input, button, select, textarea')) return;
    if (!['Enter', 'ArrowRight', 'PageDown'].includes(e.key)) return;
    e.preventDefault();
    if (state.current) launch(state.current, 'turn');
    else if (!$('intro').hidden && !$('begin').hidden) begin();
  });
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => {});
}

/* ---------- 상태 저장 ---------- */
// 학생 앱이 같은 주소에서 돌아가므로 앱이 localStorage.clear()를 부를 수도 있다.
// 그래서 메모리의 state를 기준으로 삼고, 바뀔 때마다 다시 적어 둔다.

function loadState() {
  try {
    const s = JSON.parse(localStorage.getItem(stateKey));
    if (s && Array.isArray(s.done) && Array.isArray(s.later)) return { ...emptyState(), ...s };
  } catch { /* 처음이면 비어 있음 */ }
  return emptyState();
}

function saveState() {
  try { localStorage.setItem(stateKey, JSON.stringify(state)); } catch { /* 저장 못 해도 화면은 동작 */ }
}

/* ---------- 목록 갱신 ---------- */

async function poll() {
  if (polling || !gh || document.hidden) return;
  polling = true;
  try {
    const list = await listApps(gh, memo);
    items.clear();
    for (const it of list) items.set(it.id, it);
    const drewNext = reconcile();
    saveState();
    render();
    if (drewNext) reveal('next');
    const t = new Date();
    setSync(`${t.toTimeString().slice(0, 8)} 갱신`, false);
  } catch (err) {
    setSync(err.code === 'auth' ? '권한 만료: 토큰을 확인해 주세요' : '연결이 불안정해요. 다시 시도 중…', true);
  } finally {
    polling = false;
  }
}

function setSync(text, isError) {
  $('sync').textContent = text;
  $('sync').classList.toggle('err', isError);
}

// 목록이 바뀐 뒤 상태를 맞춘다. 다음 순서가 비어 있었는데 새로 올린 사람이 생기면 뽑는다.
function reconcile() {
  if (!items.size || spinning.size) return false;
  if (state.current && !items.has(state.current)) { state.current = state.next; state.next = null; }
  if (state.next && !items.has(state.next)) state.next = null;
  state.later = state.later.filter((id) => items.has(id));
  if (state.current && !state.next) {
    state.next = drawOne();
    return !!state.next;
  }
  return false;
}

/* ---------- 추첨 ---------- */

// 아직 뽑히지 않은 사람 ('나중에'를 누른 사람은 빼고)
function waiting() {
  const taken = new Set([state.current, state.next, ...state.done, ...state.later]);
  return [...items.keys()].filter((id) => !taken.has(id));
}

function drawOne() {
  const pool = waiting();
  if (pool.length) return pickRandom(pool);
  while (state.later.length) {
    const id = state.later.shift();
    if (items.has(id)) return id;
  }
  return null;
}

async function begin() {
  if (spinning.size || state.current) return;
  state.current = drawOne();
  state.next = state.current ? drawOne() : null;
  saveState();
  hold('next'); // 발표자가 정해질 때까지 다음 순서는 가려 둔다
  render();
  await reveal('now');
  await reveal('next');
  prefetchCurrent();
}

// 발표 끝: 다음 순서가 발표자로 올라가고, 다음 순서를 새로 뽑는다
function finish() {
  if (!state.current) return;
  if (!state.done.includes(state.current)) state.done.push(state.current);
  advance();
}

// 나중에: 지금 발표자는 남은 사람이 모두 끝난 뒤로
function defer() {
  if (!state.current) return;
  state.later.push(state.current);
  advance();
}

async function advance() {
  const promoted = state.next;
  state.current = promoted;
  state.next = null;
  if (!state.current) state.current = drawOne();
  state.next = state.current ? drawOne() : null;
  saveState();
  if (!promoted && state.current) hold('next');
  render();
  if (!promoted && state.current) await reveal('now');
  await reveal('next');
  prefetchCurrent();
}

// 아직 공개하지 않은 칸: 이름 대신 ?를 보여 준다
function hold(slot) {
  spinning.add(slot);
  $(`${slot}-name`).textContent = '?';
  $(`${slot}-name`).classList.add('spin');
  $(`${slot}-title`).textContent = '';
}

// 칸의 이름을 잠시 돌리다가 뽑힌 사람에서 멈춘다
async function reveal(slot) {
  const id = slot === 'now' ? state.current : state.next;
  const nameEl = $(`${slot}-name`);
  if (!id || $('board').hidden) {
    spinning.delete(slot);
    nameEl.classList.remove('spin');
    render();
    return;
  }
  // 뽑힌 사람과, 아직 뽑힐 수 있었던 사람들의 이름을 돌린다
  const held = slot === 'now' && spinning.has('next') && state.next ? [state.next] : [];
  const names = [...new Set([...waiting(), ...held, id])].map((x) => items.get(x)?.name).filter(Boolean);
  if (names.length > 1 && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    spinning.add(slot);
    render();
    nameEl.classList.add('spin');
    $(`${slot}-title`).textContent = '';
    let delay = 45;
    const end = performance.now() + 1500;
    let last = '';
    while (performance.now() < end) {
      const pick = names.length > 1 ? pickRandom(names.filter((n) => n !== last)) : names[0];
      nameEl.textContent = pick;
      last = pick;
      await sleep(delay);
      delay = Math.min(240, delay * 1.13);
    }
  }
  nameEl.classList.remove('spin');
  spinning.delete(slot);
  render();
  nameEl.classList.remove('land');
  void nameEl.offsetWidth; // 애니메이션 다시 시작
  nameEl.classList.add('land');
}

/* ---------- 목록 화면 ---------- */

function render() {
  const total = items.size;
  const doneCount = state.done.filter((id) => items.has(id)).length;
  const left = waiting().length + state.later.length;
  const started = !!state.current;

  $('count').textContent = String(total);
  $('reset').hidden = !started && !doneCount && !state.later.length;
  $('empty').hidden = total > 0;

  // 추첨 전 · 모두 끝난 뒤
  $('intro').hidden = started || !total;
  if (!started && total) {
    if (!doneCount) {
      $('intro-text').textContent = '추첨을 시작하면 지금 발표할 사람과 다음 순서가 정해져요.';
      $('begin').textContent = '추첨 시작';
      $('begin').hidden = false;
    } else if (left) {
      $('intro-text').textContent = `발표를 마친 뒤에 ${left}명이 더 올렸어요.`;
      $('begin').textContent = '이어서 추첨';
      $('begin').hidden = false;
    } else {
      $('intro-text').textContent = '모든 발표가 끝났어요. 수고하셨어요!';
      $('begin').hidden = true;
    }
  }

  // 지금 발표 · 다음 순서
  $('turn').hidden = !started;
  if (started) {
    fillSlot('now', state.current);
    fillSlot('next', state.next);
    $('start').disabled = spinning.size > 0;
    $('later').disabled = spinning.size > 0;
  }

  const inLine = (state.current ? 1 : 0) + (state.next ? 1 : 0) + left;
  $('progress').textContent = started || doneCount ? `발표 끝 ${doneCount}명 · 남은 사람 ${inLine}명` : `${total}명`;

  // 올린 사람 (가나다순). 이름이 도는 동안에는 누가 뽑혔는지 미리 드러나지 않게 표시하지 않는다.
  const sorted = [...items.values()].sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  $('roster').replaceChildren(...sorted.map((it) => {
    let cls = '';
    if (state.done.includes(it.id)) cls = 'done';
    else if (it.id === state.current && !spinning.has('now')) cls = 'now';
    else if (it.id === state.next && !spinning.has('next')) cls = 'next';
    else if (state.later.includes(it.id)) cls = 'later';
    return h('li', {
      class: `chip ${cls}`.trim(),
      title: `${it.title ? `${it.title} · ` : ''}${formatTime(it.at)} 올림`,
      onclick: () => launch(it.id, 'view'),
    }, it.name);
  }));

  updateStageNext();
}

function fillSlot(slot, id) {
  if (spinning.has(slot)) return;
  const it = id && items.get(id);
  const nameEl = $(`${slot}-name`);
  nameEl.textContent = it ? it.name : '없음';
  nameEl.classList.toggle('none', !it);
  $(`${slot}-title`).textContent = it ? it.title || '' : slot === 'next' ? '지금 발표가 마지막이에요' : '';
}

/* ---------- 앱 실행 ---------- */

async function launch(id, mode) {
  const item = items.get(id);
  if (!item) return;
  stageMode = mode;
  runningId = id;
  runningUrl = null;
  const turn = mode === 'turn';

  $('st-label').textContent = turn ? '지금 발표' : '다시 보기';
  fill($('st-name'), item.name, item.title ? h('small', null, item.title) : null);
  $('st-later').hidden = !turn;
  $('st-done').hidden = !turn;
  $('st-close').classList.toggle('primary', !turn);
  updateStageNext();
  $('stage').hidden = false;
  $('frame').src = 'about:blank';
  cover('앱을 불러오는 중…');
  stopTimer();

  try {
    const url = await prepareRun(gh, item, (done, total) => {
      if (runningId === id) cover(`앱을 불러오는 중… ${done}/${total}`);
    });
    if (runningId !== id) return; // 그사이 다른 화면으로 넘어감
    if (lastRunId !== id) clearAppStorage();
    lastRunId = id;
    runningUrl = url;
    $('frame').src = url;
    startTimer();
    if (turn && state.next && items.has(state.next)) prepareRun(gh, items.get(state.next)).catch(() => {});
  } catch (err) {
    if (runningId !== id) return;
    cover(err.message || '앱을 불러오지 못했어요.', true, () => launch(id, mode));
  }
}

function updateStageNext() {
  const el = $('st-next');
  const nextItem = stageMode === 'turn' && state.next && !spinning.has('next') ? items.get(state.next) : null;
  el.hidden = !nextItem;
  if (nextItem) el.replaceChildren('다음 순서 ', h('b', null, nextItem.name));
}

function prefetchCurrent() {
  const it = state.current && items.get(state.current);
  if (it) prepareRun(gh, it).catch(() => {});
}

function cover(text, isError = false, retry = null) {
  const el = $('st-cover');
  el.hidden = false;
  el.classList.toggle('error', isError);
  fill(el,
    h('div', null, text),
    retry ? h('button', { class: 'btn ghost', type: 'button', onclick: retry }, '다시 시도') : null,
  );
}

// 학생 앱들은 같은 주소에서 돌아가서 localStorage를 함께 쓴다.
// 다른 사람 앱으로 넘어갈 때 앞 사람이 남긴 데이터를 지운다 (이 화면의 상태는 남긴다).
function clearAppStorage() {
  for (const store of [localStorage, sessionStorage]) {
    try {
      for (let i = store.length - 1; i >= 0; i--) {
        const key = store.key(i);
        if (key && !key.startsWith(KEEP_PREFIX)) store.removeItem(key);
      }
    } catch { /* 저장소를 못 쓰는 환경이면 건너뜀 */ }
  }
  saveState();
  saveCode(classCode);
}

function closeStage() {
  $('stage').hidden = true;
  $('frame').src = 'about:blank';
  stageMode = null;
  runningId = null;
  runningUrl = null;
  stopTimer();
  saveState();
  saveCode(classCode);
  render();
}

function startTimer() {
  startedAt = Date.now();
  const show = () => {
    const s = Math.floor((Date.now() - startedAt) / 1000);
    $('st-timer').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };
  show();
  timerId = setInterval(show, 1000);
}

function stopTimer() {
  clearInterval(timerId);
  timerId = null;
  $('st-timer').textContent = '00:00';
}
