'use strict';
{
const $ = id => document.getElementById(id);
const now = () => performance.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ================= Service worker + isolation ================= */
// + mise à jour automatique : quand une nouvelle version est en ligne, elle s'installe et la page se recharge
// (jamais pendant qu'on filme ou qu'une vidéo est en cours de traitement)
if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!self.crossOriginIsolated && !sessionStorage.getItem('coi')) { sessionStorage.setItem('coi', 1); location.reload(); return; }
    if (hadController) {
      const tryReload = () => { if (!rec && $('prog').style.display !== 'flex') location.reload(); else setTimeout(tryReload, 3000); };
      tryReload();
    }
  });
  navigator.serviceWorker.register('sw.js').then(reg => {
    if (!self.crossOriginIsolated && !sessionStorage.getItem('coi') && navigator.serviceWorker.controller) { sessionStorage.setItem('coi', 1); location.reload(); }
    try { reg.update(); } catch (e) {}
  }).catch(() => {});
}

/* ================= Réglages ================= */
const DEF = { power: 'max', sens: 70, size: 35, pers: true, style: 'black', audio: 'off', autoCheck: true, decoy: true, autoBlack: false, hintSeen: false };
let cfg = DEF;
try { cfg = Object.assign({}, DEF, JSON.parse(localStorage.getItem('memo.cfg') || '{}')); } catch (e) {}
const save = () => { try { localStorage.setItem('memo.cfg', JSON.stringify(cfg)); } catch (e) {} };

// voie rapide : côté long de l'image analysée à chaque image ; voie profonde : tuiles par passage
const POWER = {
  eco: { fastLong: 320, tiles: 0, pGap: 500 },
  mid: { fastLong: 384, tiles: 2, pGap: 200 },
  max: { fastLong: 416, tiles: 3, pGap: 0 }
};
const thrOf = () => 0.65 - cfg.sens / 100 * 0.43;          // seuil visage 0.65 .. 0.22
const pthrOf = () => 0.55 - cfg.sens / 100 * 0.2;          // seuil silhouette
// En « Max », la voie rapide s'adapte au téléphone : plus il est rapide, plus elle regarde en détail
let autoLong = 0, tuneAt = 0;
function tuneFast() {
  if (cfg.power !== 'max' || !E.fast || !E.fast.ms) { autoLong = 0; return; }
  const n = now(); if (n - tuneAt < 2000) return; tuneAt = n;
  const cur = autoLong || POWER.max.fastLong;
  if (E.fast.ms < 18 && cur < 576) autoLong = cur + 32;
  else if (E.fast.ms > 32 && cur > 352) autoLong = cur - 32;
  else autoLong = cur;
}
function liveOpts() {
  const p = { ...POWER[cfg.power] };
  if (cfg.power === 'max' && autoLong) p.fastLong = autoLong;
  return { ...p, thr: thrOf(), pthr: pthrOf() };
}
function fullOpts(rot, strict) { return { full: true, rot, thr: strict ? 0.35 : Math.max(0.3, thrOf()), pthr: pthrOf() }; }

function toast(t, ms = 2500) {
  const el = $('toast'); el.textContent = t; el.style.display = 'block';
  clearTimeout(toast.h); toast.h = setTimeout(() => el.style.display = 'none', ms);
}

/* ================= Moteurs : 3 workers en parallèle ================= */
const HC = navigator.hardwareConcurrency || 4;
function mkEngine(role, threads) {
  const e = { role, w: new Worker('worker.js'), ready: false, busy: false, pending: new Map(), id: 0, ms: 0 };
  e.w.onmessage = ev => {
    const m = ev.data;
    if (m.type === 'ready') { e.ready = true; updState(); }
    else if (m.type === 'error') { console.warn(role, m.msg); if (role === 'fast') $('state').textContent = 'Erreur moteur : ' + m.msg; }
    else if (m.type === 'log') console.warn(role, m.msg);
    else if (m.type === 'dets') {
      const cb = e.pending.get(m.id); e.pending.delete(m.id);
      if (!m.full) e.ms = e.ms ? e.ms * 0.85 + m.ms * 0.15 : m.ms;
      if (cb) cb(m);
    }
  };
  e.w.postMessage({ type: 'init', role, threads: self.crossOriginIsolated ? threads : 1 });
  e.run = (bmp, t, o, verify) => new Promise(res => {
    const id = ++e.id; e.busy = true;
    e.pending.set(id, m => { e.busy = false; res(m); });
    e.w.postMessage({ type: 'frame', id, bmp, t, o, verify }, [bmp]);
  });
  return e;
}
const E = {};
E.fast = mkEngine('fast', HC >= 6 ? 2 : 1);
setTimeout(() => { E.deep = mkEngine('deep', HC >= 8 ? 2 : 1); }, 200);
setTimeout(() => { E.persons = mkEngine('persons', 1); }, 600);
const ready = k => E[k] && E[k].ready;
window.__E = E;

