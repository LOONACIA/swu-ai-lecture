// 학생: 이름 · 수업 코드를 적고 앱 폴더를 올린다
import {
  AppError, GitHub, KEEP_PREFIX, loadConfig, decryptToken, normalizeCode, normalizeName, savedCode, saveCode,
  peekApp, uploadApp, cacheLocalRun, ensureWorker, formatBytes, formatTime, h, fill,
} from './core.js';

const MAX_FILES = 300;
const MAX_TOTAL = 30 * 1024 * 1024;
const MAX_FILE = 20 * 1024 * 1024;
const SKIP_DIRS = new Set(['node_modules', '__pycache__']);
const SKIP_FILES = new Set(['claude.md', 'claude.local.md', 'thumbs.db', 'desktop.ini']);

const $ = (id) => document.getElementById(id);
const els = Object.fromEntries(
  ['brand', 'fatal', 'form', 'name', 'name-err', 'title', 'code', 'code-err', 'existing', 'drop', 'pick', 'dir', 'summary', 'preview', 'submit', 'status']
    .map((id) => [id, $(id)]),
);

let cfg = null;
let picked = null;          // 고른 폴더를 살펴본 결과
let busy = false;
const tokens = new Map();   // 수업 코드 → 토큰

init();

async function init() {
  ensureWorker().catch(() => { /* 미리 보기를 누를 때 다시 알려 준다 */ });
  els.code.value = savedCode();
  try {
    cfg = await loadConfig();
  } catch (err) {
    els.fatal.hidden = false;
    fill(els.fatal,
      h('b', null, err.message),
      err.detail ? h('p', null, err.detail) : null,
      err.code === 'closed' ? h('p', null, h('a', { href: '../' }, '강의자료 보기')) : null,
    );
    els.form.hidden = true;
    return;
  }
  els.brand.textContent = cfg.title;
  document.title = `앱 올리기 · ${cfg.title}`;
  wire();
}

function wire() {
  els.name.addEventListener('input', () => fieldError('name', ''));
  els.code.addEventListener('input', () => fieldError('code', ''));
  els.name.addEventListener('change', checkExisting);
  els.code.addEventListener('change', checkExisting);

  els.pick.addEventListener('click', () => els.dir.click());
  els.dir.addEventListener('change', () => {
    const raw = [...els.dir.files].map((file) => ({ path: file.webkitRelativePath || file.name, file }));
    els.dir.value = '';
    accept(raw, []);
  });

  // 놓는 곳 밖에 떨어뜨려도 브라우저가 파일을 열어 버리지 않게
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
  els.drop.addEventListener('dragover', (e) => { e.preventDefault(); els.drop.classList.add('over'); });
  els.drop.addEventListener('dragleave', (e) => { if (!els.drop.contains(e.relatedTarget)) els.drop.classList.remove('over'); });
  els.drop.addEventListener('drop', async (e) => {
    e.preventDefault();
    els.drop.classList.remove('over');
    // DataTransfer는 이벤트가 끝나면 비므로 항목을 먼저 꺼내 둔다
    const entries = [...e.dataTransfer.items].map((item) => item.webkitGetAsEntry?.()).filter(Boolean);
    const plain = [...e.dataTransfer.files];
    try {
      const { raw, skippedDirs } = entries.length
        ? await walkEntries(entries)
        : { raw: plain.map((file) => ({ path: file.name, file })), skippedDirs: [] };
      accept(raw, skippedDirs);
    } catch {
      showStatus('error', '폴더를 읽지 못했어요.', '폴더 고르기 버튼으로 다시 골라 주세요.');
    }
  });

  els.preview.addEventListener('click', preview);
  els.form.addEventListener('submit', (e) => { e.preventDefault(); upload(); });
}

/* ---------- 폴더 읽기 ---------- */

async function walkEntries(entries) {
  const raw = [];
  const skippedDirs = [];
  const readBatch = (reader) => new Promise((resolve, reject) => reader.readEntries(resolve, reject));
  async function walk(entry, prefix) {
    const path = prefix + entry.name;
    if (entry.isFile) {
      raw.push({ path, file: await new Promise((resolve, reject) => entry.file(resolve, reject)) });
      return;
    }
    if (!entry.isDirectory) return;
    // .git 같은 폴더는 안을 읽지 않는다 (파일이 수천 개일 수 있음)
    if (prefix && skipDirReason(entry.name)) { skippedDirs.push(path + '/'); return; }
    const reader = entry.createReader();
    for (;;) {
      const batch = await readBatch(reader);
      if (!batch.length) break;
      for (const child of batch) await walk(child, path + '/');
    }
  }
  for (const entry of entries) await walk(entry, '');
  return { raw, skippedDirs };
}

