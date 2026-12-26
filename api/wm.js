/* 微博图片去水印 v6 —— 原始分辨率扫描 + 精确修补（支持直接上传图片）
 *
 * 用法：
 *   GET  /api/wm?url=<图片地址>[&w=宽][&strict=1][&box=x0,y0,x1,y1]
 *   POST /api/wm   body 为 JPEG/PNG/WebP 二进制（header X-WM-W 可选，用于同时缩放）
 *   返回处理后的 JPEG；X-WM 头说明动作：repaired / clean / passthrough。
 *
 * 事实：微博把「微博眼睛 logo + @昵称」直接烙进图片文件，large/original/orj1080 各档都带，
 * 换域名换参数拿不到干净图，只能修补水印笔画所在像素。尺寸、构图、水印区外像素一律不动。
 *
 * 算法（与本地原型一致；9 张真实微博图 + 海报/视频帧负样本验证）：
 *   1. 扫描：底部 16% 带（+ 顶部 16% 作为次要）按原始分辨率取亮度/彩度
 *      → 16 倍块平均后双线性放大作背景 → 「比局部背景亮 + 低彩度」的细白笔画
 *      → 连通域 → 行聚类 → 按宽度/组件数/居中度/贴底程度打分，取最优，向左并框微博 logo；
 *   2. 兜底：主扫描没命中时，在底部居中带（x 28%-72%，y 92.5%-100%）按列基线找白色笔画；
 *   3. 修补：以水印带上下各 3%H 的每列中值作背景基线，偏离 >5 的像素（白字+抗锯齿+阴影）全进掩码，
 *      再用上/下/左/右四方向最近已知像素按 1/d² 加权插值填平，最后只对掩码内做一次轻平滑。
 *   4. 没有水印时直接回原图字节（0 重编码，最快）。
 */
import jpeg from 'jpeg-js';
import sharp from 'sharp';

export const BUILD = 'wm-20261226-52';

export const config = { api: { bodyParser: false } };

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const REFERER = [
  [/sinaimg\.cn|sina\.com\.cn|weibo\.(?:com|cn|img)/i, 'https://weibo.com/'],
  [/douyinpic\.com|douyin\.com|iesdouyin|amemv/i, 'https://www.douyin.com/'],
  [/hdslb\.com|bilibili\.com|bilivideo\.com/i, 'https://www.bilibili.com/'],
  [/kwimgs\.com|kuaishou\.com|yximgs\.com|chenzhongtech/i, 'https://www.kuaishou.com/'],
  [/xhscdn\.com|sns-img\.com|xiaohongshu\.com/i, 'https://www.xiaohongshu.com/'],
];

function refererFor(host) {
  for (const [re, ref] of REFERER) if (re.test(host)) return ref;
  return '';
}

function privateHost(h) {
  return /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[?::1\]?)$/i.test(h);
}

function medianArr(arr) {
  const a = Array.prototype.slice.call(arr).sort((p, q) => p - q);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/* 4 邻接连通域（在给定 mask 上，坐标原点为区域左上角） */
function components(mask, w, h) {
  const seen = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  const out = [];
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || seen[i]) continue;
    let sp = 0;
    stack[sp++] = i;
    seen[i] = 1;
    let x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1, n = 0;
    while (sp > 0) {
      const p = stack[--sp];
      const x = p % w, y = (p - x) / w;
      n++;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && mask[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack[sp++] = p - 1; }
      if (x < w - 1 && mask[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack[sp++] = p + 1; }
      if (y > 0 && mask[p - w] && !seen[p - w]) { seen[p - w] = 1; stack[sp++] = p - w; }
      if (y < h - 1 && mask[p + w] && !seen[p + w]) { seen[p + w] = 1; stack[sp++] = p + w; }
    }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    out.push({ x0, x1: x1 + 1, y0, y1: y1 + 1, w: bw, h: bh, area: n, fill: n / (bw * bh) });
  }
  return out;
}

/* 在一个横向带里找「白色细笔画行」 */
function scanBand(px, W, H, yTop, yBot, weight, dbg) {
  const bh = yBot - yTop;
  if (bh < 24) return null;
  const bw = W;
  /* 像素太多时按 ds 步长降采样检测，坐标最后乘回 */
  const ds = Math.max(1, Math.ceil(Math.sqrt((bw * bh) / 6.0e6)));
  const w2 = Math.floor(bw / ds), h2 = Math.floor(bh / ds);

  const L = new Float32Array(w2 * h2);
  const C = new Float32Array(w2 * h2);
  for (let y = 0; y < h2; y++) {
    const sy = yTop + y * ds;
    for (let x = 0; x < w2; x++) {
      const i = (sy * W + x * ds) * 4;
      const r = px[i], g = px[i + 1], b = px[i + 2];
      const o = y * w2 + x;
      L[o] = 0.299 * r + 0.587 * g + 0.114 * b;
      C[o] = Math.max(r, g, b) - Math.min(r, g, b);
    }
  }

  /* 背景：16 倍块平均 + 双线性放大 */
  const gs = 16;
  const gw = Math.max(2, Math.floor(w2 / gs)), gh = Math.max(2, Math.floor(h2 / gs));
  const sum = new Float32Array(gw * gh), cnt = new Int32Array(gw * gh);
  for (let y = 0; y < h2; y++) {
    const gy = Math.min(gh - 1, (y / gs) | 0);
    for (let x = 0; x < w2; x++) {
      const gx = Math.min(gw - 1, (x / gs) | 0);
      sum[gy * gw + gx] += L[y * w2 + x];
      cnt[gy * gw + gx]++;
    }
  }
  for (let i = 0; i < gw * gh; i++) if (cnt[i]) sum[i] /= cnt[i];

  const mask = new Uint8Array(w2 * h2);
  for (let y = 0; y < h2; y++) {
    const fy = Math.min(gh - 1.001, Math.max(0, (y / gs) - 0.5));
    const y0 = fy | 0, y1 = Math.min(gh - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < w2; x++) {
      const o = y * w2 + x;
      if (L[o] < 95 || C[o] >= 64) continue;
      const fx = Math.min(gw - 1.001, Math.max(0, (x / gs) - 0.5));
      const x0 = fx | 0, x1 = Math.min(gw - 1, x0 + 1), tx = fx - x0;
      const b00 = sum[y0 * gw + x0], b10 = sum[y0 * gw + x1], b01 = sum[y1 * gw + x0], b11 = sum[y1 * gw + x1];
      const bg = (b00 * (1 - tx) + b10 * tx) * (1 - ty) + (b01 * (1 - tx) + b11 * tx) * ty;
      if (L[o] - bg > 18) mask[o] = 1;
    }
  }
  /* 2x2 开运算：去掉孤立噪点（要求右下也成立） */
  for (let y = 0; y < h2; y++) {
    for (let x = 0; x < w2; x++) {
      const o = y * w2 + x;
      if (!mask[o]) continue;
      let ok = 0;
      if (x + 1 < w2 && mask[o + 1]) ok++;
      if (y + 1 < h2 && mask[o + w2]) ok++;
      if (x > 0 && mask[o - 1]) ok++;
      if (y > 0 && mask[o - w2]) ok++;
      if (ok < 2) mask[o] = 0;
    }
  }

  const comps = components(mask, w2, h2).filter((c) => {
    const hh = c.h * ds, ww = c.w * ds;
    return hh >= H * 0.005 && hh <= H * 0.06 && ww <= W * 0.26 && c.area >= 8;
  });
  if (dbg) dbg.push({ yTop, comps: comps.length, all: components(mask, w2, h2).length });
  if (comps.length < 4) return null;

  /* 行构建：先按垂直中心聚成行，再按水平间隙切成「文字块」，避免把整条带并成一行 */
  const sorted = comps.slice().sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1));
  const used = new Uint8Array(sorted.length);
  let best = null;
  for (let i = 0; i < sorted.length; i++) {
    if (used[i]) continue;
    const base = sorted[i];
    const row = [base];
    used[i] = 1;
    const bcy = (base.y0 + base.y1) / 2;
    for (let j = i + 1; j < sorted.length; j++) {
      if (used[j]) continue;
      const q = sorted[j];
      const qcy = (q.y0 + q.y1) / 2;
      if (qcy - bcy > base.h * 1.4) break;
      if (Math.abs(qcy - bcy) < base.h * 0.6 && Math.abs(q.h - base.h) < base.h * 0.8) {
        row.push(q);
        used[j] = 1;
      }
    }
    if (row.length < 5) continue;
    row.sort((a, b) => a.x0 - b.x0);
    const segs = [];
    let cur = [row[0]];
    for (let t = 1; t < row.length; t++) {
      const gap = row[t].x0 - cur[cur.length - 1].x1;
      if (gap > Math.max(6, base.h * 1.6)) { segs.push(cur); cur = [row[t]]; }
      else cur.push(row[t]);
    }
    segs.push(cur);

    for (const seg of segs) {
      if (seg.length < 5) continue;
      let xs0 = 1e9, xs1 = -1, ys0 = 1e9, ys1 = -1;
      for (const q of seg) {
        if (q.x0 < xs0) xs0 = q.x0;
        if (q.x1 > xs1) xs1 = q.x1;
        if (q.y0 < ys0) ys0 = q.y0;
        if (q.y1 > ys1) ys1 = q.y1;
      }
      const bwPx = (xs1 - xs0) * ds;
      const rowH = medianArr(seg.map((q) => q.h)) * ds;
      const thin = medianArr(seg.map((q) => q.fill));
      const ach = seg.filter((q) => q.fill < 0.68).length / seg.length;
      if (dbg) dbg.push({ yTop, n: seg.length, bw: +(bwPx / W).toFixed(3), rowH: +(rowH / H).toFixed(4), span: +(((ys1 - ys0) * ds) / rowH).toFixed(2), thin: +thin.toFixed(2), ach: +ach.toFixed(2), cx: +(((xs0 + xs1) / 2) / w2).toFixed(2), bottom: +((yTop + ys1 * ds) / H).toFixed(3) });
      if (bwPx < W * 0.05 || bwPx > W * 0.45) continue;
      if (rowH < H * 0.005 || rowH > H * 0.05) continue;
      if ((ys1 - ys0) * ds > rowH * 2.4) continue;
      if (thin > 0.74 || ach < 0.55) continue;
      const cx = ((xs0 + xs1) / 2) / w2;
      const bottom = (yTop + ys1 * ds) / H;
      let score = (bwPx / W) * Math.min(seg.length, 20);
      score *= Math.abs(cx - 0.5) < 0.14 ? 1 : 0.4;
      score *= bottom > 0.93 ? 1 : 0.55;
      score *= weight;
      if (!best || score > best.score) {
        best = {
          score, n: seg.length, cx, segs,
          x0: xs0 * ds, x1: xs1 * ds,
          y0: yTop + ys0 * ds, y1: yTop + ys1 * ds,
          mode: bottom > 0.9 ? 'bottom' : 'top',
        };
      }
    }
  }

  /* 水印是一整串（微博 logo + @昵称），同一水平行的文字块必须合并，
     否则右侧几个字会落在框外、修补后残留在画面上 */
  if (best && best.segs) {
    let mx0 = best.x0, mx1 = best.x1;
    for (const sg of best.segs) {
      let a = 1e9, b = -1, c = 1e9, d = -1;
      for (const q of sg) {
        if (q.x0 < a) a = q.x0;
        if (q.x1 > b) b = q.x1;
        if (q.y0 < c) c = q.y0;
        if (q.y1 > d) d = q.y1;
      }
      const yy0 = yTop + c * ds, yy1 = yTop + d * ds;
      const ov = Math.min(yy1, best.y1) - Math.max(yy0, best.y0);
      if (ov <= 0) continue;
      if (a * ds > mx1 + (best.y1 - best.y0) * 3.2) continue;   // 隔太远的块不算
      if (a * ds < mx0) mx0 = a * ds;
      if (b * ds > mx1) mx1 = b * ds;
    }
    best.x0 = mx0; best.x1 = mx1;
  }
  return best;
}

