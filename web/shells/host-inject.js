/* DS Stylus · 启动脚本 (shells/host-inject.js)
 * 由宿主在页面脚本执行前注入；读取 window.__DSM_CONFIG__，在目标站点或演示页启用适配器与 HUD。 */
(function () {
  'use strict';

  var cfg = Object.assign({
    contextLimit: 128000,
    systemPromptTokens: 0, // 上下文占用以站点 usage_breakdown.footer.progress 为准，估算不额外加预留
    selectors: { assistant: '.ds-markdown', user: '.ds-message' },
    theme: '',
    hudBottom: 108,
    probe: false,
    forceSidebarExpanded: true
  }, globalThis.__DSM_CONFIG__ || {});

  // 只在 chat.deepseek.com 生效，其他页面原样放行
  if (!/(^|\.)chat\.deepseek\.com$/.test(location.hostname)) return;

  var DSM = globalThis.__DSM__;
  if (!DSM || !DSM.createEngine || DSM.__booted) return;
  DSM.__booted = true;

  var engine = DSM.createEngine({
    contextLimit: cfg.contextLimit,
    systemPromptTokens: cfg.systemPromptTokens,
    now: function () { return Date.now(); }
  });
  DSM.engine = engine;

  function report(o) {
    try { if (typeof window.__dsmLog === 'function') window.__dsmLog(JSON.stringify(o)); } catch (e) {}
  }
  function step(name, fn) {
    try { fn(); } catch (e) {
      console.warn('[DSM] ' + name + ' failed', e);
      report({ event: 'error', step: name, message: String(e && e.message || e) });
    }
  }

  step('skin', function () { DSM.installSkin(engine, cfg); });
  step('sse-hook', function () { DSM.installSSEHook(engine, cfg); });
  step('dom-observer', function () { DSM.installDOMObserver(engine, cfg); });
  step('titlebar', function () { DSM.installTitlebar(engine, cfg); });
  // 探针模式重置 HUD 位置/面板状态，保证验证从默认停靠状态开始
  if (cfg.debug && cfg.probe) {
    try { localStorage.removeItem('dsm.hud.v1.pos'); localStorage.removeItem('dsm.hud.v1.panel'); } catch (e) {}
  }
  step('hud', function () { DSM.mountHUD(engine, cfg); });
  report({
    event: 'boot', url: location.href, version: DSM.VERSION,
    engine: !!DSM.engine, hud: !!(DSM.hud && DSM.hud.host), sse: !!DSM.installSSEHook,
    titlebar: !!(DSM.titlebar && DSM.titlebar.host),
    skin: { injected: !!(DSM.skin && DSM.skin.injected), theme: DSM.skin && DSM.skin.theme }
  });

  /* 每轮结束把指标交给 Go 宿主落盘（未绑定则跳过） */
  var lastRecorded = 0;
  engine.on(function (snap) {
    if (snap.state !== 'done' && snap.state !== 'aborted' && snap.state !== 'error') return;
    if (snap.turnId === lastRecorded) return;
    lastRecorded = snap.turnId;
    if (typeof window.__dsmRecord !== 'function') return;
    try {
      var payload = JSON.stringify({
        ts: new Date().toISOString(),
        url: location.href,
        model: snap.model,
        state: snap.state,
        source: snap.source,
        reason: snap.finishReason,
        outTokens: snap.outTokens,
        outExact: snap.outExact,
        inTokens: snap.inTokens,
        inExact: snap.inExact,
        cacheHit: snap.cacheHit,
        ttftMs: snap.ttftMs,
        elapsedMs: snap.elapsedMs,
        avgTps: snap.avgTps,
        ctxUsed: snap.ctxUsed,
        ctxLimit: snap.ctxLimit,
        ctxPct: snap.ctxPct,
        sessionOut: snap.sessionOut,
        turns: snap.turns,
        v: DSM.VERSION
      });
      var ret = window.__dsmRecord(payload);
      if (ret && typeof ret.catch === 'function') ret.catch(function () {});
    } catch (e) {}
  });

  /* 调试探针（仅 -debug -probe 时启用）：自动发送一条测试消息，便于验证拦截与指标 */
  if (cfg.debug && cfg.probe) {
    setTimeout(function () {
      try {
        var ta = document.querySelector('textarea');
        if (!ta) return;
        var setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, '用一句话介绍杭州，10个字以内');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        setTimeout(function () {
          var comp = ta.parentElement && ta.parentElement.parentElement;
          var send = comp && comp.querySelector('.ds-button--primary');
          if (send) send.click();
          report({ event: 'probe-send', clicked: !!send });
        }, 400);
      } catch (e) { report({ event: 'probe-err', message: String(e) }); }
    }, 4000);
  }

  /* 控制台自检：__DSM__.diagnostics() */
  DSM.diagnostics = function () {    var d = DSM.diag || {};
    var sse = d.sse || {};
    return {
      version: DSM.VERSION,
      url: location.href,
      snapshot: engine.snapshot(),
      sse: {
        intercepts: sse.intercepts || 0,
        lines: sse.lines || 0,
        parsed: sse.parsed || 0,
        raw: (sse.raw || []).slice(-10)
      },
      dom: d.dom || {},
      selectors: cfg.selectors,
      skin: DSM.skin && DSM.skin.diagnostics ? DSM.skin.diagnostics() : null
    };
  };
})();
