/* DS Stylus · INK & ULTRAMARINE 皮肤的宿主脚手架 (shells/skin.js)
 * DeepSeek 网页端（chat.deepseek.com）的 INK 皮肤（ui/skin.css）
 * 任务：
 *  1. 在 document-created 时机把皮肤 CSS 写进 <html>（拦 <head> 之前的首绘），
 *     同时给 <html> 打 data-ds-theme（light|dark），皮肤变量与 HUD/标题栏共用。
 *  2. 跟随 DeepSeek 主题切换：页面自己的 data-ds-dark/light-theme 属性变化、
 *     系统 prefers-color-scheme 兜底。
 *  3. 诊断计数（拦截/命中/展开动作）写到宿主日志。
 *  4. 默认展开侧边栏：页面加载完成后若检测到折叠态（侧栏宽度过窄），
 *     自动点击页面自带的侧栏切换按钮展开。
 * 注意：皮肤只动视觉，不拦页面逻辑。 */
(function () {
  'use strict';

  var DSM = globalThis.__DSM__;
  if (!DSM || DSM.installSkin) return;

  var root = document.documentElement;

  /* ---------------- 主题探测（宿主 webview 窗口配色 + 页面属性双重兜底） ---------------- */
  function pageDark(doc) {
    try {
      var h = '';
      if (doc) h += (doc.documentElement && (doc.documentElement.className || '') +
        ' ' + (doc.documentElement.getAttribute('data-theme') || '') + ' ' + (doc.documentElement.getAttribute('data-ds-dark-theme') != null ? 'dark' : '') +
        ' ' + (doc.documentElement.getAttribute('data-ds-light-theme') != null ? 'light' : '')) + ' ';
      if (doc.body) h += String(doc.body.className || '') + ' ' + String(doc.body.getAttribute('data-theme') || '') +
        ' ' + (doc.body.getAttribute('data-ds-dark-theme') != null ? 'dark' : '') +
        ' ' + (doc.body.getAttribute('data-ds-light-theme') != null ? 'light' : '');
      if (/dark/.test(h)) return true;
      if (/light/.test(h)) return false;
      if (doc && doc.body) {
        var bg = getComputedStyle(doc.body).backgroundColor;
        var m = /rgba?\(([^)]+)\)/.exec(bg || '');
        if (m) {
          var p = m[1].split(',').map(parseFloat);
          if (p.length >= 3 && (p.length < 4 || p[3] > 0.5)) {
            return (0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]) / 255 < 0.45;
          }
        }
      }
      return false;
    } catch (e) { return false; }
  }

  var THEME_KEY = 'dsstylus.ink.theme';
  var doc = null;
  function current() { return root ? (root.getAttribute('data-ds-theme') || 'light') : 'light'; }
  function setTheme(want) {
    if (!root) return;
    if (root.getAttribute('data-ds-theme') !== want) root.setAttribute('data-ds-theme', want);
    try { sessionStorage.setItem(THEME_KEY, want); } catch (e) {}
  }
  function detectAndSet() {
    if (!doc) doc = document;
    setTheme(pageDark(doc) ? 'dark' : 'light');
  }

  /* ---------------- CSS 注入 ---------------- */
  // 浏览器不应用 <html> 下游离的 <style>，必须等 <head> 出现再挂、再钉尾。
  var cssText = '';
  var cssInjected = false;
  var styleEl = null;
  function ensureStyle() {
    if (styleEl) { pinStyle(); return true; }
    var d = doc || document;
    var host = (d && d.head) || (document && document.head);
    if (!host) {
      // 兜底：head 还不存在时，先挂到 <body> —— 浏览器一样应用 body 里的 <style>；
      // head 出现后 observer/interval 会把它搬进 head 并钉尾。
      host = (d && d.body) || document.body;
      if (!host) return false;
    }
    var t = globalThis.__DSM_SKIN_CSS__;
    if (typeof t === 'string' && t.length) cssText = t;
    var s = document.createElement('style');
    s.id = 'dsm-ink-skin';
    s.type = 'text/css';
    s.textContent = cssText;
    host.appendChild(s);
    styleEl = s;
    pinStyle();
    log({ event: 'skin-mount', where: host.tagName, bytes: cssText.length });
    return true;
  }
  function injectCSS() {
    if (cssInjected) return;
    cssInjected = true;
    ensureStyle();
    // <head> 出现时立刻挂；parse 完成后再保险挂一次
    try {
      var hmo = new MutationObserver(function () { ensureStyle(); });
      hmo.observe(root, { childList: true, subtree: true });
      document.addEventListener('DOMContentLoaded', ensureStyle, { once: true });
    } catch (e) {}
  }

  // 钉住 <style>：始终保持在 <head> 末尾最后一个节点。
  // 页面样式表在我们之后加载，同优先级 !important 规则谁后写谁赢——
  // 把自己的 style 移动到 head 末尾，保证我们的覆盖规则压过站点样式。
  function pinStyle() {
    if (!styleEl) return;
    var d = doc || document;
    var host = (d && d.head) || document.head;
    if (!host) {
      // head 还没补回来：保持 style 在 <body> 里（浏览器应用 body 里的 style 不受影响）
      return;
    }
    if (styleEl.parentNode !== host) host.appendChild(styleEl);
    else if (host.lastChild !== styleEl) host.appendChild(styleEl);
  }

  /* ---------------- 内联 !important 兜底 ---------------- */
  // DeepSeek 用 element.style.setProperty(..., '!important') 写 --dsw-alias-* 与 body 背景时，
  // 样式表里的 !important 永远赢不了内联 !important（inline > stylesheet，同级重要性取后者）——
  // 这层覆盖从 JS 出手，直接改 element style，保证一定能压住。
  var painted = false;
  function killInlinePaint() {
    try {
      var d = doc || document;
      var rootEl = d.documentElement;
      if (rootEl) rootEl.style.setProperty('background', 'var(--ink-bg)', 'important');
      if (d.body) {
        d.body.style.setProperty('background', 'var(--ink-bg)', 'important');
        d.body.style.setProperty('--dsw-alias-bg-base', 'transparent', 'important');
        d.body.style.setProperty('--dsr-bg', 'var(--ink-bg)', 'important');
        d.body.style.setProperty('--dsr-side-bg', 'var(--ink-card)', 'important');
        d.body.style.setProperty('--dsr-input-bg', 'var(--ink-strong)', 'important');
        d.body.style.setProperty('--dsw-alias-brand-primary', 'var(--ink-accent)', 'important');
        d.body.style.setProperty('--dsw-alias-button-primary-hover', 'var(--ink-accent-2)', 'important');
        d.body.style.setProperty('--dsw-static-neutral-bluish-900', 'transparent', 'important');
        d.body.style.setProperty('--ds-md-code-banner-background-color', 'var(--ink-code-bg)', 'important');
        d.body.style.setProperty('--dsw-alias-bg-elevated', 'var(--ink-card)', 'important');
        d.body.style.setProperty('--dsw-alias-bg-surface', 'var(--ink-card)', 'important');
      }
      painted = !!(d.body);
    } catch (e) {}
  }
  var diag = { clicks: 0, expanded: null };
  function sidebarRoot() {
    var sel = [
      '.dc04ec1d', '.ds-sidebar', '.ds-history-sidebar',
      '[class*="sider"]', '[class*="sidebar"]', '[class*="SideBar"]'
    ];
    for (var i = 0; i < sel.length; i++) {
      var el = doc.querySelector(sel[i]);
      if (el) return el;
    }
    return null;
  }
  function sidebarExpanded() {
    var s = sidebarRoot();
    if (!s) return null;
    var r = s.getBoundingClientRect();
    // DeepSeek 折叠态约 0–64px；展开态 232–350px（参考实现 300px）
    if (r.width >= 180) return true;
    if (r.width < 90) return false;
    return null; // 中态，不好判定
  }
  function candidateToggleButtons() {
    var btns = Array.prototype.slice.call(doc.querySelectorAll('button'));
    var out = [];
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      var r = b.getBoundingClientRect();
      if (r.width < 12 || r.height < 12 || r.width > 120 || r.height > 80) continue;
      if (r.top > 96 || r.left > 420) continue; // 左上角工具栏区域
      if (b.className && /send|submit|primary|stop|search-toggle-off/.test(String(b.className))) continue;
      out.push({ el: b, left: r.left, top: r.top });
    }
    out.sort(function (a, b2) { return a.left - b2.left; });
    return out;
  }
  function log(o) {
    try { if (typeof window.__dsmLog === 'function') window.__dsmLog(JSON.stringify(o)); } catch (e) {}
  }
  function ensureSidebarExpanded() {
    var exp = sidebarExpanded();
    if (exp !== false) { diag.expanded = exp; return; }
    var btns = candidateToggleButtons();
    if (!btns.length) { log({ event: 'skin-sidebar', expanded: false, clicked: null, reason: 'no-toggle-found' }); return; }
    btns[0].el.click();
    diag.clicks += 1;
    diag.expanded = sidebarExpanded();
    log({ event: 'skin-sidebar', expanded: diag.expanded, clicked: true, top: Math.round(btns[0].top), left: Math.round(btns[0].left) });
  }

  /* ---------------- 安装 ---------------- */
  DSM.installSkin = function (engine, cfg) {
    cfg = cfg || {};
    var forceExpand = cfg.forceSidebarExpanded !== false;
    doc = document;

    injectCSS();
    detectAndSet();
    pinStyle();
    killInlinePaint();
    // React 挂载/重写 style 后再补几次内联覆盖，确保压住它
    [200, 800, 2000, 4000].forEach(function (t) { setTimeout(killInlinePaint, t); });
    document.addEventListener('DOMContentLoaded', killInlinePaint, { once: true });
    window.addEventListener('load', killInlinePaint, { once: true });

    // 页面样式可能动态加载 / React 运行时注入新 <style>：持续把我们的 <style> 钉在最后
    try {
      document.addEventListener('DOMContentLoaded', pinStyle, { once: true });
      window.addEventListener('load', pinStyle, { once: true });
      var h = (doc && doc.head) || root;
      var hmo = new MutationObserver(pinStyle);
      hmo.observe(h, { childList: true });
      setInterval(pinStyle, 900);
    } catch (e) {}

    // 尽快打上 data-ds-theme（head 可能还没有 head 之前 documentElement 就绪）
    try {
      var watch = function () { detectAndSet(); };
      var mo = new MutationObserver(watch);
      mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'data-ds-dark-theme', 'data-ds-light-theme', 'style'] });
      if (document.body) mo.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-theme', 'data-ds-dark-theme', 'data-ds-light-theme', 'style'] });
    } catch (e) {}
    try {
      var mq = window.matchMedia('(prefers-color-scheme: dark)');
      if (mq.addEventListener) mq.addEventListener('change', detectAndSet);
    } catch (e) {}

    // 侧栏：页面挂载前先尝试一次，之后在 0.4s / 1.2s / 2.5s 再补几次（React 可能晚一点挂载）
    if (forceExpand) {
      var tries = [400, 1200, 2500];
      for (var i = 0; i < tries.length; i++) {
        setTimeout(ensureSidebarExpanded, tries[i]);
      }
    }

    // 尽快打上 data-ds-theme（head 可能还没有 head 之前 documentElement 就绪）
    try {
      setInterval(ensureStyle, 700);
      var h2 = (doc && doc.head) || root;
      var mo2 = new MutationObserver(ensureStyle);
      mo2.observe(h2, { childList: true, subtree: true });
    } catch (e) {}

    DSM.skin = {
      injected: cssInjected,
      theme: current(),
      diag: diag,
      diagnostics: function () {
        return { theme: current(), sidebarExpanded: sidebarExpanded(), clicks: diag.clicks, injected: cssInjected, cssBytes: cssText.length, styleParent: (styleEl && styleEl.parentNode) ? styleEl.parentNode.tagName : null, styleInHead: !!(styleEl && styleEl.parentNode && styleEl.parentNode.tagName === 'HEAD'), painted: painted };
      }
    };
  };
})();