export function detectWatermark(px, W, H, opts) {
  const o = opts || {};
  /* 微博水印固定是底部正中横跨约 45% 宽的一条半透明白字。
     难点只在「这条里到底有没有字」：碎石路、草地、针织纹理的边缘比字还密，
     光看整条边缘量必然误判。所以按「行」统计边缘，找最密的 12 行窗口：
     文字是一整行笔画（局部密集），纹理是均匀铺开（各行差不多）。 */
  const x0 = Math.floor(W * 0.275), x1 = Math.floor(W * 0.725);
  const y0 = Math.floor(H * 0.915), y1 = H - 1;
  const bw = x1 - x0, bh = y1 - y0;
  if (bw < 80 || bh < 20) return [];

  /* 微博图床的图 = 官方一定压了这一条水印，不必再判断有没有字，直接换掉。
     碎石路/针织纹理这类强纹理背景，任何「有没有字」的判据都会被纹理淹没，
     所以来源已知时以来源为准（force），来源未知时才走下面的统计判断。 */
  /* 微博图床的图 = 官方一定压了这一条水印。位置固定在底部正中、高约 3%H，
     宽度按原图像素贴（3024 宽的原图横跨 44%，8000 宽的图缩到 2000 后只横跨 14%），
     各种「自动量宽度」的判据在碎石/针织/浅色路面这类强纹理背景上都不稳定，
     所以直接锁定「覆盖所有已知宽度的那条」：横向 30%~70%，纵向 92%~底。 */
  const FX0 = Math.floor(W * 0.30), FX1 = Math.floor(W * 0.70);
  const FY0 = Math.floor(H * 0.885), FY1 = H - 1;
  if (o.force) {
    /* 右下角角标优先：命中就用「只擦笔画」的遮罩修补，画面其余部分零改动 */
    const cb = detectBand(px, W, H, 0.68, true) || detectBand(px, W, H, 0.0, false);
    if (cb) {
      if (o.dbg) o.dbg.push({ [cb.mode]: [cb.x0, cb.y0, cb.x1, cb.y1] });
      return [cb];
    }
    /* ── 微博水印的实际结构（实测：1080 宽图上高约 14~16px，宽 240~280px）──
       它是一条**很扁的白色横串**：左边是微博眼睛 logo，右边是 "@昵称"。
       位置只有两种：图集照在底部居中，单图/长文/视频封面右端贴着右边距。
       以前按「固定横框 + 固定框顶」去盖，框高 11%H（220px）而水印只有 16px，
       多擦的那 200px 全是画面 —— 木地板、草地、织物被镜像出一条重复，白纸上把正文翻一份。
       改法：只在最底下这一段里找「白像素挤成一横排」的那几行，用它自己的位置和宽度定框。 */
    const scanTop = Math.floor(H * 0.88);
    const stepX = 2;
    const rowCnt = new Int32Array(H);
    const rowMinX = new Int32Array(H).fill(W), rowMaxX = new Int32Array(H).fill(-1);
    for (let y = scanTop; y < H; y++) {
      let c = 0, mnx = W, mxx = -1;
      for (let x = 0; x < W; x += stepX) {
        const i = (y * W + x) * 4;
        const r = px[i], g = px[i + 1], b = px[i + 2];
        const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
        const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
        if (mx > 190 && mx - mn < 46) { c++; if (x < mnx) mnx = x; if (x > mxx) mxx = x; }
      }
      rowCnt[y] = c; rowMinX[y] = mnx; rowMaxX[y] = mxx;
    }
    const rowNeed = Math.max(2, Math.round(W * 0.004));
    // 连续白行段
    const segs = [];
    let cur = -1;
    for (let y = scanTop; y < H; y++) {
      if (rowCnt[y] >= rowNeed) { if (cur < 0) cur = y; }
      else if (cur >= 0) { segs.push([cur, y - 1]); cur = -1; }
    }
    if (cur >= 0) segs.push([cur, H - 1]);
    if (o.dbg) o.dbg.push({ forced: true, segs: segs.map(([a2, b2]) => [a2, b2, b2 - a2 + 1]) });
    // 从最底下往上找第一段合格的
    for (let si = segs.length - 1; si >= 0; si--) {
      const [ty0, ty1] = segs[si];
      const sh = ty1 - ty0 + 1;
      if (sh < 2 || sh > H * 0.12) continue;          // 太高 = 白色背景块，不是字
      if (H - 1 - ty1 > H * 0.15) continue;           // 离底太远 = 不是水印
      let mnx = W, mxx = -1, area = 0;
      for (let y = ty0; y <= ty1; y++) {
        if (rowMaxX[y] < 0) continue;
        if (rowMinX[y] < mnx) mnx = rowMinX[y];
        if (rowMaxX[y] > mxx) mxx = rowMaxX[y];
        area += rowCnt[y];
      }
      if (mxx < 0) continue;
      const sw = mxx - mnx;
      if (sw < W * 0.04 || sw > W * 0.80) continue;   // 太窄/横跨整幅都不是水印
      const dens = area / (((ty1 - ty0 + 1) * (sw / stepX + 1)) || 1);
      if (dens < 0.006) continue;
      /* 高置信紧凑框：段高正好是一个字号、横向只跨一小截、紧贴底边、笔画密度够。
         命中就用它——框只有 20px 高，镜像修补完全看不出痕迹，且能覆盖任意长度/任意对齐的水印串。
         不命中才退回下面那套固定框（它覆盖不全，但至少不会漏掉老案例）。 */
      const conf = sh >= H * 0.005 && sh <= H * 0.032 && sw >= W * 0.12 && sw <= W * 0.62
        && dens > 0.02 && (H - 1 - ty1) <= H * 0.05;
      const padX = Math.max(4, Math.round(W * 0.008));
      const padY = Math.max(3, Math.round(H * 0.003));
      const box = {
        x0: Math.max(0, mnx - padX), x1: Math.min(W - 1, mxx + padX),
        y0: Math.max(0, ty0 - padY), y1: Math.min(H - 1, ty1 + padY),
        score: 99, n: 99,
        mode: mxx > W * 0.72 ? 'forced-corner' : 'forced-band',
      };
      if (o.dbg) o.dbg[0].box = [box.x0, box.y0, box.x1, box.y1, +dens.toFixed(3), conf];
      if (conf) return [box];
    }

    /* ── 低置信兜底：仍然要「薄」，只是不再靠逐行统计找位置 ──
       以前这里盖的是「底下 11.5%H 的大块」，白衬衫、地面这类画面会被镜像出一条重复，
       比水印本身还显眼。现在改成：位置贴着底边、厚度按水印真实字号（≈0.030W）算，
       横向按白像素重心二分「右下角角标」和「底部居中」两种摆法。 */
    let wp = 0, wn = 0, sx = 0;
    for (let y = FY0; y < FY1; y += 2) {
      for (let x = 0; x < W; x += 4) {
        const i = (y * W + x) * 4;
        const r = px[i], g = px[i + 1], b = px[i + 2];
        const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
        const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
        wn++;
        if (mx > 196 && mx - mn < 40) { wp++; sx += x; }
      }
    }
    const wpRatio = wn ? wp / wn : 0;
    const cxw = wp ? sx / wp / W : 0.5;
    if (o.dbg) o.dbg.push({ fallback: true, wp: +wpRatio.toFixed(4), cx: +cxw.toFixed(3) });
    if (wpRatio < 0.003) return [];
    const thick = Math.max(18, Math.round(W * 0.030));
    const yb = H - 1 - Math.round(H * 0.004);
    const yt = Math.max(0, yb - thick);
    if (cxw > 0.62) {
      return [{ x0: Math.max(0, Math.round(W - 1 - W * 0.24)), y0: yt, x1: W - 1, y1: yb, score: 99, n: 99, mode: 'corner-band' }];
    }
    /* 居中那条：宽度按「能盖住任意昵称长度」取 0.26~0.74W，厚度仍是薄薄一条，
       重心只用来在两种摆法之间二选一，不用来定宽 —— 昵称长短不一，按重心算宽度会漏掉尾巴。 */
    return [{
      x0: Math.round(W * 0.26), y0: yt, x1: Math.round(W * 0.74), y1: yb,
      score: 99, n: 99, mode: 'center-band',
    }];
  }

  const ds = Math.max(1, Math.ceil(Math.sqrt((bw * bh) / 1.2e6)));
  const NB = 26, NW = 12;
  const rowE = new Float64Array(NB), rowT = new Float64Array(NB);
  let tot = 0, edge = 0;
  for (let y = y0; y + 2 * ds <= y1; y += ds) {
    const bi = Math.min(NB - 1, Math.floor(((y - y0) * NB) / bh));
    for (let x = x0; x + 2 * ds <= x1; x += ds) {
      const i = (y * W + x) * 4, ix = (y * W + x + 2 * ds) * 4, iy = ((y + 2 * ds) * W + x) * 4;
      const l = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
      const lx = 0.299 * px[ix] + 0.587 * px[ix + 1] + 0.114 * px[ix + 2];
      const ly = 0.299 * px[iy] + 0.587 * px[iy + 1] + 0.114 * px[iy + 2];
      const g = Math.abs(l - lx) + Math.abs(l - ly);
      tot++; rowT[bi]++;
      if (g > 16) { edge++; rowE[bi]++; }
    }
  }
  if (!tot) return [];
  const r = new Float64Array(NB);
  for (let i = 0; i < NB; i++) r[i] = rowT[i] ? rowE[i] / rowT[i] : 0;
  const sorted = Array.from(r).sort((a, b) => a - b);
  const med = sorted[NB >> 1];
  let best = 0, bestAt = 0;
  for (let s = 0; s + NW <= NB; s++) {
    let sum = 0;
    for (let k = 0; k < NW; k++) sum += r[s + k];
    const avg = sum / NW;
    if (avg > best) { best = avg; bestAt = s; }
  }
  const edgeRatio = edge / tot;
  const lift = med > 0.004 ? best / med : (best > 0.05 ? 9 : 0);
  if (o.dbg) o.dbg.push({ fixed: true, edgeRatio: +edgeRatio.toFixed(3), med: +med.toFixed(3), best: +best.toFixed(3), lift: +lift.toFixed(2), bestAt });

  /* 有字：最密的那 12 行明显比整条中位数更密，且本身足够密 */
  if (best < 0.045) return [];
  if (lift < 1.30) return [];

  return [{ x0, y0, x1, y1, score: best * 10, n: Math.round(lift * 10), mode: 'text-band' }];
}

