#!/usr/bin/env node
/**
 * server.mjs — 站点付费 LLM 代理（agentic-web MVP Profile 0.3 · llm_router.publisher_funded）
 *
 * 零依赖：只用 node: 内置模块，Node >= 18（推荐 22）。运行：`node server.mjs`。
 *
 * 规范要点对照：
 *  1. 转发端点不替换访客的 Authorization 头——访客自带 key 时原样透传（默认）；
 *     OPC_PROXY_PASSTHROUGH_AUTH=false 时改为 403 拒绝（站点强制只用自己的 key）。
 *  2. CORS：所有响应带 Access-Control-*；OPTIONS 预检返回 204。
 *  3. 站点 key 只存在于服务端：OPC_PROXY_KEY 只从环境读取，不进日志、不回传客户端。
 *  4. 花费上限：每 IP 令牌桶（OPC_RATE_PER_MIN）+ 全站每日（UTC）上限（OPC_DAILY_CAP）
 *     + 请求体大小上限（OPC_BODY_LIMIT，超出 413）。
 *
 * 路由：
 *  - POST <任意前缀>/chat/completions —— 即 /v1/chat/completions、/chat/completions，
 *    以及挂在反代子路径下的任意 <prefix>/chat/completions（manifest base_url 灵活）
 *  - GET  /health
 *
 * 日志：只打 时间/IP/方法/路径/状态/耗时，绝不打印 header、body、key。
 */

import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

/* ------------------------------ 配置 ------------------------------ */

const strEnv = (name, def) => {
  const v = process.env[name];
  return v === undefined || v === '' ? def : String(v);
};
const numEnv = (name, def) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  return Number.isFinite(n) ? n : def;
};
const boolEnv = (name, def) => {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  return !['0', 'false', 'no', 'off'].includes(String(v).trim().toLowerCase());
};

const PORT = numEnv('OPC_PROXY_PORT', 8788);
const HOST = strEnv('OPC_PROXY_HOST', '127.0.0.1');
const UPSTREAM = strEnv('OPC_PROXY_UPSTREAM', 'https://api.otari.ai/api/v1').replace(/\/+$/, '');
const SITE_KEY = process.env.OPC_PROXY_KEY ?? '';
const PASSTHROUGH_AUTH = boolEnv('OPC_PROXY_PASSTHROUGH_AUTH', true);
const CORS_ORIGIN = strEnv('OPC_CORS_ORIGIN', '*'); // '*' 或逗号分隔的 origin 白名单
const RATE_PER_MIN = numEnv('OPC_RATE_PER_MIN', 30); // <=0 关闭每 IP 限流
const DAILY_CAP = numEnv('OPC_DAILY_CAP', 500); // <=0 关闭每日上限
const BODY_LIMIT = numEnv('OPC_BODY_LIMIT', 1024 * 1024);
const UPSTREAM_TIMEOUT_MS = numEnv('OPC_UPSTREAM_TIMEOUT_MS', 300_000); // 0 = 不超时
const TRUST_PROXY = boolEnv('OPC_TRUST_PROXY', false); // nginx/反代后必须开，否则限流按反代 IP 计

const corsWhitelist =
  CORS_ORIGIN === '*'
    ? null
    : new Set(
        CORS_ORIGIN.split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      );

/* ---------------------- 限流状态（进程内） ---------------------- */

const buckets = new Map(); // ip -> { tokens: number, last: number(ms) }

function takeToken(ip) {
  if (RATE_PER_MIN <= 0) return true;
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b) {
    b = { tokens: RATE_PER_MIN, last: now }; // 桶容量 = 每分钟速率，允许等量突发
    buckets.set(ip, b);
  }
  const elapsedMin = (now - b.last) / 60_000;
  if (elapsedMin > 0) {
    b.tokens = Math.min(RATE_PER_MIN, b.tokens + elapsedMin * RATE_PER_MIN);
    b.last = now;
  }
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

