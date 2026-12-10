'use strict';
{
const $ = id => document.getElementById(id);
const now = () => performance.now();

/* ================= Service worker + isolation (calcul multi-cœurs) ================= */
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').then(() => {
    if (!self.crossOriginIsolated && !sessionStorage.getItem('coi')) {
      navigator.serviceWorker.addEventListener('controllerchange', () => { sessionStorage.setItem('coi', 1); location.reload(); });
      if (navigator.serviceWorker.controller) { sessionStorage.setItem('coi', 1); location.reload(); }
    }
  }).catch(() => {});
}

/* ================= Réglages ================= */
const DEF = { power: 'max', sens: 70, size: 35, pers: true, audio: 'off', decoy: true, autoBlack: false, hintSeen: false };
let cfg = DEF;
try { cfg = Object.assign({}, DEF, JSON.parse(localStorage.getItem('memo.cfg') || '{}')); } catch (e) {}
const save = () => { try { localStorage.setItem('memo.cfg', JSON.stringify(cfg)); } catch (e) {} };

const POWER = {
  eco: { long: 480, tiles: 0, pGap: 400 },
  mid: { long: 640, tiles: 1, pGap: 150 },
  max: { long: 640, tiles: 2, pGap: 0 }
};
function detOpts(full) {
  const p = full ? { long: 640, tiles: 4, pGap: 0 } : POWER[cfg.power];
  // sensibilité 0..100 -> seuil 0.65..0.22
  const thr = 0.65 - cfg.sens / 100 * 0.43;
  return { ...p, thr, pthr: 0.42 - cfg.sens / 100 * 0.2 };
}

function toast(t, ms = 2500) {
  const el = $('toast'); el.textContent = t; el.style.display = 'block';
  clearTimeout(toast.h); toast.h = setTimeout(() => el.style.display = 'none', ms);
}

/* ================= Moteurs (2 workers en parallèle) ================= */
// fW : visages (YuNet)   pW : silhouettes -> têtes (NanoDet)
function mkEngine(role) {
  const e = { w: new Worker('worker.js'), ready: false, threads: 1, pending: new Map(), id: 0, ms: 0, n: 0, last: 0 };
  e.w.onmessage = ev => {
    const m = ev.data;
    if (m.type === 'ready') { e.ready = true; e.threads = m.threads; updState(); }
    else if (m.type === 'error') { if (role === 'faces') $('state').textContent = 'Erreur moteur : ' + m.msg; console.warn(m.msg); }
    else if (m.type === 'log') console.warn(m.msg);
    else if (m.type === 'dets') { const cb = e.pending.get(m.id); e.pending.delete(m.id); e.ms = e.ms ? e.ms * 0.9 + m.ms * 0.1 : m.ms; e.n++; if (cb) cb(m); }
  };
  e.w.postMessage({ type: 'init', role });
  e.detect = (bmp, t, o) => new Promise(res => { const id = ++e.id; e.pending.set(id, res); e.w.postMessage({ type: 'frame', id, bmp, t, o }, [bmp]); });
  return e;
}
if (typeof OffscreenCanvas === 'undefined' || !window.createImageBitmap) {
  document.addEventListener('DOMContentLoaded', () => {});
  setTimeout(() => { $('state').textContent = 'Ton iPhone est trop ancien ou pas à jour : il faut iOS 17 minimum.'; }, 0);
}
const fE = mkEngine('faces');
let pE = null;
setTimeout(() => { pE = mkEngine('persons'); }, 300); // démarre juste après, sans ralentir le 1er chargement
let lastDetAt = 0;
const engineOk = () => fE.ready;
async function detectAll(bmp, t, o, withPersons) {
  // pour l'import : visages + silhouettes sur la même image, en parallèle
  const jobs = [];
  if (withPersons && pE && pE.ready) { const b2 = await createImageBitmap(bmp); jobs.push(pE.detect(b2, t, o)); }
  jobs.push(fE.detect(bmp, t, o));
  const r = await Promise.all(jobs);
  return { boxes: r.flatMap(x => x.boxes) };
}

/* ================= Boîtes -> masques ================= */
// agrandit une détection brute en zone à masquer (visage + cheveux + menton)
function toMask(b) {
  const k = 0.25 + cfg.size / 100 * 0.9; // marge
  if (b.k === 'p') { // tête estimée depuis une silhouette
    const g = 1 + k * 0.4;
    return { x: b.x - b.w * (g - 1) / 2, y: b.y - b.h * (g - 1) / 2, w: b.w * g, h: b.h * g, k: 'p' };
  }
  const w = b.w * (1 + 2 * k * 0.8), h = b.h * (1 + 2 * k);
  return { x: b.x + b.w / 2 - w / 2, y: b.y + b.h * 0.45 - h * 0.5, w, h, k: 'f' };
}

