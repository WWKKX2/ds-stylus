'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../web/core/metrics.core.js');

test('estimateTokens: 中文 0.6 / 英文 0.3 / 空白 0.1', () => {
  assert.equal(core.estimateTokens('你好').toFixed(1), '1.2');
  assert.equal(core.estimateTokens('abcd').toFixed(1), '1.2');
  assert.equal(core.estimateTokens(' ').toFixed(1), '0.1');
  assert.equal(core.estimateTokens(''), 0);
  assert.ok(core.estimateTokens('你好 world') > 0);
});

test('fmtTokens / fmtDuration', () => {
  assert.equal(core.fmtTokens(0), '0');
  assert.equal(core.fmtTokens(999), '999');
  assert.equal(core.fmtTokens(1200), '1.2K');
  assert.equal(core.fmtTokens(12800), '13K');
  assert.equal(core.fmtTokens(128000), '128K');
  assert.equal(core.fmtTokens(1500000), '1.5M');
  assert.equal(core.fmtDuration(820), '820ms');
  assert.equal(core.fmtDuration(1234), '1.23s');
  assert.equal(core.fmtDuration(null), '--');
});

test('resolveModel / normalizeUsage', () => {
  assert.equal(core.resolveModel('deepseek-reasoner').id, 'deepseek-reasoner');
  assert.equal(core.resolveModel('DeepSeek V3').id, 'deepseek-chat');
  assert.equal(core.resolveModel('deepseek-reasoner').contextLimit, 128000);
  const u = core.normalizeUsage({ prompt_tokens: 10, completion_tokens: 20, prompt_cache_hit_tokens: 4 });
  assert.deepEqual(u, { prompt_tokens: 10, completion_tokens: 20, prompt_cache_hit_tokens: 4, prompt_cache_miss_tokens: null });
  assert.equal(core.normalizeUsage({ foo: 1 }), null);
  assert.equal(core.normalizeUsage(null), null);
});

test('engine: 一轮完整生命周期（TTFT / TPS / 均值 / 会话累计）', () => {
  let now = 1_000_000;
  const e = core.createEngine({ now: () => now, contextLimit: 128000 });
  const seen = [];
  e.on((s) => seen.push(s.state));

  e.beginTurn({ source: 'none', at: now });
  assert.equal(e.snapshot().state, 'waiting');

  now += 800;
  e.addDelta('你好世界', { source: 'dom' }); // 4 字 × 0.6 = 2.4 token
  let s = e.snapshot();
  assert.equal(s.state, 'streaming');
  assert.equal(s.ttftMs, 800);
  assert.equal(s.outTokens, 2);
  assert.equal(s.outExact, false);

  now += 1000;
  e.addDelta('abcdefgh', { source: 'dom' }); // 8 × 0.3 = 2.4
  s = e.snapshot();
  assert.equal(s.outTokens, 5); // 4.8 四舍五入
  assert.ok(s.tps > 0, 'streaming 时应有实时 TPS');
  assert.ok(s.avgTps > 0);

  now += 500;
  e.endTurn('done');
  s = e.snapshot();
  assert.equal(s.state, 'done');
  assert.equal(s.tps, s.avgTps); // 结束后 TPS 保留本轮平均速度
  assert.ok(s.avgTps > 0);
  assert.equal(s.sessionOut, s.outTokens);
  assert.equal(s.turns, 1);
  assert.equal(e._state().lastTurn.reason, 'done');
  assert.deepEqual(seen.slice(0, 2), ['waiting', 'streaming']);
});

test('normalizeUsage: 解析 DeepSeek usage_breakdown（Input/Output + footer.progress）', () => {
  const u = core.normalizeUsage({
    sections: [{ items: [
      { title: 'Input', subtitle: 'Cache miss', quantity: '67 tokens' },
      { title: 'Output', quantity: '169 tokens' }
    ] }],
    footer: { text: 'Context usage as of this turn: 0%', progress: 0.00007186397429435484 }
  });
  assert.equal(u.prompt_tokens, 67);
  assert.equal(u.completion_tokens, 169);
  assert.equal(u.prompt_cache_miss_tokens, 67);
  assert.equal(u.prompt_cache_hit_tokens, null);
  assert.ok(Math.abs(u.context_progress - 0.00007186397429435484) < 1e-12);
  // 百分比写法（>1）归一化为 0..1
  const pct = core.normalizeUsage({ sections: [], footer: { progress: 42 } });
  assert.ok(Math.abs(pct.context_progress - 0.42) < 1e-12);
});

