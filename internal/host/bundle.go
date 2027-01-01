package host

import (
	"encoding/json"
	"fmt"
	"strings"

	"dsstylus/web"
)

// injectOrder 决定拼接顺序：内核 → 皮肤宿主（先打 data-ds-theme 与 CSS）→ 适配器 → 标题栏 → HUD → 启动脚本。
var injectOrder = []string{
	"core/metrics.core.js",
	"shells/skin.js",
	"adapters/sse-hook.js",
	"adapters/dom-observer.js",
	"ui/titlebar.js",
	"ui/hud.js",
	"shells/host-inject.js",
}

// BuildBundle 把内嵌的注入资源拼成一段脚本。
func BuildBundle() (string, error) {
	hudCSS, err := web.FS.ReadFile("ui/hud.css")
	if err != nil {
		return "", fmt.Errorf("读取 hud.css: %w", err)
	}
	tbCSS, err := web.FS.ReadFile("ui/titlebar.css")
	if err != nil {
		return "", fmt.Errorf("读取 titlebar.css: %w", err)
	}
	skinCSS, err := web.FS.ReadFile("ui/skin.css")
	if err != nil {
		return "", fmt.Errorf("读取 skin.css: %w", err)
	}
	var b strings.Builder
	b.WriteString("window.__DSM_CSS__ = ")
	b.WriteString(jsLiteral(string(hudCSS)))
	b.WriteString(";\n")
	b.WriteString("window.__DSM_TB_CSS__ = ")
	b.WriteString(jsLiteral(string(tbCSS)))
	b.WriteString(";\n")
	b.WriteString("window.__DSM_SKIN_CSS__ = ")
	b.WriteString(jsLiteral(string(skinCSS)))
	b.WriteString(";\n")
	for _, name := range injectOrder {
		data, err := web.FS.ReadFile(name)
		if err != nil {
			return "", fmt.Errorf("读取 %s: %w", name, err)
		}
		b.Write(data)
		b.WriteString("\n;\n")
	}
	return b.String(), nil
}

// ConfigScript 生成 window.__DSM_CONFIG__ 赋值语句，与 bundle 一起注入。
// debug 为 true 时注入脚本会输出额外的诊断日志（原始 SSE 事件、输入框 DOM 探测）；
// probe 为 true（仅配合 debug）时启动后自动发送一条测试消息，用于验证拦截与指标。
func ConfigScript(debug, probe bool) string {
	cfg := map[string]any{
		"contextLimit":       128000,
		"systemPromptTokens": 0,
		"hudBottom":          108,
		"title":              "DeepSeek",
		"selectors":          map[string]string{"assistant": ".ds-markdown", "user": ".ds-message"},
		"theme":              "",
		"debug":              debug,
		"probe":              probe,
		"forceSidebarExpanded": true,
	}
	b, _ := json.Marshal(cfg)
	return "window.__DSM_CONFIG__ = " + string(b) + ";\n"
}

// jsLiteral 把字符串编码为安全的 JS 字面量（json.Marshal 默认转义 < > &，可防 </script> 注入）。
func jsLiteral(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
