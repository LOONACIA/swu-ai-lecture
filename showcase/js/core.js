// 공통: 설정 읽기, 토큰 암호화, GitHub API, 앱 실행 캐시, 작은 도구들

export const BASE = new URL('../', import.meta.url);   // 사이트 맨 위 (index.html이 있는 곳)
export const RUN_BASE = new URL('run/', BASE);          // 서비스 워커가 학생 앱을 보여 주는 가상 경로
export const RUN_CACHE = 'showcase-run-v1';
export const KEEP_PREFIX = 'showcase:';                 // 이 앱이 브라우저 저장소에 쓰는 키의 앞부분

const REF_PREFIX = 'refs/heads/app/';
const META_MARK = 'showcase-meta:';
const READY_FILE = '.showcase-ready';
const enc = new TextEncoder();

export class AppError extends Error {
  constructor(code, message, detail, status) {
    super(message);
    this.code = code;
    this.detail = detail;
    this.status = status;
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------- 설정 ---------- */

export async function loadConfig() {
  let res;
  try {
    res = await fetch(new URL('config.json', BASE), { cache: 'no-cache' });
  } catch {
    throw new AppError('network', '인터넷 연결을 확인해 주세요.');
  }
  if (res.status === 404) {
    throw new AppError('no-config', '아직 열리지 않았어요. 강사에게 알려 주세요.', 'config.json이 없습니다. setup.html로 만들어 올려 주세요.');
  }
  if (!res.ok) throw new AppError('config', `설정을 읽지 못했어요 (${res.status}).`);
  let cfg;
  try {
    cfg = await res.json();
  } catch {
    throw new AppError('config', '설정 파일 형식이 잘못됐어요.');
  }
  // 수업이 끝나면 config.json을 {"closed": true}로 바꿔 이 앱만 닫는다 (강의자료는 그대로 둔 채)
  if (cfg?.closed) {
    throw new AppError('closed', '발표 앱은 수업이 끝나서 닫혔어요.', '강의자료는 그대로 볼 수 있어요.');
  }
  if (!cfg?.owner || !cfg?.repo || !cfg?.kdf?.salt || !cfg?.secret?.data) {
    throw new AppError('config', '설정 파일에 빠진 값이 있어요.');
  }
  cfg.api = String(cfg.api || 'https://api.github.com').replace(/\/+$/, '');
  cfg.title = cfg.title || '발표';
  return cfg;
}

/* ---------- 수업 코드와 토큰 암호화 ---------- */

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 헷갈리는 0 O 1 I L 제외

export function normalizeCode(code) {
  return String(code || '').normalize('NFKC').replace(/[\s-]+/g, '').toUpperCase();
}

export function randomCode(length = 6) {
  const nums = crypto.getRandomValues(new Uint32Array(length));
  return Array.from(nums, (n) => CODE_ALPHABET[n % CODE_ALPHABET.length]).join('');
}

async function deriveKey(code, salt, iterations) {
  const material = await crypto.subtle.importKey('raw', enc.encode(normalizeCode(code)), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptToken(token, code, iterations = 600000) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(code, salt, iterations);
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify({ v: 1, token })));
  return {
    kdf: { name: 'PBKDF2-SHA256', salt: toB64(salt), iterations },
    secret: { name: 'AES-GCM', iv: toB64(iv), data: toB64(new Uint8Array(data)) },
  };
}

export async function decryptToken(cfg, code) {
  if (!normalizeCode(code)) throw new AppError('no-code', '수업 코드를 입력해 주세요.');
  const key = await deriveKey(code, fromB64(cfg.kdf.salt), cfg.kdf.iterations);
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(cfg.secret.iv) }, key, fromB64(cfg.secret.data));
    return JSON.parse(new TextDecoder().decode(plain)).token;
  } catch {
    throw new AppError('bad-code', '수업 코드가 맞지 않아요.');
  }
}

export function savedCode() {
  try { return sessionStorage.getItem(KEEP_PREFIX + 'code') || ''; } catch { return ''; }
}

