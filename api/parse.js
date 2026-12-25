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
    return res.status(502).json({ ok: false, error: String((e && e.message) || e), code: (e && e.code) || '', meta: { ms: Date.now() - t0 } });
  }
}
