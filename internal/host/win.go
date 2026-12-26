package host

import (
	"syscall"
	"unsafe"
)

var (
	modKernel32      = syscall.NewLazyDLL("kernel32.dll")
	procCreateMutexW = modKernel32.NewProc("CreateMutexW")
	modUser32        = syscall.NewLazyDLL("user32.dll")
	procMessageBoxW  = modUser32.NewProc("MessageBoxW")
)

const (
	mbOK              = 0x00000000
	mbIconError       = 0x00000010
	mbIconWarning     = 0x00000030
	mbIconInformation = 0x00000040
	mbSetForeground   = 0x00010000
	mbTopMost         = 0x00040000
	errAlreadyExists  = 183
)

// AcquireSingleInstance 创建命名互斥体；already=true 表示已有实例在运行。
// 返回的 handle 在进程退出前不要关闭。
func AcquireSingleInstance(name string) (handle uintptr, already bool) {
	p, err := syscall.UTF16PtrFromString(name)
	if err != nil {
		return 0, false
	}
	h, _, callErr := procCreateMutexW.Call(0, 0, uintptr(unsafe.Pointer(p)))
	if h == 0 {
		return 0, false
	}
	if errno, ok := callErr.(syscall.Errno); ok && uintptr(errno) == errAlreadyExists {
		return h, true
	}
	return h, false
}

// MessageBox 弹出原生提示框（GUI 构建下没有控制台，用它兜底报错）。
func MessageBox(title, text string, isErr bool) {
	t, _ := syscall.UTF16PtrFromString(text)
	c, _ := syscall.UTF16PtrFromString(title)
	flags := uintptr(mbOK | mbSetForeground | mbTopMost)
	if isErr {
		flags |= mbIconError
	} else {
		flags |= mbIconInformation
	}
	_, _, _ = procMessageBoxW.Call(0, uintptr(unsafe.Pointer(t)), uintptr(unsafe.Pointer(c)), flags)
}
