<div align="center">

# Agent Companion

**A customizable card platform for optimizing AI Agent desktop workflows.**

Inject an extensible card workbench into **ChatGPT**, **Antigravity**, and **T3 Code** — ships with **Task Board**, **Hongguo**, and **Emby** built in, running seamlessly in the background after one install.

<p>
  <a href="https://github.com/foriLLL/agent-companion/releases/latest"><img src="https://img.shields.io/github/v/release/foriLLL/agent-companion?style=flat-square&color=2f9e6e" alt="Latest Release" /></a>
  <a href="https://github.com/foriLLL/agent-companion/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/foriLLL/agent-companion/ci.yml?branch=main&style=flat-square&label=CI" alt="CI" /></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux%20(preview)-555?style=flat-square" alt="Platform" />
  <a href="LICENSE"><img src="https://img.shields.io/github/license/foriLLL/agent-companion?style=flat-square" alt="License" /></a>
  <a href="https://github.com/topics/agent-companion-card"><img src="https://img.shields.io/badge/plugins-agent--companion--card-0ea5e9?style=flat-square" alt="Card Plugins" /></a>
</p>

**English** · [简体中文](README.zh-CN.md)

[Quick Start](#quick-start) · [Built-in Cards](#built-in-cards) · [Plugin System](#plugin-system) · [Architecture](#architecture) · [Security](#security--privacy)

</div>

<br/>

![Agent Companion inside ChatGPT: multi-session task board, hover Trace timeline, and one-click session jump](assets/readme/demo-task-board.gif)

> **Languages:** Built-in English & Simplified Chinese UI — auto-detects host language by default, and can be switched anytime in Companion Settings.

---

## Why Agent Companion?

When running multiple AI Agent sessions in parallel, two everyday moments stand out:

- **Tracking parallel agents & switching between them** — Checking which agent finished or got blocked waiting for input means clicking through sidebar threads one by one. **Task Board** pins active sessions into one priority list with live hover Traces, `⌥Tab` instant switching, and `⌥J` to jump straight to agents waiting on you.
- **Putting idle wait time to good use** — Complex turns take minutes; staring at a spinner is boring, yet switching apps makes it easy to miss an approval prompt. Built-in **Hongguo** (no login, no ads) and **Emby** let you watch short dramas or videos right beside your chat — automatically pausing with an alert the moment a task needs you, so you can jump straight back in one click.

---

## Supported Hosts & Platforms

| Host | macOS (Apple Silicon / Intel) | Windows (x64 / ARM64) | Linux (x64 / ARM64) |
|---|---|---|---|
| **ChatGPT Desktop** | **Supported** — `launchd` agent auto-reopens fresh launches (≤ 30s, foreground or background) with a loopback CDP port | **Supported** — Task Scheduler background service + `companion-native.exe` safe auto-reopen for Store/desktop fresh launches (≤ 30s) | **Preview** — overrides `chatgpt.desktop` menu entry + `systemd --user` service (no auto-quit) |
| **Antigravity** | **Preview** — same native auto-reopen on fresh launch & updates (≤ 30s, foreground or background), or `agent-companion antigravity [--restart]` | **Preview** — same native auto-reopen on fresh launch (≤ 30s), or `node src/cli.mjs antigravity [--restart]` (toggle with `Ctrl+Alt+J`) | — |
| **T3 Code** | **Preview** — same native auto-reopen on fresh launch (≤ 30s), or `agent-companion t3code [--restart]` | **Preview** — same native auto-reopen on fresh launch (≤ 30s), or `node src/cli.mjs t3code [--restart]` | — |

Using [Paseo](https://paseo.sh)? The task board, usage and Emby cards are also available as a separate Paseo plugin: [paseo-agent-companion](https://github.com/foriLLL/paseo-agent-companion).

---

## Quick Start

### macOS (Homebrew — Recommended)

```sh
brew tap foriLLL/agent-companion https://github.com/foriLLL/agent-companion
brew trust --formula foriLLL/agent-companion/agent-companion
brew install agent-companion
agent-companion agent install
```

Homebrew installs Node.js and FFmpeg automatically, builds the native macOS helper, and keeps the background service updated on new releases. Reopen **ChatGPT**, **Antigravity**, or **T3 Code** once after installing to load the card workbench.

> **Why is `brew trust` safe & how does injection work?** Agent Companion **never modifies `app.asar` or breaks app signatures** — it opens a loopback-only (`127.0.0.1`) ephemeral CDP port, stores Emby tokens in the OS credential store, sends zero telemetry, and is 100% MIT open source (Homebrew 7 requires `brew trust` for any third-party tap). See [Security & Privacy](#security--privacy) for details.

### From Source (macOS / Windows / Linux)

```sh
git clone https://github.com/foriLLL/agent-companion.git
cd agent-companion
npm ci
npm start
```

`npm start` generates card bundles, compiles the native helper (Xcode Command Line Tools on macOS; built-in `.NET Framework` `csc.exe` on Windows, zero extra SDK required), checks FFmpeg, and registers the login background service (`launchd` on macOS, Task Scheduler + windowless `agent-runner.exe` on Windows, `systemd --user` + desktop entry on Linux). Keep the repository in place after installing; update anytime with `git pull && npm ci && npm start`.

<details>
<summary><strong>Requirements, Windows / Linux notes &amp; optional FFmpeg / HDR setup</strong></summary>

- **Hosts**: ChatGPT desktop app on macOS (`/Applications/ChatGPT.app`), Windows Store/MSIX ChatGPT/Codex (`%LOCALAPPDATA%\Microsoft\WindowsApps\chatgpt-desktop.exe`, override with `AGENT_COMPANION_CODEX_APP`), or official deb/rpm on Linux (`/usr/lib/chatgpt/ChatGPT`, override with `AGENT_COMPANION_CODEX_EXECUTABLE`), Google Antigravity on macOS / Windows (`2.35+`), and T3 Code on macOS / Windows (override with `AGENT_COMPANION_T3_CODE_APP`).
- **Source builds**: `git`, Node.js `22+`, npm (pinned Bun is included in devDependencies), and Xcode Command Line Tools (`xcode-select --install`) on macOS; Windows compiles natively via built-in `csc.exe` and needs Node.js `22.15+` (the Task Board reads Antigravity's session database with the built-in `node:sqlite` and Codex's zstd-compressed sessions).
- **Windows**: if PowerShell refuses to run `npm` ("running scripts is disabled on this system"), run the same commands as `npm.cmd ci` / `npm.cmd start`, or use Command Prompt. Registers a least-privilege logon Scheduled Task (`Agent Companion`) hosted by windowless `agent-runner.exe` (no admin required); Emby tokens are protected with Windows DPAPI; notifications use WinRT Toast; Antigravity popover toggle shortcut is `Ctrl+Alt+J` (`⌥⌘J` on macOS).
- **Linux**: requires `systemd --user`; optional `notify-send` (reopen notifications) and `secret-tool` (Emby token storage; falls back to a `0600` file). Writes `~/.config/systemd/user/agent-companion-agent.service` and `~/.local/share/applications/chatgpt.desktop` (refuses to overwrite a custom entry). Always launch from the application menu; `chatgpt` from a terminal will not carry debugging flags.
- **FFmpeg**: required for Hongguo playback and for Emby HEVC, EC-3, MKV, very high-bitrate streams, or image-based subtitles (not required for Task Board, Usage, Proxy, or Emby HLS/compatible MP4). Not bundled; resolved from `AGENT_COMPANION_FFMPEG`, `PATH`, or standard package-manager paths (`npm start` auto-installs via Homebrew on macOS and WinGet `Gyan.FFmpeg` on Windows when available; Windows uses `D3D11VA` + `NVENC`/`AMF`/`QSV`/`MediaFoundation` hardware acceleration automatically).
  - Dolby Vision (P5/P8 RPU → BT.709 SDR) and HDR10/HLG tone-mapping require `libplacebo`: `brew install ffmpeg-full molten-vk` on macOS, or full-build `winget install Gyan.FFmpeg` (not `Essentials`) on Windows.
- **Data directories**: `~/Library/Application Support/agent-companion/` (macOS) · `%APPDATA%\agent-companion\` (Windows) · `~/.config/agent-companion/` (Linux).
- **Disable Antigravity / T3 Code host**: set `AGENT_COMPANION_ANTIGRAVITY=0` / `AGENT_COMPANION_T3_CODE=0`.

</details>

<details>
<summary><strong>Manual upgrades &amp; migrating from Codex Companion / &lt; 0.2.0</strong></summary>

- **Manual Homebrew upgrade**:
  ```sh
  brew upgrade agent-companion && agent-companion agent install
  ```
- **Upgrading from `< 0.2.0` or from the old `Codex Companion` name (pre-0.4.0)**:
  Homebrew 7 tracks trust per formula name, so run the migration helper once (or run `brew trust --formula foriLLL/codex-companion/agent-companion` and click update in Settings):
  ```sh
  curl -fsSL https://raw.githubusercontent.com/foriLLL/agent-companion/main/scripts/upgrade.sh | bash
  ```
  On first start, the new version automatically moves the data directory (leaving a symlink behind), hands off `com.codexcompanion.agent` → `com.agentcompanion.agent`, and preserves Emby credentials, card storage, plan-hint blocks, and `CODEX_COMPANION_*` environment variables.

</details>

---

## Built-in Cards

All six built-in cards are packaged using the exact same plugin format as third-party cards and can be toggled or reordered in Companion Settings (the gear icon inside the card panel).

| Card | Purpose | Hosts | Default |
|---|---|---|---|
| **Task Board** | Pin parallel sessions, see live status & plan progress, inspect multi-lane Traces with token counts & output speed, switch with `⌥Tab` / `⌥J` | ChatGPT, Antigravity, T3 Code | On |
| **Usage** | Model quota & reset countdowns — compact monochrome progress bars for ChatGPT (`codex app-server`), Antigravity (Gemini + Claude/GPT), and every provider you allow in T3 Code | ChatGPT, Antigravity, T3 Code | Off |
| **Proxy Status** | Compact single-line indicator for launch proxy & loopback port health, with one-click proxy restart | ChatGPT, Antigravity, T3 Code | On |
| **Hongguo** | Browse, search, watchlist, season/episode picker, auto-play & persistent playback speed (no login, no ads; requires FFmpeg) | ChatGPT, Antigravity, T3 Code | On |
| **Emby** | Multi-server self-hosted Emby client: libraries, resume, source/subtitle picker & progress reporting | ChatGPT, Antigravity, T3 Code | On |
| **Todo** | A plain hand-maintained checklist in the Task Board's visual style, shared across all hosts | ChatGPT, Antigravity, T3 Code | Off |

### Task Board & Live Trace

Keep an eye on every running agent without clicking through conversations one by one:

- **Attention-first sorting** — Sessions waiting for input/approval, interrupted, or idle > 15 min float to the top, followed by unread replies and active runs. Sidebar rows mirror each task's color.
- **Multi-lane Execution Trace** — Hover any task to open a zoomable timeline split by `plan`, `model`, `shell`, `files`, `sub-agents`, and `you`, with per-turn output tokens and token speed (output ÷ model time). Concurrent tool calls automatically pack into separate sub-rows so labels never overlap.
- **Keyboard-first switching (macOS)** — Hold `⌥` + `Tab` for an MRU task switcher (works even when the panel is collapsed, supports `1–9`, `W` to archive, `Z` to undo); press `⌥J` to jump straight to the next session that needs you.
- **Optional Plan Progress & Auto-Add** — Displays segmented step progress when ChatGPT uses `update_plan` or structured progress snapshots, and can auto-add new desktop conversations.
- **Agent control plane** — Agents can read and manage the same board from the terminal: `agent-companion board list|get|add|rename|archive|… --json` (one-shot, read operations never write or launch a host; output is whitelisted and redacted), any card action via `agent-companion action <card> <action>`, and `agent-companion skills install --all` drops a ready-made `task-board` Agent Skill into each host's skill directory.

![Task board with a live per-session Trace](assets/readme/task-board-trace.png)

<img src="assets/readme/task-board-switcher.png" alt="Option+Tab session switcher" width="460" />

### Host-Native Integration (ChatGPT, Antigravity & T3 Code)

- **ChatGPT** — Native top-bar icon that matches official toolbar icon color and stroke weight; cards open in a collapsible drawer or docked inline below ChatGPT's native Summary panel.
- **Antigravity** — Top-bar icon anchored beside the Overview toggle (falling back seamlessly to the top-right titlebar `⋮` on New Conversation pages), opening a frameless frosted-glass popover (`⌥⌘J`) with feathered edges so underlying chat text stays readable on narrow screens.
- **T3 Code** — Companion takes the native right-panel slot (where thread details live), sharing its width and frosted surface; opening one closes the other, and the top-bar toggle mirrors the native button's look and pressed state.

### Watch While You Wait

Use the controls at the top of the Hongguo player to choose a quality and connection. Playback starts with a direct connection. If the buffer runs dry, the player reconnects at the same position. Auto tries a lower bitrate when available. Manual quality stays fixed for that episode. Proxy sends only the video stream through the local HTTP proxy port in Companion settings. The next episode keeps the connection choice and resets quality to Auto.

Long agent turns take minutes. When video is playing in **Hongguo** or **Emby** (even in fullscreen), Companion automatically pauses playback and shows an alert the moment a task on your board needs approval or input — click **去处理** (or press `⌥J`) to exit fullscreen and jump straight to that session.

![Watching video while an agent runs: task needs input, playback pauses with an alert and jumps straight to the session](assets/readme/demo-hongguo.gif)

<details>
<summary><strong>Deep dive: Task Board shortcuts, plan-first rules &amp; Antigravity / T3 Code data sources</strong></summary>

- **Shortcuts**: Option (`⌥Tab` / `⌥J`) can be switched to Control (`⌃Tab` / `⌃J`) or disabled in Task Board settings; you can also include recent non-board conversations in the switcher.
- **Plan first for long tasks** (ChatGPT, off by default, explicit confirmation required): appends a marked block to `~/.codex/AGENTS.md` (or non-empty `AGENTS.override.md`) and a marked `[tools.update_plan] enabled = true` entry to `~/.codex/config.toml` (skipped if you already configured `update_plan`). Cleanly removed when turned off or uninstalled.
- **Antigravity sessions**: reads `~/.gemini/antigravity/` conversation summary database and step logs read-only; stores its board separately in `task-board-antigravity.json`. Auto-add only tracks GUI conversations, not `agy` CLI sessions.
- **T3 Code sessions**: reads `~/.t3/userdata/statev2.sqlite` read-only (never `secrets/`, never writes); stores its board in `task-board-t3-code.v2.json`. Trace tokens come from T3 Code's own per-turn usage; live turns and per-response speed are read incrementally from the provider's local logs (Codex rollouts, Claude project logs under the configured `CLAUDE_CONFIG_DIR`). Antigravity turns inside T3 Code show `—` until they finish.

</details>

<details>
<summary><strong>Deep dive: Emby playback paths &amp; Hongguo notes / compliance</strong></summary>

- **Emby**: `emby.json` (`0600`) stores server/user metadata; each `AccessToken` is stored in the OS credential store (`agent-companion.emby`); passwords never touch disk. Playback prefers direct `<video src>` via CDP media interception or H.264/AAC HLS, and falls back to local on-demand fMP4-HLS (`LocalHlsSession` + `hls.js`) via FFmpeg for HEVC, EC-3, high-bitrate streams, or burned-in PGS/VobSub/DVB subtitles (SRT/WebVTT/ASS/SSA render natively without re-encoding). Probe a server read-only before connecting: `npm run probe:emby -- --server https://emby.example.com --username alice --search "three body"`.
- **Hongguo**: fetches public listings and streams via the bundled [openhongguo](https://github.com/beilunyang/openhongguo) wasm SDK using a local anonymous device profile (`hongguo/anonymous.json`) and decrypts/remuxes through local FFmpeg (`-decryption_key` and signed URLs appear in FFmpeg's process arguments during playback). This is not an official playback path; rules or availability may change at any time. Confirm local laws, terms of service, and content rights before use — this project does not host or license any media.

</details>

---

## Plugin System

Agent Companion uses a decentralized plugin model inspired by Vim and Zsh — no central marketplace, no review queue, and no rebuild step.

### Install Community Cards

Browse shared cards on GitHub under the topic [`agent-companion-card`](https://github.com/topics/agent-companion-card):

```sh
agent-companion cards install owner/agent-companion-card-pomodoro        # GitHub owner/repo
agent-companion cards install owner/agent-companion-card-pomodoro@v1.0.0 # pin to tag, branch, or commit
agent-companion cards install ./my-local-card                            # install from a local folder
agent-companion cards list                                               # inspect enabled / disabled / failed cards
agent-companion cards update                                             # update unpinned cards
agent-companion cards remove <id> [--purge]                              # uninstall (--purge deletes card data)
```

Newly installed cards start **disabled by default** — enable them in Companion Settings, where you can also uninstall user-installed cards directly under the **Plugins** section (with an option to delete saved card data). Changes take effect within seconds while the background service is running.

### Let Your AI Build a Card

Once `agent-companion` is installed, open **ChatGPT**, **Antigravity**, or **T3 Code** in any workspace and paste this self-contained prompt (swap in whatever card you want):

```text
Build an Agent Companion card plugin named "pomodoro" using the local `agent-companion` CLI and hot-load it:
1. Run `agent-companion cards create pomodoro --title "Pomodoro"` to scaffold the plugin, and inspect built-in cards
   via `agent-companion cards list --json` (plus the card spec at
   https://raw.githubusercontent.com/foriLLL/agent-companion/main/cards/README.md).
2. Requirements: 25 min focus / 5 min break timer with start/pause/reset controls, persisting today's completed count
   in `ctx.storage`. Render strictly inside `ctx.root` (ShadowRoot), style with `--cc-*` theme tokens for light/dark mode,
   and register all listeners/timers through `ctx.effects`.
3. Finish by running `agent-companion cards build && agent-companion cards link .` in the plugin directory so it
   hot-reloads into Agent Companion, then let me know to enable "Pomodoro" in Companion Settings.
```

Or scaffold and iterate manually:

```sh
agent-companion cards create pomodoro --title "Pomodoro"   # add --service for a Node backend
cd pomodoro                                                # edit renderer.mjs (and service.mjs)
agent-companion cards build                                # bundle UI → renderer.js
agent-companion cards link .                               # symlink into cards dir; rebuilds hot-reload
```

### Package Contract & Capabilities

| File | Required | Role |
|---|---|---|
| `manifest.json` | Yes | Card metadata (`id`, `title`, `apiVersion`, `layout`, `lifecycle`, `state`, `capabilities`, optional `hosts`) |
| `renderer.mjs` → `renderer.js` | Yes | UI entry exporting `mount(ctx)` (and optional `settings(kit)`), rendered inside an isolated `ShadowRoot` |
| `service.mjs` | No | Optional backend exporting `createService(api)`; methods are exposed as `<card-id>.<method>` |

A card only receives the capabilities it explicitly declares in `manifest.json`:

| Capability | Access Granted |
|---|---|
| `storage` | Versioned, schema-validated persistence (`target`, `session`, or backend-writable `global`) |
| `rpc` | Namespaced RPC calls to the card's own `service.mjs`, auto-cancelled on unmount |
| `threads` | Read host sessions, highlight sidebar rows, and open/reveal conversations |
| `overlay` | Render top-level popovers outside the card frame (used by Trace and the `⌥Tab` switcher) |
| `attention` | Emit media-aware alerts that can automatically pause active playback across cards |
| `host` | Read host metadata (`codex` \| `antigravity` \| `t3-code`) and host-provided APIs (e.g., Antigravity / T3 Code model quota) |

Full authoring & packaging specification: **[cards/README.md](cards/README.md)** · **[AGENTS.md](AGENTS.md)**.

---

## Architecture

```mermaid
flowchart LR
  subgraph OS["Background Service (launchd / systemd)"]
    Agent["Agent Runtime<br/>State & Watcher"]
    Native["companion-native<br/>macOS Helper"]
    Services["Card Services<br/>Built-in + Plugins"]
    Agent <--> Native
    Agent <--> Services
  end

  subgraph Host["Host App (ChatGPT / Antigravity / T3 Code)"]
    CDP["Loopback CDP<br/>127.0.0.1"]
    Page["Card Shell<br/>Shadow DOM"]
    CDP <--> Page
  end

  Agent <-->|"Inject & RPC"| CDP
  Services -.->|"Sessions & Proxy"| Local["Local Disk &<br/>OS Keychain"]
```

- **Safe auto-reopen (macOS / Windows)**: `companion-native` (via `NSWorkspace` on macOS; Win32 PEB/window inspection and MSIX `AppExecutionAlias` resolution on Windows) only requests a graceful exit (`NSRunningApplication.terminate()` / `WM_CLOSE`, never `SIGKILL`/`TerminateProcess`) for fresh single instances within 30 seconds of launch (foreground or background), then reopens with a random loopback debugging port (without stealing focus on background launches). Already-running baseline sessions and previously handled instances are persisted in `runtime.json` and never interrupted.
- **Adaptive host DOM integration**: Entry buttons and layout hooks degrade gracefully across host UI updates; run `npm run check:host` after a ChatGPT update to inspect adapter tiers.
- **Automatic updates**: Homebrew installations check GitHub Releases every 6 hours and upgrade the background service without restarting ChatGPT, Antigravity, or T3 Code (deferring restarts while media is playing).

---

## Security & Privacy

- **Loopback-only CDP**: Remote debugging binds exclusively to `127.0.0.1` on an ephemeral random port — never `0.0.0.0`.
- **Plugin trust model**: User-installed card plugins run with your user permissions without a sandbox and are neither reviewed nor signed by Agent Companion. Only install trusted repos and pin `@tag` for stability. **Disabled cards run zero code** (neither UI nor backend is loaded until enabled).
- **Credential isolation**: Emby tokens are stored in the OS credential store (`agent-companion.emby`) and sent only to the configured Emby origin — never exposed to DOM, media URLs, FFmpeg args, or logs.
- **Zero telemetry**: Session logs (`~/.codex`, `~/.gemini/antigravity`) are read locally and never uploaded. Update checks request only GitHub Releases with User-Agent `agent-companion/<version>`.
- **Pinned dependencies & strict media guards**: Runtime loads zero remote CDN scripts; remote media CDNs require HTTPS with DNS and public-IP pinning.
- **Known exception**: Hongguo playback passes signed URLs and decryption keys via local FFmpeg arguments, which are visible to other processes owned by the same OS user during playback.

Please report vulnerabilities privately via **[SECURITY.md](SECURITY.md)**.

---

## Known Limitations

- **Linux** is a preview (logged-in session layout is unverified); on **Windows**, `Alt+Tab` is OS-reserved so the keyboard task switcher stays macOS-only.
- **Antigravity** is a macOS / Windows preview; its task board decodes the local protobuf summary database and may need updates when Antigravity changes its schema.
- **T3 Code** is a macOS / Windows preview; its task board reads T3 Code's local SQLite projections and may need updates when T3 Code changes its schema. Threads from remote T3 environments are shown as unavailable.
- Host apps already running without debugging flags before installation need one manual reopen (or `agent-companion antigravity --restart` / `agent-companion t3code --restart`).
- Emby does not support Emby Connect, Live TV, audio libraries, DRM, or self-signed HTTPS certificates.
- Host DOM updates may occasionally degrade layout placement until adapted (`npm run check:host`).

---

## Development & Uninstalling

<details>
<summary><strong>Development commands</strong></summary>

```sh
npm test                                         # run full Node built-in test suite (do not use bun test)
npm run smoke                                    # Chromium smoke tests
node scripts/smoke-codex-adapter.mjs             # ChatGPT adapter tier smoke tests
node scripts/smoke-antigravity-adapter.mjs       # Antigravity adapter tier smoke tests
node scripts/smoke-t3-code-adapter.mjs           # T3 Code adapter smoke tests
npm run check:host                               # read-only ChatGPT host compatibility check
npm run card:create -- my-card --title "My Card" # scaffold a built-in card
node src/cli.mjs agent                           # run background service in the foreground
node scripts/build-native.mjs                    # rebuild macOS native helper
npm run release -- X.Y.Z                         # bump version, roll CHANGELOG, commit & tag (no push)
```

See [AGENTS.md](AGENTS.md) and [CONTRIBUTING.md](CONTRIBUTING.md) for architecture rules and commit conventions.

</details>

<details>
<summary><strong>Uninstalling</strong></summary>

- **Homebrew**:
  ```sh
  agent-companion agent uninstall
  brew uninstall agent-companion && brew untap foriLLL/agent-companion
  ```
- **From source**:
  ```sh
  node src/cli.mjs agent uninstall
  ```
  Then delete the cloned repository directory.
- **Clean up saved data (optional, irreversible)**: delete `~/Library/Application Support/agent-companion/` (macOS), `%APPDATA%\agent-companion\` (Windows, including the DPAPI-protected Emby token), or `~/.config/agent-companion/` (Linux); on macOS also remove `agent-companion.emby` from Keychain Access.

</details>

---

## Contributing & License

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md), [CHANGELOG.md](CHANGELOG.md), and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Released under the [MIT License](LICENSE).

---

<sub><strong>Disclaimer:</strong> Agent Companion is an independent, unofficial project. It is not affiliated with, authorized by, or endorsed by OpenAI, ChatGPT, Codex, Google, Antigravity, T3 Code, ByteDance, Hongguo, or Emby. All product names and trademarks belong to their respective owners.</sub>
