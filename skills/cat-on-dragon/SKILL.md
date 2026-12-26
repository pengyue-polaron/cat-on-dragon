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

Use `dragon_run(name, prompt, engine: "opencode")` only when the user invokes “猫骑鲸” or explicitly asks to use DeepSeek for this task. Repeat the engine on each follow-up or batch item. Reuse the name for continuity. The worker selects OpenCode Build with the locally configured DeepSeek Flash provider. Do not pass a model override. Omit Codex-specific options. Never retry with another model on failure. Keep private media, credentials and vault contents out of this route. Use the same wait/status/stop tools for both engines.

Default to Codex for other tasks. Use a different name or an intentional `fresh: true` when switching engines. Adopt only a matching session ID (OpenCode IDs begin with `ses_`).

## Start or continue

`dragon_run(name, prompt, cwd, ...)` starts a background task and returns its result on completion. Pass absolute project `cwd`. No extra wait is needed.

Choose per task. Use `fresh: true` for a self-contained brief or independent opinion. Use the same name with `fresh: false` to build on previous work, recheck findings or retry. If omitted, an explicit read-only request after a completed read-only turn starts fresh. Other tasks continue by default. Old IDs stay in history. Use `resumeThreadId` to select one.

Ask for a short opening verdict with decisive evidence, disagreement and uncertainty. Keep requested deliverables complete. For long replies use the preview's line numbers to check only details that could change your decision. The linked file holds the full reply. Set top-level `maxOutputChars` to expand inline text when the task requires it.

For independent work, use one call with `tasks: [{name, prompt, ...}, ...]` for one combined notification. Each task needs a unique name and its own options. You can share a top-level `cwd`. Use separate calls only for independent notifications.

- Codex only: Set `sandbox: "read-only"` explicitly on every read-only turn, including resumes. Each call resolves permissions independently, in order from explicit setting to `CRD_DEFAULT_SANDBOX` to the host default. Check the reported permission.
- Codex only: For literature reviews, current documentation or other external verification, also set `networkAccess: true` each turn. Check for `read-only+network`, use public HTTP APIs via curl even without a search tool, and request source links. Keep private material local. If blocked, report incomplete verification and resume the same Dragon with the correct permissions; never grant write access to fix networking.
- Codex only: Omit `reasoningEffort` for the configured default. Override with `medium`, `high` or `xhigh` as needed.
- Use `worktree: true` on a new Dragon for an isolated Git checkout.

## Wait and recover

Only after a lost background task or timeout, use `dragon_wait(names, toolSummary, mode?, timeoutSeconds?)` to collect existing runs. Check active waits first. The default is all results, up to 24 hours. A timeout leaves workers running. With `mode: "any"`, other runs may still need a wait. Never resubmit just to recover a result.

`dragon_status()` lists the workspace. Pass `allWorkspaces: true` to list all workspaces. Pass a name for run details, cache usage, logs and the resume command. Add `includeHistory: true` for archived thread IDs.

Keep external waits out of model turns. Ask for the route, job IDs and next decision at submission. Use one background command for the batch and verify the result on notification. Only check startup separately when it changes the next action. If a command is interrupted, inspect the original job and outputs before continuing. Never repeat an uncertain side effect or override a stop or denial.

## Stop

`dragon_stop(name)` stops the active turn. Use `remove: true` to delete its record and `cleanupWorktree: true` to remove the isolated worktree only when its contents are no longer needed.
