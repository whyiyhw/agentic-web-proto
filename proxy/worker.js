/**
 * worker.js — Cloudflare Worker 版「站点付费 LLM 代理」
 * agentic-web MVP Profile 0.3 · llm_router.publisher_funded
 *
 * 与 server.mjs（Node 版）行为等价，差别只在限流的落点：
 *  - 同名环境变量（wrangler.toml [vars] + `wrangler secret put OPC_PROXY_KEY`，见 README）
 *  - POST <任意前缀>/chat/completions → 注入站点 key 后转发 <OPC_PROXY_UPSTREAM>/chat/completions
 *  - 访客自带 Authorization：Worker 默认 403 拒收（OPC_PROXY_PASSTHROUGH_AUTH 默认 false）。
 *    这个端点只做 publisher_funded 默认推理：runtime 对 publisher_funded 路由永不发送访客 key
 *    （engine.js isPublisherFundedRouter），访客带 key 时会改走 byok_router。设为 true 时改为
 *    原样透传、绝不替换成站点 key（规范 §4 BYOK 转发条款）。
 *  - 只放行网络文件里的模型（OPC_ALLOWED_MODELS，未配置即拒绝）；max_tokens 由代理封顶（OPC_MAX_TOKENS）
 *  - 访客会看到的拒绝（限流、到量、模型不允许、限流器不可用）回 text/plain 短句：publisher_funded
 *    模式下 runtime 会把它原样显示在聊天里（runtime/llm.js）。开发者错误（坏 JSON 等）仍是 OpenAI 形状 JSON
 *  - CORS / OPTIONS 预检 / GET /health / 413 / 429
 *  - SSE 流式透传（Response(upstream.body) 由 workerd 自动流式）
 *
 * 限流：每 IP 令牌桶 + 全站每日上限都放在一个全局 Durable Object（Limiter，SQLite 存储）里
 * 串行扣减，跨数据中心、跨 isolate 都是同一份计数；每日计数持久化，实例回收不清零。
 * 只有通过校验、即将发往上游的请求才扣额度（坏请求、被拒请求不计）。
 * 没绑定 LIMITER 时一律 503，绝不在没有上限的情况下花站点的钱。
 * 真正兜底的花费上限仍应在上游账号（Otari 控制台）再设一层。
 */

import { DurableObject } from 'cloudflare:workers';

const DEFAULT_UPSTREAM = 'https://api.otari.ai/api/v1';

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

/** 给访客看的拒绝：text/plain 短句，聊天会原样显示。 */
function textRes(cors, status, message, extra = {}) {
  return new Response(message, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...cors, ...extra },
  });
}
const ADD_OWN_KEY = 'To keep going now, add your own key in ⚙ AI model settings, or watch the key-free ▶ Demo Replay.';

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

/**
 * 全局限流器。所有请求都发往同一个实例（idFromName("global")），DO 的输入闸保证扣减串行，
 * 所以每日上限是精确的全站硬上限。每 IP 令牌桶只放内存：实例被回收时桶重新装满，最多多放
 * 一轮突发，而每日计数持久化在存储里，不受影响。
 */
export class Limiter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.buckets = new Map(); // ip -> { tokens, last }
  }

  /**
   * 先看每日额度与 IP 令牌是否都够，两者都够才一起扣减，被拒的请求不消耗任何额度。
   * :return: { ok: true, usage } 或 { ok: false, reason: 'rate'|'daily', retryAfter, usage }
   */
  async take(ip, ratePerMin, dailyCap) {
    const day = utcDay();
    const key = `daily:${day}`;
    const count = (await this.ctx.storage.get(key)) || 0;
    if (dailyCap > 0 && count >= dailyCap) {
      return { ok: false, reason: 'daily', retryAfter: secondsUntilUtcMidnight(), usage: { date: day, count } };
    }
    if (ratePerMin > 0) {
      const now = Date.now();
      let b = this.buckets.get(ip);
      if (!b) {
        b = { tokens: ratePerMin, last: now }; // 桶容量 = 每分钟速率，允许等量突发
        this.buckets.set(ip, b);
        if (this.buckets.size > 10_000) this.sweep(now);
      }
      const elapsedMin = (now - b.last) / 60_000;
      if (elapsedMin > 0) {
        b.tokens = Math.min(ratePerMin, b.tokens + elapsedMin * ratePerMin);
        b.last = now;
      }
      if (b.tokens < 1) return { ok: false, reason: 'rate', retryAfter: 60, usage: { date: day, count } };
      b.tokens -= 1;
    }
    await this.ctx.storage.put(key, count + 1);
    return { ok: true, usage: { date: day, count: count + 1 } };
  }

  /** 只读今日用量，给 /health。 */
  async usage() {
    const day = utcDay();
    return { date: day, count: (await this.ctx.storage.get(`daily:${day}`)) || 0 };
  }

  sweep(now) {
    for (const [ip, b] of this.buckets) if (now - b.last > 15 * 60_000) this.buckets.delete(ip);
  }
}

