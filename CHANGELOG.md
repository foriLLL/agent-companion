# Changelog

本项目遵循 [Semantic Versioning](https://semver.org/)。

## Unreleased

- 新增第三个宿主 T3 Code（预览，macOS / Windows）：与 Codex、Antigravity 走同一条桌面宿主链路——后台 agent 经原生助手监听 T3 Code 启动，刚打开且未带调试参数的实例在安全条件下温和退出、以 loopback 随机端口重开并注入，也可以随时 `agent-companion t3code [--restart]` 带调试端口打开（`AGENT_COMPANION_T3_CODE=0` 关闭，`AGENT_COMPANION_T3_CODE_APP` 指定应用路径）。任务看板只读 T3 Code 的本机库（`~/.t3/userdata/statev2.sqlite`，绝不读 `secrets/`、绝不写库）：会话状态、计划、子代理、侧栏定位与 `⌥Tab` 切换、新会话自动加入（子代理与侧边分支不算），远端环境的会话如实标记不可用；额度卡读 T3 Code 里各 Provider（Codex、Antigravity、Claude…）已授权的额度。
- T3 Code 的任务看板 Trace 支持 Token 与输出速度（TPS），口径与 Codex / Antigravity 一致：已结束回合的输出 / 推理 token 以 T3 自己记录的回合用量为准（随 Trace 同一批只读 SQL 取回，零额外 I/O）；进行中回合的实时用量与每次响应的速度读 Provider 原生日志——Codex 的 rollout（`~/.codex/sessions/` 与 `archived_sessions/`）、Claude 的项目日志（配置目录按 T3 实例的 `homePath` → `CLAUDE_CONFIG_DIR` → `~/.claude` 发现，多实例与影子目录都认）。日志按「路径 + 文件身份 + 偏移」增量读取（假定日志只在末尾追加）：文件身份没变时零读取；变长时先核对文件开头与上次读到位置之前各 64 字节的锚点，再只读新增字节；首次读取、轮转、截断、原地改写或一次追加超过 16MB 时丢掉旧状态，只重读最后 8MB 的尾部窗口（覆盖不到的更早回合总量显示「—」）。文件数、单行、追加量与记录条数都有上限，超过单行上限且可能带用量的行跳过时记为覆盖缺口，受影响回合的实时总量显示「—」而不是残缺值；畸形、截断、轮转的日志降级而不报错。同一 run 的多次 attempt 换了 Provider 时按各自会话与回合起止分别取用量，同一会话的相邻回合按真实起止划分记录；Antigravity 的步骤在私有库里，进行中回合显示「—」。模型段改为从上一个事件算起，只发起工具调用的响应补「准备…」段，速度不再被高估；悬停中的 Trace 随日志追加实时刷新。顺带修正 Codex 宿主里重复写入的 token 记录被重复计入。
- 架构重构为「统一 Core + 宿主适配器」：`src/core/` 是只依赖 `node:` 内置模块的平台底座（能力词汇、宿主契约与注册表、`Map<hostId, HostRuntime>` 生命周期、按宿主隔离的运行状态、跨进程文件锁、任务看板与 Card Action 协议），`src/adapters/<宿主>/` 只放各宿主自己的页面适配、会话数据源与进程控制，宿主之间不互相 import（共用代码在 `shared/`，有测试守边界）。三个桌面宿主共用一套 `DesktopSnapshot`、自动重开状态机与监管器；会话数据源统一为 SessionSource v2（增量索引、`readMany` / `list` / `subscribe`，分级 stat 轮询 + 目录事件，库没变时零 SQL）；注入产物按宿主压缩构建，只带当前宿主的适配器，非首屏卡片与 HLS 按需加载。
- 新增轻量看板控制面 `agent-companion board hosts|list|get|sessions|add|rename|archive|unarchive|remove|restore|group|color|read|close|pin … [--host <宿主>] [--json]`（`--describe` 输出全部动作的参数 Schema，写操作可加 `--if-revision` 防并发覆盖） 与通用卡片动作命令 `agent-companion action <卡片> <动作> …`：一次执行一次退出，读操作不写盘、不启动或注入宿主，输出经严格白名单（不含推理原文、命令参数、路径或 token），错误按错误码脱敏；看板写操作经跨进程事务存储（v2，v1 自动迁移）与唯一业务入口 TaskBoardController，页面、CLI 与 Agent 看到同一份看板。
- 新增 Skill 安装器 `agent-companion skills status|install|sync|uninstall`：随包分发独立的 `task-board` Agent Skill（只教 Agent 调用 `agent-companion board … --json`），按宿主解析目标目录（Codex 与 Antigravity 共用 `~/.agents/skills`，T3 Code 按已启用的 Provider：Codex Driver 用 `~/.agents/skills`、Claude Driver 用该实例的配置目录），按真实路径去重、清单记录 owner 与内容哈希，用户改过的文件不覆盖，拒绝写穿 / 删穿符号链接，批量操作失败逐目标回滚。
- Card API v2：卡片按 `capabilities` / `optionalCapabilities` 声明页面能力、按 `serviceCapabilities` / `optionalServiceCapabilities` 声明后台接口（`sessions` / `board` / `planHint` / `quota` / `hostControl` / `mediaIntercept`），宿主不支持必需能力时卡片不出现，后台 RPC 按声明授权；manifest 可带 `titles` / `hasSettings` 等轻量元数据，卡片可按 Card Action Schema 向 Agent 暴露动作。v1 卡片照常运行。
- 统一额度数据模型 `QuotaSnapshot`：三个宿主的额度卡片读同一种快照（每个 Provider 的状态 ok / unavailable / denied / error、计划名、各窗口的剩余百分比与重置时间），读取节奏统一（缓存 5 分钟、手动刷新至少间隔 60 秒），宿主描述符用 `quota.source`（`backend` / `renderer` / `hybrid`）声明来源，未授权、找不到来源、读取失败都如实降级并冷却，缓存按身份隔离。
- 修复 T3 Code 额度卡只读得到 Codex、Antigravity 显示「这个 Provider 的额度来源还没有接入」：T3 Code 的额度来源改为 hybrid——页面优先读 T3 Code 自己维护的各 Provider 额度（serverConfig 的 `providers[].usageLimits`，T3 Code 的「用量」页用的就是它），Codex、Antigravity 以及以后在 T3 Code 里 `usageAccess: "allowed"` 的 Provider 都能显示；`denied` 的 Provider 只给一行原因，授权缺省或不认识的值不当作已授权。只读页面里已有的状态，不发请求、不读 token、不碰 `secrets/`，读取节奏不变（缓存 5 分钟、手动刷新至少间隔 60 秒）。页面里找不到这份数据（T3 Code 改版）时额度卡改问后台原有的 Codex CLI 读取。宿主描述符新增通用的 `quota.source: "hybrid"`（同时派生 `backendQuota` 与 `rendererQuota`），页面快照可带 `fallback: "backend"` 交给后台，额度卡片仍不写任何宿主分支。
- Companion 成为宿主原生右侧面板槽位里的「另一个面板」：与 T3 Code 的会话详情、Codex 的 Summary、Antigravity 的 Overview 互斥（开一个另一个自动收起，原生面板被快捷键等外部途径打开时 Companion 让位），并与原生面板同位同宽。T3 Code 上 Companion 不再是右上角浮动抽屉：它出现在会话详情的位置（同宽、同层级、复用原生毛玻璃表面），经 T3 自己的 `--chat-lane-inset-end` 让正文让位；右侧分栏打开后仍锚定当前聊天面板，不再跑到分栏上面；顶栏入口照抄原生会话详情开关的 class 与 `aria-pressed` / `data-pressed`，颜色、尺寸、悬停与激活态与原生按钮一致。找不到原生槽位时退回原有浮动抽屉。互斥状态机与槽位跟随是 Shell 的宿主无关实现（`src/renderer/shell/native-panel-slot.mjs`），三个适配器共用。
- 修复 Antigravity 2.41 上额度卡显示「找不到 Antigravity 的额度接口」：Hub 的额度客户端改为只挂在服务 Context 的 `core.cloudCodeService` 下，旧的探测只看组件 props。额度来源改为按能力探测、依次回退：Hub 客户端（新旧两种挂法都认）→ Hub 自己缓存的额度（Redux `modelQuotaApi`，只读、不发请求）→ 都没有时显示「没找到可读的额度来源」或「先在 Antigravity 里打开一次模型额度面板」的提示，不再报错。只改 Antigravity 适配器，Codex / T3 Code 额度卡不受影响，读取节奏不变。
- 新增内置卡片「待办」（`todo`，缺省关闭）：纯手工维护的扁平清单，视觉与任务看板同一套（标题后跟未完成数，勾选框列对齐折叠箭头、文字对齐标题）；未完成项下方的「＋ 添加待办」行点开即输入，回车保存后可连续添加、Esc 退出，勾选完成、点文字原地编辑、删除、拖拽排序（键盘 Alt+↑/↓），已完成排在下面并可一键清除。Codex / Antigravity / T3 Code 共用数据目录下的 `card-data/todo/todo.json`（文件锁 + 原子替换），卡片重新可见或窗口回到前台时重读，不轮询。
- 修复新版 Codex 将会话映射迁入 SQLite 后，任务看板无法识别当前会话的问题。侧栏恢复任务色条，已读回复会清除「新回复」，已加入的会话不再提示重复加入。兼容旧版 JSON。
- Paseo 插件拆到独立仓库 [foriLLL/paseo-agent-companion](https://github.com/foriLLL/paseo-agent-companion)（npm 包 `paseo-agent-companion`，按 Paseo 插件库规范：英文默认、中文翻译、图标与截图、`OVERVIEW.md`），本仓库不再包含 `paseo-plugin/`。公开版不带红果，红果仍只在 Codex 注入版里。

## 0.7.3 - 2026-12-07

- Paseo 插件（iPhone / 移动端与桌面端任务看板统一）：移动端「伴侣」面板的任务卡片直接复用桌面端抽屉的 `drawer-tasks` 看板引擎（同一套 `tasksAutoAdd`、自定义重命名 `taskName`、颜色、置顶、移出与平铺稳定排序），侧栏「任务」视图也优先显示自定义重命名，并开放移动端设置里的「自动显示活跃会话」开关，两端任务看板完全同步。
- Paseo 插件（顶部 Agent Tab 同步看板颜色）：桌面 / 网页端在已上看板的 Agent Tab（`workspace-tab-agent_<id>`）底部贴上与任务看板一致的 2px 圆角彩色细条与柔和同色微光，改色 / 加入 / 移出 / 切换工作区实时同步，卸载零残留。
- Paseo 插件（子 Agent 与后台任务状态聚合）：当父任务自身 `idle` 但派发了运行中或待审批的子 Agent（沿 `parentAgentId` / `labels["paseo.parent-agent-id"]` 支持多层嵌套）或后台任务（`backgroundWork.count > 0`）时，看板保持「进行中」或提升为「待确认」并在第二行展示子任务名称 / 数量，Mac 与 iPhone 同步生效。

## 0.7.2 - 2026-12-07

- 额度卡片（ChatGPT / Antigravity / Paseo）：某个窗口剩余 `0%` 时仍优先显示重置倒计时 / 时间，只有拿不到重置时间时才兜底显示「已用完」。
- Paseo 插件（Windows）：红果运行时摘要校验改用 POSIX 键（修复 Windows 路径分隔符导致校验失败），`usage-cli` 经 `cmd.exe` 调用 `.cmd` / 裸命令并给带空格路径加引号。

## 0.7.1 - 2026-12-07

- 任务看板悬停 Trace：看板刷新时只替换真正变化的任务行，没变的行留在原地；同一任务再次触发 pointerenter（条目被重建或重新插入）时接着原来的倒计时。修复 Agent 流式运行、看板每几百毫秒刷新一次时浮层一直打不开的问题。
- Paseo 插件「伴侣」面板（手机 / React Native）的额度卡片与抽屉 HTML 卡片对齐：进度条按剩余比例从绿经琥珀到红渐变（与 HTML 卡片的 `color-mix(in oklch)` 结果逐值一致，亮 / 暗主题各一套），分组标题前显示 provider 图标（OpenAI、Claude 用宿主 Icon 的内联 SVG，Antigravity 用官方 PNG）。

## 0.7.0 - 2026-12-06

- Paseo 插件（预览，`paseo-plugin/`）：在 Paseo 里提供按待处理 / 进行中 / 失败 / 已完成分组的任务侧栏视图、工作区徽标、「跳到下一个待处理」命令，审批与回合结束提醒（可暂停正在播放的媒体并「去处理」），以及「长任务先列计划」开关；桌面端与网页端复用红果、Emby 卡片界面，媒体字节经插件二进制 RPC 传输。
- Paseo 插件「伴侣」侧栏：标题栏按钮一键在对话流右侧的 Explorer 栏打开，上下堆叠可折叠的额度、任务、红果、Emby 卡片（手机上只有额度与任务）；额度优先用 Paseo 自己的额度，缺 Codex 时用本机 `codex app-server` 兜底；红果 / Emby 默认也打开在对话旁。
- Paseo 插件桌面端与网页端改为页面级全局右侧「伴侣」抽屉：原版外壳与额度、任务看板、红果、Emby 四张卡片，切换工作区不收起、不断播；宽屏与对话并排让位（实测失败时降级为浮层），窄屏浮层 + Esc；可拖动调宽、拖动排序，偏好按设备保存；额度卡片支持多个 provider；任务看板用 Paseo Agent 数据，点任务切到左边对话；提醒只由插件后台一路推送。去掉左下角的红果 / Emby 入口，旧标签页改为打开抽屉的占位；手机端保持额度 + 任务面板。多个 host 共用一个抽屉，按触发入口的 host 展示数据，卸载某个 host 不影响其它 host；抽屉排在 Paseo `#overlay-root` 之下，菜单、Popover 与 Modal 都盖在它上面，一次 Esc 只关最上层；任务行可置顶，读取失败自动重试；会话换代、快速收起再展开都不会清掉新播放器，卸载等全部媒体释放完成。
- Paseo 插件任务色与悬停 Trace：侧栏工作区行的徽标旁显示这个工作区在任务看板上的任务色条（与抽屉看板同一份数据，改色 / 移出 / 加入 / 「自动显示活跃会话」实时同步，超过 5 个显示「+N」），任务视图每行最左边加 3px 圆角色带；任务看板恢复原版的悬停 Trace 泳道浮层与 TPS，数据来自 Paseo 的 `timeline.refetch` + `timeline.subscribe`（按需订阅、关掉后退订，收起卡片 / 收起抽屉 / 换 host / 卸载都会清理），浮层留在抽屉的层级里，Paseo 的 Modal、Cmd+K 与菜单仍然盖在它上面。
- 红果 / Emby 后台服务支持 `binaryResponse`：HLS 分片、封面与资源可直接返回字节，不再 base64。
- 额度卡片（ChatGPT / Antigravity / Paseo）：进度条颜色随剩余比例从绿经琥珀到红连续过渡（进度条专用的浅色调，亮 / 暗主题各一套，宿主可用 `--cc-bar-good` / `--cc-bar-mid` / `--cc-bar-low` 覆盖）；套餐级别（Max 5x、Pro、free）不再用「·」拼进标题，改为标题旁的灰色小标签；分组标题前显示 provider 图标（OpenAI、Claude、Antigravity 官方图标）。
- 额度卡片窗口统一：5 小时窗口一律叫「5h」（Claude 的 Session 也是），同一组里按窗口长度排成左 5h、右周（Antigravity 的 Gemini / Claude & GPT 各自成对）；Paseo 插件把窗口长度传给卡片，没有长度信息时保持原顺序。
- 任务看板悬停 Trace：第四格固定为 token 速度（= 本回合输出 token ÷ 模型用时，不含工具与等你）；鼠标停在统计格上立即在下方显示该格的口径；provider 没有上报输出 token（如 Paseo 里经 ACP 接入的 Antigravity）时输出 token 与速度显示「—」并说明原因，不再显示成 0 或换成工具用时。

## 0.6.0 - 2026-12-01

- Windows 支持（ChatGPT / Codex 正式，Antigravity 预览）：`npm start` 用系统自带 `.NET Framework` `csc.exe` 编译原生助手 `companion-native.exe` 与无窗口 `agent-runner.exe`，注册最小权限的登录计划任务；刚启动（30 秒内）、单实例、未带调试端口的 Store / 桌面版实例经 `WM_CLOSE` 正常退出后以 loopback 随机端口重开并注入（不强杀）；Emby 凭据用 DPAPI 保护，提醒走 WinRT Toast，Antigravity 弹层快捷键为 `Ctrl+Alt+J`。
- Windows 播放：FFmpeg 从 `PATH`、WinGet（含未建 Links 时的 Packages 目录）、Scoop、Chocolatey 查找，`npm start` 缺失时用 WinGet 安装 `Gyan.FFmpeg`；转码自动用 `D3D11VA` + `NVENC` / `AMF` / `QSV` / `MediaFoundation` 硬件加速，失败回落 `libx264`；后台服务启动时合并系统与用户 PATH，装完 FFmpeg 不用重新登录。
- Windows 稳定性：单实例锁改用独占句柄，重启后残留锁不再挡住后台服务；Antigravity 会话库用内置 `node:sqlite` 只读打开（需 Node.js 22.15+），WAL 文件不可写时回退 `immutable`；红果 / Emby 播放失败时保留可重试状态，只有 FFmpeg 缺失等终态错误直接停止；Windows 上卡片滚动条换成细条，macOS 保持系统悬浮滚动条。
- 英文界面：卡片外壳、设置页、提醒与全部内置卡片提供简体中文与英文，默认跟随宿主语言，可在 Companion 设置「语言」里切换（配置顶层 `locale`：`auto` | `zh-CN` | `en`），切换后就地重建界面、抽屉与设置保持打开；卡片 `ctx` 新增 `locale` 与 `t(zh, en, vars)`，renderer 可导出 `titles: { en }` 提供英文标题。后台服务返回的错误信息暂时仍为中文。
- 依赖：`openhongguo` 升级到 0.4.1。

## 0.5.10 - 2026-11-30

- 红果短剧滚动与分页修复：修复下滑加载更多命中 `FEED_EXPIRED`（如后台服务重启/断线重连后旧游标失效）时回退调用 `loadHongguoHome()` 导致顶部闪现「正在加载推荐…」、整页 DOM 重建并把滚动位置弹回顶部的问题；改为在 `loadMoreHongguo()` 内静默重建推荐流、去重并在首屏全重复时顺势推进一页，加载更多直接向 `.hg-feature-grid` 原地增量追加且不拆毁 `.hg-scroll`；`renderHongguo()` 统一自动记录并同步恢复当前滚动位置，并补充 Chromium 冒烟回归测试。
- 双宿主侧栏与看板色条升级：Antigravity 与 Codex 侧栏看板标记由 `6px` 圆点升级为 `3px × 16px` 圆角胶囊竖条（悬停 / 选中提亮并拉长至 `19px`）并叠加从左向右渐隐的微光晕（`0% → 28% → 56% transparent`，亮色 `14%/5%`、暗色 `19%/7%`，右侧保持透明不干扰原生选中态与悬停动作条）；同步将右侧任务看板与 `⌥Tab` 任务切换器竖条加宽统一为 `3px × 16px`（看板紧急脉冲 `3.5px`），保持左右视觉粗细一致。

## 0.5.9 - 2026-11-30

- Codex 新会话页布局适配：修复在 Codex 新会话页同时打开左侧边栏、右侧边栏（`+ 新标签页`）与 Companion 时，因无消息钩子导致定位爬升到包裹双栏的外层 `<main>`、抽屉跳到右侧边栏之上并挤压新会话列的问题；`findComposer()` 现过滤侧边栏地址栏等辅助输入框并优先匹配 `[data-codex-composer]` 与主会话列，`measureHooks()` 在新会话页回落到 `[data-request-input-activity-root]`，`findThreadPane()` 优先锁定 `[data-app-shell-main-content-layout]` 并在命中流内横向分栏兄弟时停止上溯，同时在让位与 `drawerRight` 计算中保护右侧 `<aside>` 面板，并补充新会话页双栏冒烟回归测试。

## 0.5.8 - 2026-11-30

- 任务看板标题快捷键提示：在标题栏右侧新增动态快捷键轻提示（`⌥Tab 切换任务` / `⌃Tab 切换任务`），随设置开关与自定义修饰键实时更新，关闭快捷键或非 macOS 平台自动隐藏；平台卡片外壳新增通用 `.slot-hint` 提示槽与右侧动作按钮（`.slot-action`）。
- 额度卡片标题整合：展开时将「刚刚更新」与刷新按钮（`↻`）收进平台折叠标题条同一行（Codex 套餐名同步在标题后轻提示），消除孤行空白；折叠时自动切换为剩余额度摘要。
- 宿主模态弹窗层级适配（Antigravity / Codex）：Antigravity 适配器在宿主模态弹窗（如 `Confirm Undo`）打开时自动实测全屏遮罩并退让弹层层级；若宿主根容器启用 `isolation: isolate` 等层叠上下文隔离导致原生遮罩无法覆盖，自动启用同色圆角兜底蒙层并透传点击，弹窗关闭后即时恢复；Codex 同步补充 `[role="alertdialog"]` 识别。
- 红果短剧倍速记忆：将用户选择的播放器倍速（`0.25x–4x`）持久化到卡片存档，并在切换选集、自动连播与重开播放时同步保持 `defaultPlaybackRate` 与 `playbackRate`。
- README 与自动录制脚本：新增独立可复用的 `npm run record:readme`（`scripts/record-readme-assets.mjs`）一键生成脱敏新版动图与高清截图；刷新中英文 README 的全部演示素材、精简定位与痛点叙述，并补全「让 AI 为你写一张卡片」的自包含提示词。

## 0.5.7 - 2026-11-30

- 媒体播放（`LocalHlsSession`）：修复 FFmpeg 写完末尾分片并退出（`close`）与在途轮询扫描并发时跳过最终清单重扫、导致偶发误报 `HLS_SEGMENT_EOF` 的竞态问题；改为串行扫描队列并在退出时补扫最终 `live.m3u8` 后再结算等待队列。
- 跨平台测试：修复 `LocalHlsSession` 单元测试使用 `"/"` 截取目录路径导致 Windows 平台失败的问题，改用 `path.dirname`，并补充退出与扫描并发回归测试。

## 0.5.6 - 2026-11-30

- Antigravity 布局让位与互斥：对齐原生 Overview Panel 的 `large / medium / small` 三档断点（含 12px 迟滞与 `--max-conversation-width` / Fill 模式识别），实现 `native`（覆盖 `--overview-panel-reserve` / `--overview-panel-gutter-reserve`，复用宿主原生 500ms expo-out 过渡）→ `pad` → `clamp` 三级实测让位，空间不足时自动退回毛玻璃浮层；打开/切换时与原生 Overview 面板自动互斥收起。
- 卡片外壳与滚动导航：支持可选的吸顶折叠标题条（`layout.collapsible` + `ctx.setHeader` 动态摘要，折叠保留 DOM、滚动位置与媒体播放）；为内部可滚卡片（红果短剧、Emby）提供「边界停顿 + 二次续滑」外层滚动接力与顶底边缘刹车提示；新增左侧纯中性圆点快速定位条（一屏能看完时自动隐身，支持点击直达与滚动跟随）。
- 双宿主视觉与侧栏交互：
  - ChatGPT/Codex 独立卡片圆角收敛至 `16px`、水平内边距放大至 `16px`（对齐官方卡片内边距）、卡片间距由 `24px` 缩至 `12px`；
  - 任务切换器（`⌥Tab`）状态列改为垂直居中，并按当前列表最宽状态动态收敛列宽，消除纯文字状态右侧大片空白；
  - Antigravity 与 Codex 侧栏看板标记去掉整行底色与左侧弯色条，改为简洁 `6px` 彩色圆点，完整保留原生当前选中态与悬停渐变；并在双端侧栏条目悬停时于原生动作条中注入同样式（同步原生 SVG 色值与透明度）的「加入/移出任务看板」按钮。
- 任务看板 Trace 浮层：新增超长无事件静默区间自动波浪折叠（跨泳道严格对齐，点击单个「≈」胶囊可局部展开，左上角波浪按钮支持全局切换线性/折叠视图）；修复回复气泡 SVG 路径左侧缺失缺口，统一优化命令/三点/调用图标与完成态绿勾；增加横向泳道分隔线与顶部对齐标签，收敛卡片嵌套边框并新增底部悬停详情条，同时把进展区文案改为宿主中性表述。
- 媒体播放（Emby / 红果短剧）：彻底移除自研 MSE 与 `mp4box`，统一升级为原生直放（`<video src>` 经 CDP 媒体拦截零转码）+ 本地按需动态 VOD fMP4-HLS（`LocalHlsSession` 3 秒 Closed GOP、VBV 码率上限、`SIGSTOP/SIGCONT` 背压与滑动清理）+ 统一 `hls.js` 播放器（loopback 直连与单次 RPC 降级、缓冲上限与 `QuotaExceededError` 自愈、RPC 扁平大字符串快速序列化与并发池隔离）；修复 `hls.js` 接管原生字幕轨导致字幕丢失、首帧加载竞态取消与图形烧录字幕探测不足的问题，并支持 `<track>` 失败时自动降级 `VTTCue`；精简字幕加载提示，修复无集号剧集选集网格错乱与长标题/标签溢出。

## 0.5.5 - 2026-11-29

- 代理状态：支持 Codex 与 Antigravity 两个宿主，当检测到宿主未通过代理启动且本机代理可用时提供内联确认的「以代理重启」按钮（开启全局代理并正常退出重开宿主，绝不强杀）；CLI `agent-companion antigravity` 同步遵循全局代理配置。
- 自动重开提醒（macOS）：刚启动未带调试端口的 Codex / Antigravity 被自动退出并重开时，前后台均发送非阻塞系统通知提示用户正在开启调试端口并重开。
- 设置页更新卡片：改为纯中性细边样式，支持安全渲染 Markdown 更新说明；macOS 源码安装主推可一键复制的 Homebrew 安装/迁移命令（先信任再清理旧 tap 冲突，源码手动更新命令折叠收在下方）。
- 界面统一：统一全部内联确认框与卡片警告条为中性细边 + Lucide 线框图标风格；统一顶层浮层弹窗（提醒层改圆点、Option+Tab 切换面板改为居中短色条 + 左侧固定状态列 + 反白键帽、Trace 徽章与 Emby 字幕菜单统一阴影）；修复任务看板无时间行（「进行中」「已归档」「找不到」）右侧空出 34px 留白的问题，改为贴齐右边缘与下方时间对齐。
- Antigravity 侧栏跟随：修复开关或拖拽侧栏后 Companion 浮层滞留在旧位置、需等待或点击一次才闪现归位的问题；改为全链路 `ResizeObserver` 当帧同步落位 + 有界 60/120fps 运动追踪（覆盖深层分栏、CSS 过渡、`transform`/WAAPI 位移，同时过滤对话流式更新与无限旋转动画确保静默零空转）。

## 0.5.4 - 2026-11-28

- 界面：按宿主原生视觉全面重做卡片外壳、设置页、浮层与全部 5 张内置卡片（任务看板、额度、代理状态、Emby、红果短剧），
  Antigravity 采用单容器细边统一面板（`data-surface="unified"`），ChatGPT/Codex 保留与原生摘要一致的 20px 独立圆角卡片；
  顶层浮层与提醒层经共享主题镜像实时跟随宿主亮暗切换，并完善焦点环、WCAG 对比度、减少动效与卡片插件 `--cc-*` 主题变量说明。
- 任务看板：右侧重构为三列严格纵向对齐布局（标题 / 3 字状态 / 34px 紧凑时间，悬停不再隐藏时间，操作按钮以透明方式出现在第二行右侧），
  去掉状态文案旁的冗余图标，统一「待确认 / 已中断 / 没动静」未读同速脉冲提醒并在已读后自动静止；修复点击「已回复且已读」行不播飞向侧栏动画的问题。
- 额度卡片：用紧凑单色细进度条替代大号彩色圆环，并在多分组 / 多窗口时采用紧凑两列排布与长标签截断。
- 自动加载（macOS）：刚启动自动重开窗口从 8 秒放宽到 30 秒且支持后台启动与自动更新重启（后台实例以 `--background` 不激活重开，兼容旧版 0.0.1 原生助手自动降级）；
  稳定连接 30 秒后退出自动清零冷却，已处理与受保护的基线实例 key 落盘到 `runtime.json` 防止 agent 重启或自动更新后打断运行中会话或重复提醒。

## 0.5.3 - 2026-11-27

- 任务看板：修复 Antigravity 切换会话瞬间因窗口标题滞后导致新任务短暂显示上一个会话标题（与摘要错位）的问题，
  改为优先使用后台摘要库按会话 id 绑定的真实标题并在窗口标题变化时及时刷新。
- 任务看板：ChatGPT 侧栏监听补全文本节点原地变更（`characterData`），并将 `.codex-global-state.json` 纳入长轮询指纹以即时同步新建会话绑定与项目归属；
  看板复用条目节点时改取最新任务对象，并忽略乱序迟到的旧 `revision` 快照。

## 0.5.2 - 2026-11-26

稳定性与安全加固（来自一次全量代码审查，逐条核实后修复）：

- 安全：媒体与 Emby 登录地址校验按完整 IPv6 解析，`[::ffff:127.0.0.1]` 这类 IPv4 映射 / NAT64 / 6to4 写法不再能绕过；
  `cards remove ..` 之类的参数不再能删到卡片目录之外；`cards update` 在来源里的卡片 id 变了时不再覆盖另一张卡片；
  `--path` 按真实路径判断；字幕滤镜参数按 FFmpeg 的规则转义；红果播放地址只接受 http(s)；HLS 本地代理拒绝编码过的路径分隔符，
  外源清单里的地址一律不带 Emby 令牌。
- 后台：一张用户卡片读不了（符号链接成环、无权限）不再让全部卡片连同内置卡片加载失败；卡片换代码时服务不再偶发失联；
  自动更新重启时清理卡住也能退出；Antigravity 会话库还没建时不再反复报错；`cards remove` 与设置页一样卸载后关掉开关。
- 播放：FFmpeg 先于读取结束时不再丢掉视频最后几秒；Emby 慢启动的 HLS 不再把续播进度写成 0；打包版里 Emby 半开连接不再一直卡住；
  拖动进度条时偶发的 MSE 报错；外挂 ASS 字幕连续换行不再吞掉后面的文字。
- 界面：多个任务同时提醒时不再只显示第一条；Antigravity 上在确认框、播放器、重命名里按 Esc 不再连带收起整个弹层；
  批量撤回已归档任务回到原位；开启「减弱动态效果」时任务状态文字不再重叠；额度连续读取失败时保持「数据可能过期」标记；
  红果只开放部分剧集时，未开放的集显示为不可点，连播停在最后一集开放的剧集。
- 计划提示认 CRLF 的 AGENTS.md，不再重复追加；AGENTS.md 是链接时关闭提示不再删掉它指向的文件。
- 设置 App（.app）只从标准输出读结果，迁移提示或插件警告不再让它报错；发版流程在推送 Formula 之前先跑测试。

## 0.5.1 - 2026-11-26

- Companion 设置新增「插件」一节：列出自己安装的卡片和来源（仓库、本地目录或开发链接），可以直接卸载，
  卸载前可选同时删除它的数据；内置卡片只能关闭。卸载后它的开关一并关掉，重新安装仍然缺省关闭。
- 安装、卸载、更新卡片后页面整体重新注入时，抽屉和设置页保持打开，不再被关掉。

## 0.5.0 - 2026-11-26

- 卡片改为插件：内置卡片与用户自己安装的卡片是同一种包（`manifest.json` + 打包好的 `renderer.js` + 可选的
  `service.mjs`），平台在运行时从内置目录和数据目录下的 `cards/` 发现它们，平台代码里不再写死任何卡片。
  只有启用的卡片才把界面代码送进页面，关闭的插件也不加载后台服务。
- 新增 `agent-companion cards` 命令：`install owner/repo[@ref]` / git 地址 / 本地目录，`update`、`remove [--purge]`、
  `list`，以及写插件用的 `create`、`build`、`link`。后台服务运行中时，安装、卸载、更新几秒内生效。
  没有官方市场：在 GitHub 搜 topic `agent-companion-card` 找插件，规范见 `cards/README.md`。
- 卡片可以往 Companion 设置里加自己的一节（`renderer.mjs` 导出 `settings(kit)`）；任务看板的设置改由卡片自己提供。
- 修复设置页「更新」里「立即更新」按钮在亮色主题下文字对比度不足。
- 修复 Antigravity 新建会话等无 Overview 开关的页面里入口退到右下角挡住发送按钮的问题：优先挂到右上角标题栏原生图标按钮（如 `⋮`）左侧，无标题栏锚点时兜底悬浮按钮与弹层也放在右上角。

## 0.4.0 - 2026-11-25

- 项目改名为 Agent Companion（原 Codex Companion），为接入 Codex 以外的宿主（Antigravity）做准备：仓库改为
  `foriLLL/agent-companion`，Homebrew formula、命令改为 `agent-companion`，数据目录、日志目录、后台服务标签
  （`com.agentcompanion.agent` / `agent-companion-agent.service`）与环境变量前缀（`AGENT_COMPANION_*`）同步改名。
- 老安装自动迁移：首次启动时把旧数据目录搬到新位置并在旧位置留软链；被旧 launchd 标签拉起时把服务交接到新标签；
  `agent install` 清掉旧的 launchd / systemd 服务；Emby 登录信息、卡片存档、计划提示的旧标记、页面里残留的旧注入都会沿用或清理；
  旧的 `CODEX_COMPANION_*` 环境变量继续生效。Formula 保留 `codex-companion` 兼容命令，并用 `formula_renames.json` 声明改名。
- Homebrew 7 的信任记录按 formula 名字保存，老安装要信任一次新名字才能继续自动更新：运行一次 `scripts/upgrade.sh`，
  或执行 `brew trust --formula foriLLL/codex-companion/agent-companion` 后在设置里点「立即更新」。

- 红果卡片：「我的片单」超过 3 部时折叠，点「展开全部」查看其余；推荐还在加载时打开片单里的剧或搜索，
  回到首页不再停在「暂无推荐内容」，会重新加载推荐；顶栏标题与搜索栏间距对齐其它卡片。Codex 与 Antigravity 都生效。

- 新卡片「额度」（默认关闭，在设置里启用）：多分组或 3 个及以上窗口用圆环省空间，1–2 个无分组窗口（如 Codex）改用紧凑横向进度条，
  显示剩余额度、重置时间与积分余额。通过 Codex 自带的官方 `codex app-server` 读取，令牌留在 Codex 自己那里；只读额度，不读邮箱等账号信息。
  请求和 Codex 走同一个出口（跟随 Codex 的启动代理，或设置里「通过代理启动」的端口），结果缓存 5 分钟、手动刷新至少隔 1 分钟。
  「代理状态」卡片收紧为单行状态条，两张卡片的刷新按钮均改为轻量图标按钮。

- 任务看板 Trace：同一泳道内并发重叠的工具调用按子行自动分行排布，避免色块与文字重叠。

- 接入 Antigravity（预览，macOS）：后台服务经原生助手监听 Antigravity 启动，刚打开且未带调试参数（含自动更新重启）的实例
  在安全条件下自动正常退出、以本机随机调试端口重开并注入，也可以随时用 `agent-companion antigravity [--restart]` 打开。
  入口在标题栏 Overview 开关左边，与 Codex 共用同款 16px 图标并同步官方顶栏图标的颜色与透明度，点开是同款弹层（`⌥⌘J` 开关）；
  没有 Overview 开关的页面退到右下角悬浮按钮。
  任务看板改读 Antigravity 的会话摘要库与步骤记录：等你授权或回答时写明在等什么，进行中显示任务进度或正在调用的工具，
  Trace 按模型、命令、文件分道；看板与 Codex 的分开保存。「代理状态」只在 Codex 里显示（卡片清单新增可选的 `hosts` 字段）。
  看板上的会话在 Antigravity 侧栏里同样标出任务色（底色 + 左侧竖条），从看板点开时落点闪一下。
  卡片以羽化边缘的无框毛玻璃浮层叠在对话右侧，不显示滚动条，窄屏覆盖对话时依然清晰可读；点对话或输入框不会收起，只由入口按钮与 `⌥⌘J` 开关
  （焦点在卡片里时 Esc 也能收起）。「额度」卡片在 Antigravity 里显示它自己的模型额度（Gemini、Claude / GPT
  各自的 5 小时与每周窗口），数据取自 Hub 自己的额度接口，不读 token；卡片新增 `host` 能力。

## 0.3.2 - 2026-11-23

- 任务看板的撤销提示（「已完成」「已归档」）不再用反色黑条：改成和条目一致的浅底细边，左侧带动作图标，
  底边一道细线随倒计时缩短。会话名过长（例如整段首条消息）时只留开头 10 个字，动作和「撤销」始终看得见。

## 0.3.1 - 2026-11-23

- 修复：显示方式选「摘要下方」时，Companion 入口在新建会话页看得到，进了会话就整个消失（摘要没打开时卡片不显示，
  入口也被撤掉），像是没加载。现在会话页顶栏一直保留入口：点它用原生开关打开摘要并把卡片滚进视野，
  摘要开着时入口也不消失；顶栏放不下时同独立模式一样退到悬浮按钮。
- 兼容 Codex 26.1117：摘要浮层根节点的类名从 `right-0` 改成 `inset-x-0` 后，「摘要下方」模式找不到挂载位置、
  卡片不再出现在摘要下面（退回独立入口）。现在从摘要面板自己的 `data-summary-panel-variant` 属性出发、按定位方式找浮层根，
  不再依赖类名。

## 0.3.0 - 2026-11-23

- 任务看板新增「新会话自动加入看板」（缺省关闭）：在 Codex 桌面端新开的会话自动加入，移出后不再加回；
  终端里的 Codex、`codex exec`、子代理和侧边对话不算。后台从 `.codex-global-state.json` 读会话所属项目，
  自动加入的任务点击时同样能展开折叠的项目定位。
- Option+Tab 切换面板：最近打开顺序存到数据目录的 `task-recent.json`，后台服务重启、自动更新或页面刷新后不再丢；
  数字键 1–9 直达，按 W 把选中的会话移出看板、Z 撤销；条目显示计划进度；找不到记录的会话不再列出。
- 新增 ⌥J：跳到需要你处理的会话（等你回答、中断、没动静与没看过的新回复），连按依次往下；播放提醒弹着时等于点「去处理」。
- 设置的「任务看板」里可以把切换键换成 Control（⌃Tab / ⌃J），也可以让切换面板列出看板外最近打开过的会话。

## 0.2.5 - 2026-11-18

- 任务看板：自己点停止（或发新消息顶掉正在跑的回合）的会话显示灰色「已停止」，不再标成「已中断，需要你处理」，
  也不再弹提醒；Codex 记录里没有原因或原因不是用户主动的中止仍按「已中断」提醒；

## 0.2.4 - 2026-11-18

- 设置里的「更新」一栏在有新版本、正在更新或刚更新完时提到最上面，并换成强调色（新版本蓝色、已更新绿色），
  「立即更新」按钮同色；已是最新时回到原位。
- 修复：后台发现新版本后，「卡片配置」上的红点最多要等半小时才出现。现在每 5 分钟同步一次，
  切回 Codex 窗口时也会立即同步。
- Homebrew 自动更新换上新版本后，删掉 Homebrew 里留下的旧版本和下载缓存（每个版本约 50 MB），
  以前每更新一次就多留一份。

## 0.2.3 - 2026-11-17

- 修复：「长任务先列计划」靠模型在对话里写 `companion-plan` 代码块报告进度，模型偶尔把它写进最终回答、
  结尾的 ``` 又没换行，整段回答被渲染成代码。现在开关同时在 Codex 的 `config.toml` 打开它自带、默认关闭的
  `update_plan` 工具（带标记注释的 `[tools.update_plan] enabled = true`），进度走工具调用，不再出现在对话里；
  关闭、停用看板或卸载时删除，你自己配置过 `update_plan` 的不动。已开启的在后台服务重启后自动补上。
  工具不可用时的兜底提示补充：最终回答不输出计划块，结尾的 ``` 单独占一行、之后空一行；

## 0.2.2 - 2026-11-17

- Companion 入口与卡片抽屉只在会话页（含新建会话）显示：设置页按其导航的 `data-settings-*` 属性识别，
  插件、技能等其余页面在认得 Codex 应用外框却找不到会话时识别，都不再显示；开关状态保留，回到会话后照常恢复。
  抽屉高度改为随内容、最多到窗口底部，卡片下方的空白不再挡住原生按钮（以前窄窗口浮层档会挡住发送按钮）；

## 0.2.1 - 2026-11-17

- 修复：检查更新时 GitHub API 被限流（公司或运营商 NAT 共用出口 IP，未登录每小时 60 次）会一直报 HTTP 403、
  永远不更新；现在改看 `github.com` 的 `releases/latest` 跳转拿版本号，更新内容取该版本 CHANGELOG 的对应一节。

## 0.2.0 - 2026-11-17

- 自动更新：后台服务定期检查 GitHub 上的最新正式版。Homebrew 安装默认在后台 `brew upgrade` 并重启后台服务
  换上新版本（不重启 Codex，卡片里有视频在播时等播完）；源码安装只提醒并给出命令。设置新增「更新」：
  当前版本、手动检查、立即更新、自动更新开关与更新内容；有待处理的新版本或刚更新完时「卡片配置」带红点；
- 正式发版：`npm run release -- X.Y.Z` 改版本号并整理 CHANGELOG 后打 tag，CI 发布 Release（说明取自
  CHANGELOG、附源码包）并把 Homebrew Formula 指向新版本，`brew install` 不再需要 `--HEAD`；
  签名 `.app` 与 Linux 后端改为配好 `BINARY_RELEASE` 后才随 tag 发布；
- 老安装一键升级：`curl -fsSL https://raw.githubusercontent.com/foriLLL/codex_companion/main/scripts/upgrade.sh | bash`，
  按已注册的后台服务判断 Homebrew 或源码安装；`--HEAD` 安装换成正式版，源码仓库有改动或不在 main 时不动；
- 卡片区设置入口在图标左侧加上「卡片配置」文字；
- 主入口为 macOS 无感注入：launchd 后台服务在安全条件下以 loopback 随机端口重开
  Codex 并注入卡片，崩溃后自动拉起并重新连接；
- 移除官方 Codex 插件（MCP Apps）链路及其 Windows / Linux 插件包；
- Linux 预览：`install.sh` 一条命令安装 x64 / ARM64 单文件后端（校验和在发布时写入脚本），
  覆盖应用菜单的 ChatGPT 入口以 loopback 随机端口启动，systemd 用户服务经 `/proc` 发现并注入；
  不自动退出或重启 ChatGPT，设置页相应隐藏自动加载与重启；
- 卡片平台化：统一外框、配置 v2、生命周期、存档与 RPC，新增代理状态卡片；
- Emby 播放界面重做，兼容 MP4 经 CDP 媒体拦截原生播放；
- 新增任务看板：钉住多个 Codex 会话、实时状态与未读提醒，悬停弹出单会话 Trace；
- 任务看板支持 Option+Tab（macOS）：照 ⌘Tab 按最近打开的顺序在看板会话之间切换，卡片收起时也可用，
  设置的「任务看板」里可关闭；卡片平台新增 overlay 能力，提供抽屉之外的顶层浮层；
- 任务看板显示 Codex 的计划：解析 Codex 自带 update_plan 的快照，条目下显示按步分格的进度条与完成数，
  进行中显示正在做的那一步；Trace 增加计划区（每步状态与用时）和计划泳道，没列计划时按进度说明推断阶段；
  设置新增「长任务先列计划」，在 Codex 的 AGENTS.md 维护一段带标记的提示，关闭、停用看板或卸载时删除；
- 「长任务先列计划」开启前需明确确认修改 Codex 全局指令，说明所有新会话的影响范围、用途与撤回限制，
  可预览实际追加的完整规则；取消不保存，关闭后再次开启需重新确认，默认仍关闭；
- 计划进度支持无 `update_plan` 会话：读取助手 `commentary` 中的 `companion-plan` JSON 完整快照，
  复用步骤进度条、当前步骤和 Trace 计时；严格校验消息角色、标记与状态，用户输入和工具输出不生成计划；
- 修复计划快照附带前后说明时被漏识别的问题，支持同条消息中的简短进度说明，排除引用、嵌套与多个计划块；
- 任务看板换新样式：最左侧任务色竖条，状态图标放在标题前，时间在标题行右侧，
  悬停按钮收成一组悬浮按钮，标题不再被挤短；去掉标题前的星星图标；
- Dot 会话页不显示 Companion 入口，避免遮挡原生通话按钮；回到普通会话后按原开关恢复；
- Codex 模态弹窗不再被卡片抽屉遮挡；Trace 收到新数据时保持滚动位置。
- 兼容 Codex 26.1103：CSS Modules 类名改为 `shiftWithTranscript-<hash>` 后抽屉认不出会话平移钩子、浮在对话上方，
  现新旧两种命名都识别，重新与 Summary 一样推开对话流；打包改为 Rspack 后原生布局模块不再有可识别的文件名，
  改从入口导出的模块运行时里读取已实例化的原生布局函数（只读，不执行原生模块），找不到时仍回落内置公式；
- Codex 新版把 Summary 布局并入主包、找不到原生布局模块时，卡片抽屉按内置的同款公式判档与平移，仍与 Summary 一致；
- 任务看板后台同步恢复后自动清除过期的「请求超时」提示；
- 后台与页面之间的 RPC 断了能自己恢复：每 5 秒从页面发一次自检请求走完整条链路，
  连续两次不通（binding 失效、回包投递不到、连接半开）就断开该页面的会话并按退避重连、重新注册 binding，
  页面卡片不重建；以前只要 WebSocket 还是打开状态就一直沿用坏掉的会话，按钮全灰、看板一直「请求超时」，
  只能手动重启后台。重连记为最近事件 `session-reset`，`agent status` 可见；
- 页面能感知与后台的连接中断：请求超时后先发一次自检确认，确实断了才提示，断开期间每 3 秒复查，
  收到任何回包即恢复。设置页断开时显示「后台连接已断开，正在自动恢复…」，恢复后自动重新读取，
  断开期间丢失的读取或保存超时后也会在链路恢复时自动重读一次，不再停在一排灰按钮等人点重试；
  任务看板同步超时改为提示「与后台的连接中断，正在自动重连…」；
- 任务看板里的会话在 Codex 归档后自动移出，底部提示「已归档「名字」」并可撤销；撤销放回的任务记下
  keepArchived，之后不再自动移出。会话文件暂时找不到（missing）的不动；
- 打开 Codex 后立刻点击或输入也照常自动重开注入，不再因为操作得快而错过；重开期间切走也会带回窗口；
- 恢复红果短剧卡片：接入非官方 SDK `openhongguo` 0.3.0 读取目录、搜索与签名播放地址，
  由本机 FFmpeg 解密转码为 H.264 fMP4 后经 MSE 播放，支持选集与自动连播；
  封面从 HEIC 换成 CDN 的 JPEG 模板。已保存的卡片开关与片单继续可用；
- 红果搜索限定剧集并接续上游分页，批量补齐搜索封面，选集页接入 SDK 多季列表；
  季切换不再被旧详情响应覆盖，本集结束立即自动续播下一集，取消 5 秒倒计时；
- 红果推荐失败不再锁住整张卡片或被误报为播放失败，搜索和片单继续可用；
  离开首页后取消推荐请求与后台重试，避免抢走选集或播放视图；
- MediaSource 启动超时只累计窗口可见时间，避免 Codex 隐藏时媒体延后加载被误报超时；
  取消播放仍会立即结束等待并释放监听器；
- 红果封面请求收口到 HTTPS CDN 与公网 IP，拦截片单输入、重定向和 DNS 重绑定造成的内网访问；
  取消或替换播放请求后不再创建迟到会话，片单并发增删串行执行，推荐流推进 SDK 游标并跨页去重，
  旧搜索响应不再覆盖新结果，详情返回保留搜索结果；
- 下线红果短剧卡片：官网改为 protectedPlayback 后只公开每集 10 秒预览，完整剧集只能在官网或 App 观看；
  在不绕过访问控制的前提下卡片已无法播放，故移除。已保存的卡片开关与片单数据保留在本机，不会被删除；
- 顶栏入口图标的颜色改为照抄同组原生图标按钮，线宽加粗到与原生图标一致；此前写死的浅灰色在
  Codex 26.1111 的顶栏里明显比原生图标淡；
- 修复注入后 Codex 窗口无法拖动：铺满整窗的透明层声明了 `-webkit-app-region: no-drag`，
  Electron 据此把整个窗口从标题栏的可拖动区域里扣掉；现在只有入口按钮和抽屉声明 no-drag；
- Codex 升级改掉内部命名后，卡片抽屉不再压住对话：让位分三级（原生平移、主面板右侧留白、限制主面板宽度），
  每一级启用前先实测位置，不生效自动换下一级；会话区的具名钩子全部缺失时按输入框定位主面板，判档仍用原生公式。
  顶栏入口与模态弹窗的识别补充自动化属性、ARIA 语义和位置，不再只依赖 `header` 标签、按钮文案与类名；
  新增 `npm run check:host`，只读检查正在运行的 Codex，列出每项适配落在哪一级、哪些内部命名已缺失；
- 卡片抽屉的开合与原生 Summary 一致：直接复用 Codex 的布局判定与会话平移，留白足够时推开对话流，
  不够时浮在对话流上方，拖窄窗口越过临界点时常驻抽屉消失、拖回后重新出现；
- 修复 `curl … | bash` 安装：从标准输入执行时脚本因 `BASH_SOURCE` 未定义直接退出，安装从未开始；
- 修复 Linux 升级与卸载被拒绝：发布包里的红果 SDK 运行时目录与许可文件补进安装目录的归属清单；
- RPC 只接受顶层页面的调用：同进程 iframe 里的脚本不能再调用改配置、重启 Codex、读会话记录等后台方法；
- 文档更正：红果受保护剧集是用 SDK 取得的内容密钥在本机解密后播放，签名地址与内容密钥会出现在 FFmpeg 命令行参数里；
- 源码安装一条命令装全：`npm start` 在 macOS 上自动编译原生助手（此前缺少这一步，装完卡片不会出现），
  并检查 FFmpeg，有 Homebrew 时自动安装；README 的安装一节改为以源码安装为主，写明红果短剧必须有 FFmpeg；
- README 重写并提供中英文两个版本（`README.md` / `README.en.md`）：说明卡片平台与「让 AI 写一张卡片」的流程，
  重点介绍任务看板、红果短剧与 Emby，附任务看板截图；`AGENTS.md` 新增「新增卡片」约定。
- 播放与任务联动：卡片里有视频在播时，看板任务需要你（提问、中断、长时间没动静）就暂停播放并提醒，
  回合完成只提醒、几秒后自动收起；提醒贴在视频旁边，全屏时盖在画面上，可「去处理」或「继续播放」，
  多条合并显示。设置的「任务看板」里两项分别可选关 / 提醒 / 暂停；抽屉收起时只要还在播放也继续同步。
  卡片平台新增 attention 能力，平台自动识别各卡片里的 `<video>` / `<audio>`，播放类卡片无需改动。
- 删除「摸鱼」小游戏卡片（2048、扫雷、纸牌）；已保存配置里的同名条目会被忽略，不影响其它卡片。
- 修复 Codex 26.1111 起新建会话加入任务看板后一直显示「找不到记录」：Codex 把客户端临时 id 与真实 id 的绑定
  改存到 `electron-owner-atoms:<hash>` 下，看板现在在各命名空间里查找绑定。
- 修复回合中途提问（`request_user_input`）时看板不标未读、看视频时也不弹提醒：未读按回合开始时间判断，
  加入看板或看过会话之后的新提问一直算「已看过」。现在回合中途有待回答的提问时，以最近一次提问的时间为准。
- 新增 Homebrew 安装（macOS）：仓库自带 Formula，`brew install --HEAD` 自动装好 Node.js 与 FFmpeg；
  启动脚本通过 `CODEX_COMPANION_AGENT_PROGRAM` 让后台服务记 Homebrew 的固定入口，升级 Node.js 后不失效。
- 修复重新注册后台服务（再次 `npm start` 或 `agent install`）时偶尔失败、服务随之停掉：旧进程还没退完时
  `launchctl bootstrap` 返回 5，现在稍等重试。
- 后台服务新增主线程看门狗：agent 主线程卡住（死循环、长时间同步计算）超过 30 秒时，写一行日志后异常退出，
  由 launchd / systemd 约 10 秒后重启并重新注入，不再出现进程还在、卡片请求却一直超时的情况；
  整机睡眠或进程被整体挂起不算卡住。

## 0.0.1 - 2026-07-30

首个公开预览版本：

- 通过本机 CDP 向 Codex Desktop 右栏注入独立的红果短剧与 Emby 卡片；
- 支持红果公开内容浏览、搜索、选集、播放和自动连播；
- 支持 Emby 多服务器、媒体库、搜索、选季选集、字幕、续播与进度上报；
- 采用受限 HLS、Range/fMP4 与可选系统 FFmpeg 媒体路径；
- Release 安装器在已有 Homebrew 时自动补装 FFmpeg，失败时保留主程序并给出明确提示；
- 使用 Keychain 保存 Emby Token，并限制 CDP、远端资源和媒体缓存边界。