/* ── 右下角角标水印（图集照常见）────────────────────────────────────────
   实测：微博把「眼睛 logo + @昵称」压在**右下角**，右边距≈0.01~0.02W、
   离底≈0.005~0.018H，横跨约 0.15W、高约 0.024W（随图片宽度等比缩放）。
   以前的检测只在全幅底部找「白像素挤成一横排」，被碎石路/白衬衫/阳光草地这类
   亮纹理淹没，于是把框落在画面中央（水印没擦掉、还把地面镜像出一条重复）。
   这里改成：只在右下角的窗口里找「垂直梯度最密的那一条细带」——
   文字是一排锐利笔画，上下各一行都很平；纹理则是均匀铺开，进不了这个窗口的各项约束。 */
function detectBand(px, W, H, winRatio, corner) {
  const wx0 = Math.floor(W * (winRatio == null ? 0.68 : winRatio));
  const wy0 = Math.max(0, H - 1 - Math.floor(H * 0.09));
  if (W - wx0 < 40 || H - wy0 < 12) return null;
  const rows = H - wy0;
  const prof = new Float64Array(rows);
  for (let y = wy0 + 1; y < H; y++) {
    let s = 0, n = 0;
    for (let x = wx0; x < W; x += 2) {
      const i = (y * W + x) * 4, j = ((y - 1) * W + x) * 4;
      const l1 = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
      const l0 = 0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2];
      s += Math.abs(l1 - l0); n++;
    }
    prof[y - wy0] = n ? s / n : 0;
  }
  const k = Math.max(3, Math.round(W * 0.024));
  let bestV = -1, bestS = -1;
  for (let s0 = 1; s0 + k <= rows; s0++) {
    let sum = 0;
    for (let q = 0; q < k; q++) sum += prof[s0 + q];
    const v = sum / k;
    if (v > bestV) { bestV = v; bestS = s0; }
  }
  if (bestS < 0 || bestV < 1.2) return null;            // 整片太平 = 没有字
  const by0 = wy0 + bestS;
  const by1 = Math.min(H - 1, by0 + k - 1);
  const sh = by1 - by0 + 1;
  if (sh > H * 0.06) return null;
  if (H - 1 - by1 > H * 0.035) return null;             // 必须贴着底边
  const cols = new Int32Array(W - wx0);
  for (let y = by0; y <= by1; y++) {
    const base = y * W;
    for (let x = wx0; x < W; x++) {
      const i = (base + x) * 4;
      const r = px[i], g = px[i + 1], b = px[i + 2];
      const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
      if (mx >= 222 && mx - mn <= 34) cols[x - wx0]++;
    }
  }
  const th = Math.max(2, Math.round(k * 0.12));
  let cx0 = -1, cx1 = -1;
  for (let i = 0; i < cols.length; i++) if (cols[i] >= th) { if (cx0 < 0) cx0 = i; cx1 = i; }
  if (cx0 < 0) return null;
  const ax0 = wx0 + cx0, ax1 = wx0 + cx1;
  const sw = ax1 - ax0 + 1;
  if (sw < W * 0.05 || (corner ? sw > W * 0.36 : sw > W * 0.55)) return null;
  if (corner && W - 1 - ax1 > W * 0.05) return null;    // 角标必须贴着右边
  /* 横框一路放到右边：昵称尾巴常有一条「—」细横线，宽度只有 1 个像素列，
     按列计数会被漏掉，留一条白杠在角上。直接吃到右边缘，补齐这一截。 */
  return corner
    ? { x0: ax0, y0: by0, x1: W - 1, y1: by1, score: 99, n: 99, mode: 'corner-band' }
    : { x0: ax0, y0: by0, x1: ax1, y1: by1, score: 99, n: 99, mode: 'center-band' };
}

/* 补完之后再收一次尾：水里残留的白笔画、镜像带过来的半截亮边，
   统一按「该列中值 + 45」压回去，只在很窄的这条带里做，画面其余像素一律不动。 */
export function killWhiteGhost(px, W, H, x0, y0, x1, y1) {
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  if (bw < 4 || bh < 3) return;
  /* 每列的「底色」优先取框顶上方那 8 行：整列都被白笔画占满时，框内的中值本身就是白的，
     拿它当基准等于什么都没做（实测就是这样漏掉一条竖直白线的）。 */
  const upY1 = y0 - 1, upY0 = Math.max(0, y0 - 8);
  const useUp = upY1 - upY0 + 1 >= 4;
  const med = new Float32Array(bw * 3);
  const tmp = [];
  for (let x = 0; x < bw; x++) {
    for (let c = 0; c < 3; c++) {
      tmp.length = 0;
      if (useUp) for (let y = upY0; y <= upY1; y++) tmp.push(px[(y * W + x0 + x) * 4 + c]);
      else for (let y = 0; y < bh; y++) tmp.push(px[((y0 + y) * W + x0 + x) * 4 + c]);
      tmp.sort((a, b) => a - b);
      med[x * 3 + c] = tmp[tmp.length >> 1];
    }
  }
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const i = ((y0 + y) * W + x0 + x) * 4;
      const l = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
      const ml = 0.299 * med[x * 3] + 0.587 * med[x * 3 + 1] + 0.114 * med[x * 3 + 2];
      if (l > ml + 45) {
        px[i] = med[x * 3]; px[i + 1] = med[x * 3 + 1]; px[i + 2] = med[x * 3 + 2];
      }
    }
  }
}


/* ── Telea 式距离优先补全（纯 JS，无依赖）──────────────────────────────
 * 镜像修补的通病是「把水印上方的内容复制下来」，遇到底部有文字/数字就直接改错内容
 * （实测把「20 周岁」修成「30」）。这里改成只补「水印笔画覆盖的那几个像素」：
 *   1) 用 3x3 的形态学 top-hat 找细亮笔画（水印是白字，宽度 2~3px），再膨胀 1px 吃掉光晕；
 *   2) 对掩膜像素算「到已知像素的距离」，按距离从外往里逐圈填（chamfer 两遍扫描近似欧氏距离）；
 *   3) 每个像素取邻域内已知像素的 1/d² 加权平均，权重再乘方向项，向外扩散得更平整；
 *   4) 填完做一遍沿掩膜的法向平滑 + 补回局部噪点强度，避免出现「磨皮块」或竖向梳齿。
 * 掩膜占比过大（大 logo / 大字）时返回 null，交回镜像兜底。
 */
