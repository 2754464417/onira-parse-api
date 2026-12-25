/* B站 解析（跑在 Vercel 出口）
 *
 * 为什么必须在这里做：Cloudflare Workers 的出口 IP 被 B站 风控全面拉黑，
 * api.bilibili.com / .cn / app 一律 412 request was banned。所以「带用户 Cookie
 * 去换 1080P+/4K 直链」只能交给不被封的 Vercel 出口。
 *
 * 未登录时官方只肯给 480P（dash 里只有 32/16 两档），所以没 Cookie 时不走这里。
 */
import crypto from 'crypto';

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const WBI_TAB = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52];

export const QL = {
  127: '8K', 126: '杜比视界', 125: 'HDR', 120: '4K', 116: '1080P60',
  112: '1080P+', 80: '1080P', 74: '720P60', 64: '720P', 32: '480P', 16: '360P'
};
const QN_DESCEND = [127, 126, 125, 120, 116, 112, 80, 74, 64, 32];

function md5hex(s) {
  return crypto.createHash('md5').update(s, 'utf8').digest('hex');
}

export function cleanBiliCookie(v) {
  const s = String(v || '').replace(/[\r\n\t]/g, ' ').trim();
  if (!s || s.length > 2000) return '';
  return /^[A-Za-z0-9_.%=\-;,: ]+$/.test(s) ? s : '';
}

function pickIds(s0) {
  const s = String(s0 || '');
  const bm = s.match(/(BV[0-9A-Za-z]{10})/);
  let aid = '';
  const am = s.match(/[?&]aid=(\d+)/) || s.match(/\/av(\d+)/i);
  if (am) aid = am[1];
  return { bvid: bm ? bm[1] : '', aid };
}

export function hdrs(cookie) {
  const h = {
    'User-Agent': DESKTOP_UA,
    Referer: 'https://www.bilibili.com/',
    Origin: 'https://www.bilibili.com',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9'
  };
  if (cookie) h.Cookie = cookie;
  return h;
}

async function anonCookie() {
  const parts = [];
  try {
    const r = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
      headers: hdrs(''),
      signal: AbortSignal.timeout(6000)
    });
    const j = await r.json();
    if (j && j.code === 0 && j.data) {
      if (j.data.b_3) parts.push('buvid3=' + j.data.b_3);
      if (j.data.b_4) parts.push('buvid4=' + j.data.b_4);
    }
  } catch (e) { /* 拿不到就用随机指纹 */ }
  if (!parts.length) parts.push('buvid3=' + crypto.randomUUID().toUpperCase() + 'infoc');
  return parts.join('; ');
}

export function wbiKey(nd) {
  const img = (nd && nd.wbi_img && nd.wbi_img.img_url) || '';
  const sub = (nd && nd.wbi_img && nd.wbi_img.sub_url) || '';
  const f = (u) => String(u).split('/').pop().split('.')[0];
  const raw = f(img) + f(sub);
  if (raw.length < 32) return '';
  return WBI_TAB.map((i) => raw[i] || '').join('').slice(0, 32);
}

