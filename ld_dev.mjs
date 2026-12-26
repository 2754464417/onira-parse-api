// 微博 logo 模板匹配（dev）：给一张图，返回水印 logo 的位置/尺寸/置信度
import sharp from 'sharp';
import fs from 'fs';

const TPL_W = 30, TPL_H = 24;
const TPL_ROWS = [
  '..............####...........',
  '..............#####..........',
  '..................####.......',
  '....................###......',
  '.......##.........##..##.....',
  '.....#####.......###..##.....',
  '....#######.#####....###.....',
  '...##############...####.....',
  '..###############....###.....',
  '.#######..#######.....##.....',
  '.####........######..........',
  '###....###.....#####.........',
  '##...#######...#####.........',
  '##...#######....####.........',
  '##..##..####...#####.........',
  '##...#..####...####..........',
  '.##..######...####...........',
  '..##.........####...........',
  '...#####.######.............',
  '.....#######................'
];
// 用位图重建更接近真实比例的 30x24 模板（上面 20 行仅作校验，下面按几何生成）
function buildTemplate() {
  // 微博眼睛：外形为水滴圆 + 右上两条弧
  const w = TPL_W, h = TPL_H;
  const t = new Uint8Array(w * h);
  const cx = 9.2, cy = 13.2, rx = 8.2, ry = 7.6;   // 眼球外轮廓
  const irx = 5.0, iry = 4.6;                       // 眼白环内缘
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = (x - cx) / rx, dy = (y - cy) / ry;
      const d = dx * dx + dy * dy;
      let ink = 0;
      if (d <= 1) ink = 1;
      // 左上水滴尖
      if (x >= 2 && x <= 9 && y >= 1 && y <= 7) {
        const px = (x - 6.2) / 4.6, py = (y - 4.2) / 4.0;
        if (px * px + py * py <= 1) ink = 1;
      }
      // 外环内缘挖空（眼睛外圈是实心白环，中间是瞳孔）
      const ex = (x - cx) / irx, ey = (y - cy) / iry;
      if (ex * ex + ey * ey <= 1 && d <= 1) ink = 0;
      // 瞳孔实心
      const px2 = (x - cx + 0.6) / 2.6, py2 = (y - cy - 0.4) / 2.5;
      if (px2 * px2 + py2 * py2 <= 1) ink = 1;
      // 右上两条弧
      for (const [r0, th] of [[7.6, 1.5], [10.6, 1.5]]) {
        const ax = x - 15.0, ay = y - 5.0;
        const rr = Math.sqrt(ax * ax + ay * ay);
        const ang = Math.atan2(ay, ax);
        if (Math.abs(rr - r0) <= th && ang > -1.45 && ang < -0.15) ink = 1;
      }
      t[y * w + x] = ink;
    }
  }
  return t;
}
const T = buildTemplate();
const INK = [];
for (let i = 0; i < T.length; i++) if (T[i]) INK.push(i);
const RING = [];
// 外接框边缘一圈当背景参考
for (let y = 0; y < TPL_H; y++) for (let x = 0; x < TPL_W; x++) {
  if (x === 0 || y === 0 || x === TPL_W - 1 || y === TPL_H - 1) RING.push(y * TPL_W + x);
}
const INK_N = INK.length, RING_N = RING.length;

function boxBlur(L, w, h, r) {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let sum = 0;
    for (let x = -r; x <= r; x++) sum += L[y * w + Math.min(w - 1, Math.max(0, x))];
    for (let x = 0; x < w; x++) {
      tmp[y * w + x] = sum / (2 * r + 1);
      const xa = Math.min(w - 1, Math.max(0, x - r)), xb = Math.min(w - 1, Math.max(0, x + r + 1));
      sum += L[y * w + xb] - L[y * w + xa];
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = -r; y <= r; y++) sum += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = sum / (2 * r + 1);
      const ya = Math.min(h - 1, Math.max(0, y - r)), yb = Math.min(h - 1, Math.max(0, y + r + 1));
      sum += tmp[yb * w + x] - tmp[ya * w + x];
    }
  }
  return out;
}

function down(D, w, h, s) {
  const w2 = Math.max(8, Math.round(w * s)), h2 = Math.max(8, Math.round(h * s));
  const o = new Float32Array(w2 * h2);
  for (let y = 0; y < h2; y++) {
    const ya = Math.floor(y / s), yb = Math.min(h, Math.floor((y + 1) / s)) || ya + 1;
    for (let x = 0; x < w2; x++) {
      const xa = Math.floor(x / s), xb = Math.min(w, Math.floor((x + 1) / s)) || xa + 1;
      let sum = 0, n = 0;
      for (let yy = ya; yy < yb; yy++) for (let xx = xa; xx < xb; xx++) { sum += D[yy * w + xx]; n++; }
      o[y * w2 + x] = n ? sum / n : 0;
    }
  }
  return { d: o, w: w2, h: h2 };
}

export function findLogo(L, W, H) {
  let best = { score: -99 };
  const top = Math.floor(H * 0.78);
  const hh = H - top;
  const sub = L.subarray(top * W, H * W);
  const bg = boxBlur(sub, W, hh, 9);
  const D = new Float32Array(W * hh);
  for (let i = 0; i < D.length; i++) D[i] = sub[i] - bg[i];
  for (const hs of [0.0235, 0.0275, 0.0315]) {
    const hpx = hs * W;
    const s = TPL_H / hpx;
    if (!(s > 0.05 && s < 1.4)) continue;
    const ds = down(D, W, hh, s);
    const { d: Dw, w: Ww, h: Hw } = ds;
    if (Ww < TPL_W + 4 || Hw < TPL_H + 4) continue;
    const ink = INK.slice(), ring = RING.slice();
    // 若缩放后模板超出，跳过
    if (INK_N === 0) continue;
    for (let ys = 0; ys + TPL_H <= Hw; ys += 1) {
      for (let xs = 0; xs + TPL_W <= Ww; xs += 1) {
        const o = ys * Ww + xs;
        let si = 0;
        for (let k = 0; k < INK_N; k++) si += Dw[o + ink[k]];
        si /= INK_N;
        if (si < 8) continue;             // 笔画不够亮，直接跳过
        let sr = 0;
        for (let k = 0; k < RING_N; k++) sr += Dw[o + ring[k]];
        sr /= RING_N;
        const sc = si - sr;
        if (sc > best.score) best = { score: sc, x: xs / s, y: top + ys / s, hs, s };
      }
    }
  }
  return best;
}

if (process.argv[2] && process.argv[1] && process.argv[1].endsWith('ld_dev.mjs') && process.argv[1] === new URL(import.meta.url).pathname) {
  for (const p of process.argv.slice(2)) {
    const { data, info } = await sharp(fs.readFileSync(p)).greyscale().raw().toBuffer({ resolveWithObject: true });
    const L = new Float32Array(data.length);
    for (let i = 0; i < data.length; i++) L[i] = data[i];
    const t0 = Date.now();
    const r = findLogo(L, info.width, info.height);
    console.log(p.split('/').pop(), info.width + 'x' + info.height, 'score', r.score && r.score.toFixed(1), 'at', Math.round(r.x) + ',' + Math.round(r.y), 'hs', r.hs, (Date.now() - t0) + 'ms');
  }
}
