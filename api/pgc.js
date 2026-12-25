/* 番剧专用通道：/api/pgc?url=<bangumi 链接> 或 ?ep=327994 / ?ss=28747
 * 返回与 /api/parse 同形状的 data；拿不到直链时 ok:true 但 data.videoUrl 为空，
 * meta.why 说明原因（region-or-vip / no-url），前端据此给「去 B站看」的按钮。 */
import { pgcParse } from '../lib/pgc.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();

  const need = process.env.RELAY_TOKEN || '';
  if (need) {
    const got = String((req.query && req.query.token) || req.headers['x-relay-token'] || '');
    if (got !== need) return res.status(401).json({ ok: false, error: 'token 不对' });
  }

  const q = req.query || {};
  const raw = q.url || (q.ep ? 'ep' + q.ep : '') || (q.ss ? 'ss' + q.ss : '');
  if (!raw) return res.status(400).json({ ok: false, error: '给 url（番剧链接）或 ep / ss' });

  try {
    const d = await pgcParse(raw, q.cookie || '');
    return res.status(200).json({ ok: true, data: d });
  } catch (e) {
    return res.status(200).json({ ok: false, error: String((e && e.message) || e).slice(0, 200) });
  }
}
