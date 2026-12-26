'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 在 Node 里搭一个最小的「页面主世界」：window = globalThis，带 location 与可替换的 fetch。
globalThis.window = globalThis;
globalThis.location = { href: 'https://chat.deepseek.com/a/chat/s/demo' };
globalThis.localStorage = {
  getItem: () => JSON.stringify({
    entries: {
      normal_history_and_file_token_limit: { value: 890880 },
      r1_history_and_file_token_limit: { value: 890880 }
    }
  })
};
globalThis.__DSM__ = Object.assign(globalThis.__DSM__ || {}, require('../web/core/metrics.core.js'));
require('../web/adapters/sse-hook.js');

const DSM = globalThis.__DSM__;

function fixture(name) {
  return fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
}

function sseResponse(text) {
  const enc = new TextEncoder();
  const bytes = enc.encode(text);
  const stream = new ReadableStream({
    start(controller) {
      let off = 0;
      const pump = () => {
        if (off >= bytes.length) { controller.close(); return; }
        // 每 tick 推 3 个 97 字节的小块，故意切在行/字符中间，验证跨 chunk 缓冲拼接
        for (let k = 0; k < 3 && off < bytes.length; k++) {
          controller.enqueue(bytes.slice(off, off + 97));
          off += 97;
        }
        setTimeout(pump, 1);
      };
      pump();
    }
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function waitFor(fn, ms = 1500) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      let ok = false;
      try { ok = fn(); } catch (e) { reject(e); return; }
      if (ok) return resolve();
      if (Date.now() - t0 > ms) return reject(new Error('waitFor timeout'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function setup(responseText) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, method: (init && init.method) || 'GET' });
    return sseResponse(responseText);
  };
  const engine = DSM.createEngine({ now: () => Date.now() });
  DSM.installSSEHook(engine);
  return { engine, calls };
}

test('SSE 路径式载荷：content 增量 + accumulated_token_usage 记为上下文 + usage', async () => {
  const { engine } = setup(fixture('sse-path.txt'));
  await fetch('https://chat.deepseek.com/api/v0/chat/completion', { method: 'POST' });
  await waitFor(() => engine.snapshot().state === 'done');
  const s = engine.snapshot();
  assert.equal(s.source, 'sse');
  assert.equal(s.outTokens, 3); // 末行 usage.completion_tokens=3 回填精确值
  assert.equal(s.outExact, true);
  assert.equal(s.inTokens, 120);
  assert.equal(s.inExact, true);
  assert.equal(s.cacheHit, 64);
  assert.equal(s.ctxUsed, 2); // accumulated_token_usage 视为上下文占用
  assert.equal(s.finishReason, 'done');
  assert.ok(DSM.diag.sse.intercepts >= 1);
  assert.ok(DSM.diag.sse.lines >= 5);
});

test('SSE 旧版嵌套载荷：response.content 拼接，accumulated_token_usage 为上下文', async () => {
  const { engine } = setup(fixture('sse-legacy.txt'));
  await fetch('https://chat.deepseek.com/api/v0/chat/completion', { method: 'POST' });
  await waitFor(() => engine.snapshot().state === 'done');
  const s = engine.snapshot();
  assert.equal(s.outTokens, 3); // "Hello world" 11 × 0.3 = 3.3 → 3
  assert.equal(s.outExact, false);
  assert.equal(s.source, 'sse');
  assert.equal(s.ctxUsed, 3);
});

test('SSE 真实站点协议（event: 行 + 路径操作 + SET fragments 差量 + usage_breakdown）', async () => {
  const { engine } = setup(fixture('sse-real.txt'));
  await fetch('https://chat.deepseek.com/api/v0/chat/completion', { method: 'POST' });
  await waitFor(() => engine.snapshot().state === 'done');
  const s = engine.snapshot();
  assert.equal(s.source, 'sse');
  assert.equal(s.state, 'done');
  assert.equal(s.outTokens, 169);       // usage_breakdown Output 精确值（含思考 token）
  assert.equal(s.outExact, true);
  assert.equal(s.inTokens, 67);         // usage_breakdown Input 精确值
  assert.equal(s.inExact, true);
  assert.equal(s.ctxLimit, 890880);     // 来自站点 localStorage
  assert.equal(s.ctxUsed, 64);          // footer.progress × 上限
  assert.equal(s.ctxExact, true);
  assert.ok(s.ttftMs != null && s.ttftMs >= 0 && s.ttftMs < 500, 'TTFT 应为请求发出到首 token 的时间');
  assert.ok(s.avgTps > 0, '结束后应保留本轮平均 TPS');
  assert.equal(s.turns, 1);             // 整条消息只算一轮（THINK → RESPONSE 不切轮）
  // 流式文本没有重复计数：THINK 234 字 + RESPONSE 10 字 ≈ 150 token 估算，不可能超过精确值太多
  assert.ok(s.charsOut > 200 && s.charsOut < 300, 'charsOut=' + s.charsOut);
});

test('SSE 纯字符串 v 载荷：走估算，不标精确', async () => {
  const { engine } = setup(fixture('sse-plain.txt'));
  await fetch('https://chat.deepseek.com/api/v0/chat/completion', { method: 'POST' });
  await waitFor(() => engine.snapshot().state === 'done');
  const s = engine.snapshot();
  assert.equal(s.outTokens, 2); // "foobar" = 6 × 0.3 = 1.8 → 2
  assert.equal(s.outExact, false);
});

test('非对话接口不被拦截、不开启轮次', async () => {
  const { engine, calls } = setup('data: {"p":"response/content","v":"x"}\n');
  await fetch('https://chat.deepseek.com/api/v0/users/current', { method: 'GET' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls.length, 1);
  assert.equal(engine.snapshot().state, 'idle');
});

test('请求失败时结束为 error，不卡在 waiting', async () => {
  globalThis.fetch = async () => { throw new Error('network down'); };
  const engine = DSM.createEngine({ now: () => Date.now() });
  DSM.installSSEHook(engine);
  await assert.rejects(() => fetch('https://chat.deepseek.com/api/v0/chat/completion', { method: 'POST' }));
  assert.equal(engine.snapshot().state, 'error');
});
