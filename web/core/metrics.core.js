/* DS Stylus · 指标内核 (metrics.core.js)
 * 纯逻辑、无 DOM 依赖；浏览器下挂到 globalThis.__DSM__，Node 下 module.exports。
 * 口径见 docs/PLAN.md §4。 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.__DSM__ = Object.assign(root.__DSM__ || {}, api);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var VERSION = '1.2.0';
  var DEFAULT_CONTEXT_LIMIT = 128000;
  // 站点通过 usage_breakdown.footer.progress 直接给出上下文占用比例，
  // 因此不再给估算值硬加「系统提示」预留；保留选项供无服务端数据时覆盖。
  var DEFAULT_SYSTEM_TOKENS = 0;
  var TPS_WINDOW_MS = 1000;
  var MIN_TPS_SPAN_MS = 300; // 起步阶段（不足 300ms）按 300ms 计，避免首个分片算出虚高 TPS
  var EVENTS_KEEP_MS = 4000;
  var HISTORY_MAX = 120;

  /* ---------------- token 估算器 ----------------
   * DeepSeek 官方口径：1 中文字符 ≈ 0.6 token，1 英文字符 ≈ 0.3 token。
   * 空白按 0.1 计，避免整段空白被忽略。 */
  function estimateTokens(text) {
    if (!text) return 0;
    var t = 0;
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 0x3000) { t += 0.1; continue; }
      if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf) ||
          (c >= 0x3000 && c <= 0x303f) || (c >= 0xff00 && c <= 0xffef) ||
          (c >= 0x3040 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af)) { t += 0.6; continue; }
      if (c >= 0xd800 && c <= 0xdbff) { t += 0.3; i++; continue; } // 代理对按一个字符算
      t += 0.3;
    }
    return t;
  }

  function fmtTokens(n) {
    n = Number(n) || 0;
    if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (Math.abs(n) >= 10000) return Math.round(n / 1000) + 'K';
    if (Math.abs(n) >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(Math.round(n));
  }

  function fmtDuration(ms) {
    if (ms == null || !isFinite(ms)) return '--';
    if (ms < 1000) return Math.round(ms) + 'ms';
    if (ms < 60000) return (ms / 1000).toFixed(2) + 's';
    var m = Math.floor(ms / 60000), s = Math.round((ms % 60000) / 1000);
    return m + 'm' + (s < 10 ? '0' : '') + s + 's';
  }

  function round1(n) { return Math.round((Number(n) || 0) * 10) / 10; }
  function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

  var DEFAULT_MODELS = {
    'deepseek-chat': { label: 'DeepSeek V3', contextLimit: 128000 },
    'deepseek-reasoner': { label: 'DeepSeek R1', contextLimit: 128000 }
  };

  function resolveModel(name, models) {
    var table = models || DEFAULT_MODELS;
    var s = String(name || '').toLowerCase();
    var id = /reason|r1|think/.test(s) ? 'deepseek-reasoner' : 'deepseek-chat';
    var m = table[id] || DEFAULT_MODELS[id];
    return { id: id, label: m.label, contextLimit: m.contextLimit };
  }

  function parseTokenQty(v) {
    if (typeof v === 'number' && isFinite(v)) return v;
    if (typeof v !== 'string') return null;
    var m = v.replace(/,/g, '').match(/(\d+(?:\.\d+)?)/);
    return m ? Number(m[1]) : null;
  }

  /* 把各种写法的 usage 归一化；不是 usage 对象则返回 null。
   * 支持 OpenAI 风格（prompt_tokens / completion_tokens …）以及 DeepSeek 站点的
   * usage_breakdown：sections[].items[] 里 title=Input/Output、quantity="67 tokens"；
   * footer.progress 是服务端算好的本轮上下文占用比例（0..1）。 */
  function normalizeUsage(o) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
    var pick = function () {
      for (var i = 0; i < arguments.length; i++) {
        var k = arguments[i];
        if (typeof o[k] === 'number' && isFinite(o[k])) return o[k];
      }
      return null;
    };
    var prompt = pick('prompt_tokens', 'promptTokens', 'input_tokens', 'inputTokens');
    var completion = pick('completion_tokens', 'completionTokens', 'output_tokens', 'outputTokens');
    var hit = pick('prompt_cache_hit_tokens', 'promptCacheHitTokens', 'cache_hit_tokens', 'cacheHitTokens');
    var miss = pick('prompt_cache_miss_tokens', 'promptCacheMissTokens');
    if (Array.isArray(o.sections)) {
      for (var si = 0; si < o.sections.length; si++) {
        var items = o.sections[si] && o.sections[si].items;
        if (!Array.isArray(items)) continue;
        for (var ii = 0; ii < items.length; ii++) {
          var it = items[ii];
          if (!it || typeof it !== 'object') continue;
          var qty = parseTokenQty(it.quantity);
          if (qty == null) continue;
          var title = String(it.title || '').toLowerCase();
          var sub = String(it.subtitle || '').toLowerCase();
          if (/input|prompt|输入/.test(title)) {
            if (prompt == null) prompt = qty;
            if (/cache\s*hit|命中/.test(sub) && !/miss|未命中/.test(sub)) {
              if (hit == null) hit = qty;
            } else if (/cache\s*miss|未命中/.test(sub)) {
              if (miss == null) miss = qty;
            }
          } else if (/output|completion|输出/.test(title)) {
            if (completion == null) completion = qty;
          }
        }
      }
    }
    var progress = null;
    if (o.footer && typeof o.footer === 'object') {
      var p = o.footer.progress;
      if (typeof p === 'number' && isFinite(p) && p >= 0) progress = p > 1 ? p / 100 : p;
    }
    if (prompt == null && completion == null && progress == null) return null;
    var res = {
      prompt_tokens: prompt == null ? null : prompt,
      completion_tokens: completion == null ? null : completion,
      prompt_cache_hit_tokens: hit,
      prompt_cache_miss_tokens: miss
    };
    if (progress != null) res.context_progress = progress;
    return res;
  }

  /* ---------------- 引擎 ---------------- */
  function createEngine(opts) {
    opts = opts || {};
    var nowFn = opts.now || function () { return Date.now(); };
    var systemTokens = opts.systemPromptTokens != null ? opts.systemPromptTokens : DEFAULT_SYSTEM_TOKENS;
    var modelTable = opts.models || DEFAULT_MODELS;
    var limitExplicit = !!opts.contextLimit; // 显式/站点给出的上限优先于模型默认值

    var listeners = [];
    var turnSeq = 0;
    var s = {
      state: 'idle',          // idle | waiting | streaming | done | aborted | error
      source: 'none',         // none | sse | dom
      turnId: 0,
      turnStart: 0,
      firstTokenAt: 0,
      lastDeltaAt: 0,
      endAt: 0,
      outTokens: 0,           // 本轮输出（估算或精确）
      outExact: false,
      inTokens: 0,
      inExact: false,
      cacheHit: 0,
      charsOut: 0,
      ctxUsed: 0,
      ctxExact: false,         // 上下文占用来自服务端（progress / accumulated_token_usage）
      ctxLimit: opts.contextLimit || DEFAULT_CONTEXT_LIMIT,
      sessionOut: 0,
      turns: 0,
      model: 'deepseek-chat',
      finishReason: '',
      sawFinish: false,
      events: [],             // [{t, tok}] 用于 TPS 窗口
      history: [],            // [{t, v}] 采样曲线
      lastTurn: null
    };

    function emit() {
      var snap = snapshot();
      for (var i = 0; i < listeners.length; i++) {
        try { listeners[i](snap); } catch (e) { /* 隔离监听者异常 */ }
      }
    }

    function prune(now) {
      var cut = now - EVENTS_KEEP_MS;
      while (s.events.length && s.events[0].t < cut) s.events.shift();
    }

    /* 实时 TPS：最近 1 秒内到达的 token 数 ÷ 实际窗口时长。
     * 窗口起点取 max(now - 1s, 首 token 时刻)，分母就是真实经过的时间——
     * 不会因为分片集中在窗口末尾一小段而把速率放大；没有新 token 时随窗口滑动自然衰减。 */
    function instantTps(now) {
      if (s.state !== 'streaming') return 0;
      prune(now);
      var from = now - TPS_WINDOW_MS;
      if (s.firstTokenAt && from < s.firstTokenAt) from = s.firstTokenAt;
      var sum = 0;
      for (var i = 0; i < s.events.length; i++) {
        var e = s.events[i];
        if (e.t >= from) sum += e.tok;
      }
      if (!sum) return 0;
      var span = now - from;
      if (span < 1) return 0;
      if (span < MIN_TPS_SPAN_MS) span = MIN_TPS_SPAN_MS;
      return sum / (span / 1000);
    }

    /* 平均生成速度：本轮输出 token ÷ 解码耗时（首 token 到最后一个 token，不含 TTFT） */
    function avgTps(now) {
      if (!s.outTokens || !s.firstTokenAt) return 0;
      var end = s.lastDeltaAt || s.firstTokenAt;
      var span = end - s.firstTokenAt;
      if (span <= 0) {
        var tail = (s.endAt || now || nowFn()) - s.firstTokenAt;
        if (tail <= 0) return 0;
        span = Math.max(tail, 200);
      }
      return s.outTokens / (span / 1000);
    }

    function snapshot() {
      var now = nowFn();
      var streaming = s.state === 'streaming';
      var avg = avgTps(now);
      // 生成中显示实时 TPS；结束后保留本轮平均 TPS（不再随时间归零）
      var tps = streaming ? instantTps(now) : ((s.state === 'done' || s.state === 'aborted') ? avg : 0);
      var ctxPct = s.ctxLimit > 0 ? Math.min(100, (s.ctxUsed / s.ctxLimit) * 100) : 0;
      var elapsed = 0;
      if (s.turnStart) {
        elapsed = (s.state === 'done' || s.state === 'aborted' || s.state === 'error' ? (s.endAt || now) : now) - s.turnStart;
      }
      return {
        v: VERSION,
        state: s.state,
        source: s.source,
        turnId: s.turnId,
        tps: round1(tps),
        avgTps: round1(avg),
        ttftMs: s.firstTokenAt ? Math.max(0, s.firstTokenAt - s.turnStart) : null,
        elapsedMs: Math.max(0, elapsed),
        outTokens: Math.round(s.outTokens),
        outExact: s.outExact,
        inTokens: Math.round(s.inTokens),
        inExact: s.inExact,
        cacheHit: Math.round(s.cacheHit),
        charsOut: s.charsOut,
        ctxUsed: Math.round(s.ctxUsed),
        ctxExact: s.ctxExact,
        ctxLimit: s.ctxLimit,
        ctxPct: round1(ctxPct),
        sessionOut: Math.round(s.sessionOut),
        turns: s.turns,
        model: s.model,
        finishReason: s.finishReason,
        history: s.history.slice()
      };
    }

    function resetTurn(source, at) {
      s.turnStart = at || nowFn();
      s.firstTokenAt = 0;
      s.lastDeltaAt = 0;
      s.endAt = 0;
      s.outTokens = 0;
      s.outExact = false;
      s.inTokens = 0;
      s.inExact = false;
      s.cacheHit = 0;
      s.charsOut = 0;
      s.finishReason = '';
      s.sawFinish = false;
      s.events = [];
      s.source = source || 'none';
    }

    var engine = {
      version: VERSION,

      /* 开始新一轮。source: 'sse' | 'dom' | 'none'；at 可传请求发出时刻（毫秒） */
      beginTurn: function (o) {
        o = o || {};
        turnSeq += 1;
        s.turnId = turnSeq;
        s.state = 'waiting';
        resetTurn(o.source || 'none', o.at);
        s.history = [];
        if (o.model) {
          var m = resolveModel(o.model, modelTable);
          s.model = m.id;
          if (!limitExplicit) s.ctxLimit = m.contextLimit;
        }
        emit();
      },

      /* 收到一段输出文本（SSE 分片或 DOM 增量） */
      addDelta: function (text, meta) {
        if (!text) return;
        meta = meta || {};
        var now = nowFn();
        var src = meta.source || 'dom';
        // SSE 轮次收尾后页面渲染可能晚到几十到几百毫秒，这段尾巴不算新一轮
        if (src === 'dom' && s.source === 'sse') {
          if (s.state === 'streaming' || s.state === 'waiting') return;
          if (s.state === 'done' && now - s.endAt < 1500) return;
        }
        if (s.state === 'idle' || s.state === 'done' || s.state === 'aborted' || s.state === 'error') {
          engine.beginTurn({ source: src, at: now });
        }
        // SSE 为准：DOM 已计入的估算被 SSE 覆盖重算
        if (src === 'sse' && s.source === 'dom') {
          s.outTokens = 0;
          s.charsOut = 0;
          s.events = [];
          s.source = 'sse';
        } else if (src === 'sse' && s.source === 'none') {
          s.source = 'sse';
        } else if (src === 'dom' && s.source === 'none') {
          s.source = 'dom';
        }
        if (s.state === 'waiting') {
          s.state = 'streaming';
          s.firstTokenAt = now;
        }
        var tok = meta.tokens != null ? meta.tokens : estimateTokens(text);
        if (!s.outExact) {
          s.outTokens += tok;
          s.charsOut += text.length;
          s.events.push({ t: now, tok: tok });
          prune(now);
        }
        s.lastDeltaAt = now;
        emit();
      },

      /* 服务端下发的累计输出 token 数（精确） */
      setAccumulatedOutput: function (n) {
        if (typeof n !== 'number' || !isFinite(n) || n < 0) return;
        var now = nowFn();
        if (s.state === 'idle' || s.state === 'waiting') {
          if (s.state === 'idle') engine.beginTurn({ source: 'sse', at: now });
          s.state = 'streaming';
          if (!s.firstTokenAt) s.firstTokenAt = now;
        }
        var delta = n - s.outTokens;
        s.outTokens = n;
        s.outExact = true;
        if (delta > 0) {
          s.events.push({ t: now, tok: delta });
          prune(now);
        }
        s.lastDeltaAt = now;
        emit();
      },

      /* 服务端下发的 usage（prompt/completion/cache hit） */
      setUsage: function (u) {
        var n = normalizeUsage(u);
        if (!n) return;
        // u 可能已是归一化结果（第二次 normalize 会丢掉 context_progress）
        if (n.context_progress == null && u && typeof u === 'object' && typeof u.context_progress === 'number') {
          n.context_progress = u.context_progress;
        }
        var now = nowFn();
        if (n.completion_tokens != null) {
          if (s.state === 'idle' || s.state === 'waiting') {
            s.state = 'streaming';
            if (!s.firstTokenAt) s.firstTokenAt = now;
          }
          var delta = n.completion_tokens - s.outTokens;
          s.outTokens = n.completion_tokens;
          s.outExact = true;
          if (delta > 0) {
            s.events.push({ t: now, tok: delta });
            prune(now);
          }
          if (!s.lastDeltaAt) s.lastDeltaAt = now;
        }
        if (n.prompt_tokens != null) {
          s.inTokens = n.prompt_tokens;
          s.inExact = true;
        }
        if (n.prompt_cache_hit_tokens != null) s.cacheHit = n.prompt_cache_hit_tokens;
        if (n.context_progress != null) {
          // 服务端按自己的口径给出占用比例：直接乘上下文上限，不做任何估算/加系统预留
          s.ctxUsed = Math.max(0, n.context_progress * s.ctxLimit);
          s.ctxExact = true;
        }
        emit();
      },

      /* 输入 token 估算（没有 usage 时由适配器/上下文估算回填） */
      setInputEstimate: function (n) {
        if (s.inExact) return;
        s.inTokens = Math.max(0, n);
        emit();
      },

      /* 服务端标记结束（例如 status=FINISHED），等流关闭再真正收尾 */
      markFinished: function (reason) {
        s.sawFinish = true;
        if (reason) s.finishReason = reason;
      },

      endTurn: function (reason) {
        if (s.state !== 'streaming' && s.state !== 'waiting') return;
        s.state = reason === 'aborted' ? 'aborted' : (reason === 'error' ? 'error' : 'done');
        s.finishReason = reason || 'done';
        s.endAt = nowFn();
        s.sessionOut += s.outTokens;
        s.turns += 1;
        s.lastTurn = {
          turnId: s.turnId, outTokens: Math.round(s.outTokens), outExact: s.outExact,
          inTokens: Math.round(s.inTokens), inExact: s.inExact, cacheHit: Math.round(s.cacheHit),
          ttftMs: s.firstTokenAt ? Math.max(0, s.firstTokenAt - s.turnStart) : null,
          durationMs: s.firstTokenAt ? Math.max(0, s.lastDeltaAt - s.turnStart) : 0,
          avgTps: round1(avgTps()), source: s.source, reason: s.finishReason
        };
        s.events = [];
        emit();
      },

      /* 上下文占用。默认按估算值（可加系统提示预留）；o.raw 表示原值；
       * o.server 表示服务端精确值——之后 DOM 估算不再覆盖，除非进入新一轮生成。 */
      setContext: function (used, o) {
        o = o || {};
        var v = Math.max(0, Number(used) || 0);
        if (o.limit) s.ctxLimit = o.limit;
        if (o.server) {
          s.ctxExact = true;
          if (Math.abs(v - s.ctxUsed) < 1) return;
          s.ctxUsed = v;
          emit();
          return;
        }
        if (s.ctxExact && s.state !== 'streaming' && !o.force) return;
        var sys = o.system != null ? o.system : systemTokens;
        v = Math.max(0, v + (o.raw ? 0 : sys));
        if (Math.abs(v - s.ctxUsed) < 1) return;
        s.ctxUsed = v;
        emit();
      },

      setContextLimit: function (limit) {
        if (limit > 0) { limitExplicit = true; s.ctxLimit = limit; emit(); }
      },
      setModel: function (name) {
        var m = resolveModel(name, modelTable);
        s.model = m.id;
        if (!limitExplicit) s.ctxLimit = m.contextLimit;
        emit();
      },

      /* HUD 定时采样，形成曲线；空闲时不再追加 */
      sample: function () {
        var now = nowFn();
        var v = round1(instantTps(now));
        if (s.state !== 'streaming' && (!s.history.length || s.history[s.history.length - 1].v === 0)) return;
        s.history.push({ t: now, v: v });
        if (s.history.length > HISTORY_MAX) s.history.shift();
      },

      reset: function () {
        turnSeq = 0;
        s.state = 'idle'; s.source = 'none'; s.turnId = 0;
        resetTurn('none', 0);
        s.ctxUsed = 0; s.ctxExact = false; s.sessionOut = 0; s.turns = 0; s.history = []; s.lastTurn = null;
        emit();
      },

      on: function (fn) { if (typeof fn === 'function') listeners.push(fn); return function () { engine.off(fn); }; },
      off: function (fn) { var i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
      snapshot: snapshot,
      /* 测试用：查看内部状态 */
      _state: function () { return s; }
    };

    return engine;
  }

  return {
    VERSION: VERSION,
    DEFAULT_CONTEXT_LIMIT: DEFAULT_CONTEXT_LIMIT,
    DEFAULT_SYSTEM_TOKENS: DEFAULT_SYSTEM_TOKENS,
    TPS_WINDOW_MS: TPS_WINDOW_MS,
    HISTORY_MAX: HISTORY_MAX,
    DEFAULT_MODELS: DEFAULT_MODELS,
    estimateTokens: estimateTokens,
    fmtTokens: fmtTokens,
    fmtDuration: fmtDuration,
    normalizeUsage: normalizeUsage,
    resolveModel: resolveModel,
    createEngine: createEngine
  };
});
