/* 番剧（pgc）解析 —— 跑在 Vercel 出口
 *
 * 为什么要单独一条：番剧走的是 pgc 接口（/pgc/view/web/season + /pgc/player/web/playurl），
 * 和普通投稿的 /x/web-interface/* 完全不是一套。Cloudflare 出口对 pgc 一律 -412，
 * 所以番剧只能交给不被封的出口去要。
 *
 * 权限现实：番剧是版权内容，B站只对「登录（会员集还要大会员）」放流。
 * 匿名去要，免费集通常也能拿到 480P/720P 的 dash；会员集多半回 -10403。
 * 这里不猜：拿不到就把 B站 的原话（code/message）原样交回去，前端据此说清楚。
 */
import { QL, cleanBiliCookie, hdrs, navOf, pickPlay, mmss, bigNum, localTime } from './bili.js';

const QN_DESC = [127, 126, 125, 120, 116, 112, 80, 74, 64, 32, 16];

/* /bangumi/play/ep327994、/bangumi/play/ss28747，或裸 ep327994 / ss28747 */
function pickPgc(s0) {
  const s = String(s0 || '');
  const m = s.match(/bangumi\/play\/(ep|ss)(\d{2,9})/i) || s.match(/\b(ep|ss)(\d{4,9})\b/i);
  if (!m) return { ep: '', ss: '' };
  return m[1].toLowerCase() === 'ep' ? { ep: m[2], ss: '' } : { ep: '', ss: m[2] };
}

export async function pgcParse(raw, userCookie) {
  const t0 = Date.now();
  const ids = pickPgc(raw);
  if (!ids.ep && !ids.ss) throw new Error('没认出番剧号：要 /bangumi/play/ep123 或 ss456');

  const a = await navOf(cleanBiliCookie(userCookie));
  const h = hdrs(a.ck);

  /* 1) 拿这一季的信息 + 当前集 */
  const q = ids.ep ? 'ep_id=' + encodeURIComponent(ids.ep) : 'season_id=' + encodeURIComponent(ids.ss);
  let sj = null;
  try {
    const r = await fetch('https://api.bilibili.com/pgc/view/web/season?' + q, { headers: h, signal: AbortSignal.timeout(9000) });
    sj = await r.json();
  } catch (e) {
    throw new Error('番剧信息请求失败：' + String((e && e.message) || e).slice(0, 90));
  }
  if (!sj || sj.code !== 0 || !sj.result) {
    const c = (sj && sj.code) || 'network';
    const m = (sj && sj.message) || '';
    if (c === -404) throw new Error('这一集/这一季不存在（ep/ss 号可能写错）');
    if (c === -10403) throw new Error('番剧仅限大陆地区观看（-10403），出口地区不符');
    throw new Error('番剧信息拿不到：' + c + ' ' + m);
  }
  const R = sj.result;
  const eps = Array.isArray(R.episodes) ? R.episodes : [];
  const cur = ids.ep
    ? (eps.find((e) => String(e.id) === String(ids.ep)) || null)
    : (eps[(R.new_ep && R.new_ep.desc ? 0 : 0)] || R.new_ep || eps[0] || null);
  if (!cur || !cur.cid) throw new Error('这一季里没找到可播的集（可能需要会员或已下架）');

  /* 2) 逐档要直链：pgc playurl 不需要 wbi 签名，明文更稳 */
  const base = 'https://api.bilibili.com/pgc/player/web/playurl?ep_id=' + encodeURIComponent(cur.id) +
    '&cid=' + encodeURIComponent(cur.cid) + '&fnval=4048&fnver=0&fourk=1&qn=';
  let best = { video: '', audio: '', qn: 0 };
  let lastMsg = '';
  let deadCode = 0;
  for (const qn of QN_DESC) {
    if (a.isLogin) { /* 登录了就按账号上限试，超出会自己回落到能给的档 */ }
    try {
      const r = await fetch(base + qn, { headers: h, signal: AbortSignal.timeout(11000) });
      const j = await r.json();
      if (j && (j.code === 0 || (j.result && j.code === 0))) {
        const got = pickPlay({ data: j.result });
        if (got.video) { best = got; break; }
        lastMsg = 'empty-' + qn;
      } else {
        deadCode = (j && j.code) || 0;
        lastMsg = (deadCode || 'code') + ' ' + ((j && j.message) || '');
        /* 权限/地区类错误再降档也没用，直接收手 */
        if (deadCode === -10403 || deadCode === -404 || deadCode === 87007 || deadCode === 87008) break;
      }
    } catch (e) { lastMsg = String((e && e.message) || e); }
  }

  const idStr = 'ep' + cur.id;
  const src = 'https://www.bilibili.com/bangumi/play/' + idStr;
  const head = R.publish && R.publish.pub_time ? localTime(R.publish.pub_time) : '';
  const out = {
    platform: 'bilibili',
    platformName: '哔哩哔哩',
    id: idStr,
    title: (R.title || '未命名番剧') + (cur.title ? ' · ' + cur.title : (cur.long_title ? ' · ' + cur.long_title : '')),
    author: (R.up_info && R.up_info.uname) || '哔哩哔哩番剧',
    authorId: (R.up_info && R.up_info.mid) || '',
    authorUrl: (R.up_info && R.up_info.mid) ? 'https://space.bilibili.com/' + R.up_info.mid : 'https://www.bilibili.com/bangumi/',
    avatar: (R.up_info && R.up_info.avatar) || '',
    type: '番剧',
    duration: cur.duration ? mmss(Math.round(cur.duration / 1000)) : '—',
    like: bigNum(R.stat && (R.stat.likes || R.stat.views)),
    comment: bigNum(R.stat && R.stat.reply),
    share: bigNum(R.stat && R.stat.share),
    collect: bigNum(R.stat && R.stat.favorite),
    publishTime: head,
    tags: [],
    videoUrl: best.video,
    musicUrl: best.audio || '',
    quality: best.qn,
    qualityLabel: QL[best.qn] || '',
    qualities: best.video ? [{ label: QL[best.qn] || '原画', url: best.video, size: '' }] : [],
    images: [],
    cover: cur.cover || R.cover || '',
    sourceUrl: src,
    desc: (R.subtitle || R.evaluate || '').slice(0, 300),
    seasonId: R.season_id || 0,
    epCount: eps.length,
    epIndex: eps.findIndex((e) => String(e.id) === String(cur.id)) + 1,
    meta: {
      strategy: 'bilibili-pgc',
      login: !!a.isLogin,
      vip: !!a.vip,
      canPlay: !!best.video,
      why: best.video ? '' : (deadCode === -10403 ? 'region-or-vip' : (lastMsg || 'no-url')),
      ms: Date.now() - t0
    }
  };
  /* 只给出能播的：拿不到直链就别在 qualities 里放假地址 */
  if (!best.video) {
    out.tags = ['版权内容 · 原站观看'];
    out.desc = '这一集没拿到直链：番剧只对登录账号放流（会员集还要大会员），B站 回的是 ' +
      (deadCode || lastMsg || '无权限') + '。点「去 B 站看这一集」用你自己的账号看。';
  }
  return out;
}
