# DS Stylus · 项目计划

> 用 Go 将 DeepSeek 网页端（chat.deepseek.com）封装为 Windows 本地应用，并把「指标 HUD」插件直接内嵌进 exe，在网页界面里实时显示 TPS、上下文占用、token 用量等指标。
>
> 文档版本：v1.2 · 2026-12-26 · 状态见 [STATUS.md](./STATUS.md) · 总览见 [README.md](../README.md)

## 1. 目标与范围

**做**
- Windows 单文件 exe（绿色免安装），双击打开即进入 chat.deepseek.com，登录态持久化
- 指标 HUD 以状态条形式停靠在输入框底部工具栏行（DeepThink/Search 与附件/发送按钮之间的空白区），随对话流式动态更新
- 指标：实时 TPS（1s 滑动窗口）+ 本轮均值、TTFT、上下文占用（已用/上限/百分比）、本轮输入/输出 token、会话累计、缓存命中（若可得）
- 插件（JS/CSS）全部通过 `go:embed` 打进 exe，运行时由 WebView2 在页面脚本执行前注入，**不需要**油猴脚本或浏览器扩展
- 指标每轮落盘 JSONL，便于事后统计

**不做（本期）**
- macOS / Linux
- 油猴脚本、MV3 扩展的分发壳（内核保持可移植，后续要做只需加薄壳）
- 修改网页逻辑、绕过任何限制、上传或同步用户数据

## 2. 技术选型

| 层 | 选择 | 说明 |
|---|---|---|
| 语言 / 版本 | Go 1.27（Windows amd64） | 纯 Go，无 CGO |
| 窗口内核 | `github.com/jchv/go-webview2` | 使用系统 Edge WebView2 运行时；`Init(js)` 在页面脚本执行前注入；`Bind` 提供 JS→Go 的 RPC；`DataPath` 指定独立 profile |
| 前端注入 | 原生 JS + CSS，无框架、无打包器 | 由 Go 启动时按顺序拼接为一段脚本注入 |
| 网络采集 | 在页面主世界 hook `XMLHttpRequest`（真实站点主通道）+ `window.fetch` / `EventSource`，对 SSE 响应做只读解析 | 不改请求；XHR 读 `responseText` 增量，fetch 用 `response.clone()` |
| DOM 采集 | `MutationObserver` 观察助手消息容器（`.ds-message` 中含 `.ds-markdown` 的那条） | SSE 拿不到时的兜底；SSE 正常时只做上下文估算，不计 token |
| 存储 | `%LOCALAPPDATA%\DeepSeekStylus\`（WebView2 profile + metrics.jsonl） | 不写注册表、不碰系统目录 |
| 测试 | `node --test`（内核单测 + SSE 样本回放） | 运行时不需要 Node |

### 2.1 为什么是 go-webview2 而不是 Wails / Electron
- 仅 Windows：WebView2 是系统自带内核，不需要自带 Chromium（Electron 包体 80–150 MB，本项目 10–12 MB）
- 注入点刚好够用：`Init` = `AddScriptToExecuteOnDocumentCreated`，时机早于任何页面脚本
- 纯 Go 无 CGO，交叉/本机构建只依赖 Go 工具链

### 2.2 已知限制
- 依赖系统 WebView2 运行时（Win11 自带，Win10 多数已随 Edge 安装）；缺失时启动弹窗提示并给出安装地址
- `go-webview2` 未暴露 `AdditionalBrowserArguments`，缓存上限参数本期无法透传，改为在宿主里提供 profile 清理入口（后续可 fork 补上）
- 托盘图标需要额外消息循环，本期不做；最小化到任务栏

### 2.3 macOS 风格标题栏（路线 A：Go 管窗口 + 页面画红绿灯）

- **Go 侧** `internal/host/frame.go`（约 330 行）：
  - 子类化 WndProc，`WM_NCCALCSIZE` 返回 0 去掉原生标题栏（只清 `WS_CAPTION`，保留 `WS_THICKFRAME` 等）
  - Win11 用 `DWMWA_WINDOW_CORNER_PREFERENCE = ROUND` 做真圆角 + 去 1px 系统描边；旧系统回退 `SetWindowRgn` 圆角区域；最大化时取消圆角
  - `WM_GETMINMAXINFO` 把最大化限制在显示器工作区；`WM_NCHITTEST`：标题栏空白区 `HTCAPTION`、红绿灯区 `HTCLIENT`、四边四角返回缩放命中码
  - 绑定 `__dsmWin(action)`：`min / zoom / close / drag / resize:<edge> / state`
- **页面侧** `web/ui/titlebar.js` + `titlebar.css`：
  - 只在 `window.chrome.webview` 存在且域名为 chat.deepseek.com 时注入，普通浏览器 / 导出页不生效
  - 红绿灯 12px、间距 8px、三色渐变 + 0.5px 内描边 + 顶部高光、整组 hover 淡入符号（× / − / 全屏双三角，最大化切换为向内双三角）、按下加深、窗口失焦统一变灰
  - 居中标题、毛玻璃条；页面内容整体下移 38px 让出标题栏：`html.dsm-tb body { transform: translateY(38px); height: calc(100vh - 38px) }`（真站布局是 `body > #root(高 0) > 绝对定位整屏层`，`padding-top` 推不动；body 变成包含块后所有定位层一起下移），再用 JS 把贴满视口的绝对/固定层高度改成 `calc(100vh - 38px)`（含嵌在绝对层里的 `position:fixed` 整屏层，并监听其 style 变化防被页面框架改回），不碰页面自身 DOM 结构
  - 标题栏与 HUD 都挂在 `<html>` 下（body 之外），不参与 body 平移；窗口缩放 / 最大化时自动重算
  - 主题跟随页面实际背景亮度（亮 / 暗自动切换）；边缘 8px 缩放与拖动由页面 `pointerdown` 转发给 Go
  - 说明：WebView2 子窗口覆盖整个客户区，鼠标命中测试到不了顶层窗口，所以拖动 / 缩放实际走 `ReleaseCapture + WM_NCLBUTTONDOWN(HTCAPTION / HT*)`；Go 侧 `WM_NCHITTEST` 作为非子窗口区域的补充