/* ================= Suivi (tracking) ================= */
// Chaque masque a une position, une vitesse, une date de dernière vue.
// Entre deux détections on le fait avancer ; s'il n'est plus vu on le garde un moment en l'agrandissant.
let tracks = [];
// durée de vie d'un masque non revu : proportionnelle à la vitesse du détecteur
const ttl = k => k === 'f' ? Math.max(700, Math.min(1600, 5 * (fE.ms || 150) + 300)) : Math.max(700, Math.min(1600, 3 * ((pE && pE.ms) || 200) + 300 + (POWER[cfg.power].pGap || 0)));
function iou(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y), x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  const i = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return i / (a.w * a.h + b.w * b.h - i || 1);
}
function predict(t, at) {
  const dt = Math.min(at - t.t, 350);
  return { x: t.x + t.vx * dt, y: t.y + t.vy * dt, w: t.w, h: t.h };
}
function updateTracks(dets, at, kind) {
  const masks = dets.map(toMask);
  const used = new Set();
  // associe chaque piste à la meilleure détection
  const pairs = [];
  tracks.forEach((tr, ti) => {
    if (tr.k !== kind) return;
    const p = predict(tr, at);
    masks.forEach((m, mi) => {
      if (m.k !== tr.k) return;
      let s = iou(p, m);
      const dx = (p.x + p.w / 2) - (m.x + m.w / 2), dy = (p.y + p.h / 2) - (m.y + m.h / 2);
      const d = Math.hypot(dx, dy) / Math.max(p.w, p.h, m.w, m.h);
      if (s < 0.05 && d < 0.9) s = 0.05 + (0.9 - d) * 0.1;
      if (s > 0.04) pairs.push([s, ti, mi]);
    });
  });
  pairs.sort((a, b) => b[0] - a[0]);
  const tUsed = new Set();
  for (const [, ti, mi] of pairs) {
    if (tUsed.has(ti) || used.has(mi)) continue;
    tUsed.add(ti); used.add(mi);
    const tr = tracks[ti], m = masks[mi], p = predict(tr, at);
    const dt = Math.max(16, at - tr.t);
    const nx = p.x + (m.x - p.x) * 0.75, ny = p.y + (m.y - p.y) * 0.75;
    // vitesse lissée (px/ms), limitée
    const lim = 2.5;
    tr.vx = Math.max(-lim, Math.min(lim, tr.vx * 0.5 + ((m.x + m.w / 2) - (tr.x + tr.w / 2)) / dt * 0.5));
    tr.vy = Math.max(-lim, Math.min(lim, tr.vy * 0.5 + ((m.y + m.h / 2) - (tr.y + tr.h / 2)) / dt * 0.5));
    // grandit vite, rétrécit lentement
    const nw = m.w > tr.w ? m.w : tr.w * 0.8 + m.w * 0.2;
    const nh = m.h > tr.h ? m.h : tr.h * 0.8 + m.h * 0.2;
    tr.x = nx + (m.w - nw) / 2; tr.y = ny + (m.h - nh) / 2; tr.w = nw; tr.h = nh;
    tr.t = at; tr.seen = at; tr.hits++;
  }
  masks.forEach((m, mi) => { if (!used.has(mi)) tracks.push({ ...m, vx: 0, vy: 0, t: at, seen: at, hits: 1 }); });
  const n = now();
  tracks = tracks.filter(tr => n - tr.seen < ttl(tr.k));
  if (tracks.length > 900) tracks = tracks.slice(-900);
}
function drawMasks(ctx, at, sx = 1, sy = 1, ox = 0, oy = 0) {
  ctx.fillStyle = '#000';
  for (const tr of tracks) {
    const p = predict(tr, at);
    const age = Math.max(0, at - tr.seen) / ttl(tr.k);
    const sp = Math.hypot(tr.vx, tr.vy) * 120; // marge selon la vitesse
    const g = 1 + age * 0.35;
    const w = p.w * g + sp, h = p.h * g + sp;
    const x = p.x - (w - p.w) / 2, y = p.y - (h - p.h) / 2;
    ctx.fillRect(Math.floor(ox + x * sx), Math.floor(oy + y * sy), Math.ceil(w * sx) + 1, Math.ceil(h * sy) + 1);
  }
}

/* ================= Écrans ================= */
function show(id) {
  for (const s of ['decoy', 'cam', 'gal']) $(s).classList.toggle('on', s === id);
  document.querySelector('meta[name=theme-color]').content = id === 'decoy' ? '#ffffff' : '#000000';
  document.body.style.background = id === 'decoy' ? '#fff' : '#000';
}