function skipDirReason(name) {
  if (name.startsWith('.')) return name === '.claude' ? '클로드 설정 폴더' : '숨김 폴더';
  if (SKIP_DIRS.has(name)) return '필요 없는 폴더';
  return null;
}

const depth = (path) => path.split('/').length - 1;

function analyze(raw, skippedDirs) {
  let items = raw
    .map((r) => ({ path: r.path.replace(/\\/g, '/').replace(/^\/+/, ''), file: r.file }))
    .filter((r) => r.path);

  // 고른 폴더 이름(과 그 안에 폴더 하나만 있으면 그것까지)을 벗겨 낸다
  const folderParts = [];
  for (;;) {
    const first = items[0]?.path.split('/')[0];
    if (!first || !items.every((it) => it.path.includes('/') && it.path.split('/')[0] === first)) break;
    folderParts.push(first);
    items = items.map((it) => ({ ...it, path: it.path.slice(first.length + 1) }));
  }
  const folder = folderParts.join('/');
  const strip = (p) => (folder && p.startsWith(folder + '/') ? p.slice(folder.length + 1) : p);

  const kept = [];
  const skipped = new Map(); // 보여 줄 경로 → { reason, count }
  const addSkip = (label, reason) => {
    const s = skipped.get(label);
    if (s) s.count++;
    else skipped.set(label, { reason, count: 1 });
  };
  for (const d of skippedDirs) addSkip(strip(d), skipDirReason(d.split('/').filter(Boolean).pop()) || '건너뜀');

  for (const it of items) {
    const segs = it.path.split('/');
    const dirAt = segs.slice(0, -1).findIndex((s) => skipDirReason(s));
    if (dirAt >= 0) { addSkip(segs.slice(0, dirAt + 1).join('/') + '/', skipDirReason(segs[dirAt])); continue; }
    if (segs.includes('..')) { addSkip(it.path, '잘못된 경로'); continue; }
    const base = segs[segs.length - 1];
    const lower = base.toLowerCase();
    if (base.startsWith('.')) { addSkip(it.path, '숨김 파일'); continue; }
    if (SKIP_FILES.has(lower)) { addSkip(it.path, lower.startsWith('claude') ? '클로드 설정 파일' : '시스템 파일'); continue; }
    if (it.file.size === 0) { addSkip(it.path, '빈 파일'); continue; }
    if (it.file.size > MAX_FILE) { addSkip(it.path, `너무 큼 (${formatBytes(it.file.size)})`); continue; }
    kept.push(it);
  }
  kept.sort((a, b) => depth(a.path) - depth(b.path) || a.path.localeCompare(b.path));

  const htmls = kept.map((it) => it.path).filter((p) => /\.html?$/i.test(p));
  const rootHtmls = htmls.filter((p) => depth(p) === 0);
  const entry =
    htmls.find((p) => p.toLowerCase() === 'index.html') ||
    (rootHtmls.length === 1 ? rootHtmls[0] : null) ||
    htmls.find((p) => /(^|\/)index\.html?$/i.test(p)) ||
    htmls[0] ||
    null;

  const bytes = kept.reduce((sum, it) => sum + it.file.size, 0);
  let problem = null;
  if (!kept.length) problem = '올릴 파일이 없어요. 앱 폴더를 골랐는지 확인해 주세요.';
  else if (!entry) problem = 'HTML 파일이 없어요. 앱 폴더를 골랐는지 확인해 주세요.';
  else if (kept.length > MAX_FILES) problem = `파일이 너무 많아요 (${kept.length}개). 앱 폴더 하나만 골라 주세요.`;
  else if (bytes > MAX_TOTAL) problem = `전체 크기가 너무 커요 (${formatBytes(bytes)}). ${formatBytes(MAX_TOTAL)}까지 올릴 수 있어요.`;

  return { folder, files: kept, skipped, htmls, entry, bytes, problem };
}

function accept(raw, skippedDirs) {
  if (!raw.length && !skippedDirs.length) return;
  picked = analyze(raw, skippedDirs);
  els.status.hidden = true;
  renderSummary();
}