function limiterStub(env) {
  return env.LIMITER ? env.LIMITER.get(env.LIMITER.idFromName('global')) : null;
}

export default {
  async fetch(request, env) {
    const cfg = {
      upstream: String(env.OPC_PROXY_UPSTREAM || DEFAULT_UPSTREAM).replace(/\/+$/, ''),
      siteKey: env.OPC_PROXY_KEY || '',
      passthroughAuth: boolEnv(env.OPC_PROXY_PASSTHROUGH_AUTH, false),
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
      allowedModels: new Set(String(env.OPC_ALLOWED_MODELS || '').split(',').map((x) => x.trim()).filter(Boolean)),
      maxTokens: numEnv(env.OPC_MAX_TOKENS, 2048),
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
      const limiter = limiterStub(env);
      let usage = null;
      try {
        usage = limiter ? await limiter.usage() : null;
      } catch {}
      return jsonRes(cors, limiter ? 200 : 503, {
        ok: !!limiter,
        service: 'opc-llm-proxy-worker',
        upstream: cfg.upstream,
        passthrough_auth: cfg.passthroughAuth,
        limits: { rate_per_min: cfg.ratePerMin, daily_cap: cfg.dailyCap, body_limit_bytes: cfg.bodyLimit, max_tokens: cfg.maxTokens },
        allowed_models: [...cfg.allowedModels],
        usage_today: usage,
        request_id: requestId,
        limiter_scope: limiter ? 'global durable object' : 'missing (LIMITER binding not configured; all chat requests refused)',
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

    /* Authorization 策略（见顶部说明）：访客自带 key 默认 403 拒收；
     * OPC_PROXY_PASSTHROUGH_AUTH=true 时原样透传、绝不替换；无 key 时注入站点 key（只在服务端）。 */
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

    // 只放行网络文件里的模型：站点 key 不能被拿去调别的（更贵的）模型
    if (!cfg.allowedModels.size) {
      console.log('opc-proxy 503 allowed-models-missing');
      return textRes(cors, 503, `This site's free model access is not set up yet. ${ADD_OWN_KEY}`);
    }
    if (!cfg.allowedModels.has(String(payload.model || ''))) {
      console.log(`opc-proxy 403 model-not-allowed ip=${ip}`);
      return textRes(cors, 403, `This site pays only for the model its agents use (${[...cfg.allowedModels].join(', ')}). To use another model, add your own key in ⚙ AI model settings.`);
    }
    // max_tokens 由代理封顶（runtime 不发 max_tokens）
    if (cfg.maxTokens > 0) {
      payload.max_tokens = Math.min(Number(payload.max_tokens) > 0 ? Number(payload.max_tokens) : cfg.maxTokens, cfg.maxTokens);
      if (payload.max_completion_tokens !== undefined) {
        payload.max_completion_tokens = Math.min(Number(payload.max_completion_tokens) || cfg.maxTokens, cfg.maxTokens);
      }
    }

    // 限流：全局 DO 串行扣减。走到这里的请求都会发往上游，所以只在这里扣额度。
    const limiter = limiterStub(env);
    if (!limiter) {
      console.log('opc-proxy 503 limiter-missing');
      return textRes(cors, 503, `This site's free model access is switched off right now. ${ADD_OWN_KEY}`);
    }
    let verdict;
    try {
      verdict = await limiter.take(ip, cfg.ratePerMin, cfg.dailyCap);
    } catch {
      console.log('opc-proxy 503 limiter-error');
      return textRes(cors, 503, 'This site\'s free model access is briefly unavailable. Try again in a few seconds.', { 'retry-after': '5' });
    }
    if (!verdict.ok) {
      console.log(`opc-proxy 429 ${verdict.reason} ip=${ip}`); // 绝不打印 key / header
      const message = verdict.reason === 'daily'
        ? `Today's free allowance on this site is used up (it resets at midnight UTC). ${ADD_OWN_KEY}`
        : 'You are sending messages faster than this site\'s free allowance permits. Wait a minute and try again.';
      return textRes(cors, 429, message, { 'retry-after': String(verdict.retryAfter) });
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
        body: JSON.stringify(payload),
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