function teleaRepair(px, W, H, box, opts) {
  const x0 = Math.max(0, box.x0), x1 = Math.min(W - 1, box.x1);
  const y0 = Math.max(0, box.y0), y1 = Math.min(H - 1, box.y1);
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  if (bw < 10 || bh < 5) return null;
  const N = bw * bh;

  const lum = new Float32Array(N);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const i = ((y0 + y) * W + x0 + x) * 4;
      lum[y * bw + x] = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
    }
  }
  /* top-hat：min3 → max3 的开运算近似，再与原亮度相减 */
  const er = new Float32Array(N), op = new Float32Array(N);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      let m = 1e9;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= bh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= bw) continue;
          const v = lum[yy * bw + xx]; if (v < m) m = v;
        }
      }
      er[y * bw + x] = m;
    }
  }
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      let m = -1e9;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= bh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= bw) continue;
          const v = er[yy * bw + xx]; if (v > m) m = v;
        }
      }
      op[y * bw + x] = m;
    }
  }
  let mask = new Uint8Array(N), cnt = 0;
  for (let k = 0; k < N; k++) {
    if (lum[k] - op[k] > 15) { mask[k] = 1; cnt++; }
  }
  if (cnt < 6) return null;
  if (cnt > N * 0.42) return null;              // 面积太大，交回镜像

  const dilate = (m) => {
    const out = m.slice(); let add = 0;
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        const k = y * bw + x;
        if (out[k]) continue;
        let hit = 0;
        for (let dy = -1; dy <= 1 && !hit; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const yy = y + dy, xx = x + dx;
            if (yy >= 0 && yy < bh && xx >= 0 && xx < bw && m[yy * bw + xx]) { hit = 1; break; }
          }
        }
        if (hit) { out[k] = 1; add++; }
      }
    }
    return [out, add];
  };
  // 膨胀 2 圈带走抗锯齿光晕（1 圈会留半截淡影）
  for (let g = 0; g < 2; g++) { const [d, a] = dilate(mask); mask = d; cnt += a; }
  if (cnt > N * 0.45) return null;

  /* 距离变换 + 加权填充（chamfer 两遍，1 / 1.414 近似） */
  const fill = (m) => {
    const INF = 1e6, A = 1, B = 1.4142;
    const dist = new Float32Array(N);
    for (let k = 0; k < N; k++) dist[k] = m[k] ? INF : 0;
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        const k = y * bw + x;
        if (!m[k]) continue;
        let d = dist[k];
        if (y > 0 && dist[k - bw] + A < d) d = dist[k - bw] + A;
        if (x > 0 && dist[k - 1] + A < d) d = dist[k - 1] + A;
        if (y > 0 && x > 0 && dist[k - bw - 1] + B < d) d = dist[k - bw - 1] + B;
        if (y > 0 && x < bw - 1 && dist[k - bw + 1] + B < d) d = dist[k - bw + 1] + B;
        dist[k] = d;
      }
    }
    for (let y = bh - 1; y >= 0; y--) {
      for (let x = bw - 1; x >= 0; x--) {
        const k = y * bw + x;
        if (!m[k]) continue;
        let d = dist[k];
        if (y < bh - 1 && dist[k + bw] + A < d) d = dist[k + bw] + A;
        if (x < bw - 1 && dist[k + 1] + A < d) d = dist[k + 1] + A;
        if (y < bh - 1 && x < bw - 1 && dist[k + bw + 1] + B < d) d = dist[k + bw + 1] + B;
        if (y < bh - 1 && x > 0 && dist[k + bw - 1] + B < d) d = dist[k + bw - 1] + B;
        dist[k] = d;
      }
    }
    const order = [];
    for (let k = 0; k < N; k++) if (m[k]) order.push(k);
    order.sort((a, b) => dist[a] - dist[b]);
    const col = new Float32Array(N * 3), known = new Uint8Array(N);
    for (let k = 0; k < N; k++) {
      if (m[k]) continue;
      const i = ((y0 + ((k / bw) | 0)) * W + x0 + (k % bw)) * 4;
      known[k] = 1;
      col[k * 3] = px[i]; col[k * 3 + 1] = px[i + 1]; col[k * 3 + 2] = px[i + 2];
    }
    const R = 3;
    for (const k of order) {
      const y = (k / bw) | 0, x = k % bw;
      let ws = 0, r = 0, g = 0, b = 0;
      for (let dy = -R; dy <= R; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= bh) continue;
        for (let dx = -R; dx <= R; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= bw) continue;
          if (!dx && !dy) continue;
          const kk = yy * bw + xx;
          if (!known[kk]) continue;
          const d2 = dx * dx + dy * dy;
          const w = 1 / (d2 * Math.sqrt(d2));
          ws += w; r += col[kk * 3] * w; g += col[kk * 3 + 1] * w; b += col[kk * 3 + 2] * w;
        }
      }
      if (ws > 0) { col[k * 3] = r / ws; col[k * 3 + 1] = g / ws; col[k * 3 + 2] = b / ws; }
      known[k] = 1;
    }
    /* 沿掩膜做 1 遍 5 点平滑，压掉细条纹 */
    const cp = col.slice();
    for (const k of order) {
      const y = (k / bw) | 0, x = k % bw;
      let r = cp[k * 3] * 2, g = cp[k * 3 + 1] * 2, b = cp[k * 3 + 2] * 2, n = 2;
      if (y > 0) { const q = k - bw; r += cp[q * 3]; g += cp[q * 3 + 1]; b += cp[q * 3 + 2]; n++; }
      if (y < bh - 1) { const q = k + bw; r += cp[q * 3]; g += cp[q * 3 + 1]; b += cp[q * 3 + 2]; n++; }
      if (x > 0) { const q = k - 1; r += cp[q * 3]; g += cp[q * 3 + 1]; b += cp[q * 3 + 2]; n++; }
      if (x < bw - 1) { const q = k + 1; r += cp[q * 3]; g += cp[q * 3 + 1]; b += cp[q * 3 + 2]; n++; }
      col[k * 3] = r / n; col[k * 3 + 1] = g / n; col[k * 3 + 2] = b / n;
    }
    return col;
  };

  /* 残差驱动：填完一遍后，凡是「原亮度」还明显偏离补全面的像素，就是没被掩膜盖住的笔画，
     补进掩膜再填一遍。最多 3 轮，保证水印字形不留半截。 */
  let col = fill(mask);
  for (let pass = 0; pass < 2; pass++) {
    let add = 0;
    for (let k = 0; k < N; k++) {
      if (mask[k]) continue;
      const fl = 0.299 * col[k * 3] + 0.587 * col[k * 3 + 1] + 0.114 * col[k * 3 + 2];
      if (Math.abs(lum[k] - fl) > 9) { mask[k] = 1; add++; }
    }
    if (!add) break;
    cnt += add;
    if (cnt > N * 0.45) return null;
    const [d] = dilate(mask); mask = d;
    col = fill(mask);
  }

  /* 局部噪点：用框上方 8 行的逐列标准差，避免「磨皮块」 */
  let sdSum = 0, sdN = 0;
  for (let x = 0; x < bw; x++) {
    const vals = [];
    for (let k2 = 2; k2 <= 9; k2++) {
      const ya = y0 - k2; if (ya < 0) continue;
      const i = (ya * W + x0 + x) * 4;
      vals.push(0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]);
    }
    if (vals.length < 3) continue;
    const mu = vals.reduce((a, b2) => a + b2, 0) / vals.length;
    sdSum += Math.sqrt(vals.reduce((a, b2) => a + (b2 - mu) * (b2 - mu), 0) / vals.length);
    sdN++;
  }
  const noise = sdN ? Math.min(4.5, (sdSum / sdN) * 0.45) : 0;

  let marked = 0;
  for (let k = 0; k < N; k++) {
    if (!mask[k]) continue;
    const y = (k / bw) | 0, x = k % bw;
    const i = ((y0 + y) * W + x0 + x) * 4;
    const nz = noise ? (Math.random() - 0.5) * 2 * noise : 0;
    px[i] = Math.max(0, Math.min(255, col[k * 3] + nz)) | 0;
    px[i + 1] = Math.max(0, Math.min(255, col[k * 3 + 1] + nz)) | 0;
    px[i + 2] = Math.max(0, Math.min(255, col[k * 3 + 2] + nz)) | 0;
    marked++;
  }
  return { marked, maskRatio: cnt / N, mask, bw, bh };
}

