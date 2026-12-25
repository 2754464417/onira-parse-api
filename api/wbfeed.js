/* 微博语料采集（内部调试用）：拉某个账号的时间线里带图的帖子
 * GET /api/wbfeed?uid=<uid>&pages=2   → { ok, posts:[{mid,text,pics:[{id,url,w,h}]}] }
 */
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';

let VIS = { sub: '', subp: '', exp: 0 };

async function visitor() {
  if (VIS.sub && VIS.exp > Date.now()) return VIS;
  let sub = '', subp = '';
  try {
    const gv = await fetch('https://passport.weibo.com/visitor/genvisitor', {
      method: 'POST',
      headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded', Referer: 'https://passport.weibo.com/visitor/visitor' },
      body: 'cb=visitor_gray_callback&tid=&from=weibo',
      signal: AbortSignal.timeout(9000)
    });
    const txt = await gv.text();
    const tid = (txt.match(/"tid":"([^"]+)"/) || [])[1] || '';
    if (tid) {
      const inc = await fetch('https://passport.weibo.com/visitor/visitor?a=incarnate&t=' + encodeURIComponent(tid) + '&w=2&c=095&gc=&cb=cross_domain&from=weibo&_rand=' + Math.random(), {
        headers: { 'User-Agent': UA, Referer: 'https://passport.weibo.com/visitor/visitor' },
        signal: AbortSignal.timeout(9000)
      });
      const cks = typeof inc.headers.getSetCookie === 'function' ? inc.headers.getSetCookie() : String(inc.headers.get('set-cookie') || '').split(/,(?=\s*[A-Za-z_]+=)/);
      cks.filter(Boolean).forEach((c) => {
        const kv = String(c).split(';')[0];
        if (/^SUB=/.test(kv)) sub = kv.slice(4);
        if (/^SUBP=/.test(kv)) subp = kv.slice(5);
      });
    }
  } catch (e) { /* 忽略 */ }
  VIS = { sub, subp, exp: Date.now() + 3600e3 };
  return VIS;
}

export default async function handler(req, res) {
  const uid = String((req.query && req.query.uid) || '').trim();
  const pages = Math.min(4, Number((req.query && req.query.pages) || 2) || 2);
  if (!/^\d{5,12}$/.test(uid)) { res.status(400).json({ ok: false, error: 'uid?' }); return; }
  const v = await visitor();
  const cookie = [v.sub ? 'SUB=' + v.sub : '', v.subp ? 'SUBP=' + v.subp : ''].filter(Boolean).join('; ');
  const posts = [];
  const dbg = [];
  try {
    for (let p = 1; p <= pages; p++) {
      const u = 'https://m.weibo.cn/api/container/getIndex?type=uid&value=' + uid + '&containerid=107603' + uid + '&page=' + p;
      const r = await fetch(u, {
        headers: {
          'User-Agent': UA, 'MWeibo-Pwa': '1', 'X-Requested-With': 'XMLHttpRequest',
          Referer: 'https://m.weibo.cn/u/' + uid, Accept: 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9', ...(cookie ? { Cookie: cookie } : {})
        },
        signal: AbortSignal.timeout(12000)
      });
      const rawTxt = await r.text();
      let j = null; try { j = JSON.parse(rawTxt); } catch (e) { j = null; }
      if (req.query && req.query.dbg) dbg.push({ p, status: r.status, head: rawTxt.slice(0, 200) });
      const cards = (j && j.data && j.data.cards) || [];
      for (const c of cards) {
        const mb = c && c.mblog;
        if (!mb) continue;
        const pics = [];
        const pm = mb.pics || (mb.pic_ids ? mb.pic_ids.map((id) => ({ pid: id })) : []);
        for (const it of pm) {
          const large = (it.large && it.large.url) || '';
          const id = it.pid || '';
          const url = large || (id ? 'https://wx1.sinaimg.cn/large/' + id + '.jpg' : '');
          if (url) pics.push({ id, url, w: (it.large && it.large.geo && it.large.geo.width) || 0, h: (it.large && it.large.geo && it.large.geo.height) || 0 });
        }
        if (pics.length) posts.push({ mid: mb.idstr || mb.mid || '', text: String(mb.text || '').replace(/<[^>]+>/g, '').slice(0, 80), pics });
      }
      if (!(j && j.ok === 1)) break;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ ok: true, uid, posts, ...(req.query && req.query.dbg ? { dbg } : {}) });
  } catch (e) {
    res.status(500).json({ ok: false, error: String((e && e.message) || e).slice(0, 80) });
  }
}
