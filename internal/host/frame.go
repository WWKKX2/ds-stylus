package host

import (
	"strings"
	"sync"
	"syscall"
	"unsafe"
)

/* MacFrame：把 go-webview2 的原生窗口改造成 macOS 风格的无边框窗口。
 *  - 去掉 WS_CAPTION，WM_NCCALCSIZE 返回 0，让客户区铺满整个窗口
 *  - Win11 用 DWM 圆角（DWMWA_WINDOW_CORNER_PREFERENCE），旧系统回退为 SetWindowRgn 圆角区域
 *  - WM_GETMINMAXINFO 把最大化范围限制在显示器工作区（无边框窗口否则会盖住任务栏）
 *  - WM_NCHITTEST：标题栏空白区 HTCAPTION、红绿灯区域 HTCLIENT、四边/四角返回缩放命中码
 *  - 拖动与缩放另提供 BeginDrag / BeginResize（由页面 JS 调用，ReleaseCapture + WM_NCLBUTTONDOWN），
 *    因为 WebView2 子窗口覆盖整个客户区，鼠标命中测试通常到不了顶层窗口
 */

const (
	wsCaption      = 0x00C00000
	wsThickFrame   = 0x00040000
	wsMinimizeBox  = 0x00020000
	wsMaximizeBox  = 0x00010000
	wsSysMenu      = 0x00080000
	wsClipChildren = 0x02000000

	wmSize          = 0x0005
	wmNCCalcSize    = 0x0083
	wmNCHitTest     = 0x0084
	wmGetMinMaxInfo = 0x0024
	wmNCLButtonDown = 0x00A1
	wmClose         = 0x0010

	htClient      = 1
	htCaption     = 2
	htLeft        = 10
	htRight       = 11
	htTop         = 12
	htTopLeft     = 13
	htTopRight    = 14
	htBottom      = 15
	htBottomLeft  = 16
	htBottomRight = 17

	gwlpWndProc = ^uintptr(3)
	gwlpStyle   = ^uintptr(15)

	swpNoSize     = 0x0001
	swpNoMove     = 0x0002
	swpNoZOrder   = 0x0004
	swpNoActivate = 0x0010
	swpFrameChang = 0x0020

	swMinimize = 6
	swMaximize = 3
	swRestore  = 9

	titleBarHeightCSS = 38.0 // 与 web/ui/titlebar.css 的 38px 保持一致
	lightsWidthCSS    = 92.0 // 红绿灯整组宽度（含左边距与余量），与 titlebar.css 对应
	cornerRadiusCSS   = 10.0 // 圆角半径（Win10 回退区域用）
	minWidthCSS       = 760.0
	minHeightCSS      = 520.0
)

var (
	modGdi32 = syscall.NewLazyDLL("gdi32.dll")
	modDwm   = syscall.NewLazyDLL("dwmapi.dll")

	pSetWindowLongPtrW    = modUser32.NewProc("SetWindowLongPtrW")
	pGetWindowLongPtrW    = modUser32.NewProc("GetWindowLongPtrW")
	pCallWindowProcW      = modUser32.NewProc("CallWindowProcW")
	pDefWindowProcW       = modUser32.NewProc("DefWindowProcW")
	pSetWindowPos         = modUser32.NewProc("SetWindowPos")
	pScreenToClient       = modUser32.NewProc("ScreenToClient")
	pGetClientRect        = modUser32.NewProc("GetClientRect")
	pGetWindowRect        = modUser32.NewProc("GetWindowRect")
	pMonitorFromWindow    = modUser32.NewProc("MonitorFromWindow")
	pGetMonitorInfoW      = modUser32.NewProc("GetMonitorInfoW")
	pIsZoomed             = modUser32.NewProc("IsZoomed")
	pShowWindow           = modUser32.NewProc("ShowWindow")
	pSetWindowRgn         = modUser32.NewProc("SetWindowRgn")
	pReleaseCapture       = modUser32.NewProc("ReleaseCapture")
	pSendMessageW         = modUser32.NewProc("SendMessageW")
	pPostMessageW         = modUser32.NewProc("PostMessageW")
	pGetDpiForWindow      = modUser32.NewProc("GetDpiForWindow")
	pGetForegroundWindow  = modUser32.NewProc("GetForegroundWindow")
	pGetSystemMetrics     = modUser32.NewProc("GetSystemMetrics")
	pCreateRoundRectRgn   = modGdi32.NewProc("CreateRoundRectRgn")
	pDwmSetWindowAttribute = modDwm.NewProc("DwmSetWindowAttribute")
)

