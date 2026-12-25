/* 出口探针：只在部署环境里真发一次请求，用来判断"这个域名在 Vercel 出口能不能通"。
   只允许媒体/平台域名，避免变成任意 URL 代理。 */
const ALLOW = /(^|\.)(tiktokv\.com|tiktok\.com|tiktokcdn\.com|twimg\.com|twitter\.com|x\.com|ixigua\.com|ixiguavideo\.com|pipix\.com|acfun\.cn|haokan\.baidu\.com|youtube\.com|googlevideo\.com|ytimg\.com|instagram\.com|cdninstagram\.com|fbcdn\.net|facebook\.com|douyin\.com|kuaishou\.com|weibo\.com|weibo\.cn|xiaohongshu\.com|bilibili\.com|hdslb\.com)$/i;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  const u = (req.query && (req.query.u || req.query.url)) || '';
  if (!u) return res.status(400).json({ ok: false, error: '传 u=<要探测的地址>' });
  let host = '';
  try { host = new URL(u).hostname; } catch (e) { return res.status(400).json({ ok: false, error: 'bad url' }); }
  if (!ALLOW.test(host)) return res.status(403).json({ ok: false, error: 'host not allowed: ' + host });

  const t0 = Date.now();
  try {
    const r = await fetch(u, {
      headers: { 'User-Agent': UA, Accept: '*/*', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
      redirect: 'follow',
      signal: AbortSignal.timeout(12000)
    });
    const txt = await r.text().catch(() => '');
    return res.status(200).json({
      ok: r.ok, status: r.status, ms: Date.now() - t0,
      finalUrl: (r.url || '').slice(0, 160),
      ctype: r.headers.get('content-type') || '',
      len: txt.length,
      head: txt.slice(0, 260)
    });
  } catch (e) {
    return res.status(200).json({ ok: false, status: 0, ms: Date.now() - t0, error: String((e && e.message) || e) });
  }
}
