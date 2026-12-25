/* Deno Deploy 入口（Entry point 填 deno/main.ts） */
import { parseAny } from '../lib/parsers.js';

function out(o, s = 200) {
  return new Response(JSON.stringify(o), {
    status: s,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }
  });
}

Deno.serve(async (req) => {
  const u = new URL(req.url);
  const p = u.pathname.replace(/\/+$/, '') || '/';
  const opts = { biliRelay: Deno.env.get('BILI_RELAY') || '', xhsCookie: Deno.env.get('XHS_COOKIE') || '' };
  if (p === '/' || p === '/api') return out({ ok: true, service: 'onira-api', endpoints: ['/parse?url=', '/healthz'] });
  if (p === '/healthz' || p === '/api/healthz' || p === '/v1/healthz') {
    const r = await fetch('https://www.douyin.com/video/7678329141141416805', { signal: AbortSignal.timeout(8000) }).then(x => x.status).catch(() => 0);
    return out({ ok: true, douyin_http: r, biliRelay: !!opts.biliRelay });
  }
  if (p === '/v1' || p === '/v1/docs') return out({ ok: true, service: 'onira-api', endpoints: ['/v1/parse?url=', '/v1/healthz'] });
  if (p === '/parse' || p === '/api/parse' || p === '/v1/parse') {
    const raw = u.searchParams.get('url') || u.searchParams.get('text') || '';
    if (!raw) return out({ ok: false, error: '传 url' }, 400);
    try {
      const data = await parseAny(raw, opts);
      return out({ ok: true, data });
    } catch (e) {
      return out({ ok: false, error: String((e && e.message) || e) }, 502);
    }
  }
  return out({ ok: false, error: '可用路径：/parse?url= 、/healthz' }, 404);
});