/* ================= Suivi des visages ================= */
// Une piste = un visage (k:'f') ou une tête de silhouette (k:'p'), avec ses dernières observations datées.
// On peut alors connaître sa position à N'IMPORTE quel instant : interpolée entre deux observations,
// prolongée un court instant au-delà, et même un peu AVANT sa première détection.
let tracks = [], vetos = [], nextId = 1;
let frameW = 1280, frameH = 720, minFastW = 44;   // en dessous, la voie rapide ne voit pas assez bien pour conclure
const PRE = 160;     // ms : on masque un visage un peu avant sa 1re détection
const EXTRA = 220;   // ms : prolongation du mouvement au-delà de la dernière observation
function iou(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y), x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  const i = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return i / (a.w * a.h + b.w * b.h - i || 1);
}
const confirmed = tr => tr.hits >= 2 || tr.maxS >= 0.6;
// grille spatiale : on ne compare un visage qu'aux pistes proches (foules de centaines de visages)
const CELL = 96;
function grid(boxes) {
  const g = new Map();
  boxes.forEach((b, i) => {
    if (!b) return;
    const k = ((b.x + b.w / 2) / CELL | 0) + ',' + ((b.y + b.h / 2) / CELL | 0);
    let l = g.get(k); if (!l) g.set(k, l = []); l.push(i);
  });
  return g;
}
function near(g, b, maxW) {
  const cx = (b.x + b.w / 2) / CELL | 0, cy = (b.y + b.h / 2) / CELL | 0;
  const r = 1 + Math.ceil(Math.max(b.w, maxW) * 0.9 / CELL);
  const out = [];
  for (let x = cx - r; x <= cx + r; x++) for (let y = cy - r; y <= cy + r; y++) { const l = g.get(x + ',' + y); if (l) for (const i of l) out.push(i); }
  return out;
}
function deepRevisit() { const d = E.deep && E.deep.ms || 150; const n = POWER[cfg.power].tiles; return n ? d * (9 / n) : d; }
function ttl(tr) {
  if (tr.k === 'p') { const p = (E.persons && E.persons.ms) || 200; return Math.max(700, p * 3 + POWER[cfg.power].pGap); }
  if (!confirmed(tr)) return tr.src === 'deep' ? deepRevisit() * 1.3 + 150 : 260;
  return Math.max(900, deepRevisit() * 2.2);
}
// position brute (boîte du détecteur) d'une piste à l'instant tau
function boxAt(tr, tau) {
  if (tau > tr.end || tau - tr.seen > ttl(tr)) return null;   // piste terminée à cet instant
  const o = tr.obs, n = o.length;
  if (tau <= o[0].t) return o[0].t - tau <= PRE ? { ...o[0], ex: 0 } : null;
  for (let i = n - 1; i > 0; i--) {
    if (o[i - 1].t <= tau && tau <= o[i].t) {
      const a = o[i - 1], b = o[i], f = (tau - a.t) / Math.max(1, b.t - a.t);
      return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, w: a.w + (b.w - a.w) * f, h: a.h + (b.h - a.h) * f, ex: 0, P: b.P && a.P ? b.P.map((v, j) => a.P[j] + (v - a.P[j]) * f) : (b.P || a.P) };
    }
  }
  const L = o[n - 1];
  let vx = 0, vy = 0;
  if (n > 1) { const P = o[n - 2], dt = L.t - P.t; if (dt > 0 && dt < 450) { vx = ((L.x + L.w / 2) - (P.x + P.w / 2)) / dt; vy = ((L.y + L.h / 2) - (P.y + P.h / 2)) / dt; } }
  const lim = 3; vx = Math.max(-lim, Math.min(lim, vx)); vy = Math.max(-lim, Math.min(lim, vy));
  const dt = Math.min(tau - L.t, EXTRA);
  return { x: L.x + vx * dt, y: L.y + vy * dt, w: L.w, h: L.h, ex: Math.hypot(vx, vy) * dt, age: tau - L.t, P: L.P && [L.P[0] + vx * dt, L.P[1] + vy * dt, L.P[2], L.P[3]] };
}
function addObs(tr, d, t) {
  // taille lissée de façon symétrique (pas d'emballement)
  const prev = tr.obs.filter(o => Math.abs(o.t - t) < 350).pop();
  let w = d.w, h = d.h;
  if (prev) { w = d.w * 0.6 + prev.w * 0.4; h = d.h * 0.6 + prev.h * 0.4; }
  const o = { t, x: d.x + d.w / 2 - w / 2, y: d.y + d.h / 2 - h / 2, w, h, P: d.P };
  let i = tr.obs.length; while (i > 0 && tr.obs[i - 1].t > t) i--;
  if (i > 0 && Math.abs(tr.obs[i - 1].t - t) < 1) tr.obs[i - 1] = o; else tr.obs.splice(i, 0, o);
  if (tr.obs.length > 8) tr.obs.shift();
  tr.seen = Math.max(tr.seen, t);
}
function addDets(dets, t, kind, src) {
  const t0a = now(); try { return addDets_(dets, t, kind, src); } finally { stats.addMs = (stats.addMs || 0) * 0.9 + (now() - t0a) * 0.1; }
}
function addDets_(dets, t, kind, src) {
  const nowT = now();
  vetos = vetos.filter(v => v.until > nowT);
  const cand = tracks.filter(tr => tr.k === kind && tr.end > t);
  const pred = cand.map(tr => boxAt(tr, t) || tr.obs[tr.obs.length - 1]);
  const pairs = [];
  const pg = grid(pred);
  let maxPW = 0; for (const p of pred) if (p && p.w > maxPW) maxPW = p.w;
  dets.forEach((d, di) => {
    near(pg, d, maxPW).forEach(ti => {
      const tr = cand[ti], p = pred[ti];
      let s = iou(p, d);
      const dist = Math.hypot((p.x + p.w / 2) - (d.x + d.w / 2), (p.y + p.h / 2) - (d.y + d.h / 2)) / Math.max(p.w, p.h, d.w, d.h);
      const sizeOk = d.w / p.w < 2.2 && p.w / d.w < 2.2;
      if (s < 0.15 && dist < 0.7 && sizeOk) s = 0.15 * (1 - dist / 0.7) + 0.01;
      if (s > 0.01 && sizeOk) pairs.push([s, ti, di]);
    });
  });
  pairs.sort((a, b) => b[0] - a[0]);
  const usedT = new Set(), usedD = new Set();
  for (const [, ti, di] of pairs) {
    if (usedT.has(ti) || usedD.has(di)) continue;
    usedT.add(ti); usedD.add(di);
    const tr = cand[ti], d = dets[di];
    addObs(tr, d, t); tr.hits++; tr.maxS = Math.max(tr.maxS, d.s); tr.miss = 0;
    if (src === 'fast') tr.src = 'fast';
  }
  // « preuve négative » : la voie concernée a regardé toute l'image et n'a pas revu ce visage / cette tête
  const kill = new Set();
  cand.forEach((tr, ti) => {
    if (usedT.has(ti) || tr.obs[tr.obs.length - 1].t > t) return;
    const p = pred[ti];
    if (src === 'fast' && p.w < minFastW) return;      // trop petit pour la voie rapide : on ne conclut rien
    if (src === 'deep') return;
    const cx = p.x + p.w / 2, cy = p.y + p.h / 2;
    if (cx < 0 || cy < 0 || cx > frameW || cy > frameH) { if (++tr.miss >= 3) kill.add(tr); return; }
    tr.miss = (tr.miss || 0) + 1;
    if (tr.miss >= (src === 'persons' ? 3 : 15)) kill.add(tr);
  });
  kill.forEach(tr => { tr.end = Math.min(tr.end, t); });
  dets.forEach((d, di) => {
    if (usedD.has(di)) return;
    if (kind === 'f' && d.s < 0.6 && vetos.some(v => iou(v, d) > 0.25)) return; // zone déjà jugée « pas un visage »
    const tr = { id: nextId++, k: kind, obs: [], hits: 1, maxS: d.s, neg: 0, miss: 0, lastVer: 0, seen: t, src, end: Infinity };
    addObs(tr, d, t); tracks.push(tr);
  });
  if (kind === 'f') mergeTracks(t);
  gcTracks();
  if (tracks.length > 800) tracks = tracks.slice(-800);
}
// Une piste terminée reste valable pour les images d'AVANT sa fin, encore en attente d'affichage.
// On ne l'oublie qu'une fois toutes ces images affichées.
function gcTracks() {
  const oldest = (buf.length ? buf[0].t : now()) - 150;
  tracks = tracks.filter(tr => Math.min(tr.end, tr.seen + ttl(tr)) > oldest);
}
// résultat de la vérification par recadrage : si on est SÛR que ce n'est pas un visage, le carré disparaît
function applyVerify(ver, t) {
  for (const v of ver) {
    const tr = tracks.find(x => x.id === v.id); if (!tr) continue;
    if (v.s < 0.2) tr.neg++;
    else { tr.neg = 0; tr.maxS = Math.max(tr.maxS, v.s); if (v.s > 0.5) tr.hits++; }
    if (v.s < 0.15 && tr.miss >= 2) { tr.end = Math.min(tr.end, t); stats.gone++; continue; }   // plus de visage ici : le carré s'en va (à partir de cette image)
    if (tr.neg >= 2 && tr.maxS < 0.62) {
      const L = tr.obs[tr.obs.length - 1];
      vetos.push({ x: L.x, y: L.y, w: L.w, h: L.h, until: now() + 1500 });
      tracks.splice(tracks.indexOf(tr), 1);
      stats.rejected++;
    }
  }
}
function verifyList(t) {
  const n = now(), out = [];
  const cands = tracks.filter(tr => tr.k === 'f' && tr.end > t);
  // d'abord les carrés que la voie rapide ne revoit plus, puis les carrés douteux
  cands.sort((a, b) => (b.miss >= 2) - (a.miss >= 2));
  for (const tr of cands) {
    if (out.length >= 4) break;
    const missed = tr.miss >= 2;
    if (!missed && (tr.maxS >= 0.75 || n - tr.lastVer < 300)) continue;
    if (missed && n - tr.lastVer < 60) continue;
    const b = boxAt(tr, t); if (!b || b.w < 22) continue;
    tr.lastVer = n; out.push({ id: tr.id, x: b.x, y: b.y, w: b.w, h: b.h });
  }
  return out;
}
// boîte détecteur -> zone à masquer
function toMask(b, k) {
  const g = 0.15 + cfg.size / 100 * 0.7;
  if (k === 'p') { const f = 1 + g * 0.3; return { x: b.x - b.w * (f - 1) / 2, y: b.y - b.h * (f - 1) / 2, w: b.w * f, h: b.h * f, k }; }
  const w = b.w * (1 + 1.5 * g), h = b.h * (1 + 2 * g);
  return { x: b.x + b.w / 2 - w / 2, y: b.y + b.h * 0.42 - h / 2, w, h, k };
}
// toutes les zones à masquer à l'instant tau
function masksAt(tau) {
  const faces = [], heads = [], raw = [];
  for (const tr of tracks) {
    const b = boxAt(tr, tau); if (!b) continue;
    const m = toMask(b, tr.k);
    // marge seulement quand on prolonge le mouvement, ou si la piste n'est plus vue depuis un moment
    const grow = 1 + Math.min(Math.max(0, b.age || 0), 600) / 600 * 0.2;
    const e = Math.min((b.ex || 0) * 0.6, m.w * 0.35);
    const w = m.w * grow + e, h = m.h * grow + e;
    const r = { x: m.x - (w - m.w) / 2, y: m.y - (h - m.h) / 2, w, h, k: tr.k, P: b.P, tr, b };
    if (tr.k === 'f') { faces.push(r); raw.push(b); } else heads.push(r);
  }
  // une silhouette dont le visage est déjà détecté n'a pas besoin de carré en plus
  const hs = heads.filter(h => {
    const P = h.P || [h.x, h.y, h.w, h.h];
    return !raw.some(f => {
      const cx = f.x + f.w / 2, cy = f.y + f.h / 2;
      const inPerson = cx > P[0] && cx < P[0] + P[2] && cy > P[1] - P[3] * 0.3 && cy < P[1] + P[3] * 0.5 && f.w > P[2] * 0.12;
      const onHead = cx > h.x - h.w * 0.3 && cx < h.x + h.w * 1.3 && cy > h.y - h.h * 0.5 && cy < h.y + h.h * 1.3;
      return inPerson || onHead;
    });
  });
  return faces.concat(hs);
}
// fusionne les pistes en double sur un même visage
function mergeTracks(t) {
  const fs = tracks.filter(tr => tr.k === 'f' && tr.end > t);
  const bx = fs.map(tr => boxAt(tr, t));
  const g = grid(bx);
  let maxW = 0; for (const b of bx) if (b && b.w > maxW) maxW = b.w;
  const kill = new Set();
  const cIn = (p, q) => { const cx = p.x + p.w / 2, cy = p.y + p.h / 2; return cx > q.x && cx < q.x + q.w && cy > q.y && cy < q.y + q.h; };
  for (let i = 0; i < fs.length; i++) {
    const pa = bx[i]; if (!pa) continue;
    for (const j of near(g, pa, maxW)) {
      if (j <= i) continue;
      const a = fs[i], b = fs[j]; if (kill.has(a) || kill.has(b)) continue;
      const pb = bx[j]; if (!pb) continue;
      const ov = iou(pa, pb);
      // doublon, ou ancienne piste « fantôme » posée sur un visage déjà suivi
      const staleA = (a.miss || 0) >= 2 && !(b.miss >= 2), staleB = (b.miss || 0) >= 2 && !(a.miss >= 2);
      if (ov > 0.4 || ((staleA || staleB) && (ov > 0.15 || cIn(pa, pb) || cIn(pb, pa)))) {
        const [keep, drop] = staleA ? [b, a] : staleB ? [a, b] : a.hits >= b.hits ? [a, b] : [b, a];
        keep.hits += drop.hits; keep.maxS = Math.max(keep.maxS, drop.maxS); kill.add(drop);
      }
    }
  }
  kill.forEach(tr => { tr.end = Math.min(tr.end, t); });
}

