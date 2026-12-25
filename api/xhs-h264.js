/* 小红书「兼容档」服务端转码：把平台的无角标 WEB 档（MP4_WEB_537，H.265）转成
 * 任何浏览器/手机都能直接播的 H.264 + AAC，做到「无水印 + 有声 + 能播」三件事同时成立。
 * 只转码平台已下发的小文件档（720P，通常 1~3MB），不碰几十 MB 的原片：
 * 既避开 Vercel 的 4.5MB 响应上限，也把 CPU 时间压在 60s 函数上限之内。
 * 用法：GET /api/xhs-h264?src=<urllib 编码后的直链>
 * 只允许小红书 CDN 域名，避免变成任意文件代理。 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

export const config = { api: { bodyParser: false } };

let FFMPEG = '';
try {
  const mod = await import('ffmpeg-static');
  FFMPEG = (mod && (mod.default || mod)) || '';
} catch (e) {
  FFMPEG = '';
}

const CDN = /^https?:\/\/([a-z0-9-]+\.)*(xhscdn\.com|rednotecdn\.com)\//i;

function run(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    const p = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) {} resolve({ ok: false, err: err + ' timeout' }); }, timeoutMs);
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', (e) => { clearTimeout(t); resolve({ ok: false, err: String(e && e.message || e) }); });
    p.on('close', (code) => { clearTimeout(t); resolve({ ok: code === 0, code, err }); });
  });
}

export default async function handler(req, res) {
  const src = String(req.query.src || '');
  if (!CDN.test(src)) return res.status(403).json({ ok: false, error: 'only xhs cdn' });
  if (!FFMPEG) return res.status(500).json({ ok: false, error: 'ffmpeg missing' });

  const stamp = Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  const dir = path.join(os.tmpdir(), 'xh' + stamp);
  const inFile = path.join(dir, 'in.mp4');
  const outFile = path.join(dir, 'out.mp4');

  try {
    await fs.mkdir(dir, { recursive: true });
    const r = await fetch(src, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        Referer: 'https://www.xiaohongshu.com/'
      },
      signal: AbortSignal.timeout(20000)
    });
    if (!r.ok) return res.status(502).json({ ok: false, error: 'src fetch ' + r.status });
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 24 * 1024 * 1024) return res.status(413).json({ ok: false, error: 'source too large for in-function transcode', size: buf.length });
    await fs.writeFile(inFile, buf);

    // 720P、AAC 立体声、faststart，方便边下边播
    const t0 = Date.now();
    const rr = await run(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', inFile,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-profile:v', 'high', '-level', '4.0',
      '-vf', 'scale=-2:720',
      '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
      '-movflags', '+faststart',
      outFile
    ], 42000);
    if (!rr.ok) return res.status(500).json({ ok: false, error: 'ffmpeg failed', detail: String(rr.err || '').slice(0, 300) });

    const out = await fs.readFile(outFile);
    const ms = Date.now() - t0;
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Length', String(out.length));
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-Xhs-H264', `ok ${buf.length}->${out.length} ${ms}ms`);
    return res.status(200).send(out);
  } catch (e) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  } finally {
    try { await fs.rm(dir, { recursive: true, force: true }); } catch (e) {}
  }
}
