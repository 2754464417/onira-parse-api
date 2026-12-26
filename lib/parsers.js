/* onira-api · 平台解析核心（从 onira.cn 的 Worker 抽出，纯 fetch，无运行时依赖）
 *
 * 覆盖：抖音（视频 / 图集 / 短链 / 整段口令）、快手（短链 / 长链）、微博（图文 / 图集 / 视频）、小红书（需 xsec_token）
 * B站 不在这里：官方接口按出口 IP 封（Cloudflare 与多数机房一律 -412），要用就配 BILI_RELAY 指向一台干净出口的中转。
 *
 * 只依赖标准 fetch / AbortSignal，所以 Vercel(Node)、Deno Deploy、Netlify、家里的 Node 18 都能直接跑。
 */
import { biliParse, biliAuth } from './bili.js';


const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
const UA_ANDROID =
  'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const UA_PC =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/* 抖音多通道池：PC UA 会被下发 JS 反爬挑战，移动端 UA 直接给 SSR 数据 */
const DOUYIN_ROUTES = [
  { host: 'm.douyin', ua: 'iOS', mk: (p, id) => `https://m.douyin.com/share/${p}/${id}` },
  { host: 'm.douyin', ua: 'Android', mk: (p, id) => `https://m.douyin.com/share/${p}/${id}` },
  { host: 'iesdouyin', ua: 'iOS', mk: (p, id) => `https://www.iesdouyin.com/share/${p}/${id}/` },
  { host: 'iesdouyin', ua: 'Android', mk: (p, id) => `https://www.iesdouyin.com/share/${p}/${id}/` },
  { host: 'www.douyin', ua: 'iOS', mk: (p, id) => `https://www.douyin.com/${p}/${id}` },
  { host: 'iesdouyin', ua: 'PC', mk: (p, id) => `https://www.iesdouyin.com/share/${p}/${id}/` }
];
const UA_OF = { iOS: UA, Android: UA_ANDROID, PC: UA_PC };

/* 通道熔断：连续失败 2 次冷处理 10 分钟 */
const routeCool = new Map();
function routeBlocked(key) {
  const c = routeCool.get(key);
  return !!(c && c.until > Date.now());
}
function routeFail(key) {
  const c = routeCool.get(key) || { fail: 0, until: 0 };
  c.fail += 1;
  if (c.fail >= 2) { c.until = Date.now() + 10 * 60 * 1000; c.fail = 0; }
  routeCool.set(key, c);
}
function routeOk(key) { routeCool.delete(key); }

const pad = (n) => String(n).padStart(2, '0');
function mmss(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${pad(s % 60)}`;
}
function bigNum(n) {
  n = Number(n) || 0;
  if (n >= 1e8) return (n / 1e8).toFixed(1).replace(/\.0$/, '') + '亿';
  if (n >= 1e4) return (n / 1e4).toFixed(1).replace(/\.0$/, '') + '万';
  return String(n);
}
function localTime(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts) * 1000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function firstUrl(text) {
  const m = String(text || '').match(/https?:\/\/[\x21-\x7e]+/i);
  return m ? m[0].replace(/[)\]>,.;!?'"]+$/, '') : '';
}

/* ================= 抖音 ================= */

const ROUTER_RE = /_ROUTER_DATA\s*=\s*(\{[\s\S]*?\})\s*<\/script>/;

async function douyinResolveShort(u) {
  const res = await fetch(u, {
    redirect: 'follow',
    headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' }
  });
  const hit = (res.url || '').match(/(?:video|note|slides)\/(\d{15,25})/);
  if (hit) return hit[1];
  const html = await res.text();
  const m = html.match(/(?:video|note|slides)\/(\d{15,25})/);
  return m ? m[1] : '';
}

async function douyinPickId(text) {
  const raw = String(text || '').trim();
  const direct = raw.match(/(?:video|note|slides)\/(\d{15,25})/);
  if (direct) return { id: direct[1] };
  const pure = raw.match(/^\s*(\d{15,25})\s*$/);
  if (pure) return { id: pure[1] };
  const u = firstUrl(raw);
  if (!u) return { error: '这段内容里没有链接，回到抖音作品页 → 分享 → 复制链接，把整段粘进来。' };
  if (/v\.douyin\.com|iesdouyin\.com\/share/i.test(u)) {
    try {
      const id = await douyinResolveShort(u);
      if (id) return { id };
    } catch (e) {
      return { error: '短链打不开（可能已失效或被限流），请从抖音重新复制一次。' };
    }
    return { error: '短链没有解析出作品 ID，可能已失效。' };
  }
  const m = u.match(/(\d{15,25})/);
  if (m) return { id: m[1] };
  return { error: '链接里没有作品 ID，请用 douyin.com/video/… 或 /note/… 形式的链接。' };
}

function douyinFindItem(data) {
  const ld = (data && data.loaderData) || {};
  for (const k of Object.keys(ld)) {
    const node = ld[k];
    if (!node || typeof node !== 'object') continue;
    const res = node.videoInfoRes || node.noteInfoRes || node.slidesInfoRes;
    if (res && Array.isArray(res.item_list) && res.item_list.length) return res.item_list[0];
    if (res && res.aweme_detail) return res.aweme_detail;
    if (Array.isArray(node.item_list) && node.item_list.length) return node.item_list[0];
  }
  return null;
}

// 抖音同一张图会给多个格式的地址，优先挑 jpg/png，免得下下来是 webp
function pickImg(list) {
  if (!Array.isArray(list) || !list.length) return '';
  const hit = list.find((u) => /\.(jpe?g|png)(\?|&|$)/i.test(String(u)));
  return hit || list[0] || '';
}

function douyinMap(it) {
  const video = it.video || {};
  const author = it.author || {};
  const stat = it.statistics || {};

  const images = [];
  (it.images || []).forEach((im) => {
    const u = pickImg(im && im.url_list);
    if (u) images.push(u);
  });
  ((it.image_post_info && it.image_post_info.images) || []).forEach((im) => {
    const u = pickImg(im && im.display_image ? im.display_image.url_list : null);
    if (u && images.indexOf(u) < 0) images.push(u);
  });

  let cover = video.cover ? pickImg(video.cover.url_list) : '';
  if (!cover && it.image_infos && it.image_infos[0]) {
    const f = it.image_infos[0];
    cover = (f.label_large && f.label_large.url_list && f.label_large.url_list[0]) || '';
  }
  if (!cover && images.length) cover = images[0];
  /* 抖音封面默认给 540 宽的压缩档，把 tplv 尺寸参数提到 1080：预览和下载都更清楚 */
  if (cover) cover = String(cover).replace(/(~tplv-[\w-]+:)(\d{2,4}):/, (m, p1) => p1 + '1080:');

  let videoUrl = (video.play_addr && video.play_addr.url_list && video.play_addr.url_list[0]) || '';
  /* 抖音 SSR 有时同时给出多档码率（video.bit_rate[]），play_addr 那条不一定是最高的；
     有分档就按 bit_rate 取最高一档，拿不到再退回 play_addr。 */
  const rates = Array.isArray(video.bit_rate)
    ? video.bit_rate.filter((b) => b && b.play_addr && (b.play_addr.url_list || []).length)
    : [];
  if (rates.length) {
    rates.sort((a, b) => (Number(b.bit_rate) || 0) - (Number(a.bit_rate) || 0));
    const bestU = (rates[0].play_addr.url_list || [])[0];
    if (bestU) videoUrl = bestU;
  }
  if (videoUrl) videoUrl = videoUrl.replace('/playwm/', '/play/');

  const isGallery = images.length > 0 || it.aweme_type === 68 || it.aweme_type === 2;
  const durSec = (video.duration || 0) / 1000;
  // 图集没有视频源，避免把图片地址误当成播放地址
  if (isGallery && /douyinstatic|douyinpic/.test(videoUrl)) videoUrl = '';

  const tags = [];
  (it.text_extra || []).forEach((t) => {
    if (t && t.hashtag_name && tags.indexOf(t.hashtag_name) < 0) tags.push(t.hashtag_name);
  });
  if (!tags.length) {
    (String(it.desc || '').match(/#([^\s#]+)/g) || []).forEach((s) => {
      const v = s.slice(1);
      if (tags.indexOf(v) < 0) tags.push(v);
    });
  }

  // 平台已不再对外给音乐直链（share 页只剩 mid/title），这里只带出元信息，
  // 真正的 MP3 由前端从视频里抽音轨转码得到。
  const mus = it.music || {};
  const musicTitle = String(mus.title || '').trim();
  const musicMid = String(mus.mid || '');

  return {
    platform: 'douyin',
    platformName: '抖音',
    id: String(it.aweme_id || ''),
    title: String(it.desc || '').trim() || '未命名作品',
    author: author.nickname || '未知作者',
    authorId: author.unique_id || author.short_id || '',
    authorUrl: author.sec_uid ? 'https://www.douyin.com/user/' + author.sec_uid : '',
    avatar: (author.avatar_thumb && author.avatar_thumb.url_list && author.avatar_thumb.url_list[0]) || '',
    type: isGallery ? '图集' : '视频',
    duration: isGallery ? images.length + ' 张' : mmss(durSec),
    like: bigNum(stat.digg_count),
    comment: bigNum(stat.comment_count),
    share: bigNum(stat.share_count),
    collect: bigNum(stat.collect_count),
    publishTime: localTime(it.create_time),
    tags: tags.slice(0, 12),
    videoUrl,
    musicTitle,
    musicMid,
    images,
    cover,
    desc: String(it.desc || '').trim(),
    sourceUrl: isGallery
      ? `https://www.douyin.com/note/${it.aweme_id}`
      : `https://www.douyin.com/video/${it.aweme_id}`
  };
}

/* 抖音画质：play 地址支持 ratio 参数（实测同作品 720p 6.43MB / 1080p 8.48MB，都是 mp4），
 * 能升到 1080p 就升，升不上去保留 SSR 原档。 */
function dyRatioUrl(u, ratio) {
  const s = String(u || '');
  if (!s) return s;
  if (/[?&]ratio=\d+p?/i.test(s)) return s.replace(/([?&]ratio=)\d+p?/i, '$1' + ratio);
  return s + (s.indexOf('?') >= 0 ? '&' : '?') + 'ratio=' + ratio;
}

/* 把抖音直链升到 1080 档。
   旧版为确认这一档可用，会先发一次 Range 探测——实测这一步要 0.3~0.7s，
   占首解析耗时的 1/3，而 ratio 是服务端认的档位开关，绝大多数作品直接可播。
   现在纯字符串替换，零请求；真遇到个别作品该档不可用，"打开原视频"仍是原站直链，不会没得看。 */