/* ================= Dessin des masques (noir ou flou) ================= */
const tiny = document.createElement('canvas'); tiny.width = tiny.height = 8;
const tctx = tiny.getContext('2d');
const mosaic = document.createElement('canvas'), mctx = mosaic.getContext('2d');
function paintMasks(ctx, src, rects, sx = 1, ox = 0, oy = 0, style = cfg.style) {
  const CW = ctx.canvas.width, CH = ctx.canvas.height;
  if (style === 'blur') {
    // Petits visages (foule) : une seule copie très réduite de l'image (1/10), recopiée agrandie sur chaque
    // zone -> rapide même avec des centaines de visages, et chaque petit visage ne garde que 2-6 blocs.
    const big = [], small = [];
    for (const r of rects) (r.w * sx < 70 ? small : big).push(r);
    if (small.length) {
      const sw = Math.max(1, Math.round(CW / 10)), sh = Math.max(1, Math.round(CH / 10));
      if (mosaic.width !== sw || mosaic.height !== sh) { mosaic.width = sw; mosaic.height = sh; }
      mctx.imageSmoothingEnabled = true; mctx.drawImage(ctx.canvas, 0, 0, sw, sh);
      ctx.imageSmoothingEnabled = true;
      for (const r of small) {
        const x0 = Math.max(0, ox + r.x * sx), y0 = Math.max(0, oy + r.y * sx);
        const x1 = Math.min(CW, ox + (r.x + r.w) * sx), y1 = Math.min(CH, oy + (r.y + r.h) * sx);
        if (x1 - x0 < 1 || y1 - y0 < 1) continue;
        ctx.drawImage(mosaic, x0 / 10, y0 / 10, Math.max(0.5, (x1 - x0) / 10), Math.max(0.5, (y1 - y0) / 10), x0, y0, x1 - x0, y1 - y0);
      }
    }
    // Grands visages : réduits à quelques pixels (au plus 7x8) puis agrandis, en ellipse
    for (const r of big) {
      const x = ox + r.x * sx, y = oy + r.y * sx, w = r.w * sx, h = r.h * sx;
      const x0 = Math.max(0, x), y0 = Math.max(0, y), x1 = Math.min(CW, x + w), y1 = Math.min(CH, y + h);
      if (x1 - x0 < 2 || y1 - y0 < 2) continue;
      const cw = Math.max(2, Math.min(7, Math.round((x1 - x0) / 9))), ch = Math.max(2, Math.min(8, Math.round((y1 - y0) / 9)));
      tctx.clearRect(0, 0, 8, 8);
      tctx.drawImage(ctx.canvas, x0, y0, x1 - x0, y1 - y0, 0, 0, cw, ch);
      ctx.save();
      ctx.beginPath(); ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2); ctx.clip();
      ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(tiny, 0, 0, cw, ch, x0 - (x1 - x0) * 0.08, y0 - (y1 - y0) * 0.08, (x1 - x0) * 1.16, (y1 - y0) * 1.16);
      ctx.restore();
    }
  } else {
    ctx.fillStyle = '#000';
    for (const r of rects) ctx.fillRect(Math.floor(ox + r.x * sx), Math.floor(oy + r.y * sx), Math.ceil(r.w * sx) + 1, Math.ceil(r.h * sx) + 1);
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
  { b: 'Courses\nlait\npâtes\ntomates\nlessive\npain\ncafé' },
  { b: 'À faire\nrappeler la banque\nrendre le livre à la médiathèque\nprendre rdv dentiste' },
  { b: 'Idées cadeaux\nmaman : plaid\nThéo : jeu de société\n' },
  { b: 'Wifi chez Léa\nlivebox-3F2A' }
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
let lpT = null;
const lpStart = e => { e.preventDefault(); lpT = setTimeout(() => { lpT = null; if (navigator.vibrate) navigator.vibrate(10); openCamera(); }, 650); };
const lpEnd = () => { if (lpT) { clearTimeout(lpT); lpT = null; } };
$('dTitle').addEventListener('touchstart', lpStart, { passive: false });
$('dTitle').addEventListener('touchend', lpEnd); $('dTitle').addEventListener('touchcancel', lpEnd);
$('dTitle').addEventListener('mousedown', lpStart); $('dTitle').addEventListener('mouseup', lpEnd);
$('hintOk').onclick = () => { cfg.hintSeen = true; save(); $('hint').style.display = 'none'; };

/* ================= Caméra ================= */
const video = $('camVideo'), view = $('view'), vctx = view.getContext('2d', { alpha: false });
let stream = null, audioStream = null, wakeLock = null, camOn = false, facing = 'environment', gen = 0;
let rec = null, recInfo = null;
let buf = [];                // images en attente d'affichage (décalées de quelques ms)
let fastDoneT = -1, deepDoneT = -1, persDoneT = -1, lastFastAt = 0, lastPAt = 0, lastDAt = 0, capturing = false;
const stats = { lat: 0, rejected: 0, gone: 0, drawn: 0, jit: 0 };
window.__stats = stats;

async function openCamera() {
  show('cam'); $('state').textContent = 'Ouverture…';
  tracks = []; vetos = []; buf.forEach(f => f.bmp.close()); buf = []; fastDoneT = -1; deepDoneT = -1; persDoneT = -1; D = 80; lastDrawAt = 0;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: Object.assign({ facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } }, window.__camC || {}), audio: false });
    video.srcObject = stream; await video.play();
    view.style.transform = facing === 'user' ? 'scaleX(-1)' : '';
    camOn = true; gen++; const g = gen;
    if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(() => onFrame(g));
    else rafCapture(g);
    tick(g);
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
  buf.forEach(f => f.bmp.close()); buf = [];
  try { wakeLock?.release(); } catch (e) {} wakeLock = null;
}
function updState() {
  if (!camOn) return;
  $('state').textContent = ready('fast') ? '' : 'Chargement du détecteur… (image masquée)';
}
let lastVT = -1;
function rafCapture(g) {
  if (!camOn || g !== gen) return;
  if (video.currentTime !== lastVT) { lastVT = video.currentTime; onFrame(g, true); }
  requestAnimationFrame(() => rafCapture(g));
}
// À chaque nouvelle image de la caméra : on la garde de côté et on l'envoie aux détecteurs libres
async function onFrame(g, noRe) {
  if (!camOn || g !== gen) return;
  if (!noRe) video.requestVideoFrameCallback(() => onFrame(g));
  if (capturing || !video.videoWidth || document.hidden) return;
  capturing = true;
  const t = now();
  let bmp;
  try { bmp = await createImageBitmap(video); } catch (e) { capturing = false; return; }
  const jobs = [];
  tuneFast();
  const o = liveOpts();
  // quand on ne filme pas, les voies lentes tournent un peu moins souvent (batterie, chauffe)
  const idle = !rec;
  if (ready('fast') && !E.fast.busy) jobs.push('fast');
  if (ready('deep') && !E.deep.busy && (!idle || t - lastDAt >= 120)) { jobs.push('deep'); lastDAt = t; }
  if (cfg.pers && ready('persons') && !E.persons.busy && t - lastPAt >= POWER[cfg.power].pGap + (idle ? 150 : 0)) jobs.push('persons');
  let copies = [];
  try { copies = await Promise.all(jobs.map(() => createImageBitmap(bmp))); } catch (e) {}
  capturing = false;
  if (g !== gen) { bmp.close(); copies.forEach(c => c.close()); return; }
  buf.push({ bmp, t });
  frameW = bmp.width; frameH = bmp.height; minFastW = Math.max(frameW, frameH) / o.fastLong * 14;
  while (buf.length > 18) buf.shift().bmp.close();
  jobs.forEach((k, i) => {
    if (!copies[i]) return;
    if (k === 'fast') {
      E.fast.run(copies[i], t, o, verifyList(t)).then(m => {
        if (g !== gen) return;
        if (window.__fastLog) window.__fastLog.push([Math.round(m.t), m.boxes.length, Math.round(m.ms), Math.round(now()), m.boxes.map(b => [Math.round(b.x), Math.round(b.y)]).join(' ')]);
        addDets(m.boxes, m.t, 'f', 'fast'); applyVerify(m.ver, m.t);
        fastDoneT = Math.max(fastDoneT, m.t); lastFastAt = now();
      });
    } else if (k === 'deep') {
      E.deep.run(copies[i], t, o).then(m => { if (g === gen) { addDets(m.boxes, m.t, 'f', 'deep'); deepDoneT = Math.max(deepDoneT, m.t); } });
    } else {
      lastPAt = t;
      E.persons.run(copies[i], t, o).then(m => { if (g === gen) { addDets(m.boxes, m.t, 'p', 'persons'); persDoneT = Math.max(persDoneT, m.t); } });
    }
  });
}
// Affichage : une image n'est montrée que quand la voie rapide l'a analysée (ou au bout d'un court délai max).
// Les carrés sont donc calés sur l'image exacte, sans retard.
function maxDelay() { return Math.max(60, Math.min(230, (E.fast.ms || 60) * 2.3 + 30)); }
// Pendant l'enregistrement, si le téléphone est assez rapide, on attend aussi la voie profonde :
// même un visage minuscule qui apparaît est masqué dès sa première image (l'aperçu a alors ~0,1-0,3 s de décalage).
function waitDeep() { return !!rec && ready('deep') && E.deep.ms > 0 && E.deep.ms < (window.__deepGate || 220); }
function deepDelay() { return Math.min(420, E.deep.ms * 2.2 + 40); }
// les silhouettes (têtes de dos) sont attendues aussi, quand leur détecteur n'est pas plus lent que le fin
function waitPers() { return waitDeep() && cfg.pers && ready('persons') && E.persons.ms > 0 && E.persons.ms <= E.deep.ms * 1.2; }
function isReady(F, n) {
  if (n - F.t >= (waitDeep() ? Math.max(maxDelay(), deepDelay()) : maxDelay())) return true;
  return fastDoneT >= F.t && (!waitDeep() || deepDoneT >= F.t) && (!waitPers() || persDoneT >= F.t);
}
// Décalage CONSTANT : chaque image est affichée exactement D ms après sa capture (D s'adapte lentement
// au temps réel des détecteurs). Les images sortent donc au rythme régulier de la caméra : aperçu et
// vidéo enregistrée bien fluides, sans rafales.
let D = 80, lastDrawAt = 0;
function tick(g) {
  if (!camOn || g !== gen) return;
  requestAnimationFrame(() => tick(g));
  const n = now();
  for (const F of buf) if (!F.readyAt && isReady(F, n)) { F.readyAt = n; const need = (n - F.t) * 1.1 + 8; D = need > D ? Math.min(450, need) : D * 0.99 + need * 0.01; }
  if (!buf.length) return;
  let k = 0;
  if (rec) {
    // pendant l'enregistrement : décalage constant D -> images au rythme régulier de la caméra (vidéo fluide)
    while (k < buf.length && buf[k].readyAt && n >= buf[k].t + D) k++;
    if (!k) { if (n - buf[0].t < 450) return; k = 1; }   // filet : jamais plus de 450 ms de retard
    while (k > 8) { buf.shift().bmp.close(); k--; }
  } else {
    // aperçu seul : on montre chaque image dès qu'elle est prête (le moins de décalage possible)
    while (k < buf.length && buf[k].readyAt) k++;
    if (!k) return;
    while (k > 3) { buf.shift().bmp.close(); k--; }
  }
  const F = buf.shift();
  drawFrame(F, n);
  F.bmp.close();
  if (lastDrawAt) stats.jit = stats.jit * 0.95 + Math.abs((n - lastDrawAt) - (F.t - stats.lastFT)) * 0.05;
  stats.lastFT = F.t; lastDrawAt = n; stats.D = D;
}
let logT0 = 0;
function drawFrame(F, n) {
  const W = F.bmp.width, H = F.bmp.height;
  let cw = W, ch = H;
  if (rec) { cw = recInfo.W; ch = recInfo.H; }
  if (view.width !== cw || view.height !== ch) { view.width = cw; view.height = ch; }
  let s = 1, ox = 0, oy = 0;
  if (cw !== W || ch !== H) {
    s = Math.min(cw / W, ch / H); ox = (cw - W * s) / 2; oy = (ch - H * s) / 2;
    vctx.fillStyle = '#000'; vctx.fillRect(0, 0, cw, ch);
  }
  vctx.drawImage(F.bmp, ox, oy, W * s, H * s);
  let rects = [];
  if (!ready('fast') || n - lastFastAt > 700) { vctx.fillStyle = '#000'; vctx.fillRect(0, 0, cw, ch); }
  else {
    rects = masksAt(F.t);
    if (window.__dbgDraw) {
      vctx.lineWidth = 3; vctx.font = '14px sans-serif';
      for (const r of rects) {
        vctx.strokeStyle = r.k === 'p' ? '#08f' : r.tr.src === 'deep' ? '#f80' : '#f00';
        vctx.strokeRect(ox + r.x * s, oy + r.y * s, r.w * s, r.h * s);
        vctx.strokeStyle = '#0f0'; vctx.lineWidth = 1; vctx.strokeRect(ox + r.b.x * s, oy + r.b.y * s, r.b.w * s, r.b.h * s); vctx.lineWidth = 3;
        vctx.fillStyle = '#ff0'; vctx.fillText(`${r.tr.id} h${r.tr.hits} s${r.tr.maxS.toFixed(2)} a${Math.round(r.b.age || 0)}`, ox + r.x * s + 3, oy + r.y * s + 15);
      }
    } else paintMasks(vctx, F.bmp, rects, s, ox, oy);
  }
  stats.lat = stats.lat ? stats.lat * 0.95 + (n - F.t) * 0.05 : n - F.t; stats.drawn++;
  if (rec && recInfo.log && recInfo.t0) {
    recInfo.log.push([Math.round(n - recInfo.t0), rects.map(r => [Math.round(ox + r.x * s), Math.round(oy + r.y * s), Math.round(r.w * s), Math.round(r.h * s)])]);
  }
  if (window.__afterDraw) window.__afterDraw(vctx, cw, ch, F.t, rects, tracks);
}

