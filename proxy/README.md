# OPC LLM Proxy — publisher_funded 模式的站点付费转发端点

agentic-web 规范（MVP Profile 0.3 §4）允许站点替访客支付 LLM 调用：`llm_router.base_url` 指向站点运营的转发端点并设 `publisher_funded: true`（规范 §4：默认推理端点 MAY 使用站点控制的凭据，不要求同源；跨源时靠 CORS 白名单）。本目录是该端点的两个实现：`server.mjs`（Node，单进程）与 `worker.js`（Cloudflare Worker，生产用），站点 key 只存在于服务端。

## 行为

- `POST <base>/chat/completions`（OpenAI chat 格式）→ 注入 `Authorization: Bearer <OPC_PROXY_KEY>` 后转发到 `<OPC_PROXY_UPSTREAM>/chat/completions`
- 访客自带 Authorization：透传时**原样转发、绝不替换成站点 key**（规范 §4 BYOK 转发条款）；`OPC_PROXY_PASSTHROUGH_AUTH=false` 时改为 403 拒绝。server.mjs 默认透传，**worker.js 默认拒绝**——它只做 publisher_funded 默认推理，runtime 对这种路由本就不发访客 key（访客带 key 会改走 `byok_router`）
- SSE 流式与非流式均透传；CORS 预检 + 响应头
- 限流：每 IP 令牌桶（默认 30/分钟）+ 全站每日上限（默认 500/UTC 日）+ 请求体上限 1MB（413）
- 错误响应与 OpenAI 错误形状兼容；日志绝不打印 key
- **worker.js 另有**（对照 agentify-website `references/bundle_and_hosting.md`「Paying for visitors' model calls」）：只放行 `OPC_ALLOWED_MODELS` 里的模型（未配置即拒绝）；`max_tokens` 由代理封顶（`OPC_MAX_TOKENS`，默认 2048）；访客会看到的拒绝（限流、到量、模型不允许、限流器不可用）回 `text/plain` 短句，publisher_funded 模式下聊天会原样显示。server.mjs 只作本地开发用，没有这三项

## env 一览

| 变量 | 默认 | 说明 |
|---|---|---|
| `OPC_PROXY_PORT` / `OPC_PROXY_HOST` | 8788 / 127.0.0.1 | server.mjs 监听 |
| `OPC_PROXY_KEY` | （必填） | 站点 key，只从环境读取 |
| `OPC_PROXY_UPSTREAM` | https://api.otari.ai/api/v1 | 上游 OpenAI 兼容 base |
| `OPC_PROXY_PASSTHROUGH_AUTH` | server.mjs: true / worker.js: false | false = 访客带 key 时 403 |
| `OPC_CORS_ORIGIN` | * | * 或逗号分隔 origin 白名单 |
| `OPC_RATE_PER_MIN` / `OPC_DAILY_CAP` / `OPC_BODY_LIMIT` | 30 / 500 / 1048576 | 限流与上限（`wrangler.toml` 生产配置为 60 / 500；每日预算只在请求真正到达上游后扣减，本地拒绝不计入） |
| `OPC_TRUST_PROXY` | false | 部署在 nginx/反代后**必须开**：否则限流按反代 IP 计，所有访客共享一个桶，单访客可挤占所有人 |
| `OPC_UPSTREAM_TIMEOUT_MS` | 300000 | 上游超时（0 = 不超时）；客户端断开会立即掐断上游连接，不等超时 |

## 本地运行 + 自测