/* ================= Camouflage : bloc-notes ================= */
const NOTES_DEF = [
  { t: 'Courses', b: 'Courses\nlait\npâtes\ntomates\nlessive\npain\ncafé' },
  { t: 'À faire', b: 'À faire\nrappeler la banque\nrendre le livre à la médiathèque\nprendre rdv dentiste' },
  { t: 'Idées cadeaux', b: 'Idées cadeaux\nmaman : plaid\nThéo : jeu de société\n' },
  { t: 'Wifi chez Léa', b: 'Wifi chez Léa\nlivebox-3F2A' }
];
let notes = NOTES_DEF, editing = -1;
try { notes = JSON.parse(localStorage.getItem('memo.notes')) || NOTES_DEF; } catch (e) {}
function renderNotes() {
  $('dList').innerHTML = '';
  notes.forEach((n, i) => {
    const b = document.createElement('button'); b.className = 'note';
    const lines = n.b.split('\n');
    const t = document.createElement('b'); t.textContent = lines[0] || 'Nouvelle note';
    const s = document.createElement('span'); s.textContent = lines.slice(1).join(' ').slice(0, 40) || 'Pas de texte supplémentaire';
    b.append(t, s); b.onclick = () => openNote(i); $('dList').append(b);
  });
}
function openNote(i) { editing = i; $('dText').value = notes[i].b; $('dEdit').style.display = 'flex'; }
function closeNote() {
  if (editing >= 0) { notes[editing].b = $('dText').value; if (!notes[editing].b.trim()) notes.splice(editing, 1); }
  editing = -1; $('dEdit').style.display = 'none';
  try { localStorage.setItem('memo.notes', JSON.stringify(notes)); } catch (e) {}
  renderNotes();
}
$('dBack').onclick = closeNote; $('dDone').onclick = closeNote;
$('dNew').onclick = () => { notes.unshift({ b: '' }); openNote(0); $('dText').focus(); };
renderNotes();
// appui long sur le titre -> caméra
let lpT = null;
const lpStart = e => { e.preventDefault(); lpT = setTimeout(() => { lpT = null; if (navigator.vibrate) navigator.vibrate(10); openCamera(); }, 650); };
const lpEnd = () => { if (lpT) { clearTimeout(lpT); lpT = null; } };
$('dTitle').addEventListener('touchstart', lpStart, { passive: false });
$('dTitle').addEventListener('touchend', lpEnd); $('dTitle').addEventListener('touchcancel', lpEnd);
$('dTitle').addEventListener('mousedown', lpStart); $('dTitle').addEventListener('mouseup', lpEnd);
$('hintOk').onclick = () => { cfg.hintSeen = true; save(); $('hint').style.display = 'none'; };

/* ================= Caméra ================= */
const video = $('camVideo'), view = $('view'), vctx = view.getContext('2d', { alpha: false });
let stream = null, audioStream = null, wakeLock = null, camOn = false, facing = 'environment';
let rec = null, recInfo = null, gen = 0;

async function openCamera() {
  show('cam'); $('state').textContent = 'Ouverture…';
  tracks = [];
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } }, audio: false });
    video.srcObject = stream; await video.play();
    camOn = true; gen++; frameLoop(gen); pumpLoop(gen);
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch (e) {}
  } catch (e) {
    $('state').textContent = 'Caméra refusée. Réglages > Safari > Caméra > Autoriser.';
  }
  updState(); refreshGalThumb();
}
function closeCamera() {
  camOn = false;
  if (stream) stream.getTracks().forEach(t => t.stop());
  if (audioStream) audioStream.getTracks().forEach(t => t.stop());
  stream = audioStream = null; video.srcObject = null;
  try { wakeLock?.release(); } catch (e) {} wakeLock = null;
}
function updState() {
  const s = $('state');
  if (!camOn) return;
  if (!engineOk()) s.textContent = 'Chargement du détecteur… (image masquée)';
  else s.textContent = '';
}