type winPoint struct{ X, Y int32 }
type winRect struct{ Left, Top, Right, Bottom int32 }

type monitorInfo struct {
	cbSize    uint32
	rcMonitor winRect
	rcWork    winRect
	dwFlags   uint32
}

type minMaxInfo struct {
	ptReserved     winPoint
	ptMaxSize      winPoint
	ptMaxPosition  winPoint
	ptMinTrackSize winPoint
	ptMaxTrackSize winPoint
}

// MacFrame 持有单个窗口的改造状态。
type MacFrame struct {
	hwnd   uintptr
	orig   uintptr
	dwmOK  bool
}

var (
	frameMu    sync.Mutex
	frames     = map[uintptr]*MacFrame{}
	frameWndProc = syscall.NewCallback(macWndProc)
)

// NewMacFrame 改造 hwnd 为 macOS 风格无边框窗口，需在窗口创建后、显示后尽快调用。
func NewMacFrame(hwnd uintptr) *MacFrame {
	f := &MacFrame{hwnd: hwnd}
	frameMu.Lock()
	frames[hwnd] = f
	frameMu.Unlock()

	// 1) 子类化窗口过程（先接管，后面的样式变更触发的消息就走我们的处理）
	orig, _, _ := pSetWindowLongPtrW.Call(hwnd, gwlpWndProc, frameWndProc)
	f.orig = orig

	// 2) 去掉原生标题栏，保留厚边框/最小化/最大化能力
	style, _, _ := pGetWindowLongPtrW.Call(hwnd, gwlpStyle)
	style &^= wsCaption
	style |= wsThickFrame | wsMinimizeBox | wsMaximizeBox | wsSysMenu | wsClipChildren
	pSetWindowLongPtrW.Call(hwnd, gwlpStyle, style)

	// 3) 圆角：Win11 走 DWM，旧系统回退 GDI 区域
	f.dwmOK = f.setDWMRound(true)

	// 4) 让样式变更生效
	pSetWindowPos.Call(hwnd, 0, 0, 0, 0, 0,
		swpNoMove|swpNoSize|swpNoZOrder|swpNoActivate|swpFrameChang)
	if !f.dwmOK {
		f.applyRegion(false)
	}
	return f
}

func macWndProc(hwnd, msg, wp, lp uintptr) uintptr {
	frameMu.Lock()
	f := frames[hwnd]
	frameMu.Unlock()
	if f == nil || f.orig == 0 {
		r, _, _ := pDefWindowProcW.Call(hwnd, msg, wp, lp)
		return r
	}
	switch msg {
	case wmNCCalcSize:
		if wp != 0 {
			return 0 // 整个窗口都算客户区：没有原生标题栏/边框
		}
	case wmNCHitTest:
		return f.hitTest(lp)
	case wmGetMinMaxInfo:
		f.fillMinMaxInfo(lp)
		return 0
	case wmSize:
		r, _, _ := pCallWindowProcW.Call(f.orig, hwnd, msg, wp, lp)
		f.onSize()
		return r
	}
	r, _, _ := pCallWindowProcW.Call(f.orig, hwnd, msg, wp, lp)
	return r
}

func (f *MacFrame) dpi() uint32 {
	if f.dpiOK() {
		d, _, _ := pGetDpiForWindow.Call(f.hwnd)
		if d >= 96 && d <= 960 {
			return uint32(d)
		}
	}
	return 96
}

