/* B站 高画质解析 / 登录态校验（跑在 Vercel 出口）
 *
 * 为什么需要这个端点：Cloudflare Workers 的出口 IP 被 B 站风控拉黑，任何
 * api.bilibili.com 请求都直接 412 request was banned —— 所以「带用户登录态去拿
 * 1080P+/4K 直链」这件事在 Worker 里做不到，只能挪到 Vercel 出口来做。
 *
 * 用法：
 *   GET /api/bili?probe=1&cookie=<用户 Cookie>      → 只校验登录态
 *   GET /api/bili?url=<B站链接或BV号>&cookie=<cookie> → 解析并返回最高画质直链
 *
 * 安全：cookie 只在内存里用一次，不落盘、不进日志、不回显。
 */
import crypto from 'crypto';

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/* B站 wbi 签名的固定乱序表 */
const WBI_TAB = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52];

const QL = {
  127: '8K', 126: '杜比视界', 125: 'HDR', 120: '4K', 116: '1080P60',
  112: '1080P+', 80: '1080P', 74: '720P60', 64: '720P', 32: '480P', 16: '360P'
};
const QN_DESCEND = [127, 126, 125, 120, 116, 112, 80, 74, 64, 32];

function md5hex(s) {
  return crypto.createHash('md5').update(s, 'utf8').digest('hex');
}

function cleanCookie(v) {
  const s = String(v || '').replace(/[\r\n\t]/g, ' ').trim();
  if (!s || s.length > 2000) return '';
  return /^[A-Za-z0-9_.%=\-;,: ]+$/.test(s) ? s : '';
}

/* 从任意 B站 链接里认出 bvid / aid */
function pickIds(s0) {
  const s = String(s0 || '');
  let bvid = '';
  const bm = s.match(/(BV[0-9A-Za-z]{10})/);
  if (bm) bvid = bm[1];
  let aid = '';
  const am = s.match(/[?&]aid=(\d+)/) || s.match(/\/av(\d+)/i);
  if (am) aid = am[1];
  return { bvid, aid };
}

function biliHeaders(cookie, extra) {
  const h = {
    'User-Agent': DESKTOP_UA,
    Referer: 'https://www.bilibili.com/',
    Origin: 'https://www.bilibili.com',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9'
  };
  if (cookie) h.Cookie = cookie;
  return Object.assign(h, extra || {});
}

/* 匿名设备指纹：没有它，B站 会把请求当爬虫（有用户 Cookie 时也要带上） */
async function anonCookie() {
  const parts = [];
  try {
    const r = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
      headers: biliHeaders(''),
      signal: AbortSignal.timeout(8000)
    });
    const j = await r.json();
    if (j && j.code === 0 && j.data) {
      if (j.data.b_3) parts.push('buvid3=' + j.data.b_3);
      if (j.data.b_4) parts.push('buvid4=' + j.data.b_4);
    }
  } catch (e) { /* 拿不到就空着 */ }
  if (!parts.length) {
    const rnd = crypto.randomUUID().toUpperCase();
    parts.push('buvid3=' + rnd + 'infoc');
  }
  return parts.join('; ');
}

async function wbiKey(navData) {
  const img = (navData && navData.wbi_img && navData.wbi_img.img_url) || '';
  const sub = (navData && navData.wbi_img && navData.wbi_img.sub_url) || '';
  const f = (u) => String(u).split('/').pop().split('.')[0];
  const raw = f(img) + f(sub);
  if (raw.length < 32) return '';
  return WBI_TAB.map((i) => raw[i] || '').join('').slice(0, 32);
}