## 3. 总体架构

```
┌────────────────────────── DeepSeekStylus.exe（Go 宿主进程）──────────────────────────┐
│  main.go ── 单实例互斥 / 配置目录 / WebView2 窗口 / Bind("__dsmRecord") / Init(bundle) │
│  store.go ── 每轮指标追加 JSONL（10 MB 滚动，保留 3 份）                               │
│                                                                                        │
│  ┌──────────────── WebView2（msedgewebview2 进程组，独立 profile）────────────────┐   │
│  │  chat.deepseek.com 页面                                                        │   │
│  │   ├─ [内嵌注入] core/metrics.core.js    状态机 / 估算器 / TPS 窗口 / 上下文累计  │   │
│  │   ├─ [内嵌注入] adapters/sse-hook.js    XHR/fetch/EventSource → SSE 解析      │   │
│  │   ├─ [内嵌注入] adapters/dom-observer.js MutationObserver → 兜底增量文本        │   │
│  │   └─ [内嵌注入] ui/hud.js + hud.css     Shadow DOM 状态条 + 展开面板            │   │
│  └────────────────────────────────────────────────────────────────────────────────┘   │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

数据流：`XHR/fetch 拦截（或 DOM 兜底）` → 适配器 → `engine`（唯一事实来源）→ `change` 事件 → HUD 节流渲染；每轮结束 `endTurn` 时若存在 `window.__dsmRecord` 则把快照 POST 给 Go 写盘。

## 4. 指标口径

真实站点（2026-12 抓包确认）在流结束前会下发 `usage_breakdown`：`sections[].items[]` 里 `Input` / `Output` 的 `quantity` 是服务端精确 token 数（`"67 tokens"` / `"169 tokens"`，Output 含思考 token），`footer.progress` 是服务端算好的本轮上下文占用比例（0..1）。因此 token 与上下文都以服务端值为准，估算只用于流式过程中与兜底。

| 指标 | 定义 | 来源 |
|---|---|---|
| 状态 | `idle / waiting / streaming / done / aborted / error` | 状态机 |
| TPS（实时） | 最近 1000 ms 内新增输出 token ÷ 实际时间窗；窗口起点取 `max(now − 1s, 首 token 时刻)`，不足 300 ms 按 300 ms 计，避免起步/突发分片算出虚高值；无新 token 时随窗口滑动自然衰减到 0 | 增量时间戳队列 |
| TPS（均值） | 本轮输出 token ÷（最后增量时刻 − 首 token 时刻），不含 TTFT；结束后 HUD 保留显示本轮均值 | 同上 |
| TTFT | 请求发出时刻（XHR `send` / fetch 调用）→ 首个输出 token 到达的毫秒数 | 请求开始时刻 + 首增量 |
| 输出 token | 流式：按增量文本估算（HUD 标 `≈`）；结束时用 `usage_breakdown` 的 Output 精确值覆盖（含 THINK 思考 token） | SSE + 估算 |
| 输入 token | `usage_breakdown` 的 Input 精确值（subtitle 为 `Cache miss` 时记入 cache miss） | SSE |
| 上下文占用 | `usage_breakdown.footer.progress × 上下文上限`；上限从站点 `localStorage.__ds_remote_feature_store` 的 `normal_history_and_file_token_limit` / `r1_history_and_file_token_limit` 读取（实测 890 880），缺省 128 000；无 `usage_breakdown` 时退回 `response/accumulated_token_usage`（服务端上下文 token 数）或 DOM 估算 | SSE + 站点配置 |
| 会话累计 | 本次打开页面后各轮输出 token 之和 | engine |
| 缓存命中 | `usage_breakdown` 的 Input 项 subtitle 为 Cache hit 时取其 quantity；或 `usage.prompt_cache_hit_tokens` | SSE |

**重要语义**：`response/accumulated_token_usage`（实测 73/74）是**上下文已用 token**，不是输出 token；旧实现把它当输出计数是 TPS 失真的原因之一。

**token 估算器**：按 DeepSeek 官方口径，中日韩字符 ≈ 0.6 token/字，其余非空白字符 ≈ 0.3 token/字符，空白按 0.1；估算值在 HUD 上标 `≈`，收到服务端 usage 后去掉标记。

## 5. 采集通道

### 5.1 通道 A · SSE（主，精确）
- **真实传输（实测）**：站点用 `XMLHttpRequest` 发 `POST /api/v0/chat/completion`（另有 `regenerate` / `edit_message` / `continue` / `resume_stream`），`responseType` 为 text，边收边读 `xhr.responseText` 做增量解析；不是 fetch，也不是 EventSource
- hook 方式：包装 `window.XMLHttpRequest`（`open`/`send` + `progress`/`readystatechange`/`loadend`，按 `responseText` 长度差喂新分片），同时保留 fetch（`response.clone()` 流）与 EventSource 钩子；只拦截 `/api/v0/chat/(completion|regenerate|edit_message|continue|resume_stream|resume|branch)` 的 POST，不改请求、不影响页面
- 响应是带事件名的 SSE：`event: <name>` + `data: <json>`。事件名：`ready`、`delta`、`finish`、`close`、`title`、`hint`、`toast`、`update_chat_status`、`update_session`、`update_parent_message`、`update_file`、`debug`；首条 `delta` 无事件名
- `delta` 载荷是路径操作 `{p, o, v}`：`o ∈ SET | APPEND | BATCH`；缺省 `o`/`p` 继承上一条操作（首条 `SET`、路径空）。`BATCH` 的 `v` 是子操作数组，路径相对批路径拼接。路径以 `response/` 开头：
  - 首条 `SET` 整条消息：`{response:{message_id, role, status, fragments:[{type, content}], accumulated_token_usage, ...}}`
  - `response/fragments/-1/content` `APPEND` 逐字/逐词追加；`-1` 表示最后一个 fragment；`response/fragments` 的 `SET` 会重发完整片段数组（含 THINK 全文），解析器按已累计文本取差量，不重复计数
  - 只把 `RESPONSE` / `TEMPLATE_RESPONSE` / `THINK` 三种 fragment 计入输出；`SEARCH` / `TOOL_*` / `FILE` / `TIP` 不计
  - `response/accumulated_token_usage` → 上下文已用 token；`response/usage_breakdown` → 输入/输出精确 token + 上下文占用比例；`response/status` `FINISHED` 标记结束
  - `close` 事件后 `loadend` 收尾 `endTurn('done')`
- 真实样本已固化为 `test/fixtures/sse-real.txt`（一次完整的 DeepSeek 思考+回答回合，183 行），由 `test/sse.test.js`（fetch 路径）与 `test/xhr.test.js`（XHR 路径）回放验证；旧格式（路径式 `response/content`、旧版嵌套、纯字符串 `v`）仍兼容
- 调试：`-debug` 时把每次流的事件计数、路径统计、usage 与原始事件分块写入 `host.log`（`sse-meta` / `sse-raw`）

### 5.2 通道 B · DOM（兜底 + 无服务端数据时的上下文估算）
- `MutationObserver(documentElement, {subtree, childList, characterData})`，rAF 合并
- 观察单元是**整条助手消息容器**：`.ds-message` 中内含 `.ds-markdown` / `.ds-think-content` / `.ds-assistant-message-main-content` 的那条（用户与助手都是 `.ds-message`，用是否含 markdown 区分）；找不到时退回最后一个 `.ds-markdown`
- 思考(THINK) → 正文(RESPONSE) 切换发生在同一容器内，不会另起一轮；页面重渲染替换节点时按「消息数量未增 / 文本前缀关系」识别为同一消息，只续接文本差量
- 900 ms 无增长判定本轮结束；SSE 等待/流式期间以及收尾后 8 s 内的 DOM 变化只记录基线、不计 token、不切轮
- 上下文：累加助手消息容器 + 非助手 `.ds-message` 的文本估算；仅在服务端未给出上下文占用时生效（服务端值到达后，非生成状态下 DOM 估算不再覆盖）

## 6. HUD 设计（仿 DSH 状态条，停靠在输入框底部）

**默认位置**：输入框底部工具栏行——`DeepThink` / `Search` 开关右侧、附件与发送按钮左侧的空白区，与按钮同高（34 px），随输入框位置/窗口缩放自动重算（`getBoundingClientRect` 量出左右边界后绝对定位，不往 React 管理的节点里塞子元素）。实测 1280×820 窗口：工具栏行 `384,733,774×58`，HUD 落在 `left 604 / top 745 / width 456`。

- 可用宽度自适应：`< 520px` 隐藏均值（`w-md`）→ `< 400px` 再隐藏「上下文/本轮/TTFT」标签与百分比（`w-sm`）→ `< 320px` 再隐藏 TTFT 与上下文进度条（`w-xs`）；找不到输入框或空白不足时退回底部居中浮层（`bottom: 108px`）
- 交互：拖动状态条变为自由浮动并记忆位置；双击状态条复位回输入框底部；`Alt+M` 显隐；点击右侧 `⌃` 展开面板（面板向上弹出，560 px 宽，靠右对齐并在贴近左边缘时自动翻转）
- **收起态（单行，停靠时隐藏状态文字/迷你曲线/会话累计）**
```
● 生成中 │ TPS 48.6 均值 44.2 │ TTFT 0.82s │ 上下文 ▓▓▓░░ 47.3K/128K 37% │ 本轮 ↑1.2K ↓2.4K │ ⌃
```
- **展开态**：本轮 TPS 曲线（canvas，120 点，约 30 s）、输入/输出/缓存命中/来源（精确 or 估算）、本轮耗时、上一轮结果、自检信息（选择器命中、SSE 拦截/行数、版本号）

- 技术：`attachShadow({mode:'open'})` + 纯 CSS，`all: initial` 复位；不加载外部字体；与 Stylus 主题互不干扰；HUD 宿主挂在 `<html>` 下（body 之外），不随标题栏平移
- 配色：通过 `--dsm-*` 变量集中定义，默认跟随 `prefers-color-scheme`；数值用等宽字体
- 性能：`change` 事件 120 ms 节流更新文本，TPS 采样 250 ms，停靠位置 600 ms 巡检 + resize/scroll/body 变更 120 ms 防抖；不持有页面 DOM 引用

## 7. 目录结构

```
DS Stylus/
  README.md                   项目总览、运行/构建说明、内容地图、现况速览
  cmd/host/
    main.go                   入口：参数(-debug/-url/-version/-probe)、互斥、窗口、Bind、Init
    rsrc_windows_amd64.syso   goversioninfo 生成的资源（图标 32512、版本信息、清单）
  internal/host/
    bundle.go                 读取内嵌 FS 拼注入包 + ConfigScript(debug, probe)
    frame.go                  macOS 无边框/圆角/最大化/边缘命中/聚焦判定（Go 侧）
    paths.go                  数据目录、profile、metrics.jsonl、host.log 路径与 Version
    store.go                  Recorder：JSONL 追加，10 MB 滚动保留 3 份
    win.go                    CreateMutexW 单实例、MessageBoxW 原生提示
  web/
    embed.go                  go:embed core/adapters/ui/shells 下全部注入资源
    core/metrics.core.js      指标内核（UMD，Node 可单测），VERSION 1.2.0
    adapters/sse-hook.js      XHR（主）/fetch/EventSource 拦截与新旧协议解析、站点上下文上限读取
    adapters/dom-observer.js  DOM 兜底：助手整条消息增量、重渲染识别、上下文估算
    ui/titlebar.js + .css     macOS 红绿灯标题栏与 38px 页面下移、边缘缩放
    ui/hud.js + hud.css       指标状态条（停靠输入框底部工具栏）+ 向上弹出的明细面板
    shells/host-inject.js     启动脚本：装配 engine/适配器/标题栏/HUD，结束上报落盘
  test/
    core.test.js              内核单测（11 项）
    sse.test.js               fetch 回放测试（6 项，含真实协议样本）
    xhr.test.js               XHR 回放与中止/失败/非对话测试（4 项）
    fixtures/sse-real.txt     真站抓包完整回合样本（183 行，含 event 行、THINK/RESPONSE、usage_breakdown）
    fixtures/sse-path.txt sse-legacy.txt sse-plain.txt   旧格式兼容样本
  docs/
    PLAN.md                   本计划（目标、选型、协议、指标口径、HUD、打包）
    STATUS.md                 现况看板（里程碑、验证结果、已知未验证项、变更日志）
  build/
    build.ps1                 一键构建：node --test → icotool → goversioninfo → go build
    icotool/main.go           单尺寸 ICO → 多尺寸 ICO（7 档，区域平均缩放 + DIB/PNG）
    icon/src.ico              官方 favicon 原图（225×225）
    icon/deepseek.ico         7 档成品图标（16/24/32/48/64/128/256，256 为 PNG）
    icon/preview-256.png      图标预览图
    versioninfo.json          goversioninfo 配置（图标组 ID 32512、版本号、清单引用）
    app.manifest              PerMonitorV2 DPI 感知等 Windows 清单
  dist/
    DeepSeekStylus.exe        单文件产物（go:embed 内嵌全部注入脚本与样式）

  # 以下为根目录里的参考素材（Stylus 主题与动态模糊脚本，不编译、不内嵌、未集成）：
  Deepseek Elegence.css / Deepseek Light Elegant (No Blur).css
  DeepSeek Dark Purple Glassmorphism.css / Deepseek-Matugen-Pink.css
  deepseek_stylus_20260926_ad3745.txt   # Apple Elegant UserStyle 文本
  motion-blur-scroll.styl
  Deepseek Motion Blur Scroll.user.css + deepseek-motion-blur-scroll.user.js
  DeepSeek Web 动态模糊滚动效果.user.css                  # scroll-timeline 纯 CSS 版
  deepseek-motionblur.user.css + deepseek-motionblur.user.js + deepseek-motionblur.README.md
  CSS MotionBlur (Webkit) (9_25_2026 11：31：24 PM).html  # CodePen 原型存档