$('panic').onclick = panic;
$('flipBtn').onclick = async () => {
  if (rec) { toast('Arrête d\'abord de filmer.'); return; }
  facing = facing === 'environment' ? 'user' : 'environment';
  closeCamera(); await openCamera();
};
// panique : 3 doigts n'importe où (caméra, galerie, vérification en cours…), ou bouton ‹
document.addEventListener('touchstart', e => { if (e.touches.length >= 3 && !$('decoy').classList.contains('on')) panic(); }, { passive: true });
$('pPanic').onclick = panic;
async function panic() {
  stopJob = true;                       // interrompt aussi une vérification / un import en cours
  if (rec) await stopRec(true);
  closeCamera(); setBlack(false); $('sheet').style.display = 'none'; hideProg();
  show('decoy');
}
document.addEventListener('visibilitychange', async () => { if (document.hidden && camOn) await panic(); });

// zoom à deux doigts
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

/* ---- écran noir ---- */
function setBlack(on) { $('black').style.display = on ? 'block' : 'none'; }
$('blackBtn').onclick = () => setBlack(true);
let bTap = 0;
$('black').addEventListener('click', () => { const t = now(); if (t - bTap < 400) setBlack(false); bTap = t; });


/* ---- son : voix déformée ---- */
const PS_CODE = `class PS extends AudioWorkletProcessor{constructor(){super();this.N=8192;this.b=new Float32Array(this.N);this.w=0;this.p=0;this.win=1800;this.r=0.72;this.ph=0}
rd(d){let pos=this.w-d;while(pos<0)pos+=this.N;const i=pos|0,f=pos-i;return this.b[i%this.N]*(1-f)+this.b[(i+1)%this.N]*f}
process(inp,out){const x=inp[0]&&inp[0][0],y=out[0][0];if(!x){return true}const st=(1-this.r)/this.win;
for(let n=0;n<x.length;n++){this.b[this.w]=x[n];this.p+=st;if(this.p>=1)this.p-=1;const p2=(this.p+.5)%1;
const g1=Math.sin(Math.PI*this.p)**2,g2=Math.sin(Math.PI*p2)**2;let v=this.rd(this.p*this.win+2)*g1+this.rd(p2*this.win+2)*g2;
this.ph+=2*Math.PI*37/sampleRate;v=v*(0.75+0.25*Math.sin(this.ph));y[n]=v;for(let c=1;c<out[0].length;c++)out[0][c][n]=v;this.w=(this.w+1)%this.N}
for(let c=1;c<out.length;c++)out[c][0].set(y);return true}}registerProcessor('ps',PS);`;
let actx = null, psLoaded = false;
// Safari ne laisse démarrer le son que pendant un geste : on « réveille » l'audio dès qu'on touche un bouton
function primeAudio() { try { actx = actx || new AudioContext(); if (actx.state !== 'running') actx.resume(); } catch (e) {} }
document.addEventListener('touchend', primeAudio, { passive: true });
document.addEventListener('click', primeAudio, true);
async function audioCtx() {
  actx = actx || new AudioContext();
  try { await actx.resume(); } catch (e) {}
  if (!psLoaded) { await actx.audioWorklet.addModule(URL.createObjectURL(new Blob([PS_CODE], { type: 'text/javascript' }))); psLoaded = true; }
  return actx;
}
// applique la déformation de voix à un nœud audio, renvoie la sortie
function voiceChain(ac, node) {
  const ps = new AudioWorkletNode(ac, 'ps');
  const lp = ac.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 3400;
  node.connect(ps).connect(lp);
  return lp;
}
async function micTrack() {
  if (cfg.audio === 'off') return null;
  audioStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false } });
  if (cfg.audio === 'on') return audioStream.getAudioTracks()[0];
  const ac = await audioCtx();
  const dst = ac.createMediaStreamDestination();
  voiceChain(ac, ac.createMediaStreamSource(audioStream)).connect(dst);
  return dst.stream.getAudioTracks()[0];
}

