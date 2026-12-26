/* DS Stylus · 通道 B：DOM 观察 (adapters/dom-observer.js)
 * 兜底通道：站点改用非 XHR/fetch 方式时，观察助手回复节点文本增长来估算输出 token / TPS，
 * 并统计上下文占用。SSE 正常拦截时这里只负责上下文估算，不计 token、不切轮次。 */
(function () {
  'use strict';
  var DSM = globalThis.__DSM__;
  if (!DSM || DSM.installDOMObserver) return;

  DSM.installDOMObserver = function (engine, cfg) {
    cfg = cfg || {};
    var sel = cfg.selectors || {};
    var ASSIST = sel.assistant || '.ds-markdown';
    var USER = sel.user || '.ds-message';
    var ASSIST_ANY = ASSIST + ', .ds-think-content, .ds-assistant-message-main-content';
    var IDLE_MS = cfg.domIdleMs || 900;
    var CTX_DEBOUNCE = cfg.ctxDebounceMs || 700;
    var SSE_TAIL_MS = 8000; // SSE 收尾后这段时间内的 DOM 渲染尾巴不算新一轮

    var diag = DSM.diag = DSM.diag || {};
    var d = diag.dom = { mutations: 0, assistantCount: 0, userCount: 0, lastDeltaChars: 0, installedAt: Date.now() };

    var activeEl = null, activeText = '', activeCount = 0, lastLen = 0, raf = 0, idleTimer = 0, ctxTimer = 0;
    var now = function () { return Date.now(); };

    /* 助手消息容器：站点里用户与助手都是 .ds-message，助手消息里含 .ds-markdown（或思考区）。
     * 整条消息作为观察单元，思考(THINK) → 正文(RESPONSE) 切换不会另起一轮。 */
    function assistantList() {
      var msgs = document.querySelectorAll(USER);
      var out = [];
      for (var i = 0; i < msgs.length; i++) {
        if (msgs[i].querySelector && msgs[i].querySelector(ASSIST_ANY)) out.push(msgs[i]);
      }
      if (!out.length) {
        var md = document.querySelectorAll(ASSIST);
        for (var j = 0; j < md.length; j++) out.push(md[j]);
      }
      return out;
    }

    function lastAssistant() {
      var list = assistantList();
      d.assistantCount = list.length;
      return { el: list.length ? list[list.length - 1] : null, count: list.length };
    }

    function computeContext() {
      ctxTimer = 0;
      var total = 0, i;
      var a = assistantList();
      for (i = 0; i < a.length; i++) total += DSM.estimateTokens(a[i].textContent || '');
      var u = document.querySelectorAll(USER);
      d.userCount = u.length;
      for (i = 0; i < u.length; i++) {
        if (u[i].querySelector && u[i].querySelector(ASSIST_ANY)) continue;
        total += DSM.estimateTokens(u[i].textContent || '');
      }
      var opt = {};
      if (cfg.systemPromptTokens != null) opt.system = cfg.systemPromptTokens;
      engine.setContext(total, opt);
    }

    function scheduleCtx() {
      if (ctxTimer) return;
      ctxTimer = setTimeout(computeContext, CTX_DEBOUNCE);
    }

    function clearIdle() { if (idleTimer) { clearTimeout(idleTimer); idleTimer = 0; } }

    function armIdle() {
      clearIdle();
      idleTimer = setTimeout(function () {
        idleTimer = 0;
        var snap = engine.snapshot();
        if (snap.state === 'streaming' && snap.source === 'dom') engine.endTurn('done');
      }, IDLE_MS);
    }

    /* SSE/XHR 通道正在负责本轮（含收尾后的渲染尾巴）时返回 true */
    function sseOwnsTurn(snap) {
      if (snap.state === 'waiting') return true;
      if (snap.source === 'sse' && snap.state === 'streaming') return true;
      if (snap.source === 'sse' && (snap.state === 'done' || snap.state === 'aborted' || snap.state === 'error')) {
        var st = engine._state();
        return !!(st && st.endAt && now() - st.endAt < SSE_TAIL_MS);
      }
      return false;
    }

    function feed(delta) {
      var snap = engine.snapshot();
      if (sseOwnsTurn(snap)) { scheduleCtx(); return; }
      // 其余情况交给内核：waiting/streaming 追加；idle/done/aborted/error 自动开新轮；
      // SSE 收尾后的短尾巴由内核的保护窗忽略，不会误开新一轮。
      engine.addDelta(delta, { source: 'dom' });
      d.lastDeltaChars = delta.length;
      armIdle();
      scheduleCtx();
    }

    function tick() {
      raf = 0;
      var last = lastAssistant();
      var el = last.el, count = last.count;
      if (!el) { activeEl = null; activeText = ''; activeCount = 0; lastLen = 0; return; }
      var text = el.textContent || '';
      var snap = engine.snapshot();
      if (el !== activeEl) {
        var prevEl = activeEl, prevText = activeText, prevLen = prevText.length, prevCount = activeCount;
        activeEl = el;
        activeCount = count;
        activeText = text;
        // 同一消息被 React 重渲染（节点被替换）时，文本满足前缀关系或消息数量未增 → 续接差量，不算新消息
        var sameMsg = false;
        if (prevEl && !prevEl.isConnected) {
          if (count <= prevCount) sameMsg = true;
          else if (text === prevText || text.indexOf(prevText) === 0 || prevText.indexOf(text) === 0) sameMsg = true;
        }
        if (sameMsg) {
          if (text.length > prevLen && text.indexOf(prevText) === 0) {
            lastLen = text.length;
            if (sseOwnsTurn(snap)) { scheduleCtx(); return; }
            feed(text.slice(prevLen));
          } else {
            lastLen = text.length;
            scheduleCtx();
          }
          return;
        }
        lastLen = 0;
        if (sseOwnsTurn(snap)) {
          // SSE 负责的新消息：只记录基线，不计 token
          lastLen = text.length;
          scheduleCtx();
          return;
        }
        if (prevEl && (snap.state === 'streaming' || snap.state === 'waiting') && snap.source === 'dom') {
          engine.endTurn('done');
        }
        if (text.length) { feed(text); lastLen = text.length; }
        return;
      }
      activeCount = count;
      activeText = text;
      if (text.length > lastLen) {
        var delta = text.slice(lastLen);
        lastLen = text.length;
        if (sseOwnsTurn(snap)) { scheduleCtx(); return; }
        feed(delta);
      } else if (text.length < lastLen) {
        // 思考折叠 / 编辑 / 重新生成导致回退：只同步基线，忽略负增量
        lastLen = text.length;
        scheduleCtx();
      }
    }

    function onMut() {
      d.mutations += 1;
      if (!raf) raf = requestAnimationFrame(tick);
    }

    var root = document.documentElement || document;
    try {
      new MutationObserver(onMut).observe(root, { subtree: true, childList: true, characterData: true });
    } catch (e) { return; }

    // 首次扫描 + 兜底巡检（防定时器被清或长时间无变化）
    requestAnimationFrame(tick);
    setInterval(function () {
      var snap = engine.snapshot();
      if (snap.state === 'streaming' && snap.source === 'dom' && snap.elapsedMs > 0 && !idleTimer) {
        var st = engine._state();
        if (st && now() - (st.lastDeltaAt || 0) > IDLE_MS) engine.endTurn('done');
      }
      if (!ctxTimer && !activeEl) scheduleCtx();
    }, 1500);
    setTimeout(computeContext, 300);

    d.refresh = function () { onMut(); };
    d.recomputeContext = computeContext;

    /* ---------- 调试：探测输入框与消息列表 DOM 结构（仅 -debug 时输出到宿主日志） ---------- */
    function rectStr(el) {
      try {
        var r = el.getBoundingClientRect();
        return [r.left, r.top, r.width, r.height].map(Math.round).join(',');
      } catch (e) { return ''; }
    }
    function brief(el) {
      if (!el) return 'null';
      var cls = String(el.getAttribute && el.getAttribute('class') || '').replace(/\s+/g, '.').slice(0, 48);
      var txt = '';
      try { txt = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 16); } catch (e) {}
      return el.tagName + (el.id ? '#' + el.id : '') + (cls ? '.' + cls : '') + '[' + rectStr(el) + ']' + (txt ? '{' + txt + '}' : '');
    }
    function dumpLayout() {
      try {
        if (typeof window.__dsmLog !== 'function') return;
        var info = { event: 'layout' };
        var ta = document.querySelector('textarea') || document.querySelector('[contenteditable="true"]');
        info.input = ta ? brief(ta) : 'none';
        if (ta) {
          var n = ta, comp = null, up = [];
          for (var i = 0; i < 9 && n; i++) {
            up.push(brief(n));
            var r = n.getBoundingClientRect();
            var btnCount = n.querySelectorAll ? n.querySelectorAll('button, [role="button"]').length : 0;
            if (!comp && btnCount >= 2 && r.width >= 380 && r.width <= 1100 && r.height >= 60 && r.height <= 260) comp = n;
            n = n.parentElement;
          }
          info.up = up;
          if (comp) {
            info.composer = brief(comp);
            var btns = comp.querySelectorAll('button, [role="button"], .ds-button');
            var list = [];
            for (var b = 0; b < btns.length && b < 20; b++) list.push(brief(btns[b]));
            info.composerControls = list;
            var tree = [];
            (function walk(el, depth) {
              if (!el || depth > 2) return;
              for (var c = 0; c < el.children.length && tree.length < 40; c++) {
                var ch = el.children[c];
                var r2 = ch.getBoundingClientRect();
                tree.push(new Array(depth + 1).join('  ') + brief(ch));
                if (r2.width > 0 && r2.height > 0) walk(ch, depth + 1);
              }
            })(comp, 0);
            info.composerTree = tree;
          }
        }
        var md = document.querySelectorAll(ASSIST);
        info.mdCount = md.length;
        if (md.length) info.lastMd = brief(md[md.length - 1]);
        info.msgCount = document.querySelectorAll(USER).length;
        var msgs = document.querySelectorAll(USER);
        if (msgs.length) info.lastUser = brief(msgs[msgs.length - 1]);
        window.__dsmLog(JSON.stringify(info));
      } catch (e) {}
    }
    d.dumpLayout = dumpLayout;
    if (cfg.debug) {
      setTimeout(dumpLayout, 2500);
      setTimeout(dumpLayout, 8000);
    }
  };
})();