export function signed(params, mixin) {
  const p = Object.assign({}, params, { wts: Math.floor(Date.now() / 1000) });
  const q = Object.keys(p).sort()
    .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(String(p[k]).replace(/[!'()*]/g, '')))
    .join('&');
  return q + '&w_rid=' + md5hex(q + mixin);
}

export function pickPlay(j) {
  const d = (j && j.data) || {};
  const out = { video: '', audio: '', qn: 0, accept: d.accept_quality || [], desc: d.accept_description || [] };
  if (Array.isArray(d.dash) && d.dash.video && d.dash.video.length) {
    const vs = d.dash.video.slice().sort((a, b) => (b.id - a.id) || ((b.bandwidth || 0) - (a.bandwidth || 0)));
    const v = vs[0];
    out.video = v.baseUrl || v.base_url || '';
    out.qn = v.id || 0;
    const as = (d.dash.audio || []).slice().sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
    if (as.length) out.audio = as[0].baseUrl || as[0].base_url || '';
    const fl = d.dash.flac && d.dash.flac.audio;
    if (fl && (fl.baseUrl || fl.base_url)) out.audio = fl.baseUrl || fl.base_url;
  } else if (Array.isArray(d.durl) && d.durl.length) {
    out.video = d.durl[0].url || '';
    out.qn = d.quality || 0;
  }
  return out;
}

export function mmss(sec) {
  const n = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(n / 60);
  const s = n % 60;
  return m + ':' + (s < 10 ? '0' : '') + s;
}

export function bigNum(n) {
  const v = Number(n) || 0;
  if (v >= 100000000) return (v / 100000000).toFixed(1).replace(/\.0$/, '') + '亿';
  if (v >= 10000) return (v / 10000).toFixed(1).replace(/\.0$/, '') + '万';
  return String(v);
}

export function localTime(ts) {
  const t = Number(ts) || 0;
  if (!t) return '';
  const d = new Date((t + 8 * 3600) * 1000);
  return d.toISOString().slice(0, 10);
}

export async function navOf(cookie) {
  const anon = await anonCookie();
  const ck = cookie ? (anon ? anon + '; ' + cookie : cookie) : anon;
  const r = await fetch('https://api.bilibili.com/x/web-interface/nav', {
    headers: hdrs(ck),
    signal: AbortSignal.timeout(8000)
  });
  if (!r.ok) throw new Error('nav http ' + r.status);
  const j = await r.json();
  const nd = (j && j.data) || {};
  const vip = nd.vipStatus === 1 || (nd.vip && nd.vip.status === 1);
  return {
    nd,
    ck,
    isLogin: !!nd.isLogin,
    vip: !!vip,
    maxQn: nd.isLogin ? (vip ? 127 : 120) : 64,
    uname: nd.uname || '',
    mid: nd.mid || 0,
    level: (nd.level_info && nd.level_info.current_level) || 0
  };
}

/* 登录态校验：只回账号与上限，不回任何 Cookie 内容 */
export async function biliAuth(userCookie) {
  const ck0 = cleanBiliCookie(userCookie);
  if (!ck0) return { ok: true, isLogin: false, reason: 'no-cookie' };
  try {
    const a = await navOf(ck0);
    if (!a.isLogin) return { ok: true, isLogin: false, reason: 'not-login' };
    return {
      ok: true,
      isLogin: true,
      uname: a.uname,
      mid: a.mid,
      level: a.level,
      vip: a.vip,
      maxQn: a.maxQn,
      maxLabel: QL[a.maxQn] || ''
    };
  } catch (e) {
    return { ok: false, isLogin: false, reason: String((e && e.message) || e).slice(0, 160) };
  }
}

/* 解析：有 Cookie 就按登录上限逐档要，命中最高的那一档 */
export async function biliParse(raw, userCookie) {
  const t0 = Date.now();
  const ck0 = cleanBiliCookie(userCookie);
  if (!ck0) throw new Error('B站 高画质需要登录态 Cookie（未登录官方只给 480P）');

  const a = await navOf(ck0);
  if (!a.isLogin) throw new Error('这段 B站 Cookie 没登录上（可能已过期），重新复制一次');

  const ids = pickIds(raw);
  if (!ids.bvid && !ids.aid) throw new Error('没认出 B站 的视频号（要 BV 号或 av 号）');

  const mixin = wbiKey(a.nd);
  if (!mixin) throw new Error('B站 wbi 密钥没拿到');

  const idParams = ids.bvid ? { bvid: ids.bvid } : { aid: ids.aid };
  let view = null;
  try {
    const r = await fetch('https://api.bilibili.com/x/web-interface/wbi/view?' + signed(idParams, mixin), {
      headers: hdrs(a.ck),
      signal: AbortSignal.timeout(9000)
    });
    view = await r.json();
  } catch (e) { /* 下面统一报错 */ }
  if (!view || view.code !== 0) {
    throw new Error('B站 取视频信息失败：' + ((view && view.message) || 'network'));
  }
  const vd = view.data || {};
  const pages = vd.pages || [];
  const cid = (pages[0] && pages[0].cid) || vd.cid || 0;
  if (!cid) throw new Error('B站 没取到 cid');

  const order = a.isLogin ? QN_DESCEND : [64, 32, 16];
  let best = { video: '', audio: '', qn: 0, accept: [], desc: [] };
  let lastMsg = '';
  for (const qn of order) {
    try {
      const qs = signed(Object.assign({ cid }, idParams, { qn, fnval: 4048, fnver: 0, fourk: 1 }), mixin);
      const r = await fetch('https://api.bilibili.com/x/player/wbi/playurl?' + qs, {
        headers: hdrs(a.ck),
        signal: AbortSignal.timeout(11000)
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
  if (!best.video) throw new Error('B站 取直链失败：' + lastMsg);

  const idStr = vd.bvid || ids.bvid || (ids.aid ? 'av' + ids.aid : '');
  const src = 'https://www.bilibili.com/video/' + idStr;
  return {
    platform: 'bilibili',
    platformName: '哔哩哔哩',
    id: idStr,
    title: vd.title || ('哔哩哔哩视频 ' + idStr),
    author: (vd.owner && vd.owner.name) || '未知作者',
    authorId: (vd.owner && vd.owner.mid) || '',
    authorUrl: (vd.owner && vd.owner.mid) ? 'https://space.bilibili.com/' + vd.owner.mid : '',
    avatar: (vd.owner && vd.owner.face) || '',
    type: '视频',
    duration: mmss(vd.duration),
    like: bigNum(vd.stat && vd.stat.like),
    comment: bigNum(vd.stat && vd.stat.reply),
    share: bigNum(vd.stat && vd.stat.share),
    collect: bigNum(vd.stat && vd.stat.favorite),
    publishTime: localTime(vd.pubdate),
    tags: [],
    videoUrl: best.video,
    musicUrl: best.audio || '',
    quality: best.qn,
    qualityLabel: QL[best.qn] || '',
    qualities: [{ label: QL[best.qn] || '原画', url: best.video, size: '' }],
    images: [],
    cover: vd.pic || '',
    sourceUrl: src,
    desc: vd.desc || '',
    size: '',
    meta: {
      strategy: 'bilibili-login',
      login: true,
      uname: a.uname,
      vip: a.vip,
      ms: Date.now() - t0
    }
  };
}

/* 诊断用：不带任何用户 Cookie，只验证「Vercel 出口能否走通 nav → view → 签名 playurl」。
   官方未登录上限 480P，能拿到 dash 就说明签名、出口、参数全对，剩下只是登录身份的事。 */
export async function biliPlayTest(raw) {
  const t0 = Date.now();
  const steps = [];
  const a = await navOf('');
  steps.push({ step: 'nav', isLogin: a.isLogin, hasWbi: !!(a.nd && a.nd.wbi_img && a.nd.wbi_img.img_url) });

  /* 传 'rank' 就先从排行榜取一条真实热门（避免拿命中的是「仅限大陆」的 MV，看不出出口到底通不通） */
  let target = String(raw || '');
  if (!target || target === 'rank') {
    try {
      const rr = await fetch('https://api.bilibili.com/x/web-interface/ranking/v2?rid=0&type=all', {
        headers: hdrs(a.ck), signal: AbortSignal.timeout(9000)
      });
      const rj = await rr.json();
      const first = rj && rj.data && rj.data.list && rj.data.list[0];
      steps.push({ step: 'rank', http: rr.status, code: rj && rj.code, bvid: first && first.bvid, title: first && first.title });
      target = (first && first.bvid) || 'BV1GJ411x7h7';
    } catch (e) {
      steps.push({ step: 'rank', err: String((e && e.message) || e) });
      target = 'BV1GJ411x7h7';
    }
  }
  const ids = pickIds(target);
  const mixin = wbiKey(a.nd);
  steps.push({ step: 'wbi', mixinLen: mixin.length });
  const idParams = ids.bvid ? { bvid: ids.bvid } : { aid: ids.aid };
  const rv = await fetch('https://api.bilibili.com/x/web-interface/wbi/view?' + signed(idParams, mixin), {
    headers: hdrs(a.ck), signal: AbortSignal.timeout(9000)
  });
  const vj = await rv.json();
  steps.push({ step: 'view', code: vj && vj.code, cid: vj && vj.data && vj.data.cid, title: vj && vj.data && vj.data.title });
  const cid = (vj && vj.data && ((vj.data.pages && vj.data.pages[0] && vj.data.pages[0].cid) || vj.data.cid)) || 0;
  if (!cid) return { ok: false, steps, ms: Date.now() - t0 };
  const qs = signed(Object.assign({ cid }, idParams, { qn: 64, fnval: 4048, fnver: 0, fourk: 1 }), mixin);
  const rp = await fetch('https://api.bilibili.com/x/player/wbi/playurl?' + qs, {
    headers: hdrs(a.ck), signal: AbortSignal.timeout(11000)
  });
  const pj = await rp.json();
  const got = pickPlay(pj);
  steps.push({
    step: 'playurl', http: rp.status, code: pj && pj.code, msg: pj && pj.message,
    accept: got.accept, qn: got.qn, hasVideo: !!got.video, hasAudio: !!got.audio
  });
  return { ok: !!got.video, steps, ms: Date.now() - t0 };
}