let daily = { day: utcDay(), count: 0 };
function utcDay() {
  return new Date().toISOString().slice(0, 10);
}
function takeDaily() {
  if (DAILY_CAP <= 0) return true;
  const d = utcDay();
  if (daily.day !== d) daily = { day: d, count: 0 };
  if (daily.count >= DAILY_CAP) return false;
  daily.count += 1;
  return true;
}
// 只读版：本地拒绝（413/400/403/500）不应消耗全站共享预算（审查 P1-2），
// 扣减移到上游转发成功之后（consumeDaily）。
function dailyHasBudget() {
  if (DAILY_CAP <= 0) return true;
  const d = utcDay();
  if (daily.day !== d) daily = { day: d, count: 0 };
  return daily.count < DAILY_CAP;
}
function consumeDaily() {
  if (DAILY_CAP <= 0) return;
  const d = utcDay();
  if (daily.day !== d) daily = { day: d, count: 0 };
  // 并发窗口内的超额转发只发生在本地检查之后，这里兜底不再放大计数。
  daily.count += 1;
}
function secondsUntilUtcMidnight() {
  const now = new Date();
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

// 清理长时间不活跃的桶，防内存无限增长
const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [ip, b] of buckets) if (now - b.last > 15 * 60_000) buckets.delete(ip);
}, 10 * 60_000);
sweeper.unref();

/* ------------------------------ 工具 ------------------------------ */

function openaiError(status, message, type, code) {
  return { error: { message, type, param: null, code } };
}
function httpErr(status, publicMessage, type, code) {
  return Object.assign(new Error(publicMessage), { status, publicMessage, type, code });
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function applyCors(req, res) {
  if (corsWhitelist) {
    res.setHeader('vary', 'origin');
    const origin = req.headers.origin;
    if (origin && corsWhitelist.has(origin)) res.setHeader('access-control-allow-origin', origin);
  } else {
    res.setHeader('access-control-allow-origin', '*');
  }
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'access-control-allow-headers',
    req.headers['access-control-request-headers'] || 'authorization, content-type, x-request-id'
  );
  res.setHeader('access-control-expose-headers', 'retry-after, x-request-id');
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.length > 0) return xff.split(',')[0].trim();
  }
  let ip = req.socket.remoteAddress || 'unknown';
  if (ip === '::1' || ip === '::ffff:127.0.0.1') ip = '127.0.0.1';
  return ip;
}

// 安全日志：只有 时间/IP/方法/路径/状态/耗时（绝不打 header / body / key）
function logLine(req, status, start, extra = '') {
  console.log(
    `${new Date().toISOString()} ${clientIp(req)} ${req.method} ${req.url} -> ${status} ${Date.now() - start}ms${extra ? ' ' + extra : ''}`
  );
}