/* ---- enregistrement (masqué dès la source, sauvegardé chaque seconde) ---- */
function pickType() {
  for (const t of ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'])
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(t)) return t;
  return '';
}
$('rec').onclick = () => rec ? stopRec() : startRec();
async function startRec() {
  if (!camOn || !ready('fast')) { toast('Patiente, le détecteur charge.'); return; }
  const W = view.width, H = view.height;
  recInfo = { W, H, id: 'c' + Date.now(), start: Date.now(), i: 0, saving: Promise.resolve(), log: [], audio: cfg.audio !== 'off', style: cfg.style };
  const out = view.captureStream(30);
  try { const a = await micTrack(); if (a) out.addTrack(a); } catch (e) { recInfo.audio = false; toast('Micro refusé : vidéo sans son.'); }
  const type = pickType();
  rec = new MediaRecorder(out, type ? { mimeType: type, videoBitsPerSecond: 5e6 } : {});
  recInfo.mime = (rec.mimeType || type || 'video/mp4').split(';')[0];
  const thumb = await thumbOf(view);
  await db.put('clips', { id: recInfo.id, type: 'video', mime: recInfo.mime, created: recInfo.start, dur: 0, thumb, partial: true, audio: recInfo.audio, style: recInfo.style });
  rec.ondataavailable = e => {
    if (!e.data.size) return;
    const i = recInfo.i++, id = recInfo.id;
    recInfo.saving = recInfo.saving.then(() => db.put('chunks', { k: id + ':' + String(i).padStart(6, '0'), clip: id, blob: e.data }));
  };
  rec.start(1000); recInfo.t0 = now();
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
function stopRec(silent) {
  return new Promise(res => {
    if (!rec) return res();
    const r = rec, info = recInfo;
    r.onstop = async () => {
      await info.saving;
      const c = await db.get('clips', info.id);
      if (c) { c.dur = (Date.now() - info.start) / 1000; c.partial = false; c.log = info.log; await db.put('clips', c); }
      if (audioStream) { audioStream.getTracks().forEach(t => t.stop()); audioStream = null; }
      refreshGalThumb(); res(c);
      if (!silent && cfg.autoCheck && c) {
        closeCamera();
        await checkClip(c, true);
        if (!camOn && $('cam').classList.contains('on')) openCamera();
      }
    };
    rec = null;
    $('rec').classList.remove('on'); $('recT').style.visibility = 'hidden';
    try { r.stop(); } catch (e) { res(); }
    if (silent || !cfg.autoCheck) toast('Vidéo masquée enregistrée dans l\'appli.');
  });
}
$('snap').onclick = async () => {
  if (!camOn || !ready('fast')) return;
  view.style.opacity = 0.3; setTimeout(() => view.style.opacity = 1, 120);
  // copie de l'image affichée (déjà masquée), puis analyse complète : tout visage encore visible est caché
  const c = document.createElement('canvas'); c.width = view.width; c.height = view.height;
  const x = c.getContext('2d'); x.drawImage(view, 0, 0);
  const lane = ready('deep') && !E.deep.busy ? E.deep : E.fast;
  try {
    const m = await lane.run(await createImageBitmap(c), 0, fullOpts(false));
    const extra = m.boxes.filter(b => b.s >= 0.42).map(b => toMask(b, 'f'));
    if (extra.length) paintMasks(x, null, extra, 1, 0, 0);
  } catch (e) {}
  const b = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.92));
  await saveMedia(b, 'photo', 'image/jpeg', await thumbOf(c));
};
$('setBtn').onclick = () => { $('sheet').style.display = 'block'; perfLoop(); };
$('setClose').onclick = () => { $('sheet').style.display = 'none'; };
function perfLoop() {
  if ($('sheet').style.display !== 'block') return;
  const f = x => x && x.ready ? Math.round(x.ms) + ' ms' : '…';
  $('perf').textContent = `Rapide ${f(E.fast)} (${liveOpts().fastLong} px) · Profond ${f(E.deep)} · Silhouettes ${cfg.pers ? f(E.persons) : 'off'} · Décalage d'affichage ${Math.round(stats.lat)} ms · ${tracks.length} zone(s) · ${stats.rejected + stats.gone} carré(s) inutile(s) retiré(s) · ${self.crossOriginIsolated ? 'multi-cœurs ✓' : 'un seul cœur (rouvre l\'appli)'}`;
  setTimeout(perfLoop, 500);
}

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
    chunks: async (clip) => { const d = await open(); return new Promise(res => { const r = d.transaction('chunks').objectStore('chunks').index('clip').getAll(clip); r.onsuccess = () => res(r.result.sort((a, b) => a.k < b.k ? -1 : 1)); }); },
    delChunks: async (clip) => { const d = await open(); return new Promise(res => { const t = d.transaction(['chunks'], 'readwrite'); t.objectStore('chunks').index('clip').openKeyCursor(IDBKeyRange.only(clip)).onsuccess = e => { const c = e.target.result; if (c) { t.objectStore('chunks').delete(c.primaryKey); c.continue(); } }; t.oncomplete = res; }); },
    delClip: async (clip) => { await db.delChunks(clip); await tx('clips', 'readwrite', s => s.delete(clip)); },
    clear: async () => { await tx('clips', 'readwrite', s => s.clear()); await tx('chunks', 'readwrite', s => s.clear()); }
  };
})();
async function thumbOf(src) {
  const c = document.createElement('canvas'); const s = 200 / Math.max(src.width, src.height);
  c.width = Math.max(1, src.width * s); c.height = Math.max(1, src.height * s);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return new Promise(r => c.toBlob(r, 'image/jpeg', 0.7));
}
async function saveMedia(blob, type, mime, thumb, dur = 0, extra = {}) {
  const id = 'c' + Date.now() + Math.random().toString(36).slice(2, 5);
  await db.put('chunks', { k: id + ':000000', clip: id, blob });
  await db.put('clips', { id, type, mime, created: Date.now(), dur, thumb, partial: false, ...extra });
  refreshGalThumb();
  return id;
}
async function clipBlob(c) { const ch = await db.chunks(c.id); return new Blob(ch.map(x => x.blob), { type: c.mime }); }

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
    const dur = c.dur ? `${Math.floor(c.dur / 60)}:${String(Math.round(c.dur % 60)).padStart(2, '0')}` : '';
    s.textContent = c.type === 'photo' ? '' : (c.checked ? '✓ ' : '! ') + (dur || '▶');
    if (c.type === 'video' && !c.checked) s.title = 'Pas encore vérifiée';
    d.append(s); d.onclick = () => openViewer(c); g.append(d);
  }
}
let vClip = null, vUrl = null;
const fmtT = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
async function openViewer(c) {
  vClip = c; const blob = await clipBlob(c);
  if (vUrl) URL.revokeObjectURL(vUrl);
  vUrl = URL.createObjectURL(blob);
  const m = $('vMedia'); m.innerHTML = '';
  const el = document.createElement(c.type === 'photo' ? 'img' : 'video');
  el.src = vUrl; if (c.type !== 'photo') { el.controls = true; el.playsInline = true; }
  m.append(el);
  let info = new Date(c.created).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
  if (c.partial) info += ' · interrompue';
  if (c.type === 'video') info += c.checked ? (c.fixes && c.fixes.length ? ` · vérifiée, ${c.fixes.length} correction(s)` : ' · vérifiée ✓') : ' · pas encore vérifiée';
  $('vInfo').textContent = info;
  $('vChk').style.display = c.type === 'video' ? '' : 'none';
  $('viewer').style.display = 'flex';
}
function closeViewer() { $('viewer').style.display = 'none'; $('vMedia').innerHTML = ''; if (vUrl) URL.revokeObjectURL(vUrl); vUrl = null; vClip = null; }
$('vBack').onclick = closeViewer;
$('vDel').onclick = async () => {
  if (!vClip) return;
  const b = $('vDel');
  if (!b.dataset.sure) { b.dataset.sure = 1; b.textContent = 'Sûr ?'; setTimeout(() => { delete b.dataset.sure; b.textContent = 'Supprimer'; }, 3000); return; }
  delete b.dataset.sure; b.textContent = 'Supprimer';
  await db.delClip(vClip.id); closeViewer(); openGallery(); refreshGalThumb();
};
$('vChk').onclick = async () => {
  if (!vClip) return;
  const c = await db.get('clips', vClip.id);
  closeViewer();
  const r = await checkClip(c, false);
  await openGallery();
  if (r) openViewer(await db.get('clips', c.id));
};
$('vExp').onclick = async () => {
  if (!vClip) return;
  const blob = await clipBlob(vClip);
  const ext = vClip.mime.includes('webm') ? 'webm' : vClip.mime.includes('jpeg') ? 'jpg' : 'mp4';
  const f = new File([blob], `IMG_${String(Math.floor(Math.random() * 9000) + 1000)}.${ext}`, { type: vClip.mime });
  try { if (navigator.canShare && navigator.canShare({ files: [f] })) { await navigator.share({ files: [f] }); return; } }
  catch (e) { if (e.name === 'AbortError') return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click();
};

/* ================= Analyse image par image (import + vérification) ================= */
let stopJob = false;
$('pStop').onclick = () => { stopJob = true; };
function showProg(txt, stopLabel) { stopJob = false; $('prog').style.display = 'flex'; $('pBar').style.width = '0'; $('pTxt').textContent = txt; $('pStop').textContent = stopLabel || 'Arrêter'; }
function hideProg() { $('prog').style.display = 'none'; }
function prog(f, txt) { $('pBar').style.width = Math.round(f * 100) + '%'; if (txt) $('pTxt').textContent = txt; }
// se place à l'instant t ET attend que l'image correspondante soit vraiment décodée
const seek = (v, t) => new Promise(r => {
  let ok = false;
  const fin = () => { if (!ok) { ok = true; r(); } };
  const done = () => {
    v.removeEventListener('seeked', done);
    if (v.requestVideoFrameCallback) { v.requestVideoFrameCallback(fin); setTimeout(fin, 250); } else fin();
  };
  v.addEventListener('seeked', done); v.currentTime = t;
});
async function waitEngines() { for (let i = 0; i < 200 && !(ready('fast') && ready('deep')); i++) await sleep(100); }

// Analyse une vidéo à `step` secondes d'intervalle avec la détection la plus poussée.
// Renvoie [{t, boxes}] (boxes en pixels de la vidéo d'origine).
async function analyze(v, step, withPersons, label, strict) {
  await waitEngines();
  const W = v.videoWidth, H = v.videoHeight;
  const sc = Math.min(1, 1280 / Math.max(W, H));
  const cap = document.createElement('canvas'); cap.width = Math.round(W * sc); cap.height = Math.round(H * sc);
  const cx = cap.getContext('2d');
  const prev = $('pPrev'); prev.width = cap.width / 4; prev.height = cap.height / 4; const px = prev.getContext('2d');
  const out = [], times = [];
  for (let t = 0; t < v.duration; t += step) times.push(t);
  // toutes les voies disponibles travaillent en parallèle, chacune sur un instant différent
  const lanes = ['fast', 'deep', 'persons'].filter(ready);
  const inflight = [];
  const t0 = now();
  for (let i = 0; i < times.length; i++) {
    if (stopJob) break;
    await seek(v, Math.min(times[i], v.duration - 0.01));
    cx.drawImage(v, 0, 0, cap.width, cap.height);
    px.drawImage(cap, 0, 0, prev.width, prev.height);
    const lane = E[lanes[i % lanes.length]];
    // visages penchés : une analyse sur deux suffit (les visages ne tournent pas si vite)
    const o = { ...fullOpts(i % 2 === 0 && v.duration <= 120, strict), persons: withPersons, pthr: pthrOf() };
    const b1 = await createImageBitmap(cap);
    const ti = times[i];
    const p = lane.run(b1, ti, o).then(r => {
      const boxes = r.boxes.map(b => ({ ...b, x: b.x / sc, y: b.y / sc, w: b.w / sc, h: b.h / sc }));
      out.push({ t: ti, boxes });
      if (window.__an) window.__an.push([+ti.toFixed(2), boxes.length]);
    });
    inflight.push(p);
    if (inflight.length >= lanes.length) await inflight.shift();
    const left = (now() - t0) / (i + 1) * (times.length - i - 1) / 1000;
    prog((i + 1) / times.length, `${label} ${Math.round((i + 1) / times.length * 100)} % · encore ~${Math.ceil(left)} s`);
  }
  await Promise.all(inflight);
  return out.sort((a, b) => a.t - b.t);
}
// Rejoue la vidéo en temps réel en dessinant les masques, avec le son (éventuellement déformé).
async function renderMasked(blob, maskFn, audioMode, label) {
  const url = URL.createObjectURL(blob);
  const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
  await new Promise((r, j) => { v.onloadedmetadata = r; v.onerror = () => j(new Error('vidéo illisible')); });
  const sc = Math.min(1, 1280 / Math.max(v.videoWidth, v.videoHeight));
  const c = document.createElement('canvas'); c.width = Math.round(v.videoWidth * sc / 2) * 2; c.height = Math.round(v.videoHeight * sc / 2) * 2;
  const cx = c.getContext('2d');
  const prev = $('pPrev'); prev.width = c.width / 4; prev.height = c.height / 4; const px = prev.getContext('2d');
  const stream = c.captureStream(30);
  let src = null;
  if (audioMode !== 'off' && blob.size > 300e6) { audioMode = 'off'; toast('Vidéo très lourde : le son est retiré pour ne pas saturer le téléphone.', 4000); }
  if (audioMode !== 'off') {
    try {
      const ac = await audioCtx();
      const ab = await ac.decodeAudioData(await blob.arrayBuffer());
      src = ac.createBufferSource(); src.buffer = ab;
      const dst = ac.createMediaStreamDestination();
      (audioMode === 'voice' ? voiceChain(ac, src) : src).connect(dst);
      stream.addTrack(dst.stream.getAudioTracks()[0]);
    } catch (e) { src = null; }
  }
  const type = pickType();
  const mr = new MediaRecorder(stream, type ? { mimeType: type, videoBitsPerSecond: 6e6 } : {});
  const chunks = []; mr.ondataavailable = e => e.data.size && chunks.push(e.data);
  const done = new Promise(r => mr.onstop = r);
  let thumb = null;
  const draw = () => {
    const t = v.currentTime;
    cx.drawImage(v, 0, 0, c.width, c.height);
    paintMasks(cx, null, maskFn(t), sc, 0, 0);
    px.drawImage(c, 0, 0, prev.width, prev.height);
    prog(t / v.duration, `${label} ${Math.round(t / v.duration * 100)} %`);
  };
  await seek(v, 0); draw();
  mr.start(1000);
  const loop = () => { if (v.ended || stopJob) return; draw(); if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(loop); else requestAnimationFrame(loop); };
  await v.play();
  if (src) src.start(0, v.currentTime);
  loop();
  await new Promise(r => { v.onended = r; const iv = setInterval(() => { if (stopJob) { clearInterval(iv); r(); } }, 200); });
  draw(); thumb = await thumbOf(c);
  try { src && src.stop(); } catch (e) {}
  v.pause(); mr.stop(); await done; URL.revokeObjectURL(url);
  if (stopJob) return null;
  return { blob: new Blob(chunks, { type: (mr.mimeType || type || 'video/mp4').split(';')[0] }), thumb, dur: v.duration };
}
// masques d'après une analyse : les détections sont reliées en trajectoires, et le masque SUIT le visage
// entre deux instants analysés (au lieu d'un gros carré fixe). Chaque trajectoire déborde aussi de `pad` s
// avant et après, pour qu'aucune image ne passe entre deux analyses.
function masksFromSamples(samples, pad) {
  const trs = [];
  for (const s of samples) {
    const used = new Set();
    for (const b of s.boxes) {
      let best = null, bs = 0;
      for (const tr of trs) {
        if (used.has(tr) || tr.k !== b.k) continue;
        const L = tr.pts[tr.pts.length - 1];
        if (s.t - L.t > 0.6) continue;
        const d = Math.hypot((L.x + L.w / 2) - (b.x + b.w / 2), (L.y + L.h / 2) - (b.y + b.h / 2)) / Math.max(L.w, b.w);
        const sc = iou(L, b) + (d < 1 ? (1 - d) * 0.3 : 0);
        if (sc > 0.15 && sc > bs && b.w / L.w < 2 && L.w / b.w < 2) { best = tr; bs = sc; }
      }
      const p = { t: s.t, x: b.x, y: b.y, w: b.w, h: b.h };
      if (best) { best.pts.push(p); used.add(best); } else { const tr = { k: b.k, pts: [p] }; trs.push(tr); used.add(tr); }
    }
  }
  return t => {
    const r = [];
    for (const tr of trs) {
      const P = tr.pts, a = P[0], z = P[P.length - 1];
      if (t < a.t - pad || t > z.t + pad) continue;
      let b, mv = 0;
      if (t <= a.t) b = a; else if (t >= z.t) b = z;
      else {
        let i = 1; while (P[i].t < t) i++;
        const p = P[i - 1], q = P[i], f = (t - p.t) / Math.max(1e-3, q.t - p.t);
        if (q.t - p.t > 0.6) { b = f < 0.5 ? p : q; }   // trou trop long : on garde la position connue
        else b = { x: p.x + (q.x - p.x) * f, y: p.y + (q.y - p.y) * f, w: p.w + (q.w - p.w) * f, h: p.h + (q.h - p.h) * f };
        mv = Math.hypot(q.x - p.x, q.y - p.y) * 0.25;
      }
      // en dehors de la trajectoire (avant/après) : marge selon la vitesse connue
      if (t < a.t || t > z.t) { const n = P.length > 1 ? (t < a.t ? P[1] : P[P.length - 2]) : null; if (n) mv = Math.hypot(n.x - b.x, n.y - b.y); }
      const m = toMask(b, tr.k);
      r.push({ x: m.x - mv / 2, y: m.y - mv / 2, w: m.w + mv, h: m.h + mv, k: tr.k });
    }
    return r;
  };
}

/* ================= Vérification d'après tournage ================= */
// Ré-analyse toute la vidéo masquée. Tout visage trouvé qui n'était PAS sous un masque au même moment
// = visage révélé (même une demi-seconde). On le cache et on refait la vidéo.
async function checkClip(c, auto) {
  if (!c || c.type !== 'video') return null;
  showProg('Vérification de la vidéo…', auto ? 'Plus tard (refilmer)' : 'Arrêter');
  const blob = await clipBlob(c);
  const url = URL.createObjectURL(blob);
  const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
  try { await new Promise((r, j) => { v.onloadedmetadata = r; v.onerror = () => j(new Error('vidéo illisible')); }); }
  catch (e) { hideProg(); toast('Vidéo illisible.'); return null; }
  if (!isFinite(v.duration)) { v.currentTime = 1e9; await new Promise(r => v.ondurationchange = r); }
  const samples = await analyze(v, v.duration > 90 ? 0.1 : 1 / 15, false, 'Analyse des visages', true);
  URL.revokeObjectURL(url);
  if (stopJob) { hideProg(); if (auto) toast('Vérification reportée : tu peux la lancer depuis la galerie.', 3500); return null; }
  const log = c.log || [];
  const covered = (b, t) => {
    const ms = t * 1000;
    for (const [lt, rects] of log) {
      if (!isFinite(lt) || Math.abs(lt - ms) > 250) continue;
      for (const [x, y, w, h] of rects) {
        const ix = Math.max(0, Math.min(b.x + b.w, x + w) - Math.max(b.x, x)), iy = Math.max(0, Math.min(b.y + b.h, y + h) - Math.max(b.y, y));
        const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
        const cin = cx > x - w * 0.1 && cx < x + w * 1.1 && cy > y - h * 0.1 && cy < y + h * 1.1;
        if (ix * iy > b.w * b.h * 0.5 || cin) { if (window.__covDbg && window.__covDbg.length < 5) window.__covDbg.push({ b: [b.x, b.y, b.w, b.h, b.s].map(Math.round), t: ms, lt, r: [x, y, w, h] }); return true; }
      }
    }
    return false;
  };
  // visage non couvert : retenu s'il est net (score ≥ 0,55), ou s'il est plus faible mais revu à l'analyse voisine
  const cand = samples.map(s => ({ t: s.t, boxes: s.boxes.filter(b => b.s >= 0.42 && !covered(b, s.t)) }));
  const near = (b, list) => list && list.boxes.some(o => iou(o, b) > 0.3);
  const leaks = [];
  cand.forEach((s, i) => {
    const bad = s.boxes.filter(b => b.s >= 0.55 || near(b, cand[i - 1]) || near(b, cand[i + 1]));
    if (bad.length) leaks.push({ t: s.t, boxes: bad });
  });
  window.__leaks = leaks.map(l => [+l.t.toFixed(2), l.boxes.map(b => [b.x, b.y, b.w, b.h, b.s].map(v => Math.round(v * 100) / 100))]);
  window.__lastCheck = { n: samples.length, boxes: samples.reduce((a, s) => a + s.boxes.length, 0), leaks: leaks.length, logN: log.length, maxS: Math.max(0, ...samples.flatMap(s => s.boxes.map(b => b.s))) };
  if (!leaks.length) {
    c.checked = true; c.fixes = []; await db.put('clips', c);
    hideProg(); toast('Vérifiée : aucun visage révélé ✓', 3000); return c;
  }
  // regroupe les instants pour l'affichage (ex. 0:04, 0:31)
  const moments = [];
  for (const l of leaks) if (!moments.length || l.t - moments[moments.length - 1] > 1) moments.push(l.t);
  const res = await renderMasked(blob, masksFromSamples(leaks, 0.25), c.audio ? 'on' : 'off', `${leaks.length > 1 ? 'Correction' : 'Correction'} (${moments.map(fmtT).join(', ')})`);
  hideProg();
  if (!res) { toast('Correction annulée.'); return null; }
  await db.delChunks(c.id);
  await db.put('chunks', { k: c.id + ':000000', clip: c.id, blob: res.blob });
  Object.assign(c, { mime: res.blob.type, thumb: res.thumb, checked: true, fixes: moments, log: null, partial: false });
  await db.put('clips', c);
  refreshGalThumb();
  toast(`${moments.length} passage(s) avec visage révélé corrigé(s) : ${moments.map(fmtT).join(', ')}`, 5000);
  return c;
}

/* ================= Import : masquer une vidéo / photo existante ================= */
$('gImport').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  showProg('Préparation…');
  try {
    if (f.type.startsWith('image/')) await importImage(f);
    else await importVideo(f);
  } catch (err) { toast('Erreur : ' + err.message, 5000); }
  hideProg();
  openGallery();
};
async function importImage(f) {
  await waitEngines();
  $('pTxt').textContent = 'Analyse de la photo…';
  const img = await createImageBitmap(f);
  const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
  const x = c.getContext('2d'); x.drawImage(img, 0, 0);
  const sc = Math.min(1, 1600 / Math.max(c.width, c.height));
  const small = document.createElement('canvas'); small.width = c.width * sc; small.height = c.height * sc;
  small.getContext('2d').drawImage(img, 0, 0, small.width, small.height);
  const jobs = [E.fast.run(await createImageBitmap(small), 0, fullOpts(true))];
  if (cfg.pers && ready('persons')) jobs.push(E.persons.run(await createImageBitmap(small), 0, { pthr: pthrOf() }));
  const boxes = (await Promise.all(jobs)).flatMap(r => r.boxes);
  const ms = boxes.map(b => toMask(b, b.k));
  paintMasks(x, null, ms, 1 / sc, 0, 0);
  const b = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.92));
  await saveMedia(b, 'photo', 'image/jpeg', await thumbOf(c));
  toast(`${ms.length} zone(s) masquée(s).`);
}
async function importVideo(f) {
  const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.preload = 'auto';
  v.src = URL.createObjectURL(f);
  await new Promise((r, j) => { v.onloadedmetadata = r; v.onerror = () => j(new Error('vidéo illisible')); });
  // 1) analyse fine (toutes les 1/15 s), 2) rendu avec masques étendus dans le temps, son conservé selon réglage
  const samples = await analyze(v, 1 / 15, cfg.pers, 'Analyse', true);
  URL.revokeObjectURL(v.src);
  if (stopJob) { toast('Annulé.'); return; }
  const res = await renderMasked(f, masksFromSamples(samples, 0.2), cfg.audio, 'Création de la vidéo masquée');
  if (!res) { toast('Annulé.'); return; }
  await saveMedia(res.blob, 'video', res.blob.type, res.thumb, res.dur, { checked: true, fixes: [], audio: cfg.audio !== 'off' });
  toast('Vidéo masquée.' + (cfg.audio === 'off' ? ' Le son a été retiré (réglable).' : ''));
}

