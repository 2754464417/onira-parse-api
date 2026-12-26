/* 视频 → MP3（服务端抽音轨）。页面「提取 BGM」用：用户设备不下载视频，只收一条几 MB 的 mp3。
 * 也接受纯音频源（快手 musicUrl / 小红书 audioTrack）直接转，速度更快。
 *
 * 用法：
 *   GET /api/mp3?check=1                     自检：ffmpeg 是否可用
 *   GET /api/mp3?src=<视频直链>&name=a.mp3    流式转码并返回 audio/mpeg
 *
 * 说明：
 *  - 不落盘、不缓存：ffmpeg 直接读远端 URL，边转边吐（Vercel 对 streamed response 不吃 4.5MB 上限）。
 *  - 只允许各平台 CDN 域名，避免变成任意地址的转码代理。
 *  - 默认 192kbps / 最多 10 分钟，超出就截断，保证响应不会跑到函数超时。
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let FFMPEG = '';
try {
  const v = require('ffmpeg-static');
  FFMPEG = typeof v === 'string' ? v : (v && v.default) || '';
} catch (e) {
  FFMPEG = '';
}

/* 允许的源站：抖音/快手/B站/微博/小红书，以及它们常见的 CDN 家族 */
const HOST_ALLOW = [
  /(^|\.)douyinvod\.com$/i, /(^|\.)douyin\.com$/i, /(^|\.)snssdk\.com$/i, /(^|\.)byteicdn\.com$/i,
  /(^|\.)bytecdn\.cn$/i, /(^|\.)douyinpic\.com$/i, /(^|\.)ibytedtos\.com$/i, /(^|\.)pstatp\.com$/i,
  /(^|\.)kwaicdn\.com$/i, /(^|\.)kwimgs\.com$/i, /(^|\.)gifshow\.com$/i, /(^|\.)kuaishou\.com$/i,
  /(^|\.)bilivideo\.com$/i, /(^|\.)bilivideo\.cn$/i, /(^|\.)hdslb\.com$/i, /(^|\.)bilibili\.com$/i,
  /(^|\.)sinaimg\.cn$/i, /(^|\.)sinaimg\.com$/i, /(^|\.)weibocdn\.com$/i, /(^|\.)weibo\.com$/i, /(^|\.)weibo\.cn$/i,
  /(^|\.)xhscdn\.com$/i, /(^|\.)rednotecdn\.com$/i, /(^|\.)xiaohongshu\.com$/i,
  /(^|\.)onira\.cn$/i, /(^|\.)vercel\.app$/i   /* 本站自己的中转链也允许，省一次跳转 */
];

function hostOk(u) {
  try {
    const h = new URL(u).hostname;
    return HOST_ALLOW.some((re) => re.test(h));
  } catch (e) { return false; }
}

function refererFor(u) {
  try {
    const h = new URL(u).hostname;
    if (/douyin|snssdk|byte|pstatp/i.test(h)) return 'https://www.douyin.com/';
    if (/kwai|kuaishou|gifshow/i.test(h)) return 'https://www.kuaishou.com/';
    if (/bili|hdslb/i.test(h)) return 'https://www.bilibili.com/';
    if (/weibo|sinaimg/i.test(h)) return 'https://weibo.com/';
    if (/xhs|rednote/i.test(h)) return 'https://www.xiaohongshu.com/';
  } catch (e) { /* 忽略 */ }
  return '';
}

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

export default async function handler(req, res) {
  const check = String(req.query.check || '');
  if (check) {
    return res.status(200).json({ bin: FFMPEG || '(none)', exists: !!FFMPEG, ok: !!FFMPEG });
  }

  const src = String(req.query.src || '');
  if (!src) return res.status(400).json({ ok: false, error: 'missing src（先解析出视频直链，再带过来）' });
  if (!hostOk(src)) return res.status(403).json({ ok: false, error: 'src host not allowed' });
  if (!FFMPEG) return res.status(500).json({ ok: false, error: 'ffmpeg missing' });

  const br = Math.min(320, Math.max(64, Number(req.query.br || 192))) + 'k';
  const maxSec = Math.min(1800, Math.max(10, Number(req.query.max || 600)));
  const rawName = String(req.query.name || 'audio.mp3').replace(/[\\/:*?"<>|\r\n]+/g, ' ').slice(0, 90);
  const name = /\.mp3$/i.test(rawName) ? rawName : rawName + '.mp3';

  const ref = refererFor(src);
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-user_agent', UA
  ];
  if (ref) args.push('-referer', ref);
  args.push(
    '-t', String(maxSec),
    '-i', src,
    '-vn', '-ac', '2', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', br,
    '-f', 'mp3', 'pipe:1'
  );

  res.statusCode = 200;
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(name) + '"');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.setHeader('X-Mp3', 'server-ffmpeg-' + br);
  res.setHeader('Access-Control-Allow-Origin', '*');

  const p = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d.toString(); if (err.length > 4000) err = err.slice(-2000); });
  p.stdout.pipe(res);
  p.on('error', (e) => {
    if (!res.headersSent) res.status(500).json({ ok: false, error: String((e && e.message) || e) });
    else try { res.end(); } catch (x) {}
  });
  p.on('close', (code) => {
    if (code !== 0 && !res.headersSent) {
      return res.status(502).json({ ok: false, error: 'ffmpeg ' + code, detail: err.slice(-300) });
    }
    try { res.end(); } catch (e) {}
  });
  /* 客户端断开就把 ffmpeg 收掉，别让它在后台空转 */
  req.on('close', () => { try { p.kill('SIGKILL'); } catch (e) {} });
}

export const config = { api: { bodyParser: false } };