// boucle d'affichage : à chaque nouvelle image de la caméra
let lastDraw = 0;
function frameLoop(g) {
  if (!camOn || g !== gen) return;
  const W = video.videoWidth, H = video.videoHeight;
  if (W && H) {
    const at = now();
    let cw = W, ch = H;
    if (rec) { cw = recInfo.W; ch = recInfo.H; }
    if (view.width !== cw || view.height !== ch) { view.width = cw; view.height = ch; }
    // pendant l'enregistrement la taille est figée : on adapte l'image dedans
    let sx = 1, sy = 1, ox = 0, oy = 0;
    if (cw !== W || ch !== H) {
      const s = Math.min(cw / W, ch / H); sx = sy = s; ox = (cw - W * s) / 2; oy = (ch - H * s) / 2;
      vctx.fillStyle = '#000'; vctx.fillRect(0, 0, cw, ch);
    }
    vctx.drawImage(video, ox, oy, W * sx, H * sy);
    // sécurité : si le détecteur n'a pas répondu récemment, tout en noir
    if (!engineOk() || at - lastDetAt > 900) { vctx.fillStyle = '#000'; vctx.fillRect(0, 0, cw, ch); }
    else drawMasks(vctx, at, sx, sy, ox, oy);
    lastDraw = at;
  }
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(() => frameLoop(g));
  else requestAnimationFrame(() => frameLoop(g));
}
// boucles de détection : chaque moteur reçoit une nouvelle image dès qu'il est libre
async function pumpLoop(g) {
  pumpPersons(g);
  let k = 0;
  while (camOn && g === gen) {
    if (!fE.ready || !video.videoWidth || document.hidden) { await sleep(60); continue; }
    const t = now();
    let bmp;
    try { bmp = await createImageBitmap(video); } catch (e) { await sleep(30); continue; }
    const W = bmp.width, H = bmp.height;
    const m = await fE.detect(bmp, t, detOpts(false));
    if (g !== gen) break;
    updateTracks(m.boxes, t, 'f');
    lastDetAt = now();
    if (++k % 10 === 0) {
      $('perf').textContent = `Visages : ${Math.round(fE.ms)} ms (${(1000 / fE.ms).toFixed(0)}/s, ${m.boxes.length} trouvés) · Silhouettes : ${pE && pE.ready ? Math.round(pE.ms) + ' ms' : 'off'} · ${fE.threads}+${pE ? pE.threads : 0} cœurs`;
      if (cfg.power === 'max' && fE.ms > 230 && k === 30) { cfg.power = 'mid'; save(); seg('sPower', 'power'); toast('Puissance passée en « Normal » pour rester fluide sur ce téléphone.', 4000); }
    }
  }
}
async function pumpPersons(g) {
  while (camOn && g === gen) {
    if (!cfg.pers || !pE || !pE.ready || !video.videoWidth || document.hidden) { await sleep(100); continue; }
    const t = now();
    let bmp;
    try { bmp = await createImageBitmap(video); } catch (e) { await sleep(50); continue; }
    const m = await pE.detect(bmp, t, detOpts(false));
    if (g !== gen) break;
    updateTracks(m.boxes, t, 'p');
    const gap = POWER[cfg.power].pGap; if (gap) await sleep(gap);
  }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

$('panic').onclick = panic;
$('flipBtn').onclick = async () => {
  if (rec) { toast('Arrête d\'abord de filmer.'); return; }
  facing = facing === 'environment' ? 'user' : 'environment';
  closeCamera(); await openCamera();
};
// zoom à deux doigts (si l'appareil le permet)
let pinch = null;
$('cam').addEventListener('touchstart', e => {
  if (e.touches.length !== 2 || !stream) return;
  const tr = stream.getVideoTracks()[0], caps = tr.getCapabilities ? tr.getCapabilities() : {};
  if (!caps.zoom) return;
  const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
  pinch = { d, z: (tr.getSettings().zoom || caps.zoom.min || 1), caps: caps.zoom, tr, busy: false };
}, { passive: true });
$('cam').addEventListener('touchmove', e => {
  if (!pinch || e.touches.length !== 2) return;
  const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
  const z = Math.max(pinch.caps.min, Math.min(Math.min(pinch.caps.max, 10), pinch.z * d / pinch.d));
  const zt = $('zoomT'); zt.style.display = 'block'; zt.firstChild.textContent = z.toFixed(1) + '×';
  clearTimeout(zt.h); zt.h = setTimeout(() => zt.style.display = 'none', 1200);
  if (!pinch.busy) { pinch.busy = true; pinch.tr.applyConstraints({ advanced: [{ zoom: z }] }).catch(() => {}).finally(() => { if (pinch) pinch.busy = false; }); }
}, { passive: true });
$('cam').addEventListener('touchend', e => { if (e.touches.length < 2) pinch = null; }, { passive: true });
$('cam').addEventListener('touchstart', e => { if (e.touches.length >= 3) panic(); }, { passive: true });
async function panic() {
  if (rec) await stopRec();
  closeCamera(); setBlack(false); $('sheet').style.display = 'none';
  show('decoy');
}
document.addEventListener('visibilitychange', async () => {
  if (document.hidden && camOn) { await panic(); }
});

/* ---- écran noir ---- */
function setBlack(on) { $('black').style.display = on ? 'block' : 'none'; }
$('blackBtn').onclick = () => setBlack(true);
let bTap = 0;
$('black').addEventListener('click', () => { const t = now(); if (t - bTap < 400) setBlack(false); bTap = t; });
$('black').addEventListener('touchstart', e => { if (e.touches.length >= 3) panic(); }, { passive: true });

/* ---- son : voix déformée ---- */
const PS_CODE = `class PS extends AudioWorkletProcessor{constructor(){super();this.N=8192;this.b=new Float32Array(this.N);this.w=0;this.p=0;this.win=1800;this.r=0.72;this.ph=0}
rd(d){let pos=this.w-d;while(pos<0)pos+=this.N;const i=pos|0,f=pos-i;return this.b[i%this.N]*(1-f)+this.b[(i+1)%this.N]*f}
process(inp,out){const x=inp[0]&&inp[0][0],y=out[0][0];if(!x){return true}const st=(1-this.r)/this.win;
for(let n=0;n<x.length;n++){this.b[this.w]=x[n];this.p+=st;if(this.p>=1)this.p-=1;const p2=(this.p+.5)%1;
const g1=Math.sin(Math.PI*this.p)**2,g2=Math.sin(Math.PI*p2)**2;let v=this.rd(this.p*this.win+2)*g1+this.rd(p2*this.win+2)*g2;
this.ph+=2*Math.PI*37/sampleRate;v=v*(0.75+0.25*Math.sin(this.ph));y[n]=v;for(let c=1;c<out[0].length;c++)out[0][c][n]=v;this.w=(this.w+1)%this.N}
for(let c=1;c<out.length;c++)out[c][0].set(y);return true}}registerProcessor('ps',PS);`;
let actx = null;
async function audioTrack() {
  if (cfg.audio === 'off') return null;
  audioStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false } });
  if (cfg.audio === 'on') return audioStream.getAudioTracks()[0];
  actx = actx || new AudioContext();
  await actx.resume();
  if (!audioTrack.loaded) { await actx.audioWorklet.addModule(URL.createObjectURL(new Blob([PS_CODE], { type: 'text/javascript' }))); audioTrack.loaded = true; }
  const src = actx.createMediaStreamSource(audioStream);
  const ps = new AudioWorkletNode(actx, 'ps');
  const lp = actx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 3400;
  const dst = actx.createMediaStreamDestination();
  src.connect(ps).connect(lp).connect(dst);
  return dst.stream.getAudioTracks()[0];
}

