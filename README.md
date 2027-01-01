# DS Stylus（DeepSeek Stylus）

> [!IMPORTANT]
> **非官方工具**，与 DeepSeek 官方无任何关联。本项目仅把 DeepSeek 网页端封装为 Windows 桌面应用并叠加本地指标显示，不修改网页本身、不上传任何数据。使用风险自负，请遵守 DeepSeek 服务条款。

用 Go + WebView2 把 DeepSeek 网页端（`https://chat.deepseek.com/`）封装成 Windows 单文件 exe，并把指标插件直接内嵌进 exe（`go:embed`，页面脚本执行前注入）。**网页本身原样加载、不改写**，只额外叠加：

1. 一个仿 macOS 的无边框标题栏（红绿灯、圆角、8px 边缘缩放，页面整体下移 38px 不遮挡）——INK 皮肤平涂版
2. 一个指标状态条（默认停靠在输入框底部工具栏行），实时显示 TPS、TTFT、上下文占用、本轮输入/输出 token 等，并可展开明细面板——INK 平涂卡 + 发丝线
3. 一个 INK & ULTRAMARINE（墨与群青）皮肤：把 DeepSeek 网页端本身渲染成纸感刊物效果，双主题跟随 DeepSeek 深/浅切换

- 详细计划、指标口径、协议与架构：[docs/PLAN.md](./docs/PLAN.md)
- 当前状态、已验证结果、变更日志：[docs/STATUS.md](./docs/STATUS.md)

## 现况速览（2027-01-01）

| 项 | 现况 |
|---|---|
| 交付物 | `dist/DeepSeekStylus.exe`（2027-01-01 构建，含图标/版本信息/清单） |
| 版本号 | 内核指标 `metrics.core.js` VERSION `1.3.0`；Go 宿主 `internal/host/paths.go` Version `0.2.0` |
| 指标通道 | 主：`XMLHttpRequest` 拦截（真站走 XHR SSE，精确 token 来自 `usage_breakdown`）；兜底：DOM 观察 |
| INK 皮肤 | **新增**：覆盖 DeepSeek 页面背景/侧栏/消息气泡/输入框/代码块/表格/按钮/滚动条；双主题（暖纸 / 曜石）跟随 DeepSeek 主题切换；侧边栏默认展开（注入器自动检测折叠态并点击页面自带切换按钮）；发丝线 + 平涂 + 群青 `#2742F5`（深色 `#8B9BFF`）；纸感噪点 + 静态极淡径向晕染 |
| 真站验证 | 已通过：注入、停靠、端到端一轮指标（`source:"sse"`、精确输入/输出 token、TTFT、均值 TPS、上下文 890880 上限）、`metrics.jsonl` 落盘、明细面板展开 |
| 自动测试 | `node --test` 21 项全绿（内核 11 项、SSE/fetch 回放 6 项、XHR 回放与异常 4 项） |
| 未做 | 托盘图标、自动更新、macOS/Linux |

## 设计语言：INK & ULTRAMARINE（墨与群青）

与成绩报告项目同名风格：暖纸 `#F3F1EA` / 曜石 `#0A0A0D` 平涂底，`#17160F` / `#F4F2EA` 墨，全站**唯一**重音群青 `#2742F5`（深色 `#8B9BFF`）；发丝线 `rgba(23,22,15,.12)` / `rgba(244,242,234,.14)`，纸感噪点 + 静态极淡径向晕染；圆角三档（卡 20 / 控件 12 / 胶囊 999）；数字 `tabular-nums`，刊头 eyebrow 11px 大写字距。

皮肤 = 宿主注入器（`web/shells/skin.js`）+ 样式（`web/ui/skin.css`）：

- **双主题跟随 DeepSeek**：宿主先给 `<html>` 打 `data-ds-theme="light|dark"`，皮肤/标题栏/HUD 全部读它；切换 DeepSeek 主题时自动同步。
- **侧边栏默认展开**：宿主检测折叠态（侧栏宽度过窄）后自动点击页面自带切换按钮展开（`-debug` 模式 `host.log` 可见 `skin-sidebar` 记录）。
- 皮肤**只动视觉**，不拦截页面逻辑；HUD 用 Shadow DOM + `all: initial` 隔离，不受皮肤影响。
- 页面控制台执行 `__DSM__.diagnostics()` 可查看皮肤注入/主题/侧栏展开状态。

排障期间不建议常开 `-debug`（会把 SSE 原文连同回答正文写进本地 `host.log`）。

## 运行与构建

运行：双击 `dist\DeepSeekStylus.exe`。首次在窗口里登录一次 DeepSeek，登录态保存在本地 profile（`%LOCALAPPDATA%\DeepSeekStylus\profile`），之后免登录。

命令行参数：

| 参数 | 作用 |
|---|---|
| （无） | 正常模式：单实例、无右键菜单/DevTools，仅注入标题栏与指标 HUD |
| `-debug` | 开启 DevTools 与右键菜单，并在 `host.log` 写入详细诊断（`sse-meta`/`sse-raw`/`layout`/`hud-dock`） |
| `-url <地址>` | 指定初始打开地址（默认 `https://chat.deepseek.com/`） |
| `-version` | 打印版本后退出 |
| `-probe` | 需与 `-debug` 同用：启动后自动发送一条测试消息（用于端到端验证指标与停靠） |

