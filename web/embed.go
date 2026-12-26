// Package web 把注入脚本与样式嵌进二进制。
package web

import "embed"

// FS 包含全部前端注入资源；路径与仓库 web/ 下一致。
//
//go:embed core/*.js adapters/*.js ui/*.js ui/*.css shells/*.js
var FS embed.FS