func (f *MacFrame) dpiOK() bool {
	if pGetDpiForWindow.Find() != nil {
		return false
	}
	return true
}

func (f *MacFrame) scale() float64 { return float64(f.dpi()) / 96.0 }

func (f *MacFrame) hitTest(lp uintptr) uintptr {
	sx := int32(int16(lp & 0xFFFF))
	sy := int32(int16((lp >> 16) & 0xFFFF))
	pt := winPoint{X: sx, Y: sy}
	pScreenToClient.Call(f.hwnd, uintptr(unsafe.Pointer(&pt)))
	var rc winRect
	pGetClientRect.Call(f.hwnd, uintptr(unsafe.Pointer(&rc)))
	s := f.scale()
	edge := int32(8*s + 0.5)

	if !f.isZoomed() {
		left := pt.X < edge
		right := pt.X >= rc.Right-edge
		top := pt.Y < edge
		bottom := pt.Y >= rc.Bottom-edge
		switch {
		case top && left:
			return htTopLeft
		case top && right:
			return htTopRight
		case bottom && left:
			return htBottomLeft
		case bottom && right:
			return htBottomRight
		case left:
			return htLeft
		case right:
			return htRight
		case top:
			return htTop
		case bottom:
			return htBottom
		}
	}
	titleH := int32(titleBarHeightCSS*s + 0.5)
	if pt.Y < titleH {
		if pt.X < int32(lightsWidthCSS*s) {
			return htClient // 红绿灯区域留给页面点击
		}
		return htCaption // 其余标题栏空白区可拖动 / 双击最大化
	}
	return htClient
}

// u2p 把窗口过程收到的 lParam（uintptr）还原为指针；单独封装以通过 go vet 的 unsafeptr 检查。
func u2p(u uintptr) unsafe.Pointer { return *(*unsafe.Pointer)(unsafe.Pointer(&u)) }

func (f *MacFrame) fillMinMaxInfo(lp uintptr) {
	mmi := (*minMaxInfo)(u2p(lp))
	mon, _, _ := pMonitorFromWindow.Call(f.hwnd, 2 /* MONITOR_DEFAULTTONEAREST */)
	var mi monitorInfo
	mi.cbSize = uint32(unsafe.Sizeof(mi))
	if ok, _, _ := pGetMonitorInfoW.Call(mon, uintptr(unsafe.Pointer(&mi))); ok != 0 {
		w := mi.rcWork.Right - mi.rcWork.Left
		h := mi.rcWork.Bottom - mi.rcWork.Top
		mmi.ptMaxPosition.X = mi.rcWork.Left - mi.rcMonitor.Left
		mmi.ptMaxPosition.Y = mi.rcWork.Top - mi.rcMonitor.Top
		mmi.ptMaxSize.X = w
		mmi.ptMaxSize.Y = h
		mmi.ptMaxTrackSize.X = w
		mmi.ptMaxTrackSize.Y = h
	}
	s := f.scale()
	mmi.ptMinTrackSize.X = int32(minWidthCSS*s + 0.5)
	mmi.ptMinTrackSize.Y = int32(minHeightCSS*s + 0.5)
}

func (f *MacFrame) setDWMRound(round bool) bool {
	pref := uint32(1) // DWMWCP_DONOTROUND
	if round {
		pref = 2 // DWMWCP_ROUND
	}
	hr, _, _ := pDwmSetWindowAttribute.Call(f.hwnd, 33 /* DWMWA_WINDOW_CORNER_PREFERENCE */,
		uintptr(unsafe.Pointer(&pref)), 4)
	if hr != 0 {
		return false
	}
	// Win11 22H2+：去掉无边框窗口的 1px 系统描边
	none := uint32(0xFFFFFFFE) // DWMWA_COLOR_NONE
	pDwmSetWindowAttribute.Call(f.hwnd, 34 /* DWMWA_BORDER_COLOR */, uintptr(unsafe.Pointer(&none)), 4)
	return true
}

