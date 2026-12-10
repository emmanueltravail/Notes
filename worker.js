// Moteur de détection : YuNet (visages) + NanoDet (personnes -> têtes de dos)
// Tourne dans un Worker pour que l'image reste fluide.
importScripts('ort/ort.wasm.min.js');

const base = self.location.href.replace(/[^/]*$/, '');
ort.env.wasm.wasmPaths = base + 'ort/';
const HC = self.navigator.hardwareConcurrency || 4;
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(3, Math.floor((HC - 1) / 2))) : 1;
ort.env.logLevel = 'error';

let yunet = null, nanoP = null, nanoL = null;
let cv = null, cx = null;           // OffscreenCanvas de travail
let tile = 0;

const MEAN = [103.53, 116.28, 123.675], STD = [57.375, 57.12, 58.395];

let role = 'faces';
async function init() {
  const so = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  cv = new OffscreenCanvas(64, 64);
  cx = cv.getContext('2d', { willReadFrequently: true });
  if (role === 'faces') {
    yunet = await ort.InferenceSession.create(base + 'models/yunet.onnx', so);
    await runYunet(new OffscreenCanvas(64, 64), 0, 0, 64, 64, 320, 0.9); // préchauffage
  } else {
    nanoP = await ort.InferenceSession.create(base + 'models/nanodet_p.onnx', so);
    nanoL = await ort.InferenceSession.create(base + 'models/nanodet_l.onnx', so);
    await runNano(new OffscreenCanvas(96, 160), 96, 160, 0.99);
  }
  postMessage({ type: 'ready', role, threads: ort.env.wasm.numThreads });
}

// dessine la zone (sx,sy,sw,sh) de src dans un canvas de iw x ih, renvoie les pixels
function grab(src, sx, sy, sw, sh, iw, ih, dw, dh) {
  if (cv.width !== iw || cv.height !== ih) { cv.width = iw; cv.height = ih; }
  cx.fillStyle = '#000'; cx.fillRect(0, 0, iw, ih);
  cx.drawImage(src, sx, sy, sw, sh, 0, 0, dw, dh);
  return cx.getImageData(0, 0, iw, ih).data;
}

// YuNet sur une région ; long = taille max du côté long ; renvoie des boîtes en coords image
async function runYunet(src, sx, sy, sw, sh, long, thr) {
  const s = long / Math.max(sw, sh);
  const dw = sw * s, dh = sh * s;
  const iw = Math.max(32, Math.ceil(dw / 32) * 32), ih = Math.max(32, Math.ceil(dh / 32) * 32);
  const px = grab(src, sx, sy, sw, sh, iw, ih, dw, dh);
  const n = iw * ih, data = new Float32Array(3 * n);
  for (let i = 0, j = 0; i < n; i++, j += 4) { data[i] = px[j + 2]; data[n + i] = px[j + 1]; data[2 * n + i] = px[j]; }
  const out = await yunet.run({ input: new ort.Tensor('float32', data, [1, 3, ih, iw]) });
  const res = [];
  for (const st of [8, 16, 32]) {
    const cls = out['cls_' + st].data, obj = out['obj_' + st].data, bb = out['bbox_' + st].data;
    const cols = iw / st, m = cls.length;
    for (let i = 0; i < m; i++) {
      const c = Math.min(1, Math.max(0, cls[i])), o = Math.min(1, Math.max(0, obj[i]));
      const sc = Math.sqrt(c * o);
      if (sc < thr) continue;
      const r = (i / cols) | 0, col = i - r * cols;
      const ccx = (col + bb[i * 4]) * st, ccy = (r + bb[i * 4 + 1]) * st;
      const w = Math.exp(bb[i * 4 + 2]) * st, h = Math.exp(bb[i * 4 + 3]) * st;
      res.push({ x: sx + (ccx - w / 2) / s, y: sy + (ccy - h / 2) / s, w: w / s, h: h / s, s: sc, k: 'f' });
    }
  }
  return res;
}

async function runNano(src, W, H, thr) {
  const portrait = H >= W;
  const sess = portrait ? nanoP : nanoL;
  const iw = portrait ? 288 : 512, ih = portrait ? 512 : 288;
  const s = Math.min(iw / W, ih / H);
  const px = grab(src, 0, 0, W, H, iw, ih, W * s, H * s);
  const n = iw * ih, data = new Float32Array(3 * n);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    data[i] = (px[j + 2] - MEAN[0]) / STD[0];
    data[n + i] = (px[j + 1] - MEAN[1]) / STD[1];
    data[2 * n + i] = (px[j] - MEAN[2]) / STD[2];
  }
  const out = await sess.run({ [sess.inputNames[0]]: new ort.Tensor('float32', data, [1, 3, ih, iw]) });
  const names = sess.outputNames; // cls8, cls16, cls32, box8, box16, box32
  const res = [];
  [8, 16, 32].forEach((st, k) => {
    const cls = out[names[k]].data, box = out[names[k + 3]].data;
    const cols = iw / st, m = cls.length / 80;
    for (let i = 0; i < m; i++) {
      const sc = cls[i * 80]; // classe 0 = personne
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

// tête estimée à partir d'une personne (marche aussi de dos)
function headOf(p) {
  const hw = Math.max(p.w * 0.62, 8);
  const hh = Math.min(hw * 1.3, p.h * 0.5);
  return { x: p.x + p.w / 2 - hw / 2, y: p.y - hw * 0.12, w: hw, h: hh, s: p.s, k: 'p' };
}

// tuiles 2x2 qui se chevauchent : pour les visages petits / lointains
function tileRect(i, W, H) {
  const tw = W * 0.6, th = H * 0.6;
  return [i % 2 ? W - tw : 0, i < 2 ? 0 : H - th, tw, th];
}

onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'init') {
    role = m.role || 'faces';
    try { await init(); }
    catch (err) {
      // second essai sans multi-cœurs
      try { ort.env.wasm.numThreads = 1; await init(); }
      catch (err2) { postMessage({ type: 'error', msg: err2.message || String(err2) }); }
    }
    return;
  }
  if (m.type === 'frame') {
    const { bmp, t, o } = m; // o: {thr, long, tiles, pthr}
    const W = bmp.width, H = bmp.height;
    const t0 = performance.now();
    let boxes = [];
    try {
      if (role === 'faces') {
        let faces = await runYunet(bmp, 0, 0, W, H, o.long, o.thr);
        const nt = Math.min(4, o.tiles | 0);
        for (let k = 0; k < nt; k++) {
          const [x, y, w, h] = tileRect(tile, W, H); tile = (tile + 1) % 4;
          faces = faces.concat(await runYunet(bmp, x, y, w, h, o.long, o.thr));
        }
        boxes = nms(faces, 0.3);
      } else {
        boxes = (await runNano(bmp, W, H, o.pthr)).map(headOf);
      }
    } catch (err) { postMessage({ type: 'log', msg: err.message }); }
    bmp.close();
    postMessage({ type: 'dets', id: m.id, t, W, H, boxes, ms: performance.now() - t0 });
  }
};