```

### 参考素材与产品的关系
- 这些 Stylus `.css` / `.user.css` / `.styl` / `.user.js` 文件是前期收集的 DeepSeek 主题与动态模糊效果资料，属于「以后可选做界面美化」的素材库，**不属于当前注入 bundle**（`internal/host/bundle.go` 只拼 `web/` 下文件）
- HUD 用 Shadow DOM + `:host { all: initial }` 隔离：即使以后给页面注入这些主题，HUD 的字体、颜色、圆角、尺寸也不会被覆盖；反过来 HUD 也不会去改页面配色
- 若后续要把主题做进产品，合理位置是新增 `web/themes/*.css`（纳入 `web/embed.go` 的 `go:embed`）→ `BuildBundle` 以 `<style>` 注入页面（不放进 Shadow DOM），并提供开关。注意：Stylus 的 `@preprocessor stylus` / `@var` 滑块语法不能原样给浏览器用，需要先编译成纯 CSS；`.user.js` 动态模糊脚本需要与样式配对并在 `chat.deepseek.com` 域内启用（叠加 `filter` 模糊与 `MutationObserver` 会带来额外性能开销，需实测）

## 8. 打包方式

```powershell
# 开发运行
go run ./cmd/host --debug
go run ./cmd/host --debug --probe   # 额外自动发送一条测试消息（验证拦截/指标/停靠）
go run ./cmd/host

# 完整发布构建：运行 PowerShell 脚本 build/build.ps1
#   脚本路径：build\build.ps1（在仓库根目录执行；脚本内自动 cd 到仓库根目录）
# 脚本步骤：1) node --test（自动发现全部 *.test.js） 2) go run ./build/icotool 生成 7 档 deepseek.ico
#           3) goversioninfo 写 cmd/host/rsrc_windows_amd64.syso（需已 go install goversioninfo）
#           4) go build -trimpath -ldflags "-s -w -H=windowsgui" -o dist\DeepSeekStylus.exe .\cmd\host

# 手动最小构建（沿用已有 syso 图标资源，不跑测试/图标重生成）
go build -trimpath -ldflags "-s -w -H=windowsgui" -o dist/DeepSeekStylus.exe ./cmd/host
```

- 资源：`web/embed.go` 用 `go:embed` 打包 core / adapters / ui / shells；启动时按 `core → adapters → ui → shells` 顺序拼成一个字符串交给 `Init`
- 图标与版本信息：`build/icon/src.ico`（取自 deepseek.com 官方 favicon，225×225 DIB）经 `build/icotool` 重采样为 7 档尺寸（16/24/32/48/64/128/256，256 为 PNG 压缩）的 `build/icon/deepseek.ico`；再由 `goversioninfo` 写入 `cmd/host/rsrc_windows_amd64.syso`（图标组 ID 32512 + 版本信息 + PerMonitorV2 清单）。窗口 `IconId: 32512` 使标题栏/任务栏/Alt-Tab 与资源管理器都显示 DeepSeek 鲸鱼图标
- 版本号现状：Go 宿主 `internal/host/paths.go` 的 `Version = "0.1.0"`，前端指标内核 `metrics.core.js` 的 `VERSION = '1.2.0'`，两者独立维护（后续可对齐）
- 数据目录：`%LOCALAPPDATA%\DeepSeekStylus\`，下分 `profile\`（WebView2 用户数据，登录态在此）、`metrics.jsonl`（每轮指标，10 MB × 4 份滚动）、`host.log`
- 单实例：`CreateMutexW("Local\\DeepSeekStylus.SingleInstance")`，已存在则弹提示并退出
- 运行时检测：`webview2.NewWithOptions` 返回 nil 时弹 MessageBox 指引安装 Evergreen Runtime，退出码 2

## 9. 资源占用预估（M4 实测校准）

| 项 | 预估 |
|---|---|
| exe | **实测 3.55 MiB（3,719,168 B）**，含 Go 宿主、内嵌 WebView2Loader、图标/清单资源与全部注入脚本（原预估 10–12 MB 偏高） |
| 宿主进程内存 | 15–25 MB |
| WebView2 进程组 | 首页 120–180 MB；普通对话 150–260 MB；超长对话 300–450 MB |
| 注入脚本增量 | < 8 MB（通常 3–5 MB） |
| 合计内存 | 典型 180–300 MB，峰值 < 500 MB |
| CPU | 空闲 ~0%；生成中单核 0.3–1% |
| 冷启动 | 1.5–3 s（首次建 profile +1–2 s） |
| profile 磁盘 | 首次 40–80 MB，长期 150–250 MB |
| 指标日志 | 每轮 ~300 B，10 MB 滚动 × 3 份 |

## 10. 里程碑与验收

| 阶段 | 内容 | 验收标准 |
|---|---|---|
| M0 侦察 | 确认接口与 DOM 约定，准备 SSE 样本 | 完成 `docs/STATUS.md` 侦察记录；样本入 `test/fixtures` |
| M1 内核 | `metrics.core.js` + 单测 | `node --test` 全绿；样本回放数字稳定 |
| M2 HUD | 状态条 + 展开面板 + 样式隔离 | 演示页流式输出时 TPS/上下文/token 实时刷新，停止/重发不串状态 |
| M3 宿主 | 窗口、profile、注入、单实例、JSONL 落盘 | 双击 exe 进站；每轮指标写入 `metrics.jsonl` |
| M4 打包 | 单 exe、图标/清单、检测、实测 | `dist/DeepSeekStylus.exe` 在干净目录可运行；实测数据回填第 9 节 |

## 11. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| 网页端 SSE 格式随版本变化 | 拿不到精确 usage | 宽容提取 + 环形缓冲自检；降级 DOM 估算，HUD 标注 `≈` |
| 网页端不下发 usage | 无精确 token | 估算 + 校准系数；TPS 与上下文条不受影响 |
| 前端改版、类名混淆 | 上下文统计失效 | 选择器集中配置（`__DSM_CONFIG__`）；自检面板显示命中数；优先 `data-testid`/角色 |
| 长对话 DOM 很大 | MutationObserver 开销 | rAF 合并 + 只读末尾节点 + 上下文 1 s 防抖重算 |
| WebView2 运行时缺失 | 无法启动 | 启动检测 + 弹窗引导 |
| 账号/隐私 | — | 不读取、不落盘 cookie 与消息正文；日志只记数字与时间戳 |

## 12. 使用方式

1. 运行 `dist\DeepSeekStylus.exe`，首次进入 chat.deepseek.com 手动登录（登录态保存在本地 profile，之后免登录）
2. 正常对话，输入框底部工具栏（DeepThink/Search 与附件/发送之间）出现状态条；`Alt+M` 显隐，点击 `⌃` 展开曲线与明细，拖动可自由浮动、双击复位
3. 每轮结束指标追加到 `%LOCALAPPDATA%\DeepSeekStylus\metrics.jsonl`，可用 Excel / pandas 直接读
4. 排障：`--debug` 开开发者工具；`%LOCALAPPDATA%\DeepSeekStylus\host.log` 有启动自检与注入日志