function renderSummary() {
  const p = picked;
  const rows = [];
  rows.push(h('div', { class: 'row' },
    h('span', { class: 'folder' }, p.folder ? p.folder.split('/').pop() : '고른 파일'),
    h('span', { class: 'muted' }, `파일 ${p.files.length}개 · ${formatBytes(p.bytes)}`),
  ));

  if (p.entry) {
    if (p.htmls.length > 1) {
      const select = h('select', { 'aria-label': '첫 화면 파일' }, p.htmls.map((path) => h('option', { value: path }, path)));
      select.value = p.entry;
      select.addEventListener('change', () => { p.entry = select.value; });
      rows.push(h('div', { class: 'row' }, h('span', { class: 'muted' }, '첫 화면'), select));
    } else {
      rows.push(h('div', { class: 'row' }, h('span', { class: 'muted' }, '첫 화면'), h('code', null, p.entry)));
    }
  }
  if (p.problem) rows.push(h('div', { class: 'problem' }, p.problem));

  if (p.skipped.size) {
    const total = [...p.skipped.values()].reduce((sum, s) => sum + s.count, 0);
    rows.push(h('details', null,
      h('summary', null, `빼고 올리는 파일 ${total}개`),
      h('ul', null, [...p.skipped].map(([label, s]) =>
        h('li', null, label, ' ', h('span', null, `· ${s.reason}${s.count > 1 ? ` · ${s.count}개` : ''}`)))),
    ));
  }
  if (p.files.length) {
    const shown = p.files.slice(0, 100);
    rows.push(h('details', null,
      h('summary', null, '올릴 파일 보기'),
      h('ul', null, shown.map((it) => h('li', null, it.path, ' ', h('span', null, `· ${formatBytes(it.file.size)}`))),
        p.files.length > shown.length ? h('li', null, h('span', null, `… ${p.files.length - shown.length}개 더`)) : null),
    ));
  }

  els.summary.replaceChildren(...rows);
  els.summary.hidden = false;
  const ok = !p.problem && !busy; // 올리는 중에 폴더를 다시 골라도 버튼이 켜지지 않게
  els.preview.disabled = !ok;
  els.submit.disabled = !ok;
}

async function readAll(list) {
  try {
    return await Promise.all(list.map(async (it) => ({ path: it.path, bytes: new Uint8Array(await it.file.arrayBuffer()) })));
  } catch {
    throw new AppError('read', '파일을 읽지 못했어요. 폴더를 고른 뒤에 파일을 고쳤다면 폴더를 다시 골라 주세요.');
  }
}

/* ---------- 미리 보기 ---------- */

async function preview() {
  if (!picked || picked.problem) return;
  const win = window.open('about:blank', '_blank');
  try {
    const files = await readAll(picked.files);
    const url = await cacheLocalRun(files, picked.entry);
    if (win) {
      win.location.replace(url);
    } else {
      showStatus('', '미리 보기가 준비됐어요.', h('a', { href: url, target: '_blank', rel: 'noopener' }, '새 탭에서 열기'));
    }
  } catch (err) {
    win?.close();
    showStatus('error', err.message || '미리 보기를 열지 못했어요.', null, err.detail);
  }
}

/* ---------- 올리기 ---------- */

async function tokenFor(code) {
  const key = normalizeCode(code);
  if (!key) throw new AppError('no-code', '수업 코드를 입력해 주세요.');
  if (tokens.has(key)) return tokens.get(key);
  const token = await decryptToken(cfg, key);
  tokens.set(key, token);
  saveCode(key);
  return token;
}

/* ---------- 같은 이름 ---------- */
// 이름이 같으면 같은 자리에 올라가서 덮어쓴다. 이 브라우저에서 올린 커밋을 기억해 두고,
// 지금 그 자리에 있는 게 내 것이 아니면(동명이인일 수 있음) 덮어쓰기 전에 물어본다.

const MINE_KEY = KEEP_PREFIX + 'mine';