test('engine: 上下文占用来自服务端 progress，DOM 估算不覆盖', () => {
  let now = 0;
  const e = core.createEngine({ now: () => now, contextLimit: 890880 });
  e.beginTurn({ source: 'sse', at: now });
  now = 100;
  e.addDelta('你好', { source: 'sse' });
  e.setUsage({ sections: [{ items: [{ title: 'Input', quantity: '67 tokens' }, { title: 'Output', quantity: '169 tokens' }] }], footer: { progress: 0.00007186397429435484 } });
  e.endTurn('done');
  let s = e.snapshot();
  assert.equal(s.outTokens, 169);
  assert.equal(s.outExact, true);
  assert.equal(s.inTokens, 67);
  assert.equal(s.ctxExact, true);
  assert.equal(s.ctxUsed, Math.round(0.00007186397429435484 * 890880));
  // 非生成状态下 DOM 估算被忽略
  e.setContext(5000);
  assert.equal(e.snapshot().ctxUsed, s.ctxUsed);
  // 服务端原值可覆盖
  e.setContext(123, { raw: true, server: true });
  assert.equal(e.snapshot().ctxUsed, 123);
});

test('engine: usage 回填为精确值，缓存命中生效', () => {
  let now = 0;
  const e = core.createEngine({ now: () => now });
  e.beginTurn({ source: 'sse', at: now });
  now = 100;
  e.addDelta('你好世界', { source: 'sse' });
  e.setAccumulatedOutput(3);
  e.setUsage({ prompt_tokens: 120, completion_tokens: 3, prompt_cache_hit_tokens: 64 });
  const s = e.snapshot();
  assert.equal(s.outTokens, 3);
  assert.equal(s.outExact, true);
  assert.equal(s.inTokens, 120);
  assert.equal(s.inExact, true);
  assert.equal(s.cacheHit, 64);
  e.endTurn('done');
});

test('engine: SSE 到达时覆盖 DOM 估算，不重复计数', () => {
  let now = 0;
  const e = core.createEngine({ now: () => now });
  e.beginTurn({ source: 'dom', at: now });
  now = 200;
  e.addDelta('你好世界', { source: 'dom' });
  assert.equal(e.snapshot().source, 'dom');
  assert.equal(e.snapshot().outTokens, 2);

  now = 300;
  e.beginTurn({ source: 'sse', at: 50 }); // fetch 钩子以请求发出时刻重启本轮
  e.addDelta('你好世界', { source: 'sse' });
  const s = e.snapshot();
  assert.equal(s.source, 'sse');
  assert.equal(s.outTokens, 2);
  assert.equal(s.ttftMs, 250);

  // SSE 生效后 DOM 增量被忽略
  e.addDelta('额外文本', { source: 'dom' });
  assert.equal(e.snapshot().outTokens, 2);
});

test('engine: SSE 收尾后 1.5s 内的 DOM 尾巴不另起一轮', () => {
  let now = 0;
  const e = core.createEngine({ now: () => now });
  e.beginTurn({ source: 'sse', at: now });
  now = 100;
  e.addDelta('abc', { source: 'sse' });
  now = 200;
  e.endTurn('done');
  const before = e.snapshot();
  now = 260;
  e.addDelta('def', { source: 'dom' }); // 页面渲染晚到的尾巴
  const s = e.snapshot();
  assert.equal(s.state, 'done');
  assert.equal(s.turnId, before.turnId);
  assert.equal(s.outTokens, before.outTokens);
  assert.equal(s.turns, 1);

  // 超过保护窗的 DOM 增量才视为新一轮（例如站点改用 XHR 的情况）
  now = 5000;
  e.addDelta('ghi', { source: 'dom' });
  assert.equal(e.snapshot().state, 'streaming');
  assert.equal(e.snapshot().source, 'dom');
});

test('engine: 上下文占用与上限、百分比', () => {
  let now = 0;
  const e = core.createEngine({ now: () => now, contextLimit: 1000, systemPromptTokens: 100 });
  e.setContext(400);
  let s = e.snapshot();
  assert.equal(s.ctxUsed, 500);
  assert.equal(s.ctxPct, 50);
  e.setContext(900);
  s = e.snapshot();
  assert.equal(s.ctxPct, 100);
  e.setContextLimit(2000);
  assert.equal(e.snapshot().ctxPct, 50);
});

test('engine: 中止 / 出错 / 采样曲线', () => {
  let now = 0;
  const e = core.createEngine({ now: () => now });
  e.beginTurn({ source: 'sse', at: now });
  now = 100;
  e.addDelta('abc', { source: 'sse' });
  now = 200;
  e.sample();
  now = 400;
  e.sample();
  assert.equal(e.snapshot().history.length, 2);
  e.endTurn('aborted');
  assert.equal(e.snapshot().state, 'aborted');
  assert.equal(e.snapshot().finishReason, 'aborted');

  e.beginTurn({ source: 'sse', at: now });
  e.endTurn('error');
  assert.equal(e.snapshot().state, 'error');
  // 空闲后 sample 不再追加
  const n = e.snapshot().history.length;
  now = 900;
  e.sample();
  e.sample();
  assert.equal(e.snapshot().history.length, n);
});