/* ---- enregistrement (masqué dès la source, sauvegardé en continu) ---- */
function pickType() {
  for (const t of ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'])
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(t)) return t;
  return '';
}
$('rec').onclick = () => rec ? stopRec() : startRec();
async function startRec() {
  if (!camOn || !engineOk()) { toast('Patiente, le détecteur charge.'); return; }
  const W = view.width, H = view.height;
  recInfo = { W, H, id: 'c' + Date.now(), start: Date.now(), i: 0, saving: Promise.resolve() };
  const out = view.captureStream(30);
  try { const a = await audioTrack(); if (a) out.addTrack(a); } catch (e) { toast('Micro refusé : vidéo sans son.'); }
  const type = pickType();
  rec = new MediaRecorder(out, type ? { mimeType: type, videoBitsPerSecond: 5e6 } : {});
  recInfo.mime = (rec.mimeType || type || 'video/mp4').split(';')[0];
  const thumb = await thumbOf(view);
  await db.put('clips', { id: recInfo.id, type: 'video', mime: recInfo.mime, created: recInfo.start, dur: 0, thumb, partial: true });
  rec.ondataavailable = e => {
    if (!e.data.size) return;
    const i = recInfo.i++, id = recInfo.id;
    recInfo.saving = recInfo.saving.then(() => db.put('chunks', { k: id + ':' + String(i).padStart(6, '0'), clip: id, blob: e.data }));
  };
  rec.start(1000);
  $('rec').classList.add('on'); $('recT').style.visibility = 'visible';
  recTimer();
  if (cfg.autoBlack) setBlack(true);
}
function recTimer() {
  if (!rec) return;
  const s = Math.floor((Date.now() - recInfo.start) / 1000);
  $('recT').textContent = '● ' + String(s / 60 | 0).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  setTimeout(recTimer, 500);
}
function stopRec() {
  return new Promise(res => {
    if (!rec) return res();
    const r = rec, info = recInfo;
    r.onstop = async () => {
      await info.saving;
      const c = await db.get('clips', info.id);
      if (c) { c.dur = (Date.now() - info.start) / 1000; c.partial = false; await db.put('clips', c); }
      if (audioStream) { audioStream.getTracks().forEach(t => t.stop()); audioStream = null; }
      refreshGalThumb(); res();
    };
    rec = null;
    $('rec').classList.remove('on'); $('recT').style.visibility = 'hidden';
    try { r.stop(); } catch (e) { res(); }
    toast('Vidéo masquée enregistrée dans l\'appli.');
  });
}
$('snap').onclick = async () => {
  if (!camOn || !engineOk()) return;
  const b = await new Promise(r => view.toBlob(r, 'image/jpeg', 0.92));
  await saveMedia(b, 'photo', 'image/jpeg', await thumbOf(view));
  view.style.opacity = 0.3; setTimeout(() => view.style.opacity = 1, 120);
};
$('setBtn').onclick = () => { $('sheet').style.display = 'block'; };
$('setClose').onclick = () => { $('sheet').style.display = 'none'; };

