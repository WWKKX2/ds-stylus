/* DS Stylus · HUD 浮层 (ui/hud.js)
 * Shadow DOM 隔离；单行状态条 + 可展开明细面板。样式文本由宿主以 globalThis.__DSM_CSS__ 注入。
 * 默认停靠在输入框底部工具栏行（DeepThink/Search 与附件/发送按钮之间的空白区）；
 * 拖动后变为自由浮动，双击状态条复位回输入框底部；找不到输入框时退回底部居中的浮层。 */
(function () {
  'use strict';
  var DSM = globalThis.__DSM__;
  if (!DSM || DSM.mountHUD) return;

  var LS = 'dsm.hud.v1.';
  function load(k, d) {
    try { var raw = localStorage.getItem(LS + k); return raw == null ? d : JSON.parse(raw); } catch (e) { return d; }
  }
  function save(k, v) {
    try { localStorage.setItem(LS + k, JSON.stringify(v)); } catch (e) {}
  }

  var STATE_TEXT = { idle: '空闲', waiting: '等待响应', streaming: '生成中', done: '完成', aborted: '已中止', error: '出错' };
  var SRC_TEXT = { sse: 'SSE 精确', dom: 'DOM 估算', none: '—' };

  var BAR_HTML = [
    '<div class="bar" id="bar">',
    '  <span class="seg seg-status" title="状态"><i class="dot" id="dot"></i><span id="st">空闲</span></span>',
    '  <span class="sep"></span>',
    '  <span class="seg seg-tps"><span class="k">TPS</span><span class="v" id="tps">--</span>',
    '    <svg class="spark" viewBox="0 0 60 16" aria-hidden="true"><polyline id="spark" points=""></polyline></svg>',
    '    <span class="dim mono" id="avg"></span></span>',
    '  <span class="sep"></span>',
    '  <span class="seg seg-ttft" title="首 token 延迟"><span class="k">TTFT</span><span class="mono dim" id="ttft">--</span></span>',
    '  <span class="sep"></span>',
    '  <span class="seg seg-ctx" title="上下文占用"><span class="k">上下文</span><span class="track"><i class="fill" id="fill"></i></span>',
    '    <span class="mono" id="ctx">--</span><span class="mono dim" id="ctxpct"></span></span>',
    '  <span class="sep"></span>',
    '  <span class="seg seg-tok" title="本轮输入 / 输出 token"><span class="k">本轮</span><span class="mono up" id="in">↑--</span><span class="mono down" id="out">↓--</span></span>',
    '  <span class="sep sep-sess"></span>',
    '  <span class="seg mono dim seg-sess" id="sess">会话 --</span>',
    '  <button class="caret" id="caret" type="button" title="展开明细">⌃</button>',
    '</div>',
    '<div class="panel" id="panel">',
    '  <div class="chart-head"><span class="chart-title">本轮 TPS 曲线（约 30 秒）</span><span class="chart-title mono" id="chartMax"></span></div>',
    '  <canvas class="chart" id="chart"></canvas>',
    '  <div class="grid">',
    '    <div class="cell"><span class="k">输入 token</span><span class="val" id="gIn">--</span></div>',
    '    <div class="cell"><span class="k">输出 token</span><span class="val" id="gOut">--</span></div>',
    '    <div class="cell"><span class="k">缓存命中</span><span class="val" id="gCache">--</span></div>',
    '    <div class="cell"><span class="k">数据来源</span><span class="val" id="gSrc">--</span></div>',
    '    <div class="cell"><span class="k">本轮耗时</span><span class="val" id="gElapsed">--</span></div>',
    '    <div class="cell"><span class="k">上一轮</span><span class="val" id="gLast">--</span></div>',
    '  </div>',
    '  <div class="diag" id="diag"></div>',
    '  <div class="hint">拖动状态条可自由浮动 · 双击复位到输入框底部 · Alt+M 显隐 · 点击 ⌃ 收起</div>',
    '</div>'
  ].join('\n');

  function withAlpha(color, a) {
    color = String(color || '').trim();
    if (color.charAt(0) === '#') {
      var hex = color.slice(1);
      if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
      var n = parseInt(hex, 16);
      if (!isNaN(n)) return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
    }
    var m = color.match(/rgba?\(([^)]+)\)/);
    if (m) {
      var p = m[1].split(',');
      return 'rgba(' + p[0].trim() + ',' + p[1].trim() + ',' + p[2].trim() + ',' + a + ')';
    }
    return color;
  }

  DSM.mountHUD = function (engine, cfg) {
    cfg = cfg || {};
    if (document.getElementById('dsm-hud-host')) return;
    var sel = cfg.selectors || {};
    var ASSIST = sel.assistant || '.ds-markdown';
    var USER = sel.user || '.ds-message';

    var host = document.createElement('div');
    host.id = 'dsm-hud-host';
    var hudBottom = cfg.hudBottom != null ? cfg.hudBottom : 108;
    host.style.cssText = 'position:fixed;z-index:2147483647;left:50%;bottom:' + hudBottom + 'px;transform:translateX(-50%);';
    var shadow = host.attachShadow({ mode: 'open' });
    var style = document.createElement('style');
    style.textContent = globalThis.__DSM_CSS__ || '';
    shadow.appendChild(style);

    var hud = document.createElement('div');
    hud.className = 'hud';
    if (cfg.theme) hud.setAttribute('data-theme', cfg.theme);
    hud.innerHTML = BAR_HTML;
    shadow.appendChild(hud);

    var refs = {};
    ['hud', 'bar', 'dot', 'st', 'tps', 'spark', 'avg', 'ttft', 'fill', 'ctx', 'ctxpct', 'in', 'out', 'sess',
     'caret', 'panel', 'chart', 'chartMax', 'gIn', 'gOut', 'gCache', 'gSrc', 'gElapsed', 'gLast', 'diag'].forEach(function (id) {
      refs[id] = shadow.getElementById(id) || (id === 'hud' ? hud : null);
    });
    refs.hud = hud;

    /* ---------------- 渲染 ---------------- */
    var panelOpen = false;

    function sparkPoints(hist) {
      var arr = hist.slice(-24).map(function (p) { return p.v; });
      if (arr.length < 2) return '';
      var max = Math.max(10, Math.max.apply(null, arr));
      var pts = [];
      for (var i = 0; i < arr.length; i++) {
        var x = (i / (arr.length - 1)) * 60;
        var y = 15 - (arr[i] / max) * 13;
        pts.push(x.toFixed(1) + ',' + y.toFixed(1));
      }
      return pts.join(' ');
    }

    function diagText(snap) {
      var d = DSM.diag || {};
      var sse = d.sse || {}, dom = d.dom || {};
      var lines = [];
      lines.push('v' + DSM.VERSION + ' · ' + (SRC_TEXT[snap.source] || snap.source) + ' · 轮次 #' + snap.turnId +
        (snap.finishReason ? ' · ' + snap.finishReason : ''));
      lines.push('SSE 拦截 ' + (sse.intercepts || 0) + ' · 行 ' + (sse.lines || 0) + ' · 解析 ' + (sse.parsed || 0) +
        ' · DOM 变更 ' + (dom.mutations || 0));
      lines.push('节点 ' + ASSIST + ' × ' + (dom.assistantCount || 0) + ' · ' + USER + ' × ' + (dom.userCount || 0));
      var raw = sse.raw || [];
      if (raw.length) lines.push('最近: ' + String(raw[raw.length - 1]).slice(0, 140));
      return lines.join('\n');
    }

    function render(snap) {
      var streaming = snap.state === 'streaming';
      refs.dot.className = 'dot ' + snap.state;
      refs.st.textContent = STATE_TEXT[snap.state] || snap.state;
      refs.hud.title = STATE_TEXT[snap.state] || snap.state;

      var tpsVal = '--', avgTxt = '';
      if (streaming) {
        tpsVal = snap.tps.toFixed(1);
        if (snap.avgTps > 0) avgTxt = '均值 ' + snap.avgTps.toFixed(1);
      } else if (snap.state === 'done' || snap.state === 'aborted') {
        tpsVal = snap.avgTps.toFixed(1);
        if (snap.avgTps > 0) avgTxt = '均值';
      }
      refs.tps.textContent = tpsVal;
      refs.avg.textContent = avgTxt;
      refs.spark.setAttribute('points', sparkPoints(snap.history || []));

      if (snap.ttftMs != null) refs.ttft.textContent = DSM.fmtDuration(snap.ttftMs);
      else if (snap.state === 'waiting') refs.ttft.textContent = DSM.fmtDuration(snap.elapsedMs);
      else refs.ttft.textContent = '--';

      var pct = snap.ctxPct || 0;
      refs.fill.style.width = Math.min(100, pct) + '%';
      refs.fill.className = 'fill' + (pct >= 90 ? ' bad' : (pct >= 75 ? ' warn' : ''));
      refs.ctx.textContent = DSM.fmtTokens(snap.ctxUsed) + '/' + DSM.fmtTokens(snap.ctxLimit);
      refs.ctxpct.textContent = pct > 0 ? (pct < 0.1 ? '<0.1%' : (pct < 10 ? pct.toFixed(1) + '%' : Math.round(pct) + '%')) : '';

      refs.in.textContent = '↑' + (snap.inTokens > 0 ? (snap.inExact ? '' : '≈') + DSM.fmtTokens(snap.inTokens) : '--');
      refs.out.textContent = '↓' + (snap.outTokens > 0 ? (snap.outExact ? '' : '≈') + DSM.fmtTokens(snap.outTokens) : '--');
      refs.sess.textContent = '会话 ' + DSM.fmtTokens(snap.sessionOut);

      if (panelOpen) {
        refs.gIn.textContent = snap.inTokens > 0 ? DSM.fmtTokens(snap.inTokens) + (snap.inExact ? ' 精确' : ' 估算') : '--';
        refs.gOut.textContent = snap.outTokens > 0 ? DSM.fmtTokens(snap.outTokens) + (snap.outExact ? ' 精确' : ' 估算') : '--';
        refs.gCache.textContent = snap.cacheHit > 0 ? DSM.fmtTokens(snap.cacheHit) : '--';
        refs.gSrc.textContent = SRC_TEXT[snap.source] || '--';
        refs.gElapsed.textContent = snap.elapsedMs > 0 ? DSM.fmtDuration(snap.elapsedMs) : '--';
        var lt = null;
        try { lt = engine._state().lastTurn; } catch (e) {}
        refs.gLast.textContent = lt ? (DSM.fmtTokens(lt.outTokens) + ' tok · ' + lt.avgTps.toFixed(1) + ' tps') : '--';
        refs.diag.textContent = diagText(snap);
        drawChart(snap);
      }
    }

    function drawChart(snap) {
      var c = refs.chart;
      if (!c || !c.getContext) return;
      var dpr = window.devicePixelRatio || 1;
      var w = c.clientWidth || 600, h = 56;
      if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
        c.width = Math.round(w * dpr);
        c.height = Math.round(h * dpr);
      }
      var g = c.getContext('2d');
      if (!g) return;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);
      var cs = getComputedStyle(hud);
      var accent = (cs.getPropertyValue('--dsm-accent') || '#4d6bfe').trim();
      var border = (cs.getPropertyValue('--dsm-border') || 'rgba(0,0,0,.1)').trim();
      var dim = (cs.getPropertyValue('--dsm-dim') || '#888').trim();
      g.strokeStyle = border;
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(0, h - 0.5);
      g.lineTo(w, h - 0.5);
      g.stroke();

      var hist = snap.history || [];
      if (hist.length < 2) {
        refs.chartMax.textContent = '';
        g.fillStyle = dim;
        g.font = '11px "Segoe UI", sans-serif';
        g.fillText('生成时显示实时 TPS 曲线', 6, h / 2 + 4);
        return;
      }
      var vals = hist.map(function (p) { return p.v; });
      var max = Math.max.apply(null, vals);
      var top = Math.max(10, Math.ceil(max / 10) * 10);
      refs.chartMax.textContent = '峰值 ' + max.toFixed(1) + ' · 刻度 ' + top;
      var padT = 5, padB = 5;
      var X = function (i) { return (i / (hist.length - 1)) * w; };
      var Y = function (v) { return h - padB - (Math.min(v, top) / top) * (h - padT - padB); };

      g.beginPath();
      g.moveTo(X(0), Y(vals[0]));
      for (var i = 1; i < vals.length; i++) g.lineTo(X(i), Y(vals[i]));
      g.lineTo(w, h);
      g.lineTo(0, h);
      g.closePath();
      var grad = g.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, withAlpha(accent, 0.22));
      grad.addColorStop(1, withAlpha(accent, 0.02));
      g.fillStyle = grad;
      g.fill();

      g.beginPath();
      g.moveTo(X(0), Y(vals[0]));
      for (i = 1; i < vals.length; i++) g.lineTo(X(i), Y(vals[i]));
      g.strokeStyle = accent;
      g.lineWidth = 1.6;
      g.lineJoin = 'round';
      g.stroke();
    }

    var pending = null, renderTimer = 0;
    function scheduleRender(snap) {
      pending = snap;
      if (renderTimer) return;
      renderTimer = setTimeout(function () {
        renderTimer = 0;
        var s = pending;
        pending = null;
        if (s) render(s);
      }, 120);
    }
    engine.on(scheduleRender);

    // 采样：生成中每 250ms 记一个点，刷新 TPS（无新分片时也会自然衰减）
    setInterval(function () {
      var snap = engine.snapshot();
      if (snap.state !== 'streaming') return;
      engine.sample();
      snap = engine.snapshot();
      scheduleRender(snap);
      if (panelOpen) drawChart(snap);
    }, 250);

    /* ---------------- 停靠到输入框底部工具栏 ---------------- */
    var customPos = null;   // 拖动后的自由位置 {left, top}；null = 停靠在输入框底部
    var docked = false;
    var dockClass = '';
    var lastKey = '';
    var drag = null;
    var hidden = false;
    var BAR_H = 34;

    function debugLog(o) {
      try {
        if (!cfg.debug || typeof window.__dsmLog !== 'function') return;
        window.__dsmLog(JSON.stringify(o));
      } catch (e) {}
    }

    function findComposer() {
      var ta = document.querySelector('textarea') || document.querySelector('[contenteditable="true"]');
      if (!ta) return null;
      var n = ta;
      for (var i = 0; i < 8 && n && n !== document.body; i++) {
        var send = n.querySelector ? n.querySelector('.ds-button--primary') : null;
        if (send) {
          var btns = n.querySelectorAll ? n.querySelectorAll('.ds-button, button, [role="button"]') : [];
          var r = n.getBoundingClientRect();
          if (btns.length >= 2 && r.width >= 260 && r.height >= 50 && r.height <= 420) {
            return { root: n, send: send, ta: ta };
          }
        }
        n = n.parentElement;
      }
      return null;
    }

    /* 量出工具栏行里左右按钮组之间的空白区域 */
    function measureDock() {
      var c = findComposer();
      if (!c) return null;
      var root = c.root;
      var rootRect = root.getBoundingClientRect();
      if (rootRect.width < 200 || rootRect.height < 40) return null;
      var row = c.send;
      while (row && row.parentElement && row.parentElement !== root) row = row.parentElement;
      if (!row || row.parentElement !== root) {
        var kids = root.children;
        for (var k = kids.length - 1; k >= 0; k--) {
          if (kids[k].contains(c.send)) { row = kids[k]; break; }
        }
      }
      if (!row) return null;
      var rr = row.getBoundingClientRect();
      if (rr.width < 120 || rr.height < 20) return null;

      var rightEdge = c.send.getBoundingClientRect().left;
      var grp = c.send;
      while (grp && grp.parentElement && grp.parentElement !== row) grp = grp.parentElement;
      if (grp && grp.parentElement === row) {
        var gr = grp.getBoundingClientRect();
        if (gr.width > 0 && gr.left > rr.left + 40) rightEdge = Math.min(rightEdge, gr.left);
      }

      var leftEdge = rr.left + 6;
      var controls = root.querySelectorAll('.ds-toggle-button, [class*="toggle-button"], button, [role="button"], .ds-button');
      for (var i = 0; i < controls.length; i++) {
        var el = controls[i];
        if (el === c.send || (grp && grp.contains(el))) continue;
        var cr = el.getBoundingClientRect();
        if (cr.width < 8 || cr.height < 8) continue;
        if (cr.top >= rr.bottom - 2 || cr.bottom <= rr.top + 2) continue;
        if (cr.right <= rightEdge - 20) leftEdge = Math.max(leftEdge, cr.right);
      }
      var freeLeft = leftEdge + 8;
      var freeRight = rightEdge - 8;
      var freeW = freeRight - freeLeft;
      if (freeW < 140) return null;
      return { left: freeLeft, width: freeW, cy: rr.top + rr.height / 2, row: rr, root: rootRect };
    }

    function setDockClasses(freeW) {
      var c = '';
      if (freeW < 520) c += ' w-md';
      if (freeW < 400) c += ' w-sm';
      if (freeW < 320) c += ' w-xs';
      c = c.trim();
      if (c === dockClass) return;
      hud.classList.remove('w-md', 'w-sm', 'w-xs');
      if (c) {
        var parts = c.split(/\s+/);
        for (var i = 0; i < parts.length; i++) hud.classList.add(parts[i]);
      }
      dockClass = c;
    }

    function writeHost(mode, left, top, width) {
      var key = mode + '|' + left + '|' + top + '|' + width;
      if (key === lastKey) return false;
      lastKey = key;
      host.style.position = 'fixed';
      if (mode === 'dock') {
        host.style.transform = 'none';
        host.style.left = left + 'px';
        host.style.top = top + 'px';
        host.style.bottom = 'auto';
        host.style.width = width + 'px';
      } else if (mode === 'float') {
        host.style.transform = 'none';
        host.style.left = left + 'px';
        host.style.top = top + 'px';
        host.style.bottom = 'auto';
        host.style.width = '';
      } else {
        host.style.transform = 'translateX(-50%)';
        host.style.left = '50%';
        host.style.top = '';
        host.style.bottom = hudBottom + 'px';
        host.style.width = '';
      }
      return true;
    }

    function alignPanel() {
      try {
        var r = host.getBoundingClientRect();
        var pw = Math.min(560, window.innerWidth - 24);
        if (r.right - pw < 8) { refs.panel.style.left = '0'; refs.panel.style.right = 'auto'; }
        else { refs.panel.style.right = '0'; refs.panel.style.left = 'auto'; }
      } catch (e) {}
    }

    function applyFloating(left, top) {
      docked = false;
      if (hud.classList.contains('docked')) hud.classList.remove('docked');
      if (dockClass) { hud.classList.remove('w-md', 'w-sm', 'w-xs'); dockClass = ''; }
      if (typeof left === 'number' && typeof top === 'number') {
        var w = host.offsetWidth || 320;
        var maxX = Math.max(4, window.innerWidth - w - 4);
        var maxY = Math.max(4, window.innerHeight - 44);
        writeHost('float', Math.round(Math.min(Math.max(4, left), maxX)), Math.round(Math.min(Math.max(4, top), maxY)), 0);
      } else {
        writeHost('center', 0, 0, 0);
      }
      if (panelOpen) alignPanel();
    }

    var dockMiss = 0;
    function applyDock() {
      if (hidden || drag) return;
      if (customPos) { applyFloating(customPos.left, customPos.top); return; }
      var m = measureDock();
      if (!m) {
        // 页面重渲染瞬间可能短暂找不到输入框：已停靠时容忍几次失败再退回居中浮层，避免来回跳
        dockMiss += 1;
        if (docked && dockMiss < 4) return;
        applyFloating(null, null);
        return;
      }
      dockMiss = 0;
      docked = true;
      if (!hud.classList.contains('docked')) hud.classList.add('docked');
      setDockClasses(m.width);
      var left = Math.round(m.left);
      var top = Math.round(m.cy - BAR_H / 2);
      var width = Math.round(m.width);
      var changed = writeHost('dock', left, top, width);
      if (changed) debugLog({ event: 'hud-dock', docked: true, left: left, top: top, width: width, cls: dockClass, row: [Math.round(m.row.left), Math.round(m.row.top), Math.round(m.row.width), Math.round(m.row.height)] });
      if (panelOpen) alignPanel();
    }

    var dockTimer = 0;
    function scheduleDock() {
      if (dockTimer) return;
      dockTimer = setTimeout(function () { dockTimer = 0; applyDock(); }, 120);
    }
    window.addEventListener('resize', scheduleDock, { passive: true });
    document.addEventListener('scroll', scheduleDock, true);
    try {
      if (typeof MutationObserver === 'function') {
        var hudMut = new MutationObserver(function () { scheduleDock(); });
        hudMut.observe(document.body || document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style'] });
      }
    } catch (e) {}
    setInterval(function () { if (!drag && !hidden) applyDock(); }, 600);

    /* ---------------- 交互 ---------------- */
    function setPanel(open) {
      panelOpen = !!open;
      refs.panel.classList.toggle('open', panelOpen);
      refs.caret.textContent = panelOpen ? '⌄' : '⌃';
      refs.caret.title = panelOpen ? '收起明细' : '展开明细';
      save('panel', panelOpen);
      if (panelOpen) { alignPanel(); render(engine.snapshot()); }
    }
    refs.caret.addEventListener('click', function (e) {
      e.stopPropagation();
      setPanel(!panelOpen);
    });

    // 拖拽：拖动后自由浮动；双击状态条复位到输入框底部（或默认浮层位置）
    var lastDownAt = 0, lastDownX = 0, lastDownY = 0;
    function resetPos() {
      drag = null;
      customPos = null;
      hud.classList.remove('dragging');
      try { localStorage.removeItem(LS + 'pos'); } catch (err) {}
      lastKey = '';
      applyDock();
    }
    refs.bar.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      var t = e.target;
      if (t && t.closest && t.closest('button')) return;
      var now = Date.now();
      if (now - lastDownAt < 320 && Math.abs(e.clientX - lastDownX) < 6 && Math.abs(e.clientY - lastDownY) < 6) {
        lastDownAt = 0;
        resetPos();
        return;
      }
      lastDownAt = now;
      lastDownX = e.clientX;
      lastDownY = e.clientY;
      var r = host.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      customPos = { left: r.left, top: r.top };
      hud.classList.add('dragging');
      docked = false;
      hud.classList.remove('docked');
      if (dockClass) { hud.classList.remove('w-md', 'w-sm', 'w-xs'); dockClass = ''; }
      lastKey = '';
      writeHost('float', Math.round(r.left), Math.round(r.top), 0);
      try { refs.bar.setPointerCapture(e.pointerId); } catch (err) {}
    });
    refs.bar.addEventListener('pointermove', function (e) {
      if (!drag) return;
      var w = host.offsetWidth || 320;
      var maxX = Math.max(4, window.innerWidth - w - 4);
      var maxY = Math.max(4, window.innerHeight - 44);
      var x = Math.round(Math.min(Math.max(4, e.clientX - drag.dx), maxX));
      var y = Math.round(Math.min(Math.max(4, e.clientY - drag.dy), maxY));
      customPos = { left: x, top: y };
      writeHost('float', x, y, 0);
    });
    function endDrag() {
      if (!drag) return;
      drag = null;
      hud.classList.remove('dragging');
      save('pos', { left: customPos ? customPos.left : 0, top: customPos ? customPos.top : 0 });
    }
    refs.bar.addEventListener('pointerup', endDrag);
    refs.bar.addEventListener('pointercancel', endDrag);

    // Alt+M 显隐
    hidden = !!load('hidden', false);
    function applyHidden() {
      host.style.display = hidden ? 'none' : '';
      if (!hidden) { lastKey = ''; applyDock(); }
    }
    document.addEventListener('keydown', function (e) {
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.code === 'KeyM' || String(e.key).toLowerCase() === 'm')) {
        e.preventDefault();
        e.stopPropagation();
        hidden = !hidden;
        applyHidden();
        save('hidden', hidden);
      }
    }, true);

    // 恢复位置 / 展开状态
    var pos = load('pos', null);
    if (pos && typeof pos.left === 'number' && typeof pos.top === 'number') {
      customPos = { left: pos.left, top: pos.top };
    }
    applyHidden();
    setPanel(load('panel', false));

    function attach() {
      // 挂到 <html> 下（body 之外）：标题栏给 body 加了 translateY，HUD 不跟着平移
      var root = document.documentElement;
      if (!root) { setTimeout(attach, 30); return; }
      if (!host.parentNode) root.appendChild(host);
      lastKey = '';
      applyDock();
    }
    if (document.documentElement) attach();
    else document.addEventListener('DOMContentLoaded', attach);

    DSM.hud = {
      host: host,
      render: render,
      openPanel: function () { setPanel(true); },
      layout: function () { return { docked: docked, customPos: customPos, cls: dockClass, host: host.style.cssText }; }
    };
    render(engine.snapshot());
  };
})();