```bash
# 1) 起 mock 上游（8791，回显 key 指纹以验证注入）
OPC_MOCK_PORT=8791 node test-mock-upstream.mjs &

# 2) 起代理（8788，指向上游）
OPC_PROXY_PORT=8788 OPC_PROXY_UPSTREAM=http://127.0.0.1:8791 \
  OPC_PROXY_KEY=sk-test-1234 node server.mjs &

# 3) 非流式（响应里 auth=Bearer sk-tes… 证明 key 已注入）
curl -s -X POST http://127.0.0.1:8788/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"hi"}]}'

# 4) SSE 流式
curl -s -N -X POST http://127.0.0.1:8788/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"hi"}],"stream":true}'

# 5) 限流：连打 31 次应见 429
for i in $(seq 1 31); do curl -s -o /dev/null -w '%{http_code} ' -X POST \
  http://127.0.0.1:8788/v1/chat/completions -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"hi"}]}'; done
```

2026-12-14 实测：非流式/SSE 均通（key 指纹回显验证注入成功）；限流 30×200 后第 31 次 429（`rate_limit_exceeded`）。

## Cloudflare Worker 部署（worker.js）

配置在 `wrangler.toml`（vars + Durable Object 绑定 + 迁移）。在本目录：

```bash
npx wrangler secret put OPC_PROXY_KEY   # 站点 key，本人在终端输入，不进任何文件
npx wrangler deploy --dry-run           # 先校验打包与绑定
npx wrangler deploy                     # 部署到自定义域名 fleet-llm.whyiyhw.com（wrangler 自动建 DNS 与证书）
curl -s https://fleet-llm.whyiyhw.com/health   # limiter_scope 应为 "global durable object"
```

**限流在一个全局 Durable Object（`Limiter`，SQLite 存储）里串行扣减**：所有数据中心、所有 isolate 共用一份计数，每日计数持久化（实例回收、重启不清零）。只有通过校验、即将发往上游的请求才扣额度；访客 key 被拒、坏 JSON、被限流的请求都不计。没绑定 `LIMITER` 时 `/health` 返回 503 `ok:false`，聊天请求一律 503 `limiter_missing`——宁可停服，也不在没有上限的情况下花站点的钱。每 IP 令牌桶只在 DO 内存里，实例回收时最多多放一轮突发。

本地验证（`wrangler dev`，mock 上游，额度调小）：

```bash
OPC_MOCK_PORT=8791 node test-mock-upstream.mjs &
NO_PROXY=127.0.0.1,localhost npx wrangler dev --port 8789 --persist-to /tmp/opc-wr \
  --var OPC_PROXY_UPSTREAM:http://127.0.0.1:8791 --var OPC_PROXY_KEY:sk-test-fake0000 \
  --var OPC_DAILY_CAP:6 --var OPC_RATE_PER_MIN:4
```

2026-12-14 实测（上面的参数）：无 key → 200 且 mock 回显站点 key 指纹；伪造访客 key → 403 `byok_not_accepted` 且不扣额度；坏 JSON → 400 不扣；同 IP 第 5 次 → 429 `rate_limit_exceeded`（`Retry-After: 60`），被限流的请求不占每日额度；全站第 7 次 → 429 `daily_cap_exceeded`（`Retry-After` = 到 UTC 零点秒数）；**重启 wrangler 后计数仍为 6、新 IP 仍 429**；SSE 流式透传；CORS 白名单 origin 有 ACAO、其他 origin 无；未绑定 LIMITER → 503。

## 启用 publisher_funded 时 manifest 的两处改动

```json
"llm_router": {
  "base_url": "https://fleet-llm.whyiyhw.com/v1",
  "publisher_funded": true,
  "byok_router": "https://api.otari.ai/api/v1"
}
```

## 安全注意

- 花费上限：除代理限流外，在上游账号侧也设硬性月度上限；代理的 daily cap 是第一道闸
- key 永不进前端、不进日志（本实现已保证）；日志只记请求元数据
- `OPC_CORS_ORIGIN` 已收紧为两个站点 origin：`https://fleet.whyiyhw.com`（`scripts/deploy-pages.sh` 部署）与 `https://review.whyiyhw.com`（Review Desk，独立仓库 opc-review-desk）；两站共用同一套限流与每日上限。注意 CORS 只挡浏览器，不挡 curl——花费的真正闸门是 DO 限流 + 上游账号上限
