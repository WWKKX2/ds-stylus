// DeepSeek Stylus 宿主入口：用 WebView2 窗口直接打开 chat.deepseek.com（网页原样不动），
// 仅在页面里注入一个指标 HUD 浮层。
package main

import (
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"strings"

	"github.com/jchv/go-webview2"

	"dsstylus/internal/host"
)

const defaultURL = "https://chat.deepseek.com/"

func main() {
	debug := flag.Bool("debug", false, "开启开发者工具与右键菜单")
	probe := flag.Bool("probe", false, "配合 -debug：启动后自动发送一条测试消息（验证拦截与指标）")
	urlFlag := flag.String("url", defaultURL, "启动后打开的地址")
	showVersion := flag.Bool("version", false, "打印版本后退出")
	flag.Parse()

	if *showVersion {
		fmt.Println("DeepSeek Stylus", host.Version)
		return
	}

	dataDir, err := host.DataDir()
	if err != nil {
		host.MessageBox("DeepSeek Stylus", "初始化数据目录失败："+err.Error(), true)
		return
	}

	// 运行日志（-H=windowsgui 下没有控制台，排障看这里）
	if lf, err := os.OpenFile(host.LogPath(dataDir), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
		defer lf.Close()
		log.SetOutput(io.MultiWriter(lf, os.Stderr))
		log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	}
	log.Printf("host start v%s debug=%v data=%s", host.Version, *debug, dataDir)

	_, already := host.AcquireSingleInstance(`Local\DeepSeekStylus.SingleInstance`)
	if already {
		host.MessageBox("DeepSeek Stylus", "DeepSeek Stylus 已在运行，请切换到已打开的窗口。", false)
		return
	}

	rec := host.NewRecorder(host.MetricsPath(dataDir))
	bundle, err := host.BuildBundle()
	if err != nil {
		host.MessageBox("DeepSeek Stylus", "组装注入脚本失败："+err.Error(), true)
		return
	}

	winW, winH := host.InitialWindowSize(1280, 860)
	w := webview2.NewWithOptions(webview2.WebViewOptions{
		Debug:     *debug,
		AutoFocus: true,
		DataPath:  host.ProfileDir(dataDir),
		WindowOptions: webview2.WindowOptions{
			Title:  "DeepSeek Stylus",
			Width:  winW,
			Height: winH,
			IconId: 32512, // IDI_APPLICATION：由 goversioninfo 写入的 DeepSeek 图标（窗口/任务栏）
			Center: true,
		},
	})
	if w == nil {
		log.Printf("webview2 init failed")
		host.MessageBox("DeepSeek Stylus",
			"无法初始化 WebView2。\n\n请安装 Microsoft Edge WebView2 Runtime（Evergreen）后重试：\nhttps://developer.microsoft.com/microsoft-edge/webview2/", true)
		os.Exit(2)
	}
	defer w.Destroy()

	// macOS 风格无边框窗口：去原生标题栏、Win11 DWM 圆角、红绿灯由页面绘制
	frame := host.NewMacFrame(uintptr(w.Window()))

	// 页面标题栏（红绿灯 / 拖动 / 边缘缩放）→ Go 窗口操作
	// 返回给页面的状态串："max,active" / "normal,inactive" / "ok"
	winState := func() string {
		st := "normal"
		if frame.IsZoomed() {
			st = "max"
		}
		if frame.IsActive() {
			return st + ",active"
		}
		return st + ",inactive"
	}
	if err := w.Bind("__dsmWin", func(action string) (string, error) {
		switch {
		case action == "state":
			return winState(), nil
		case action == "min":
			frame.Minimize()
			return "ok", nil
		case action == "zoom":
			frame.ToggleZoom()
			return winState(), nil
		case action == "close":
			frame.Close()
			return "ok", nil
		case action == "drag":
			// 进入系统拖动循环会阻塞到松开鼠标，放到主线程队列里执行
			w.Dispatch(func() { frame.BeginDrag() })
			return "ok", nil
		case strings.HasPrefix(action, "resize:"):
			edge := strings.TrimPrefix(action, "resize:")
			w.Dispatch(func() { frame.BeginResize(edge) })
			return "ok", nil
		}
		return "", nil
	}); err != nil {
		log.Printf("bind __dsmWin failed: %v", err)
	}

	// JS → Go：每轮结束的指标快照，写入 metrics.jsonl
	if err := w.Bind("__dsmRecord", func(payload string) (bool, error) {
		if err := rec.Append(payload); err != nil {
			log.Printf("record rejected: %v", err)
			return false, err
		}
		return true, nil
	}); err != nil {
		log.Printf("bind __dsmRecord failed: %v", err)
	}

	// 注入脚本的诊断日志（启动自检、适配器报错）
	if err := w.Bind("__dsmLog", func(msg string) {
		if len(msg) > 8000 {
			msg = msg[:8000] + "…"
		}
		log.Printf("[page] %s", msg)
	}); err != nil {
		log.Printf("bind __dsmLog failed: %v", err)
	}

	// 注入时机：文档创建时（早于页面任何脚本）；只额外挂一个 HUD，不改页面本身
	w.Init(host.ConfigScript(*debug, *probe && *debug) + bundle)
	w.Navigate(*urlFlag)
	log.Printf("navigate: %s", *urlFlag)
	w.Run()
	log.Printf("host exit")
}