function isChatPath(pathname) {
  return pathname.endsWith('/chat/completions');
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      reject(httpErr(413, `Request body exceeds the ${limit} byte limit.`, 'invalid_request_error', 'body_too_large'));
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (c) => {
      if (settled) return;
      size += c.length;
      if (size > limit) {
        settled = true;
        req.pause();
        reject(httpErr(413, `Request body exceeds the ${limit} byte limit.`, 'invalid_request_error', 'body_too_large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', () => {
      if (!settled) {
        settled = true;
        reject(httpErr(400, 'Failed to read request body.', 'invalid_request_error', 'body_read_error'));
      }
    });
  });
}

// 413 后温和排水：让客户端把在途 body 发完并读到 413 响应，再关连接（避免 RST 丢响应）
function drainThenClose(req, res) {
  res.setHeader('connection', 'close');
  const arm = () => {
    let drained = 0;
    const done = () => req.destroy();
    const timer = setTimeout(done, 2000);
    req.on('data', (c) => {
      drained += c.length;
      if (drained > 8 * 1024 * 1024) {
        clearTimeout(timer);
        done();
      }
    });
    req.on('end', () => {
      clearTimeout(timer);
      done();
    });
    req.on('error', () => {
      clearTimeout(timer);
      done();
    });
    req.resume();
  };
  if (res.writableFinished) arm();
  else res.on('finish', arm);
}

/* ------------------------------ 服务 ------------------------------ */

if (!SITE_KEY) {
  console.warn('[opc-proxy] WARNING: OPC_PROXY_KEY 未设置——不带 Authorization 的请求将收到 500 proxy_misconfigured。');
}

const server = http.createServer((req, res) => {
  const start = Date.now();
  const requestId = randomUUID();
  applyCors(req, res);
  res.setHeader('x-request-id', requestId);

  const handle = async () => {
    const url = new URL(req.url, 'http://internal.invalid');
    const path = url.pathname.replace(/\/+$/, '') || '/';

    // CORS 预检（不消耗限流配额）
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-max-age': '86400' });
      res.end();
      return;
    }

    if (req.method === 'GET' && path === '/health') {
      sendJson(res, 200, {
        ok: true,
        service: 'opc-llm-proxy',
        upstream: UPSTREAM,
        passthrough_auth: PASSTHROUGH_AUTH,
        limits: { rate_per_min: RATE_PER_MIN, daily_cap: DAILY_CAP, body_limit_bytes: BODY_LIMIT },
        usage_today: { date: daily.day, count: daily.count },
        request_id: requestId,
      });
      return;
    }

    if (req.method !== 'POST' || !isChatPath(path)) {
      logLine(req, 404, start);
      sendJson(res, 404, openaiError(404, `Not found: ${req.method} ${url.pathname}`, 'invalid_request_error', 'not_found'));
      return;
    }

    const ip = clientIp(req);

    // 每 IP 令牌桶
    if (!takeToken(ip)) {
      logLine(req, 429, start);
      res.setHeader('retry-after', '60');
      sendJson(res, 429, openaiError(429, 'Rate limit exceeded for your address. Retry shortly.', 'rate_limit_error', 'rate_limit_exceeded'));
      return;
    }
    // 全站每日上限（UTC 日重置）。只读检查：扣减在上游转发成功后（consumeDaily）。
    if (!dailyHasBudget()) {
      logLine(req, 429, start);
      res.setHeader('retry-after', String(secondsUntilUtcMidnight()));
      sendJson(res, 429, openaiError(429, `Site-wide daily request cap (${DAILY_CAP}) reached. Resets at UTC midnight.`, 'rate_limit_error', 'daily_cap_exceeded'));
      return;
    }

    // 请求体（带大小上限）
    let raw;
    try {
      raw = await readBody(req, BODY_LIMIT);
    } catch (err) {
      const status = err.status || 413;
      logLine(req, status, start);
      if (status === 413) drainThenClose(req, res);
      sendJson(res, status, openaiError(status, err.publicMessage || 'Request body too large.', err.type || 'invalid_request_error', err.code || 'body_too_large'));
      return;
    }

    // OpenAI chat 格式校验（宽松：合法 JSON + 非空 messages 数组）
    let payload;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      logLine(req, 400, start);
      sendJson(res, 400, openaiError(400, 'Request body is not valid JSON.', 'invalid_request_error', 'invalid_json'));
      return;
    }
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.messages) || payload.messages.length === 0) {
      logLine(req, 400, start);
      sendJson(res, 400, openaiError(400, 'Request must be OpenAI chat format: {"model": "...", "messages": [...]}.', 'invalid_request_error', 'invalid_request'));
      return;
    }

    /* Authorization 策略：
     *  - 访客自带 key：默认透传（规范要求不得替换）；
     *    OPC_PROXY_PASSTHROUGH_AUTH=false 时 403 拒绝。
     *  - 访客不带 key：注入站点 key（只存在于服务端）。 */
    const visitorAuth = req.headers['authorization'];
    let authHeader;
    if (visitorAuth) {
      if (!PASSTHROUGH_AUTH) {
        logLine(req, 403, start);
        sendJson(res, 403, openaiError(403, 'This endpoint is publisher-funded; visitor-supplied Authorization headers are not accepted here.', 'authentication_error', 'byok_not_accepted'));
        return;
      }
      authHeader = visitorAuth;
    } else {
      if (!SITE_KEY) {
        logLine(req, 500, start);
        sendJson(res, 500, openaiError(500, 'Proxy is missing OPC_PROXY_KEY and the request carries no Authorization header.', 'api_error', 'proxy_misconfigured'));
        return;
      }
      authHeader = `Bearer ${SITE_KEY}`;
    }

    const wantsStream = payload.stream === true || String(req.headers.accept || '').includes('text/event-stream');

    // 转发上游。abortUpstream：客户端中途断开时掐断上游连接（审查 P1-1），
    // 避免断连后上游继续计费生成；与上游超时信号合并。
    const abortUpstream = new AbortController();
    const upstreamSignal = UPSTREAM_TIMEOUT_MS > 0
      ? AbortSignal.any([AbortSignal.timeout(UPSTREAM_TIMEOUT_MS), abortUpstream.signal])
      : abortUpstream.signal;
    let upstream;
    try {
      upstream = await fetch(`${UPSTREAM}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': req.headers['content-type'] || 'application/json',
          accept: wantsStream ? 'text/event-stream' : 'application/json',
          authorization: authHeader,
          'x-request-id': requestId,
        },
        body: raw,
        signal: upstreamSignal,
      });
    } catch (err) {
      const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
      const status = timedOut ? 504 : 502;
      logLine(req, status, start);
      sendJson(res, status, openaiError(status, timedOut ? `Upstream timed out after ${UPSTREAM_TIMEOUT_MS}ms.` : 'Upstream request failed (connection error).', 'api_error', timedOut ? 'upstream_timeout' : 'upstream_error'));
      return;
    }
    // 预算扣减：只统计真正到达上游的请求（本地拒绝已在前面 return，不计入）。
    consumeDaily();

    // 回传（SSE 与 JSON 都透传；不回传 content-length/content-encoding，交给 Node 分块）
    const outHeaders = {
      'content-type': upstream.headers.get('content-type') || 'application/json',
      'cache-control': 'no-store',
    };
    const retryAfter = upstream.headers.get('retry-after');
    if (retryAfter) outHeaders['retry-after'] = retryAfter;
    res.writeHead(upstream.status, outHeaders);
    logLine(req, upstream.status, start, wantsStream ? 'stream=true' : '');

    if (!upstream.body) {
      res.end();
      return;
    }
    res.flushHeaders();
    const src = Readable.fromWeb(upstream.body);
    src.on('error', () => res.destroy());
    src.pipe(res);
    await new Promise((resolve) => {
      if (res.destroyed || res.writableFinished) resolve();
      else res.on('close', () => {
        // 客户端中途断开（刷新/放弃）：掐断上游，别让它把生成跑完还占着计费连接。
        if (!res.writableFinished) abortUpstream.abort();
        resolve();
      });
    });
  };

  handle().catch((err) => {
    if (!res.headersSent) {
      logLine(req, 500, start);
      sendJson(res, 500, openaiError(500, 'Internal proxy error.', 'api_error', 'internal_error'));
    } else {
      res.destroy(); // 流中途失败：连接已写了一半，只能断
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[opc-proxy] listening on http://${HOST}:${PORT}`);
  console.log(
    `[opc-proxy] upstream=${UPSTREAM} passthrough_auth=${PASSTHROUGH_AUTH} cors=${CORS_ORIGIN} ` +
      `rate_per_min=${RATE_PER_MIN}/ip daily_cap=${DAILY_CAP} body_limit=${BODY_LIMIT}B timeout=${UPSTREAM_TIMEOUT_MS}ms trust_proxy=${TRUST_PROXY}`
  );
  console.log(`[opc-proxy] OPC_PROXY_KEY: ${SITE_KEY ? `set (length ${SITE_KEY.length})` : 'NOT SET'}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