function mine() {
  try {
    const list = JSON.parse(localStorage.getItem(MINE_KEY));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

const isMine = (sha) => mine().includes(sha);

function rememberMine(sha) {
  try { localStorage.setItem(MINE_KEY, JSON.stringify([...mine().filter((s) => s !== sha), sha].slice(-50))); } catch { /* 못 적으면 다음에 한 번 더 물어볼 뿐 */ }
}

const whatOf = (item) => (item?.title ? `‘${item.title}’` : '앱');
const whenOf = (item) => (item?.at ? `${formatTime(item.at)}에 ` : '');

async function checkExisting() {
  const name = normalizeName(els.name.value);
  if (!name || !normalizeCode(els.code.value)) return;
  let token;
  try {
    token = await tokenFor(els.code.value);
  } catch (err) {
    if (err.code === 'bad-code') fieldError('code', err.message);
    return;
  }
  try {
    const slot = await peekApp(new GitHub(cfg, token), name);
    if (normalizeName(els.name.value) !== name) return; // 그사이 이름을 바꿨으면 무시
    showExisting(slot, name);
  } catch { /* 확인은 못 해도 올리기에는 지장 없음 (올릴 때 다시 확인함) */ }
}

function showExisting({ sha, item }, name) {
  if (!sha) { els.existing.hidden = true; return; }
  const own = isMine(sha);
  els.existing.classList.toggle('warn', !own);
  els.existing.textContent = own
    ? `${whenOf(item)}올린 내 ${whatOf(item)}이 있어요. 다시 올리면 새 것으로 바뀌어요.`
    : `‘${name}’ 이름으로 ${whenOf(item)}올린 ${whatOf(item)}이 이미 있어요. ` +
      '다른 사람이 올린 거라면 이름 뒤에 학번 끝 두 자리를 붙여 주세요 (예: 홍길동23).';
  els.existing.hidden = false;
}

function confirmOverwrite({ item }, name) {
  return window.confirm(
    `‘${name}’ 이름으로 ${whenOf(item)}올린 ${whatOf(item)}이 이미 있어요.\n\n` +
    '내가 올린 게 맞으면 [확인]을 눌러 새 것으로 바꾸세요.\n' +
    '다른 사람이 올린 거라면 [취소]를 누르고 이름 뒤에 학번 끝 두 자리를 붙여 주세요 (예: 홍길동23).',
  );
}

async function upload() {
  if (busy) return;
  const name = normalizeName(els.name.value);
  if (!name) { fieldError('name', '이름을 입력해 주세요.'); els.name.focus(); return; }
  if (!normalizeCode(els.code.value)) { fieldError('code', '수업 코드를 입력해 주세요.'); els.code.focus(); return; }
  if (!picked || picked.problem) return;

  setBusy(true);
  showProgress('수업 코드 확인 중…', 0.02);
  try {
    const token = await tokenFor(els.code.value);
    const gh = new GitHub(cfg, token, {
      onWait: (ms) => showProgress(`GitHub이 붐벼서 ${Math.ceil(ms / 1000)}초 기다렸다가 이어서 올려요…`, 0.5),
    });
    // 이름 칸을 채울 때 한 번 봤어도, 올리는 지금 다시 본다 (그사이 다른 사람이 올렸을 수 있음)
    const slot = await peekApp(gh, name);
    if (slot.sha && !isMine(slot.sha) && !confirmOverwrite(slot, name)) {
      showExisting(slot, name);
      showStatus('', '올리지 않았어요.', '이름 뒤에 학번 끝 두 자리를 붙여 다시 올려 주세요 (예: 홍길동23).');
      els.name.focus();
      return;
    }
    const files = await readAll(picked.files);
    const item = await uploadApp(gh, { name, title: els.title.value, entry: picked.entry, files, expect: slot.sha }, (done, total) =>
      showProgress(`올리는 중… ${done}/${total}`, 0.05 + 0.85 * (total ? done / total : 1)));
    rememberMine(item.sha);
    els.existing.hidden = true;
    showStatus('ok', '올렸어요!',
      `${formatTime(item.at)} · 파일 ${item.files}개 · ${formatBytes(item.bytes)}. 발표 화면에 바로 나타나요. 고친 뒤 다시 올리면 새 것으로 바뀌어요.`);
  } catch (err) {
    if (err.code === 'bad-code') { fieldError('code', err.message); els.code.focus(); }
    if (err.code === 'conflict') {
      showStatus('error', err.message, err.detail);
      checkExisting();
      return;
    }
    showStatus('error', err.message || '올리지 못했어요.', null, err.detail);
  } finally {
    setBusy(false);
  }
}

/* ---------- 화면 ---------- */

function setBusy(on) {
  busy = on;
  els.submit.disabled = on || !picked || !!picked.problem;
  els.preview.disabled = on || !picked || !!picked.problem;
  els.submit.textContent = on ? '올리는 중…' : '올리기';
}

function fieldError(field, message) {
  const box = $(`${field}-field`);
  const err = els[`${field}-err`];
  box.classList.toggle('invalid', !!message);
  err.textContent = message;
  err.hidden = !message;
}

function showStatus(kind, title, body, detail) {
  els.status.hidden = false;
  els.status.className = `status ${kind}`.trim();
  fill(els.status,
    h('div', { class: 'title' }, title),
    body ? h('div', { class: 'body' }, body) : null,
    detail ? h('div', { class: 'detail' }, detail) : null,
  );
}

function showProgress(text, ratio) {
  let bar = els.status.querySelector('.progress > i');
  if (!bar || els.status.className !== 'status') {
    showStatus('', text);
    els.status.append(h('div', { class: 'progress' }, h('i')));
    bar = els.status.querySelector('.progress > i');
  } else {
    els.status.querySelector('.title').textContent = text;
  }
  bar.style.width = `${Math.round(Math.min(1, ratio) * 100)}%`;
}
