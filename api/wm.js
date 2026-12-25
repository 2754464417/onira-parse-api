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

export const BUILD = 'wm-20261225-34';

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
    /* 微博图床的图并不总是带水印（明星/官号发的原片就是干净的）。
       水印是白色字，所以先看这条带里到底有没有「近白像素」：
       红毯、黑幕布、纯色场景几乎没有 → 直接放过，别把好图翻出一片倒影。
       有白字（或大面积白背景）才换——白背景换掉也无痕迹。 */
    /* 超长竖图（高/宽 > 1.9，常见于多图拼接长条、插画连载）：微博不按普通图集贴那条底部水印，
       而且这类画面底部常有成片白色（浪花、雪、浅色墙面），任何「有没有白字」的统计都会被带偏，
       替换只会把好画面翻出一片重复。这类图直接不碰。 */
    if (H / W > 1.9) return [];

    /* 水印只有两种摆法：多图图集是底部居中（约 0.30~0.70）；单图/长文/视频封面是右对齐贴右边距
       （右端≈1.0，长度随昵称变：@魔光老徐 0.76~1.0、@一杯茶颜坐一天 0.66~1.0）。
       不用重心猜——白底截图会把重心拉回中间，水印就留在框外。改成中段、右段各查一次，有白字就各修各的。 */
    const BY0 = Math.floor(H * 0.885);
    let ml = 0, mnl = 0, mr = 0, mnr = 0;
    let pkL = -1, pkR = -1, bcL = -1, bcR = -1;
    const wy = Math.max(1, Math.round(H * 0.0015));
    const xl0 = FX0, xl1 = Math.floor(W * 0.60);
    const xr0 = Math.floor(W * 0.62), xr1 = Math.floor(W * 0.998);
    let cl = 0, cr = 0;
    for (let y = FY0; y < FY1; y += wy) {
      for (let x = 0; x < W; x += 4) {
        const i = (y * W + x) * 4;
        const r = px[i], g = px[i + 1], b = px[i + 2];
        const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
        const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
        const white = mx > 196 && mx - mn < 40;
        if (x >= xl0 && x < xl1) { mnl++; if (white) { ml++; cl++; } }
        else if (x >= xr0 && x < xr1) { mnr++; if (white) { mr++; cr++; } }
      }
      if (cl > bcL) { bcL = cl; pkL = y; }
      if (cr > bcR) { bcR = cr; pkR = y; }
      cl = 0; cr = 0;
    }
    const wpl = mnl ? ml / mnl : 0, wpr = mnr ? mr / mnr : 0;
    /* 白像素还得「扎堆在一两条横排上」才算字。衣服织物、白墙、雪地虽然也白，但纵向摊得很开，
       y 标准差大，这时别动——否则整片底边会被翻出一层重复纹理。 */
    /* 框顶别死压 0.885H：有的水印贴得很底（0.955 才起笔），照 0.885 擦会把上方正文（姓名、字幕）
       一起镜像翻出来。改成从实测白字的第一行往上留 1% 高起框，只罩住字本身。 */
    /* 用白像素最密的那一行当水印的中线，往上留 2% 高起框：水印字高约 2.5~3%H，
       这样框只罩住字本身，不会连上方正文（姓名、字幕）一起镜像翻出来。 */
    /* 白底/浅底（白墙、白纸、白衣服）里没有「白字更亮」这回事，峰值行会被背景带跑，
       这种直接按微博一贯的贴底位置取 0.94H；只有深色背景上白字够亮时，才用峰值行往上留 2%。 */
    const topOf = (t, wpv) => {
      if (wpv > 0.15 || t < 0) return Math.floor(H * 0.92);
      /* 峰值行只是字最密的那一行，水印整条比它高得多：往上留 5%H 才盖得住整串字，
         留 2% 会只剩下半截、上半截被镜像翻回去，看起来像「没去掉」。 */
      return Math.floor(H * 0.885);
    };
    /* 既然替换只动「比上方更亮的那层白字笔画」，背景和正文都不会被碰，那左右两段可以都修，
       阈值也可以放低——多修一段的代价只是一点点纹理被抹平，不会翻出重复。 */
    const boxes = [];
    if (wpl > 0.0025) boxes.push({ x0: FX0, y0: BY0, x1: FX1, y1: FY1, score: 99, n: 99, mode: 'forced-band' });
    if (wpr > 0.0025) boxes.push({ x0: Math.floor(W * 0.60), y0: BY0, x1: W - 1, y1: H - 1, score: 99, n: 99, mode: 'forced-corner' });
    if (o.dbg) o.dbg.push({ forced: true, wpl: +wpl.toFixed(4), wpr: +wpr.toFixed(4), boxes: boxes.map(b => b.mode).join('|') });
    return boxes;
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
    /* 关键判据：水印是「压在画面上的一层亮字」，同一个 x 往上移 4%H 就是它背后的画面。
       只有「比上方那块更亮 + 接近中性白」的像素才当笔画替换；纸面、衣服、桌面上的
       深色正文都比参考暗，天然排除。这样浅底上的白字也能挑出来，而正文不会被翻一份。 */
    const refDy = Math.max(4, Math.round(H * 0.04));
    /* 两遍走：先把「该换的笔画」在原始像素上标出来，再统一替换。
       边扫边换会让后面的行把刚换亮的像素当参考，越往下越判不出来（实测右侧会剩一截字）。 */
    const mk = new Uint8Array(bw * bh);
    for (let y = y0; y <= y1; y++) {
      const ry = Math.max(0, y - refDy);
      for (let x = 0; x < bw; x++) {
        const di = (y * W + x0 + x) * 4, ri = (ry * W + x0 + x) * 4;
        const r = px[di], g = px[di + 1], b = px[di + 2];
        const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
        const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
        if (mx < 145 || mx - mn > 52) continue;
        const lr = (px[ri] + px[ri + 1] + px[ri + 2]) / 3;
        const lc = (r + g + b) / 3;
        if (lc - lr < 10) continue;
        mk[(y - y0) * bw + x] = 1;
      }
    }
    for (let y = y0; y <= y1; y++) {
      const sy = Math.max(0, 2 * y0 - 1 - y);
      for (let x = 0; x < bw; x++) {
        if (!mk[(y - y0) * bw + x]) continue;
        const di = (y * W + x0 + x) * 4, si = (sy * W + x0 + x) * 4;
        px[di] = px[si]; px[di + 1] = px[si + 1]; px[di + 2] = px[si + 2]; px[di + 3] = px[si + 3];
      }
    }
    /* 上沿羽化（接缝不硬） */
    const fe = Math.min(Math.max(5, Math.round(bh * 0.10)), bh);
    for (let i = 0; i < fe; i++) {
      const y = y0 + i, a = (i + 1) / (fe + 1);
      for (let x = 0; x < bw; x++) {
        const di = (y * W + x0 + x) * 4, oi = ((y - y0) * bw + x) * 4;
        px[di] = Math.round(px[di] * a + orig[oi] * (1 - a));
        px[di + 1] = Math.round(px[di + 1] * a + orig[oi + 1] * (1 - a));
        px[di + 2] = Math.round(px[di + 2] * a + orig[oi + 2] * (1 - a));
      }
    }
    /* 左右边缘羽化：框的左右两侧本来就是干净画面，混回去把竖直接缝化掉 */
    const feX = (box.mode === 'forced-corner' || box.mode === 'forced-wide') ? 0 : Math.max(4, Math.min(Math.round(bw * 0.10), Math.round(bw * 0.5)));
    for (let x = 0; x < feX; x++) {
      const a = (x + 1) / (feX + 1);
      for (let y = fe - 0; y < bh; y++) {
        const di = ((y0 + y) * W + x0 + x) * 4, oi = (y * bw + x) * 4;
        px[di] = Math.round(px[di] * a + orig[oi] * (1 - a));
        px[di + 1] = Math.round(px[di + 1] * a + orig[oi + 1] * (1 - a));
        px[di + 2] = Math.round(px[di + 2] * a + orig[oi + 2] * (1 - a));
      }
      /* 右侧不羽化：右对齐水印的右端就贴着右边距，把 orig（含水印）混回去等于把最后一个字原样贴回画面，
         实测「@一杯茶颜坐一天」的「天」一直糊在右下角就是这个原因。贴边处本来也没有接缝要化。 */
    }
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
    const r = repairBox(px, W, H, b);
    marked += r.marked || 0;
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
