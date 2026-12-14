/**
 * worker.js — Cloudflare Worker 版「站点付费 LLM 代理」
 * agentic-web MVP Profile 0.3 · llm_router.publisher_funded
 *
 * 与 server.mjs（Node 版）等价：
 *  - 同名环境变量（wrangler.toml [vars] + wrangler secret，见 README）
 *  - POST <任意前缀>/chat/completions → 注入 key 后转发 <OPC_PROXY_UPSTREAM>/chat/completions
 *  - 访客自带 Authorization 默认透传（不替换，规范要求）；OPC_PROXY_PASSTHROUGH_AUTH=false 时 403 拒绝
 *  - CORS / OPTIONS 预检 / GET /health / OpenAI 形状错误 JSON / 413 / 429
 *  - SSE 流式透传（Response(upstream.body) 由 workerd 自动流式）
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ⚠️ 限流的局限（多实例）：
 * 下面的令牌桶与每日计数都是模块级变量，只存在于当前 isolate。Cloudflare 会在
 * 多个数据中心、多个 isolate 实例间负载均衡（cold start 也会产生新实例），
 * 所以实际生效限额 ≈ 配置限额 × 存活 isolate 数——足以挡住失控调用与明显滥用，
 * 但不是精确硬上限。
 *
 * 升级路径（生产建议）：
 *  1) Durable Objects（强一致，推荐）：把每 IP 令牌桶 + 每日计数放进一个 DO，
 *     所有请求经 DO 串行扣减；官方 "Durable Object rate limiter" 模板可直接改用。
 *  2) KV（最终一致，实现简单）：以 `ip/date` 为 key 的计数器 + 过期 48h；
 *     写入有约 60s 的最终一致延迟，适合"止损"而非精确配额。
 *  3) Cloudflare WAF Rate Limiting 规则 / Rate Limiting Binding：
 *     在边缘按 路径+IP 限流，不用改代码。
 * 另外真正兜底的花费上限应在上游（Otari / OpenAI 控制台的 hard limit）再设一层。
 * ─────────────────────────────────────────────────────────────────────────────
 */

const DEFAULT_UPSTREAM = 'https://api.otari.ai/api/v1';

/* ---- isolate 内限流状态（局限与升级路径见顶部说明） ---- */
const buckets = new Map(); // ip -> { tokens, last }
let daily = { day: '', count: 0 };

function utcDay() {
  return new Date().toISOString().slice(0, 10);
}
function numEnv(v, def) {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}
function boolEnv(v, def) {
  if (v === undefined || v === null || v === '') return def;
  return !['0', 'false', 'no', 'off'].includes(String(v).trim().toLowerCase());
}
function openaiError(status, message, type, code) {
  return { error: { message, type, param: null, code } };
}
function httpErr(status, publicMessage, type, code) {
  return Object.assign(new Error(publicMessage), { status, publicMessage, type, code });
}

function takeToken(ip, ratePerMin) {
  if (ratePerMin <= 0) return true; // <=0 = 关闭每 IP 限流
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b) {
    b = { tokens: ratePerMin, last: now }; // 桶容量 = 每分钟速率，允许等量突发
    buckets.set(ip, b);
    if (buckets.size > 10_000) sweepBuckets(now);
  }
  const elapsedMin = (now - b.last) / 60_000;
  if (elapsedMin > 0) {
    b.tokens = Math.min(ratePerMin, b.tokens + elapsedMin * ratePerMin);
    b.last = now;
  }
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}
function sweepBuckets(now) {
  for (const [ip, b] of buckets) if (now - b.last > 15 * 60_000) buckets.delete(ip);
}
function takeDaily(dailyCap) {
  if (dailyCap <= 0) return true; // <=0 = 关闭每日上限
  const d = utcDay();
  if (daily.day !== d) daily = { day: d, count: 0 };
  if (daily.count >= dailyCap) return false;
  daily.count += 1;
  return true;
}
function secondsUntilUtcMidnight() {
  const now = new Date();
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

function corsHeaders(request, corsWhitelist) {
  const h = {
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers':
      request.headers.get('access-control-request-headers') || 'authorization, content-type, x-request-id',
    'access-control-expose-headers': 'retry-after, x-request-id',
  };
  if (!corsWhitelist) {
    h['access-control-allow-origin'] = '*';
  } else {
    h['vary'] = 'origin';
    const origin = request.headers.get('origin');
    if (origin && corsWhitelist.has(origin)) h['access-control-allow-origin'] = origin;
  }
  return h;
}

function jsonRes(cors, status, payload, extra = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors, ...extra },
  });
}

