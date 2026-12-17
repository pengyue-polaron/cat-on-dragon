import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  loadRuntimeConfig,
  normalizeSandbox,
  resolveSandbox,
  type RuntimeConfig,
} from "./config.ts";
import {
  createDragonWorktree,
  removeDragonWorktree,
} from "./git.ts";
import {
  atomicWriteJson,
  deleteDragon,
  isPidAlive,
  isTerminalStatus,
  listDragons,
  loadDragon,
  loadRun,
  reconcileRun,
  resolveScope,
  runDirPath,
  saveDragon,
  saveRun,
  validateDragonName,
} from "./registry.ts";
import { inspectNativeRollout } from "./rollout.ts";
import type {
  DragonRecord,
  Engine,
  ReasoningEffort,
  RunRecord,
  SandboxMode,
  SandboxSource,
  WorkerSpec,
} from "./types.ts";

export const DEEPSEEK_MODEL = "opencode-go/deepseek-v4.1-flash";

export interface DragonRunInput {
  engine?: Engine;
  name: string;
  prompt: string;
  cwd?: string;
  fresh?: boolean;
  resumeThreadId?: string;
  sandbox?: SandboxMode | string;
  networkAccess?: boolean;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  worktree?: boolean;
  extraArgs?: string[];
}

export interface DragonWaitInput {
  names: string[];
  cwd?: string;
  mode?: "all" | "any";
  timeoutSeconds?: number;
  maxOutputChars?: number;
  toolSummary?: string;
  signal?: AbortSignal;
}

export interface DragonStatusInput {
  name?: string;
  cwd?: string;
  allWorkspaces?: boolean;
  includeHistory?: boolean;
  maxOutputChars?: number;
}

export interface DragonStopInput {
  name: string;
  cwd?: string;
  remove?: boolean;
  cleanupWorktree?: boolean;
}

export interface ProgressCallback {
  (message: string, progress: number, total?: number): void;
}

