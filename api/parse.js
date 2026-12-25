import { parseAny } from '../lib/parsers.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();

  const q = req.query || {};
  const b = req.body || {};
  const raw = q.url || q.text || b.url || b.text || '';
  if (!raw) return res.status(400).json({ ok: false, error: '传 url：链接 / 整段分享文案 / 作品 ID' });

  const t0 = Date.now();
  try {
    const data = await parseAny(String(raw), {
      biliRelay: process.env.BILI_RELAY || '',
      xhsCookie: process.env.XHS_COOKIE || ''
    });
    return res.status(200).json({ ok: true, data, meta: { ms: Date.now() - t0, exit: 'self' } });
  } catch (e) {
    const msg = String((e && e.message) || e);
    /* 内容类失败（链接本身取不到媒体）用 422，别把“这条链接没料”报成网关故障，
       否则边缘侧会误判成上游挂了而覆盖成本地文案。 */
    const netish = /timeout|timed out|fetch failed|ENOTFOUND|ECONNRESET|socket|network/i.test(msg);
    const code = netish ? 502 : 422;
    return res.status(code).json({ ok: false, error: msg, code: (e && e.code) || '', meta: { ms: Date.now() - t0 } });
  }
}
