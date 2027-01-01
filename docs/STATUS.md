# DS Stylus · 状态看板

> 更新于 2026-12-26（v1.2.0）。计划与口径见 [PLAN.md](./PLAN.md)。

## 定位（再次确认）

- exe 直接加载真实的 `https://chat.deepseek.com/`，**网页端不做任何改写**，不复制、不重写页面
- 唯一的改动是在页面脚本执行前注入一段脚本，往页面里挂一个 Shadow DOM 的 HUD 浮层，用来显示指标
- 之前用于离线验证的本地模拟页已删除，产品代码里没有任何模拟站点的东西

## 项目现况总览（2026-12-26 13:00）

- **交付物**：`dist/DeepSeekStylus.exe`，3,719,168 字节（3.55 MiB），2026-12-26 11:43 用 `go build -trimpath -ldflags "-s -w -H=windowsgui"` 构建，含 DeepSeek 鲸鱼图标（7 档，IconId 32512）、版本信息、PerMonitorV2 清单，内嵌全部注入脚本与样式。
- **版本号**：前端指标内核 `web/core/metrics.core.js` VERSION `1.2.0`；Go 宿主 `internal/host/paths.go` Version `0.1.0`（两者尚未对齐）。
- **产品形态**：单 exe 直接加载真实 `https://chat.deepseek.com/`，只注入三块东西：① 指标内核与 SSE/DOM 适配器 ② macOS 风格标题栏（页面整体下移 38px，不遮挡）③ 指标状态条（默认停靠输入框底部工具栏行 + 向上弹出明细面板）。不修改网页业务逻辑、不拦截或篡改请求内容、不上传任何数据。
- **代码规模**（不含参考素材）：Go 约 1,000 行（`main.go` 149 + `internal/host` 757 + `build/icotool`），注入前端 JS/CSS 约 2,940 行（内核 494、SSE 适配 659、DOM 适配 245、HUD 553+198、标题栏 370+122、启动脚本 124），JS 测试约 490 行（21 个用例）。逐文件行数与职责见 [README.md](../README.md)。
- **测试与构建状态**：`node --test` 21/21 通过（core 11、sse 6、xhr 4）；`go vet ./...` 通过。`build/build.ps1` 的测试步骤已从只跑 core+sse 改为 `node --test`（覆盖全部测试文件）。
- **版本控制**：目录当前**不是 git 仓库**（无 `.git`），靠文件备份与本文档变更日志追踪历史。
- **根目录参考素材（未集成）**：一批 Stylus 主题（Elegence、Light Elegant、Dark Purple Glassmorphism、Matugen-Pink、Apple Elegant）和动态模糊滚动脚本（`.user.css` + `.user.js` 配对两套、纯 CSS `scroll-timeline` 版一套、`.styl` 源码、CodePen 存档 HTML）。它们是参考资料，**不参与 `go:embed`、不会被打包或注入**；逐个说明见 [README.md](../README.md) 与 [PLAN.md](./PLAN.md) §7。

## 里程碑

| 阶段 | 状态 | 产出 | 备注 |
|---|---|---|---|
| M0 侦察 | 部分完成 | 本文档 §侦察记录 | 真实站点登录态抓包待首次使用后确认；解析器已按多版本格式做宽容提取 |
| M1 内核 | 完成 | `web/core/metrics.core.js` | `node --test` 21 项全绿（core / sse / xhr） |
| M2 HUD | 完成（真站联调通过） | `web/ui/hud.js`、`hud.css`、`web/adapters/*` | 停靠在输入框底部工具栏行（自适应宽度）+ 展开面板（向上）+ 拖拽/双击复位 + Alt+M；样式隔离 |
| M3 宿主 | 完成 | `cmd/host/main.go`、`internal/host/*` | WebView2 窗口、独立 profile、注入、单实例、JSONL 落盘、`--debug` |
| M4 打包 | 完成 | `dist/DeepSeekStylus.exe` | 3.7 MB 单文件；Go 构建、注入自检、真站端到端冒烟均已通过 |
| M5 标题栏 | 完成 | `internal/host/frame.go`、`web/ui/titlebar.*` | macOS 风格无边框窗口 + 红绿灯；页面整体下移 38px，真站实测无遮挡 |
| M6 指标准确性 + 停靠 | 完成 | `web/adapters/sse-hook.js`、`dom-observer.js`、`metrics.core.js`、`ui/hud.*` | XHR 真实 SSE 协议解析；token/上下文取服务端精确值；TPS 口径修正；HUD 停靠输入框底部；真站实测通过 |
| M7 INK 皮肤重写 | 完成（待本机验收视觉） | `web/ui/skin.css`、`web/shells/skin.js`、`web/ui/hud.*`、`web/ui/titlebar.*`、`internal/host/crash.go` | 皮肤覆盖全站 + HUD 重写 INK 平涂卡 + 标题栏 INK 平涂；宿主对齐 grade-report-tool 写法（Ring/崩溃现场）；侧边栏默认展开；双主题跟随 DeepSeek |