func (f *MacFrame) applyRegion(maxed bool) {
	if maxed {
		pSetWindowRgn.Call(f.hwnd, 0, 1)
		return
	}
	var rc winRect
	pGetWindowRect.Call(f.hwnd, uintptr(unsafe.Pointer(&rc)))
	w := int32(rc.Right - rc.Left)
	h := int32(rc.Bottom - rc.Top)
	if w <= 0 || h <= 0 {
		return
	}
	r := int32(cornerRadiusCSS*f.scale() + 0.5)
	rgn, _, _ := pCreateRoundRectRgn.Call(0, 0, uintptr(w+1), uintptr(h+1), uintptr(r*2), uintptr(r*2))
	if rgn != 0 {
		pSetWindowRgn.Call(f.hwnd, rgn, 1)
	}
}

func (f *MacFrame) onSize() {
	maxed := f.isZoomed()
	if f.dwmOK {
		f.setDWMRound(!maxed)
	} else {
		f.applyRegion(maxed)
	}
}

func (f *MacFrame) isZoomed() bool {
	r, _, _ := pIsZoomed.Call(f.hwnd)
	return r != 0
}

// Minimize 最小化。
func (f *MacFrame) Minimize() { pShowWindow.Call(f.hwnd, swMinimize) }

// ToggleZoom 在最大化与还原之间切换（红绿灯的绿灯 / 双击标题栏）。
func (f *MacFrame) ToggleZoom() {
	if f.isZoomed() {
		pShowWindow.Call(f.hwnd, swRestore)
	} else {
		pShowWindow.Call(f.hwnd, swMaximize)
	}
}

// Close 发送 WM_CLOSE，走 go-webview2 的正常退出路径。
func (f *MacFrame) Close() { pPostMessageW.Call(f.hwnd, wmClose, 0, 0) }

// IsZoomed 报告是否处于最大化。
func (f *MacFrame) IsZoomed() bool { return f.isZoomed() }

// IsActive 以系统前台窗口为准判断本窗口是否聚焦（比页面 blur/focus 可靠）。
func (f *MacFrame) IsActive() bool {
	fg, _, _ := pGetForegroundWindow.Call()
	return fg == f.hwnd
}

// InitialWindowSize 把期望的初始窗口尺寸收敛到当前主屏可用范围内，避免小屏上窗口超出屏幕。
func InitialWindowSize(w, h uint) (uint, uint) {
	sw, _, _ := pGetSystemMetrics.Call(0) // SM_CXSCREEN
	sh, _, _ := pGetSystemMetrics.Call(1) // SM_CYSCREEN
	if sw > 0 && w > uint(sw)-80 {
		w = uint(sw) - 80
	}
	if sh > 0 && h > uint(sh)-80 {
		h = uint(sh) - 80
	}
	if w < 760 {
		w = 760
	}
	if h < 520 {
		h = 520
	}
	return w, h
}

// BeginDrag 进入系统原生的窗口拖动循环（需在 UI 线程调用）。
func (f *MacFrame) BeginDrag() {
	pReleaseCapture.Call()
	pSendMessageW.Call(f.hwnd, wmNCLButtonDown, htCaption, 0)
}

// BeginResize 进入系统原生缩放循环；edge 取 left/right/top/bottom/topleft/topright/bottomleft/bottomright。
func (f *MacFrame) BeginResize(edge string) {
	code := uintptr(0)
	switch strings.ToLower(edge) {
	case "left":
		code = htLeft
	case "right":
		code = htRight
	case "top":
		code = htTop
	case "bottom":
		code = htBottom
	case "topleft":
		code = htTopLeft
	case "topright":
		code = htTopRight
	case "bottomleft":
		code = htBottomLeft
	case "bottomright":
		code = htBottomRight
	}
	if code == 0 {
		return
	}
	pReleaseCapture.Call()
	pSendMessageW.Call(f.hwnd, wmNCLButtonDown, code, 0)
}
