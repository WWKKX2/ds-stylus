// Package host 负责 Windows 宿主侧能力：路径、单实例、注入包组装、指标落盘与崩溃现场。
package host

import (
	"os"
	"path/filepath"
)

const (
	// Version 与 web/core/metrics.core.js 中的 VERSION 同步维护。
	Version = "0.2.0"
	AppName = "DeepSeekStylus"
)

// DataDir 返回 %LOCALAPPDATA%\DeepSeekStylus（不存在则创建）。
func DataDir() (string, error) {
	base := os.Getenv("LOCALAPPDATA")
	if base == "" {
		d, err := os.UserConfigDir()
		if err != nil {
			return "", err
		}
		base = d
	}
	dir := filepath.Join(base, AppName)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	return dir, nil
}

// ProfileDir 是 WebView2 的独立用户数据目录。
func ProfileDir(dataDir string) string { return filepath.Join(dataDir, "profile") }

// MetricsPath 是指标 JSONL 的落盘路径。
func MetricsPath(dataDir string) string { return filepath.Join(dataDir, "metrics.jsonl") }

// LogPath 是宿主自身的运行日志。
func LogPath(dataDir string) string { return filepath.Join(dataDir, "host.log") }
