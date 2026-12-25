/* 微博图片去水印（服务端版）：GET /api/wm?url=<图片地址>&w=<可选宽度>
 *
 * 事实：微博把「微博标识 + @昵称」直接烙进图片文件本身，large / original / orj1080 各档都带，
 * 换域名、加参数、换 UA 都拿不到干净图。所以只能对水印笔画所在像素做局部修补：
 * 图片尺寸、构图、水印区以外的像素一律不动（不裁切、不改尺寸）。
 *
 * 算法与前端 index.html 的 wmRepairDraw 完全一致（检测亮且中性色笔画 → 膨胀 → 最近邻填色 → 多轮平滑），
 * 这里只是把 canvas 换成 jpeg-js 的原始像素操作，所以两边结果一致。
 */
import jpeg from 'jpeg-js';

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

/* 与前端 wmRepairDraw 逐行等价：只动底部 9.8% 高度、右侧 90% 宽度那一块里的白色笔画像素 */
/* 面积平均缩放：缩小时比最近邻干净，纯 JS 几十毫秒级 */
function scaleBox(px, W, H, maxW) {
  const k = W / maxW;
  const ow = Math.max(1, Math.round(maxW));
  const oh = Math.max(1, Math.round(H / k));
  const out = new Uint8Array(ow * oh * 4);
  for (let y = 0; y < oh; y++) {
    const y0 = Math.floor(y * k), y1 = Math.min(H, Math.max(y0 + 1, Math.floor((y + 1) * k)));
    for (let x = 0; x < ow; x++) {
      const x0 = Math.floor(x * k), x1 = Math.min(W, Math.max(x0 + 1, Math.floor((x + 1) * k)));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        const row = yy * W * 4;
        for (let xx = x0; xx < x1; xx++) {
          const i = row + xx * 4;
          r += px[i]; g += px[i + 1]; b += px[i + 2]; a += px[i + 3]; n++;
        }
      }
      const o = (y * ow + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = a / n;
    }
  }
  return { data: out, width: ow, height: oh };
}

/* 没有水印可修时也要能瘦身：只解码 + 缩放 + 重编码 */
export function scaleJpeg(buf, maxW) {
  const raw = jpeg.decode(buf, { useTArray: true, maxMemoryUsageInMB: 1024 });
  if (!raw || !raw.width || raw.width <= maxW) return null;
  const s = scaleBox(raw.data, raw.width, raw.height, maxW);
  const out = jpeg.encode({ data: Buffer.from(s.data.buffer, s.data.byteOffset, s.data.length), width: s.width, height: s.height }, 88);
  return out.data;
}

