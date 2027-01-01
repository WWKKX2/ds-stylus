/* DS Stylus · macOS 风格标题栏 (ui/titlebar.js)
 * 只在 WebView2 宿主内启用（window.chrome.webview）；页面本身不动，只把内容整体下移 38px 并叠加一条标题栏。
 * 红绿灯与标题由 Shadow DOM 绘制，拖动/缩放/最小化/最大化/关闭由 Go 宿主（window.__dsmWin）执行。 */
(function () {
  'use strict';
  var DSM = globalThis.__DSM__;
  if (!DSM || DSM.installTitlebar) return;

  var TB_H = 38;
  var EDGE = 8;

  var LIGHTS_HTML = [
    '<div class="lights">',
    '  <button class="light close" type="button" data-act="close" aria-label="关闭" title="关闭">',
    '    <svg class="glyph g-close" viewBox="0 0 12 12" aria-hidden="true"><path d="M3.75 3.75 L8.25 8.25 M8.25 3.75 L3.75 8.25"/></svg>',
    '  </button>',
    '  <button class="light min" type="button" data-act="min" aria-label="最小化" title="最小化">',
    '    <svg class="glyph g-min" viewBox="0 0 12 12" aria-hidden="true"><path d="M3.15 6 H8.85"/></svg>',
    '  </button>',
    '  <button class="light zoom" type="button" data-act="zoom" aria-label="缩放" title="缩放">',
    '    <svg class="glyph g-zoom" viewBox="0 0 12 12" aria-hidden="true"><polygon points="8.8,3.2 8.8,6.8 5.2,3.2"/><polygon points="3.2,8.8 3.2,5.2 6.8,8.8"/></svg>',
    '    <svg class="glyph g-unzoom" viewBox="0 0 12 12" aria-hidden="true"><polygon points="5.4,3.4 8.6,3.4 5.4,6.6"/><polygon points="6.6,8.6 3.4,8.6 6.6,5.4"/></svg>',
    '  </button>',
    '</div>'
  ].join('\n');

  DSM.installTitlebar = function (engine, cfg) {
    cfg = cfg || {};
    // 只在 WebView2 宿主内注入；普通浏览器 / 静态导出里没有 window.chrome.webview，直接跳过
    if (!(window.chrome && window.chrome.webview)) return;
    if (!/(^|\.)chat\.deepseek\.com$/.test(location.hostname)) return;
    if (document.getElementById('dsm-titlebar-host')) return;

    /* ---------------- 1. 页面下移 38px ----------------
     * 注入时机是 document-created，此时 documentElement / head 可能还没建好，需要等就绪后再插样式。
     * 真实站点布局是 body > #root(高度 0) > 绝对定位的整屏层，body padding 推不动它，
     * 所以直接给 body 加 transform：body 成为 absolute/fixed 后代的包含块，页面里所有定位层一起下移；
     * 再由 JS 把原本贴满整屏的绝对/固定层高度改成 calc(100vh - 38px)，底部不会被裁掉。
     * 标题栏和 HUD 挂到 <html> 下（body 之外），不参与 body 的平移。 */
    function ensureLayout() {
      var root = document.documentElement;
      if (!root) return false;
      if (!document.getElementById('dsm-titlebar-layout')) {
        var layoutStyle = document.createElement('style');
        layoutStyle.id = 'dsm-titlebar-layout';
        layoutStyle.textContent = [
          'html { --dsm-tb-h: ' + TB_H + 'px; }',
          'html.dsm-tb body {',
          '  transform: translateY(var(--dsm-tb-h)) !important;',
          '  height: calc(100vh - var(--dsm-tb-h)) !important;',
          '  width: 100vw !important;',
          '  margin: 0 !important;',
          '}'
        ].join('\n');
        (document.head || root).appendChild(layoutStyle);
      }
      root.classList.add('dsm-tb');
      return true;
    }
    if (!ensureLayout()) {
      var onLayoutReady = function () {
        if (ensureLayout()) {
          document.removeEventListener('readystatechange', onLayoutReady);
          document.removeEventListener('DOMContentLoaded', onLayoutReady);
        }
      };
      document.addEventListener('readystatechange', onLayoutReady);
      document.addEventListener('DOMContentLoaded', onLayoutReady);
    }

    // 找出贴满视口的最外层绝对/固定定位容器，把它们的 100vh 高度缩成 calc(100vh - 38px)。
    // 注意：body 被 transform 后，fixed 后代的包含块变成 body（不再受绝对定位祖先约束），
    // 所以 fixed 元素即使嵌在绝对定位容器里也要单独处理，不能按 contains 跳过。
    var targets = [];
    function findTargets() {
      targets = [];
      if (!document.body) return;
      var vw = window.innerWidth, vh = window.innerHeight;
      var all = document.body.querySelectorAll('div, main, section, aside, header, article');
      for (var i = 0; i < all.length && targets.length < 6; i++) {
        var el = all[i];
        if (el.id === 'dsm-titlebar-host' || el.id === 'dsm-hud-host') continue;
        var r = el.getBoundingClientRect();
        if (r.width < vw * 0.9 || r.height < vh * 0.9) continue;
        var pos = getComputedStyle(el).position;
        if (pos !== 'absolute' && pos !== 'fixed') continue;
        if (pos === 'absolute') {
          var inside = false;
          for (var k = 0; k < targets.length; k++) {
            if (targets[k].contains(el)) { inside = true; break; }
          }
          if (inside) continue;
        }
        targets.push(el);
        watchTarget(el);
      }
    }

    // 把贴满视口的容器压到 calc(100vh - 38px)；已经压过（高度≈vh-38）就跳过，避免和自身写入互相触发
    function ensureHeight(el) {
      var vh = window.innerHeight;
      var h = el.offsetHeight;
      if (h >= vh - 44 && Math.abs(h - (vh - TB_H)) > 3) {
        el.style.setProperty('height', 'calc(100vh - var(--dsm-tb-h))', 'important');
      }
    }

    // 页面框架（React）重渲染时可能改写目标元素的 style/class，改回后立即补上，避免闪一下
    var targetObservers = [];
    function watchTarget(el) {
      if (typeof MutationObserver !== 'function') return;
      try {
        var mo = new MutationObserver(function () {
          if (el.isConnected) ensureHeight(el);
        });
        mo.observe(el, { attributes: true, attributeFilter: ['style', 'class'] });
        targetObservers.push(mo);
      } catch (e) {}
    }
    function clearTargetObservers() {
      for (var i = 0; i < targetObservers.length; i++) {
        try { targetObservers[i].disconnect(); } catch (e) {}
      }
      targetObservers = [];
    }

    var lastShiftSig = '', shiftLogCount = 0;
    function applyShift(forceScan) {
      if (!document.body) return;
      var vh = window.innerHeight;
      var alive = targets.length > 0;
      for (var i = 0; i < targets.length; i++) {
        if (!targets[i].isConnected) { alive = false; break; }
      }
      if (forceScan || !alive) { clearTargetObservers(); findTargets(); }
      var applied = 0;
      var sigParts = [];
      for (var j = 0; j < targets.length; j++) {
        var el = targets[j];
        if (!el.isConnected) continue;
        ensureHeight(el);
        applied += 1;
        var cls = el.getAttribute('class') || '';
        sigParts.push(el.tagName + '.' + String(cls).slice(0, 20) + ':' + getComputedStyle(el).position);
      }
      // 只在首次成功下移 / 目标列表变化时记一条宿主日志（最多 4 条），方便排障，不刷屏
      var sig = applied + '|' + sigParts.join(',');
      if (applied > 0 && sig !== lastShiftSig && shiftLogCount < 4) {
        lastShiftSig = sig;
        shiftLogCount += 1;
        try {
          if (typeof window.__dsmLog === 'function') {
            window.__dsmLog(JSON.stringify({
              event: 'shift', applied: applied, vh: Math.round(vh),
              bodyH: document.body.offsetHeight, targets: sigParts.join(' | ')
            }));
          }
        } catch (e2) {}
      }
    }
    var shiftTimer = 0;
    function scheduleShift(force) {
      if (shiftTimer) return;
      shiftTimer = setTimeout(function () { shiftTimer = 0; applyShift(!!force); }, 160);
    }
    window.addEventListener('resize', function () { scheduleShift(true); });
    [300, 900, 1800, 3200].forEach(function (t) { setTimeout(function () { applyShift(false); }, t); });
    setInterval(function () { applyShift(false); }, 1500);

    /* ---------------- 2. 标题栏 DOM ---------------- */
    var host = document.createElement('div');
    host.id = 'dsm-titlebar-host';
    host.style.cssText = 'position:fixed;top:0;left:0;right:0;height:' + TB_H + 'px;z-index:2147483646;';
    var shadow = host.attachShadow({ mode: 'open' });
    var style = document.createElement('style');
    style.textContent = globalThis.__DSM_TB_CSS__ || '';
    shadow.appendChild(style);

    var tb = document.createElement('div');
    tb.className = 'tb';
    tb.setAttribute('data-theme', 'light');
    tb.innerHTML = LIGHTS_HTML + '<div class="title"></div>';
    shadow.appendChild(tb);
    var titleEl = tb.querySelector('.title');
    titleEl.textContent = cfg.title != null ? String(cfg.title) : 'DeepSeek';

    function attach() {
      // 挂到 <html> 下（body 之外）：body 被 translateY(38px) 平移，标题栏不受影响
      var root = document.documentElement;
      if (!root) { setTimeout(attach, 30); return; }
      if (!host.parentNode) root.appendChild(host);
      applyShift(true);
      var mo = new MutationObserver(function () { scheduleShift(false); });
      if (document.body) mo.observe(document.body, { childList: true, subtree: true });
    }
    if (document.documentElement) attach();
    else document.addEventListener('DOMContentLoaded', attach);

    /* ---------------- 3. 窗口操作 ---------------- */
    // 宿主返回值：'ok' | 'max,active' | 'normal,inactive' 这类状态串，收到后立刻同步图标与灰灯
    function win(action) {
      try {
        if (typeof window.__dsmWin !== 'function') return null;
        var p = window.__dsmWin(action);
        if (p && typeof p.then === 'function') {
          p.then(function (v) { if (typeof v === 'string') applyState(v); }, function () {});
        }
        return p;
      } catch (e) { return null; }
    }
    function applyState(s) {
      s = String(s || '');
      if (s.indexOf(',') < 0) return; // 'ok' 之类非状态串，忽略
      var parts = s.split(',');
      applyZoomed(parts[0] === 'max');
      applyInactive(parts[1] === 'inactive');
    }

    // 红绿灯点击
    tb.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('button.light') : null;
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      var act = btn.getAttribute('data-act');
      if (act) win(act);
    });

    // 标题栏拖动 + 手动双击判定（原生拖动循环会吞掉 DOM 的 dblclick）
    var lastDownAt = 0, lastDownX = 0;
    tb.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      var t = e.target;
      if (t && t.closest && t.closest('button')) return;
      // 标题栏顶部 8px 属于缩放热区：优先缩放，不能变成拖动
      var edge = edgeAt(e.clientX, e.clientY);
      if (edge) {
        e.preventDefault();
        e.stopPropagation();
        win('resize:' + edge);
        return;
      }
      var now = performance.now();
      if (now - lastDownAt < 320 && Math.abs(e.clientX - lastDownX) < 6) {
        lastDownAt = 0;
        win('zoom');
        return;
      }
      lastDownAt = now;
      lastDownX = e.clientX;
      win('drag');
    });

    /* ---------------- 4. 边缘缩放（WebView2 子窗口盖住边缘，命中测试只能由页面转发） ---------------- */
    var zoomed = false;
    var CURSORS = {
      left: 'ew-resize', right: 'ew-resize', top: 'ns-resize', bottom: 'ns-resize',
      topleft: 'nwse-resize', bottomright: 'nwse-resize',
      topright: 'nesw-resize', bottomleft: 'nesw-resize'
    };
    var curEdge = '';
    function edgeAt(x, y) {
      if (zoomed) return '';
      var w = window.innerWidth, h = window.innerHeight;
      var l = x < EDGE, r = x > w - EDGE, t = y < EDGE, b = y > h - EDGE;
      if (t && l) return 'topleft';
      if (t && r) return 'topright';
      if (b && l) return 'bottomleft';
      if (b && r) return 'bottomright';
      if (l) return 'left';
      if (r) return 'right';
      if (t) return 'top';
      if (b) return 'bottom';
      return '';
    }
    function applyCursor(edge) {
      curEdge = edge;
      var c = edge ? CURSORS[edge] : '';
      if (c) document.documentElement.style.setProperty('cursor', c, 'important');
      else document.documentElement.style.removeProperty('cursor');
      // 标题栏自身写了 cursor:default，会盖住继承值，这里同步改掉，顶部边缘才能看到缩放光标
      if (c) tb.style.setProperty('cursor', c, 'important');
      else tb.style.removeProperty('cursor');
    }
    window.addEventListener('pointermove', function (e) {
      if (e.buttons) return;
      var edge = edgeAt(e.clientX, e.clientY);
      if (edge !== curEdge) applyCursor(edge);
    }, true);
    window.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      var edge = edgeAt(e.clientX, e.clientY);
      if (!edge) return;
      e.preventDefault();
      e.stopPropagation();
      win('resize:' + edge);
    }, true);
    window.addEventListener('blur', function () { applyCursor(''); });

    /* ---------------- 5. 失焦灰灯 / 最大化图标 / 主题跟随 ----------------
     * 聚焦与最大化状态都以 Go 侧为准（GetForegroundWindow / IsZoomed 轮询），
     * 不直接用 DOM 的 blur/focus 判定：原生拖动循环、点击标题栏都会让 WebView 误触发 blur。 */
    function applyInactive(x) {
      tb.classList.toggle('inactive', !!x);
    }

    function applyZoomed(z) {
      if (zoomed === z) return;
      zoomed = z;
      tb.classList.toggle('zoomed', z);
      if (z) applyCursor('');
    }
    function pollState() {
      try {
        if (typeof window.__dsmWin !== 'function') return;
        var p = window.__dsmWin('state');
        if (p && typeof p.then === 'function') {
          p.then(function (s) { applyState(s); }, function () {});
        }
      } catch (e) {}
    }
    // 轮询 300ms：alt-tab 切走/切回、系统快捷键最大化、拖动吸附到顶部都能在半秒内反映
    setInterval(pollState, 300);
    pollState();
    // 焦点变化时立刻补一次，不等下一个轮询周期
    window.addEventListener('blur', function () { applyCursor(''); setTimeout(pollState, 40); });
    window.addEventListener('focus', function () { setTimeout(pollState, 40); });
    DSM.onFrameState = applyZoomed;

    function parseRGB(s) {
      var m = /rgba?\(([^)]+)\)/.exec(s || '');
      if (!m) return null;
      var p = m[1].split(',');
      if (p.length < 3) return null;
      return [parseFloat(p[0]), parseFloat(p[1]), parseFloat(p[2]), p.length > 3 ? parseFloat(p[3]) : 1];
    }
    function detectTheme() {
      // 宿主注入器（shells/skin.js）负责写 html[data-ds-theme]；优先直接采用
      var h = '';
      try { h = document.documentElement.getAttribute('data-ds-theme') || ''; } catch (e) {}
      var want;
      if (h === 'dark' || h === 'light') want = h;
      else {
        var dark = false;
        try {
          var attr = (document.documentElement.getAttribute('data-theme') || '') + ' ' +
                     (document.body ? (document.body.getAttribute('data-theme') || '') : '');
          var cls = (document.documentElement.className || '') + ' ' + (document.body ? document.body.className : '');
          if (/dark/i.test(attr) || /(^|\s|-)dark(\s|$|-)/i.test(cls)) dark = true;
          var bg = null;
          var cands = [document.body, document.documentElement];
          for (var i = 0; i < cands.length && !bg; i++) {
            if (!cands[i]) continue;
            var c = parseRGB(getComputedStyle(cands[i]).backgroundColor);
            if (c && c[3] > 0.5) bg = c;
          }
          if (bg) dark = (0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2]) / 255 < 0.45;
        } catch (e) {}
        want = dark ? 'dark' : 'light';
      }
      if (tb.getAttribute('data-theme') !== want) tb.setAttribute('data-theme', want);
    }
    detectTheme();
    setInterval(detectTheme, 1200);
    detectTheme();
    try {
      var mq = window.matchMedia('(prefers-color-scheme: dark)');
      if (mq.addEventListener) mq.addEventListener('change', detectTheme);
    } catch (e) {}
    try {
      var tmo = new MutationObserver(detectTheme);
      tmo.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
      if (document.body) tmo.observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    } catch (e) {}

    DSM.titlebar = { host: host, bar: tb, setTitle: function (t) { titleEl.textContent = t || ''; } };
  };
})();
