/* 本地/家里的机器上直接跑：node dev-server.mjs（默认 8787 端口）
   这样一台旧笔记本、树莓派、NAS 就是一个完全独立的解析 API。 */
import http from 'node:http';
import { parseAny } from './lib/parsers.js';
import { URL } from 'node:url';

const PORT = Number(process.env.PORT || 8787);
const OPTS = { biliRelay: process.env.BILI_RELAY || '', xhsCookie: process.env.XHS_COOKIE || '' };

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const json = (o, s = 200) => {
    res.writeHead(s, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(o));
  };
  if (u.pathname === '/healthz') return json({ ok: true, ts: Date.now(), biliRelay: !!OPTS.biliRelay });
  if (u.pathname === '/parse' || u.pathname === '/api/parse') {
    const raw = u.searchParams.get('url') || u.searchParams.get('text') || '';
    if (!raw) return json({ ok: false, error: '传 url' }, 400);
    const t = Date.now();
    try {
      const data = await parseAny(raw, OPTS);
      return json({ ok: true, data, meta: { ms: Date.now() - t } });
    } catch (e) {
      return json({ ok: false, error: String((e && e.message) || e) }, 502);
    }
  }
  return json({ ok: true, service: 'onira-api', endpoints: ['/parse?url=', '/healthz'] });
});

server.listen(PORT, () => console.log('onira-api listening on http://127.0.0.1:' + PORT));
