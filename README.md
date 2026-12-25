# onira-parse-api

多平台无水印解析的**独立 API**，用同一份代码同时支持 **Vercel** 与 **Deno Deploy**。
抖音 / 快手 / 微博 / 小红书开箱可用；哔哩哔哩需配 `BILI_RELAY`（见文末）。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/parse?url=` | 解析一个作品：链接 / 整段分享文案 / 纯作品 ID |
| POST | `/v1/parse` | 同上，body `{"url":"..."}` |
| GET | `/v1/healthz` | 出口体检（现场真请求一次抖音） |
| GET | `/v1` `/v1/docs` | 接口自述 |

`/api/parse`、`/api/healthz`、`/api/index` 是等价别名，两条路径都能用。

### 返回

```json
{
  "ok": true,
  "data": {
    "platform": "douyin", "platformName": "抖音",
    "id": "7678329141141416805", "title": "…", "desc": "完整文案",
    "author": "…", "authorUrl": "…", "avatar": "…",
    "type": "视频", "duration": "3:48",
    "like": "17.6万", "comment": "…", "share": "…", "collect": "…",
    "publishTime": "2026-08-26 13:18", "tags": ["…"],
    "videoUrl": "https://…（无水印直链，有时效）",
    "qualities": [{"label":"1080p","size":"85.0 MB","url":"…"}],
    "images": [], "cover": "…", "sourceUrl": "…"
  },
  "meta": { "ms": 1068, "exit": "self" }
}
```

失败返回 `{ "ok": false, "error": "…" }`，HTTP 400/502。

## 部署一：Vercel

1. 在 Vercel 里 **Add New → Project → Import Git Repository**，选本仓库，框架选 **Other**，不改构建命令。
2. 环境变量（可选）：`BILI_RELAY`、`XHS_COOKIE`。
3. Deploy。得到 `https://<项目>.vercel.app`。

命令行方式（已在本地登录时）：

```bash
npm i -g vercel
vercel --prod
```

`vercel.json` 已把 `/v1/parse`、`/v1/healthz`、`/v1/docs` 重写到对应函数，函数超时 60s。

## 部署二：Deno Deploy

1. deno.com → New Project → 选本仓库 → Entry point 填 `deno/main.ts`。
2. 环境变量同上。Deploy 后得到 `https://<项目>.deno.dev`。

Deno 版无冷启动、免费额度大，适合做 Vercel 的备用线路：客户端两行代码做 failover 即可。

## 本地跑

```bash
node dev-server.mjs          # http://127.0.0.1:8787/parse?url=…
```

## 已知边界

- **哔哩哔哩**：Cloudflare、AWS（Vercel）、普通机房段访问 `api.bilibili.com` 均返回 `-412 request was banned`。要 B站 能力，需一台出口干净的机器跑中继，把地址填进 `BILI_RELAY`；代码会自动走中继。
- **直链有时效**：B站 约 2 小时，其它平台数小时，过期重新请求即可。
- **小红书**：必须用 App「分享 → 复制链接」的整段内容（自带 `xsec_token`）。
- 仅供个人学习与备份，请遵守各平台用户协议与著作权规定。
