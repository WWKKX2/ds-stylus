package host

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// Recorder 把每轮指标以 JSONL 追加落盘，超过阈值滚动，保留最近 keep 份。
type Recorder struct {
	mu       sync.Mutex
	path     string
	maxBytes int64
	keep     int
}

// NewRecorder 默认 10 MB 滚动、保留 3 份历史。
func NewRecorder(path string) *Recorder {
	return &Recorder{path: path, maxBytes: 10 << 20, keep: 3}
}

// Append 校验为单行 JSON 后写入；非法载荷直接拒绝。
func (r *Recorder) Append(payload string) error {
	payload = strings.TrimSpace(payload)
	if payload == "" || strings.ContainsAny(payload, "\r\n") {
		return errors.New("invalid metrics payload")
	}
	if !json.Valid([]byte(payload)) {
		return errors.New("metrics payload is not valid JSON")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if st, err := os.Stat(r.path); err == nil && st.Size()+int64(len(payload))+1 > r.maxBytes {
		r.rotate()
	}
	f, err := os.OpenFile(r.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.WriteString(payload + "\n")
	return err
}

// rotate 把 metrics.jsonl → metrics.1.jsonl → …，超出 keep 的删除。
func (r *Recorder) rotate() {
	ext := filepath.Ext(r.path)
	base := strings.TrimSuffix(r.path, ext)
	_ = os.Remove(base + "." + itoa(r.keep) + ext)
	for i := r.keep - 1; i >= 1; i-- {
		_ = os.Rename(base+"."+itoa(i)+ext, base+"."+itoa(i+1)+ext)
	}
	_ = os.Rename(r.path, base+".1"+ext)
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [8]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}
