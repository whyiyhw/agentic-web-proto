# OPC LLM Proxy — publisher_funded 模式的站点付费转发端点

agentic-web 规范（MVP Profile 0.3 §4）允许站点替访客支付 LLM 调用：`llm_router.base_url` 指向站点自己的同源转发端点并设 `publisher_funded: true`。本目录是该端点的两个等价实现，站点 key 只存在于服务端。

## 行为

- `POST <base>/chat/completions`（OpenAI chat 格式）→ 注入 `Authorization: Bearer <OPC_PROXY_KEY>` 后转发到 `<OPC_PROXY_UPSTREAM>/chat/completions`
- 访客自带 Authorization **默认透传不覆盖**（规范要求）；`OPC_PROXY_PASSTHROUGH_AUTH=false` 时改为 403 拒绝（站点强制只用自己的 key）
- SSE 流式与非流式均透传；CORS 预检 + 响应头
- 限流：每 IP 令牌桶（默认 30/分钟）+ 全站每日上限（默认 500/UTC 日）+ 请求体上限 1MB（413）
- 错误响应与 OpenAI 错误形状兼容；日志绝不打印 key

## env 一览

| 变量 | 默认 | 说明 |
|---|---|---|
| `OPC_PROXY_PORT` / `OPC_PROXY_HOST` | 8788 / 127.0.0.1 | server.mjs 监听 |
| `OPC_PROXY_KEY` | （必填） | 站点 key，只从环境读取 |
| `OPC_PROXY_UPSTREAM` | https://api.otari.ai/api/v1 | 上游 OpenAI 兼容 base |
| `OPC_PROXY_PASSTHROUGH_AUTH` | true | false = 访客带 key 时 403 |
| `OPC_CORS_ORIGIN` | * | * 或逗号分隔 origin 白名单 |
| `OPC_RATE_PER_MIN` / `OPC_DAILY_CAP` / `OPC_BODY_LIMIT` | 30 / 500 / 1048576 | 限流与上限（每日预算只在请求真正到达上游后扣减，本地拒绝不计入） |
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

```bash
npx wrangler deploy worker.js   # env 在 wrangler.toml 或 dashboard 配置（同名变量）
```
env 同上表（`OPC_PROXY_*`）。内存限流在多实例下不精确——生产建议升级 KV（每日 cap）或 Durable Object（令牌桶）。

## 启用 publisher_funded 时 manifest 的两处改动

```json
"llm_router": {
  "base_url": "https://<你的代理域名>/v1",
  "publisher_funded": true,
  "byok_router": "https://api.otari.ai/api/v1"
}
```

## 安全注意

- 花费上限：除代理限流外，在上游账号侧也设硬性月度上限；代理的 daily cap 是第一道闸
- key 永不进前端、不进日志（本实现已保证）；日志只记请求元数据
- 部署到生产时把 `OPC_CORS_ORIGIN` 从 * 收紧为站点 origin
