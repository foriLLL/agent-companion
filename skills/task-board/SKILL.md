---
name: task-board
description: 查看和管理 Agent Companion 任务看板（Codex / Antigravity / T3 Code）：任务状态、当前活动、计划进度、泳道 Trace，以及加入、改名、分组、颜色、置顶、已读、归档、移除与撤销。用户提到「任务看板」「看板上的任务」「把这个会话加到看板」「归档 / 改名 / 分组某个任务」时使用。
---

# 任务看板（Agent Companion）

只通过 `agent-companion board … --json` 读写看板。命令一次执行一次退出，不需要后台服务，也不会启动、注入或重启任何宿主应用。

## 先找到 CLI 入口

1. 优先用 PATH 上的 `agent-companion`（`command -v agent-companion` 有输出即可）。
2. 不在 PATH 上时，改用安装这个 Skill 时生成的受管入口（启动的是同一个程序），按系统取第一个存在的：
   - macOS：`"$HOME/Library/Application Support/agent-companion/bin/agent-companion"`
   - Linux：`"${XDG_CONFIG_HOME:-$HOME/.config}/agent-companion/bin/agent-companion"`
   - Windows：`"%APPDATA%\agent-companion\bin\agent-companion.cmd"`
3. 都找不到时停下来，请用户运行 `agent-companion skills install --host <宿主>`（或重新安装 Agent Companion）后再试；
   不要猜别的路径，也不要绕过 CLI 去读数据文件。

下面命令里的 `agent-companion` 都换成第 1 或第 2 步找到的入口。

## 规则

1. **禁止**直接读写看板 JSON 文件、宿主的会话数据库或任何凭证目录；所有操作都走 CLI。
2. 先确认宿主：`agent-companion board hosts --json`。返回里 `context` 不为 null 时可以省略 `--host`；否则每条命令都带 `--host <codex|antigravity|t3-code>`。
3. 先定位再修改：用 `list` / `get` / `sessions` 拿到准确的任务 id（完整 id、别名或唯一前缀都行）。
4. 结果是 `AMBIGUOUS_TASK` 时，把 `error.candidates` 列给用户选择，**不要猜**。
5. 修改前记下 `revision`，修改时带 `--if-revision <revision>`；遇到 `REVISION_CONFLICT` 说明看板刚被别人改过，重新 `list` 后再决定。
6. 修改后向用户报告新的 `revision` 和任务摘要（名字、状态、分组、是否归档）。
7. `read` 只推进已读水位，**不代表**批准任何操作；需要审批的事仍请用户在宿主里处理。

## 常用命令

```bash
agent-companion board hosts --json
agent-companion board list --host codex --json              # 活跃任务（含 activity / plan / unread）
agent-companion board list --host codex --archived --json   # 看板归档
agent-companion board sessions --host codex --query 关键词 --json
agent-companion board get <id> --host codex --trace --json  # 单个任务 + 最近回合的 Trace

agent-companion board add <会话 id> --host codex --json
agent-companion board rename <id> "新标题" --host codex --if-revision <n> --json
agent-companion board rename <id> --reset --host codex --json   # 恢复宿主标题
agent-companion board group <id> "本周交付" --host codex --json
agent-companion board group <id> --reset --host codex --json
agent-companion board color <id> 3 --host codex --json          # 0–7
agent-companion board pin <id> --host codex --json              # --off 取消置顶
agent-companion board read <id> --host codex --json
agent-companion board archive <id> --host codex --json          # 保留标题、分组、颜色与位置
agent-companion board unarchive <id> --host codex --json
agent-companion board close <id> --host codex --json            # 已读 + 归档
agent-companion board remove <id> --host codex --json           # 返回 removed.token
agent-companion board restore <撤销令牌> --host codex --json
```

任何引用 `<id>` 的命令都可以改用 `--query <名字里的词>`，其余位置参数照常跟在后面：

```bash
agent-companion board rename --query 播放器 "新标题" --host codex --json
agent-companion board group --query 发布 "本周交付" --host codex --json
agent-companion board color --query 发布 2 --host codex --json
```

`--host`、`--json` 等参数每条命令只写一次（重复或缺值会报 `INVALID_ARGUMENT`）。`agent-companion board --describe` 输出全部动作的参数 Schema。

## 结果怎么读

- 任务：`name`（看板标题）、`status` / `hostStatus`（宿主里的会话状态：running、asking、idle、stopped、interrupted、stalled、archived、missing）、
  `activity`（`{ kind, label, category? }`：只有类别与通用说明，例如 command / tool / waitingInput / waitingApproval，不含具体命令或参数）、
  `plan`（`completed` / `total` / `steps`）、`unread`、`group`、`color`、`pinned`、`archived`、`archivePending`（宿主已归档、看板还没归档）。
- `get --trace` 的 Trace 只有泳道、段落类型、时间、是否失败与子 Agent 关联；回合 `status` 为 completed、failed、interrupted、stopped、stalled 或 running。
- 失败时 stdout 是 `{ "error": { "code", "message", "candidates"?, "revision"? } }`，退出码 1。错误码：
  `UNKNOWN_HOST`、`INVALID_ID`、`NOT_FOUND`、`AMBIGUOUS_TASK`、`REVISION_CONFLICT`、`BOARD_CORRUPT`、`FILE_LOCKED`、`UNSUPPORTED`
  （以及参数错误 `INVALID_ARGUMENT`、容量上限 `TASK_BOARD_FULL` / `ARCHIVE_FULL`）。
- `BOARD_CORRUPT`：看板文件无法安全读取，CLI 已拒绝写入；如实告诉用户，不要尝试修文件。`FILE_LOCKED`：稍后重试一次。
