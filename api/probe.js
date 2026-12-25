/* 临时排障口：验证 Vercel 出口对小红书笔记页的放行情况（预热 cookie / 多变体）。
   跑完就删，不带任何业务逻辑。 */
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

async function grab(url, cookie) {
  const hd = { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9', Accept: 'text/html,application/xhtml+xml,*/*;q=0.8', Referer: 'https://www.xiaohongshu.com/' };
  if (cookie) hd.Cookie = cookie;
  const r = await fetch(url, { headers: hd, redirect: 'follow', signal: AbortSignal.timeout(9000) });
  const t = await r.text();
  return { st: r.status, len: t.length, note: t.indexOf('noteId') >= 0 ? 1 : 0, sec: /\/404\/sec_|website-login/.test(r.url) ? 1 : 0, body: t };
}

export default async function handler(req, res) {
  const id = String(req.query.id || '');
  const tk = String(req.query.tk || '');
  const out = { id, steps: [] };
  if (!id) return res.status(400).json({ ok: false, error: 'need id' });

  let cookie = '';
  try {
    const h = await grab('https://www.xiaohongshu.com/', '');
    const sc = typeof h.body === 'string' ? [] : [];
    out.home = { st: h.st, len: h.len };
    // 从 fetch response 拿 set-cookie：node18 用 headers.getSetCookie()
    void sc;
  } catch (e) {
    out.home = { err: String(e.message).slice(0, 60) };
  }

  // 单独取一次 set-cookie（上面 grab 只回了 text，这里再来一次拿头）
  try {
    const r0 = await fetch('https://www.xiaohongshu.com/', {
      redirect: 'follow',
      headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9', Accept: 'text/html,*/*;q=0.8' },
      signal: AbortSignal.timeout(9000)
    });
    let sc = [];
    if (typeof r0.headers.getSetCookie === 'function') sc = r0.headers.getSetCookie();
    else {
      const raw = r0.headers.get('set-cookie') || '';
      sc = raw ? raw.split(/,(?=[^;]+=)/) : [];
    }
    cookie = sc.map((x) => String(x).split(';')[0]).filter(Boolean).join('; ');
    out.cookie = { n: sc.length, keys: sc.map((x) => String(x).split('=')[0]).slice(0, 10), len: cookie.length };
    await r0.text().catch(() => {});
  } catch (e) {
    out.cookie = { err: String(e.message).slice(0, 60) };
  }

  const enc = encodeURIComponent(tk);
  const urls = [
    ['nocookie', `https://www.xiaohongshu.com/discovery/item/${id}?xsec_token=${enc}&xsec_source=app_share`, ''],
    ['cookie', `https://www.xiaohongshu.com/discovery/item/${id}?xsec_token=${enc}&xsec_source=app_share`, cookie],
    ['cookie-explore', `https://www.xiaohongshu.com/explore/${id}?xsec_token=${enc}&xsec_source=app_share`, cookie]
  ];
  for (const [tag, u, ck] of urls) {
    try {
      const g = await grab(u, ck);
      out.steps.push({ tag, st: g.st, len: g.len, note: g.note, sec: g.sec });
    } catch (e) {
      out.steps.push({ tag, err: String(e.message).slice(0, 50) });
    }
  }
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ ok: true, ...out });
}
