'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 真实站点（2026-12）用 XMLHttpRequest 发 POST /api/v0/chat/completion，通过读取
// xhr.responseText 增量解析 SSE。这里用假的 XMLHttpRequest 验证 XHR 钩子与真实协议解析。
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

class FakeXHR {
  constructor() {
    this._listeners = {};
    this.responseType = '';
    this.responseText = '';
    this.readyState = 0;
    this.status = 0;
    this._sent = false;
  }
  open(method, url) { this._method = method; this._url = url; this.readyState = 1; }
  addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); }
  _emit(type) { (this._listeners[type] || []).forEach((fn) => fn({ type })); }
  send() { this._sent = true; }
  // 测试驱动：追加一段响应文本并触发 progress（模拟 xhr.responseText 增长）
  push(chunk) {
    this.responseText += chunk;
    this.status = 200;
    this.readyState = 3;
    this._emit('progress');
    this._emit('readystatechange');
  }
  finish(status) {
    this.status = status == null ? 200 : status;
    this.readyState = 4;
    this._emit('loadend');
  }
}
globalThis.XMLHttpRequest = FakeXHR;

globalThis.__DSM__ = Object.assign(globalThis.__DSM__ || {}, require('../web/core/metrics.core.js'));
require('../web/adapters/sse-hook.js');
const DSM = globalThis.__DSM__;

const engine = DSM.createEngine({ now: () => Date.now() });
DSM.installSSEHook(engine);

function fixture(name) {
  return fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
}

test('XHR 真实协议：流式中估算，结束用 usage_breakdown 精确值，整条消息只算一轮', () => {
  engine.reset();
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/v0/chat/completion');
  xhr.send('{}');
  assert.equal(xhr._sent, true);
  assert.equal(engine.snapshot().state, 'waiting');
  assert.equal(engine.snapshot().turnId, 1);

  const text = fixture('sse-real.txt');
  const cut = text.indexOf('{"p":"response","o":"BATCH"');
  assert.ok(cut > 0);
  // 分多次 progress 喂入，故意切在行/多字节字符中间
  for (let i = 0; i < cut; i += 53) xhr.push(text.slice(i, Math.min(cut, i + 53)));

  let s = engine.snapshot();
  assert.equal(s.state, 'streaming');
  assert.equal(s.source, 'sse');
  assert.equal(s.outExact, false); // 流式中为估算
  assert.ok(s.outTokens > 0);
  assert.ok(s.ttftMs != null && s.ttftMs >= 0);
  assert.equal(s.ctxUsed, 0); // 结束前只有估算，上下文等待服务端数据

  xhr.push(text.slice(cut));
  xhr.finish(200);

  s = engine.snapshot();
  assert.equal(s.state, 'done');
  assert.equal(s.source, 'sse');
  assert.equal(s.outTokens, 169);
  assert.equal(s.outExact, true);
  assert.equal(s.inTokens, 67);
  assert.equal(s.inExact, true);
  assert.equal(s.ctxUsed, 64); // usage_breakdown.footer.progress × 890880 覆盖 accumulated
  assert.equal(s.ctxLimit, 890880);
  assert.equal(s.turns, 1);
  assert.ok(s.avgTps > 0);
  assert.ok(DSM.diag.sse.intercepts >= 1);
  assert.ok(DSM.diag.sse.reqs.some((r) => r.via === 'xhr'));
});

test('XHR 非对话接口不拦截、不开启轮次', () => {
  engine.reset();
  const before = DSM.diag.sse.intercepts;
  const xhr = new XMLHttpRequest();
  xhr.open('GET', '/api/v0/users/current');
  xhr.send();
  xhr.push('data: {"p":"response/content","v":"x"}\n');
  xhr.finish(200);
  assert.equal(engine.snapshot().state, 'idle');
  assert.equal(DSM.diag.sse.intercepts, before);
});

test('XHR 中止（status 0）结束为 aborted，不卡在 waiting', () => {
  engine.reset();
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/v0/chat/completion');
  xhr.send('{}');
  assert.equal(engine.snapshot().state, 'waiting');
  xhr.finish(0);
  assert.equal(engine.snapshot().state, 'aborted');
});

test('XHR 请求失败（status 500）结束为 error', () => {
  engine.reset();
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/v0/chat/regenerate');
  xhr.send('{}');
  xhr.push('event: error\ndata: {"message":"boom"}\n');
  xhr.finish(500);
  assert.equal(engine.snapshot().state, 'error');
});
