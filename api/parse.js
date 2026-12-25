import { parseAny } from '../lib/parsers.js';
import { biliAuth, biliPlayTest } from '../lib/bili.js';

/* 统一输出口径：不管哪个平台、走哪条通道，字段一样齐 ——
   platform/platformName/type/duration/qualities(至少一档)/images 全部有值，前端只需一套渲染 */
function normalizeResult(d) {
  if (!d || typeof d !== 'object') return d;
  const NAMES = { douyin: '抖音', kuaishou: '快手', bilibili: '哔哩哔哩', weibo: '微博', xhs: '小红书', xiaohongshu: '小红书' };
  const out = { ...d };
  if (out.platform === 'xiaohongshu') out.platform = 'xhs';
  out.platform = out.platform || 'other';
  out.platformName = out.platformName || NAMES[out.platform] || '';
  out.images = Array.isArray(out.images) ? out.images : [];
  out.type = (!out.videoUrl && out.images.length) ? '图集' : (out.videoUrl ? '视频' : (out.type || '—'));
  out.duration = (!out.videoUrl && out.images.length) ? (out.images.length + ' 张') : (out.duration || '—');
  let qs = Array.isArray(out.qualities) ? out.qualities.filter((q) => q && q.url) : [];
  if (out.videoUrl && !qs.length) qs = [{ label: '原画', url: out.videoUrl, size: out.size || '' }];
  out.qualities = qs;
  return out;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();

  const q = req.query || {};
  const b = req.body || {};
  /* B站 登录态校验：只回账号与上限，不回 Cookie 本身 */
  if (String(q.biliProbe || b.biliProbe || '') === '1') {
    const ck = String(req.headers['x-onira-bili'] || q.biliCookie || b.biliCookie || '');
    return res.status(200).json(await biliAuth(ck));
  }

  /* 诊断：验证本机出口能不能走通 B站 官方签名链路（不带用户 Cookie） */
  if (String(q.biliTest || '') !== '') {
    try {
      return res.status(200).json(await biliPlayTest(q.biliTest || 'BV1GJ411x7h7'));
    } catch (e) {
      return res.status(200).json({ ok: false, error: String((e && e.message) || e) });
    }
  }

  const raw = q.url || q.text || b.url || b.text || '';
  if (!raw) return res.status(400).json({ ok: false, error: '传 url：链接 / 整段分享文案 / 作品 ID' });

  const t0 = Date.now();
  try {
    const data = await parseAny(String(raw), {
      biliRelay: process.env.BILI_RELAY || '',
      xhsCookie: process.env.XHS_COOKIE || '',
      biliCookie: String(req.headers['x-onira-bili'] || q.biliCookie || b.biliCookie || '')
    });
    return res.status(200).json({ ok: true, data: normalizeResult(data), meta: { ms: Date.now() - t0, exit: 'self' } });
  } catch (e) {
    const msg = String((e && e.message) || e);
    /* 内容类失败（链接本身取不到媒体）用 422，别把“这条链接没料”报成网关故障，
       否则边缘侧会误判成上游挂了而覆盖成本地文案。 */
    const netish = /timeout|timed out|fetch failed|ENOTFOUND|ECONNRESET|socket|network/i.test(msg);
    const code = netish ? 502 : 422;
    return res.status(code).json({ ok: false, error: msg, code: (e && e.code) || '', meta: { ms: Date.now() - t0 } });
  }
}
