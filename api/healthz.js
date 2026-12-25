import { parseAny } from '../lib/parsers.js';

/* 出口体检：并发真跑一遍各家样本，直接告诉你「这台机器 / 这个平台」能不能跑起来。
   部署到 Vercel / Deno Deploy 之后先打开 /api/healthz，比看日志快得多。 */
const SAMPLES = [
  { platform: 'douyin', name: '抖音', url: 'https://www.douyin.com/video/7678329141141416805' },
  { platform: 'kuaishou', name: '快手', url: 'https://v.kuaishou.com/Je7MMkhI' },
  { platform: 'weibo', name: '微博', url: 'https://m.weibo.cn/detail/5379834687521215' }
];

async function probe(s, opts) {
  const t = Date.now();
  try {
    const d = await parseAny(s.url, opts);
    return {
      platform: s.platform, name: s.name, ok: !!d && !!d.title, ms: Date.now() - t,
      type: d && d.type, duration: d && d.duration,
      video: !!(d && d.videoUrl), images: (d && d.images ? d.images.length : 0),
      qualities: (d && d.qualities ? d.qualities.length : 0)
    };
  } catch (e) {
    return { platform: s.platform, name: s.name, ok: false, ms: Date.now() - t, error: String((e && e.message) || e).slice(0, 120) };
  }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  const opts = { biliRelay: process.env.BILI_RELAY || '', xhsCookie: process.env.XHS_COOKIE || '' };
  const t0 = Date.now();
  const results = await Promise.all(SAMPLES.map((s) => probe(s, opts)));
  const relay = (process.env.BILI_RELAY || '').replace(/\/+$/, '');
  let bili = { configured: !!relay };
  if (relay) {
    try {
      const r = await fetch(relay + '/healthz', { signal: AbortSignal.timeout(8000) });
      bili = Object.assign(bili, await r.json().catch(() => ({})));
    } catch (e) {
      bili = Object.assign(bili, { ok: false, error: String((e && e.message) || e) });
    }
  }
  const platforms = {};
  results.forEach((r) => { platforms[r.platform] = r; });
  return res.status(200).json({
    ok: true,
    service: 'onira-api 多平台解析独立接口',
    now: new Date().toISOString(),
    ms: Date.now() - t0,
    platforms,
    bilibili: bili,
    tip: 'platforms 里 ok:true 的平台这台机器就能直接解析；B站 需要 BILI_RELAY（出口 IP 被封，见 bili-api 项目）'
  });
}
