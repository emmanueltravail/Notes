// Moteur de détection de Mémo.
// Un même fichier sert pour 3 rôles, chacun dans son propre Worker :
//   fast    : YuNet sur l'image entière en petite résolution, à chaque image (réactivité)
//             + vérification des carrés douteux (recadrage en haute résolution)
//   deep    : YuNet en haute résolution + tuiles (petits visages lointains)
//   persons : NanoDet -> silhouettes -> têtes (dos, profil, loin)
// Les rôles fast/deep savent aussi faire l'analyse complète d'après tournage (o.full).
importScripts('ort/ort.wasm.min.js');

const base = self.location.href.replace(/[^/]*$/, '');
ort.env.wasm.wasmPaths = base + 'ort/';
ort.env.wasm.numThreads = 1;
ort.env.logLevel = 'error';

let role = 'fast';
let yunet = null, nanoP = null, nanoL = null;
let cv = null, cx = null;
let tile = 0;
const MEAN = [103.53, 116.28, 123.675], STD = [57.375, 57.12, 58.395];

async function init(threads) {
  ort.env.wasm.numThreads = threads;
  const so = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  cv = new OffscreenCanvas(64, 64);
  cx = cv.getContext('2d', { willReadFrequently: true });
  if (role === 'persons') {
    nanoP = await ort.InferenceSession.create(base + 'models/nanodet_p.onnx', so);
    nanoL = await ort.InferenceSession.create(base + 'models/nanodet_l.onnx', so);
    await runNano(new OffscreenCanvas(96, 160), 96, 160, 0.99);
    // YuNet aussi (petit) : ce worker peut aider à la vérification d'après tournage
    yunet = await ort.InferenceSession.create(base + 'models/yunet.onnx', so);
  } else {
    yunet = await ort.InferenceSession.create(base + 'models/yunet.onnx', so);
    const z = new OffscreenCanvas(64, 64);
    await runYunet(z, 0, 0, 64, 64, 320, 0.9);
    await runYunet(z, 0, 0, 64, 64, 160, 0.9);
  }
}