export function repairJpeg(buf, maxW = 0) {
  const raw = jpeg.decode(buf, { useTArray: true, maxMemoryUsageInMB: 1024 });
  const W = raw.width, H = raw.height, px = raw.data;
  if (!W || !H || !px) throw new Error('decode failed');

  /* 微博水印只在右下角那一小块（@昵称 + 微博标识），区域收窄可避免把画面里其它白字/logo 当水印抹掉 */
  const y0 = Math.max(0, Math.floor(H * 0.925));
  const x0 = Math.floor(W * 0.55);
  const bw = W - x0, bh = H - y0;
  if (bw < 8 || bh < 8) return { buf: null, stats: { marked: 0 } };

  /* 把这块区域摘出来做独立计算，坐标互不干扰 */
  const area = new Uint8ClampedArray(bw * bh * 4);
  for (let y = 0; y < bh; y++) {
    const src = ((y0 + y) * W + x0) * 4;
    area.set(px.subarray(src, src + bw * 4), y * bw * 4);
  }

  const n = bw * bh;
  const lum = new Float32Array(n);
  for (let i = 0, p = 0; i < area.length; i += 4, p++) {
    lum[p] = 0.299 * area[i] + 0.587 * area[i + 1] + 0.114 * area[i + 2];
  }

  /* 强特征门限：微博水印一定带一块红色「微博」标识。这块区域里根本没有红块，
     就说明它是画面内容（白字标题、赞助商 logo），一律原样不动 —— 宁可漏修也不能糊内容。 */
  let redCnt = 0;
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const o = (y * bw + x) * 4;
      const r = area[o], g = area[o + 1], b = area[o + 2];
      if (r > 170 && g < 90 && b < 90 && r - g > 90) redCnt++;
    }
  }
  if (redCnt < 25 || redCnt > n * 0.06) {
    return { buf: null, stats: { marked: 0, skip: 'no-wm-red', red: redCnt } };
  }

  const mask = new Uint8Array(n);
  const R = 3;
  const nb = new Float32Array(8);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      const k = y * bw + x;
      const L = lum[k];
      if (L < 195) continue;                 // 水印是接近纯白的半透明笔画，灰白内容不动
      const o = k * 4;
      const r = area[o], g = area[o + 1], b = area[o + 2];
      const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
      if (mx - mn > 70) continue;
      let m = 0;
      if (x - R >= 0) {
        nb[m++] = lum[k - R];
        if (y - R >= 0) nb[m++] = lum[k - R * bw - R];
        if (y + R < bh) nb[m++] = lum[k + R * bw - R];
      }
      if (x + R < bw) {
        nb[m++] = lum[k + R];
        if (y - R >= 0) nb[m++] = lum[k - R * bw + R];
        if (y + R < bh) nb[m++] = lum[k + R * bw + R];
      }
      if (y - R >= 0) nb[m++] = lum[k - R * bw];
      if (y + R < bh) nb[m++] = lum[k + R * bw];
      if (m < 4) continue;
      /* 只认「细笔画」：左右两侧或上下两侧必须是暗的。
         白底图标/白色色块四周都是白的，这一步就能把它们整体排除掉。 */
      if (x >= 4 && x < bw - 4 && y >= 4 && y < bh - 4) {
        const thinH = lum[k - 4] < L - 25 && lum[k + 4] < L - 25;
        const thinV = lum[k - bw * 4] < L - 25 && lum[k + bw * 4] < L - 25;
        if (!thinH && !thinV) continue;
      } else continue;
      for (let a = 1; a < m; a++) {
        const v = nb[a];
        let j = a - 1;
        while (j >= 0 && nb[j] > v) { nb[j + 1] = nb[j]; j--; }
        nb[j + 1] = v;
      }
      if (L - nb[m >> 1] >= 32) mask[k] = 1;
    }
  }

  /* 这块区域整体就很亮 → 是白底图文/logo 之类的内容，不是照片上的水印，直接不动（宁可不动也不能糊内容） */
  let sumL = 0;
  for (let i = 0; i < n; i += 7) sumL += lum[i];
  const avgL = sumL / Math.ceil(n / 7);
  if (avgL > 175) return { buf: null, stats: { marked: 0, skip: 'bright-area', avgL: Math.round(avgL) } };

  let markedCount = 0;
  for (let i = 0; i < n; i++) if (mask[i]) markedCount++;
  if (!markedCount) return { buf: null, stats: { marked: 0 } };

  /* 膨胀 2 轮，吃掉抗锯齿的半透明边缘 */
  const grow = new Uint8Array(mask);
  for (let pass = 0; pass < 1; pass++) {
    const src = new Uint8Array(grow);
    for (let y2 = 1; y2 < bh - 1; y2++) {
      const row = y2 * bw;
      for (let x2 = 1; x2 < bw - 1; x2++) {
        const k2 = row + x2;
        if (!src[k2]) continue;
        grow[k2 - 1] = 1; grow[k2 + 1] = 1;
        grow[k2 - bw] = 1; grow[k2 + bw] = 1;
        grow[k2 - bw - 1] = 1; grow[k2 - bw + 1] = 1;
        grow[k2 + bw - 1] = 1; grow[k2 + bw + 1] = 1;
      }
    }
  }

  /* 最近邻填色：每个水印像素继承离它最近的干净像素 */
  const marked = [];
  const near = new Int32Array(n);
  const seen = new Uint8Array(n);
  const queue = new Int32Array(n);
  let qh = 0, qt = 0;
  for (let k = 0; k < n; k++) {
    if (grow[k]) { marked.push(k); continue; }
    near[k] = k; seen[k] = 1; queue[qt++] = k;
  }
  while (qh < qt) {
    const cur = queue[qh++];
    const cx = cur % bw, cy = (cur - cx) / bw;
    const s = near[cur], cq = s * 4, o2 = cur * 4;
    area[o2] = area[cq]; area[o2 + 1] = area[cq + 1]; area[o2 + 2] = area[cq + 2];
    if (cx > 0 && !seen[cur - 1]) { seen[cur - 1] = 1; near[cur - 1] = s; queue[qt++] = cur - 1; }
    if (cx < bw - 1 && !seen[cur + 1]) { seen[cur + 1] = 1; near[cur + 1] = s; queue[qt++] = cur + 1; }
    if (cy > 0 && !seen[cur - bw]) { seen[cur - bw] = 1; near[cur - bw] = s; queue[qt++] = cur - bw; }
    if (cy < bh - 1 && !seen[cur + bw]) { seen[cur + bw] = 1; near[cur + bw] = s; queue[qt++] = cur + bw; }
  }

  /* 多轮平滑，让补出来的色块和周边纹理接上 */
  for (let it = 0; it < 18; it++) {
    let drift = 0;
    for (let mi = 0; mi < marked.length; mi++) {
      const k = marked[mi];
      const x4 = k % bw;
      if (!x4 || x4 === bw - 1) continue;
      const y4 = (k - x4) / bw;
      if (!y4 || y4 === bh - 1) continue;
      const idx = [k - 1, k + 1, k - bw, k + bw, k - bw - 1, k - bw + 1, k + bw - 1, k + bw + 1];
      let sr = 0, sg = 0, sb = 0;
      for (const q of idx) { const q4 = q * 4; sr += area[q4]; sg += area[q4 + 1]; sb += area[q4 + 2]; }
      const nr = sr / 8, ng = sg / 8, nbb = sb / 8, oi = k * 4;
      drift += Math.abs(area[oi] - nr) + Math.abs(area[oi + 1] - ng) + Math.abs(area[oi + 2] - nbb);
      area[oi] = nr; area[oi + 1] = ng; area[oi + 2] = nbb;
    }
    if (drift / Math.max(1, marked.length) < 0.35) break;
  }

  /* 写回原图 */
  for (let y = 0; y < bh; y++) {
    const dst = ((y0 + y) * W + x0) * 4;
    px.set(area.subarray(y * bw * 4, y * bw * 4 + bw * 4), dst);
  }

  let bufOut = px, ow = W, oh = H;
  if (maxW > 0 && W > maxW) {
    const scaled = scaleBox(px, W, H, maxW);
    bufOut = scaled.data; ow = scaled.width; oh = scaled.height;
  }
  const out = jpeg.encode({ data: Buffer.from(bufOut.buffer, bufOut.byteOffset, bufOut.length), width: ow, height: oh }, ow < W ? 88 : 92);
  return { buf: out.data, stats: { marked: markedCount, w: ow, h: oh, srcW: W } };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') return res.status(204).end();

  const q = req.query || {};
  const target = String(q.url || '').trim();
  if (!target) return res.status(400).json({ ok: false, error: '传 url：图片地址' });

  let u;
  try { u = new URL(target); } catch (e) { return res.status(400).json({ ok: false, error: 'url 不是合法地址' }); }
  if (!/^https?:$/.test(u.protocol)) return res.status(400).json({ ok: false, error: '只支持 http/https' });
  if (privateHost(u.hostname)) return res.status(403).json({ ok: false, error: '不给取内网地址' });

  const started = Date.now();
  let upstream;
  try {
    const ref = refererFor(u.hostname);
    const headers = { 'User-Agent': UA, Accept: 'image/avif,image/webp,image/*,*/*;q=0.8' };
    if (ref) headers.Referer = ref;
    upstream = await fetch(target, { headers, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  } catch (e) {
    return res.status(502).json({ ok: false, error: '取原图失败：' + ((e && e.message) || e) });
  }
  if (!upstream.ok) return res.status(upstream.status).json({ ok: false, error: '原图返回 HTTP ' + upstream.status });

  const ctype = String(upstream.headers.get('content-type') || '').toLowerCase();
  const body = Buffer.from(await upstream.arrayBuffer());

  /* 只处理 JPEG；别的格式（png/gif/webp）原样透传并说明没修，前端会自己用浏览器算法补 */
  if (!/jpe?g/.test(ctype)) {
    res.setHeader('Content-Type', ctype || 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-WM', 'passthrough');
    return res.status(200).end(body);
  }

  const wantW = Math.max(0, Math.min(2400, Number(q.w || 0) || 0));
  let out = null, stats = null;
  try {
    const t = Date.now();
    const r = repairJpeg(body, wantW);
    stats = Object.assign({ decodeMs: t - Date.now() }, r.stats);
    out = r.buf;
  } catch (e) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.status(500).json({ ok: false, error: '修补失败：' + ((e && e.message) || e) });
  }

  let scaledOnly = false;
  if (!out && wantW > 0) {
    try { const sc = scaleJpeg(body, wantW); if (sc) { out = sc; scaledOnly = true; } } catch (e) { /* 缩放失败就发原图 */ }
  }

  res.setHeader('Content-Type', 'image/jpeg');
  /* 修补是确定性的：同一张图永远同一结果，放心让边缘和浏览器长时间缓存 */
  res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
  res.setHeader('X-WM', !out ? 'clean' : (scaledOnly ? 'scaled' : 'repaired'));
  res.setHeader('X-WM-Marked', String((stats && stats.marked) || 0));
  res.setHeader('X-WM-Ms', String(Date.now() - started));
  if (!out) return res.status(200).end(body);
  return res.status(200).end(out);
}
