#!/usr/bin/env node
/**
 * test-mock-upstream.mjs — 极简 OpenAI 兼容 mock 上游，用来在本地自测代理。
 *
 *   node test-mock-upstream.mjs          # 监听 127.0.0.1:8791（MOCK_PORT / MOCK_HOST 可改）
 *
 * 行为：
 *  - POST /chat/completions
 *      · 无 Authorization 头  → 401（用来验证代理确实注入了站点 key）
 *      · 带 Authorization 头  → 正常应答，并在响应里回显 key 指纹
 *        （前 13 个字符 + 总长度，绝不回显完整 key），用来区分「站点 key 注入」
 *        与「访客 key 透传」两种情况
 *      · body.stream = true   → SSE（chat.completion.chunk 分块，块间 40ms，最后 [DONE]）
 *      · 否则                 → JSON chat.completion
 *  - GET  /health → { ok: true }
 */

import http from 'node:http';

const PORT = Number(process.env.MOCK_PORT || 8791);
const HOST = process.env.MOCK_HOST || '127.0.0.1';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fingerprint = (auth) => `${String(auth).slice(0, 13)}...(len=${String(auth).length})`;

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('mock: body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://mock');

    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, service: 'mock-upstream' }));
    }

    if (req.method !== 'POST' || url.pathname.replace(/\/+$/, '') !== '/chat/completions') {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          error: { message: `mock: no route ${req.method} ${url.pathname}`, type: 'invalid_request_error', param: null, code: 'not_found' },
        })
      );
    }

    const raw = await readBody(req);
    let payload = {};
    try {
      payload = JSON.parse(raw.toString('utf8') || '{}');
    } catch {
      // mock 宽松处理：解析失败当空对象
    }

    const auth = req.headers.authorization;
    if (!auth) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          error: {
            message: 'mock upstream: missing Authorization header (proxy should have injected the site key)',
            type: 'authentication_error',
            param: null,
            code: 'missing_auth',
          },
        })
      );
    }

    const model = typeof payload.model === 'string' && payload.model ? payload.model : 'mock-model';
    const msgs = Array.isArray(payload.messages) ? payload.messages : [];
    const lastUser = [...msgs].reverse().find((m) => m && m.role === 'user');
    const said = lastUser && typeof lastUser.content === 'string' ? lastUser.content.slice(0, 80) : '(empty)';
    const authFp = fingerprint(auth);
    const id = `chatcmpl-mock-${Date.now().toString(36)}`;
    const created = Math.floor(Date.now() / 1000);

    // ---- SSE 流式 ----
    if (payload.stream === true) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-mock-auth': authFp,
      });
      const chunk = (delta, finish = null) =>
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      res.write(chunk({ role: 'assistant', content: '' }));
      for (const piece of ['Hello', ' from', ' mock', ' upstream']) {
        await sleep(40);
        res.write(chunk({ content: piece }));
      }
      await sleep(40);
      res.write(chunk({}, 'stop'));
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    // ---- 非流式 JSON ----
    res.writeHead(200, { 'content-type': 'application/json', 'x-mock-auth': authFp });
    res.end(
      JSON.stringify({
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: `Mock reply. auth=${authFp}; you said: "${said}"` },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 9, completion_tokens: 12, total_tokens: 21 },
      })
    );
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `mock internal error: ${err && err.message}`, type: 'api_error', param: null, code: 'mock_error' } }));
    } else {
      res.destroy();
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[mock-upstream] listening on http://${HOST}:${PORT}`);
  console.log('[mock-upstream] POST /chat/completions (JSON + SSE) · 无 Authorization → 401 · 响应回显 key 指纹');
});