## 环境

- Go 1.27.5 windows/amd64，GOPROXY=`https://goproxy.cn,direct`
- Node v22.23.4（仅单测用）
- 系统 WebView2 运行时：已安装 159.0.4402.78

## 侦察记录（M0 / M6 真站抓包）

### 真实传输与协议（2026-12-26 真站抓包 + 源码 `main.e6c5aea396.js` 确认）
- 站点用 **`XMLHttpRequest`** 发 `POST /api/v0/chat/completion`（`responseType` text），边收边读 `xhr.responseText` 做增量解析；不是 fetch，也不是 EventSource。旧版只 hook fetch/EventSource 导致真站一直没拦到流，只能落到 DOM 估算
- 响应为 `text/event-stream`，带事件名：`event: ready` / `delta` / `finish` / `close` / `title` / `hint` / `toast` / `update_chat_status` / `update_session` 等；首条 `delta` 无事件名
- `delta` 载荷是路径操作 `{p, o, v}`，`o ∈ SET | APPEND | BATCH`，缺省 `o`/`p` 继承上一条；`BATCH` 展开为带前缀的子路径操作。路径以 `response/` 开头：`response/fragments/-1/content`（`-1` = 最后一个片段）、`response/fragments`（整表 SET，会重发 THINK 全文）、`response/status`、`response/accumulated_token_usage`、`response/usage_breakdown` 等
- fragment 类型：`THINK`（思考）、`RESPONSE` / `TEMPLATE_RESPONSE`（正文）、`SEARCH` / `TOOL_*` / `FILE` / `TIP`（不计输出）
- 流末尾 `BATCH` 里带：`accumulated_token_usage`（实测 73/74，**上下文已用 token**，不是输出）、`quasi_status: FINISHED`、`usage_breakdown`：
  - `sections[].items[]`：`Input / Cache miss / "67 tokens"`、`Output / "169 tokens"`（Output 含思考 token，为服务端精确值）
  - `footer.progress`：本轮上下文占用比例（0..1），站点自己按 `100 × progress` 显示百分比
- 上下文上限在 `localStorage.__ds_remote_feature_store` 的 `normal_history_and_file_token_limit` / `r1_history_and_file_token_limit`（实测 890 880）；`progress × 890880 ≈ 64`，与 Input 67 tokens 量级一致
- 完整样本已保存为 `test/fixtures/sse-real.txt`（183 行）

### DOM 结构（真站 1280×820 实测）
- 输入框：`TEXTAREA._27c9245…` → `DIV._24fad49` → composer `DIV._020ab5b[384,673,774,118]`；底部工具栏行 `DIV.ec4f5d61[384,733,774,58]` 内含左侧 `DIV._58b31c9`（`.ds-toggle-button` DeepThink 106px、Search 84px）与右侧 `DIV.bf38813a[1068,745,78,34]`（附件 + `.ds-button--primary` 发送）
- 消息：用户与助手都是 `DIV.ds-message._63c77b1`；助手消息内含 `.ds-markdown`（正文 `.ds-markdown.ds-assistant-message-main-content`，思考区 `.ds-think-content` 内的 `.ds-markdown`）；思考完成会折叠为 `Thought for N seconds`，思考→正文切换在同一 `.ds-message` 内
- 页面用虚拟列表（`DIV.ds-virtual-list…`）渲染消息，节点可能被 React 重渲染替换

### 自检入口
- `%LOCALAPPDATA%\DeepSeekStylus\host.log`：每次启动会有一行 `[page] {"event":"boot",...,"hud":true,"sse":true}`，说明注入成功；`-debug` 额外输出 `sse-meta` / `sse-raw` / `layout` / `hud-dock`
- 页面控制台（`--debug` 可开 DevTools）执行 `__DSM__.diagnostics()`：选择器命中数、SSE 拦截次数、最近原始行、当前快照

## 已做的验证

