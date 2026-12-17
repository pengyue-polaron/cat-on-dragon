---
name: cat-on-dragon
description: >-
  Orchestrate persistent named Codex or OpenCode sessions (Dragons) from Antigravity
  (the Cat) using four minimal MCP verbs: dragon_run, dragon_wait,
  dragon_status, and dragon_stop. Use for hard engineering or research tasks,
  independent verification/audits, parallel worktree trials, or multi-stage
  long-running loops driven by Antigravity's native schedule. Also handles
  explicit requests to delegate to DeepSeek via OpenCode (猫骑鲸).
---

# Cat on Dragon

## 猫骑鲸 · DeepSeek via OpenCode (explicit user request only)

Use `dragon_run(name, prompt, engine: "opencode")` only when the user invokes “猫骑鲸” or explicitly asks to use DeepSeek for this task. Repeat the engine on each follow-up or batch item. Reuse the name for continuity. The worker selects OpenCode Build with `opencode-go/deepseek-v4.1-flash`. Omit Codex-specific options. Never retry with another model on failure. Keep private media, credentials and vault contents out of this route. Use the same wait/status/stop tools for both engines.

Default to Codex for other tasks. Use a different name or an intentional `fresh: true` when switching engines. Adopt only a matching session ID (OpenCode IDs begin with `ses_`).

## Start or continue

`dragon_run(name, prompt, ...)` starts a background task and returns its result on completion. No extra wait is needed. A name resumes its thread in that workspace. Use `fresh: true` to archive the current thread and start over, or `resumeThreadId` to adopt an existing thread.

For independent work, use one call with `tasks: [{name, prompt, ...}, ...]` for one combined notification. Each task needs a unique name and its own options. You can share a top-level `cwd`. Use separate calls only for independent notifications.

- Codex only: **Sticky read-only lock** — creating or resetting a Codex Dragon with `sandbox: "read-only"` locks it to `read-only` across resumes and `fresh: true`. In-place escalation to write access is rejected; re-provisioning requires `fresh: true` plus an explicit write sandbox (or a new Dragon name). Still pass `sandbox: "read-only"` explicitly for clarity and check the reported permission.
- Codex only: For literature reviews, current documentation or other external verification, pass `networkAccess: true` with `sandbox: "read-only"` (or on an existing read-only-locked Dragon). Check for `read-only+network`, use public HTTP APIs via curl even without a search tool, and request source links. Keep private material local. If blocked, report incomplete verification and resume the same Dragon with the correct permissions; never grant write access to fix networking.
- Codex only: Omit `reasoningEffort` for the configured default. Override with `medium`, `high`, `xhigh`, `max`, `ultra`, or `persistent` (>1h multi-stage runs) as needed.
- **Context hygiene (`⚠️`)**: `dragon_run`, `dragon_wait`, and `dragon_status` emit a `⚠️` hygiene warning once a Dragon reaches `>= 160k` tokens or `compactions >= 1`. Start the next stage with `fresh: true` and a concise handoff to avoid context rot.
- Use `worktree: true` on a new Dragon for an isolated Git checkout.

## Optional parallel role prefixes

When running multi-Dragon workflows (for example via `dragon_run(tasks: [...])`), optional naming prefixes keep `dragon_status()` legible—note these are **naming conventions only** (always pass the matching `sandbox`, `networkAccess`, or `worktree` flags explicitly):

| Prefix | Required Explicit Flags | Ownership |
|---|---|---|
| `exec-*` | default (write) | Mainline implementation, builds, and local verification. |
| `inspect-*` | `sandbox: "read-only"` (offline, sticky-locked) | Independent red-team audit; reports evidence-backed findings without editing files. |
| `scout-*` | `sandbox: "read-only", networkAccess: true` | Public docs, literature, and API verification with source URLs. |
| `bench-*` | `worktree: true` (or disjoint dir) | Isolated tests, eval harnesses, or prep off the critical path. |
| `submit-*` / `ops-*` | default (scoped to ops/scripts) | Optional single-owner external job submission, scheduling, or deploy specialist that reads local runbooks and runs deterministic preflight checks before submitting, never modifying application source code. |

## Wait and recover

Only after a lost background task or timeout, use `dragon_wait(names, toolSummary, mode?, timeoutSeconds?)` to collect existing runs. Check active waits first. The default is all results, up to 24 hours. A timeout leaves workers running. With `mode: "any"`, other runs may still need a wait. Never resubmit just to recover a result.

`dragon_status()` lists the workspace. Pass `allWorkspaces: true` to list all workspaces. Pass a name for run details, cache usage, logs and the resume command. Add `includeHistory: true` for archived thread IDs.

When external work outlives a turn, track the original job ID with the available job waiter or scheduler. Check the job and its outputs before resubmitting.

## Stop

`dragon_stop(name)` stops the active turn. Use `remove: true` to delete its record and `cleanupWorktree: true` to remove the isolated worktree only when its contents are no longer needed.