function grabTo(iw, ih) {
  if (cv.width !== iw || cv.height !== ih) { cv.width = iw; cv.height = ih; }
  cx.setTransform(1, 0, 0, 1, 0, 0);
  cx.fillStyle = '#000'; cx.fillRect(0, 0, iw, ih);
}
function bgrTensor(iw, ih) {
  const px = cx.getImageData(0, 0, iw, ih).data;
  const n = iw * ih, data = new Float32Array(3 * n);
  for (let i = 0, j = 0; i < n; i++, j += 4) { data[i] = px[j + 2]; data[n + i] = px[j + 1]; data[2 * n + i] = px[j]; }
  return new ort.Tensor('float32', data, [1, 3, ih, iw]);
}
// décode la sortie YuNet ; map(cx,cy,w,h) -> boîte dans l'image d'origine
function decodeYunet(out, iw, thr, map) {
  const res = [];
  for (const st of [8, 16, 32]) {
    const cls = out['cls_' + st].data, obj = out['obj_' + st].data, bb = out['bbox_' + st].data;
    const cols = iw / st, m = cls.length;
    for (let i = 0; i < m; i++) {
      const c = cls[i] < 0 ? 0 : cls[i] > 1 ? 1 : cls[i], o = obj[i] < 0 ? 0 : obj[i] > 1 ? 1 : obj[i];
      const sc = Math.sqrt(c * o);
      if (sc < thr) continue;
      const r = (i / cols) | 0, col = i - r * cols;
      const ccx = (col + bb[i * 4]) * st, ccy = (r + bb[i * 4 + 1]) * st;
      const w = Math.exp(bb[i * 4 + 2]) * st, h = Math.exp(bb[i * 4 + 3]) * st;
      const b = map(ccx, ccy, w, h); b.s = sc; b.k = 'f';
      res.push(b);
    }
  }
  return res;
}
// YuNet sur la région (sx,sy,sw,sh) de src, côté long ramené à `long`
async function runYunet(src, sx, sy, sw, sh, long, thr) {
  const s = long / Math.max(sw, sh);
  const dw = sw * s, dh = sh * s;
  const iw = Math.max(32, Math.ceil(dw / 32) * 32), ih = Math.max(32, Math.ceil(dh / 32) * 32);
  grabTo(iw, ih);
  cx.drawImage(src, sx, sy, sw, sh, 0, 0, dw, dh);
  const out = await yunet.run({ input: bgrTensor(iw, ih) });
  return decodeYunet(out, iw, thr, (ccx, ccy, w, h) => ({ x: sx + (ccx - w / 2) / s, y: sy + (ccy - h / 2) / s, w: w / s, h: h / s }));
}
// YuNet sur l'image tournée de `ang` radians (visages penchés) — analyse d'après tournage
async function runYunetRot(src, W, H, long, thr, ang) {
  const s = long / Math.max(W, H);
  const c = Math.abs(Math.cos(ang)), si = Math.abs(Math.sin(ang));
  const RW = (W * c + H * si) * s, RH = (W * si + H * c) * s;
  const iw = Math.ceil(RW / 32) * 32, ih = Math.ceil(RH / 32) * 32;
  grabTo(iw, ih);
  cx.translate(iw / 2, ih / 2); cx.rotate(ang);
  cx.drawImage(src, -W * s / 2, -H * s / 2, W * s, H * s);
  cx.setTransform(1, 0, 0, 1, 0, 0);
  const out = await yunet.run({ input: bgrTensor(iw, ih) });
  const ca = Math.cos(-ang), sa = Math.sin(-ang);
  return decodeYunet(out, iw, thr, (ccx, ccy, w, h) => {
    const dx = ccx - iw / 2, dy = ccy - ih / 2;
    const ox = (dx * ca - dy * sa) / s + W / 2, oy = (dx * sa + dy * ca) / s + H / 2;
    const ww = w / s * 1.15, hh = h / s * 1.15;
    return { x: ox - ww / 2, y: oy - hh / 2, w: ww, h: hh };
  });
}
// vérifie un carré : recadrage carré 2,2x autour, en 160 px ; renvoie le meilleur score de visage au centre
async function verify(src, W, H, b) {
  const side = Math.max(b.w, b.h) * 2.2;
  const cxm = b.x + b.w / 2, cym = b.y + b.h / 2;
  const x0 = cxm - side / 2, y0 = cym - side / 2;
  grabTo(160, 160);
  const s = 160 / side;
  // partie du recadrage qui est dans l'image
  const sx = Math.max(0, x0), sy = Math.max(0, y0), ex = Math.min(W, x0 + side), ey = Math.min(H, y0 + side);
  if (ex - sx < 4 || ey - sy < 4) return 1; // hors image : on ne juge pas
  cx.drawImage(src, sx, sy, ex - sx, ey - sy, (sx - x0) * s, (sy - y0) * s, (ex - sx) * s, (ey - sy) * s);
  const out = await yunet.run({ input: bgrTensor(160, 160) });
  let best = 0;
  decodeYunet(out, 160, 0.03, (ccx, ccy, w, h) => {
    return { x: ccx, y: ccy, w, h };
  }).forEach(d => {
    // centre proche du centre du recadrage
    if (Math.abs(d.x - 80) < 40 && Math.abs(d.y - 80) < 40 && d.w > 160 / 2.2 * 0.4) best = Math.max(best, d.s);
  });
  return best;
}

async function runNano(src, W, H, thr) {
  const portrait = H >= W;
  const sess = portrait ? nanoP : nanoL;
  const iw = portrait ? 288 : 512, ih = portrait ? 512 : 288;
  const s = Math.min(iw / W, ih / H);
  grabTo(iw, ih);
  cx.drawImage(src, 0, 0, W, H, 0, 0, W * s, H * s);
  const px = cx.getImageData(0, 0, iw, ih).data;
  const n = iw * ih, data = new Float32Array(3 * n);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    data[i] = (px[j + 2] - MEAN[0]) / STD[0];
    data[n + i] = (px[j + 1] - MEAN[1]) / STD[1];
    data[2 * n + i] = (px[j] - MEAN[2]) / STD[2];
  }
  const out = await sess.run({ [sess.inputNames[0]]: new ort.Tensor('float32', data, [1, 3, ih, iw]) });
  const names = sess.outputNames;
  const res = [];
  [8, 16, 32].forEach((st, k) => {
    const cls = out[names[k]].data, box = out[names[k + 3]].data;
    const cols = iw / st, m = cls.length / 80;
    for (let i = 0; i < m; i++) {
      const sc = cls[i * 80];
      if (sc < thr) continue;
      const r = (i / cols) | 0, col = i - r * cols;
      const ax = col * st + 0.5 * (st - 1), ay = r * st + 0.5 * (st - 1);
      const d = [0, 0, 0, 0];
      for (let q = 0; q < 4; q++) {
        let mx = -1e9; const o = i * 32 + q * 8;
        for (let b = 0; b < 8; b++) mx = Math.max(mx, box[o + b]);
        let sum = 0, acc = 0;
        for (let b = 0; b < 8; b++) { const e = Math.exp(box[o + b] - mx); sum += e; acc += e * b; }
        d[q] = acc / sum * st;
      }
      res.push({ x: (ax - d[0]) / s, y: (ay - d[1]) / s, w: (d[0] + d[2]) / s, h: (d[1] + d[3]) / s, s: sc, k: 'p' });
    }
  });
  return nms(res, 0.5);
}

