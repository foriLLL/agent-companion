# Agent Companion

Agent Companion 在 Paseo 里提供任务视图、待处理提醒，以及（桌面端与网页端）红果短剧和 Emby 播放面板。

## 任务（桌面、网页、手机）

- 侧栏视图「任务」：把当前 host 上的 Agent 分成待处理、进行中、失败、已完成、其他五组。
  点击一行打开该 Agent；每行可以置顶或取消置顶，失败和已完成的行可以标记已处理。
  置顶与已处理记在 Agent 的 metadata 上（`agent-companion.pinnedAt`、`agent-companion.handledAt`）。
  后台 helper Agent 不显示。
- 工作区行徽标：有 Agent 等你审批时显示「待审批」，工作区在等输入时显示「等待输入」，有未处理的失败时显示「出错」。
- 命令面板「跳到下一个待处理 Agent」：在待审批的 Agent 之间按看板顺序轮流打开。
- 提醒：Agent 请求审批或提问、回合完成或失败时，按设置里的级别发系统通知，点开通知进入该 Agent。
  级别为「通知并暂停播放」时，正在播放的红果或 Emby 面板会先暂停，再显示带「去处理」按钮的提示条。
  同一次审批、同一个回合只提醒一次；用户取消的回合和后台 Agent 不提醒。
- 长任务先列计划（默认关闭）：打开后，每次打开交互式 Agent 时追加一段系统提示，要求 3 步以上的任务先用计划工具列计划。
  不改 `~/.codex/AGENTS.md`、`config.toml` 或其它全局文件。

## 红果短剧与 Emby（只在桌面端和网页端）

- 入口：工作区标题栏的媒体按钮、命令面板、侧栏底部，以及工作区面板。iOS 与 Android 不注册这些入口。
- 面板沿用 Agent Companion 的红果、Emby 卡片界面，挂在面板内的 Shadow DOM 里，颜色跟随 Paseo 主题。
- 播放清单、视频分片和封面经插件的二进制 RPC 从 daemon 传到客户端，不开放本机端口，
  所以连接远程 daemon 的客户端也能播放。
- 关闭面板、断开连接或停止插件时，daemon 结束该面板的播放会话、FFmpeg 进程并删除临时目录。
- Emby 的 AccessToken 只存在系统凭证库（macOS 钥匙串、Windows DPAPI、Linux Secret Service），
  不写进 Paseo 设置、日志或命令行参数。服务器地址等连接信息存在 Agent Companion 数据目录的 `emby.json`（权限 0600）。
- 红果的签名播放地址与内容密钥只作为 FFmpeg 参数传入，播放期间同一用户的进程可见。
- 本地转码使用系统里已安装的 FFmpeg（PATH、常见包管理器路径或 `AGENT_COMPANION_FFMPEG`）。插件不带 FFmpeg。

## 设置

「设置 → Agent Companion」里有：任务、红果、Emby 三个开关；需要你处理时与回合结束时的提醒级别
（不提醒 / 通知 / 通知并暂停播放）；长任务先列计划；一条测试提醒；以及 FFmpeg、红果运行时和打开中播放会话的诊断信息。
设置存在 daemon 上，同一 host 的所有客户端共用。关掉红果或 Emby 时，正在播放的会话立即结束。