function signed(params, mixin) {
  const p = Object.assign({}, params, { wts: Math.floor(Date.now() / 1000) });
  const q = Object.keys(p).sort()
    .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(String(p[k]).replace(/[!'()*]/g, '')))
    .join('&');
  return q + '&w_rid=' + md5hex(q + mixin);
}

/* 从 playurl 的 dash/durl 里挑最高画质 */
function pickPlay(j) {
  const d = (j && j.data) || {};
  const out = { video: '', audio: '', qn: 0, accept: d.accept_quality || [], desc: d.accept_description || [] };
  if (Array.isArray(d.dash) && d.dash.video && d.dash.video.length) {
    const vs = d.dash.video.slice();
    vs.sort((a, b) => (b.id - a.id) || ((b.bandwidth || 0) - (a.bandwidth || 0)));
    const v = vs[0];
    out.video = v.baseUrl || v.base_url || '';
    out.qn = v.id || 0;
    const as = (d.dash.audio || []).slice().sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
    if (as.length) out.audio = as[0].baseUrl || as[0].base_url || '';
    /* 有杜比/无损音轨时优先，仍是最高码率那个 */
    const fl = (d.dash.flac && d.dash.flac.audio) || null;
    if (fl && (fl.baseUrl || fl.base_url)) out.audio = fl.baseUrl || fl.base_url;
  } else if (Array.isArray(d.durl) && d.durl.length) {
    out.video = d.durl[0].url || '';
    out.qn = d.quality || 0;
  }
  return out;
}

export default async function handler(req, res) {
  let stage = 'init';
  try {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-onira-bili, Cookie');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();

  const t0 = Date.now();
  const userCookie = cleanCookie(req.query.cookie || '');
  const probeOnly = String(req.query.probe || '') === '1';

  stage = 'anon';
  const anon = await anonCookie();
  const ck = userCookie ? (anon ? anon + '; ' + userCookie : userCookie) : anon;

  /* 1) nav：一次请求同时拿到「是否登录」「昵称」「可用最高画质」「wbi 密钥」 */
  stage = 'nav';
  let nav = null, navErr = '';
  try {
    const r = await fetch('https://api.bilibili.com/x/web-interface/nav', {
      headers: biliHeaders(ck),
      signal: AbortSignal.timeout(9000)
    });
    if (r.ok) nav = await r.json();
    else navErr = 'http ' + r.status;
  } catch (e) {
    navErr = String((e && e.message) || e);
  }
  if (!nav) {
    return res.status(502).json({ ok: false, error: 'nav-fail: ' + navErr, egress: 'vercel' });
  }
  const nd = nav.data || {};
  const isLogin = !!nd.isLogin;
  const vip = nd.vipStatus === 1 || (nd.vip && nd.vip.status === 1);
  /* 未登录时官方上限 1080P（实际 dash 只给 480P），登录后按大会员给 4K */
  const maxQn = isLogin ? (vip ? 127 : 120) : 64;
  const auth = {
    ok: true,
    egress: 'vercel',
    isLogin,
    uname: nd.uname || '',
    mid: nd.mid || 0,
    level: (nd.level_info && nd.level_info.current_level) || 0,
    vip: !!vip,
    maxQn,
    maxLabel: QL[maxQn] || ''
  };
  if (probeOnly) return res.status(200).json(Object.assign(auth, { ms: Date.now() - t0 }));

  /* 2) 解析 */
  stage = 'ids';
  const ids = pickIds(req.query.url || req.query.id || '');
  if (!ids.bvid && !ids.aid) return res.status(400).json({ ok: false, error: 'need bvid/aid', auth });

  stage = 'wbi';
  const mixin = await wbiKey(nd);
  if (!mixin) return res.status(502).json({ ok: false, error: 'wbi-key-missing', auth });

  const idParams = ids.bvid ? { bvid: ids.bvid } : { aid: ids.aid };
  stage = 'view';
  let view = null;
  try {
    const r = await fetch('https://api.bilibili.com/x/web-interface/wbi/view?' + signed(idParams, mixin), {
      headers: biliHeaders(ck),
      signal: AbortSignal.timeout(9000)
    });
    view = await r.json();
  } catch (e) { /* 下面统一报错 */ }
  if (!view || view.code !== 0) {
    return res.status(502).json({ ok: false, error: 'view-fail: ' + ((view && view.message) || 'network'), auth, code: view && view.code });
  }
  const vd = view.data || {};
  const pages = vd.pages || [];
  const cid = (pages[0] && pages[0].cid) || vd.cid || 0;

  /* 3) playurl：从最高档往下试，登录后第一档通常就中 */
  stage = 'playurl';
  const order = isLogin ? QN_DESCEND : [64, 32, 16];
  let best = { video: '', audio: '', qn: 0, accept: [], desc: [] };
  let lastMsg = '';
  for (const qn of order) {
    try {
      const qs = signed(Object.assign({ cid }, idParams, { qn, fnval: 4048, fnver: 0, fourk: 1 }), mixin);
      const r = await fetch('https://api.bilibili.com/x/player/wbi/playurl?' + qs, {
        headers: biliHeaders(ck),
        signal: AbortSignal.timeout(12000)
      });
      const j = await r.json();
      if (j && j.code === 0) {
        const got = pickPlay(j);
        if (got.video) { best = got; break; }
        lastMsg = 'empty-' + qn;
      } else {
        lastMsg = (j && j.message) || ('code ' + (j && j.code));
      }
    } catch (e) { lastMsg = String((e && e.message) || e); }
  }
  if (!best.video) {
    return res.status(502).json({ ok: false, error: 'playurl-fail: ' + lastMsg, auth });
  }

  return res.status(200).json({
    ok: true,
    platform: 'bilibili',
    bvid: ids.bvid || vd.bvid || '',
    aid: vd.aid || ids.aid || '',
    cid,
    title: vd.title || '',
    cover: vd.pic || '',
    author: (vd.owner && vd.owner.name) || '',
    duration: vd.duration || 0,
    quality: best.qn,
    qualityLabel: QL[best.qn] || '',
    video: best.video,
    audio: best.audio,
    accept: best.accept,
    auth,
    ms: Date.now() - t0
  });
  } catch (e) {
    /* 任何意外都回 200 + 明确的阶段信息，避免 Vercel 直接给个 502 空壳 */
    try {
      return res.status(200).json({ ok: false, stage, error: String((e && e.message) || e).slice(0, 300) });
    } catch (e2) { return res.end('fatal'); }
  }
}