function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m${s}s`;
}

function formatTokens(n?: number): string {
  if (n === undefined || n === null) return "n/a";
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function computeIdleSeconds(run: RunRecord): number {
  const ref = run.lastEventAt || run.startedAt;
  return Math.max(0, Math.round((Date.now() - new Date(ref).getTime()) / 1000));
}

export const CONTEXT_HYGIENE_TOKENS = 160_000;

export function getContextHygieneHint(run: RunRecord): string | null {
  const reasons: string[] = [];
  if ((run.contextTokens ?? 0) >= CONTEXT_HYGIENE_TOKENS) {
    reasons.push(`context=${formatTokens(run.contextTokens)} >= 160k`);
  }
  if (run.compactions >= 1) {
    reasons.push(`compactions=${run.compactions}`);
  }
  if (reasons.length === 0) return null;
  return `context hygiene (${reasons.join(", ")}): consider fresh=true on next turn`;
}

type Target = { name: string; runId: string };

// New workers wake the request on exit. Only a reconnected server needs
// a shorter local fallback because it no longer owns the child process.
function waitForExit(children: ChildProcess[], delay: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    function done() {
      clearTimeout(timer);
      for (const child of children) child.off("close", done);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    const timer = setTimeout(done, delay);
    for (const child of children) child.once("close", done);
    signal?.addEventListener("abort", done);
    if (signal?.aborted) done();
  });
}

export function formatRunReport(
  dragon: Pick<DragonRecord, "name">,
  run: RunRecord,
  maxOutputChars = 12000
): string {
  const elapsed =
    run.durationMs !== undefined
      ? formatDuration(run.durationMs)
      : formatDuration(Date.now() - new Date(run.startedAt).getTime());

  const lines = [
    `${dragon.name} | ${run.status.toUpperCase()} | ${elapsed} | ${run.sessionMode} · ${run.engine ?? "codex"} ${run.model ?? "default"} · ${run.sandbox}${run.networkAccess ? "+network" : ""} | context=${formatTokens(run.contextTokens)} | compactions=${run.compactions}`,
  ];

  const hygieneHint = getContextHygieneHint(run);
  if (hygieneHint) {
    lines.push(`⚠️ ${hygieneHint}`);
  }

  if (run.status === "failed" || run.error) {
    lines.push(run.error || `Process exited with code ${run.exitCode ?? "unknown"}.`);
    lines.push(`Logs: ${run.eventsPath}`, `Stderr: ${run.stderrPath}`);
    lines.push(`Check existing work before retrying. Inspect dragon_status(name: "${dragon.name}") for resume details.`);
  }

  if (run.lastAgentMessage) {
    let body = run.lastAgentMessage.trim();
    if (body.length > maxOutputChars) {
      body = `${body.slice(0, maxOutputChars)}\n\n... [truncated ${body.length - maxOutputChars} chars; full output at ${run.outputPath}]`;
    }
    lines.push("", isTerminalStatus(run.status) ? body : `Progress: ${body}`);
  } else if (run.status === "completed") {
    lines.push("", `No final reply. Check ${run.eventsPath}`);
  }

  return lines.join("\n");
}

export class DragonManager {
  private readonly workers = new Map<string, ChildProcess>();
  readonly config: RuntimeConfig;
  readonly workerEntryPath: string;
  readonly env: NodeJS.ProcessEnv;

  constructor(options?: {
    config?: RuntimeConfig;
    workerEntryPath?: string;
    env?: NodeJS.ProcessEnv;
  }) {
    this.env = options?.env ?? process.env;
    this.config = options?.config ?? loadRuntimeConfig(this.env);
    this.workerEntryPath =
      options?.workerEntryPath ?? path.join(__dirname, "worker.cjs");
  }

  private enrichLiveMetrics(run: RunRecord): RunRecord {
    if (run.engine === "opencode" || isTerminalStatus(run.status) || !run.threadId) {
      return run;
    }
    const live = inspectNativeRollout(run.threadId, this.config.codexHome);
    if (!live) return run;
    return {
      ...run,
      compactions: Math.max(run.compactions, live.compactions),
      contextTokens: live.contextTokens ?? run.contextTokens,
      cachedInputTokens: live.cachedInputTokens ?? run.cachedInputTokens,
      outputTokens: live.outputTokens ?? run.outputTokens,
    };
  }

  private isDragonLockedReadOnly(dragon: DragonRecord | null): boolean {
    if (!dragon) return false;
    if (dragon.lockedReadOnly === true) return true;
    if (dragon.lockedReadOnly === false) return false;
    // Upgrade migration: preserve explicit read-only protection for pre-lock records
    if ((dragon.engine ?? "codex") !== "codex" || dragon.lastSandbox !== "read-only") {
      return false;
    }
    if (!dragon.lastRunId) return false;
    const lastRun = loadRun(this.config.stateDir, dragon.lastRunId);
    return Boolean(
      lastRun &&
        lastRun.sandbox === "read-only" &&
        (lastRun.sandboxSource === "explicit" || lastRun.sandboxSource === "locked-read-only")
    );
  }

  private resolveTargetDragon(
    name: string,
    cwd?: string
  ): { scopeKey: string; scopeCwd: string; dragon: DragonRecord | null } {
    const cleanName = validateDragonName(name);
    const baseCwd = path.resolve(cwd || process.cwd());
    const { scopeKey, scopeCwd } = resolveScope(baseCwd);
    const direct = loadDragon(this.config.stateDir, scopeKey, cleanName);
    if (direct) {
      return { scopeKey, scopeCwd, dragon: direct };
    }
    // If cwd was omitted and dragon isn't in process.cwd(), check if unique across all workspaces
    if (!cwd) {
      const allMatches = listDragons(this.config.stateDir).filter(
        (d) => d.name === cleanName
      );
      if (allMatches.length === 1) {
        return {
          scopeKey: allMatches[0].scopeKey,
          scopeCwd: allMatches[0].scopeCwd,
          dragon: allMatches[0],
        };
      }
    }
    return { scopeKey, scopeCwd, dragon: null };
  }

  dragonRun(input: DragonRunInput): {
    text: string;
    dragon: DragonRecord;
    run: RunRecord;
  } {
    const name = validateDragonName(input.name);
    const prompt = (input.prompt || "").trim();
    if (!prompt) {
      throw new Error("prompt must be non-empty.");
    }

    const baseCwd = path.resolve(input.cwd || process.cwd());
    if (!fs.existsSync(baseCwd) || !fs.statSync(baseCwd).isDirectory()) {
      throw new Error(`cwd does not exist or is not a directory: ${baseCwd}`);
    }

    const { scopeKey, scopeCwd } = resolveScope(baseCwd);
    const nowIso = new Date().toISOString();

    let dragon = loadDragon(this.config.stateDir, scopeKey, name);

    // Physical safety invariant ONLY: never corrupt one threadId with concurrent runs
    if (dragon?.activeRunId) {
      const existingRun = loadRun(this.config.stateDir, dragon.activeRunId);
      if (existingRun) {
        const reconciled = reconcileRun(this.config.stateDir, existingRun);
        if (!isTerminalStatus(reconciled.status)) {
          throw new Error(
            `Dragon "${name}" is already running (runId=${reconciled.runId}, step=${reconciled.stepCount}, lastEvent=${reconciled.lastEvent || "starting"}). Wait with dragon_wait or stop it with dragon_stop first.`
          );
        }
        // Re-read after reconcile cleared activeRunId
        dragon = loadDragon(this.config.stateDir, scopeKey, name);
      }
    }

    const engine = input.engine ?? "codex";
    if (engine !== "opencode" && engine !== "codex") throw new Error("Invalid engine");
    if (dragon && (dragon.engine ?? "codex") !== engine && !input.fresh) {
      throw new Error("Different engine for this Dragon. Use another name or fresh: true.");
    }
    if (input.fresh && input.resumeThreadId) throw new Error("Cannot combine fresh and resumeThreadId");
    const isOpenCode = engine === "opencode";
    if (isOpenCode && (input.sandbox !== undefined || input.networkAccess !== undefined ||
        input.reasoningEffort || input.extraArgs || (input.model && input.model !== DEEPSEEK_MODEL))) {
      throw new Error("OpenCode uses native permissions and pinned DeepSeek. Omit Codex options.");
    }
    if (input.resumeThreadId) {
      const trimmedTid = input.resumeThreadId.trim();
      if (!trimmedTid || trimmedTid.startsWith("-") || /\s/.test(trimmedTid)) {
        throw new Error("Invalid session ID");
      }
      if (isOpenCode !== /^ses_[a-zA-Z0-9_-]+$/.test(trimmedTid)) {
        throw new Error("Session ID does not match engine");
      }
    }
    const model = isOpenCode ? DEEPSEEK_MODEL : input.model;
    const explicitSandbox = isOpenCode ? undefined : normalizeSandbox(input.sandbox);
    if (!isOpenCode && input.sandbox !== undefined && !explicitSandbox) {
      throw new Error(
        `Invalid sandbox "${input.sandbox}". Expected "read-only", "workspace-write", or "full-access".`
      );
    }

    const isLockedReadOnly = !isOpenCode && this.isDragonLockedReadOnly(dragon);
    if (
      isLockedReadOnly &&
      !input.fresh &&
      explicitSandbox &&
      explicitSandbox !== "read-only"
    ) {
      throw new Error(
        `Dragon "${name}" is locked to read-only. Create a new write-enabled dragon or pass fresh=true with an explicit sandbox to re-provision.`
      );
    }

    let sandbox: SandboxMode | "opencode";
    let sandboxSource: SandboxSource | "native";
    if (isOpenCode) {
      sandbox = "opencode";
      sandboxSource = "native";
    } else if (isLockedReadOnly && !explicitSandbox) {
      sandbox = "read-only";
      sandboxSource = "locked-read-only";
    } else {
      const resolved = resolveSandbox(
        explicitSandbox,
        this.env,
        this.config.hostPermission
      );
      sandbox = resolved.sandbox;
      sandboxSource = resolved.source;
    }

    if (
      input.networkAccess !== undefined &&
      !(
        explicitSandbox === "read-only" ||
        (isLockedReadOnly && sandbox === "read-only")
      )
    ) {
      throw new Error("networkAccess requires explicit sandbox=read-only");
    }

    let sessionMode: RunRecord["sessionMode"] = "new";
    let resumeThreadId: string | undefined = input.resumeThreadId?.trim() || undefined;
    const effectiveThreadId = resumeThreadId || (!input.fresh ? dragon?.threadId : undefined);
    if (effectiveThreadId) {
      for (const other of listDragons(this.config.stateDir)) {
        if (other.scopeKey === scopeKey && other.name === name) continue;
        if ((other.engine ?? "codex") !== engine) continue;
        if (other.threadId !== effectiveThreadId) continue;
        if (other.activeRunId) {
          const otherRun = loadRun(this.config.stateDir, other.activeRunId);
          if (otherRun && !isTerminalStatus(reconcileRun(this.config.stateDir, otherRun).status)) {
            throw new Error(
              `Thread "${effectiveThreadId}" is already active under dragon "${other.name}". Wait for or stop it before resuming.`
            );
          }
        }
        if (!isOpenCode && this.isDragonLockedReadOnly(other) && sandbox !== "read-only") {
          throw new Error(
            `Thread "${effectiveThreadId}" is locked to read-only under dragon "${other.name}". Resume it with sandbox="read-only" or start a fresh thread.`
          );
        }
      }
    }

    if (!dragon) {
      let effectiveCwd = baseCwd;
      let worktreePath: string | undefined;
      let repoRoot: string | undefined;

      if (input.worktree) {
        const wt = createDragonWorktree(baseCwd, name, this.config.stateDir);
        effectiveCwd = wt.worktreePath;
        worktreePath = wt.worktreePath;
        repoRoot = wt.repoRoot;
      }

      dragon = {
        name,
        scopeKey,
        scopeCwd,
        cwd: effectiveCwd,
        worktreePath,
        repoRoot,
        threadId: resumeThreadId,
        history: [],
        lastSandbox: sandbox,
        lockedReadOnly: !isOpenCode && explicitSandbox === "read-only" ? true : undefined,
        lastReasoningEffort: input.reasoningEffort,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      sessionMode = resumeThreadId ? "resume" : "new";
    } else if (resumeThreadId) {
      if (dragon.threadId && dragon.threadId !== resumeThreadId) {
        dragon.history.push({
          engine: dragon.engine ?? "codex",
          threadId: dragon.threadId,
          archivedAt: nowIso,
          reason: "fresh",
          lastRunId: dragon.lastRunId,
        });
        if (dragon.history.length > 20) {
          dragon.history = dragon.history.slice(-20);
        }
      }
      dragon.threadId = resumeThreadId;
      if (input.cwd && !dragon.worktreePath) {
        dragon.cwd = baseCwd;
      }
      dragon.lastSandbox = sandbox;
      if (!isOpenCode && (explicitSandbox === "read-only" || isLockedReadOnly)) {
        dragon.lockedReadOnly = true;
      }
      if (input.reasoningEffort !== undefined) {
        dragon.lastReasoningEffort = input.reasoningEffort;
      }
      dragon.updatedAt = nowIso;
      sessionMode = "resume";
    } else if (input.fresh) {
      if (dragon.threadId) {
        dragon.history.push({
          engine: dragon.engine ?? "codex",
          threadId: dragon.threadId,
          archivedAt: nowIso,
          reason: "fresh",
          lastRunId: dragon.lastRunId,
        });
        if (dragon.history.length > 20) {
          dragon.history = dragon.history.slice(-20);
        }
        dragon.threadId = undefined;
      }
      if (input.cwd && !dragon.worktreePath) {
        dragon.cwd = baseCwd;
      }
      dragon.lastSandbox = sandbox;
      if (isOpenCode) {
        dragon.lockedReadOnly = undefined;
      } else if (explicitSandbox === "read-only" || (isLockedReadOnly && !explicitSandbox)) {
        dragon.lockedReadOnly = true;
      } else if (explicitSandbox) {
        dragon.lockedReadOnly = undefined;
      }
      if (input.reasoningEffort !== undefined) {
        dragon.lastReasoningEffort = input.reasoningEffort;
      }
      dragon.updatedAt = nowIso;
      sessionMode = "fresh";
    } else {
      // Resume existing thread if present; otherwise fresh start under existing dragon
      if (dragon.threadId) {
        resumeThreadId = dragon.threadId;
        sessionMode = "resume";
      } else {
        sessionMode = "new";
      }
      dragon.lastSandbox = sandbox;
      if (!isOpenCode && (explicitSandbox === "read-only" || isLockedReadOnly)) {
        dragon.lockedReadOnly = true;
      }
      if (input.reasoningEffort !== undefined) {
        dragon.lastReasoningEffort = input.reasoningEffort;
      }
      dragon.updatedAt = nowIso;
    }

    dragon.engine = engine;
    if (model !== undefined || input.fresh) dragon.lastModel = model;
    if (isOpenCode) dragon.lastReasoningEffort = undefined;

    // Non-blocking informational note if another dragon is active in the exact same cwd
    const peerNotes: string[] = [];
    for (const peer of listDragons(this.config.stateDir, scopeKey)) {
      if (peer.name !== name && peer.activeRunId && peer.cwd === dragon.cwd) {
        const peerRun = loadRun(this.config.stateDir, peer.activeRunId);
        if (peerRun && !isTerminalStatus(reconcileRun(this.config.stateDir, peerRun).status)) {
          peerNotes.push(peer.name);
        }
      }
    }

    const runId = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
    const rDir = runDirPath(this.config.stateDir, runId);
    fs.mkdirSync(rDir, { recursive: true, mode: 0o700 });

    const eventsPath = path.join(rDir, "events.jsonl");
    const outputPath = path.join(rDir, "last-message.txt");
    const stderrPath = path.join(rDir, "stderr.log");
    const specPath = path.join(rDir, "spec.json");

    const run: RunRecord = {
      runId,
      dragonName: name,
      scopeKey,
      cwd: dragon.cwd,
      prompt,
      sessionMode,
      sandbox,
      networkAccess: input.networkAccess,
      sandboxSource,
      engine,
      model,
      reasoningEffort: input.reasoningEffort,
      status: "starting",
      threadId: resumeThreadId,
      startedAt: nowIso,
      stepCount: 0,
      lastEvent: "queued",
      lastEventAt: nowIso,
      compactions: 0,
      eventsPath,
      outputPath,
      stderrPath,
    };

    dragon.activeRunId = runId;
    dragon.lastRunId = runId;
    saveRun(this.config.stateDir, run);
    saveDragon(this.config.stateDir, dragon);

    const spec: WorkerSpec = {
      runId,
      dragonName: name,
      scopeKey,
      stateDir: this.config.stateDir,
      codexBin: this.config.codexBin,
      codexPrefixArgs: this.config.codexPrefixArgs,
      codexHome: this.config.codexHome,
      cwd: dragon.cwd,
      prompt,
      resumeThreadId,
      sandbox,
      networkAccess: input.networkAccess,
      engine,
      model,
      reasoningEffort: input.reasoningEffort,
      extraArgs: input.extraArgs,
      eventsPath,
      outputPath,
      stderrPath,
    };
    atomicWriteJson(specPath, spec);

    const workerChild = spawn(process.execPath, [this.workerEntryPath, specPath], {
      cwd: dragon.cwd,
      env: this.env,
      detached: true,
      stdio: "ignore",
    });
    workerChild.once("error", (err) => {
      if (workerChild.pid) return;
      const failed = loadRun(this.config.stateDir, runId);
      if (failed && !isTerminalStatus(failed.status)) {
        failed.status = "failed";
        failed.endedAt = new Date().toISOString();
        failed.error = "Worker did not start: " + err.message;
        saveRun(this.config.stateDir, failed);
      }
    });
    this.workers.set(runId, workerChild);
    workerChild.once("close", () => this.workers.delete(runId));
    workerChild.unref();

    run.workerPid = workerChild.pid;
    saveRun(this.config.stateDir, run);

    const summaryLines = [
      `${name} started (${sessionMode}, ${sandbox}${run.networkAccess ? "+network" : ""}${dragon.lockedReadOnly ? ", locked" : ""}) in ${dragon.cwd}`,
      ...(peerNotes.length
        ? [
            `- **note**: other active dragon(s) sharing this cwd: ${peerNotes.join(", ")} (non-blocking)`,
          ]
        : []),
    ];

    return { text: summaryLines.join("\n"), dragon, run };
  }

  async dragonWait(
    input: DragonWaitInput,
    onProgress?: ProgressCallback
  ): Promise<{ text: string; timedOut: boolean; runs: RunRecord[] }> {
    const names = Array.from(
      new Set((input.names || []).map((n) => validateDragonName(n)))
    );
    if (names.length === 0) {
      throw new Error("names must contain at least one dragon name.");
    }

    const targets: Target[] = [];
    for (const name of names) {
      const { dragon } = this.resolveTargetDragon(name, input.cwd);
      if (!dragon) {
        throw new Error(`Dragon "${name}" not found.`);
      }
      const runId = dragon.activeRunId || dragon.lastRunId;
      if (!runId) {
        throw new Error(`Dragon "${name}" has no runs yet.`);
      }
      targets.push({ name: dragon.name, runId });
    }

    return this.waitForRuns(targets, input, onProgress);
  }

  async waitForRuns(
    targets: Target[],
    input: Omit<DragonWaitInput, "names">,
    onProgress?: ProgressCallback
  ): Promise<{ text: string; timedOut: boolean; runs: RunRecord[] }> {
    const mode = input.mode ?? "all";
    const timeoutSeconds = Math.min(86400, Math.max(1, Math.round(input.timeoutSeconds ?? 86400)));
    const maxOutputChars = input.maxOutputChars ?? 12000;
    const deadline = Date.now() + timeoutSeconds * 1000;
    let tick = 0;
    let lastProgressSentAt = 0;
    while (true) {
      input.signal?.throwIfAborted();
      const states = targets.map((dragon) => {
        const r = loadRun(this.config.stateDir, dragon.runId);
        if (!r) throw new Error("Run record missing for " + dragon.name);
        return { dragon, run: reconcileRun(this.config.stateDir, r) };
      });

      const terminalCount = states.filter((s) =>
        isTerminalStatus(s.run.status)
      ).length;

      const done =
        mode === "any"
          ? terminalCount >= 1
          : terminalCount === states.length;

      if (done) {
        const reports = states.map((s) =>
          formatRunReport(s.dragon, s.run, maxOutputChars)
        );
        return {
          text: reports.join("\n\n---\n\n"),
          timedOut: false,
          runs: states.map((s) => s.run),
        };
      }

      const now = Date.now();
      if (onProgress && now - lastProgressSentAt >= 2000) {
        tick += 1;
        lastProgressSentAt = now;
        const summary = states
          .map(({ dragon, run }) => {
            const elapsed = formatDuration(
              now - new Date(run.startedAt).getTime()
            );
            const idle = computeIdleSeconds(run);
            const idlePart = idle >= 15 ? ` · idle ${idle}s` : "";
            return `🐉 ${dragon.name} [${run.status} · step ${run.stepCount} · ${run.lastEvent || "working"} · ${elapsed}${idlePart}]`;
          })
          .join(" | ");
        onProgress(summary, tick);
      }

      if (now >= deadline) {
        const parts = states.map(({ dragon, run }) => {
          const elapsed = formatDuration(
            now - new Date(run.startedAt).getTime()
          );
          const idle = computeIdleSeconds(run);
          if (isTerminalStatus(run.status)) {
            return formatRunReport(dragon, run, maxOutputChars);
          }
          return [
            `## 🐉 ${dragon.name} — STILL ${run.status.toUpperCase()} (wait timeout after ${timeoutSeconds}s)`,
            `- **Progress**: steps=${run.stepCount} | elapsed=${elapsed} | idle=${idle}s | lastEvent=${run.lastEvent || "working"}`,
            `- **Action**: Dragon is still running in the background (not killed). Call \`dragon_wait(names: ["${dragon.name}"])\` to keep waiting, or \`dragon_stop(name: "${dragon.name}")\` to stop it.`,
          ].join("\n");
        });
        return {
          text: parts.join("\n\n---\n\n"),
          timedOut: true,
          runs: states.map((s) => s.run),
        };
      }

      const pending = states.filter(({ run }) => !isTerminalStatus(run.status));
      const children = pending.flatMap(({ run }) => this.workers.get(run.runId) ?? []);
      const interval = children.length === pending.length ? 30_000 : 3_000;
      await waitForExit(children, Math.min(interval, deadline - now), input.signal);
    }
  }

  dragonStatus(input: DragonStatusInput = {}): { text: string } {
    if (input.name) {
      const { dragon } = this.resolveTargetDragon(input.name, input.cwd);
      if (!dragon) {
        return { text: `Dragon "${input.name}" not found.` };
      }
      const runId = dragon.activeRunId || dragon.lastRunId;
      const run = runId
        ? loadRun(this.config.stateDir, runId)
        : null;
      const reconciled = run ? this.enrichLiveMetrics(reconcileRun(this.config.stateDir, run)) : null;

      const lines: string[] = [
        `## 🐉 ${dragon.name}`,
        `- **Workspace**: \`${dragon.cwd}\`${dragon.worktreePath ? " (worktree)" : ""}`,
        `- **Engine**: ${dragon.engine ?? "codex"} (${dragon.lastModel ?? "default"})`,
        `- **Active thread**: ${dragon.threadId ? `\`${dragon.threadId}\` (\`${dragon.engine === "opencode" ? "opencode run --agent build -m " + DEEPSEEK_MODEL + " --session" : "codex resume"} ${dragon.threadId}\`)` : "(none yet)"}`,
      ];
      if (input.includeHistory && dragon.history.length) {
        const history = dragon.history.map((h) => `${h.engine ?? "codex"} ${h.threadId} (${h.reason})`);
        lines.push(`- **History threads**: ${history.join(", ")}`);
      }

      if (reconciled) {
        const idle = computeIdleSeconds(reconciled);
        lines.push(
          `- **Latest run**: \`${reconciled.runId}\` | status=${reconciled.status} | sandbox=${reconciled.sandbox}${reconciled.networkAccess ? "+network" : ""} (${reconciled.sandboxSource}${dragon.lockedReadOnly ? ", locked" : ""}) | steps=${reconciled.stepCount} | idle=${idle}s | lastEvent=${reconciled.lastEvent || "—"}`
        );
        lines.push(
          `- **Context**: tokens=${formatTokens(reconciled.contextTokens)} | cached=${formatTokens(reconciled.cachedInputTokens)} | out=${formatTokens(reconciled.outputTokens)} | compactions=${reconciled.compactions}`
        );
        const hygieneHint = getContextHygieneHint(reconciled);
        if (hygieneHint) {
          lines.push(`- **Hygiene**: ⚠️ ${hygieneHint}`);
        }
        lines.push(`- **Logs**: \`${reconciled.eventsPath}\``);
        if (reconciled.error) lines.push(`- **Error**: ${reconciled.error}`);

        if (isTerminalStatus(reconciled.status) && reconciled.lastAgentMessage) {
          const cap = input.maxOutputChars ?? 4000;
          const body =
            reconciled.lastAgentMessage.length > cap
              ? `${reconciled.lastAgentMessage.slice(0, cap)}\n... [truncated]`
              : reconciled.lastAgentMessage;
          lines.push("", "### Last Reply", body);
        } else if (
          !isTerminalStatus(reconciled.status) &&
          reconciled.lastAgentMessage
        ) {
          const preview = reconciled.lastAgentMessage
            .replace(/\s+/g, " ")
            .trim();
          if (preview) {
            lines.push(
              `- **Last note**: ${preview.length > 200 ? `${preview.slice(0, 200)}...` : preview}`
            );
          }
        }
      }

      return { text: lines.join("\n") };
    }

    const scopeKey = input.allWorkspaces
      ? undefined
      : resolveScope(path.resolve(input.cwd || process.cwd())).scopeKey;
    const dragons = listDragons(this.config.stateDir, scopeKey);

    if (dragons.length === 0) {
      return {
        text: `No dragons in ${input.allWorkspaces ? "any workspace" : "this workspace"}.`,
      };
    }

    const rows = [
      "| Dragon | Status | Steps | Context | Sandbox | Thread |",
      "|---|---|---:|---|---|---|",
    ];
    for (const d of dragons) {
      const r = d.activeRunId
        ? loadRun(this.config.stateDir, d.activeRunId)
        : d.lastRunId
          ? loadRun(this.config.stateDir, d.lastRunId)
          : null;
      const rec = r ? this.enrichLiveMetrics(reconcileRun(this.config.stateDir, r)) : null;
      const statusStr = rec
        ? isTerminalStatus(rec.status)
          ? rec.status
          : `${rec.status} (idle ${computeIdleSeconds(rec)}s)`
        : "idle";
      const hygieneFlag = rec && getContextHygieneHint(rec) ? " ⚠️" : "";
      const ctxStr = rec
        ? `${formatTokens(rec.contextTokens)}${rec.compactions > 0 ? ` / c${rec.compactions}` : ""}${hygieneFlag}`
        : "—";
      const sandboxStr = `${d.lastSandbox}${rec?.networkAccess ? "+network" : ""}${d.lockedReadOnly ? " (locked)" : ""}`;
      const threadStr = d.threadId ? `\`${d.threadId.slice(0, 8)}...\`` : "—";
      rows.push(
        `| **${d.name}** | ${statusStr} | ${rec?.stepCount ?? 0} | ${ctxStr} | ${sandboxStr} | ${threadStr} |`
      );
    }

    return { text: rows.join("\n") };
  }

  dragonStop(input: DragonStopInput): { text: string } {
    const { dragon } = this.resolveTargetDragon(input.name, input.cwd);
    if (!dragon) {
      return { text: `Dragon "${input.name}" not found.` };
    }

    const actions: string[] = [];

    if (dragon.activeRunId) {
      const run = loadRun(this.config.stateDir, dragon.activeRunId);
      if (run) {
        const rec = reconcileRun(this.config.stateDir, run);
        if (!isTerminalStatus(rec.status)) {
          if (rec.engine !== "opencode" && rec.codexPid && isPidAlive(rec.codexPid)) {
            try {
              process.kill(rec.codexPid, "SIGTERM");
              actions.push(`sent SIGTERM to codex (pid ${rec.codexPid})`);
            } catch {
              // ignore
            }
          }
          if (rec.workerPid && isPidAlive(rec.workerPid)) {
            try {
              process.kill(rec.workerPid, "SIGTERM");
              actions.push(`sent SIGTERM to worker (pid ${rec.workerPid})`);
            } catch {
              // ignore
            }
          }
          rec.status = "stopped";
          rec.endedAt = new Date().toISOString();
          rec.durationMs = Math.max(
            0,
            Date.now() - new Date(rec.startedAt).getTime()
          );
          saveRun(this.config.stateDir, rec);
        }
      }
      dragon.activeRunId = undefined;
      dragon.updatedAt = new Date().toISOString();
      saveDragon(this.config.stateDir, dragon);
    }

    if (input.cleanupWorktree && dragon.worktreePath && dragon.repoRoot) {
      const removed = removeDragonWorktree(dragon.repoRoot, dragon.worktreePath);
      actions.push(
        removed
          ? `removed worktree \`${dragon.worktreePath}\``
          : `worktree \`${dragon.worktreePath}\` already absent or could not be removed`
      );
      dragon.worktreePath = undefined;
      saveDragon(this.config.stateDir, dragon);
    }

    if (input.remove) {
      deleteDragon(this.config.stateDir, dragon.scopeKey, dragon.name);
      actions.push(`removed dragon "${dragon.name}" from registry`);
    }

    if (actions.length === 0) {
      actions.push(`dragon "${dragon.name}" was already idle`);
    }

    return { text: `🐉 ${dragon.name}: ${actions.join("; ")}.` };
  }
}
