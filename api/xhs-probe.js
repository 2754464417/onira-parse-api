/* 小红书 stream 档位诊断（临时）：看不同 UA 下 note.video.media.stream 给了哪些转码档。
 * 为什么需要它：小红书同一笔记在不同客户端下发的 streamType 不同（259 = MINI_APP，带角标；
 * 258 疑似无角标的分享/Web 档），要确认哪个 UA 能拿到 258。
 * 只允许小红书域名，避免变成任意 URL 代理。 */
const UAS = {
  h5: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  android: 'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
  win: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  app: 'discover/8.70 (iPhone; iOS 17.0; Scale/3.00) Resolution/1179*2556',
  ipad: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  mini: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.47'
};

function pickState(html) {
  const i = html.indexOf('window.__INITIAL_STATE__');
  if (i < 0) return null;
  const s = html.indexOf('{', i);
  let depth = 0, inStr = false, esc = false;
  for (let k = s; k < html.length; k++) {
    const c = html[k];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(html.slice(s, k + 1).replace(/undefined/g, 'null')); } catch (e) { return null; }
      }
    }
  }
  return null;
}

export default async function handler(req, res) {
  const url = String(req.query.url || '');
  const uaKey = String(req.query.ua || 'h5');
  if (!/^https?:\/\/([a-z0-9-]+\.)*(xiaohongshu\.com|xhslink\.com|xhs\.cn)\//i.test(url)) {
    res.status(403).json({ ok: false, error: 'only xiaohongshu url' });
    return;
  }
  const ua = UAS[uaKey] || UAS.h5;
  try {
    const r = await fetch(url, {
      headers: {
        'User-Agent': ua,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Referer: 'https://www.xiaohongshu.com/'
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(12000)
    });
    const html = await r.text();
    const st = pickState(html);
    const out = { ok: !!st, status: r.status, finalUrl: (r.url || '').slice(0, 120), ua: uaKey, bytes: html.length };
    if (!st) {
      out.hint = /captcha|website-login/i.test(html) ? 'captcha' : 'no-state';
      res.status(200).json(out);
      return;
    }
    let note = null;
    try { note = st.noteData.data.noteData; } catch (e) {}
    if (!note) { out.hint = 'no-note'; res.status(200).json(out); return; }
    const stream = (note.video && note.video.media && note.video.media.stream) || {};
    out.streamTypes = (note.video && note.video.media && note.video.media.video && note.video.media.video.streamTypes) || [];
    out.rows = [];
    for (const k of ['h264', 'h265', 'av1', 'h266']) {
      for (const it of (stream[k] || [])) {
        out.rows.push({
          codec: k,
          streamType: it.streamType,
          streamDesc: it.streamDesc,
          wh: `${it.width}x${it.height}`,
          size: it.size,
          host: String(it.masterUrl || '').split('/')[2],
          url: String(it.masterUrl || '').slice(0, 150)
        });
      }
    }
    out.originKey = (note.video && note.video.consumer && note.video.consumer.originVideoKey) || '';
    // 页面里出现的所有 mp4 直链（og:video / JSON-LD / 其它内联字段都可能藏着无角标档）
    const all = html.match(/https?:\/\/[a-z0-9.-]*xhscdn\.com[^"'\\\s]*?\.mp4[^"'\\\s]*/gi) || [];
    const seen = {};
    out.allMp4 = [];
    for (const u of all) {
      const st = (u.match(/_(\d{3})\.mp4/) || [])[1] || '?';
      const key = st + '|' + (u.match(/\/stream\/(?:[\d/]+)\//) || [''])[0];
      if (seen[key]) continue;
      seen[key] = 1;
      out.allMp4.push({ stream: st, url: u.slice(0, 170) });
    }
    const og = html.match(/<meta[^>]+(?:og:video|og:video:url)[^>]*content="([^"]+)"/i);
    out.ogVideo = og ? og[1].slice(0, 170) : '';
    res.status(200).json(out);
  } catch (e) {
    res.status(200).json({ ok: false, error: String((e && e.message) || e) });
  }
}