/* ================= Stockage (IndexedDB) ================= */
const db = (() => {
  let p = null;
  const open = () => p || (p = new Promise((res, rej) => {
    const r = indexedDB.open('memo', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('clips', { keyPath: 'id' }); const c = r.result.createObjectStore('chunks', { keyPath: 'k' }); c.createIndex('clip', 'clip'); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (store, mode, fn) => { const d = await open(); return new Promise((res, rej) => { const t = d.transaction(store, mode); const s = t.objectStore(store); const out = fn(s); t.oncomplete = () => res(out && out.result); t.onerror = () => rej(t.error); }); };
  return {
    put: (s, v) => tx(s, 'readwrite', st => st.put(v)),
    get: (s, k) => tx(s, 'readonly', st => st.get(k)),
    all: (s) => tx(s, 'readonly', st => st.getAll()),
    del: (s, k) => tx(s, 'readwrite', st => st.delete(k)),
    chunks: async (clip) => { const d = await open(); return new Promise(res => { const r = d.transaction('chunks').objectStore('chunks').index('clip').getAll(clip); r.onsuccess = () => res(r.result.sort((a, b) => a.k < b.k ? -1 : 1)); }); },
    delClip: async (clip) => { const d = await open(); return new Promise(res => { const t = d.transaction(['chunks', 'clips'], 'readwrite'); const ix = t.objectStore('chunks').index('clip'); ix.openKeyCursor(IDBKeyRange.only(clip)).onsuccess = e => { const c = e.target.result; if (c) { t.objectStore('chunks').delete(c.primaryKey); c.continue(); } }; t.objectStore('clips').delete(clip); t.oncomplete = res; }); },
    clear: async () => { await tx('clips', 'readwrite', s => s.clear()); await tx('chunks', 'readwrite', s => s.clear()); }
  };
})();
async function thumbOf(src) {
  const c = document.createElement('canvas'); const s = 200 / Math.max(src.width, src.height);
  c.width = Math.max(1, src.width * s); c.height = Math.max(1, src.height * s);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return new Promise(r => c.toBlob(r, 'image/jpeg', 0.7));
}
async function saveMedia(blob, type, mime, thumb, dur = 0) {
  const id = 'c' + Date.now() + Math.random().toString(36).slice(2, 5);
  await db.put('chunks', { k: id + ':000000', clip: id, blob });
  await db.put('clips', { id, type, mime, created: Date.now(), dur, thumb, partial: false });
  refreshGalThumb();
  return id;
}
async function clipBlob(c) {
  const ch = await db.chunks(c.id);
  return new Blob(ch.map(x => x.blob), { type: c.mime });
}

/* ================= Galerie ================= */
let urls = [];
const freeUrls = () => { urls.forEach(u => URL.revokeObjectURL(u)); urls = []; };
async function refreshGalThumb() {
  const all = (await db.all('clips')).sort((a, b) => b.created - a.created);
  const b = $('galBtn');
  if (b._u) URL.revokeObjectURL(b._u);
  if (all[0] && all[0].thumb) { b._u = URL.createObjectURL(all[0].thumb); b.style.backgroundImage = `url(${b._u})`; }
  else b.style.backgroundImage = 'none';
}
$('galBtn').onclick = async () => { if (rec) return; closeCamera(); await openGallery(); };
$('gBack').onclick = () => { freeUrls(); openCamera(); };
async function openGallery() {
  show('gal'); freeUrls();
  const all = (await db.all('clips')).sort((a, b) => b.created - a.created);
  const g = $('gGrid'); g.innerHTML = '';
  $('gEmpty').style.display = all.length ? 'none' : 'block';
  for (const c of all) {
    const d = document.createElement('button'); d.className = 'th';
    if (c.thumb) { const u = URL.createObjectURL(c.thumb); urls.push(u); d.style.backgroundImage = `url(${u})`; }
    const s = document.createElement('span');
    s.textContent = c.type === 'photo' ? '' : (c.dur ? `${Math.floor(c.dur / 60)}:${String(Math.round(c.dur % 60)).padStart(2, '0')}` : '▶');
    d.append(s); d.onclick = () => openViewer(c); g.append(d);
  }
}
let vClip = null, vUrl = null;
async function openViewer(c) {
  vClip = c; const blob = await clipBlob(c);
  vUrl = URL.createObjectURL(blob);
  const m = $('vMedia'); m.innerHTML = '';
  const el = document.createElement(c.type === 'photo' ? 'img' : 'video');
  el.src = vUrl; if (c.type !== 'photo') { el.controls = true; el.playsInline = true; }
  m.append(el);
  $('vInfo').textContent = new Date(c.created).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) + (c.partial ? ' · interrompue' : '');
  $('viewer').style.display = 'flex';
}
function closeViewer() { $('viewer').style.display = 'none'; $('vMedia').innerHTML = ''; if (vUrl) URL.revokeObjectURL(vUrl); vUrl = null; vClip = null; }
$('vBack').onclick = closeViewer;
$('vDel').onclick = async () => { if (!vClip) return; await db.delClip(vClip.id); closeViewer(); openGallery(); refreshGalThumb(); };
$('vExp').onclick = async () => {
  if (!vClip) return;
  const blob = await clipBlob(vClip);
  const ext = vClip.mime.includes('webm') ? 'webm' : vClip.mime.includes('jpeg') ? 'jpg' : 'mp4';
  const f = new File([blob], `IMG_${String(Math.floor(Math.random() * 9000) + 1000)}.${ext}`, { type: vClip.mime });
  try {
    if (navigator.canShare && navigator.canShare({ files: [f] })) { await navigator.share({ files: [f] }); return; }
  } catch (e) { if (e.name === 'AbortError') return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click();
};

/* ================= Import : masquer une vidéo / photo existante ================= */
// Analyse plus poussée qu'en direct : toutes les tuiles, silhouettes à chaque image,
// et chaque masque est étendu aux images d'avant ET d'après (rien ne passe entre deux détections).
let stopImport = false;
$('pStop').onclick = () => { stopImport = true; };
$('gImport').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  if (!engineOk()) { toast('Le détecteur charge encore, réessaie dans quelques secondes.'); return; }
  stopImport = false;
  $('prog').style.display = 'flex'; $('pBar').style.width = '0';
  try {
    if (f.type.startsWith('image/')) await importImage(f);
    else await importVideo(f);
  } catch (err) { toast('Erreur : ' + err.message, 5000); }
  $('prog').style.display = 'none';
  openGallery();
};
async function maskStill(src, W, H) {
  const bmp = await createImageBitmap(src);
  const m = await detectAll(bmp, 0, detOpts(true), cfg.pers);
  return m.boxes.map(toMask);
}
async function importImage(f) {
  $('pTxt').textContent = 'Analyse de la photo…';
  const img = await createImageBitmap(f);
  const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
  const x = c.getContext('2d'); x.drawImage(img, 0, 0);
  const ms = await maskStill(img, c.width, c.height);
  x.fillStyle = '#000'; for (const m of ms) x.fillRect(m.x, m.y, m.w, m.h);
  const b = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.92));
  await saveMedia(b, 'photo', 'image/jpeg', await thumbOf(c));
  toast(`${ms.length} zone(s) masquée(s).`);
}
const even = n => Math.max(2, Math.round(n / 2) * 2);
async function pickCodec(w, h, fps) {
  for (const codec of ['avc1.640034', 'avc1.640028', 'avc1.4d0028', 'avc1.42e01f']) {
    const cfg2 = { codec, width: w, height: h, bitrate: Math.round(w * h * fps * 0.15), framerate: fps };
    try { const s = await VideoEncoder.isConfigSupported(cfg2); if (s.supported) return cfg2; } catch (e) {}
  }
  return null;
}
const seek = (v, t) => new Promise(r => { v.onseeked = () => r(); v.currentTime = t; });
async function importVideo(f) {
  if (!('VideoEncoder' in window)) throw new Error('mets à jour iOS (16.4 minimum) pour masquer une vidéo importée');
  $('pTxt').textContent = 'Ouverture…';
  const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.preload = 'auto';
  v.src = URL.createObjectURL(f);
  await new Promise((r, j) => { v.onloadedmetadata = r; v.onerror = () => j(new Error('vidéo illisible')); });
  const sc = Math.min(1, 1280 / Math.max(v.videoWidth, v.videoHeight));
  const W = even(v.videoWidth * sc), H = even(v.videoHeight * sc), fps = 30;
  const codec = await pickCodec(W, H, fps);
  if (!codec) throw new Error('encodage vidéo indisponible');
  const muxer = new Mp4Muxer.Muxer({ target: new Mp4Muxer.ArrayBufferTarget(), video: { codec: 'avc', width: W, height: H, frameRate: fps }, fastStart: 'in-memory' });
  let encErr = null;
  const enc = new VideoEncoder({ output: (c, m) => muxer.addVideoChunk(c, m), error: e => encErr = e });
  enc.configure(codec);
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H; const cx = cv.getContext('2d');
  const cap = document.createElement('canvas'); cap.width = W; cap.height = H; const capx = cap.getContext('2d');
  const prev = $('pPrev'); prev.width = W / 4; prev.height = H / 4; const px = prev.getContext('2d');
  const total = Math.max(1, Math.floor(v.duration * fps)), K = 5; // masque étendu ±5 images
  const frames = [], dets = [];
  let thumb = null; const t0 = now();
  const emit = async (i) => {
    const fr = frames[i];
    cx.drawImage(fr, 0, 0, W, H); fr.close(); frames[i] = null;
    cx.fillStyle = '#000';
    for (let j = Math.max(0, i - K); j <= Math.min(total - 1, i + K); j++)
      for (const m of dets[j] || []) cx.fillRect(m.x, m.y, m.w, m.h);
    if (!thumb) thumb = await thumbOf(cv);
    const vf = new VideoFrame(cv, { timestamp: Math.round(i * 1e6 / fps), duration: Math.round(1e6 / fps) });
    enc.encode(vf, { keyFrame: i % (fps * 2) === 0 }); vf.close();
    while (enc.encodeQueueSize > 6) await new Promise(r => setTimeout(r, 5));
    px.drawImage(cv, 0, 0, prev.width, prev.height);
  };
  for (let i = 0; i < total; i++) {
    if (stopImport || encErr) break;
    await seek(v, Math.min(i / fps, v.duration - 0.001));
    capx.drawImage(v, 0, 0, W, H);
    const bmp = await createImageBitmap(cap);
    frames[i] = await createImageBitmap(cap);
    const m = await detectAll(bmp, 0, detOpts(true), cfg.pers);
    dets[i] = m.boxes.map(toMask);
    if (i - K >= 0) await emit(i - K);
    $('pBar').style.width = ((i + 1) / total * 100) + '%';
    const left = (now() - t0) / (i + 1) * (total - i - 1) / 1000;
    $('pTxt').textContent = `Image ${i + 1}/${total} · encore ~${Math.ceil(left)} s`;
  }
  if (!stopImport && !encErr) for (let i = Math.max(0, total - K); i < total; i++) if (frames[i]) await emit(i);
  frames.forEach(fr => fr && fr.close());
  await enc.flush(); enc.close(); URL.revokeObjectURL(v.src);
  if (encErr) throw encErr;
  if (stopImport) { toast('Annulé.'); return; }
  muxer.finalize();
  await saveMedia(new Blob([muxer.target.buffer], { type: 'video/mp4' }), 'video', 'video/mp4', thumb, total / fps);
  toast('Vidéo masquée. Le son a été retiré.');
}

/* ================= Panneau de réglages ================= */
function seg(id, key) {
  const el = $(id);
  const paint = () => el.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === cfg[key]));
  el.querySelectorAll('button').forEach(b => b.onclick = () => { cfg[key] = b.dataset.v; save(); paint(); });
  paint();
}
seg('sPower', 'power'); seg('sAudio', 'audio');
const bindR = (id, key) => { $(id).value = cfg[key]; $(id).oninput = () => { cfg[key] = +$(id).value; save(); }; };
bindR('sSens', 'sens'); bindR('sSize', 'size');
const bindC = (id, key) => { $(id).checked = cfg[key]; $(id).onchange = () => { cfg[key] = $(id).checked; save(); }; };
bindC('sPers', 'pers'); bindC('sDecoy', 'decoy'); bindC('sAutoBlack', 'autoBlack');
$('wipe').onclick = async () => {
  const b = $('wipe');
  if (b.dataset.sure) { await db.clear(); refreshGalThumb(); b.textContent = 'Effacé'; delete b.dataset.sure; setTimeout(() => b.textContent = 'Effacer', 1500); }
  else { b.dataset.sure = 1; b.textContent = 'Sûr ?'; setTimeout(() => { delete b.dataset.sure; b.textContent = 'Effacer'; }, 3000); }
};

/* ================= Démarrage ================= */
if (cfg.decoy) {
  show('decoy');
  if (!cfg.hintSeen) $('hint').style.display = 'block';
} else openCamera();
}
