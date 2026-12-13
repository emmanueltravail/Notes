// Cache hors ligne + en-têtes d'isolation (pour le calcul multi-cœurs)
const C = 'memo-v3';
const FILES = ['./', 'index.html', 'app.js', 'worker.js', 'manifest.webmanifest',
  'icon-180.png', 'icon-512.png', 'ort/ort.wasm.min.js', 'ort/ort-wasm-simd-threaded.mjs',
  'ort/ort-wasm-simd-threaded.wasm', 'models/yunet.onnx', 'models/nanodet_p.onnx', 'models/nanodet_l.onnx'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(C).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x !== C).map(x => caches.delete(x)))).then(() => self.clients.claim()));
});
function isolate(r) {
  if (!r || r.status === 0) return r;
  const h = new Headers(r.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
}
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin || e.request.method !== 'GET') return;
  e.respondWith((async () => {
    const hit = await caches.match(e.request, { ignoreSearch: true });
    if (hit) return isolate(hit);
    try { return isolate(await fetch(e.request)); }
    catch (err) { return new Response('hors ligne', { status: 503 }); }
  })());
});