function iou(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  const i = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return i / (a.w * a.h + b.w * b.h - i || 1);
}
function nms(list, th) {
  list.sort((a, b) => b.s - a.s);
  const keep = [];
  for (const b of list) { if (keep.length > 600) break; if (!keep.some(k => iou(k, b) > th)) keep.push(b); }
  return keep;
}
// tête estimée depuis une silhouette (marche de dos)
let FS = 720;
function headOf(p) {
  const hw = Math.max(6, Math.min(p.w * 0.6, p.h * 0.42, FS * 0.28));
  const hh = Math.min(hw * 1.25, p.h * 0.5);
  return { x: p.x + p.w / 2 - hw / 2, y: p.y - hw * 0.05, w: hw, h: hh, s: p.s, k: 'p', P: [p.x, p.y, p.w, p.h] };
}
// 9 tuiles (3x3) qui se chevauchent, analysées à pleine résolution : visages minuscules / lointains
function tileRect(i, W, H) {
  const tw = W * 0.4, th = H * 0.4, c = i % 3, r = (i / 3) | 0;
  return [c * (W - tw) / 2, r * (H - th) / 2, tw, th];
}
const TILE_LONG = 512;

onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'init') {
    role = m.role || 'fast';
    try { await init(m.threads || 1); }
    catch (err) {
      try { await init(1); } catch (err2) { postMessage({ type: 'error', msg: err2.message || String(err2) }); return; }
    }
    postMessage({ type: 'ready', role });
    return;
  }
  if (m.type !== 'frame') return;
  const { bmp, t, o } = m;
  const W = bmp.width, H = bmp.height;
  const t0 = performance.now();
  let boxes = [], ver = [];
  try {
    if (role === 'persons' && !o.full) {
      FS = Math.min(W, H);
      boxes = (await runNano(bmp, W, H, o.pthr)).map(headOf);
    } else if (o.full) {
      // analyse complète (photo importée, vidéo importée, vérification d'après tournage)
      if (o.persons && nanoP) { FS = Math.min(W, H); boxes = (await runNano(bmp, W, H, o.pthr)).map(headOf); }
      let f = await runYunet(bmp, 0, 0, W, H, 640, o.thr);
      const tl = o.tileLong || TILE_LONG;   // tuiles agrandies (vidéos courtes) : visages encore plus petits
      for (let k = 0; k < 9; k++) { const [x, y, w, h] = tileRect(k, W, H); f = f.concat(await runYunet(bmp, x, y, w, h, Math.min(tl, Math.max(w, h) * 1.25), o.thr)); }
      if (o.rot) for (const a of [-0.45, 0.45]) f = f.concat(await runYunetRot(bmp, W, H, 640, o.thr + 0.05, a));
      boxes = boxes.concat(nms(f, 0.3));
    } else if (role === 'fast') {
      boxes = nms(await runYunet(bmp, 0, 0, W, H, o.fastLong, o.thr), 0.3);
      for (const v of (m.verify || [])) ver.push({ id: v.id, s: await verify(bmp, W, H, v) });
    } else {
      let f = await runYunet(bmp, 0, 0, W, H, 640, o.thr);
      for (let k = 0; k < o.tiles; k++) {
        const [x, y, w, h] = tileRect(tile, W, H); tile = (tile + 1) % 9;
        f = f.concat(await runYunet(bmp, x, y, w, h, Math.min(TILE_LONG, Math.max(w, h) * 1.25), o.thr));
      }
      boxes = nms(f, 0.3);
    }
  } catch (err) { postMessage({ type: 'log', msg: String(err && err.message || err) }); }
  bmp.close();
  postMessage({ type: 'dets', id: m.id, t, W, H, boxes, ver, ms: performance.now() - t0 });
};
