# @agent-companion/core

Shared card code of [Agent Companion](https://github.com/foriLLL/agent-companion), bundled for the
[Agent Companion Paseo plugin](https://github.com/foriLLL/paseo-agent-companion). You don't need to
install this package yourself: the plugin depends on it.

The source lives in the Agent Companion repository (`cards/`, `sdk/`, `src/renderer/shell/` and
`packages/companion-core/src/`). The Codex injection version uses that source directly; this package
is the same code built into two self-contained, unminified ES modules so a Paseo plugin can load it:

| Entry | Runtime | Contents |
| --- | --- | --- |
| `@agent-companion/core/server` | Paseo daemon (Node.js 22) | Emby service, local Codex usage reader (`codex app-server`), plan-hint text, error sanitizer |
| `@agent-companion/core/web` | Paseo desktop / web client | Global companion drawer, card shell, usage / task board / Emby card UIs |

Bundled third-party code: [hls.js](https://github.com/video-dev/hls.js) (Apache-2.0) in `web`,
[undici](https://github.com/nodejs/undici) (MIT) in `server`. Their license texts are in
`dist/THIRD-PARTY-LICENSES.txt`.

## Build

From the Agent Companion repository root (needs `npm ci --include=dev` for Bun):

```sh
node scripts/build-paseo-core.mjs                        # → packages/companion-core/dist
node scripts/build-paseo-core.mjs --materialize <dir>    # full package into <dir>, for local plugin development
```

`npm pack` / `npm publish` in this directory rebuild `dist/` first.