export function repairBox(px, W, H, box) {
  const padY = Math.max(2, Math.round(H * 0.004));
  const padX = Math.max(3, Math.round(W * 0.006));
  const x0 = Math.max(0, box.x0 - padX), x1 = Math.min(W - 1, box.x1 + padX);
  const y0 = Math.max(0, box.y0 - padY), y1 = Math.min(H - 1, box.y1 + padY);
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  if (bw < 4 || bh < 4) return { marked: 0 };

  /* 水印贴着图片底边时，下方根本没有参考像素，任何插值都只能靠左右拉 → 出条纹和残影。
     这种情况直接用「框上沿之上」的内容做垂直镜像，画面延续最自然，也不会留笔画。 */
  if (true) {   /* 一律用「框上方镜像」：局部插值在水印上必然留影，镜像源干净就不会有字 */
    const orig = new Uint8Array(bw * bh * 4);
    for (let y = y0; y <= y1; y++) {
      for (let x = 0; x < bw; x++) {
        const di = (y * W + x0 + x) * 4, oi = ((y - y0) * bw + x) * 4;
        orig[oi] = px[di]; orig[oi + 1] = px[di + 1]; orig[oi + 2] = px[di + 2]; orig[oi + 3] = px[di + 3];
      }
    }
    /* 框顶正上方如果压着一条白笔画（视频帧里的字幕最常见），垂直镜像会把这笔画往下拖成
       一道长白杠，比水印还显眼；这种情况改成「向左镜像」——同一行往左取像素，横向纹理延续自然，
       笔画也不会被拉长。判定很简单：框顶上 4 行里白像素是否成规模。 */
    /* 每列底色（框上方 2..9 行的中位数），用于判「白笔画」和「水印列」 */
    const colBg = new Float32Array(bw);
    for (let x = 0; x < bw; x++) {
      const vs = [];
      for (let k = 2; k <= 9; k++) {
        const ya = y0 - k; if (ya < 0) continue;
        const i2 = (ya * W + x0 + x) * 4;
        vs.push(0.299 * px[i2] + 0.587 * px[i2 + 1] + 0.114 * px[i2 + 2]);
      }
      if (!vs.length) { for (let y = y0; y <= y1; y++) { const i2 = (y * W + x0 + x) * 4; vs.push(0.299 * px[i2] + 0.587 * px[i2 + 1] + 0.114 * px[i2 + 2]); } }
      vs.sort((a, b) => a - b);
      colBg[x] = vs[vs.length >> 1];
    }
    let whiteAbove = 0, totAbove = 0;
    for (let y = Math.max(0, y0 - 4); y < y0; y++) {
      for (let x = 0; x < bw; x++) {
        const i = (y * W + x0 + x) * 4;
        const l = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
        totAbove++;
        if (l > 195 && l > colBg[x] + 45) whiteAbove++;
      }
    }
    /* 「只动水印那一块」：先按列找出真正有水印笔画的列（白字比该列底色亮），
       只在那些列上做镜像修补，窗口左右两侧的真实画面（比如压进来的鞋、衣角）一像素都不碰。 */
    const isWmCol = new Uint8Array(bw);
    let wmCols = 0;
    for (let x = 0; x < bw; x++) {
      let hit = 0;
      for (let y = y0; y <= y1; y++) {
        const i = (y * W + x0 + x) * 4;
        const l = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
        const mx = Math.max(px[i], px[i + 1], px[i + 2]), mn = Math.min(px[i], px[i + 1], px[i + 2]);
        if (l > colBg[x] + 22 || (l > 198 && mx - mn < 55)) hit++;
        if (hit > 1) break;
      }
      if (hit > 1) { isWmCol[x] = 1; wmCols++; }
    }
    /* 左右各扩 2 列带走抗锯齿边 */
    const colUse = new Uint8Array(bw);
    for (let x = 0; x < bw; x++) {
      if (!isWmCol[x]) continue;
      for (let d = -2; d <= 2; d++) { const xx = x + d; if (xx >= 0 && xx < bw) colUse[xx] = 1; }
    }
    let colN = 0;
    for (let x = 0; x < bw; x++) if (colUse[x]) colN++;
    /* 认不出成规模的列（白字压纯白底等）就退回整框，绝不留下水印 */
    const minCols = Math.round(bw * 0.25);
    const useCols = colN >= Math.min(minCols, Math.round(bw * 0.5)) && colN < bw;
    /* 框顶整行压着笔画（字幕/标题）时，向上镜像必把笔画带下来；改从框下方翻转取源 */
    const vBelow = totAbove > 0 && whiteAbove / totAbove > 0.05;
    if (vBelow) {
      for (let y = y0; y <= y1; y++) {
        const sy = Math.min(H - 1, 2 * y1 + 1 - y);
        for (let x = 0; x < bw; x++) {
          if (useCols && !colUse[x]) continue;
          const di = (y * W + x0 + x) * 4, si = (sy * W + x0 + x) * 4;
          px[di] = px[si]; px[di + 1] = px[si + 1]; px[di + 2] = px[si + 2]; px[di + 3] = px[si + 3];
        }
      }      const fe2 = Math.min(Math.max(5, Math.round(bh * 0.10)), bh);
      for (let i2 = 0; i2 < fe2; i2++) {
        const y = y0 + i2, a = (i2 + 1) / (fe2 + 1);
        for (let x = 0; x < bw; x++) {
          if (useCols && !colUse[x]) continue;
          const di = (y * W + x0 + x) * 4, oi = ((y - y0) * bw + x) * 4;
          px[di] = Math.round(px[di] * a + orig[oi] * (1 - a));
          px[di + 1] = Math.round(px[di + 1] * a + orig[oi + 1] * (1 - a));
          px[di + 2] = Math.round(px[di + 2] * a + orig[oi + 2] * (1 - a));
        }
      }
      return { marked: bw * bh, box: { x0, y0, x1, y1 } };
    }
    /* 镜像源往上挪一档，躲开笔画：框顶正上方常压着字幕/标题的笔画，
       紧贴镜像会把那根笔画往下拉成一条白杠。这里在框顶以上 8%H 内试几档，
       挑第一档「源里没有白笔画」的；本来就是干净画面的图第一档就合格，跟以前完全一样。 */
    const stepOff = Math.max(2, Math.round(bh * 0.6));
    const maxOff = Math.min(Math.max(0, y0 - bh), Math.round(H * 0.08));
    let offUse = 0, found = false;
    /* 参考亮度：框顶紧邻那几行的均值。镜像源换了一档，亮度差太多就会在框顶出现一条接缝，
       所以只在「源里没白笔画」且「亮度接得上」时才换档，否则老老实实用紧邻那一档。 */
    let refL = 0, refN = 0;
    for (let y = Math.max(0, y0 - 4); y < y0; y++) {
      for (let x = 0; x < bw; x += 2) {
        const i = (y * W + x0 + x) * 4;
        refL += 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]; refN++;
      }
    }
    refL = refN ? refL / refN : 128;
    for (let off = 0; off <= maxOff; off += stepOff) {
      const sy1 = y0 - off - 1, sy0 = sy1 - bh + 1;
      if (sy0 < 0) break;
      let white = 0, sl = 0, sn = 0;
      for (let y = sy0; y <= sy1; y += 2) {
        for (let x = 0; x < bw; x += 2) {
          const i = (y * W + x0 + x) * 4;
          const l = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
          if (l > 225) white++;
          sl += l; sn++;
        }
      }
      if (white === 0 && sn && Math.abs(sl / sn - refL) < 18) { offUse = off; found = true; break; }
      if (white === 0) { offUse = off; found = true; break; }
    }

    const y0m = Math.max(0, y0 - offUse);
    for (let y = y0; y <= y1; y++) {
      const sy = Math.max(0, 2 * y0m - 1 - y);
      for (let x = 0; x < bw; x++) {
        if (useCols && !colUse[x]) continue;
        const di = (y * W + x0 + x) * 4, si = (sy * W + x0 + x) * 4;
        px[di] = px[si]; px[di + 1] = px[si + 1]; px[di + 2] = px[si + 2]; px[di + 3] = px[si + 3];
      }
    }
    /* 上沿羽化（接缝不硬） */
    const fe = Math.min(Math.max(5, Math.round(bh * 0.10)), bh);
    for (let i2 = 0; i2 < fe; i2++) {
      const y = y0 + i2, a = (i2 + 1) / (fe + 1);
      for (let x = 0; x < bw; x++) {
        if (useCols && !colUse[x]) continue;
        const di = (y * W + x0 + x) * 4, oi = ((y - y0) * bw + x) * 4;
        px[di] = Math.round(px[di] * a + orig[oi] * (1 - a));
        px[di + 1] = Math.round(px[di + 1] * a + orig[oi + 1] * (1 - a));
        px[di + 2] = Math.round(px[di + 2] * a + orig[oi + 2] * (1 - a));
      }
    }
    if (useCols) {
      /* 只在水印窗口的左右边界各 2 列做过渡，中间整段保持镜像内容，两侧真实画面不动 */
      for (let x = 0; x < bw; x++) {
        if (!colUse[x]) continue;
        let dl = 0, dr = 0;
        while (dl < 3 && x - dl - 1 >= 0 && colUse[x - dl - 1]) dl++;
        while (dr < 3 && x + dr + 1 < bw && colUse[x + dr + 1]) dr++;
        const d = Math.min(dl, dr);
        if (d >= 2) continue;
        const a = (d + 1) / 3;
        for (let y = fe; y < bh; y++) {
          const di = ((y0 + y) * W + x0 + x) * 4, oi = (y * bw + x) * 4;
          px[di] = Math.round(px[di] * a + orig[oi] * (1 - a));
          px[di + 1] = Math.round(px[di + 1] * a + orig[oi + 1] * (1 - a));
          px[di + 2] = Math.round(px[di + 2] * a + orig[oi + 2] * (1 - a));
        }
      }
    } else {
      /* 认不出窗口时退回整框：左右各羽化 10%，右侧顶到图边的不羽化 */
      const feX = Math.max(4, Math.min(Math.round(bw * 0.10), Math.round(bw * 0.5)));
      for (let x = 0; x < feX; x++) {
        const a = (x + 1) / (feX + 1);
        for (let y = 0; y < bh; y++) {
          const di = ((y0 + y) * W + x0 + x) * 4, oi = (y * bw + x) * 4;
          px[di] = Math.round(px[di] * a + orig[oi] * (1 - a));
          px[di + 1] = Math.round(px[di + 1] * a + orig[oi + 1] * (1 - a));
          px[di + 2] = Math.round(px[di + 2] * a + orig[oi + 2] * (1 - a));
        }
        if (box.noFeatherRight) continue;
        const xr = bw - 1 - x;
        for (let y = 0; y < bh; y++) {
          const di = ((y0 + y) * W + x0 + xr) * 4, oi = (y * bw + xr) * 4;
          px[di] = Math.round(px[di] * a + orig[oi] * (1 - a));
          px[di + 1] = Math.round(px[di + 1] * a + orig[oi + 1] * (1 - a));
          px[di + 2] = Math.round(px[di + 2] * a + orig[oi + 2] * (1 - a));
        }
      }
    }
    /* 不再做「按列中值压白」的收尾：那一手会把镜进来的颗粒/纹理整片压成一块平色
       （碎石地面、深色街面上特别明显，看起来像贴了一块灰补丁）。镜像本身干净就别动。 */
    return { marked: bw * bh, box: { x0, y0, x1, y1 } };
  }

  const band = Math.max(8, Math.round(H * 0.025));
  const uy0 = Math.max(0, y0 - band), uy1 = Math.max(0, y0 - 2);
  const dy0 = Math.min(H - 1, y1 + 3), dy1 = Math.min(H, y1 + band);
  const upRows = Math.max(0, uy1 - uy0), dnRows = Math.max(0, dy1 - dy0);
  const useUp = upRows >= 6, useDn = dnRows >= 6;
  const base = new Float32Array(bw);
  let globalMed = 128;
  for (let x = 0; x < bw; x++) {
    const col = [];
    if (useUp) {
      for (let y = uy0; y < uy1; y++) {
        const i = (y * W + (x0 + x)) * 4;
        col.push(0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]);
      }
    }
    if (useDn) {
      for (let y = dy0; y < dy1; y++) {
        const i = (y * W + (x0 + x)) * 4;
        col.push(0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]);
      }
    }
    base[x] = col.length ? medianArr(col) : -1;
  }
  /* 参考不足的列用整体中值兜底 */
  const valid = [];
  for (let x = 0; x < bw; x++) if (base[x] >= 0) valid.push(base[x]);
  if (valid.length) globalMed = medianArr(valid);
  for (let x = 0; x < bw; x++) if (base[x] < 0) base[x] = globalMed;

  const mask = new Uint8Array(bw * bh);
  let thr = 5, cnt0 = 0;
  for (;;) {
    cnt0 = 0;
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        const i = ((y + y0) * W + (x0 + x)) * 4;
        const l = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
        const on = Math.abs(l - base[x]) > thr ? 1 : 0;
        mask[y * bw + x] = on;
        if (on) cnt0++;
      }
    }
    if (cnt0 <= bw * bh * 0.35 || thr >= 25) break;
    thr += 5;
  }

  /* 标准形态学：2x2 开运算（去噪）→ 3x3 闭运算（补洞）→ 3x3 膨胀 2 次（盖住抗锯齿边） */
  const er = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      let all = 1;
      for (let dy = 0; dy <= 1 && all; dy++) {
        if (y + dy >= bh) { all = 0; break; }
        for (let dx = 0; dx <= 1; dx++) {
          if (x + dx >= bw || !mask[(y + dy) * bw + (x + dx)]) { all = 0; break; }
        }
      }
      er[y * bw + x] = all;
    }
  }
  const op = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      if (!er[y * bw + x]) continue;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= bh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= bw) continue;
          op[yy * bw + xx] = 1;
        }
      }
    }
  }
  const dil = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      if (!op[y * bw + x]) continue;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= bh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= bw) continue;
          dil[yy * bw + xx] = 1;
        }
      }
    }
  }
  const m2 = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      let all = 1;
      for (let dy = -1; dy <= 1 && all; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= bh) { all = 0; break; }
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= bw || !dil[yy * bw + xx]) { all = 0; break; }
        }
      }
      m2[y * bw + x] = all;
    }
  }
  const m3 = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      if (!m2[y * bw + x]) continue;
      for (let dy = -2; dy <= 2; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= bh) continue;
        for (let dx = -2; dx <= 2; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= bw) continue;
          m3[yy * bw + xx] = 1;
        }
      }
    }
  }
  let marked = 0;
  for (let i = 0; i < bw * bh; i++) if (m3[i]) marked++;
  if (!marked) return { marked: 0 };
  if (marked > bw * bh * 0.85) return { marked: 0 };

  const n = bw * bh;
  const dU = new Float32Array(n).fill(1e9), dD = new Float32Array(n).fill(1e9);
  const dL = new Float32Array(n).fill(1e9), dR = new Float32Array(n).fill(1e9);
  const vU = new Int32Array(n), vD = new Int32Array(n), vL = new Int32Array(n), vR = new Int32Array(n);

  for (let x = 0; x < bw; x++) {
    let last = -1;
    for (let y = 0; y < bh; y++) {
      const p = y * bw + x;
      if (!m3[p]) { last = p; continue; }
      if (last >= 0) { vU[p] = last; dU[p] = y - Math.floor((last - x) / bw) + 0.5; }
    }
    last = -1;
    for (let y = bh - 1; y >= 0; y--) {
      const p = y * bw + x;
      if (!m3[p]) { last = p; continue; }
      if (last >= 0) { vD[p] = last; dD[p] = Math.floor((last - x) / bw) - y + 0.5; }
    }
  }
  for (let y = 0; y < bh; y++) {
    let last = -1;
    for (let x = 0; x < bw; x++) {
      const p = y * bw + x;
      if (!m3[p]) { last = p; continue; }
      if (last >= 0) { vL[p] = last; dL[p] = x - (last % bw) + 0.5; }
    }
    last = -1;
    for (let x = bw - 1; x >= 0; x--) {
      const p = y * bw + x;
      if (!m3[p]) { last = p; continue; }
      if (last >= 0) { vR[p] = last; dR[p] = (last % bw) - x + 0.5; }
    }
  }

  const R = new Float32Array(n), G = new Float32Array(n), B = new Float32Array(n);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const p = y * bw + x;
      const si = ((y + y0) * W + (x0 + x)) * 4;
      if (!m3[p]) { R[p] = px[si]; G[p] = px[si + 1]; B[p] = px[si + 2]; continue; }
      let wsum = 0, sr = 0, sg = 0, sb = 0;
      const maxD = Math.max(10, bh * 1.1);
      const dd = [dU[p], dD[p], dL[p], dR[p]];
      const vv = [vU[p], vD[p], vL[p], vR[p]];
      for (let ci = 0; ci < 4; ci++) {
        const d = dd[ci];
        if (d > 1e8 || d > maxD) continue;
        const v = vv[ci];
        const wt = 1 / (d * d);
        const i = ((y0 + Math.floor(v / bw)) * W + (x0 + (v % bw))) * 4;
        sr += px[i] * wt; sg += px[i + 1] * wt; sb += px[i + 2] * wt;
        wsum += wt;
      }
      if (wsum <= 0) { R[p] = px[si]; G[p] = px[si + 1]; B[p] = px[si + 2]; }
      else { R[p] = sr / wsum; G[p] = sg / wsum; B[p] = sb / wsum; }
    }
  }

  let R2 = R.slice(), G2 = G.slice(), B2 = B.slice();
  for (let pass = 0; pass < 3; pass++) {
    const rn = R2.slice(), gn = G2.slice(), bn = B2.slice();
    for (let y = 1; y < bh - 1; y++) {
      for (let x = 1; x < bw - 1; x++) {
        const p = y * bw + x;
        if (!m3[p]) continue;
        let sr = 0, sg = 0, sb = 0, k = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const q = (y + dy) * bw + (x + dx);
            sr += R2[q]; sg += G2[q]; sb += B2[q]; k++;
          }
        }
        rn[p] = sr / k; gn[p] = sg / k; bn[p] = sb / k;
      }
    }
    R2 = rn; G2 = gn; B2 = bn;
  }

  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const p = y * bw + x;
      if (!m3[p]) continue;
      const i = ((y + y0) * W + (x0 + x)) * 4;
      px[i] = R2[p]; px[i + 1] = G2[p]; px[i + 2] = B2[p];
    }
  }
  return { marked, box: { x0, y0, x1, y1 } };
}

