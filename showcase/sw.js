// 학생 앱을 run/ 아래 가상 경로로 보여 준다.
// 페이지(js/core.js)가 파일을 캐시에 넣어 두면, 여기서는 캐시에서 꺼내 돌려주기만 한다.

const RUN_CACHE = 'showcase-run-v1';
const scope = new URL(self.registration.scope);
const RUN_PATH = new URL('run/', scope).pathname;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' && request.method !== 'HEAD') return;
  const url = new URL(request.url);
  if (url.origin !== scope.origin || !url.pathname.startsWith(RUN_PATH)) return;
  event.respondWith(serve(url));
});

// 페이지는 경로 조각마다 encodeURIComponent로 캐시 키를 만든다. 요청 주소도 같은 모양으로 맞춘다.
function canonical(rel) {
  return rel.split('/').map((seg) => {
    try { return encodeURIComponent(decodeURIComponent(seg)); } catch { return seg; }
  }).join('/');
}

// Windows에서는 대소문자가 달라도 파일이 열려서, 학생 PC에서 잘 되던 앱이 Style.css로 style.css를 부르곤 한다.
// 정확히 맞는 파일이 없을 때만 같은 앱(run/<앱>/<버전>/) 안에서 대소문자를 무시하고 찾는다.
async function matchIgnoreCase(cache, base, rel, key) {
  const segs = rel.split('/');
  if (segs.length < 3) return null;
  const appRoot = base + segs.slice(0, 2).join('/') + '/';
  const want = key.toLowerCase();
  for (const req of await cache.keys()) {
    if (req.url.startsWith(appRoot) && req.url.toLowerCase() === want) return cache.match(req);
  }
  return null;
}

async function serve(url) {
  const cache = await caches.open(RUN_CACHE);
  const base = scope.origin + RUN_PATH;
  const rel = canonical(url.pathname.slice(RUN_PATH.length));

  const isDir = rel === '' || rel.endsWith('/');
  const key = base + (isDir ? rel + 'index.html' : rel);
  const hit = (await cache.match(key)) || (await matchIgnoreCase(cache, base, rel, key));
  if (hit) return hit;

  // 폴더 주소에 / 가 빠진 경우: index.html이 있으면 / 를 붙여 다시 보낸다
  if (!isDir && (await cache.match(base + rel + '/index.html'))) {
    return Response.redirect(`${url.origin}${url.pathname}/${url.search}`, 302);
  }

  const name = (() => { try { return decodeURIComponent(rel); } catch { return rel; } })();
  return new Response(
    `<!DOCTYPE html><meta charset="utf-8"><title>파일 없음</title>
<body style="font-family:system-ui,sans-serif;padding:40px;color:#333">
<h2>파일을 찾을 수 없어요</h2><p>${name.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])}</p>
<p style="color:#888">올린 폴더에 이 파일이 있는지, 주소가 <code>/</code>로 시작하지 않는지 확인해 주세요.</p></body>`,
    { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
  );
}