- 内核/适配器单测 21/21：`node --test test/core.test.js test/sse.test.js test/xhr.test.js` —— 估算器、格式化、模型表、TTFT/TPS/均值、usage 回填、`usage_breakdown` 归一化、上下文 progress 不被 DOM 覆盖、SSE 覆盖 DOM 估算、收尾尾巴保护、中止/出错/采样、真实协议回放（fetch 与 XHR 两条路径）、XHR 非对话接口不拦截/中止/失败
- 真站端到端（`go run ./cmd/host -debug -probe`，自动发送「用一句话介绍杭州，10个字以内」）：
  - `host.log`：`boot v1.2.0`、`hud-dock docked:true left:604 top:745 width:456 cls:w-md row:[384,733,774,58]`、`sse-meta reason:done lines:163/221`、`sse-raw` 含完整真实协议
  - `metrics.jsonl`：`source:"sse"`, `outExact:true`, `outTokens:155`（与 usage_breakdown Output 155 tokens 一致）, `inTokens:67`, `inExact:true`, `ttftMs:256`, `elapsedMs:1819`, `avgTps:107.4`, `ctxUsed:65`, `ctxLimit:890880`, `turns:1`；生成结束后再等 10 s+ 无多余 DOM 轮次记录（修复前每 ~2 s 会多出一条 `source:"dom"` 假轮次）
  - 截图确认：状态条嵌在输入框底部工具栏行，DeepThink/Search 与附件/发送按钮之间，无遮挡无换行；数值 `TPS 107.4 · TTFT 256ms · 上下文 65/891K · 本轮 ↑67 ↓155`；点击 `⌃` 后明细面板在状态条上方弹出（曲线峰值 111.3、输入 67 精确、输出 155 精确、来源 SSE 精确、耗时 1.82s、上一轮 155 tok · 107.4 tps）
- 标题栏下移（真站实测）：`shift applied:2 vh:820 bodyH:782 targets: DIV.cb86951c:absolute | DIV._4cbcd96:fixed`，整屏容器 rect 为 `(0, 38, 1280, 782)`
- 窗口移动/缩放时 `hud-dock` 跟随输入框重新计算（日志中 row 从 `[384,733,774,58]` 变为 `[544,773,774,58]` 时 HUD 同步位移）

## 未验证项与已知限制

1. **只实测了首轮 `completion`**：`regenerate` / `edit_message` / `continue` / `resume_stream` 已在 URL 白名单内（逻辑上会新开一轮、各自累计），但未在真站逐一点击验证；「重新生成」时 `fragments` 整表 SET 差量逻辑已做单测，真站表现待观察。
2. **未覆盖的场景**：关闭 DeepThink 纯回答、`Search` 联网搜索开启（出现 SEARCH fragment，不计输出）时的指标；`model_type` 非 `default` 时的模型标签与 `r1_` 上限 key 选择。
3. **交互手势未做自动化回放**：拖动状态条自由浮动、双击复位、Alt+M 已写实现且逻辑简单；真站自动验证覆盖了默认停靠、跟随输入框移动（row 变化→HUD 位移日志）、点击 `⌃` 展开面板。
4. **沙箱与本机双击差异**：在 agent 沙箱里直接运行 `dist\DeepSeekStylus.exe` 会返回 exit 5（环境限制），验证一直用 `go run ./cmd/host`；本机双击 exe 的最终效果请直接双击确认一次。
5. **长会话性能未实测**：超长对话下 `computeContext` 的全量 DOM 文本估算（节流 700ms）开销未压测；SSE 正常拦截时 DOM 估算只用于无服务端值时的上下文参考。
6. **隐私注意**：正常模式只把指标数字写进 `metrics.jsonl`（另含会话 URL）；`-debug` 模式会把原始 SSE 事件（**包含模型回答正文**）分块写进本地 `host.log`（`sse-raw`），排障完建议关闭 `-debug` 或清理该日志。
7. **遗留小项**：Go 宿主版本 `0.2.0` 与前端内核版本 `1.3.0` 不一致（未强制对齐）；`internal/host/paths.go` 顶部注释还残留「演示服务」字样（演示页早已删除，仅注释）；`-debug` 模式 `host.log` 含原始 SSE 正文，排障完建议清理。

## 变更日志