function dyBestVideo(u) {
  if (!u) return u;
  if (/[?&]ratio=(?:1080p?|origin)(?:&|$)/i.test(u)) return u;
  return dyRatioUrl(u, '1080p');
}

/* 谁先成功用谁：并发发出去的请求，第一条拿到作品就立即返回，其余立刻 abort。
   抖音的 SSR 页（m.douyin / iesdouyin）实测都直出，两条同批并行能把首解析从 ~2.5s 压到 1s 上下。 */
async function dyRaceOne(route, p, id, ctl, tried) {
  const key = `${route.host}/${p}/${route.ua}`;
  try {
    const res = await fetch(route.mk(p, id), {
      headers: {
        'User-Agent': UA_OF[route.ua],
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        Referer: 'https://www.douyin.com/'
      },
      redirect: 'follow',
      signal: ctl ? ctl.signal : undefined
    });
    if (!res.ok) { routeFail(key); tried.push(`${key}:${res.status}`); throw new Error('http ' + res.status); }
    const html = await res.text();
    if (html.includes('_$jsvmprt') || html.includes('__ac_nonce')) {
      routeFail(key); tried.push(`${key}:反爬`); throw new Error('anti-bot');
    }
    const m = html.match(ROUTER_RE);
    if (!m) { routeFail(key); tried.push(`${key}:无数据`); throw new Error('no router data'); }
    let data;
    try { data = JSON.parse(m[1]); } catch { routeFail(key); tried.push(`${key}:坏JSON`); throw new Error('bad json'); }
    const item = douyinFindItem(data);
    if (!item) { routeFail(key); tried.push(`${key}:空`); throw new Error('empty'); }
    routeOk(key);
    return { item, strategy: `douyin-${route.host}-${p}-${route.ua}` };
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw e;
  }
}

async function dyRace(cands, id, tried) {
  /* cands: [{ p, route }]，同批里可能是不同作品类型（video / note / slides）+ 不同通道 */
  const ctls = cands.map(() => {
    try {
      const c = new AbortController();
      setTimeout(() => { try { c.abort(); } catch (e) { /* 忽略 */ } }, 4500);
      return c;
    } catch (e) { return null; }
  });
  const tasks = cands.map((c, i) => dyRaceOne(c.route, c.p, id, ctls[i], tried));
  return new Promise((resolve) => {
    let left = tasks.length, settled = false;
    const kill = () => ctls.forEach((c) => { try { c && c.abort(); } catch (e) { /* 忽略 */ } });
    tasks.forEach((t) => {
      t.then((got) => {
        if (settled) return;
        settled = true; kill(); resolve(got);
      }).catch(() => {
        left -= 1;
        if (left <= 0 && !settled) { settled = true; resolve(null); }
      });
    });
  });
}

async function douyinParse(id) {
  const tried = [];
  const deadline = Date.now() + 7000;
  /* 同一个 ID 只属于 video / note / slides 其中一种，旧版按类型串行试（3 类 × 若干通道），
     作品不存在时要一路试到 9 秒才报错。现在每一阶段把"三种类型的主力通道"一起并发，
     正常情况下第一阶段就能确定类型并拿到数据；失败也在第二阶段内收口。 */
  const stages = [
    [['video', 0], ['video', 1], ['video', 2], ['note', 0], ['slides', 0]],
    [['video', 3], ['video', 4], ['video', 5], ['note', 1], ['note', 2], ['slides', 1], ['slides', 2]]
  ];
  for (const stage of stages) {
    if (Date.now() > deadline) { tried.push('超预算'); break; }
    const cands = stage
      .map(([p, i]) => ({ p, route: DOUYIN_ROUTES[i] }))
      .filter((c) => c.route && !routeBlocked(`${c.route.host}/${c.p}/${c.route.ua}`));
    if (!cands.length) continue;
    const tA = Date.now();
    const got = await dyRace(cands, id, tried);
    if (got) {
      const d = douyinMap(got.item);
      const tB = Date.now();
      d.videoUrl = await dyBestVideo(d.videoUrl);
      return { data: d, strategy: got.strategy, timings: { ssr: tB - tA, best: Date.now() - tB } };
    }
  }
  throw new Error('所有抖音通道都没取到数据（' + tried.slice(-6).join(' / ') + '）');
}


/* 抖音官方播放接口按 ratio 分档：同一个 video_id 换 ratio 就是另一档文件，
   实测 1080p/720p/540p 三档分别是 85.0 / 63.4 / 56.6 MB（与主流解析站给出的数字一致）。
   这里并发探一下各档总字节，前端就能列出「多清晰度选项」。 */
async function attachDouyinQualities(data) {
  const u = String((data && data.videoUrl) || '');
  if (!/\/aweme\/v1\/play\//i.test(u) || !/[?&]ratio=/i.test(u)) return;
  const probe = async (label) => {
    const url = u.replace(/([?&]ratio=)[^&]*/i, '$1' + label);
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': UA, Range: 'bytes=0-0', Referer: 'https://www.douyin.com/' },
        signal: AbortSignal.timeout(5000)
      });
      const cr = r.headers.get('content-range') || '';
      const total = Number((cr.match(/\/(\d+)\s*$/) || [])[1]) || 0;
      if (!total) return null;
      return { label: label, url: url, bytes: total, size: (total / 1048576).toFixed(1) + ' MB' };
    } catch (e) {
      return null;
    }
  };
  const rows = (await Promise.all(['1080p', '720p', '540p'].map(probe))).filter(Boolean);
  if (rows.length > 1) data.qualities = rows;
}

/* ================= 快手 ================= */
/* 免登录路径：移动分享页 v.m.chenzhongtech.com/fw/photo/{photoId}，
 * SSR 里直出 .mp4 直链与文案，不需要 cookie / 签名。视频与图集共用这一页。 */