async function readBodyLimited(request, limit) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    throw httpErr(413, `Request body exceeds the ${limit} byte limit.`, 'invalid_request_error', 'body_too_large');
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      try {
        await reader.cancel();
      } catch {}
      throw httpErr(413, `Request body exceeds the ${limit} byte limit.`, 'invalid_request_error', 'body_too_large');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export default {
  async fetch(request, env) {
    const cfg = {
      upstream: String(env.OPC_PROXY_UPSTREAM || DEFAULT_UPSTREAM).replace(/\/+$/, ''),
      siteKey: env.OPC_PROXY_KEY || '',
      passthroughAuth: boolEnv(env.OPC_PROXY_PASSTHROUGH_AUTH, true),
      corsWhitelist:
        !env.OPC_CORS_ORIGIN || env.OPC_CORS_ORIGIN === '*'
          ? null
          : new Set(
              String(env.OPC_CORS_ORIGIN)
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
            ),
      ratePerMin: numEnv(env.OPC_RATE_PER_MIN, 30),
      dailyCap: numEnv(env.OPC_DAILY_CAP, 500),
      bodyLimit: numEnv(env.OPC_BODY_LIMIT, 1024 * 1024),
      timeoutMs: numEnv(env.OPC_UPSTREAM_TIMEOUT_MS, 300_000),
    };
    const requestId = crypto.randomUUID();
    const cors = corsHeaders(request, cfg.corsWhitelist);
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    // CORS 预检（不消耗限流配额）
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...cors, 'access-control-max-age': '86400' } });
    }

    if (request.method === 'GET' && path === '/health') {
      return jsonRes(cors, 200, {
        ok: true,
        service: 'opc-llm-proxy-worker',
        upstream: cfg.upstream,
        passthrough_auth: cfg.passthroughAuth,
        limits: { rate_per_min: cfg.ratePerMin, daily_cap: cfg.dailyCap, body_limit_bytes: cfg.bodyLimit },
        usage_today: { date: daily.day || utcDay(), count: daily.count },
        request_id: requestId,
        limiter_scope: 'isolate-local (see source header for KV/DO upgrade path)',
      });
    }

    if (request.method !== 'POST' || !path.endsWith('/chat/completions')) {
      console.log(`opc-proxy 404 ${request.method} ${url.pathname}`);
      return jsonRes(cors, 404, openaiError(404, `Not found: ${request.method} ${url.pathname}`, 'invalid_request_error', 'not_found'));
    }

    const ip =
      request.headers.get('cf-connecting-ip') ||
      (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
      'unknown';

    // 每 IP 令牌桶
    if (!takeToken(ip, cfg.ratePerMin)) {
      console.log(`opc-proxy 429 rate ip=${ip}`); // 绝不打印 key / header
      return jsonRes(cors, 429, openaiError(429, 'Rate limit exceeded for your address. Retry shortly.', 'rate_limit_error', 'rate_limit_exceeded'), { 'retry-after': '60' });
    }
    // 全站每日上限（UTC 日重置；isolate 内计数，见顶部局限说明）
    if (!takeDaily(cfg.dailyCap)) {
      console.log(`opc-proxy 429 daily ip=${ip}`);
      return jsonRes(cors, 429, openaiError(429, `Site-wide daily request cap (${cfg.dailyCap}) reached. Resets at UTC midnight.`, 'rate_limit_error', 'daily_cap_exceeded'), { 'retry-after': String(secondsUntilUtcMidnight()) });
    }

    // 请求体（带大小上限）
    let raw;
    try {
      raw = await readBodyLimited(request, cfg.bodyLimit);
    } catch (err) {
      const status = err.status || 413;
      return jsonRes(cors, status, openaiError(status, err.publicMessage || 'Request body too large.', err.type || 'invalid_request_error', err.code || 'body_too_large'));
    }

    // OpenAI chat 格式校验（宽松：合法 JSON + 非空 messages 数组）
    let payload;
    try {
      payload = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return jsonRes(cors, 400, openaiError(400, 'Request body is not valid JSON.', 'invalid_request_error', 'invalid_json'));
    }
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.messages) || payload.messages.length === 0) {
      return jsonRes(cors, 400, openaiError(400, 'Request must be OpenAI chat format: {"model": "...", "messages": [...]}.', 'invalid_request_error', 'invalid_request'));
    }

    /* Authorization 策略：访客自带 key 默认透传（规范要求不得替换）；
     * OPC_PROXY_PASSTHROUGH_AUTH=false 时 403 拒绝；无 key 时注入站点 key（只在服务端）。 */
    const visitorAuth = request.headers.get('authorization');
    let authHeader;
    if (visitorAuth) {
      if (!cfg.passthroughAuth) {
        console.log(`opc-proxy 403 byok-not-accepted ip=${ip}`);
        return jsonRes(cors, 403, openaiError(403, 'This endpoint is publisher-funded; visitor-supplied Authorization headers are not accepted here.', 'authentication_error', 'byok_not_accepted'));
      }
      authHeader = visitorAuth;
    } else {
      if (!cfg.siteKey) {
        return jsonRes(cors, 500, openaiError(500, 'Proxy is missing OPC_PROXY_KEY and the request carries no Authorization header.', 'api_error', 'proxy_misconfigured'));
      }
      authHeader = `Bearer ${cfg.siteKey}`;
    }

    const wantsStream = payload.stream === true || (request.headers.get('accept') || '').includes('text/event-stream');

    // 转发上游
    let upstream;
    try {
      upstream = await fetch(`${cfg.upstream}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': request.headers.get('content-type') || 'application/json',
          accept: wantsStream ? 'text/event-stream' : 'application/json',
          authorization: authHeader,
          'x-request-id': requestId,
        },
        body: raw,
        signal:
          cfg.timeoutMs > 0 && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(cfg.timeoutMs)
            : undefined,
      });
    } catch (err) {
      const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
      const status = timedOut ? 504 : 502;
      console.log(`opc-proxy ${status} upstream ip=${ip}`);
      return jsonRes(cors, status, openaiError(status, timedOut ? `Upstream timed out after ${cfg.timeoutMs}ms.` : 'Upstream request failed (connection error).', 'api_error', timedOut ? 'upstream_timeout' : 'upstream_error'));
    }

    console.log(`opc-proxy ${upstream.status} ip=${ip} stream=${wantsStream}`);

    // 回传（SSE 与 JSON 都透传；Response(body) 由 workerd 自动流式）
    const outHeaders = { ...cors, 'cache-control': 'no-store', 'x-request-id': requestId };
    const ct = upstream.headers.get('content-type');
    if (ct) outHeaders['content-type'] = ct;
    const ra = upstream.headers.get('retry-after');
    if (ra) outHeaders['retry-after'] = ra;
    return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
  },
};