/* 解码：优先 sharp（原生，快），失败回退 jpeg-js */
async function decode(buf) {
  try {
    const r = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return { px: new Uint8Array(r.data), W: r.info.width, H: r.info.height };
  } catch (e) {
    const raw = jpeg.decode(buf, { useTArray: true, maxMemoryUsageInMB: 1024 });
    if (!raw || !raw.width) throw new Error('decode failed');
    return { px: new Uint8Array(raw.data.buffer, raw.data.byteOffset, raw.data.length), W: raw.width, H: raw.height };
  }
}

async function encode(px, W, H, quality) {
  try {
    return await sharp(Buffer.from(px.buffer, px.byteOffset, px.length), {
      raw: { width: W, height: H, channels: 4 },
    }).jpeg({ quality, chromaSubsampling: '4:2:0' }).toBuffer();
  } catch (e) {
    const out = jpeg.encode({ data: Buffer.from(px.buffer, px.byteOffset, px.length), width: W, height: H }, quality);
    return out.data;
  }
}

export async function repairImage(buf, maxW = 0, opts = {}) {
  const dec = await decode(buf);
  let px = dec.px, W = dec.W, H = dec.H;
  const srcW = W, srcH = H;
  const t0 = Date.now();

  /* 检测一律在原图上做：缩过之后水印笔画会被插值糊掉，阈值就不准了（实测同一张图能漏检）。 */
  const rawBoxes = opts.box ? [opts.box] : detectWatermark(px, W, H, opts);
  const detectMs = Date.now() - t0;

  /* 修补可以在「目标宽的 1.8 倍」的画布上做：水印还有 40~50px 高，镜像补齐看不出差别，
     像素却少 3-4 倍，预览档（w=xxx）耗时从 2.4s 掉到 0.5s 上下。下载档（maxW=0）仍按原分辨率。 */
  const preCap = maxW > 0 ? Math.round(maxW * 1.8) : 0;
  let boxes = rawBoxes;
  if (preCap > 0 && W > preCap) {
    const s = await sharp(Buffer.from(px.buffer, px.byteOffset, px.length), { raw: { width: W, height: H, channels: 4 } })
      .resize({ width: preCap, kernel: 'lanczos3' }).raw().toBuffer({ resolveWithObject: true });
    const k = s.info.width / W;
    px = new Uint8Array(s.data);
    W = s.info.width; H = s.info.height;
    boxes = rawBoxes.map((b) => ({
      ...b,
      x0: Math.round(b.x0 * k), x1: Math.round(b.x1 * k),
      y0: Math.round(b.y0 * k), y1: Math.round(b.y1 * k),
    }));
  }

  let marked = 0;
  const done = [];
  for (const b of boxes) {
    /* 角标框要按「字+光晕」再放宽一圈，再交给镜像修补：
       实测水印笔画外侧还有 6~10px 半透明白边，只按笔画框会留一圈白影子。 */
    /* 框收紧到「水印本体 + 一圈光晕」：老版本统一放宽 2.2%W / 1.4%H，改写面积白多三成，
       临近物体（鞋、衣角）容易被镜像复制。先按 0.9%W / 0.6%H 收紧，擦完再验框外 10px 有没有残留，
       有残留就自动按老尺寸重做一遍——面积最小化和「绝不留影」两头都要。 */
    const mkBox = (pxR, pyR) => (b.mode === 'corner-band' || b.mode === 'center-band')
      ? {
          ...b,
          noFeatherRight: b.mode === 'corner-band',
          x0: Math.max(0, b.x0 - Math.round(W * pxR)),
          x1: Math.min(W - 1, b.x1 + Math.round(W * pxR)),
          y0: Math.max(0, b.y0 - Math.round(H * pyR)),
          y1: Math.min(H - 1, b.y1 + Math.round(H * pyR)),
        }
      : b;
    const tight = mkBox(0.009, 0.006);
    /* 修补前先把框内像素留个底 */
    const bw0 = tight.x1 - tight.x0 + 1, bh0 = tight.y1 - tight.y0 + 1;
    const orig0 = new Uint8Array(bw0 * bh0 * 4);
    for (let y = 0; y < bh0; y++) {
      const src = ((tight.y0 + y) * W + tight.x0) * 4;
      orig0.set(px.subarray(src, src + bw0 * 4), y * bw0 * 4);
    }
    /* 先走 Telea 式距离优先补全：只补笔画，不复制任何画面内容 */
    let r = null;
    {
      const bw1 = tight.x1 - tight.x0 + 1, bh1 = tight.y1 - tight.y0 + 1;
      const snap = new Uint8Array(bw1 * bh1 * 4);
      for (let y = 0; y < bh1; y++) {
        const src = ((tight.y0 + y) * W + tight.x0) * 4;
        snap.set(px.subarray(src, src + bw1 * 4), y * bw1 * 4);
      }
      /* 只有当水印周围是「平的」（墙、天空、纯色底、浅渐变）才用补全；
         纹理背景（木板、碎石、毛发）上补全必然留一块糊斑，那种情况镜像反而更自然。 */
      let ringGrad = 0, ringN = 0, ringStd = 0, ringSum = 0, ringSum2 = 0;
      {
        const rx0 = Math.max(1, tight.x0 - 8), rx1 = Math.min(W - 2, tight.x1 + 8);
        const ry0 = Math.max(1, tight.y0 - 8), ry1 = Math.min(H - 2, tight.y1 + 8);
        for (let y = ry0; y <= ry1; y += 2) {
          for (let x = rx0; x <= rx1; x += 2) {
            if (y >= tight.y0 && y <= tight.y1 && x >= tight.x0 && x <= tight.x1) continue;
            const i = (y * W + x) * 4;
            const l0 = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
            const i1 = (y * W + x + 1) * 4, i2 = ((y + 1) * W + x) * 4;
            const l1 = 0.299 * px[i1] + 0.587 * px[i1 + 1] + 0.114 * px[i1 + 2];
            const l2 = 0.299 * px[i2] + 0.587 * px[i2 + 1] + 0.114 * px[i2 + 2];
            ringGrad += Math.abs(l1 - l0) + Math.abs(l2 - l0); ringN++;
            ringSum += l0; ringSum2 += l0 * l0;
          }
        }
        ringGrad = ringN ? ringGrad / ringN : 99;
        ringStd = ringN ? Math.sqrt(Math.max(0, ringSum2 / ringN - (ringSum / ringN) ** 2)) : 99;
      }
      const flatBg = ringGrad < 6.5 && ringStd < 11;
      const tp = flatBg ? teleaRepair(px, W, H, tight, opts) : null;
      if (opts.dbg) opts.dbg.push({ ring: +ringGrad.toFixed(1), rstd: +ringStd.toFixed(1) });
      if (tp) {
        /* 复检一：掩膜里还有没有亮得刺眼的白（光晕没吃干净） */
        let resid = 0, maskN = 0;
        for (let y = 0; y < bh1; y++) {
          for (let x = 0; x < bw1; x++) {
            if (!tp.mask[y * bw1 + x]) continue;
            maskN++;
            const i = ((tight.y0 + y) * W + tight.x0 + x) * 4;
            const l = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
            if (l > 200) {
              let ref = 0;
              for (let k2 = 2; k2 <= 9; k2++) {
                const ya = tight.y0 - k2; if (ya < 0) continue;
                const j2 = (ya * W + tight.x0 + x) * 4;
                ref += 0.299 * px[j2] + 0.587 * px[j2 + 1] + 0.114 * px[j2 + 2];
              }
              if (!ref) ref = 120;
              if (l > ref / 7 + 24) resid++;
            }
          }
        }
        /* 复检二：逐列均值不能出现高频竖条纹（上次的梳齿就是这里冒出来的） */
        let oc = 0, ocs = 0;
        const colMean = new Float32Array(bw1);
        const colHas = new Uint8Array(bw1);
        for (let x = 0; x < bw1; x++) {
          let s3 = 0, n3 = 0;
          for (let y = 0; y < bh1; y++) {
            if (!tp.mask[y * bw1 + x]) continue;
            const i = ((tight.y0 + y) * W + tight.x0 + x) * 4;
            s3 += 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]; n3++;
          }
          if (n3) { colMean[x] = s3 / n3; colHas[x] = 1; }
        }
        for (let x = 1; x < bw1 - 1; x++) {
          if (!colHas[x] || !colHas[x - 1] || !colHas[x + 1]) continue;
          oc += Math.abs(colMean[x - 1] - 2 * colMean[x] + colMean[x + 1]); ocs++;
        }
        const comb = ocs ? oc / ocs : 0;
        /* 补完之后框内如果反而更「花」（涂抹斑、糊字），说明这块底不干净，退回镜像 */
        let fsd = 0, fsdN = 0, fs = 0, fs2 = 0;
        for (let y = 0; y < bh1; y++) {
          for (let x = 0; x < bw1; x++) {
            const i = ((tight.y0 + y) * W + tight.x0 + x) * 4;
            const l = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
            fs += l; fs2 += l * l; fsdN++;
          }
        }
        fsd = fsdN ? Math.sqrt(Math.max(0, fs2 / fsdN - (fs / fsdN) ** 2)) : 0;
        /* 补全出来的面必须和框外底色一个水平：任何一块明显偏亮/偏暗（淡影、糊斑）都退回镜像 */
        const ringMean = ringN ? ringSum / ringN : 0;
        let dev = 0;
        for (let y = 0; y < bh1; y++) {
          for (let x = 0; x < bw1; x++) {
            const i = ((tight.y0 + y) * W + tight.x0 + x) * 4;
            const l = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
            const s0 = Math.abs(l - ringMean); if (s0 > dev) dev = s0;
          }
        }
        const okResid = resid <= Math.max(8, maskN * 0.12);
        const okComb = comb <= 16 && fsd <= Math.max(7, ringStd * 1.9) && dev <= 26;
        if (okResid && okComb) {
          r = { marked: tp.marked, box: tight, mode: 'telea' };
          if (opts.dbg) opts.dbg.push({ tl: +tp.maskRatio.toFixed(3), resid, comb: +comb.toFixed(2), fsd: +fsd.toFixed(1), dev: +dev.toFixed(0) });
        } else {
          for (let y = 0; y < bh1; y++) {
            const dst = ((tight.y0 + y) * W + tight.x0) * 4;
            px.set(snap.subarray(y * bw1 * 4, (y + 1) * bw1 * 4), dst);
          }
          if (opts.dbg) opts.dbg.push({ tlrej: +tp.maskRatio.toFixed(3), resid, comb: +comb.toFixed(2), fsd: +fsd.toFixed(1), dev: +dev.toFixed(0) });
        }
      }
    }
    if (!r) r = repairBox(px, W, H, tight);
    if (b.mode === 'corner-band' || b.mode === 'center-band') {
      const ring = 10;
      let risky = 0;
      const ry0 = Math.max(0, tight.y0 - ring), ry1 = Math.min(H - 1, tight.y1 + ring);
      const rx0 = Math.max(0, tight.x0 - ring), rx1 = Math.min(W - 1, tight.x1 + ring);
      for (let y = ry0; y <= ry1; y++) {
        const inY = y >= tight.y0 && y <= tight.y1;
        for (let x = rx0; x <= rx1; x++) {
          if (inY && x >= tight.x0 && x <= tight.x1) continue;
          const i = (y * W + x) * 4;
          const l = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
          const i2 = (y * W + Math.max(0, x - 14)) * 4;
          const i3 = (y * W + Math.min(W - 1, x + 14)) * 4;
          const ref = Math.min(0.299 * px[i2] + 0.587 * px[i2 + 1] + 0.114 * px[i2 + 2], 0.299 * px[i3] + 0.587 * px[i3 + 1] + 0.114 * px[i3 + 2]);
          if (l > 205 && l - ref > 34) risky++;
        }
      }
      if (risky > 60) r = repairBox(px, W, H, mkBox(0.022, 0.014));
    }
    if (opts.dbg) opts.dbg.push({ mode: r.mode || 'band', marked: r.marked || 0 });
    marked += r.marked || 0;
    /* 「复制重影」闸：镜像会把上方的图案（图标、衣角、猫狗）复制一条贴到底部，
       成图上一眼就能看出来。这里比较「修补后框内的边缘强度」和「框上方同样大小的一条」，
       明显更「花」就认定是复制出来的新内容，直接还原成原像素，宁可不修也不留重影。 */
    if (r.marked && r.mode !== 'telea') {
      const grad = (y0, x0, bw, bh) => {
        let g = 0, n = 0;
        for (let y = y0; y < y0 + bh - 1; y++) {
          for (let x = x0; x < x0 + bw - 1; x++) {
            const i = (y * W + x) * 4;
            const l0 = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
            const i1 = (y * W + x + 1) * 4, i2 = ((y + 1) * W + x) * 4;
            const l1 = 0.299 * px[i1] + 0.587 * px[i1 + 1] + 0.114 * px[i1 + 2];
            const l2 = 0.299 * px[i2] + 0.587 * px[i2 + 1] + 0.114 * px[i2 + 2];
            g += Math.abs(l1 - l0) + Math.abs(l2 - l0); n++;
          }
        }
        return n ? g / n : 0;
      };
      const gIn = grad(tight.y0, tight.x0, bw0, bh0);
      const upY = tight.y0 - bh0 - 3 >= 0 ? tight.y0 - bh0 - 3 : (tight.y0 + bh0 + 3 < H - bh0 ? tight.y0 + bh0 + 3 : -1);
      const gUp = upY >= 0 ? grad(upY, tight.x0, bw0, bh0) : gIn;
      if (gIn > Math.max(6, gUp * 2.2) && gIn - gUp > 4) {
        for (let y = 0; y < bh0; y++) {
          const dst = ((tight.y0 + y) * W + tight.x0) * 4;
          px.set(orig0.subarray(y * bw0 * 4, (y + 1) * bw0 * 4), dst);
        }
        if (opts.dbg) opts.dbg.push({ mode: 'skip-dup', gIn: +gIn.toFixed(1), gUp: +gUp.toFixed(1) });
        continue;
      }
    }
    if (r.marked) done.push({ box: r.box, mode: b.mode });
  }

  /* 无水印且不需要缩放 → 原字节直接返回（最快） */
  if (!marked && !(maxW > 0 && srcW > maxW)) {
    return { buf, stats: { w: srcW, h: srcH, srcW, srcH, marked: 0, boxes: [], detectMs, passthru: true } };
  }

  let data = px, ow = W, oh = H;
  if (maxW > 0 && W > maxW) {
    const s = await sharp(Buffer.from(px.buffer, px.byteOffset, px.length), { raw: { width: W, height: H, channels: 4 } })
      .resize({ width: maxW, kernel: 'lanczos3' }).raw().toBuffer({ resolveWithObject: true });
    data = new Uint8Array(s.data);
    ow = s.info.width; oh = s.info.height;
  }
  const out = await encode(data, ow, oh, ow < srcW ? 90 : 94);
  return { buf: out, stats: { w: ow, h: oh, srcW, srcH, marked, boxes: done, detectMs } };
}