const KS_MP4_RE = /https?:\/\/[^"'\s\\<>]+\.mp4[^"'\s\\<>]*/g;
const KS_IMG_RE = /https?:\/\/[^"'\s\\<>]+\.(?:jpg|jpeg|png|webp)[^"'\s\\<>]*/g;
const KS_ASSET_RE = /wskwai\.com|static\.kuaishou|\.css|\.js\?/i;

function ksNum(v) {
  return Number(String(v == null ? '' : v).replace(/[^\d]/g, '')) || 0;
}

function ksUnesc(s) {
  return String(s == null ? '' : s)
    .replace(/\\u002F/g, '/')
    .replace(/\\\//g, '/')
    .replace(/\\n/g, ' ')
    .replace(/\\t/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"');
}

function ksId(text) {
  const s = String(text || '');
  let m = s.match(/(?:kuaishou\.com|gifshow\.com|chenzhongtech\.com|kwai\.com)\/(?:short-video|fw\/photo|photo|f)\/?([0-9A-Za-z_-]{6,})/i);
  if (m) return { id: m[1] };
  m = s.match(/[?&](?:photoId|photo_id|shareObjectId)=([0-9A-Za-z_-]{6,})/i);
  if (m) return { id: m[1] };
  m = s.match(/(?:https?:\/\/)?(?:v|k)\.kuaishou\.com\/(?:s\/)?([0-9A-Za-z_-]{4,})/i);
  if (m) return { short: m[0].replace(/^https?:\/\//, 'https://') };
  m = s.match(/\b3x[0-9a-z]{10,16}\b/i);
  if (m) return { id: m[0] };
  return { error: '没识别出快手作品 ID（支持 short-video / fw/photo / v.kuaishou.com 短链）' };
}

async function ksResolveShort(u) {
  const link = /^https?:\/\//.test(u) ? u : 'https://' + u;
  // 快手 App 分享短链 302 出来的地址形态很多：
  //   v.m.chenzhongtech.com/fw/long-video/<id>（图集）
  //   kphshanghai.m.chenzhongtech.com/fw/photo/<id>（视频）
  // 有的还直接在 query 里给 photoId=<id>，从 Location 里取最省事，不必等落地页渲染。
  const grab = (str) => {
    const t = String(str || '');
    let m = t.match(/photoId=([0-9A-Za-z_-]{6,})/i);
    if (m) return m[1];
    m = t.match(/\/(?:short-video|fw\/photo|fw\/long-video|long-video|photo)\/([0-9A-Za-z_-]{6,})/i);
    return m ? m[1] : '';
  };
  try {
    const r0 = await fetch(link, {
      headers: { 'User-Agent': UA_ANDROID, 'Accept-Language': 'zh-CN,zh;q=0.9' },
      redirect: 'manual',
      signal: AbortSignal.timeout(9000)
    });
    const g0 = grab(r0.headers.get('location') || '');
    if (g0) return g0;
    if (r0.status >= 200 && r0.status < 300) {
      const h0 = await r0.text().catch(() => '');
      const g1 = grab(h0);
      if (g1) return g1;
    }
  } catch (e) { /* 走下面的跟随重定向 */ }
  try {
    const r = await fetch(link, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
      redirect: 'follow',
      signal: AbortSignal.timeout(9000)
    });
    const g2 = grab(r.url || '');
    if (g2) return g2;
    const h = await r.text().catch(() => '');
    return grab(h);
  } catch (e) {
    return '';
  }
}

function ksMap(html, photoId) {
  const one = (re) => { const m = html.match(re); return m ? m[1] : ''; };
  const goodUrl = (u) => !!u && /^https?:/i.test(u) && !KS_ASSET_RE.test(u);

  let mp4s = (html.match(KS_MP4_RE) || []).map(ksUnesc).filter(goodUrl);
  mp4s = [...new Set(mp4s)];
  /* 分享页里同时给出几类视频地址：
     ① kwimgs / …`_b_xxxx.mp4`      —— 完整无水印 mp4，手机浏览器与播放器都能直接放
     ② kwaicdn / …_hlsfhd15.m3u8     —— HLS 清单，<video> 播不了
     ③ kwaicdn / vod-rt-remux/hls-ts/…/enc_xxx_b.mp4/… —— 实时转封装分片，返回 video/mp2t，
        几百 KB 一片，既不能预览也不是完整文件
     以前直接取数组第一个，恰好常常是 ③，于是「解析出来了但预览黑屏、下载是个坏文件」。
     这里按「能直接播、是完整文件」打分排序。 */
  const ksScore = (u) => {
    if (/\.m3u8(\?|$)/i.test(u)) return -1000;
    let s = 0;
    if (/\/vod-rt-remux\/|hls-ts|\/bs3\/video-hls/i.test(u)) s -= 300;
    if (/(?:kwimgs|yximgs)\.(?:com|cn)\//i.test(u)) s += 120;
    if (/_b_[0-9a-f]{6,}\.mp4/i.test(u)) s += 80;
    if (/_hd\d*[_.]/i.test(u)) s += 6;
    if (/kwaicdn\.com\//i.test(u)) s += 4;
    return s;
  };
  mp4s.sort((a, b) => ksScore(b) - ksScore(a));

  let imgs = (html.match(KS_IMG_RE) || []).map(ksUnesc).filter(goodUrl);
  imgs = [...new Set(imgs)].filter((u) => !/\/uhead\/|avatar|icon|logo|sprite|default_head/i.test(u));

  const caption = ksUnesc(one(/"caption"\s*:\s*"((?:[^"\\]|\\.)*)"/)).trim();
  const author = ksUnesc(one(/"userName"\s*:\s*"([^"]{1,40})"/)) || ksUnesc(one(/"name"\s*:\s*"([^"]{1,30})"/));
  const avatar = ksUnesc(one(/"headUrl"\s*:\s*"([^"]{10,240})"/));
  const avatarBig = ksUnesc(one(/"headUrlLarge"\s*:\s*"([^"]{10,240})"/));
  const userEid = ksUnesc(one(/"userEid"\s*:\s*"([0-9A-Za-z_-]{6,40})"/));
  const kwaiId = ksUnesc(one(/"kwaiId"\s*:\s*"([^"]{1,40})"/));
  const durMs = ksNum(one(/"duration"\s*:\s*"?(\d{2,8})/));
  const like = ksNum(one(/"likeCount"\s*:\s*"?(\d+)/));
  const view = ksNum(one(/"viewCount"\s*:\s*"?(\d+)/));
  const comment = ksNum(one(/"commentCount"\s*:\s*"?(\d+)/));
  const share = ksNum(one(/"shareCount"\s*:\s*"?(\d+)/));
  let ts = ksNum(one(/"timestamp"\s*:\s*"?(\d{10,13})/));
  if (ts > 1e12) ts = Math.floor(ts / 1000);

  // 页面里的地址有两种写法：直接 https://… 和 JSON 转义过的 https:\/\/…，先统一再匹配
  const musicHit = html.replace(/\\\//g, '/').replace(/\\u002F/g, '/').match(/https?:\/\/[^"'\s]*bs2\/ost\/[^"'\s]+\.(?:m4a|mp3)[^"'\s]*/i);
  const musicUrl = musicHit ? musicHit[0].replace(/\\u002F/g, '/') : '';

  const isVideo = mp4s.length > 0;
  if (!isVideo && !imgs.length) return null;
  if (!caption && !author) return null;

  const tags = [];
  (caption.match(/#([^\s#@]{1,24})/g) || []).forEach((s) => {
    const v = s.slice(1);
    if (v && tags.indexOf(v) < 0) tags.push(v);
  });

  return {
    platform: 'kuaishou',
    platformName: '快手',
    musicUrl,
    id: photoId,
    title: (caption || '未命名作品').slice(0, 140),
    desc: caption,
    author: author || '未知作者',
    authorId: userEid || kwaiId || '',
    authorUrl: userEid ? ('https://www.kuaishou.com/profile/' + userEid) : (kwaiId ? ('https://www.kuaishou.com/profile/' + kwaiId) : ''),
    avatar: avatarBig || avatar,
    type: isVideo ? '视频' : '图集',
    duration: isVideo ? mmss(durMs / 1000) : imgs.length + ' 张',
    like: bigNum(like),
    comment: bigNum(comment),
    share: bigNum(share),
    collect: '',
    publishTime: localTime(ts || 0),
    tags: tags.slice(0, 12),
    videoUrl: isVideo ? mp4s[0] : '',
    images: isVideo ? [] : imgs.slice(0, 40),
    cover: imgs[0] || '',
    sourceUrl: `https://www.kuaishou.com/short-video/${photoId}`,
    extra: { view: bigNum(view) }
  };
}

async function ksMusic(photoId) {
  const routes = [
    `https://v.m.chenzhongtech.com/fw/photo/${photoId}`,
    `https://m.gifshow.com/fw/photo/${photoId}`
  ];
  for (const u of routes) {
    try {
      const r = await fetch(u, {
        headers: {
          'User-Agent': UA,
          'Accept-Language': 'zh-CN,zh;q=0.9',
          Referer: 'https://www.kuaishou.com/'
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(9000)
      });
      if (!r.ok) continue;
      const html = await r.text();
      const m = html.replace(/\\\//g, '/').replace(/\\u002F/g, '/').match(/https?:\/\/[^"'\s]*bs2\/ost\/[^"'\s]+\.(?:m4a|mp3)[^"'\s]*/i);
      if (m) return m[0].replace(/\\u002F/g, '/');
    } catch (e) { /* 换下一个入口 */ }
  }
  return '';
}

/* 快手分享页：4 个入口同时发，谁先出内容用谁。
   旧版串行，遇到作品被限流时一条一条等满 12s 超时，用户要盯 20~28 秒才看到失败。 */
async function ksParse(photoId) {
  const urls = [
    `https://v.m.chenzhongtech.com/fw/photo/${photoId}`,
    `https://m.gifshow.com/fw/photo/${photoId}`,
    `https://v.m.chenzhongtech.com/fw/long-video/${photoId}`,
    `https://m.gifshow.com/fw/long-video/${photoId}`
  ];
  const tried = [];
  const ctls = urls.map(() => {
    try {
      const c = new AbortController();
      setTimeout(() => { try { c.abort(); } catch (e) { /* 忽略 */ } }, 6500);
      return c;
    } catch (e) { return null; }
  });
  const killAll = () => ctls.forEach((c) => { try { c && c.abort(); } catch (e) { /* 忽略 */ } });

  // 音乐直链通常就在分享页里；只有页面没带时才去单独拉一次（并行预热，别拖到最后）
  let musicP = null;
  const musicNow = () => (musicP || (musicP = ksMusic(photoId).catch(() => '')));

  const pageOne = async (u) => {
    const i = urls.indexOf(u);
    try {
      const r = await fetch(u, {
        headers: {
          'User-Agent': UA,
          'Accept-Language': 'zh-CN,zh;q=0.9',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          Referer: 'https://www.kuaishou.com/'
        },
        redirect: 'follow',
        signal: ctls[i] ? ctls[i].signal : AbortSignal.timeout(9000)
      });
      if (!r.ok) { tried.push(String(r.status)); throw new Error('http ' + r.status); }
      const html = await r.text();
      if (html.length < 3000) { tried.push('页面过短'); throw new Error('short page'); }
      if (html.includes('_$jsvmprt') || html.includes('__ac_nonce')) { tried.push('反爬'); throw new Error('anti-bot'); }
      const got = ksMap(html, photoId);
      if (!got) { tried.push('无作品数据'); throw new Error('no data'); }
      return got;
    } catch (e) {
      if (e && e.name === 'TimeoutError') tried.push('超时');
      else if (e && e.name === 'AbortError') tried.push('取消');
      throw e;
    }
  };

  const got = await new Promise((resolve) => {
    let left = urls.length, settled = false;
    urls.forEach((u) => {
      pageOne(u).then((g) => {
        if (settled) return;
        settled = true; killAll(); resolve(g);
      }).catch(() => {
        left -= 1;
        if (left <= 0 && !settled) { settled = true; resolve(null); }
      });
    });
  });

  if (!got) throw new Error(`快手没取到数据（${tried.join(' / ')}）。作品可能私密、已删除，或 ID 不对。`);
  if (!got.musicUrl) {
    try {
      const m = await Promise.race([musicNow(), new Promise((r) => setTimeout(() => r(''), 3500))]);
      if (m) got.musicUrl = m;
    } catch (e) { /* 没取到音乐直链就不填，不影响视频解析 */ }
  }
  return { data: got, strategy: 'kuaishou-share-ssr' };
}


/* ================= 微博（免登录：图文 / 图集 / 视频 / 视频号） =================
 * 1) passport 两步拿访客 cookie（genvisitor → incarnate，无需账号）
 * 2) weibo.com/ajax/statuses/show    → 正文、pic_ids + pic_infos、page_info.media_info
 * 3) m.weibo.cn/api/statuses/show    → 兜底
 * 4) weibo.com/ajax/statuses/longtext → 长文全文
 * ========================================================= */

const WEIBO_M = {
  'User-Agent': UA,
  'MWeibo-Pwa': '1',
  'X-Requested-With': 'XMLHttpRequest',
  Referer: 'https://m.weibo.cn/',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  Accept: 'application/json, text/plain, */*'
};

function stripHtml(s) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\u200b/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function followRedirects(u, max = 5) {
  let cur = String(u);
  for (let i = 0; i < max; i++) {
    let res;
    try {
      res = await fetch(cur, {
        redirect: 'manual',
        headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
        signal: AbortSignal.timeout(8000)
      });
    } catch {
      return cur;
    }
    const loc = res.headers.get('location');
    try { if (res.body) await res.body.cancel(); } catch {}
    if (!loc) return cur;
    try { cur = new URL(loc, cur).toString(); } catch { return cur; }
    /* 一跳就该到笔记页（xhslink → xiaohongshu.com/discovery/item/<id>?xsec_token=…）。
       再往后跟一步，机房出口会被送去 rednote 登录错误页，把刚拿到的 token 又丢掉 */
    if (/^https?:\/\/(?:www\.)?(?:xiaohongshu|rednote)\.com\/(?:discovery\/item|explore)\//i.test(cur)) return cur;
  }
  return cur;
}

function weiboPick(text) {
  const raw = String(text || '').trim();
  let m;
  if ((m = raw.match(/(?:h5\.video\.weibo\.com\/show\/|video\.weibo\.com\/show\?[^\s]*fid=|weibo\.com\/tv\/show\/)([\w%:]+)/))) {
    return { kind: 'fid', fid: decodeURIComponent(m[1]) };
  }
  if ((m = raw.match(/(?:m\.weibo\.cn|weibo\.cn)\/(?:detail|status)\/(\w+)/))) return { kind: 'status', id: m[1] };
  /* weibo.com/<uid>/<长ID>：现在的微博分享出来就是 16 位数字长 ID，
     旧规则 {6,14} 只会截到前 14 位（当成短码 bid），必然查不到 → 先按长ID 认。 */
  if ((m = raw.match(/weibo\.com\/\d+\/(\d{15,19})(?![0-9A-Za-z])/))) return { kind: 'status', id: m[1] };
  if ((m = raw.match(/weibo\.com\/\d+\/([0-9A-Za-z]{6,16})(?![0-9A-Za-z])/))) return { kind: 'status', id: m[1] };
  if ((m = raw.match(/weibo\.com\/detail\/(\d{10,25})/))) return { kind: 'status', id: m[1] };
  if (/^\d{10,25}$/.test(raw)) return { kind: 'status', id: raw };
  if (/^[0-9A-Za-z]{6,14}$/.test(raw) && /[A-Za-z]/.test(raw)) return { kind: 'status', id: raw };
  if ((m = raw.match(/t\.cn\/\w+/))) return { kind: 'short', short: 'https://' + m[0] };
  return { kind: 'unknown' };
}

let wbVisitor = { sub: '', subp: '', exp: 0 };
let wbVisitorBusy = null;
const WB_VIS_KEY = 'wbvis';

async function wbRetry(fn, n = 3) {
  let last;
  for (let i = 0; i < n; i++) {
    try { return await fn(); } catch (e) { last = e; await new Promise((r) => setTimeout(r, 600 * (i + 1))); }
  }
  throw last;
}

async function weiboVisitorFresh() {
  const gv = await wbRetry(() => fetch('https://passport.weibo.com/visitor/genvisitor', {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: 'https://passport.weibo.com/visitor/visitor'
    },
    body: 'cb=visitor_gray_callback&tid=&from=weibo',
    signal: AbortSignal.timeout(10000)
  }));
  const txt = await gv.text();
  const tid = (txt.match(/"tid":"([^"]+)"/) || [])[1] || '';
  let sub = '';
  let subp = '';
  if (tid) {
    const inc = await wbRetry(() => fetch(
      'https://passport.weibo.com/visitor/visitor?a=incarnate&t=' + encodeURIComponent(tid) +
      '&w=2&c=095&gc=&cb=cross_domain&from=weibo&_rand=' + Math.random(),
      { headers: { 'User-Agent': UA, Referer: 'https://passport.weibo.com/visitor/visitor' }, signal: AbortSignal.timeout(10000) }
    ));
    const body = await inc.text();
    const setCookies = typeof inc.headers.getSetCookie === 'function'
      ? inc.headers.getSetCookie()
      : String(inc.headers.get('set-cookie') || '').split(/,(?=\s*[A-Za-z_]+=)/);
    setCookies.filter(Boolean).forEach((c) => {
      const kv = String(c).split(';')[0];
      if (/^SUB=/.test(kv)) sub = kv.slice(4);
      if (/^SUBP=/.test(kv)) subp = kv.slice(5);
    });
    if (!sub) sub = (body.match(/"sub"\s*:\s*"([^"]+)"/) || [])[1] || '';
    if (!subp) subp = (body.match(/"subp"\s*:\s*"([^"]+)"/) || [])[1] || '';
  }
  return { sub, subp, exp: Date.now() + 6 * 60 * 60 * 1000 };
}

async function weiboVisitorGet() {
  if (wbVisitor.sub && wbVisitor.exp > Date.now()) return wbVisitor;
  /* 访客票（SUB/SUBP）一天有效，但 isolate 一被回收内存就没了 ——
     每次冷启动都要先跑两次 passport 请求，微博解析因此白等 1.5~2s。
     这里把票放进 Cache API（同一套 caches.default），跨 isolate 复用。 */
  if (!wbVisitorBusy) {
    wbVisitorBusy = (async () => {
      if (!wbVisitor.sub) {
        try {
          const got = await edgeGet(WB_VIS_KEY);
          const v = got && got.data;
          if (v && v.sub && Number(v.exp) > Date.now()) {
            wbVisitor = { sub: v.sub, subp: v.subp || '', exp: Number(v.exp) };
            return wbVisitor;
          }
        } catch (e) { /* 忽略，落回现取 */ }
      }
      const fresh = await weiboVisitorFresh();
      if (fresh && fresh.sub) {
        wbVisitor = fresh;
        try { await edgeSet(WB_VIS_KEY, { data: { sub: fresh.sub, subp: fresh.subp || '', exp: fresh.exp }, strategy: 'weibo-visitor' }); } catch (e) { /* 忽略 */ }
      }
      return fresh;
    })().finally(() => { wbVisitorBusy = null; });
  }
  return wbVisitorBusy;
}

function weiboCookieOf(v) {
  const parts = [];
  if (v && v.sub) parts.push('SUB=' + v.sub);
  if (v && v.subp) parts.push('SUBP=' + v.subp);
  return parts.join('; ');
}

async function weiboStatus(id) {
  const errs = [];
  const v = await weiboVisitorGet().catch(() => ({ sub: '', subp: '' }));
  const ck = weiboCookieOf(v);

  if (ck) {
    try {
      const r = await wbRetry(() => fetch(
        'https://weibo.com/ajax/statuses/show?id=' + encodeURIComponent(id) + '&locale=zh-CN',
        {
          headers: {
            'User-Agent': UA_PC,
            Cookie: ck,
            Referer: 'https://weibo.com/',
            Accept: 'application/json, text/plain, */*',
            'X-Requested-With': 'XMLHttpRequest',
            'Accept-Language': 'zh-CN,zh;q=0.9'
          },
          signal: AbortSignal.timeout(12000)
        }
      ));
      const j = await r.json().catch(() => null);
      if (j && (j.idstr || j.id) && j.ok !== 0) return j;
      if (j && j.ok === 0) errs.push(j.message || '内容不可见');
    } catch (e) {
      errs.push('PC ' + (((e && e.message) || 'err') + '').slice(0, 24));
    }
  }

  try {
    const res = await wbRetry(() => fetch('https://m.weibo.cn/api/statuses/show?id=' + encodeURIComponent(id), {
      headers: WEIBO_M,
      signal: AbortSignal.timeout(10000)
    }));
    const j = await res.json().catch(() => null);
    if (j && j.id) return j;
    errs.push((j && j.msg) || '移动端无数据');
  } catch (e) {
    errs.push('移动 ' + (((e && e.message) || 'err') + '').slice(0, 24));
  }

  throw new Error('微博没返回数据（' + errs.join(' / ') + '）：可能已删除、设为私密，或该条只对关注者可见');
}

async function weiboLongText(id) {
  const v = await weiboVisitorGet().catch(() => ({ sub: '', subp: '' }));
  const ck = weiboCookieOf(v);
  if (ck) {
    try {
      const r = await fetch('https://weibo.com/ajax/statuses/longtext?id=' + encodeURIComponent(id), {
        headers: { 'User-Agent': UA_PC, Cookie: ck, Referer: 'https://weibo.com/', 'X-Requested-With': 'XMLHttpRequest' },
        signal: AbortSignal.timeout(8000)
      });
      const j = await r.json().catch(() => null);
      const t = j && j.data && (j.data.longTextContent || j.data.longTextContent2);
      if (t) return stripHtml(t);
    } catch {}
  }
  try {
    const res = await fetch('https://m.weibo.cn/statuses/extend?id=' + encodeURIComponent(id), {
      headers: WEIBO_M,
      signal: AbortSignal.timeout(8000)
    });
    const j = await res.json().catch(() => null);
    const t = j && j.data && (j.data.longTextContent || j.data.longTextContent2);
    return t ? stripHtml(t) : '';
  } catch {
    return '';
  }
}

async function weiboVideoByFid(fid) {
  const v = await weiboVisitorGet();
  if (!v || !v.sub) throw new Error('微博访客凭证获取失败，稍后重试');
  const payload = 'data=' + encodeURIComponent(JSON.stringify({ Component_Play_Playinfo: { oid: fid } }));
  const res = await fetch('https://weibo.com/tv/api/component?page=' + encodeURIComponent('/tv/show/' + fid), {
    method: 'POST',
    headers: {
      'User-Agent': UA_PC,
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: 'https://weibo.com/tv/show/' + fid,
      Accept: 'application/json, text/plain, */*',
      Cookie: weiboCookieOf(v)
    },
    body: payload,
    signal: AbortSignal.timeout(12000)
  });
  const j = await res.json().catch(() => null);
  const p = j && j.data && j.data.Component_Play_Playinfo;
  if (!p) {
    wbVisitor.exp = 0;
    throw new Error('微博视频号没取到播放地址，稍后重试或直接贴 m.weibo.cn 的帖子链接');
  }
  const urls = p.urls || {};
  const keys = Object.keys(urls);
  const rank = (k) => (/1080/.test(k) ? 3 : /720/.test(k) || /高清/.test(k) ? 2 : 1);
  keys.sort((a, b) => rank(b) - rank(a));
  const best = keys.length ? String(urls[keys[0]] || '').replace(/^\/\//, 'https://') : '';
  const cover = p.cover_image ? String(p.cover_image).replace(/^\/\//, 'https://') : '';
  return {
    platform: 'weibo',
    platformName: '微博',
    id: String(p.media_id || fid),
    title: stripHtml(p.text || '').slice(0, 80) || p.title || '微博视频',
    desc: stripHtml(p.text || ''),
    author: p.nickname || '微博用户',
    authorId: String(p.author_id || ''),
    authorUrl: p.author_id ? `https://m.weibo.cn/u/${p.author_id}` : '',
    avatar: p.avatar || '',
    type: '视频',
    duration: p.duration || p.duration_time || '—',
    like: bigNum(p.attitudes_count),
    comment: bigNum(p.comments_count),
    share: bigNum(p.reposts_count),
    collect: '—',
    publishTime: p.real_date ? localTime(p.real_date) : (p.date || ''),
    tags: [],
    videoUrl: best,
    images: [],
    cover,
    sourceUrl: `https://m.weibo.cn/detail/${p.mid || ''}`,
    kind: 'video'
  };
}

function weiboPicUrl(info, pid) {
  const u = (info && info.largest && info.largest.url) ||
    (info && info.mw2000 && info.mw2000.url) ||
    (info && info.original && info.original.url) ||
    (info && info.large && info.large.url) ||
    (pid ? `https://wx1.sinaimg.cn/large/${pid}.jpg` : '');
  return String(u || '').replace(/^\/\//, 'https://');
}

function weiboMediaOf(st) {
  const pi = (st && st.page_info) || {};
  const mi = pi.media_info || {};
  let videoUrl =
    mi.mp4_1080p_mp4 || mi.mp4_720p_mp4 || mi.stream_url_hd || mi.stream_url ||
    mi.mp4_hd_url || mi.mp4_sd_url || mi.h265_mp4_hd || mi.hevc_mp4_720p || '';
  if (!videoUrl && Array.isArray(mi.play_info) && mi.play_info[0]) {
    const p0 = mi.play_info[0];
    videoUrl = p0.stream_url || p0.url || (p0.urls && (p0.urls['mp4_720p'] || p0.urls[Object.keys(p0.urls)[0]])) || '';
  }
  if (!videoUrl && pi.urls) {
    if (Array.isArray(pi.urls) && pi.urls[0]) videoUrl = pi.urls[0].url || pi.urls[0].stream_url || '';
    else if (typeof pi.urls === 'object') {
      const ks = Object.keys(pi.urls || {});
      const best = ks.find((k) => /720|hd|高清/i.test(k)) || ks[0];
      if (best) videoUrl = pi.urls[best];
    }
  }
  const cover = (pi.page_pic && (pi.page_pic.url ||
    (pi.page_pic.pic_big && pi.page_pic.pic_big.url) ||
    (pi.page_pic.pic_bmiddle && pi.page_pic.pic_bmiddle.url))) || '';
  return {
    videoUrl: String(videoUrl || '').replace(/^\/\//, 'https://'),
    cover: String(cover || '').replace(/^\/\//, 'https://'),
    durationMs: Number(mi.duration) || 0
  };
}

function weiboMap(st) {
  const user = st.user || {};
  let text = stripHtml(st.text || '');
  const images = [];

  (st.pic_ids || []).forEach((pid) => {
    if (!pid) return;
    const u = weiboPicUrl(st.pic_infos && st.pic_infos[pid], pid);
    if (u && images.indexOf(u) < 0) images.push(u);
  });
  (st.pics || []).forEach((p) => {
    const u = (p && p.large && p.large.url) || (p && p.url) || '';
    const real = String(u || '').replace(/^\/\//, 'https://');
    if (real && images.indexOf(real) < 0) images.push(real);
  });

  let { videoUrl, cover, durationMs } = weiboMediaOf(st);

  const rt = st.retweeted_status || null;
  if (!videoUrl && !images.length && rt) {
    (rt.pic_ids || []).forEach((pid) => {
      if (!pid) return;
      const u = weiboPicUrl(rt.pic_infos && rt.pic_infos[pid], pid);
      if (u && images.indexOf(u) < 0) images.push(u);
    });
    const rtm = weiboMediaOf(rt);
    if (rtm.videoUrl) { videoUrl = rtm.videoUrl; cover = cover || rtm.cover; durationMs = rtm.durationMs || durationMs; }
  }
  if (!cover && images.length) cover = images[0];
  if (!text && rt) text = stripHtml(rt.text || '');

  const isVideo = !!videoUrl;
  const type = isVideo ? '视频' : images.length ? '图集' : '图文';
  const firstLine = (text.split('\n').filter((x) => x.trim())[0] || '微博').slice(0, 60);

  return {
    platform: 'weibo',
    platformName: '微博',
    id: String(st.id || st.mid || ''),
    title: firstLine,
    desc: text,
    author: user.screen_name || '微博用户',
    authorId: String(user.id || ''),
    authorUrl: user.id ? `https://m.weibo.cn/u/${user.id}` : '',
    avatar: user.profile_image_url || '',
    type,
    duration: isVideo ? (durationMs > 1000 ? mmss(durationMs / 1000) : '—') : images.length ? images.length + ' 张' : '—',
    like: bigNum(st.attitudes_count),
    comment: bigNum(st.comments_count),
    share: bigNum(st.reposts_count),
    collect: '—',
    publishTime: (() => {
      const s = String(st.created_at || '');
      const d = new Date(s.replace(/\s+\+0800\s+/, ' '));
      if (!isNaN(d.getTime())) {
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      }
      return s;
    })(),
    tags: (text.match(/#([^#\n]{1,20})#/g) || []).slice(0, 8).map((s) => s.replace(/#/g, '')),
    videoUrl,
    images,
    cover,
    sourceUrl: (st.mblogid && user.id)
      ? `https://weibo.com/${user.id}/${st.mblogid}`
      : `https://m.weibo.cn/detail/${st.id || st.mid || ''}`,
    kind: isVideo ? 'video' : images.length ? 'images' : 'article'
  };
}

async function weiboParse(raw) {
  let picked = weiboPick(raw);
  if (picked.kind === 'short') {
    const fin = await followRedirects(picked.short);
    picked = weiboPick(fin);
    if (!picked || picked.kind === 'unknown' || picked.kind === 'short') {
      const m = fin.match(/(\d{10,25})/);
      if (m) picked = { kind: 'status', id: m[1] };
    }
  }
  if (picked && picked.kind === 'fid') {
    const data = await weiboVideoByFid(picked.fid);
    return { data, strategy: 'weibo-video-fid' };
  }
  if (!picked || picked.kind !== 'status') {
    throw new Error('没认出这条微博地址，请贴 m.weibo.cn/detail/… 或 weibo.com/用户ID/… 的完整链接');
  }
  const st = await weiboStatus(picked.id);
  if (st.isLongText) {
    const long = await weiboLongText(st.id || picked.id);
    if (long && long.length > stripHtml(st.text).length) st.text = long;
  }
  const data = weiboMap(st);
  return { data, strategy: 'weibo-show' };
}

/* ================= 小红书（图文 / 视频） =================
 * 实测结论（2026-12 复核）：
 *  · 只贴 explore/<id> 不带 token → 平台一律丢到 /404?error_code=300031「当前笔记暂时无法浏览」，
 *    桌面 UA 更进一步直接跳 /login。xsec_token 是硬门槛。
 *  · 带 token 时走「移动端 H5」入口（discovery/item/<id>?xsec_token=…，iPhone UA）能拿到
 *    window.__INITIAL_STATE__ 里的完整笔记：noteData.data.noteData。
 *  · 图片：im.fileId 拼 https://sns-img-qc.xhscdn.com/<fileId> 就是原图（无水印）；
 *    infoList 里 H5_DTL 同尺寸、H5_PRV 是小图、CRD_WM_* 才是烧了水印的那档，一律不用。
 *  · 视频：note.video.media.stream 的 h264/h265，取码率最高的 masterUrl 即无水印源。
 * ===================================================== */

const XHS_H5_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

function xhsPick(raw) {
  const s = String(raw || '').trim().replace(/&amp;/g, '&');
  let token = '';
  let m = s.match(/xsec_token(?:=|%3D)([^&\s"'<>，。；]+)/i);
  if (m) {
    token = m[1];
    try { token = decodeURIComponent(token); } catch (e) {}
    token = token.replace(/%3D$/i, '=').replace(/[）)】\]>]+$/, '');
  }
  let source = '';
  m = s.match(/xsec_source(?:=|%3D)([A-Za-z0-9_\-]+)/i);
  if (m) source = m[1];
  if (!source) source = 'pc_share';

  let id = '';
  /* 必须先认路径里的 id：App 分享链接尾部带 share_id=（32 位 hex），
     按「最后一个 24 位 hex」去取会把 share_id 的前 24 位当成笔记 id，
     于是请求了一篇不存在的笔记，平台一律回 /404/sec_ 页面 —— 短链全失败就是这么来的。 */
  const idPath = s.match(/\/(?:explore|discovery\/item|item)\/([0-9a-f]{24})/i);
  if (idPath) {
    id = idPath[1].toLowerCase();
  } else if (/^\s*[0-9a-f]{24}\s*$/i.test(s)) {
    id = s.trim().toLowerCase();
  }
  if (id) return { id, token, source };

  const short = (s.match(/https?:\/\/(?:xhslink\.(?:com|cn)|xhs\.cn|www\.xiaohongshu\.com\/[a-z]{1,3})\/[^\s"'<>，。；、]+/i) || [])[0];
  if (short) return { short, token, source };
  if (token) return { id: '', token, source, short: '' };
  return null;
}

// window.__INITIAL_STATE__ 后面是一大坨 JSON，正则截不住，按花括号配平切
function xhsStateJson(html) {
  const src = String(html || '');
  const i = src.indexOf('window.__INITIAL_STATE__');
  if (i < 0) return '';
  const start = src.indexOf('=', i) + 1;
  let depth = 0, inStr = false, esc = false;
  for (let p = start; p < src.length; p++) {
    const ch = src[p];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, p + 1);
    }
  }
  return '';
}

function xhsFindNote(obj, depth) {
  if (!obj || typeof obj !== 'object' || depth > 8) return null;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length && i < 12; i++) {
      const r = xhsFindNote(obj[i], depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (obj.noteId && (obj.imageList || obj.video || obj.desc || obj.title)) return obj;
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (v && typeof v === 'object') {
      const r = xhsFindNote(v, depth + 1);
      if (r) return r;
    }
  }
  return null;
}

function xhsImageUrl(im) {
  const https = (u) => String(u || '').replace(/^http:/, 'https:');
  const fid = String((im && im.fileId) || '').replace(/^\/+/, '');
  const infos = (im && im.infoList) || [];
  let big = '';
  for (const scene of ['H5_DTL', 'WB_DFT', 'CRD_DFT_1', 'CRD_DFT']) {
    const hit = infos.find((x) => x && x.imageScene === scene && x.url);
    if (hit) { big = https(hit.url); break; }
  }
  if (fid) return 'https://sns-img-qc.xhscdn.com/' + fid;
  if (big) return big;
  return https(im && (im.url || (im.infoList && im.infoList[0] && im.infoList[0].url)));
}

/* 小红书视频两条源：media.stream 的转码档烧了水印且最高只到 720P；
 * video.consumer.originVideoKey 是用户上传原片，无水印、原分辨率原码率（实测 1080P/39Mbps 对比 720P/0.5Mbps）。
 * originVideoKey 拼到 sns-video-bd.xhscdn.com 直接 200；qc 域名 403，别用。 */
function xhsVideoUrl(note) {
  const v = (note && note.video) || {};
  const ovk = String((v.consumer && v.consumer.originVideoKey) || '').replace(/^\/+/, '');
  if (ovk) return 'https://sns-video-bd.xhscdn.com/' + ovk;
  const st = (v.media && v.media.stream) || {};
  const pool = [].concat(st.h264 || [], st.h265 || [], st.av1 || [], st.h266 || []);
  const score = (x) => Number(x && (x.avgBitrate || x.videoBitrate || x.bitrate)) || 0;
  pool.sort((a, b) => score(b) - score(a));
  const best = pool[0];
  let u = (best && (best.masterUrl || (best.backupUrls || [])[0])) || '';
  if (!u) u = v.url || '';
  return String(u || '').replace(/^http:/, 'https:');
}

/* 「能播档」：media.stream.h264 的转码流（sns-video-*.xhscdn.com/stream/...）。
 * 原片常是 H.265(HEVC)，Chrome / 安卓自带浏览器 / 微信内嵌解不了，表现就是「有画面没声音」或黑屏；
 * h264 档 = 1~3MB、720P、带 aac 音轨、无角标，点开就有声。原片仍作「原画」档供下载。 */
/* 探原片编码：Range 读 mp4 头/尾，找 stsd 里的 hvc1/hev1（HEVC）还是 avc1（H.264）。
 * 只有 HEVC 才降级到转码档（转码档带平台角标），h264 原片仍用无水印原画预览。 */
async function xhsProbeCodec(url) {
  if (!url) return '';
  const look = async (range) => {
    const r = await fetch(url, { headers: { Range: range }, signal: AbortSignal.timeout(6000) });
    if (!r.ok && r.status !== 206) return '';
    const ab = await r.arrayBuffer();
    const b = new Uint8Array(ab);
    let s = '';
    const step = 4096;
    for (let i = 0; i < b.length; i += step) s += String.fromCharCode.apply(null, b.subarray(i, Math.min(i + step, b.length)));
    return s;
  };
  try {
    const head = await look('bytes=0-65535');
    if (head) {
      if (/hvc1|hev1/.test(head)) return 'hevc';
      if (/avc1|avc3/.test(head)) return 'h264';
    }
    const tail = await look('bytes=-262144');
    if (tail) {
      if (/hvc1|hev1/.test(tail)) return 'hevc';
      if (/avc1|avc3/.test(tail)) return 'h264';
    }
  } catch (e) {}
  return '';
}

/* 自研「原画有没有音轨」探测：头 256KB、尾 512KB 各扫一次 moov 里的 handler / 编码串。
   小红书少数作品的「原画」是纯视频流（声音挂在另一条 DASH 音轨上），
   预览就会出现「有画面没声音」。先判出来，前端才能如实标注，用户也不会以为站点坏了。 */
async function xhsProbeAudio(url) {
  if (!url) return '';
  const look = async (range) => {
    const r = await fetch(url, { headers: { Range: range }, signal: AbortSignal.timeout(6000) });
    if (!r.ok && r.status !== 206) return '';
    const ab = await r.arrayBuffer();
    const b = new Uint8Array(ab);
    let s = '';
    const step = 4096;
    for (let i = 0; i < b.length; i += step) s += String.fromCharCode.apply(null, b.subarray(i, Math.min(i + step, b.length)));
    return s;
  };
  try {
    const head = await look('bytes=0-262143');
    if (head) {
      if (head.indexOf('soun') >= 0 || head.indexOf('mp4a') >= 0 || head.indexOf('Opus') >= 0) return 'yes';
      if (head.indexOf('vide') >= 0 || /avc1|hvc1|hev1/.test(head)) return 'no';
    }
    const tail = await look('bytes=-524288');
    if (tail) {
      if (tail.indexOf('soun') >= 0 || tail.indexOf('mp4a') >= 0 || tail.indexOf('Opus') >= 0) return 'yes';
      if (tail.indexOf('vide') >= 0 || /avc1|hvc1|hev1/.test(tail)) return 'no';
    }
  } catch (e) {}
  return '';
}

function xhsVideoVariants(note) {
  const v = (note && note.video) || {};
  const ovk = String((v.consumer && v.consumer.originVideoKey) || '').replace(/^\/+/, '');
  const origin = ovk ? 'https://sns-video-bd.xhscdn.com/' + ovk : '';
  const st = (v.media && v.media.stream) || {};
  const score = (x) => Number(x && (x.avgBitrate || x.videoBitrate || x.bitrate)) || 0;
  const pool = (st.h264 || []).slice().sort((a, b) => score(b) - score(a));
  let compat = '', compatBytes = 0;
  for (const it of pool) {
    const u = String((it && (it.masterUrl || (it.backupUrls || [])[0])) || '').replace(/^http:/, 'https:');
    if (u) { compat = u; compatBytes = Number(it.size || 0) || 0; break; }
  }
  /* WEB 档：平台自己转好的 720P（streamDesc 形如 MP4_WEB_537_h5），实测画面无水印、H.265 封装。
     它比 MINI_APP 档（259，画面烧了小角标）干净，正好拿来当服务端「兼容转码」的源：
     转成 H.264 后既无水印、又有声音、又能被任何浏览器播。 */
  let web = '', webBytes = 0;
  const h265 = (st.h265 || []).slice().sort((a, b) => score(b) - score(a));
  for (const it of h265) {
    const u = String((it && (it.masterUrl || (it.backupUrls || [])[0])) || '').replace(/^http:/, 'https:');
    if (!u) continue;
    const isWeb = /WEB/i.test(String((it && it.streamDesc) || ''));
    if (isWeb) { web = u; webBytes = Number(it.size || 0) || 0; break; }
    if (!web) { web = u; webBytes = Number(it.size || 0) || 0; }
  }
  return { origin, compat, compatBytes, web, webBytes };
}

/* 同一个原片在不同 CDN 域名上的出口速度差别很大（实测 sns-video-bd 慢到拉不完、
   sns-video-hw 能跑到 4MB/s），转码前统一换到最快的那个域名。 */
function xhsFastHost(u) {
  return String(u || '').replace(/^https?:\/\/[a-z0-9-]+\.xhscdn\.com\//i, 'https://sns-video-hw.xhscdn.com/');
}

/* 只取大小做决策，几毫秒就回；拿不到就返回 0（按「不转」处理，宁可不给入口也别让人干等） */
async function xhsHeadSize(url) {
  try {
    const r = await fetch(url, {
      method: 'HEAD',
      headers: { 'User-Agent': XHS_H5_UA, Referer: 'https://www.xiaohongshu.com/' },
      signal: AbortSignal.timeout(4000)
    });
    if (!r.ok) return 0;
    return Number(r.headers.get('content-length') || 0) || 0;
  } catch (e) { return 0; }
}

// 笔记页本身 300~600ms；风控会偶发把单次请求丢到 /404/sec_，退避重试能救回来，预算给足 24 秒
const XHS_TRY_TIMEOUT = 8000;
const XHS_TOTAL_BUDGET = 24000;

// 小红书按 IP 秒级限流：退避 0.9s → 2.2s → 3.4s
async function xhsTryFetch(url, deadline, cookie) {
  let last = null;
  const end = deadline || Date.now() + XHS_TOTAL_BUDGET;
  const waits = [0, 900, 2200, 3400];
  for (let i = 0; i < 4; i++) {
    const left = end - Date.now();
    if (left < 1200) break;
    if (waits[i]) await new Promise((r) => setTimeout(r, Math.min(waits[i], Math.max(0, left - 900))));
    try {
      const hd = {
        'User-Agent': XHS_H5_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Cache-Control': 'no-cache',
        Referer: 'https://www.xiaohongshu.com/'
      };
      if (cookie) hd.Cookie = cookie;
      const res = await fetch(url, {
        headers: hd,
        redirect: 'follow',
        signal: AbortSignal.timeout(Math.min(XHS_TRY_TIMEOUT, left))
      });
      const html = await res.text();
      const finalUrl = res.url || url;
      last = { finalUrl, html, status: res.status };
      if (html && html.indexOf('noteId') >= 0 && !/\/404\/sec_/.test(finalUrl)) return last;
    } catch (e) {
      last = { error: (e && e.message) || '请求失败', finalUrl: url, html: '', status: 0 };
    }
  }
  return last || { finalUrl: url, html: '', status: 0 };
}

async function xhsParse(raw, cookie) {
  const picked = xhsPick(raw);
  if (!picked) {
    throw new Error('没认出小红书链接。请在 App 里点「分享 → 复制链接」，把整段文字（自带 xsec_token）粘进来。');
  }

  let id = picked.id || '';
  let token = picked.token || '';
  let source = picked.source || 'pc_share';

  if (!id && picked.short) {
    try {
      const fin = await followRedirects(picked.short);
      const again = xhsPick(fin);
      if (again) {
        id = again.id || id;
        token = token || again.token || '';
        source = again.source || source;
      }
    } catch (e) {}
  }
  if (!id) {
    throw new Error('这条短链没跳到笔记页（可能已过期）。请重新在 App 里「分享 → 复制链接」再粘一次。');
  }

  /* 既没有 xsec_token 也没有 Cookie：小红书对机房出口一律跳人机校验页，
     三条入口实测全失败，只会让用户干等十几秒，直接给出能照做的提示 */
  if (!token && !cookie) {
    throw new Error('这条链接里没有 xsec_token（在网页端复制的链接都没有），小红书会直接当机器访问挡掉。请在 App 里点「分享 → 复制链接」，把整段文字粘进来；或者点「填入小红书 Cookie」用你自己的登录身份解析。');
  }

  const qs = (src) => '?xsec_token=' + encodeURIComponent(token) + '&xsec_source=' + src;
  const targets = [];
  if (token) {
    targets.push('https://www.xiaohongshu.com/discovery/item/' + id + qs(source || 'app_share'));
    if (source !== 'app_share') targets.push('https://www.xiaohongshu.com/discovery/item/' + id + qs('app_share'));
    targets.push('https://www.xiaohongshu.com/explore/' + id + qs(source || 'pc_share'));
  } else {
    /* 没有 token 也没有 Cookie 时，小红书几乎只会回人机校验页；只试探一次，别让用户干等十几秒 */
    targets.push('https://www.xiaohongshu.com/explore/' + id);
  }

  let note = null;
  let lastFail = '';
  const budget = Date.now() + (token || cookie ? XHS_TOTAL_BUDGET : 4500);
  for (const u of targets) {
    if (Date.now() > budget - 1200) { lastFail = lastFail || 'timeout'; break; }
    const got = await xhsTryFetch(u, budget, cookie);
    const finalUrl = String(got.finalUrl || '');
    if (!got.html) { lastFail = 'connect'; continue; }
    if (/\/login/.test(finalUrl)) { lastFail = 'login'; continue; }
    if (/\/404\/sec_/.test(finalUrl)) { lastFail = 'sec'; continue; }
    if (/error_code=300031|error_msg=%E5%BD%93%E5%89%8D/.test(finalUrl)) { lastFail = '300031'; continue; }
    const jsonText = xhsStateJson(got.html);
    if (!jsonText) { lastFail = 'no-state'; continue; }
    let st = null;
    try { st = JSON.parse(jsonText.replace(/\bundefined\b/g, 'null')); } catch (e) { st = null; }
    if (!st) { lastFail = 'json'; continue; }
    const hit = xhsFindNote(st, 0);
    if (hit) { note = hit; break; }
    lastFail = 'no-note';
  }

  if (!note) {
    if (!token && !cookie) throw new Error('这条是网页端链接（不带 xsec_token），小红书会直接跳到人机校验页，服务器拿不到内容。点下面的「填入小红书 Cookie」用你浏览器的登录身份解析，或者回 App 里「分享 → 复制链接」粘整段文字。');
    if (!token) throw new Error('带了 Cookie 但平台仍没给笔记数据：Cookie 可能已过期，重新复制一次；或者回 App 里「分享 → 复制链接」粘整段文字。');
    if (lastFail === 'login') throw new Error('小红书把这次请求跳到登录页（IP 风控）。换条网络 / 稍后再试，或者重新从 App 复制一次链接（token 有时效，通常 1~7 天）。');
    if (lastFail === '300031') throw new Error('这篇笔记要求有效 token：当前 xsec_token 已过期或与笔记不匹配。请重新在 App 里「分享 → 复制链接」。');
    if (lastFail === 'sec') throw new Error('小红书这次没给笔记页（跳到 /404/sec_ 校验页）：常见于同一时间解析太多条（IP 被限流），也可能是这篇已删除/设私密。等 10 秒后再点一次；仍不行就重新从 App 复制分享链接。');
    if (lastFail === 'timeout') throw new Error('小红书这次连接挂住了（15 秒没吐数据就被掐掉）。再点一次解析；连续挂就换条网络，或者重新从 App 复制一次链接。');
    if (lastFail === 'no-note') throw new Error('小红书页面能打开，但没有笔记数据（笔记可能被删/设私密，或 token 失效）。请重新复制分享链接再试。');
    throw new Error('小红书这次没取到内容（' + (lastFail || '未知原因') + '）。重新从 App 复制链接再试一次。');
  }

  const images = [];
  (note.imageList || []).forEach((im) => {
    const u = xhsImageUrl(im);
    if (u && images.indexOf(u) < 0) images.push(u);
  });

  const xv = xhsVideoVariants(note);
  const videoUrl = xv.origin || xv.compat;
  /* HEVC 原片在 Chrome / 安卓自带浏览器 / 微信里解不出画面（有画面没声音、或黑屏），
     只有这种才把预览降级到 h264 转码档；h264 原片继续用无水印原画预览。 */
  const xhsCodec = xv.origin ? await xhsProbeCodec(xv.origin) : '';
  const xhsHevc = xhsCodec === 'hevc';
  const xhsOriginAudio = xv.origin ? await xhsProbeAudio(xv.origin) : '';
  /* H.265 原片多数浏览器解不出画面（只出声不出画），而平台的 MINI_APP 转码档又烧了角标。
     解法：拿平台自己的 WEB 档（无水印，H.265 小文件）在服务端转成 H.264，预览和下载都用它，
     做到「无水印 + 有声 + 能播」；原画档继续保留给要 4K 无损的人。 */
  /* 转码源优先级：平台 WEB 档（无水印小档，最省时间）→ 原片（同样无水印，
     只有短视频能这么干，长片会让成品超出发送上限，由转码端按实际时长拒掉并回退）。 */
  let xhsTxSrc = xhsFastHost(xv.web);
  if (!xhsTxSrc && xhsHevc && xv.origin) {
    /* 4K 原片动辄 50MB+：服务端下载 + 转码会顶到函数时限，转不出来还让用户干等。
       先 HEAD 问一下大小，只接 20MB 以内的原片当转码源（4K 短原片基本都在这个之上）。 */
    const sz = await xhsHeadSize(xv.origin);
    if (sz > 0 && sz <= 72 * 1024 * 1024) xhsTxSrc = xhsFastHost(xv.origin);
  }
  /* 超过 150 秒的不预置转码入口：成品必然超出发送上限，给了也只会转失败。 */
  const xhsDur0 = Number((note.video && note.video.capa && note.video.capa.duration) ||
    (note.video && note.video.media && note.video.media.video && note.video.media.video.duration) || 0);
  const xhsTranscode = (xhsTxSrc && xhsDur0 <= 150) ? '/api/xhs-h264?src=' + encodeURIComponent(xhsTxSrc) : '';
  const playUrl = xhsTranscode || xv.origin || xv.compat;
  const coverFile = (note.cover && note.cover.fileId) || '';
  const cover = coverFile ? 'https://sns-img-qc.xhscdn.com/' + String(coverFile).replace(/^\/+/, '') : (images[0] || '');

  const inter = note.interactInfo || {};
  const isVideo = !!videoUrl || note.type === 'video';
  // 视频笔记的 imageList 只有一张封面图：不当图集抛给前端，否则点图走成图集、按钮写成「下载全部图片」
  if (videoUrl) images.length = 0;
  const desc = String(note.desc || '').trim();
  const plainDesc = desc.replace(/#[^#\n]{1,30}\[话题\]#/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();
  const title = String(note.title || '').trim() || (plainDesc.split('\n')[0] || '').slice(0, 60) || (isVideo ? '小红书视频' : '小红书图文');
  const user = note.user || {};
  const durSec = Number((note.video && note.video.capa && note.video.capa.duration) ||
    (note.video && note.video.media && note.video.media.video && note.video.media.video.duration) || 0);
  const two = (n) => String(n).padStart(2, '0');
  const durationText = durSec > 0 ? two(Math.floor(durSec / 60)) + ':' + two(Math.round(durSec % 60)) : '—';

  return {
    strategy: 'xiaohongshu-h5',
    data: {
      platform: 'xhs',
      platformName: '小红书',
      id: note.noteId || id,
      title,
      desc,
      author: user.nickName || user.nickname || '小红书用户',
      authorId: user.userId || '',
      authorUrl: user.userId ? `https://www.xiaohongshu.com/user/profile/${user.userId}` : '',
      avatar: user.avatar || '',
      type: isVideo ? '视频' : '图集',
      duration: isVideo ? durationText : images.length + ' 张',
      like: bigNum(inter.likedCount),
      comment: bigNum(inter.commentCount),
      share: bigNum(inter.shareCount),
      collect: bigNum(inter.collectedCount),
      publishTime: note.time ? localTime(Math.floor(Number(note.time) / 1000)) : '',
      tags: (note.tagList || []).map((t) => t && t.name).filter(Boolean).slice(0, 10),
      videoUrl,
      quality: videoUrl ? 'origin' : '',
      qualityLabel: videoUrl ? '原画 无水印' : '',
      /* 两档：原画（originVideoKey，无水印，可能是 HEVC）+ 流畅（h264 转码流，能播有声） */
      qualities: (function () {
        const qs = [];
        const du = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : (n >= 1024 ? Math.round(n / 1024) + ' KB' : ''));
        if (xv.origin) qs.push({
          label: '原画 无水印' + (xhsHevc ? '（H.265）' : '') +
            (xhsOriginAudio === 'yes' ? ' · 含原声' : (xhsOriginAudio === 'no' ? ' · 源无音轨' : '')),
          url: xv.origin, size: '', audio: xhsOriginAudio
        });
        if (xhsTranscode) qs.push({ label: '兼容 720P · 无水印有声', url: xhsTranscode, size: du(xv.webBytes) });
        else if (xv.compat && xv.compat !== xv.origin) qs.push({ label: '流畅 720P', url: xv.compat, size: du(xv.compatBytes), wm: true });
        return qs;
      })(),
      playUrl,
      downloadUrl: playUrl,
      transcodeUrl: xhsTranscode,
      compatUrl: xv.compat && xv.compat !== xv.origin ? xv.compat : '',
      videoCodec: xhsCodec,
      audioTrack: xhsOriginAudio,
      images,
      cover: cover || images[0] || '',
      sourceUrl: `https://www.xiaohongshu.com/explore/${note.noteId || id}`,
      kind: isVideo ? 'video' : 'images'
    }
  };
}

/* ---------------- 统一入口 ---------------- */

const RE_KS = /kuaishou\.com|gifshow\.com|chenzhongtech\.com|kwai\.com/i;
const RE_WEIBO = /weibo\.(?:com|cn)|video\.weibo\.com|t\.cn\//i;
const RE_XHS = /xiaohongshu\.com|xhslink\.(?:com|cn)|rednote\.com/i;
const RE_BILI = /bilibili\.com|b23\.tv|bili2233\.cn|\bBV[0-9A-Za-z]{10}\b|\bav\d{5,}\b/i;


/* ---------------------------------------------------------------
 * 通用兜底：任何不在专门清单里的链接，抓分享页 HTML 从 meta/JSON-LD/内联 JSON 取媒体。
 * 放在 Node 端（Vercel）跑，没有 Workers 那 10ms CPU 限制，可以全量扫描。
 * ------------------------------------------------------------- */
const GEN_BLOCK = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.0\.0\.0|\[?::1\]?$)/i;

/* 已知是纯前端渲染壳 / 必须签名才能拿数据的站：通用通道对它们只会捞到推荐位里的
   无关片段（给错视频比报错更糟），所以直接不接，让上层给准确原因。 */
const GEN_SPA = /^(?:haokan\.baidu\.com|www\.ixigua\.com|m\.ixigua\.com|v\.ixigua\.com|h5\.pipix\.com|www\.pipix\.com|www\.acfun\.cn|m\.acfun\.cn|www\.tiktok\.com|vt\.tiktok\.com|vm\.tiktok\.com|m\.tiktok\.com|x\.com|www\.x\.com|twitter\.com|www\.twitter\.com|www\.instagram\.com|www\.youtube\.com|youtu\.be)$/i;

function genUnesc(v) {
  return String(v == null ? '' : v)
    .replace(/\\u002F/gi, '/').replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/').replace(/\\"/g, '"')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#x2F;/gi, '/').trim();
}

function genMetaMap(html) {
  const out = {};
  const re = /<meta\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[0];
    const k = (tag.match(/(?:property|name|itemprop)\s*=\s*["']([^"']+)["']/i) || [])[1];
    const v = (tag.match(/content\s*=\s*["']([^"']*)["']/i) || [])[1];
    if (k && v && !out[k.toLowerCase()]) out[k.toLowerCase()] = genUnesc(v);
  }
  return out;
}

function genJsonLd(html) {
  const out = { video: '', image: '', title: '', desc: '' };
  const re = /<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi;
  let m, guard = 0;
  while ((m = re.exec(html)) && guard++ < 20) {
    let obj;
    try { obj = JSON.parse(m[1].trim()); } catch (e) { continue; }
    const base = Array.isArray(obj) ? obj.slice(0, 20) : [obj];
    const list = base.slice();
    for (const it of base) {
      if (it && Array.isArray(it['@graph'])) {
        for (const g of it['@graph']) if (g && list.length < 60 && list.indexOf(g) < 0) list.push(g);
      }
    }
    for (const it of list) {
      if (!it || typeof it !== 'object') continue;
      const cu = it.contentUrl || it.embedUrl || '';
      if (typeof cu === 'string' && /^https?:/.test(cu) && !out.video && /video/i.test(String(it['@type'] || ''))) out.video = cu;
      const th = it.thumbnailUrl || it.image || '';
      const thStr = typeof th === 'string' ? th : (th && th.url) || '';
      if (thStr && !out.image) out.image = thStr;
      if (it.name && !out.title) out.title = String(it.name);
      if (it.description && !out.desc) out.desc = String(it.description);
    }
  }
  return out;
}

function genInline(html) {
  /* 通用页面媒体提取：把页面里所有可能是正片的地址按可信度排序，取分最高的一条。
     比只抓第一处匹配稳得多——很多站页面里先出现的是推荐位/预览片。 */
  const cands = [];
  const push = (raw) => {
    let v = genUnesc(raw);
    v = v.replace(/\\u0026/g, '&').replace(/\\u003d/g, '=');
    if (!/^https?:\/\//i.test(v)) return;
    if (!/\.mp4|\.m3u8|\.m4v|videoplayback|\/video\/tos|douyinvod|ixigua\.com/i.test(v)) return;
    if (cands.indexOf(v) < 0) cands.push(v);
  };
  let m, g = 0;
  const tagRe = /<(?:video|source)\b[^>]*?\bsrc\s*=\s*["']([^"']{8,900})["']/gi;
  while ((m = tagRe.exec(html)) && g++ < 60) push(m[1]);
  g = 0;
  const fieldRe = /"(?:playAddr|play_addr|video_url|videoUrl|masterUrl|master_url|playUrl|play_url|srcUrl|baseUrl|mainUrl|contentUrl|remoteUrl)"\s*:\s*"([^"]{10,900})"/gi;
  while ((m = fieldRe.exec(html)) && g++ < 300) push(m[1]);
  g = 0;
  const rawRe = /(https?:\\?\/\\?\/[^\s"'\\<>]{10,700}\.(?:mp4|m3u8|m4v)(?:\?[^\s"'\\<>]*)?)/gi;
  while ((m = rawRe.exec(html)) && g++ < 200) push(m[1]);
  if (!cands.length) return '';
  const bad = /\/video\/6s\/|highlight-video|preview|trailer|\bthumb\b|poster|sprite/i;
  const score = (u) => {
    let s = 0;
    if (/\.mp4(?:\?|$)/i.test(u)) s += 6;
    else if (/\.m3u8/i.test(u)) s += 3;
    if (bad.test(u)) s -= 10;
    if (/(?:1080|720|origin|_hd|hd_|playwm)/i.test(u)) s += 1;
    return s;
  };
  const ranked = cands.map((u, i) => ({ u, s: score(u) - i * 0.01 })).sort((x, y) => y.s - x.s);
  return ranked.length ? ranked[0].u : '';
}

export async function genericParse(link) {
  let u;
  try { u = new URL(link); } catch (e) { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  if (GEN_BLOCK.test(u.hostname)) return null;
  if (GEN_SPA.test(u.hostname)) return null;

  let html = '';
  let finalUrl = u.toString();
  try {
    const r = await fetch(finalUrl, {
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
      },
      signal: AbortSignal.timeout(12000)
    });
    finalUrl = r.url || finalUrl;
    const ct = r.headers.get('content-type') || '';
    if (!/html|json|text|xml/i.test(ct)) return null;
    html = (await r.text()).slice(0, 600000);
  } catch (e) {
    return null;
  }
  if (!html) return null;

  const meta = genMetaMap(html);
  const ld = genJsonLd(html);
  let host = '';
  try { host = new URL(finalUrl).hostname.replace(/^www\./, ''); } catch (e) { host = ''; }

  let video = genUnesc(meta['og:video:secure_url'] || meta['og:video:url'] || meta['og:video'] || meta['twitter:player:stream'] || '');
  if (video && !/^https?:\/\//.test(video)) video = '';
  if (!video && ld.video) video = ld.video;
  if (!video) video = genInline(html);

  let image = genUnesc(meta['og:image:secure_url'] || meta['og:image'] || meta['twitter:image'] || '');
  if (!image && ld.image) image = ld.image;
  if (image && !/^https?:\/\//.test(image)) image = '';
  if (!video && !image) {
    const m = html.match(/(https?:\\?\/\\?\/[^\s"'\\<>]{10,600}\.(?:jpg|jpeg|png|webp)(?:\?[^\s"'\\<>]*)?)/i);
    if (m) image = genUnesc(m[1]);
  }
  if (!video && !image) return null;

  let title = genUnesc(meta['og:title'] || meta['twitter:title'] || ld.title ||
    ((html.match(/<title[^>]*>([\s\S]{0,200}?)<\/title>/i) || [])[1] || '')).replace(/\s+/g, ' ').trim();
  let desc = genUnesc(meta['og:description'] || meta['twitter:description'] || meta['description'] || ld.desc || '');
  if (!title || title.length < 4) {
    const tm = html.match(/"(?:title|headline|videoTitle|video_name)"\s*:\s*"([^"]{4,120})"/);
    if (tm) title = genUnesc(tm[1]);
  }
  if (!/[\u4e00-\u9fa5]/.test(title) && /[\u4e00-\u9fa5]/.test(desc) && desc.length < 120) {
    const t = title; title = desc; desc = t;
  }

  const siteName = genUnesc(meta['og:site_name'] || '') || host;
  const data = {
    platform: 'generic',
    platformName: (siteName || '通用').slice(0, 16),
    id: '',
    title: (title || '（该页面没有标题）').slice(0, 200),
    desc: String(desc || '').slice(0, 3000),
    author: genUnesc(meta['article:author'] || meta['og:article:author'] || ''),
    authorUrl: '',
    type: video ? '视频' : '图集',
    duration: '',
    like: '—', comment: '—', share: '—', collect: '—',
    publishTime: genUnesc(meta['article:published_time'] || meta['og:release_date'] || ''),
    tags: [],
    videoUrl: video || '',
    images: video ? [] : [image],
    cover: image || '',
    sourceUrl: finalUrl,
    note: '通用兜底：该平台没有专门通道，取的是页面公开的媒体地址'
  };
  return data;
}

export async function parseAny(raw, opts = {}) {
  const s = String(raw || '').trim();
  if (!s) throw new Error('传 url：链接 / 整段分享文案 / 作品 ID');

  /* 抖音短链（v.douyin.com / iesdouyin 分享页）：先跟随 302 拿作品 ID；
     拿不到就是短链过期（抖音会把它跳回首页），给准确说法，别掉进通用抓取那句“没有可提取的媒体” */
  if (/v\.douyin\.com|iesdouyin\.com\/share|douyin\.com\/share\/(?:video|note|slides)/i.test(s)) {
    const sid = await Promise.race([
      douyinResolveShort(s).catch(() => ''),
      new Promise((r) => setTimeout(() => r(''), 9000)),
    ]) || ((s.match(/(?:video|note|slides)\/(\d{15,25})/) || [])[1] || '');
    if (!sid) throw new Error('这条抖音短链已经过期（抖音把它跳回了首页）。请在抖音里重新点「分享 → 复制链接」，把新的整段文案粘进来。');
    const { data } = await douyinParse(sid);
    try { await attachDouyinQualities(data); } catch (e) { /* 分档探测失败不影响主结果 */ }
    return data;
  }

  if (RE_BILI.test(s)) {
    /* 用户给了自己的 B站 登录态：本机（Vercel 出口）直接问官方，能拿 1080P+/4K */
    if (opts.biliCookie) {
      return await biliParse(s, opts.biliCookie);
    }
    const relay = String(opts.biliRelay || '').replace(/\/+$/, '');
    if (!relay) {
      const e = new Error('B站 需要独立中继（BILI_RELAY）：官方接口按出口 IP 封，普通服务器一律 412。见项目 bili-api');
      e.code = 'NEED_RELAY';
      throw e;
    }
    const r = await fetch(relay + '/parse?url=' + encodeURIComponent(s), { signal: AbortSignal.timeout(25000) });
    const j = await r.json().catch(() => null);
    if (!j || !j.ok) throw new Error('B站 中继失败：' + ((j && j.error) || ('HTTP ' + r.status)));
    return j.data;
  }

  if (RE_KS.test(s)) {
    const got = ksId(s);
    if (got.error) throw new Error(got.error);
    let id = got.id || '';
    if (!id && got.short) id = await ksResolveShort(got.short);
    if (!id) throw new Error('快手短链没能跳转到作品页，请直接粘 short-video 长链接');
    return (await ksParse(id)).data;
  }

  if (RE_WEIBO.test(s)) return (await weiboParse(s)).data;

  if (RE_XHS.test(s) || (/^[0-9a-f]{24}$/i.test(s) && /[a-f]/i.test(s))) {
    return (await xhsParse(s, opts.xhsCookie || '')).data;
  }

  /* 通用兜底：任何链接都先试着从页面里取媒体，取不到再按抖音报错 */
  const anyLink = (s.match(/https?:\/\/[^\s"'<>）)】]+/) || [])[0];
  if (anyLink) {
    try {
      const g = await genericParse(anyLink);
      if (g) return g;
    } catch (e) { /* 单个平台失败不影响后面的报错 */ }
    throw new Error('这个页面里没有可提取的媒体：已按通用规则抓 og:video / og:image / JSON-LD，该站点没给公开地址（纯 JS 渲染或需要登录）；若是 TikTok / 西瓜 / 好看 / 皮皮虾 / AcFun / X，这些站需要专用签名通道，当前服务器出口拿不到');
  }

  const picked = await douyinPickId(s);
  if (picked.error) throw new Error(picked.error);
  const { data } = await douyinParse(picked.id);
  try { await attachDouyinQualities(data); } catch (e) { /* 分档探测失败不影响主结果 */ }
  return data;
}

export { douyinParse, douyinPickId, douyinResolveShort, ksParse, ksId, ksResolveShort, weiboParse, xhsParse, attachDouyinQualities, bigNum, localTime };
