# Agent Companion

Agent Companion 在 Paseo 里提供任务视图、待处理提醒，以及（桌面端与网页端）红果短剧和 Emby 播放面板。

## 任务（桌面、网页、手机）

- 侧栏视图「任务」：把已连接 host 上的 Agent 分成待处理、进行中、失败、已完成、其他五组。
  点击一行打开该 Agent；每行右侧的置顶、已处理按钮是独立的点击区域（已处理只出现在失败和已完成的行上）。
  置顶与已处理记在 Agent 的 metadata 上（`agent-companion.pinnedAt`、`agent-companion.handledAt`）。
  后台 helper Agent 不显示。
- 工作区行徽标：只统计该工作区所在 host 的 Agent。有 Agent 等你审批时显示「待审批」，工作区在等输入时显示「等待输入」，有未处理的失败时显示「出错」。
- 命令面板「跳到下一个待处理 Agent」：在当前 host 的待审批 Agent 之间按看板顺序轮流打开。
  刚启动或重连时 Agent 列表晚到几秒也能跳转；关闭「任务」后不跳转。
- 提醒：Agent 请求审批或提问、回合完成或失败时，按设置里的级别发系统通知，点开通知进入该 Agent。
  级别为「通知并暂停播放」时，正在播放的红果或 Emby 面板会先暂停，再显示带「去处理」按钮的提示条。
  同一次审批、同一个回合只提醒一次；用户取消的回合和后台 Agent 不提醒。修改提醒设置立即生效。
- 长任务先列计划（默认关闭）：打开后，每次打开交互式 Agent 时追加一段系统提示，要求 3 步以上的任务先用计划工具列计划。
  不改 `~/.codex/AGENTS.md`、`config.toml` 或其它全局文件。

## 红果短剧与 Emby（只在桌面端和网页端）

- 入口：工作区标题栏的媒体按钮（新建的工作区自动出现，归档或删除后撤掉）、命令面板、侧栏底部，以及工作区面板。
  iOS 与 Android 不注册这些入口，设置页里也不显示红果和 Emby 的开关。
- 面板沿用 Agent Companion 的红果、Emby 卡片界面，挂在面板内的 Shadow DOM 里，颜色跟随 Paseo 主题。
  切换界面语言时正在播放的卡片与播放器保持不动，卡片里的文字在下次打开面板时换成新语言；
  断线超过 15 秒后重连，卡片按新会话重新加载。
- 播放清单、视频分片和封面经插件的二进制 RPC 从 daemon 传到客户端，不开放本机端口，
  所以连接远程 daemon 的客户端也能播放。慢的请求（首个分片、拖动进度后的分片、打开播放）每 20 秒续取一次，
  不受 Paseo 插件请求 30 秒超时的限制；切集、关闭、取消或连接中断时 daemon 中止对应的那一个请求，
  已经打开但还没交给面板的播放会立即结束。
- Emby 只读取当前账号交给面板的封面和正在播放的视频清单及其引用的分片；其它地址、重定向到别处的请求、
  未标明类型或类型不符的响应一律拒绝。
- 关闭面板、断开连接或停止插件时，daemon 结束该面板的播放会话、FFmpeg 进程并删除临时目录。
- Emby 的 AccessToken 只存在系统凭证库（macOS 钥匙串、Windows DPAPI、Linux Secret Service）。
  Linux 上没有可用的 Secret Service（未安装 `secret-tool` 或没有 D-Bus 会话）时，登录直接报错，不会退回到明文文件。
  AccessToken 不写进 Paseo 设置或日志。Windows 与 Linux 经标准输入交给系统凭证工具；
  macOS 是已知例外：`security add-generic-password` 不支持从标准输入读口令，写入钥匙串时 token 作为 `-w` 参数传入，
  写入的瞬间同一用户的进程可以在进程列表里看到。服务器地址等连接信息存在 Agent Companion 数据目录的 `emby.json`（权限 0600）。
- 与 Agent Companion 的 Codex 注入版同时运行时，两边共用同一份 Emby 服务器列表和红果片单；
  写入时加跨进程文件锁并先重读再合并，不会互相覆盖。
- 红果的签名播放地址与内容密钥只作为 FFmpeg 参数传入，播放期间同一用户的进程可见。
- 红果运行时（openhongguo 与 WASM）内嵌在插件里，首次使用时按内容哈希解到 Agent Companion 数据目录的
  `paseo/openhongguo/` 下，插件目录搬到哪里都不影响。
- 本地转码使用系统里已安装的 FFmpeg（PATH、常见包管理器路径或 `AGENT_COMPANION_FFMPEG`）。插件不带 FFmpeg。

## 设置

「设置 → Agent Companion」里有：任务、红果、Emby 三个开关（手机上只有任务）；需要你处理时与回合结束时的提醒级别
（不提醒 / 通知 / 通知并暂停播放）；长任务先列计划；一条测试提醒（不指向任何 Agent，所以没有「去处理」）；
以及（桌面端与网页端）FFmpeg、红果运行时和打开中播放会话的诊断信息。
设置存在 daemon 上，同一 host 的所有客户端共用。关掉红果或 Emby 时，正在播放的会话立即结束。

## 安装

从 Git 仓库安装时，Paseo 按 `paseo-plugin.json` 的 `build` 步骤安装依赖并把共享核心构建进插件目录，daemon 所在机器需要 Node.js 22 与 npm。
构建步骤会连同开发依赖一起安装，即使 daemon 以 `NODE_ENV=production` 运行也能构建；插件目录之后被 Paseo 整体搬到安装位置也不受影响。
