<p align="center">
  <img src="assets/hero.webp" width="100%" alt="Cat on Dragon — Antigravity Cat riding White Codex Dragon" />
</p>

<h1 align="center">Cat on Dragon (猫骑龙)</h1>

<p align="center">
  <em>A gentle cat holding the reins of a heavy dragon.</em><br />
  Talk only to <strong>Antigravity (the Cat)</strong>. Let persistent <strong>Codex or OpenCode sessions (the Dragons)</strong> pull the heavy plow behind the scenes.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-0F172A?style=flat-square&labelColor=1E293B" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D20-10A37F?style=flat-square&labelColor=1E293B" alt="Node >= 20" />
  <img src="https://img.shields.io/badge/MCP-4%20Verbs-4F46E5?style=flat-square&labelColor=1E293B" alt="4 MCP Verbs" />
</p>

---

## Philosophy

Most multi-agent plugins either wrap Codex as a stateless one-shot tool (losing context every turn) or hardcode brittle domain workflows that get in the way as models improve.

**Cat on Dragon** follows the Bitter Lesson and Unix philosophy:

1. **One conversational partner**: you only talk to Antigravity; both engines stay behind a tiny 4-verb control plane.
2. **Named, persistent Dragons**: each Dragon remembers its Codex thread or OpenCode session ID across turns—and Antigravity decides freely when to `resume`, start `fresh` (keeping old `threadId`s in history), adopt an existing external thread (`resumeThreadId`), or spin up a read-only Dragon for review.
3. **Compact replies & context hygiene**: `dragon_run` returns status, duration, context size, compactions and the reply, emitting a `⚠️` hygiene warning once a Dragon reaches `>= 160k` tokens or `compactions >= 1` so you know when to pass `fresh: true`. Use `dragon_status` for diagnostics (including live `Last note` previews while running). Verify changes directly in the workspace.
4. **Sticky read-only lock & per-turn Codex permissions**: explicit `sandbox` takes precedence over `CRD_DEFAULT_SANDBOX`, then host defaults apply. Codex Dragons created or reset with `sandbox: "read-only"` stay **sticky-locked** to `read-only` across resumes and `fresh: true`—preventing accidental privilege escalation unless explicitly re-provisioned with `fresh: true` and a write sandbox.
   For public web/API verification add `networkAccess: true` alongside `sandbox: "read-only"` (or on an existing read-only-locked Dragon; requires Codex named permissions). Look for `read-only+network`. This enables outbound requests, not a search tool. Do not send private data.

The plugin bundles [collaboration principles](rules/AGENTS.md) and a [tool guide](skills/cat-on-dragon/SKILL.md). Maintain both here. No separate user rule is required.
5. **Detached durability & native scheduling**: Dragons run in detached worker processes that survive MCP reconnects. After a disconnect, recover an existing run with `dragon_wait`. Workers survive a timeout or dropped connection. The pending MCP request itself ends on disconnect.

---

## Architecture

<p align="center">
  <img src="assets/architecture.svg" width="100%" alt="Cat on Dragon Architecture" />
</p>

---

## Choosing an engine

“猫骑龙” uses Codex by default. When the user invokes “猫骑鲸” or explicitly requests DeepSeek, pass `{"name":"review","engine":"opencode","prompt":"Explain the current changes"}` to `dragon_run`. Repeat the engine and name to resume, including inside batch items. Changing engines requires a new name or `fresh: true`. All four tools work with either engine.

Install and authenticate OpenCode separately. The worker pins Build to `opencode-go/deepseek-v4.1-flash` without automatic model fallback or permission approvals. OpenCode uses its own permissions. Codex sandbox, network and reasoning options are rejected. Keep secrets and private media out of prompts. The local registry stores task prompts, events and replies.

## The Four MCP Verbs

| Tool | Purpose |
|---|---|
| `dragon_run` | Start or resume a named Dragon in the background and collect its result. Pass `tasks` to launch a batch with one combined reply. |
| `dragon_wait` | Recover pending or finished work after a timeout or disconnect. Wait for all or any. |
| `dragon_status` | List Dragons or inspect a named run for context, cache usage, logs and the resume command. Use `includeHistory: true` for previous thread IDs. |
| `dragon_stop` | Stop an active turn, and optionally remove the Dragon or clean up its isolated worktree. |

---

### One call, one notification

Antigravity runs `dragon_run` as a background tool. Use a single `name` and `prompt`, or group independent tasks in one call.

```json
{
  "tasks": [
    {"name":"audit","prompt":"Review the implementation.","sandbox":"read-only"},
    {"name":"tests","prompt":"Run the regression suite.","sandbox":"workspace-write"}
  ]
}
```

The plugin starts both workers and collects results in request order. Each entry reports its own outcome. A batch waits for all entries, including slower ones. Use separate calls when an early result needs immediate attention.

Optional role prefixes (`exec-*`, `inspect-*`, `scout-*`, `bench-*`, and read-first `submit-*`/`ops-*` for isolated external job submission or deploys) pair cleanly with `tasks` batching while keeping `dragon_status` easy to scan (see [the tool guide](skills/cat-on-dragon/SKILL.md)).

The plugin waits up to 24 hours per call. The host may end a request sooner. If the original wait is gone, call `dragon_wait` on the same names and workspace. Use `dragon_stop` to stop actual work. After upgrading, reload the plugin in Antigravity or open a fresh session so the background setting takes effect.

## Requirements

- **Google Antigravity** (CLI, IDE, or App)
- **Node.js >= 20**
- **OpenAI Codex CLI (`codex`)** installed and authenticated via whatever method you prefer (subscription, API key, or external router—this plugin never touches your auth or billing).

---

## Install & Build

```bash
git clone https://github.com/pengyue-polaron/cat-on-dragon.git
cd cat-on-dragon
npm install
npm run check           # typecheck + bundle dist/server.cjs & dist/worker.cjs + run tests
./scripts/install.sh    # installs into ~/.gemini/config/plugins/cat-on-dragon
```

Validate anytime with `agy plugin validate ~/.gemini/config/plugins/cat-on-dragon --strict`.

### Optional Environment Variables

| Variable | Default | Description |
|---|---|---|
| `CRD_OPENCODE_BIN` | `~/.opencode/bin/opencode` or PATH | Optional OpenCode executable path. |
| `CRD_CODEX_BIN` | `codex` | Codex executable name or path (pass-through; auth stays external). |
| `CRD_CODEX_ARGS` | *(empty)* | Optional prefix args for wrapper binaries (JSON array or space-separated). |
| `CRD_DEFAULT_SANDBOX` | *(auto)* | Override default sandbox (`read-only`, `workspace-write`, `full-access`). When unset, inherits `full-access` if host `agy` has `--dangerously-skip-permissions`, else `workspace-write`. |
| `CRD_STATE_DIR` | `~/.local/state/cat-on-dragon` | Directory storing dragon registry, run logs, and opt-in worktrees. |

---

## License

MIT
