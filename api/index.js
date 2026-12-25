export default function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.status(200).json({
    ok: true,
    service: 'onira-api',
    endpoints: {
      'GET /api/parse?url=': '解析（抖音 / 快手 / 微博 / 小红书；B站 走 BILI_RELAY）',
      'GET /api/healthz': '出口体检：各平台现场跑一次，返回能否解析',
      'GET /api/index': '本说明'
    },
    platforms: ['douyin', 'kuaishou', 'weibo', 'xiaohongshu', 'bilibili(需中继)'],
    docs: 'https://github.com/<你>/onira-api'
  });
}