- 2026-12-26 立项：PLAN.md v1.0
- 2026-12-26 M1–M4：内核 + 适配器 + HUD + Go 宿主 + 单 exe
- 2026-12-26 纠正范围：删除本地模拟页与 `--demo`，产品只保留「原样加载真实网页 + 注入 HUD」
- 2026-12-26 M5：Go 侧无边框/圆角/命中测试（frame.go）+ 页面侧 macOS 红绿灯标题栏；真站注入自检通过，标题栏视觉待你本地双击 exe 验收
- 2026-12-26 图标：exe 资源图标 / 窗口与任务栏图标换为 DeepSeek 鲸鱼（7 档尺寸，IconId 32512），同时写入版本信息与 PerMonitorV2 清单；exe 3.5 MB
- 2026-12-26 修复：① 标题栏顶部 8px 缩放热区（标题栏自身 `cursor:default` 盖住了缩放光标；标题栏 pointerdown 先判边缘再走拖动）② 聚焦判定改为 Go 侧 `GetForegroundWindow` 轮询（300ms），不再依赖页面 blur/focus ③ 红绿灯点击后即时回写状态串 ④ 初始窗口尺寸按主屏收敛
- 2026-12-26 修复标题栏遮挡页面顶部：改为给 `body` 加 `translateY(38px)` + `height: calc(100vh - 38px)`，并自动把贴满视口的绝对/固定定位容器（真站 `DIV.cb86951c` 绝对层、`DIV._4cbcd96` 固定层）高度压到 `calc(100vh - 38px)`；标题栏与 HUD 挂到 `<html>` 下不随 body 平移。真站日志：`shift applied:2 vh:820 bodyH:782 targets: DIV.cb86951c:absolute | DIV._4cbcd96:fixed`，整屏容器 rect `0,38,1280,782`，截图确认侧栏 logo 与底部输入框完整可见
- 2026-12-26 HUD：双击状态条复位默认位置（清除已保存的拖拽位置）；旧位置记忆清理后默认停靠 `bottom:108px` 居中
- 2026-12-26 M6 指标准确性：发现真站走 XHR + `event:` 行 + 路径操作协议，旧 hook 从未拦到流（真站记录全是 `source:"dom"`、`outExact:false`）。重写 `sse-hook.js`：XHR 钩子（progress/readystatechange/loadend 增量读 `responseText`）+ 新协议解析（BATCH/继承/SET fragments 差量/THINK+RESPONSE 计输出）+ `usage_breakdown` 解析（Input/Output 精确 token、`footer.progress` 上下文比例）+ 站点上下文上限读取（890880）；`accumulated_token_usage` 改为上下文语义；`metrics.core.js` v1.2.0 修正实时/平均 TPS 口径（窗口起点取首 token、最短 300ms、均值不含 TTFT、结束后保留均值），上下文服务端值优先；新增 `test/fixtures/sse-real.txt` 与 `test/xhr.test.js`，单测 21 项全绿
- 2026-12-26 M6 停靠：HUD 默认停靠在输入框底部工具栏行（DeepThink/Search 与附件/发送之间，34px 同高，宽度自适应 w-md/w-sm/w-xs），面板改为向上弹出；拖动→自由浮动、双击→复位回停靠位；找不到输入框/空白不足时退回底部居中浮层；真站截图验证通过
- 2026-12-26 M6 修复：DOM 兜底按整条助手 `.ds-message` 分段（THINK→RESPONSE 不切轮），React 重渲染替换节点时按文本前缀/消息数识别同一消息续接差量，SSE 流期间与收尾 8s 内不计 token；修复前每 ~2s 会多出 `source:"dom"` 假轮次；新增 `-debug -probe` 自动发送测试消息用于端到端验证；重新打包 `dist/DeepSeekStylus.exe`（3.7 MB）
- 2027-01-01 M7 INK & ULTRAMARINE 重写：皮肤体系（纸感/曜石双主题，群青 `#2742F5`/`#8B9BFF` 唯一重音，发丝线 + 平涂 + 纸感噪点 + 静态极淡径向晕染）注入 `chat.deepseek.com`；HUD 结构重写为 INK 平涂卡（无毛玻璃）+ 发丝线面板；标题栏换 INK 平涂并去毛玻璃；双主题跟随 DeepSeek（`<html data-ds-theme>` 单一权威，skin.js 负责写入与监测）；**侧边栏默认展开**（折叠态自动点击页面自带切换按钮）；宿主对齐 grade-report-tool 写法：环形日志 200 行 + 崩溃现场文件 `启动失败-请把此文件发给开发者.txt`；Go 0.2.0 / 内核 1.3.0；`node --test` 21/21 通过
