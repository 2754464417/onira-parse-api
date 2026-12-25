/* 小红书「兼容档」服务端转码：把平台的无角标 WEB 档（MP4_WEB_537，H.265）转成
 * 任何浏览器/手机都能直接播的 H.264 + AAC，让「无水印 + 有声 + 能播」同时成立。
 * 只处理平台已下发的 720P 小档（1~3MB），不碰几十 MB 的原片：
 * 既避开 Vercel 的 4.5MB 响应上限，也把 CPU 压在 60s 函数上限内。
 * 用法：
 *   GET /api/xhs-h264?check=1            自检：返回 ffmpeg 可执行与版本
 *   GET /api/xhs-h264?src=<urlencoded>   转码并直接返回 mp4
 * 只允许小红书 CDN 域名，避免变成任意文件代理。 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let FFMPEG = '';
try {
  const v = require('ffmpeg-static');
  FFMPEG = typeof v === 'string' ? v : (v && v.default) || '';
} catch (e) {
  FFMPEG = '';
}

const CDN = /^https?:\/\/([a-z0-9-]+\.)*(xhscdn\.com|rednotecdn\.com)\//i;

function run(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    const finish = (o) => { if (!done) { done = true; clearTimeout(t); resolve(o); } };
    const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) {} finish({ ok: false, timeout: true, out, err }); }, timeoutMs);
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', (e) => finish({ ok: false, err: err + String((e && e.message) || e) }));
    p.on('close', (code) => finish({ ok: code === 0, code, out, err }));
  });
}

export default async function handler(req, res) {
  const check = String(req.query.check || '');
  if (check) {
    const r = await run(FFMPEG || 'ffmpeg', ['-version'], 8000);
    return res.status(200).json({
      bin: FFMPEG || '(none)',
      exists: !!FFMPEG,
      ok: r.ok,
      code: r.code,
      timeout: !!r.timeout,
      out: String(r.out || '').slice(0, 160),
      err: String(r.err || '').slice(0, 160)
    });
  }

  /* 拉源速度自测：同一个文件换不同 CDN 域名，看 Vercel 出口从哪个域名拿最快。
     4K 原片动辄 50MB+，这一步决定「能不能整段转」，比拍脑袋猜靠谱。 */
  if (req.query.bench) {
    const bsrc = String(req.query.bench || '');
    if (!CDN.test(bsrc)) return res.status(403).json({ ok: false, error: 'only xhs cdn' });
    const cap = Math.min(16 * 1024 * 1024, Number(req.query.cap || 8 * 1024 * 1024));
    const t = Date.now();
    try {
      const r = await fetch(bsrc, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
          Referer: 'https://www.xiaohongshu.com/'
        },
        signal: AbortSignal.timeout(25000)
      });
      if (!r.ok) return res.status(200).json({ ok: false, status: r.status });
      let n = 0;
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        n += value.length;
        if (n >= cap) { try { await reader.cancel(); } catch (e) {} break; }
      }
      const ms = Date.now() - t;
      return res.status(200).json({ ok: true, bytes: n, ms, mbps: Math.round((n / 1048576) / (ms / 1000) * 10) / 10, total: r.headers.get('content-length') || '' });
    } catch (e) {
      return res.status(200).json({ ok: false, error: String((e && e.message) || e), ms: Date.now() - t });
    }
  }

  const diag = String(req.query.diag || '');
  const src = String(req.query.src || '');
  if (!CDN.test(src)) return res.status(403).json({ ok: false, error: 'only xhs cdn' });
  if (!FFMPEG) return res.status(500).json({ ok: false, error: 'ffmpeg missing' });

  const stamp = Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  const dir = path.join(os.tmpdir(), 'xh' + stamp);
  const inFile = path.join(dir, 'in.mp4');
  const outFile = path.join(dir, 'out.mp4');

  try {
    const steps = {};
    await fs.mkdir(dir, { recursive: true });
    const tF = Date.now();
    const r = await fetch(src, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        Referer: 'https://www.xiaohongshu.com/'
      },
      signal: AbortSignal.timeout(40000)
    });
    steps.fetchMs = Date.now() - tF;
    if (!r.ok) return res.status(502).json({ ok: false, error: 'src fetch ' + r.status });
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 72 * 1024 * 1024) return res.status(413).json({ ok: false, error: 'source too large', size: buf.length });
    await fs.writeFile(inFile, buf);

    /* 先问时长：Vercel 函数响应体硬上限 4.5MB，所以码率必须按「时长」反推，
       否则 3 分钟的视频转出来 10MB 直接被网关掐掉。超过 150 秒的干脆不转（画质会烂到没意义）。 */
    const info = await run(FFMPEG, ['-hide_banner', '-i', inFile], 8000);
    const dm = String(info.err || '').match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    const dur = dm ? (Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3])) : 0;
    if (dur > 150) {
      return res.status(413).json({ ok: false, error: 'too_long', duration: Math.round(dur), hint: '超过 150 秒的视频不转码（成品会超出发送上限）' });
    }
    const budgetK = dur > 0 ? Math.floor((3.4 * 1024 * 8) / dur) : 1200;
    const vK = Math.max(320, Math.min(1500, budgetK - 96));
    const t0 = Date.now();
    const rr = await run(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', inFile,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2', '-filter_threads', '1', '-profile:v', 'high', '-level', '4.0',
      '-b:v', vK + 'k', '-maxrate', vK + 'k', '-bufsize', (vK * 2) + 'k',
      '-vf', "scale='if(gt(iw,ih),min(1280,iw),-2)':'if(gt(iw,ih),-2,min(1280,ih))'",
      '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
      '-movflags', '+faststart',
      outFile
    ], 50000);
    steps.ffmpegMs = Date.now() - t0;
    steps.duration = Math.round(dur * 10) / 10;
    steps.vKbps = vK;
    if (!rr.ok) return res.status(500).json({ ok: false, error: 'ffmpeg failed', timeout: !!rr.timeout, code: rr.code, detail: String(rr.err || '').slice(0, 400), steps });

    const out = await fs.readFile(outFile);
    steps.outBytes = out.length;
    if (diag) return res.status(200).json({ ok: true, inBytes: buf.length, steps, mem: Math.round(process.memoryUsage().rss / 1048576) + 'MB' });
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Length', String(out.length));
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-Xhs-H264', `ok ${buf.length}->${out.length} ${Date.now() - t0}ms`);
    return res.status(200).send(out);
  } catch (e) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  } finally {
    try { await fs.rm(dir, { recursive: true, force: true }); } catch (e) {}
  }
}