export function saveCode(code) {
  try { sessionStorage.setItem(KEEP_PREFIX + 'code', normalizeCode(code)); } catch { /* 저장 못 해도 괜찮음 */ }
}

/* ---------- 이름 ---------- */

export function normalizeName(name) {
  return String(name || '').normalize('NFC').replace(/\s+/g, ' ').trim();
}

// 같은 이름이면 같은 자리에 올라가서, 다시 올리면 덮어쓴다
export async function appIdFor(name) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode('showcase/v1/' + normalizeName(name).toLowerCase()));
  return Array.from(new Uint8Array(digest).slice(0, 6), (b) => b.toString(16).padStart(2, '0')).join('');
}

/* ---------- GitHub API ---------- */

export class GitHub {
  constructor({ api, owner, repo }, token, { onWait } = {}) {
    this.api = api;
    this.repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    this.token = token;
    this.onWait = onWait;
  }

  // path: '' = 저장소 자체, '/git/...' = 저장소 아래
  async req(method, path, body, { cache = 'no-store' } = {}) {
    const url = this.api + this.repoPath + path;
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(url, {
          method,
          cache,
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${this.token}`,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch {
        if (attempt < 3) { await sleep(800 * 2 ** attempt); continue; }
        throw new AppError('network', '인터넷 연결이 불안정해요. 잠시 뒤 다시 시도해 주세요.');
      }
      if (res.ok) return res.status === 204 ? null : res.json();

      const text = await res.text();
      let message = text.slice(0, 200);
      try { message = JSON.parse(text).message || message; } catch { /* JSON이 아니면 그대로 */ }
      const limited = isRateLimited(res, message);
      const wait = retryDelay(res, limited, attempt);
      if (wait !== null) {
        this.onWait?.(wait);
        await sleep(wait);
        continue;
      }
      // 여러 번 기다려도 안 풀린 사용량 제한을 '권한 없음'으로 알리면 강사가 토큰을 의심하게 된다
      if (limited) {
        throw new AppError('rate-limit', 'GitHub 사용량이 잠시 꽉 찼어요. 몇 분 뒤 다시 시도해 주세요.', `GitHub ${res.status}: ${message}`, res.status);
      }
      throw githubError(res.status, message);
    }
  }
}

function isRateLimited(res, message) {
  if (res.status === 429) return true;
  if (res.status !== 403) return false;
  return Number(res.headers.get('retry-after')) > 0 || res.headers.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(message);
}

function retryDelay(res, limited, attempt) {
  const status = res.status;
  if (status === 403 || status === 429) {
    const retryAfter = Number(res.headers.get('retry-after'));
    const remaining = res.headers.get('x-ratelimit-remaining');
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    if (!limited || attempt >= 5) return null;
    let wait = 10000 * (attempt + 1);
    if (retryAfter > 0) wait = retryAfter * 1000;
    else if (remaining === '0' && reset) wait = reset * 1000 - Date.now() + 1000;
    return Math.min(Math.max(wait, 2000), 120000) + Math.random() * 1500;
  }
  if (status >= 500 && attempt < 3) return 1000 * 2 ** attempt + Math.random() * 500;
  return null;
}

function githubError(status, message) {
  const detail = `GitHub ${status}: ${message}`;
  if (status === 401) return new AppError('auth', '올리기 권한이 만료됐거나 취소됐어요. 강사에게 알려 주세요.', detail, status);
  if (status === 403) return new AppError('forbidden', '저장소에 쓸 권한이 없어요. 강사에게 알려 주세요.', detail, status);
  if (status === 404) return new AppError('not-found', '저장소를 찾지 못했어요. 강사에게 알려 주세요.', detail, status);
  if (status === 409) return new AppError('empty-repo', '저장소가 비어 있어서 올릴 수 없어요. 강사에게 알려 주세요.', detail, status);
  return new AppError('github', `GitHub 오류가 났어요 (${status}). 잠시 뒤 다시 시도해 주세요.`, detail, status);
}

/* ---------- 앱 올리기 · 목록 ---------- */
// 학생마다 저장용 저장소의 브랜치 app/<id> 하나를 쓴다 (id는 이름으로 정해져서, 이름이 같으면 같은 자리).
// 올릴 때마다 커밋을 새로 만들어 브랜치를 옮긴다. 새 커밋의 부모는 올리기 직전에 확인한 커밋이고,
// 브랜치는 fast-forward로만 옮긴다. 그사이 같은 이름으로 누가 올렸으면 GitHub이 거절해서 덮어쓰지 않는다.
// 이름 · 앱 이름 · 첫 화면 파일은 커밋 메시지에 JSON으로 넣는다.

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function utf8OrNull(bytes) {
  if (bytes.length > 1_000_000 || bytes.includes(0)) return null;
  try { return strictUtf8.decode(bytes); } catch { return null; }
}

// git이 파일 내용으로 매기는 이름(blob SHA-1). 내용이 같으면 이름도 같다.
async function gitBlobSha(bytes) {
  const head = enc.encode(`blob ${bytes.length}\0`);
  const buf = new Uint8Array(head.length + bytes.length);
  buf.set(head);
  buf.set(bytes, head.length);
  const digest = await crypto.subtle.digest('SHA-1', buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

// 지난번에 올린 파일들의 blob 이름. 읽기 요청만 쓰고, 못 읽으면 빈 목록(전부 새로 보냄)으로 둔다.
async function previousBlobs(gh, sha) {
  if (!sha) return new Set();
  try {
    const commit = await gh.req('GET', `/git/commits/${sha}`, null, { cache: 'default' });
    const tree = await gh.req('GET', `/git/trees/${commit.tree.sha}?recursive=1`, null, { cache: 'default' });
    return new Set(tree.tree.filter((e) => e.type === 'blob').map((e) => e.sha));
  } catch {
    return new Set();
  }
}

export class ConflictError extends AppError {
  constructor() {
    super('conflict', '방금 다른 사람이 같은 이름으로 올렸어요.',
      '내 앱은 올라가지 않았어요. 다른 사람이면 이름 뒤에 학번 끝 두 자리를 붙여 다시 올려 주세요.');
  }
}

// expect: 올리기 직전에 확인한 이 이름 자리의 커밋 (peekApp의 sha, 없으면 null).
// 브랜치가 아직 그 커밋일 때만 옮기고, 아니면 ConflictError를 던진다.
export async function uploadApp(gh, { name, title, entry, files, expect }, onProgress) {
  const id = await appIdFor(name);
  const prevSha = expect === undefined ? await refSha(gh, id) : expect;
  // 쓰기 요청은 반 전체가 한 토큰으로 시간당 500회를 나눠 쓴다.
  // 그래서 다시 올릴 때 바뀌지 않은 이진 파일(이미지 등)은 보내지 않고 저장소에 있는 것을 가리킨다.
  // 텍스트 파일은 원래 트리 요청 하나에 같이 실려 가서 따로 요청이 들지 않는다.
  const known = await previousBlobs(gh, prevSha);
  const tree = [];
  let done = 0;
  onProgress?.(0, files.length);
  await pool(files, 4, async (f) => {
    const text = utf8OrNull(f.bytes);
    if (text !== null) {
      tree.push({ path: f.path, mode: '100644', type: 'blob', content: text });
    } else {
      let sha = await gitBlobSha(f.bytes);
      if (!known.has(sha)) {
        sha = (await gh.req('POST', '/git/blobs', { content: toB64(f.bytes), encoding: 'base64' })).sha;
      }
      tree.push({ path: f.path, mode: '100644', type: 'blob', sha });
    }
    onProgress?.(++done, files.length);
  });

  const createdTree = await gh.req('POST', '/git/trees', { tree });
  const meta = {
    v: 1,
    name: normalizeName(name),
    title: String(title || '').trim(),
    entry,
    files: files.length,
    bytes: files.reduce((sum, f) => sum + f.bytes.length, 0),
  };
  const headline = meta.title ? `${meta.name} · ${meta.title}` : meta.name;
  const commit = await gh.req('POST', '/git/commits', {
    message: `${headline}\n\n${META_MARK}${JSON.stringify(meta)}`,
    tree: createdTree.sha,
    parents: prevSha ? [prevSha] : [],
  });

  // 처음이면 브랜치를 만들고, 있으면 fast-forward로만 옮긴다 (force 없음).
  // 브랜치가 이미 생겼거나 다른 커밋으로 옮겨졌으면 GitHub이 422로 거절한다 → 다른 사람이 그사이 올린 것.
  const ref = `heads/app/${id}`;
  const create = () => gh.req('POST', '/git/refs', { ref: `refs/${ref}`, sha: commit.sha });
  try {
    if (prevSha) await gh.req('PATCH', `/git/refs/${ref}`, { sha: commit.sha, force: false });
    else await create();
  } catch (err) {
    if (err.status !== 422 && err.status !== 404) throw err;
    const now = await refSha(gh, id);
    if (now === commit.sha) {
      // 응답만 실패하고 실제로는 옮겨졌음 (재시도 중 생길 수 있음)
    } else if (now === null && prevSha) {
      // 확인한 뒤 브랜치가 지워짐 (강사가 정리): 비어 있는 자리이므로 새로 만든다
      try { await create(); } catch (e) { throw e.status === 422 ? new ConflictError() : e; }
    } else {
      throw new ConflictError();
    }
  }
  return { id, sha: commit.sha, tree: createdTree.sha, at: commit.committer?.date || new Date().toISOString(), ...meta };
}

// 없는 브랜치를 물으면 404가 나서 콘솔이 지저분해지므로 matching-refs(없으면 빈 목록)로 묻는다
async function refSha(gh, id) {
  const refs = await gh.req('GET', `/git/matching-refs/heads/app/${id}`);
  return refs.find((r) => r.ref === `${REF_PREFIX}${id}`)?.object.sha || null;
}

function parseMeta(message) {
  const i = String(message || '').indexOf(META_MARK);
  if (i < 0) return null;
  try {
    const meta = JSON.parse(message.slice(i + META_MARK.length).trim());
    return meta && meta.name && meta.entry ? meta : null;
  } catch {
    return null;
  }
}

async function readItem(gh, id, sha) {
  const commit = await gh.req('GET', `/git/commits/${sha}`, null, { cache: 'default' });
  const meta = parseMeta(commit.message);
  return meta && { id, sha: commit.sha, tree: commit.tree.sha, at: commit.committer?.date, ...meta };
}

// 이 이름 자리에 지금 무엇이 있는지. sha: 브랜치가 가리키는 커밋(없으면 null), item: 읽은 앱 정보
export async function peekApp(gh, name) {
  const id = await appIdFor(name);
  const sha = await refSha(gh, id);
  return { id, sha, item: sha ? await readItem(gh, id, sha) : null };
}

// memo: 커밋 sha → 항목. 커밋은 바뀌지 않으니 한 번 읽은 것은 다시 묻지 않는다.
export async function listApps(gh, memo = new Map()) {
  const refs = await gh.req('GET', '/git/matching-refs/heads/app', null, { cache: 'no-cache' });
  const wanted = refs
    .filter((r) => r.ref.startsWith(REF_PREFIX) && r.object?.type === 'commit')
    .map((r) => ({ id: r.ref.slice(REF_PREFIX.length), sha: r.object.sha }))
    .filter((r) => r.id && !r.id.startsWith('_'));
  const out = [];
  await pool(wanted, 6, async (r) => {
    let item = memo.get(r.sha);
    if (item === undefined) {
      item = await readItem(gh, r.id, r.sha);
      memo.set(r.sha, item);
    }
    if (item) out.push(item);
  });
  return out;
}

/* ---------- 앱 실행 (서비스 워커 캐시) ---------- */

export function encodePath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

export async function ensureWorker() {
  if (!('serviceWorker' in navigator) || !('caches' in window)) {
    throw new AppError('no-sw', '이 브라우저에서는 앱을 실행할 수 없어요. Chrome이나 Edge로 열어 주세요.');
  }
  await navigator.serviceWorker.register(new URL('sw.js', BASE));
  return navigator.serviceWorker.ready;
}

// 저장소에 올라간 앱 파일을 받아 캐시에 넣고, 첫 화면 주소를 돌려준다
export async function prepareRun(gh, item, onProgress) {
  await ensureWorker();
  const base = new URL(`${item.id}/${item.sha.slice(0, 12)}/`, RUN_BASE);
  const entryUrl = new URL(encodePath(item.entry), base).href;
  const cache = await caches.open(RUN_CACHE);
  if (await cache.match(new URL(READY_FILE, base).href)) return entryUrl;

  const tree = await gh.req('GET', `/git/trees/${item.tree}?recursive=1`, null, { cache: 'default' });
  const blobs = tree.tree.filter((e) => e.type === 'blob');
  let done = 0;
  onProgress?.(0, blobs.length);
  await pool(blobs, 6, async (b) => {
    const blob = await gh.req('GET', `/git/blobs/${b.sha}`, null, { cache: 'default' });
    const bytes = blob.encoding === 'base64' ? fromB64(blob.content) : enc.encode(blob.content);
    await cache.put(new URL(encodePath(b.path), base).href, fileResponse(bytes, b.path));
    onProgress?.(++done, blobs.length);
  });
  await cache.put(new URL(READY_FILE, base).href, new Response('ok'));
  return entryUrl;
}

// 올리기 전 미리 보기: 내 PC에서 고른 파일을 그대로 캐시에 넣는다
export async function cacheLocalRun(files, entry) {
  await ensureWorker();
  const cache = await caches.open(RUN_CACHE);
  const localRoot = new URL('local/', RUN_BASE).href;
  for (const req of await cache.keys()) {
    if (req.url.startsWith(localRoot)) await cache.delete(req);
  }
  const base = new URL(`local/${Date.now().toString(36)}/`, RUN_BASE);
  await Promise.all(files.map((f) => cache.put(new URL(encodePath(f.path), base).href, fileResponse(f.bytes, f.path))));
  return new URL(encodePath(entry), base).href;
}

function fileResponse(bytes, path) {
  return new Response(bytes, { headers: { 'Content-Type': mimeFor(path), 'Cache-Control': 'no-store' } });
}

const MIME = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8', map: 'application/json; charset=utf-8', webmanifest: 'application/manifest+json',
  txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8', csv: 'text/csv; charset=utf-8', xml: 'application/xml',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
  mp4: 'video/mp4', webm: 'video/webm',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  wasm: 'application/wasm', pdf: 'application/pdf', glb: 'model/gltf-binary', gltf: 'model/gltf+json',
};

export function mimeFor(path) {
  const ext = path.split('.').pop().toLowerCase();
  return MIME[ext] || 'application/octet-stream';
}

/* ---------- 작은 도구 ---------- */

export function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromB64(text) {
  const bin = atob(String(text).replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// 동시에 limit개씩 처리. 하나라도 실패하면 남은 일은 시작하지 않고 첫 오류를 던진다.
export async function pool(items, limit, fn) {
  let next = 0;
  let failed = null;
  const worker = async () => {
    while (!failed && next < items.length) {
      const item = items[next++];
      try { await fn(item); } catch (err) { failed ??= err; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed) throw failed;
}

export function pickRandom(list) {
  return list[crypto.getRandomValues(new Uint32Array(1))[0] % list.length];
}

export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function formatTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
}

// 자식을 갈아 끼운다. replaceChildren에 null을 넘기면 'null' 글자가 찍히므로 걸러 낸다.
export function fill(el, ...kids) {
  el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
  return el;
}

// 학생이 적은 이름이 들어가므로 innerHTML 대신 이것으로 만든다
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : String(kid));
  }
  return el;
}
