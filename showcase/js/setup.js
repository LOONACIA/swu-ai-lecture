// 강사: 저장소를 점검하고, 토큰을 수업 코드로 잠근 config.json을 만든다
import { GitHub, encryptToken, decryptToken, randomCode, normalizeCode, h, fill } from './core.js';

const $ = (id) => document.getElementById(id);
const DEFAULT_API = 'https://api.github.com';

$('code').value = randomCode(6);
$('gen').addEventListener('click', () => { $('code').value = randomCode(6); });
$('check').addEventListener('click', runChecks);
$('form').addEventListener('submit', (e) => { e.preventDefault(); makeConfig(); });
$('download').addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([$('json').value], { type: 'application/json' }));
  h('a', { href: url, download: 'config.json' }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
$('copy').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('json').value);
  $('copy').textContent = '복사했어요';
  setTimeout(() => { $('copy').textContent = '복사'; }, 1500);
});

function readForm() {
  return {
    owner: $('owner').value.trim(),
    repo: $('repo').value.trim(),
    api: $('api').value.trim().replace(/\/+$/, '') || DEFAULT_API,
    token: $('token').value.trim(),
    code: normalizeCode($('code').value),
    title: $('title').value.trim() || '발표',
  };
}

function status(kind, title, body) {
  const el = $('status');
  el.hidden = false;
  el.className = `status ${kind}`.trim();
  fill(el, h('div', { class: 'title' }, title), body ? h('div', { class: 'body' }, body) : null);
}

async function runChecks() {
  const f = readForm();
  if (!f.owner || !f.repo || !f.token) {
    status('error', '사용자 이름, 저장소 이름, 토큰을 먼저 적어 주세요.');
    return;
  }
  $('status').hidden = true;
  const list = $('checks');
  list.hidden = false;
  list.replaceChildren();
  const line = (label) => {
    const li = h('li', { class: 'run' }, h('span', { class: 'mark' }, '…'), h('span', null, label));
    list.append(li);
    const set = (kind, mark, note) => {
      li.className = kind;
      li.firstChild.textContent = mark;
      if (note) li.lastChild.append(h('small', null, note));
    };
    return { ok: (note) => set('ok', '✓', note), bad: (note) => set('bad', '✗', note), warn: (note) => set('warn', '!', note) };
  };
  const why = (err) => err.detail || err.message;
  const gh = new GitHub(f, f.token);

  const found = line('저장소 찾기');
  let repo;
  try {
    repo = await gh.req('GET', '');
  } catch (err) {
    found.bad(err.status === 401 ? '토큰이 틀렸거나 만료됐어요.' : err.status === 404 ? '저장소가 없거나, 토큰이 이 저장소를 볼 수 없어요.' : why(err));
    return;
  }
  if (repo.private === false) found.warn(`${repo.full_name} · 공개 저장소예요. 학생 결과물이 누구에게나 보여요. 비공개를 권해요.`);
  else found.ok(repo.full_name);
  if (repo.permissions && repo.permissions.push === false) {
    line('쓰기 권한').bad('토큰에 Contents: Read and write 권한이 없어요.');
    return;
  }

  const write = line('시험 삼아 올리기');
  const testId = `_check-${Date.now().toString(36)}`;
  try {
    const tree = await gh.req('POST', '/git/trees', { tree: [{ path: 'check.txt', mode: '100644', type: 'blob', content: 'setup check' }] });
    const commit = await gh.req('POST', '/git/commits', { message: 'setup check', tree: tree.sha, parents: [] });
    await gh.req('POST', '/git/refs', { ref: `refs/heads/app/${testId}`, sha: commit.sha });
    write.ok();
  } catch (err) {
    write.bad(err.code === 'empty-repo' ? '저장소가 비어 있어요. README 파일을 하나 만들어 주세요.' : why(err));
    return;
  }

  const read = line('목록 읽기');
  try {
    const refs = await gh.req('GET', '/git/matching-refs/heads/app');
    if (refs.some((r) => r.ref === `refs/heads/app/${testId}`)) read.ok();
    else read.bad('방금 올린 것이 목록에 없어요.');
  } catch (err) {
    read.bad(why(err));
  }

  const clean = line('시험 흔적 지우기');
  try {
    await gh.req('DELETE', `/git/refs/heads/app/${testId}`);
    clean.ok();
  } catch {
    clean.warn('지우지 못했어요. 발표 화면에는 보이지 않으니 그대로 둬도 돼요.');
  }
}

async function makeConfig() {
  const f = readForm();
  if (!f.owner || !f.repo || !f.token) {
    status('error', '사용자 이름, 저장소 이름, 토큰을 먼저 적어 주세요.');
    return;
  }
  if (f.code.length < 4) {
    status('error', '수업 코드는 4자 이상으로 정해 주세요.');
    return;
  }
  $('make').disabled = true;
  status('', '만드는 중…');
  try {
    const sealed = await encryptToken(f.token, f.code);
    const cfg = {
      title: f.title,
      owner: f.owner,
      repo: f.repo,
      ...(f.api !== DEFAULT_API ? { api: f.api } : {}),
      ...sealed,
      created: new Date().toISOString(),
    };
    if ((await decryptToken(cfg, f.code)) !== f.token) throw new Error('다시 풀어 본 토큰이 달라요.');
    $('code').value = f.code;
    $('json').value = `${JSON.stringify(cfg, null, 2)}\n`;
    $('out').hidden = false;
    status('ok', 'config.json을 만들었어요.', `수업 코드는 ${f.code}예요. 잊지 않게 적어 두세요.`);
  } catch (err) {
    status('error', '만들지 못했어요.', err.message);
  } finally {
    $('make').disabled = false;
  }
}
