/* 出口探针：只在部署环境里真发一次请求，用来判断"这个域名在 Vercel 出口能不能通"。
   只允许媒体/平台域名，避免变成任意 URL 代理。 */
const ALLOW = /(^|\.)(tiktokv\.com|tiktok\.com|tiktokcdn\.com|twimg\.com|twitter\.com|x\.com|ixigua\.com|ixiguavideo\.com|pipix\.com|acfun\.cn|haokan\.baidu\.com|youtube\.com|googlevideo\.com|ytimg\.com|instagram\.com|cdninstagram\.com|fbcdn\.net|facebook\.com|douyin\.com|kuaishou\.com|weibo\.com|weibo\.cn|xiaohongshu\.com|bilibili\.com|hdslb\.com)$/i;


/* 有些平台（TikTok App 接口）会返回 gzip 且不被运行时自动解压，这里手动解一次 */
async function readBody(r) {
  const buf = new Uint8Array(await r.arrayBuffer());
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      const ds = new DecompressionStream('gzip');
      const stream = new Blob([buf]).stream().pipeThrough(ds);
      return await new Response(stream).text();
    } catch (e) { /* 落到下面的 utf8 解码 */ }
  }
  return new TextDecoder('utf-8').decode(buf);
}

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
    const _ref = String(req.query.r || '');
    const _hdr = { 'User-Agent': String(req.query.ua || UA), Accept: '*/*', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8', 'Accept-Encoding': 'gzip' };
    if (_ref) _hdr.Referer = _ref;
    const r = await fetch(u, {
      headers: _hdr,
      redirect: 'follow',
      signal: AbortSignal.timeout(12000)
    });
    /* mode=json：按 JSON 解析（顺带让运行时自己解 gzip/br），只回字段名与截断样本，便于对着真实结构写解析器 */
    if (String(req.query.mode || '') === 'json') {
      let j = null, err = '';
      try { j = JSON.parse(await readBody(r)); } catch (e) { err = String((e && e.message) || e); }
      if (j && typeof j === 'object') {
        const keys = Object.keys(j);
        const probe = { keys, ms: Date.now() - t0, status: r.status };
        if (Array.isArray(j.aweme_list) && j.aweme_list[0]) {
          const a = j.aweme_list[0];
          const v = a.video || {};
          probe.aweme = {
            aweme_id: a.aweme_id, desc: (a.desc || '').slice(0, 60),
            author: (a.author || {}).unique_id || (a.author || {}).nickname,
            duration: v.duration,
            play: ((v.play_addr || {}).url_list || []).slice(0, 1),
            download: ((v.download_addr || {}).url_list || []).slice(0, 1),
            cover: (((v.cover || {}).url_list) || []).slice(0, 1),
            ratio: v.ratio, wm: v.has_watermark,
            stats: { digg: (a.statistics || {}).digg_count, comment: (a.statistics || {}).comment_count, share: (a.statistics || {}).share_count, play: (a.statistics || {}).play_count }
          };
        } else {
          probe.sample = JSON.stringify(j).slice(0, 500);
        }
        return res.status(200).json(probe);
      }
      return res.status(200).json({ ok: false, status: r.status, jsonErr: err, ms: Date.now() - t0 });
    }
    const txt = await readBody(r).catch(() => '');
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