/* 兼容旧调用名 */
export async function repairJpeg(buf, maxW = 0, opts = {}) {
  return repairImage(buf, maxW, opts);
}

export async function scaleJpeg(buf, maxW) {
  const meta = await sharp(buf).metadata();
  if (!meta.width || meta.width <= maxW) return null;
  return await sharp(buf).resize({ width: maxW, kernel: 'lanczos3' }).jpeg({ quality: 88 }).toBuffer();
}

function parseBox(s) {
  const p = String(s || '').split(',').map((v) => parseInt(v, 10));
  if (p.length !== 4 || p.some((v) => !isFinite(v))) return null;
  return { x0: Math.min(p[0], p[2]), y0: Math.min(p[1], p[3]), x1: Math.max(p[0], p[2]), y1: Math.max(p[1], p[3]) };
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); try { req.destroy(); } catch (e) {} return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-WM-W');
  if (req.method === 'OPTIONS') return res.status(204).end();

  const q = req.query || {};
  const started = Date.now();

  /* ---- 模式 A：直接上传 ---- */
  if (req.method === 'POST') {
    let body;
    try {
      body = await readBody(req, 20 * 1024 * 1024);
    } catch (e) {
      return res.status(413).json({ ok: false, error: '图片太大（上限 20MB），请先压缩或缩小' });
    }
    if (!body || body.length < 128) return res.status(400).json({ ok: false, error: '没有收到图片数据' });
    const wantW = Math.max(0, Math.min(3000, Number(req.headers['x-wm-w'] || q.w || 0) || 0));
    try {
      const r = await repairImage(body, wantW, { strict: q.strict === '1', box: parseBox(q.box) });
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-WM', r.stats.marked > 0 ? 'repaired' : 'clean');
      res.setHeader('X-WM-Marked', String(r.stats.marked));
      res.setHeader('X-WM-Ms', String(Date.now() - started));
      res.setHeader('X-WM-Mode', (r.stats.boxes[0] && r.stats.boxes[0].mode) || 'none');
      res.setHeader('X-WM-Build', BUILD);
      return res.status(200).end(r.buf);
    } catch (e) {
      return res.status(500).json({ ok: false, error: '处理失败：' + ((e && e.message) || e) });
    }
  }

  /* ---- 模式 B：给地址 ---- */
  const target = String(q.url || '').trim();
  if (!target) {
    return res.status(400).json({
      ok: false, build: BUILD,
      error: '用法：GET /api/wm?url=<图片地址>，或 POST 图片二进制到 /api/wm',
    });
  }
  let u;
  try { u = new URL(target); } catch (e) { return res.status(400).json({ ok: false, error: 'url 不是合法地址' }); }
  if (!/^https?:$/.test(u.protocol)) return res.status(400).json({ ok: false, error: '只支持 http/https' });
  if (privateHost(u.hostname)) return res.status(403).json({ ok: false, error: '不给取内网地址' });

  /* 只出 1080 宽时没必要下 4000px 的巨图：微博图床的 mw2000 变体同样带水印、
     位置比例一致，体积小一大截，取图 + 解码都快得多。 */
  const wantWEarly = Math.max(0, Math.min(3000, Number(q.w || 0) || 0));
  const isWeiboHost = /sinaimg\.cn$/i.test(u.hostname);
  let fetchUrl = target;
  if (isWeiboHost && wantWEarly > 0 && wantWEarly <= 1500) {
    fetchUrl = target.replace(/\/(large|orj1080|original|bmiddle|woriginal|oslarge|mw690)\//, '/mw2000/');
  }

  let upstream;
  try {
    const ref = refererFor(u.hostname);
    const headers = { 'User-Agent': UA, Accept: 'image/avif,image/webp,image/*,*/*;q=0.8' };
    if (ref) headers.Referer = ref;
    upstream = await fetch(fetchUrl, { headers, redirect: 'follow', signal: AbortSignal.timeout(20000) });
    if (!upstream.ok && fetchUrl !== target) {
      upstream = await fetch(target, { headers, redirect: 'follow', signal: AbortSignal.timeout(20000) });
    }
  } catch (e) {
    return res.status(502).json({ ok: false, error: '取原图失败：' + ((e && e.message) || e) });
  }
  if (!upstream.ok) return res.status(upstream.status).json({ ok: false, error: '原图返回 HTTP ' + upstream.status });

  const ctype = String(upstream.headers.get('content-type') || '').toLowerCase();
  const body = Buffer.from(await upstream.arrayBuffer());

  if (!/jpe?g/.test(ctype)) {
    res.setHeader('Content-Type', ctype || 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-WM', 'passthrough');
    return res.status(200).end(body);
  }

  const wantW = wantWEarly;
  const isWeibo = /(^|\.)sinaimg\.cn$/i.test(u.hostname) || /sinaimg|weibo/i.test(u.hostname);
  let out = null, stats = null;
  try {
    const r = await repairImage(body, wantW, {
      strict: q.strict === '1', box: parseBox(q.box),
      force: q.force === '0' ? false : isWeibo
    });
    stats = r.stats;
    out = r.buf;
  } catch (e) {
    return res.status(500).json({ ok: false, error: '修补失败：' + ((e && e.message) || e) });
  }

  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', stats.marked > 0 ? 'public, max-age=604800, immutable' : 'public, max-age=86400');
  res.setHeader('X-WM', stats.marked > 0 ? 'repaired' : 'clean');
  res.setHeader('X-WM-Marked', String(stats.marked));
  res.setHeader('X-WM-Ms', String(Date.now() - started));
  res.setHeader('X-WM-Mode', (stats.boxes[0] && stats.boxes[0].mode) || 'none');
  res.setHeader('X-WM-Build', BUILD);
  return res.status(200).end(out);
}