/* ================= Panneau de réglages ================= */
function seg(id, key) {
  const el = $(id);
  const paint = () => el.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === cfg[key]));
  el.querySelectorAll('button').forEach(b => b.onclick = () => { cfg[key] = b.dataset.v; save(); paint(); });
  paint();
}
seg('sPower', 'power'); seg('sAudio', 'audio'); seg('sStyle', 'style');
const bindR = (id, key) => { $(id).value = cfg[key]; $(id).oninput = () => { cfg[key] = +$(id).value; save(); }; };
bindR('sSens', 'sens'); bindR('sSize', 'size');
const bindC = (id, key) => { $(id).checked = cfg[key]; $(id).onchange = () => { cfg[key] = $(id).checked; save(); }; };
bindC('sPers', 'pers'); bindC('sDecoy', 'decoy'); bindC('sAutoBlack', 'autoBlack'); bindC('sAutoCheck', 'autoCheck');
$('wipe').onclick = async () => {
  const b = $('wipe');
  if (b.dataset.sure) { await db.clear(); refreshGalThumb(); b.textContent = 'Effacé'; delete b.dataset.sure; setTimeout(() => b.textContent = 'Effacer', 1500); }
  else { b.dataset.sure = 1; b.textContent = 'Sûr ?'; setTimeout(() => { delete b.dataset.sure; b.textContent = 'Effacer'; }, 3000); }
};

/* ================= Démarrage ================= */
if (typeof OffscreenCanvas === 'undefined' || !window.createImageBitmap) {
  setTimeout(() => { $('state').textContent = 'Ton iPhone n\'est pas à jour : il faut iOS 17 minimum.'; }, 0);
}
if (cfg.decoy) {
  show('decoy');
  if (!cfg.hintSeen) $('hint').style.display = 'block';
} else openCamera();
}
