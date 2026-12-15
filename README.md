# opencode-go-usage

[OpenCode](https://opencode.ai) plugin to track your **OpenCode Go** subscription quotas (5-hour rolling, weekly and monthly windows):

- **Agent tool** (`tools.go_usage.usage({})` in Code Mode): compact per-window summary, read-only.
- **Sidebar panel** (`sidebar.content`, under the session title, context and MCP info): shows the 5-hour rolling, weekly and monthly windows with progress bar, percent used, status, reset time and countdown, plus the last update time. Color-coded by level (warning at ≥ 80%, error when a limit is reached).
- **`/quota` command** (also in the command palette as "OpenCode Go: usage quotas"): dialog with the same detail in a larger view; `r` forces a refresh, `Esc` closes.
- **Toast** once per window/reset when crossing 80% or hitting a limit.

Data comes from `GET https://opencode.ai/inference/go/v1/usage`. The server caches responses for 60 s with single-flight and serves the last good snapshot (marked stale) if a refresh fails.

## Installation

Requires [OpenCode](https://opencode.ai) V2 and [Bun](https://bun.sh).

```sh
git clone https://github.com/ronei-kunkel/opencode-go-usage.git ~/.config/opencode/plugins/opencode-go-usage
cd ~/.config/opencode/plugins/opencode-go-usage
bun install
```

Register the plugin in your global `opencode.jsonc` (`~/.config/opencode/opencode.jsonc`) using the absolute path to the cloned directory:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/home/YOUR_USER/.config/opencode/plugins/opencode-go-usage"]
}
```

Then run `/reload` in the TUI (or restart OpenCode). If the background service was already running before the plugin was added and `/quota` reports the RPC as unavailable, restart the service with `opencode service restart`.

## Usage

- **Agent:** ask "what's my OpenCode Go quota?" or tell it to use the `go_usage.usage` tool.
- **You:** check the right sidebar in a session or type `/quota` in the TUI.

## Credential

Resolved in order, on the plugin's server side only:

1. `OPENCODE_GO_TOKEN` or `OPENCODE_API_KEY`
2. `~/.config/opencode-go-usage/token` (file with `0600` permissions)
3. The active OpenCode Go connection already stored by OpenCode (`/connect`)

The token is never exposed in the tool, RPC, TUI or logs.

## Layout

- `src/core.ts` — HTTP client, zod validation, cache, retries, formatting
- `src/rpc.ts` — RPC contract (`opencode-go-usage.get`, `updated` event)
- `src/token.ts` — credential resolution
- `src/index.ts` — server plugin: RPC + `go_usage.usage` tool
- `src/tui.tsx` — TUI plugin: sidebar panel, `/quota` dialog, toasts

## Development

```sh
bun install
bun test
bun run typecheck
```

## License

MIT — see [LICENSE](LICENSE).
