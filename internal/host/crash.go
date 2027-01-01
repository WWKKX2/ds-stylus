package host

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// RingBuffer 保留最近 N 行日志，崩溃时随现场一起落盘，便于离线复盘。

const ringLimit = 200

var ringBuf []string

// Ring 追加一行（超长截断），并维持环大小。
func Ring(line string) {
	if len(line) > 4000 {
		line = line[:4000] + "…"
	}
	ringBuf = append(ringBuf, line)
	if len(ringBuf) > ringLimit {
		ringBuf = ringBuf[len(ringBuf)-ringLimit:]
	}
}

// RingSnapshot 返回环内容的拷贝（只读）。
func RingSnapshot() []string {
	out := make([]string, len(ringBuf))
	copy(out, ringBuf)
	return out
}

// DumpCrash 出错时留一份可诊断的现场：kind 是类别（PANIC/FATAL/...），msg 是人可读的原因。
// 写到 exe 同级目录（比 %LOCALAPPDATA% 更方便直接从桌面抱走）。
func DumpCrash(kind, msg string) string {
	var b strings.Builder
	b.WriteString("DeepSeek Stylus 启动失败\n")
	b.WriteString(time.Now().Format("2006-01-02 15:04:05"))
	b.WriteString("  " + kind + "\n")
	b.WriteString(msg + "\n\n--- 事件 ---\n")
	for _, l := range ringBuf {
		b.WriteString(l + "\n")
	}
	self, _ := os.Executable()
	out := filepath.Join(filepath.Dir(self), "启动失败-请把此文件发给开发者.txt")
	_ = os.WriteFile(out, []byte(b.String()), 0o644)
	return out
}

// LogPlus 双写：host.log 走标准 log 包，这里保留最近 200 行给 DumpCrash 用。
func LogPlus(format string, args ...interface{}) {
	line := time.Now().Format("15:04:05.000 ") + fmt.Sprintf(format, args...)
	Ring(line)
}
