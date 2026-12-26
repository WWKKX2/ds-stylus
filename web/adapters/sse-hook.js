/* DS Stylus · 通道 A：网络流拦截（XHR / fetch / EventSource）与 SSE 解析 (adapters/sse-hook.js)
 * 只读响应，不改动页面请求；解析失败一律静默，不影响页面。
 *
 * 真实站点（2026-12 抓包/源码确认）用 XMLHttpRequest 发 POST /api/v0/chat/completion，
 * 响应为 text/event-stream，事件格式：
 *   event: ready  data: {"response_message_id":"...","request_message_id":"...","model_type":"..."}
 *   event: delta  data: {"p":"response/fragments/-1/content","o":"APPEND","v":"..."}
 *                首条 delta 为整条消息的 SET：{"o":"SET","v":{"response":{fragments,status,...}}}
 *   event: finish / close / title / hint / toast / update_chat_status ...
 * 同时也兼容旧格式（单行 data: JSON，如 {"p":"response/content","v":"..."}、{"v":{"response":{...}}}）。
 */
(function () {
  'use strict';
  var DSM = globalThis.__DSM__;
  if (!DSM || DSM.installSSEHook) return;

  var RAW_MAX = 40;
  var RAW_TRUNC = 400;

  DSM.installSSEHook = function (engine, cfg) {
    cfg = cfg || {};
    var debug = !!cfg.debug;
    var diag = DSM.diag = DSM.diag || {};
    var sse = diag.sse = { intercepts: 0, lines: 0, parsed: 0, raw: [], events: {}, reqs: [], samples: [] };
    var now = function () { return Date.now(); };
    var contentTypes = { RESPONSE: 1, TEMPLATE_RESPONSE: 1, THINK: 1 };

    function log(obj) {
      try { if (typeof window.__dsmLog === 'function') window.__dsmLog(JSON.stringify(obj)); } catch (e) {}
    }

    function pushRaw(payload) {
      sse.lines += 1;
      sse.raw.push(payload.length > RAW_TRUNC ? payload.slice(0, RAW_TRUNC) + '…' : payload);
      if (sse.raw.length > RAW_MAX) sse.raw.shift();
    }

    /* 会产出流式回复的接口（排除 stop_stream / status / history 等普通接口） */
    function isChatRequest(url, method) {
      var path;
      try { path = new URL(String(url), location.href).pathname; } catch (e) { return false; }
      if (!/\/api\//.test(path)) return false;
      if (/\/chat\/(completion|regenerate|edit_message|continue|resume_stream|resume|branch)(\/|$)/.test(path)) return true;
      return false;
    }

    /* 站点把上下文上限放在 localStorage.__ds_remote_feature_store 里
     * （normal_history_and_file_token_limit / r1_history_and_file_token_limit）。 */
    function readSiteLimit(modelType) {
      try {
        var raw = localStorage.getItem('__ds_remote_feature_store');
        if (!raw) return 0;
        var obj = JSON.parse(raw);
        var want = /reason|r1|think/i.test(String(modelType || '')) ? 'r1_' : 'normal_';
        var found = {}, any = 0;
        (function walk(node, depth) {
          if (!node || typeof node !== 'object' || depth > 7) return;
          if (Array.isArray(node)) {
            for (var i = 0; i < node.length; i++) walk(node[i], depth + 1);
            return;
          }
          for (var k in node) {
            if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
            var v = node[k];
            if (/history_and_file_token_limit/i.test(k)) {
              var n = v;
              if (v && typeof v === 'object') n = v.value != null ? v.value : v.limit;
              n = Number(n);
              if (isFinite(n) && n > 1000) { found[k] = n; if (!any) any = n; continue; }
            }
            if (v && typeof v === 'object') walk(v, depth + 1);
          }
        })(obj, 0);
        var key;
        for (key in found) {
          if (key.toLowerCase().indexOf(want) === 0) return found[key];
        }
        for (key in found) {
          if (want === 'r1_' && /r1/i.test(key)) return found[key];
          if (want === 'normal_' && !/r1/i.test(key)) return found[key];
        }
        return any;
      } catch (e) { return 0; }
    }
    function applySiteLimit(modelType) {
      var lim = readSiteLimit(modelType);
      if (lim) {
        try { engine.setContextLimit(lim); } catch (e) {}
      }
      return lim;
    }

    /* ---------- 流状态 ---------- */
    function createStream(source, startedAt, url) {
      return {
        source: source, startedAt: startedAt, url: url || '',
        buf: '', ended: false, gotData: false, evName: '',
        proto: { op: 'SET', path: '' },
        fragTypes: [], fragText: [],
        accumulated: null, usage: null, status: '', modelType: '',
        rawLogged: 0, debugLines: [], eventsSeen: {}, paths: {},
        rawAll: []
      };
    }

    function isContentType(type) {
      if (!type) return true; // 类型未知时按正文处理
      return !!contentTypes[String(type).toUpperCase()];
    }

    function fragIndex(st, raw) {
      var i = parseInt(raw, 10);
      if (i === -1) return st.fragTypes.length ? st.fragTypes.length - 1 : -1;
      if (isNaN(i)) return -1;
      return i;
    }

    /* 写入一个分片。mode='append' 追加 content；mode='set'（整条/整表 SET）与已累计文本取差量，
     * 避免站点用 SET 重发完整 fragments 时把 THINK / RESPONSE 重复计数。 */
    function pushFragment(st, idx, frag, mode) {
      if (!frag || typeof frag !== 'object') return;
      if (idx == null || idx < 0) idx = st.fragTypes.length;
      var type = frag.type || st.fragTypes[idx] || '';
      st.fragTypes[idx] = type;
      var c = typeof frag.content === 'string' ? frag.content : '';
      if (!isContentType(type)) { if (c) st.fragText[idx] = c; return; }
      var prev = st.fragText[idx] || '';
      if (mode === 'append') {
        if (!c) return;
        st.fragText[idx] = prev + c;
        engine.addDelta(c, { source: 'sse' });
        st.gotData = true;
        return;
      }
      var delta = '';
      if (!prev) delta = c;
      else if (c && c.indexOf(prev) === 0) delta = c.slice(prev.length);
      st.fragText[idx] = c;
      if (delta) {
        engine.addDelta(delta, { source: 'sse' });
        st.gotData = true;
      }
    }

    /* 首条 delta：整条消息 SET（value.response 或 value 本身是 response 对象） */
    function onMessageSet(st, msg) {
      if (!msg || typeof msg !== 'object') return;
      if (Array.isArray(msg.fragments)) {
        for (var i = 0; i < msg.fragments.length; i++) pushFragment(st, i, msg.fragments[i], 'set');
        if (st.fragTypes.length > msg.fragments.length) {
          st.fragTypes.length = msg.fragments.length;
          st.fragText.length = msg.fragments.length;
        }
      }
      if (typeof msg.accumulated_token_usage === 'number' && msg.accumulated_token_usage > 0) {
        // 服务端的上下文占用（无 usage_breakdown.footer.progress 时作为兜底）
        st.accumulated = msg.accumulated_token_usage;
        engine.setContext(st.accumulated, { raw: true, server: true });
      }
      if (msg.usage_breakdown) {
        st.usage = msg.usage_breakdown;
        applySiteLimit(st.modelType);
        var u = DSM.normalizeUsage(msg.usage_breakdown);
        if (u) engine.setUsage(u);
      }
      if (typeof msg.status === 'string') {
        st.status = msg.status;
        if (/FINISHED|COMPLETED/i.test(msg.status)) engine.markFinished(msg.status.toLowerCase());
      }
    }

    /* 处理单个路径操作（已展开 BATCH、已解析继承） */
    function applyOp(st, op) {
      var path = String(op.path || '').replace(/^\/+|\/+$/g, '');
      var val = op.value;
      var kind = op.op || 'SET';
      if (debug) {
        var pk = (op.op || 'SET') + ' ' + (path || '<root>');
        st.paths[pk] = (st.paths[pk] || 0) + 1;
      }

      // 整条消息 SET：path 为空（或 response）且 value 含 response / fragments
      if (path === '' || path === 'response') {
        if (val && typeof val === 'object') {
          var msg = val.response && typeof val.response === 'object' ? val.response : val;
          if (msg && (Array.isArray(msg.fragments) || msg.status != null || msg.usage_breakdown != null ||
              (msg.accumulated_token_usage != null && !('content' in msg)))) {
            onMessageSet(st, msg);
            return;
          }
          if (msg && typeof msg.content === 'string') { // 旧版嵌套格式
            extractLegacy(msg, 0);
            return;
          }
        }
      }
      if (path.indexOf('response/') !== 0) {
        // 非 response 路径（如 message_id），忽略
        return;
      }
      var parts = path.slice('response/'.length).split('/').filter(Boolean);
      var head = parts[0];
      if (head === 'fragments') {
        if (parts.length === 1) {
          if (Array.isArray(val)) {
            // 整表重发：逐项取差量，绝不重复计数
            for (var i = 0; i < val.length; i++) pushFragment(st, i, val[i], 'set');
            if (st.fragTypes.length > val.length) {
              st.fragTypes.length = val.length;
              st.fragText.length = val.length;
            }
          }
          return;
        }
        var idx = fragIndex(st, parts[1]);
        if (parts.length === 2) {
          if (typeof val === 'string') pushFragment(st, idx, { type: st.fragTypes[idx], content: val }, kind === 'APPEND' ? 'append' : 'set');
          else pushFragment(st, idx, val, 'set');
          return;
        }
        if (parts[2] === 'type') {
          if (idx >= 0) st.fragTypes[idx] = String(val || '');
          return;
        }
        if (parts[2] === 'content') {
          if (idx < 0) idx = st.fragTypes.length;
          if (typeof val !== 'string') return;
          if (kind === 'APPEND') {
            st.fragText[idx] = (st.fragText[idx] || '') + val;
            if (isContentType(st.fragTypes[idx])) {
              engine.addDelta(val, { source: 'sse' });
              st.gotData = true;
            }
          } else {
            pushFragment(st, idx, { type: st.fragTypes[idx], content: val }, 'set');
          }
          return;
        }
        return;
      }
      if (head === 'status') {
        if (typeof val === 'string') {
          st.status = val;
          if (/FINISHED|COMPLETED/i.test(val)) engine.markFinished(val.toLowerCase());
        }
        return;
      }
      if (head === 'accumulated_token_usage') {
        // 站点语义：本轮上下文已用 token 数（不是输出 token 数）
        if (typeof val === 'number' && isFinite(val) && val > 0) {
          st.accumulated = val;
          engine.setContext(val, { raw: true, server: true });
        }
        return;
      }
      if (head === 'usage_breakdown') {
        if (val && typeof val === 'object' && parts.length === 1) {
          st.usage = val;
          applySiteLimit(st.modelType);
          var u = DSM.normalizeUsage(val);
          if (u) engine.setUsage(u);
        }
        return;
      }
      if (head === 'model_type' || head === 'model') {
        if (typeof val === 'string' && val) st.modelType = val;
        return;
      }
      // 其它 response 子路径：尝试宽容提取
      if (typeof val === 'string' && /(content|text|thinking|reasoning)/i.test(head)) {
        engine.addDelta(val, { source: 'sse' });
        st.gotData = true;
      }
    }

    /* 展开 BATCH 与缺省继承的 o/p（与站点 E4 deltaParser 语义一致） */
    function expandOps(state, node) {
      if (!node || typeof node !== 'object') return [];
      var op = node.o != null ? node.o : state.op;
      var path = node.p != null ? node.p : state.path;
      state.op = op;
      state.path = path;
      if (op === 'BATCH') {
        var sub = { op: 'SET', path: '' };
        var arr = Array.isArray(node.v) ? node.v : [];
        var out = [];
        for (var i = 0; i < arr.length; i++) {
          var inner = expandOps(sub, arr[i]);
          for (var j = 0; j < inner.length; j++) {
            inner[j].path = path ? (path + '/' + inner[j].path) : inner[j].path;
            out.push(inner[j]);
          }
        }
        return out;
      }
      return [{ op: op, path: path, value: node.v }];
    }

    /* ---------- 旧格式宽容提取 ---------- */
    function handlePathLegacy(path, val) {
      if (typeof val === 'string') {
        if (/(content|text|thinking|reasoning)/i.test(path) && !/(type|status|id|format|role|phase|state|finish_reason|_at)$/i.test(path)) {
          engine.addDelta(val, { source: 'sse' });
          return;
        }
        if (/status|finish/i.test(path) && /FINISHED|COMPLETED|DONE/i.test(val)) engine.markFinished('finished');
        return;
      }
      if (typeof val === 'number') {
        if (/accumulated_token_usage/i.test(path)) {
          if (val > 0) engine.setContext(val, { raw: true, server: true });
        } else if (/completion_tokens|output_tokens/i.test(path)) {
          engine.setAccumulatedOutput(val);
        }
        return;
      }
      if (val && typeof val === 'object') {
        var u = DSM.normalizeUsage(val);
        if (u) engine.setUsage(u);
      }
    }

    function extractLegacy(node, depth) {
      if (node == null || depth > 8 || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) extractLegacy(node[i], depth + 1);
        return;
      }
      var hasPath = typeof node.p === 'string' || typeof node.path === 'string';
      if (hasPath) {
        var path = typeof node.p === 'string' ? node.p : node.path;
        var hasV = Object.prototype.hasOwnProperty.call(node, 'v');
        var val = hasV ? node.v : node.value;
        handlePathLegacy(path, val);
        if (val && typeof val === 'object') extractLegacy(val, depth + 1);
      }
      var u = DSM.normalizeUsage(node);
      if (u) engine.setUsage(u);
      if (typeof node.accumulated_token_usage === 'number' && node.accumulated_token_usage > 0) {
        engine.setContext(node.accumulated_token_usage, { raw: true, server: true });
      }
      if (typeof node.status === 'string' && /FINISHED|COMPLETED/i.test(node.status)) engine.markFinished('finished');
      if (!hasPath) {
        if (typeof node.content === 'string' && node.role !== 'user' && node.role !== 'system') {
          engine.addDelta(node.content, { source: 'sse' });
        } else if (typeof node.text === 'string') {
          engine.addDelta(node.text, { source: 'sse' });
        } else if (typeof node.v === 'string') {
          engine.addDelta(node.v, { source: 'sse' });
        }
      }
      for (var k in node) {
        if (!Object.prototype.hasOwnProperty.call(node, k)) continue;
        if (k === 'content' || k === 'text' || k === 'p' || k === 'path' || k === 'value') continue;
        if (k === 'v' && hasPath) continue;
        var v = node[k];
        if (v && typeof v === 'object') extractLegacy(v, depth + 1);
      }
    }

    /* ---------- 事件/行处理 ---------- */
    function handlePayload(st, ev, payload) {
      pushRaw(payload);
      if (debug) {
        if (st.rawLogged < 240) {
          st.rawLogged += 1;
          st.rawAll.push((ev ? ev + ' ' : '') + payload);
          st.debugLines.push((ev ? ev + ' ' : '') + payload.slice(0, 260));
        }
      }
      if (payload === '[DONE]') { engine.markFinished('done'); return; }
      var obj;
      try { obj = JSON.parse(payload); } catch (e) { return; }
      sse.parsed += 1;
      if (ev) {
        sse.events[ev] = (sse.events[ev] || 0) + 1;
        st.eventsSeen[ev] = (st.eventsSeen[ev] || 0) + 1;
      }

      if (ev === 'delta') {
        var ops = expandOps(st.proto, obj);
        for (var i = 0; i < ops.length; i++) applyOp(st, ops[i]);
        return;
      }
      if (ev === 'ready') {
        if (obj && obj.model_type) st.modelType = String(obj.model_type);
        applySiteLimit(st.modelType);
        return;
      }
      if (ev === 'finish') { engine.markFinished('finished'); return; }
      if (ev === 'close') { engine.markFinished('closed'); return; }
      if (ev === 'hint') {
        if (obj && obj.finish_reason) engine.markFinished(String(obj.finish_reason).toLowerCase());
        return;
      }
      if (ev === 'title' || ev === 'toast' || ev === 'update_chat_status' || ev === 'update_session' || ev === 'update_parent_message' || ev === 'update_file' || ev === 'debug') {
        return;
      }
      // 无 event 名的 data（旧格式 / 新协议裸 delta）
      if (!ev) {
        var r0 = obj && obj.v && obj.v.response;
        var inherit = st.proto.path && obj && Object.prototype.hasOwnProperty.call(obj, 'v') && !r0;
        if (obj && (obj.o != null || obj.p != null || (r0 && (Array.isArray(r0.fragments) || r0.status != null)) || inherit)) {
          var ops2 = expandOps(st.proto, obj);
          for (var j = 0; j < ops2.length; j++) applyOp(st, ops2[j]);
          return;
        }
        try { extractLegacy(obj, 0); } catch (e) { /* 单行解析异常不影响后续分片 */ }
        return;
      }
      try { extractLegacy(obj, 0); } catch (e) {}
    }

    function handleLine(st, line) {
      if (!line) { st.evName = ''; return; }
      line = line.replace(/\r$/, '');
      if (line.charAt(0) === ':') return;
      if (line.indexOf('event:') === 0) { st.evName = line.slice(6).trim(); return; }
      if (line.indexOf('data:') !== 0) return;
      var payload = line.slice(5).trim();
      if (!payload) return;
      var ev = st.evName;
      st.evName = '';
      try { handlePayload(st, ev, payload); } catch (e) { /* 单行异常不影响后续 */ }
    }

    function feedChunk(st, chunk) {
      if (!chunk) return;
      st.buf += chunk;
      var idx;
      while ((idx = st.buf.indexOf('\n')) >= 0) {
        var line = st.buf.slice(0, idx);
        st.buf = st.buf.slice(idx + 1);
        handleLine(st, line);
      }
    }

    function flushTail(st) {
      if (st.buf.trim()) {
        var rest = st.buf;
        st.buf = '';
        handleLine(st, rest);
      }
    }

    function finishStream(st, reason) {
      if (st.ended) return;
      st.ended = true;
      // 结束前再尝试一次 usage / 上下文（服务端精确值优先）
      if (st.usage) {
        var u = DSM.normalizeUsage(st.usage);
        if (u) engine.setUsage(u);
      }
      if (st.modelType) {
        try { engine.setModel(st.modelType); } catch (e) {}
      }
      if (debug) {
        log({
          event: 'sse-meta', url: st.url, reason: reason, lines: st.rawLogged,
          events: st.eventsSeen, paths: st.paths,
          accumulated: st.accumulated, status: st.status, modelType: st.modelType,
          usage: st.usage
        });
        // 原始事件分块输出（每块 ≤ 6500 字符），便于核对真实协议
        var chunk = '', n = 0;
        for (var i = 0; i < st.rawAll.length; i++) {
          var ln = st.rawAll[i];
          if (chunk.length + ln.length > 6500) {
            log({ event: 'sse-raw', part: n, text: chunk });
            chunk = ''; n += 1;
          }
          chunk += (chunk ? '\n' : '') + ln;
        }
        if (chunk) log({ event: 'sse-raw', part: n, text: chunk });
      }
      try { engine.endTurn(reason); } catch (e) {}
    }

    /* ---------- 读取 fetch 响应流 ---------- */
    function consumeFetch(res, startedAt, url) {
      var clone;
      try { clone = res.clone(); } catch (e) { return; }
      if (!clone.body || typeof clone.body.getReader !== 'function') return;
      sse.intercepts += 1;
      var st = createStream('sse', startedAt, url);
      sse.reqs.push({ t: startedAt, url: url, via: 'fetch' });
      if (sse.reqs.length > 20) sse.reqs.shift();
      try {
        var snap = engine.snapshot();
        if (snap.state !== 'waiting' && snap.state !== 'streaming') engine.beginTurn({ source: 'none', at: startedAt });
      } catch (e) {}

      var reader = clone.body.getReader();
      var dec = new TextDecoder();
      (function pump() {
        reader.read().then(function (r) {
          if (st.ended) return;
          if (r.done) {
            try { feedChunk(st, dec.decode()); } catch (e) {}
            flushTail(st);
            finishStream(st, 'done');
            return;
          }
          try { feedChunk(st, dec.decode(r.value, { stream: true })); } catch (e) {}
          pump();
        }).catch(function (err) {
          flushTail(st);
          finishStream(st, err && err.name === 'AbortError' ? 'aborted' : 'error');
        });
      })();
    }

    /* ---------- hook fetch ---------- */
    var origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function (input, init) {
        var url = '', method = 'GET';
        try {
          url = typeof input === 'string' ? input : (input && input.url) || String(input);
          method = (init && init.method) || (input && input.method) || 'GET';
        } catch (e) {}
        var chat = false;
        try { chat = isChatRequest(url, method); } catch (e) {}
        var startedAt = now();
        if (chat) {
          try {
            var st0 = engine.snapshot().state;
            if (st0 !== 'waiting' && st0 !== 'streaming') engine.beginTurn({ source: 'none', at: startedAt });
          } catch (e) {}
        }
        var p = origFetch.apply(this, arguments);
        if (!chat) return p;
        return p.then(function (res) {
          try {
            var ct = (res.headers && res.headers.get('content-type')) || '';
            if (ct.indexOf('text/event-stream') >= 0) {
              consumeFetch(res, startedAt, url);
            } else {
              var st = engine.snapshot().state;
              if (st === 'waiting' || (st === 'streaming' && engine.snapshot().source === 'none')) {
                engine.endTurn(res && res.ok === false ? 'error' : 'done');
              }
            }
          } catch (e) {}
          return res;
        }, function (err) {
          try {
            var st2 = engine.snapshot().state;
            if (st2 === 'waiting') {
              engine.endTurn(err && err.name === 'AbortError' ? 'aborted' : 'error');
            }
          } catch (e) {}
          throw err;
        });
      };
    }

    /* ---------- hook XMLHttpRequest（真实站点走这条） ---------- */
    function hookXHR(xhr) {
      var meta = { url: '', method: 'GET', chat: false, hooked: false, startedAt: 0, lastLen: 0, st: null };
      var origOpen = xhr.open;
      var origSend = xhr.send;
      xhr.open = function (method, url) {
        try {
          meta.method = String(method || 'GET').toUpperCase();
          meta.url = String(url || '');
          meta.chat = isChatRequest(meta.url, meta.method);
        } catch (e) {}
        return origOpen.apply(xhr, arguments);
      };
      xhr.send = function () {
        if (meta.chat && !meta.hooked) {
          meta.hooked = true;
          meta.startedAt = now();
          sse.intercepts += 1;
          sse.reqs.push({ t: meta.startedAt, url: meta.url, via: 'xhr' });
          if (sse.reqs.length > 20) sse.reqs.shift();
          var st = meta.st = createStream('sse', meta.startedAt, meta.url);
          applySiteLimit('');
          try {
            var s0 = engine.snapshot().state;
            if (s0 !== 'waiting' && s0 !== 'streaming') engine.beginTurn({ source: 'none', at: meta.startedAt });
          } catch (e) {}
          var readNew = function () {
            if (st.ended) return;
            try {
              var rt = xhr.responseType;
              if (rt && rt !== 'text') return;
              var text = xhr.responseText || '';
              if (text.length <= meta.lastLen) return;
              var chunk = text.slice(meta.lastLen);
              meta.lastLen = text.length;
              feedChunk(st, chunk);
            } catch (e) {}
          };
          try {
            xhr.addEventListener('progress', readNew);
            xhr.addEventListener('readystatechange', function () {
              if (xhr.readyState === 3) readNew();
            });
            xhr.addEventListener('loadend', function () {
              if (st.ended) return;
              readNew();
              flushTail(st);
              var reason = 'done';
              try {
                if (xhr.status === 0) reason = 'aborted';
                else if (xhr.status >= 400) reason = 'error';
              } catch (e) {}
              finishStream(st, reason);
            });
          } catch (e) {}
        }
        return origSend.apply(xhr, arguments);
      };
    }

    var OrigXHR = window.XMLHttpRequest;
    if (typeof OrigXHR === 'function') {
      var XHRWrap = function () {
        var xhr = new OrigXHR();
        try { hookXHR(xhr); } catch (e) {}
        return xhr;
      };
      XHRWrap.prototype = OrigXHR.prototype;
      ['UNSENT', 'OPENED', 'HEADERS_RECEIVED', 'LOADING', 'DONE'].forEach(function (k) {
        try { if (k in OrigXHR) XHRWrap[k] = OrigXHR[k]; } catch (e) {}
      });
      try { window.XMLHttpRequest = XHRWrap; } catch (e) {}
    }

    /* ---------- hook EventSource（若站点用 ES 而不是 XHR/fetch） ---------- */
    var OrigES = window.EventSource;
    if (typeof OrigES === 'function') {
      var Patched = function (url, config) {
        var es = new OrigES(url, config);
        try {
          if (isChatRequest(String(url), 'GET')) {
            sse.intercepts += 1;
            var st = createStream('sse', now(), String(url));
            sse.reqs.push({ t: st.startedAt, url: String(url), via: 'eventsource' });
            engine.beginTurn({ source: 'none', at: st.startedAt });
            es.addEventListener('message', function (ev) { handleLine(st, 'data: ' + ev.data); });
            es.addEventListener('error', function () {
              flushTail(st);
              finishStream(st, 'done');
            });
          }
        } catch (e) {}
        return es;
      };
      Patched.prototype = OrigES.prototype;
      try { window.EventSource = Patched; } catch (e) {}
    }

    // 启动时同步一次站点上下文上限（localStorage 里可能稍后才写入，请求开始时还会再读）
    applySiteLimit('');
  };
})();
