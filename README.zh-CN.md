<div align="center">

# Agent Companion

**可定制优化 AI Agent 桌面端工作流的卡片平台。**

为 **ChatGPT**、**Antigravity** 与 **T3 Code** 注入可自由扩展的卡片工作台，内置**任务看板**、**红果短剧**与 **Emby**，安装一次后台无感生效。

<p>
  <a href="https://github.com/foriLLL/agent-companion/releases/latest"><img src="https://img.shields.io/github/v/release/foriLLL/agent-companion?style=flat-square&color=2f9e6e" alt="Latest Release" /></a>
  <a href="https://github.com/foriLLL/agent-companion/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/foriLLL/agent-companion/ci.yml?branch=main&style=flat-square&label=CI" alt="CI" /></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux%20(preview)-555?style=flat-square" alt="Platform" />
  <a href="LICENSE"><img src="https://img.shields.io/github/license/foriLLL/agent-companion?style=flat-square" alt="License" /></a>
  <a href="https://github.com/topics/agent-companion-card"><img src="https://img.shields.io/badge/plugins-agent--companion--card-0ea5e9?style=flat-square" alt="Card Plugins" /></a>
</p>

[English](README.md) · **简体中文**

[快速开始](#快速开始) · [内置卡片](#内置卡片) · [插件系统](#插件系统) · [工作原理](#工作原理) · [安全与隐私](#安全与隐私)

</div>

<br/>

![在 ChatGPT 里使用 Agent Companion：多会话任务看板、悬停查看 Trace、一键跳转会话](assets/readme/demo-task-board.gif)

---

## 为什么做 Agent Companion？

同时跑多个 AI Agent 会话时，日常高频遇到的就是两个场景：

- **多任务并行难追踪，来回切会话太累** — 哪个任务已经跑完、哪个卡在等你授权或回答，往往要逐个点开侧栏翻看。**任务看板**把关注中的会话集中在一处并按「待处理 / 未读 / 进行中」自动排布，悬停可看实时执行 Trace，随时用 `⌥Tab` 快速切换、用 `⌥J` 一键跳到等你处理的会话。
- **等 Agent 跑长任务的碎片时间，正好用来摸鱼看剧** — 一个复杂回合动辄几分钟，干等太无聊，切出窗口看视频又怕错过确认提示。内置**红果短剧**（免登录、无广告）与 **Emby** 播放器，直接在对话旁看短剧；一旦看板上的任务需要你处理，视频会自动暂停并弹窗提醒，点一下直达对应会话。

---

## 支持的宿主与平台

| 宿主 | macOS（Apple Silicon / Intel） | Windows（x64 / ARM64） | Linux（x64 / ARM64） |
|---|---|---|---|
| **ChatGPT 桌面端** | **已支持** — `launchd` 后台自动安全重开刚启动（30 秒内，含后台与更新重启）的实例 | **已支持** — 计划任务后台常驻 + `companion-native.exe` 安全重开刚启动（30 秒内）的商店版/桌面版实例 | **预览** — 覆盖 `chatgpt.desktop` 菜单入口 + `systemd --user` 常驻（不自动退出） |
| **Antigravity** | **预览** — 同样支持刚启动（30 秒内，含后台与更新重启）自动重开，或 `agent-companion antigravity [--restart]` | **预览** — 同样支持刚启动（30 秒内）自动重开，或 `node src/cli.mjs antigravity [--restart]`（快捷键 `Ctrl+Alt+J`） | — |
| **T3 Code** | **预览** — 同样支持刚启动（30 秒内）自动重开，或 `agent-companion t3code [--restart]` | **预览** — 同样支持刚启动（30 秒内）自动重开，或 `node src/cli.mjs t3code [--restart]` | — |

在用 [Paseo](https://paseo.sh)？任务看板、额度与 Emby 卡片另有独立维护的 Paseo 插件：[paseo-agent-companion](https://github.com/foriLLL/paseo-agent-companion)。

---

## 快速开始

### macOS（Homebrew — 推荐）

```sh
brew tap foriLLL/agent-companion https://github.com/foriLLL/agent-companion
brew trust --formula foriLLL/agent-companion/agent-companion
brew install agent-companion
agent-companion agent install
```

Homebrew 会自动装好 Node.js 与 FFmpeg、在本地编译原生助手，并在后续有新正式版时自动后台更新。装好后重新打开一次 **ChatGPT**、**Antigravity** 或 **T3 Code** 即可看到卡片入口。

> **关于 `brew trust` 与安全性**：Agent Companion **绝不修改 `app.asar`、不破坏应用签名**；CDP 调试端口强制只绑本机 `127.0.0.1` 随机端口，Emby 凭据存入系统凭证库，零遥测，MIT 全开源（Homebrew 7 对所有第三方 tap 均要求显式执行 `brew trust`）。详见 [安全与隐私](#安全与隐私)。

### 从源码安装（macOS / Windows / Linux）

```sh
git clone https://github.com/foriLLL/agent-companion.git
cd agent-companion
npm ci
npm start
```

`npm start` 一次完成渲染器打包、原生助手编译（macOS 需 Xcode Command Line Tools；Windows 直接使用系统内置 `.NET Framework` `csc.exe`，无需额外 SDK）、FFmpeg 检查以及登录自启后台服务注册（macOS：`launchd`；Windows：任务计划程序 + 无窗口守护壳 `agent-runner.exe`；Linux：`systemd --user` + 菜单入口）。装好后请保留仓库目录；后续更新在仓库内执行 `git pull && npm ci && npm start`。

<details>
<summary><strong>环境要求、Windows / Linux 说明与可选 FFmpeg / HDR 配置</strong></summary>

- **宿主应用**：macOS 版 ChatGPT 桌面端（`/Applications/ChatGPT.app`）、Windows 商店版 ChatGPT/Codex（`%LOCALAPPDATA%\Microsoft\WindowsApps\chatgpt-desktop.exe`，其它路径用 `AGENT_COMPANION_CODEX_APP` 指定）或 Linux 官方 deb/rpm 版（`/usr/lib/chatgpt/ChatGPT`，其它路径用 `AGENT_COMPANION_CODEX_EXECUTABLE` 指定），macOS / Windows 版 Google Antigravity（`2.35+`），以及 macOS / Windows 版 T3 Code（其它路径用 `AGENT_COMPANION_T3_CODE_APP` 指定）。
- **源码依赖**：`git`、Node.js `22+`、npm（devDependencies 内置固定版本 Bun），macOS 另需 Xcode Command Line Tools（`xcode-select --install`）；Windows 无需额外编译器（使用系统自带 `csc.exe`），但需要 Node.js `22.15+`（任务看板用内置 `node:sqlite` 读 Antigravity 会话库、读 Codex 的 zstd 压缩会话）。
- **Windows**：PowerShell 提示「禁止运行脚本」而无法执行 `npm` 时，改用 `npm.cmd ci` / `npm.cmd start`，或在「命令提示符」里执行。通过当前用户权限注册登录自启计划任务 `Agent Companion`（无需管理员权限），由无窗口 `agent-runner.exe` 托管后台服务；Emby Token 使用系统 DPAPI 加密存放在数据目录；桌面通知使用 WinRT Toast；`Antigravity` 浮层快捷键为 `Ctrl+Alt+J`（macOS 为 `⌥⌘J`）。
- **Linux**：需 `systemd --user`；可选 `notify-send`（重开提醒）与 `secret-tool`（保存 Emby Token，缺失时退回 `0600` 文件）。安装写入 `~/.config/systemd/user/agent-companion-agent.service` 与 `~/.local/share/applications/chatgpt.desktop`（不会覆盖已有自定义文件）。请从应用菜单打开 ChatGPT，终端直接运行 `chatgpt` 不会带调试参数。
- **FFmpeg**：红果短剧播放必需；Emby 仅在 HEVC、EC-3、MKV、超高码率或图形字幕烧录时需要（任务看板、额度、代理状态及 Emby HLS / 兼容 MP4 均不需要）。项目不打包 FFmpeg，自动从 `AGENT_COMPANION_FFMPEG`、`PATH` 与常见包管理器目录查找（`npm start` 在 macOS 有 Homebrew、Windows 有 WinGet 时会自动安装完整版 `Gyan.FFmpeg`；Windows 本地转码自动探测 `D3D11VA` + `NVENC`/`AMF`/`QSV`/`MediaFoundation` 硬件加速并带流级背压限速）。
  - 杜比视界（P5/P8 RPU → BT.709 SDR）与 HDR10/HLG 色调映射依赖 `libplacebo`：macOS 需 `brew install ffmpeg-full molten-vk`；Windows 需完整版 `winget install Gyan.FFmpeg`（不要装 `Essentials` 精简版）。
- **数据目录**：`~/Library/Application Support/agent-companion/`（macOS） · `%APPDATA%\agent-companion\`（Windows） · `~/.config/agent-companion/`（Linux）。
- **关闭 Antigravity / T3 Code 宿主**：设置 `AGENT_COMPANION_ANTIGRAVITY=0` / `AGENT_COMPANION_T3_CODE=0`。

</details>

<details>
<summary><strong>手动升级与旧版迁移（Codex Companion / &lt; 0.2.0）</strong></summary>

- **Homebrew 手动升级**：
  ```sh
  brew upgrade agent-companion && agent-companion agent install
  ```
- **从 `< 0.2.0` 或改名前的 `Codex Companion` 升级**：
  Homebrew 7 按 formula 名字记录信任，执行一次升级脚本即可自动信任新 formula、迁移安装并重注册服务（或先执行 `brew trust --formula foriLLL/codex-companion/agent-companion` 再在设置里点「立即更新」）：
  ```sh
  curl -fsSL https://raw.githubusercontent.com/foriLLL/agent-companion/main/scripts/upgrade.sh | bash
  ```
  新版首次启动时会自动搬迁数据目录（旧路径保留软链）、交接 `com.codexcompanion.agent` → `com.agentcompanion.agent`，并完整沿用 Emby 凭证、卡片存档、计划提示标记段以及旧 `CODEX_COMPANION_*` 环境变量。

</details>

---

## 内置卡片

6 张内置卡片与用户自行安装的插件使用同一套规范，可在卡片区设置（齿轮）里自由开关与拖拽排序。

| 卡片 | 用途 | 适用宿主 | 默认 |
|---|---|---|---|
| **任务看板** | 集中跟踪多会话状态、计划进度、带 Token 与输出速度的多泳道 Trace，`⌥Tab` / `⌥J` 极速切换 | ChatGPT、Antigravity、T3 Code | 开启 |
| **额度** | 剩余额度与重置倒计时：ChatGPT（`codex app-server`）、Antigravity（Gemini + Claude / GPT）与 T3 Code 里已授权的各 Provider，均采用紧凑单色进度条 | ChatGPT、Antigravity、T3 Code | 关闭 |
| **代理状态** | 单行状态条实时显示启动代理与本机端口连通性，未走代理时支持一键以代理重启 | ChatGPT、Antigravity、T3 Code | 开启 |
| **红果短剧** | 推荐瀑布流、搜索、片单折叠、选季选集、自动连播与倍速记忆（免登录无广告，需 FFmpeg） | ChatGPT、Antigravity、T3 Code | 开启 |
| **Emby** | 自建 Emby 客户端：多服务器、媒体库、续播、选源、字幕与播放进度上报 | ChatGPT、Antigravity、T3 Code | 开启 |
| **待办** | 纯手工维护的清单，视觉与任务看板同一套，三个宿主共用一份 | ChatGPT、Antigravity、T3 Code | 关闭 |

### 任务看板与实时 Trace

同时跑多个 Agent 任务时，不再需要挨个点开会话查进度：

- **待办优先排序** — 等你回答/授权、已中断或超过 15 分钟无响应的会话排最前，其次是未读新回复和进行中任务；侧栏同步标出任务色。
- **多泳道执行 Trace** — 鼠标停在任务上弹出可缩放时间线，按「计划 / 模型 / 命令 / 文件 / 子代理 / 你」分道展示，并给出每个回合的输出 token 与 token 速度（输出 ÷ 模型用时）；同一泳道内的并发工具调用自动分行排布，文字不重叠。
- **快捷键直达（macOS）** — 按住 `⌥` 连按 `Tab` 呼出最近使用排序的会话切换器（卡片收起时也能用，支持数字键 `1–9`、`W` 移出、`Z` 撤销）；按 `⌥J` 直接跳到下一个需要你处理的会话。
- **计划进度与自动加入** — 自动展示计划步骤进度条，并可选让桌面端新开的会话自动加入看板。
- **Agent 控制面** — Agent 可以在终端里读写同一份看板：`agent-companion board list|get|add|rename|archive|… --json`（一次执行一次退出，读操作不写盘、不启动宿主，输出经白名单脱敏）、任意卡片动作 `agent-companion action <卡片> <动作>`，`agent-companion skills install --all` 把现成的 `task-board` Agent Skill 装进各宿主的 Skill 目录。

![任务看板与单会话实时 Trace](assets/readme/task-board-trace.png)

<img src="assets/readme/task-board-switcher.png" alt="Option+Tab 会话切换器" width="460" />

### 原生级三宿主体验

- **ChatGPT** — 顶栏入口图标自动对齐官方图标的颜色与线宽；卡片支持独立抽屉或排在原生 Summary 摘要下方。
- **Antigravity** — 顶栏入口紧贴 Overview 开关左侧（新建会话等无 Overview 页面自动挂到右上角 `⋮` 旁，不遮挡底部发送按钮），以无框羽化毛玻璃浮层（`⌥⌘J`）叠在对话右侧，窄屏下依然清晰不遮字。
- **T3 Code** — Companion 进入原生右侧面板槽位（会话详情的位置），同宽、复用原生毛玻璃表面，与会话详情互斥；顶栏开关照抄原生按钮的外观与按下状态。

### 边看边等（红果短剧 / Emby）

红果播放器顶部可以选画质和视频线路。默认直连，缓冲耗尽后会从卡点重连，自动模式会尝试更低码率，手动选档则保持当前画质。选择「代理」只让红果视频走 Companion 设置里的本机 HTTP 代理端口，连播下一集时沿用线路，画质重新设为自动。

等长任务跑完的间隙在卡片里看剧或看片（含全屏），一旦看板上有任务等你授权或回复，视频会自动暂停并弹出提醒——点**「去处理」**（或按 `⌥J`）直接退出全屏跳回对应会话。

![在红果卡片里看剧时，任务需要你会自动暂停并弹窗提醒，点「去处理」直达会话](assets/readme/demo-hongguo.gif)

<details>
<summary><strong>更多细节：任务看板快捷键、长任务先列计划与 Antigravity / T3 Code 数据源</strong></summary>

- **快捷键定制**：可在任务看板设置里关闭快捷键、把 `⌥` 换成 `⌃`（`⌃Tab` / `⌃J`，适配 AltTab 用户），或让切换器一并列出看板外最近打开过的会话。
- **长任务先列计划**（仅 ChatGPT，默认关闭，开启前需明确确认）：在 `~/.codex/AGENTS.md`（或非空 `AGENTS.override.md`）追加带标记提示，并在 `~/.codex/config.toml` 写入带标记的 `[tools.update_plan] enabled = true`（已自行配置 `update_plan` 时不覆盖）。关闭开关或卸载时自动清理。
- **Antigravity 会话**：只读解析 `~/.gemini/antigravity/` 的会话摘要库与步骤记录，看板单独保存在 `task-board-antigravity.json`；自动加入只收桌面端会话，不收 `agy` 命令行会话。
- **T3 Code 会话**：只读 `~/.t3/userdata/statev2.sqlite`（绝不读 `secrets/`、绝不写库），看板单独保存在 `task-board-t3-code.v2.json`。Trace 的 Token 以 T3 Code 自己记录的回合用量为准；进行中回合与每次响应的速度从 Provider 本机日志增量读取（Codex rollout、按配置的 `CLAUDE_CONFIG_DIR` 找到的 Claude 项目日志）。T3 Code 里的 Antigravity 回合结束前显示「—」。

</details>

<details>
<summary><strong>更多细节：Emby 播放路径与红果短剧说明 / 合规提示</strong></summary>

- **Emby**：`emby.json`（`0600`）只存服务器与用户元信息，`AccessToken` 存入系统凭证库（`agent-companion.emby`），密码绝不落盘。播放依次优先 CDP 媒体拦截原生直放与 H.264/AAC HLS，仅对 HEVC、EC-3、超高码率或 PGS/VobSub/DVB 图形字幕经本机 FFmpeg 转本地按需 fMP4-HLS（`LocalHlsSession` + `hls.js`；SRT/WebVTT/ASS/SSA 独立渲染不重编码）。连接前可用只读探针验证：`npm run probe:emby -- --server https://emby.example.com --username alice --search 三体`。
- **红果短剧**：经随包分发的非官方 wasm SDK [openhongguo](https://github.com/beilunyang/openhongguo) 以本机匿名设备档案（`hongguo/anonymous.json`）拉取公开片源，并经本机 FFmpeg 解密转封装播放（播放期间签名地址与 `-decryption_key` 会出现在本机 FFmpeg 命令行参数中，同一系统用户的进程可见）。内容与规则可能随时变化，请自行确认所在地法律、站点条款及内容权利；本项目不提供、托管或授权任何视频内容。

</details>

---

## 插件系统

Agent Companion 采用类似 Vim / Zsh 的去中心化插件机制：不运营中心市场，也不需要重新构建宿主或平台。

### 安装与管理社区卡片

在 GitHub 搜索 topic [`agent-companion-card`](https://github.com/topics/agent-companion-card) 发现社区卡片：

```sh
agent-companion cards install owner/agent-companion-card-pomodoro        # GitHub owner/repo
agent-companion cards install owner/agent-companion-card-pomodoro@v1.0.0 # 固定到 tag、分支或 commit
agent-companion cards install ./my-local-card                            # 从本地目录安装
agent-companion cards list                                               # 查看启用、关闭与加载失败的卡片
agent-companion cards update                                             # 更新未固定版本的卡片
agent-companion cards remove <id> [--purge]                              # 卸载（--purge 同时删卡片数据）
```

新安装的卡片**默认关闭**，在 Companion 设置里开启即可，也可以直接在设置的「插件」一节卸载自己安装的卡片（可选同时删除数据）。后台服务运行中时，安装、更新与卸载几秒内热生效。

### 让 AI 为你写一张卡片

装好 `agent-companion` 后，在任意目录打开 **ChatGPT**、**Antigravity** 或 **T3 Code**，把下面这段自包含提示词直接发给它（按需替换功能描述即可）：

```text
请用本机已安装的 agent-companion CLI 为我开发一张「番茄钟」卡片插件并热加载到界面里：
1. 先执行 `agent-companion cards create pomodoro --title "番茄钟"` 生成标准骨架，
   并通过 `agent-companion cards list --json` 查看本机内置卡片目录（以及规范文档
   https://raw.githubusercontent.com/foriLLL/agent-companion/main/cards/README.md ）作为参考。
2. 功能要求：25 分钟专注、5 分钟休息，支持开始/暂停/重置，并把今天完成的番茄数存进 `ctx.storage`；
   界面只在 `ctx.root`（ShadowRoot）内渲染，复用 `--cc-*` 主题变量适配亮暗色，事件与定时器统一经 `ctx.effects` 管理。
3. 写完后在插件目录执行 `agent-companion cards build && agent-companion cards link .` 完成打包与软链热加载，
   然后提醒我去 Companion 设置里开启「番茄钟」。
```

也可以手动生成骨架并热开发：

```sh
agent-companion cards create pomodoro --title 番茄钟   # 需要后台服务时加 --service
cd pomodoro                                            # 编辑 renderer.mjs（以及 service.mjs）
agent-companion cards build                            # 打包界面 → renderer.js
agent-companion cards link .                           # 软链进卡片目录，之后每次 build 几秒内热生效
```

### 包结构与能力声明

| 文件 | 必需 | 说明 |
|---|---|---|
| `manifest.json` | 是 | 卡片清单：`id`、标题、`apiVersion`、布局、生命周期、存档范围、所需能力、可选 `hosts` |
| `renderer.mjs` → `renderer.js` | 是 | 页面入口，导出 `mount(ctx)`（及可选 `settings(kit)`），渲染在独立 `ShadowRoot` 内 |
| `service.mjs` | 否 | 可选后台服务，导出 `createService(api)`，对外以 `<卡片 id>.<方法名>` 暴露给本卡 |

卡片按需在清单中声明平台能力，未声明的能力不会出现在 `ctx` 上：

| 能力 | 提供的平台接口 |
|---|---|
| `storage` | 带版本号与校验的本地持久化（`target`、`session` 或后台可写的 `global`） |
| `rpc` | 调用本卡 `service.mjs` 的命名空间 RPC，卸载时自动取消在途请求 |
| `threads` | 读取宿主会话列表、给侧栏条目打色标并跳转打开会话 |
| `overlay` | 在卡片外框之外弹出顶层浮层（Trace 与 `⌥Tab` 切换器使用） |
| `attention` | 发送提醒，可在卡片有视频播放时自动暂停并支持一键「去处理」 |
| `host` | 获取当前宿主标识（`codex` \| `antigravity` \| `t3-code`）及宿主数据接口（如 Antigravity / T3 Code 模型额度） |

完整开发与发布规范见 **[cards/README.md](cards/README.md)** 与 **[AGENTS.md](AGENTS.md)**。

---

## 工作原理

```mermaid
flowchart LR
  subgraph OS["常驻后台服务 (launchd / systemd)"]
    Agent["Agent 运行时<br/>状态机 · 热更新"]
    Native["companion-native<br/>macOS 原生助手"]
    Services["卡片服务注册表<br/>内置 · 用户插件"]
    Agent <--> Native
    Agent <--> Services
  end

  subgraph Host["宿主桌面端 (ChatGPT / Antigravity / T3 Code)"]
    CDP["本机回环 CDP<br/>127.0.0.1"]
    Page["卡片平台外壳<br/>Shadow DOM"]
    CDP <--> Page
  end

  Agent <-->|"注入与隔离 RPC"| CDP
  Services -.->|"会话 · 媒体代理"| Local["本机数据与<br/>系统凭证库"]
```

- **安全自动重开（macOS / Windows）**：`companion-native`（macOS 经 `NSWorkspace`，Windows 经 Win32 PEB/窗口检测与 MSIX `AppExecutionAlias` 解析）仅对刚启动 30 秒内的单个普通实例（含后台启动与更新重启）请求温和退出（`NSRunningApplication.terminate()` / `WM_CLOSE`，绝不强杀），再以本机随机调试端口重开并注入（后台实例不激活重开）；已运行中的基线会话与已处理实例 key 会持久化到 `runtime.json`，不会被自动打断。
- **分级宿主适配**：顶栏锚点与布局让位按稳定性分级降级，宿主页改版时也能保底可用；ChatGPT 升级后可运行 `npm run check:host` 只读自检。
- **自动更新**：Homebrew 安装每 6 小时检查一次 GitHub Release，发现新正式版后后台升级并重启后台服务（不重启 ChatGPT / Antigravity / T3 Code，视频播放中会等播完再重启）。

---

## 安全与隐私

- **仅限本机回环**：CDP 调试端口强制绑定 `127.0.0.1` 随机端口，绝不暴露到局域网或公网。
- **插件安全边界**：用户安装的卡片以当前用户权限运行、无沙箱，Agent Companion 不审核或签名第三方插件；请只安装信任来源并建议固定 `@tag`。**关闭的插件不运行任何代码**（界面不注入、后台服务不加载）。
- **凭证隔离**：Emby Token 存于系统凭证库（`agent-companion.emby`），仅发往配置的 Emby 源站，不进入 DOM、媒体 URL、FFmpeg 命令行或日志。
- **零遥测**：本地会话记录（`~/.codex`、`~/.gemini/antigravity`）只读不上传；检查更新仅请求 GitHub Release，User-Agent 只带 `agent-companion/<版本号>`。
- **锁定依赖与媒体校验**：依赖版本由 `package-lock.json` 精确锁定，运行时不加载外部 CDN 脚本；跨源媒体 CDN 强制 HTTPS 及 DNS/公网 IP 校验。
- **已知例外**：红果短剧播放期间，签名地址与内容密钥需经命令行参数传给本机 FFmpeg，同一系统用户的其他进程可见。

安全漏洞请按 **[SECURITY.md](SECURITY.md)** 私下报告。

---

## 已知边界

- **Linux** 为预览版（登录后会话页的卡片布局尚未完整验证）；**Windows** `Alt+Tab` 由系统保留，任务看板键盘切换器仅在 macOS 启用。
- **Antigravity** 为 macOS / Windows 预览版；任务看板按字段号解析本地 protobuf 摘要库，Antigravity 升级改动格式时可能需要跟进适配。
- **T3 Code** 为 macOS / Windows 预览版；任务看板只读 T3 Code 本机 SQLite 投影，T3 Code 改动表结构时可能需要跟进适配；远端环境的会话显示为不可用。
- 安装前已在运行且未带调试参数的宿主，需要手动重开一次（Antigravity 可用 `agent-companion antigravity --restart`，T3 Code 可用 `agent-companion t3code --restart`）。
- Emby 不支持 Emby Connect、Live TV、音频库、DRM 及自签名 HTTPS 证书。
- 宿主 DOM 改版后可能出现局部样式降级，可运行 `npm run check:host` 检查。

---

## 开发与卸载

<details>
<summary><strong>常用开发命令</strong></summary>

```sh
npm test                                         # 使用 Node 内置测试运行器（不要用 bun test）
npm run smoke                                    # Chromium 冒烟测试
node scripts/smoke-codex-adapter.mjs             # ChatGPT 适配分级冒烟
node scripts/smoke-antigravity-adapter.mjs       # Antigravity 适配分级冒烟
node scripts/smoke-t3-code-adapter.mjs           # T3 Code 适配冒烟
npm run check:host                               # ChatGPT 升级后只读适配自检
npm run card:create -- my-card --title 我的卡片  # 生成内置卡片骨架
node src/cli.mjs agent                           # 前台运行后台服务
node scripts/build-native.mjs                    # 重新编译 macOS 原生助手
npm run release -- X.Y.Z                         # 发版：改版本号、整理 CHANGELOG、提交并打 tag（不推送）
```

开发规范见 [AGENTS.md](AGENTS.md) 与 [CONTRIBUTING.md](CONTRIBUTING.md)。

</details>

<details>
<summary><strong>卸载方式</strong></summary>

- **Homebrew 安装**：
  ```sh
  agent-companion agent uninstall
  brew uninstall agent-companion && brew untap foriLLL/agent-companion
  ```
- **源码安装**：
  ```sh
  node src/cli.mjs agent uninstall
  ```
  之后删除仓库目录即可。
- **彻底清除数据（可选，不可恢复）**：手动删除 `~/Library/Application Support/agent-companion/`（macOS）、`%APPDATA%\agent-companion\`（Windows，DPAPI 加密的 Emby 凭据也在其中）或 `~/.config/agent-companion/`（Linux）；macOS 另需在「钥匙串访问」中删除 `agent-companion.emby`。

</details>

---

## 参与贡献与许可

欢迎提交 Issue 与 PR，详见 [CONTRIBUTING.md](CONTRIBUTING.md)、[CHANGELOG.md](CHANGELOG.md) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

本项目基于 [MIT License](LICENSE) 开源。

---

<sub><strong>免责声明：</strong>Agent Companion 是独立的非官方项目，与 OpenAI、ChatGPT、Codex、Google、Antigravity、T3 Code、字节跳动、红果短剧及 Emby 均无隶属、授权或背书关系；相关名称和商标归各自权利人所有。</sub>