开发构建与测试（仓库根目录）：

```bash
# 跑全部 JS 测试（21 项）
node --test

# 开发运行（go run 在部分受限沙箱里比直接双击 exe 更可靠）
go run ./cmd/host
go run ./cmd/host -debug -probe

# 手动构建单 exe
go build -trimpath -ldflags "-s -w -H=windowsgui" -o dist/DeepSeekStylus.exe ./cmd/host
```

完整发布构建（先测试 → 生成多尺寸图标 → goversioninfo 写资源 → 编译）：

```powershell
powershell -ExecutionPolicy Bypass -File build\build.ps1
```

HUD 交互：拖动状态条自由浮动（记忆位置）· 双击复位到输入框底部 · `Alt+M` 显隐 · `⌃` 展开/收起明细。

数据与日志（都在 `%LOCALAPPDATA%\DeepSeekStylus\`，不写注册表）：

- `profile\EBWebView\...`：WebView2 用户数据（登录 cookie、localStorage 等）
- `metrics.jsonl`：每轮结束一条 JSON（10 MB 滚动，保留 3 份历史 `metrics.1.jsonl` …）
- `host.log`：Go 宿主日志与页面注入诊断

## 项目内容地图

### 产品代码（打进 exe 的部分）

| 路径 | 行数 | 职责 |
|---|---|---|
| `cmd/host/main.go` | 149 | 入口：参数、日志、单实例互斥、WebView2 窗口、`__dsmWin` / `__dsmRecord` / `__dsmLog` 绑定、`Init` 注入 |
| `cmd/host/rsrc_windows_amd64.syso` | — | goversioninfo 产物：DeepSeek 图标组（ID 32512）+ 版本信息 + PerMonitorV2 清单 |
| `internal/host/bundle.go` | 71 | 读取 `web.FS`，按 `core → adapters → ui → shells` 拼注入包；`ConfigScript(debug, probe)` |
| `internal/host/frame.go` | 389 | macOS 无边框窗口：去原生标题栏、DWM/Region 圆角、最大化工作区、边缘命中、`GetForegroundWindow` 聚焦判定 |
| `internal/host/paths.go` | 39 | 数据目录/profile/日志/指标文件路径与版本常量 |
| `internal/host/store.go` | 71 | `Recorder`：校验 JSON 后追加 JSONL，10 MB 滚动保留 3 份 |
| `internal/host/win.go` | 53 | `CreateMutexW` 单实例、`MessageBoxW` 原生弹窗 |
| `web/embed.go` | 8 | `go:embed` 嵌入 `core/*.js adapters/*.js ui/*.js ui/*.css shells/*.js` |
| `web/core/metrics.core.js` | 494 | 纯逻辑指标内核（UMD，可 Node 单测）：状态机、估算器、实时/平均 TPS、usage 与上下文归一化 |
| `web/adapters/sse-hook.js` | 659 | XHR（主）/fetch/EventSource 拦截；新协议（`event:` 行 + 路径操作 + BATCH）与旧格式解析；上下文上限读取 |
| `web/adapters/dom-observer.js` | 245 | DOM 兜底：按整条助手消息容器观察增量，识别重渲染；上下文估算；调试布局探测 |
| `web/ui/titlebar.js` `titlebar.css` | 370 / 122 | macOS 标题栏 UI、页面下移 38px 与整屏层高度修正、边缘缩放/拖动转发、主题跟随 |
| `web/ui/hud.js` `hud.css` | 553 / 198 | Shadow DOM 状态条 + 明细面板；输入框底部工具栏停靠与宽度自适应；拖拽/双击复位 |
| `web/shells/host-inject.js` | 124 | 启动脚本：建 engine、装各模块、结束落盘上报、调试探针、`__DSM__.diagnostics()` |

### 构建、测试与文档

- `build/build.ps1`：一键发布构建脚本（`node --test` → icotool → goversioninfo → go build）
- `build/icotool/main.go`：单尺寸 ICO → 7 档多尺寸 ICO（区域平均缩放 + DIB/PNG）
- `build/icon/src.ico`、`deepseek.ico`、`preview-256.png`：应用图标素材（见“非官方”声明）
- `build/versioninfo.json`、`build/app.manifest`
- `test/core.test.js`（内核 11 项）、`test/sse.test.js`（fetch 回放 6 项）、`test/xhr.test.js`（XHR 回放与异常 4 项），共 21 项
- `test/fixtures/`：`sse-real.txt`（真站抓包完整回合 183 行）+ `sse-path.txt` / `sse-legacy.txt` / `sse-plain.txt`（旧格式兼容样本）
- `docs/PLAN.md`、`docs/STATUS.md`

### 参考素材（本地保留，不随仓库发布）

项目开始时收集的一批 Stylus 样式与动态模糊脚本（多为第三方作者的 MIT 作品）仅作为设计参考，**未内嵌进 exe，也不随本仓库发布**，只保留在本地 `reference-local/` 目录（已被 `.gitignore` 排除）。当前产品没有加载或打包其中任何内容；HUD 用 Shadow DOM + `all: initial` 隔离，页面样式不会影响 HUD。
