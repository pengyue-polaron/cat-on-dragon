import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import readline from "node:readline";
import {
  loadDragon,
  loadRun,
  readJsonSafe,
  saveDragon,
  saveRun,
} from "./registry.ts";
import { inspectNativeRollout, parseCodexExecLine, parseOpenCodeLine } from "./rollout.ts";
import type { RunRecord, WorkerSpec } from "./types.ts";

export function buildCodexArgs(spec: WorkerSpec): string[] {
  const args: string[] = [...spec.codexPrefixArgs];

  args.push("exec");
  if (spec.resumeThreadId) args.push("resume");
  args.push("--json", "--skip-git-repo-check", "-o", spec.outputPath);
  if (!spec.resumeThreadId) args.push("-C", spec.cwd);

  if (spec.sandbox === "full-access") {
    args.push("--dangerously-bypass-approvals-and-sandbox");
  } else {
    if (spec.sandbox === "read-only" && spec.networkAccess) {
      // Named permissions replace legacy sandbox_mode for both exec and resume.
      args.push("-c", 'permissions.dragon.filesystem={":root"="read"}',
        "-c", "permissions.dragon.network.enabled=true",
        "-c", 'default_permissions="dragon"');
    } else if (spec.resumeThreadId) {
      args.push("-c", `sandbox_mode="${spec.sandbox}"`);
    } else {
      args.push("-s", spec.sandbox);
    }
    args.push("-c", 'approval_policy="never"');
  }
  if (spec.model) args.push("-m", spec.model);
  if (spec.reasoningEffort) {
    args.push("-c", `model_reasoning_effort="${spec.reasoningEffort}"`);
  }
  if (spec.extraArgs?.length) args.push(...spec.extraArgs);
  if (spec.resumeThreadId) args.push(spec.resumeThreadId);
  args.push("-");

  return args;
}

function finalizeRun(
  spec: WorkerSpec,
  run: RunRecord,
  status: RunRecord["status"],
  exitCode: number | null,
  error?: string
): void {
  const endedAt = new Date().toISOString();
  const durationMs = Math.max(
    0,
    Date.now() - new Date(run.startedAt).getTime()
  );

  // Enrich with native Codex rollout metrics (compactions & latest token count)
  if (run.threadId && spec.engine !== "opencode") {
    const nativeMetrics = inspectNativeRollout(run.threadId, spec.codexHome);
    if (nativeMetrics) {
      run.compactions = Math.max(run.compactions, nativeMetrics.compactions);
      if (nativeMetrics.contextTokens !== undefined) {
        run.contextTokens = nativeMetrics.contextTokens;
      }
      if (nativeMetrics.cachedInputTokens !== undefined) {
        run.cachedInputTokens = nativeMetrics.cachedInputTokens;
      }
      if (nativeMetrics.outputTokens !== undefined) {
        run.outputTokens = nativeMetrics.outputTokens;
      }
    }
  }

  run.status = status;
  run.endedAt = endedAt;
  run.durationMs = durationMs;
  run.exitCode = exitCode;
  if (error) run.error = error;

  saveRun(spec.stateDir, run);

  const dragon = loadDragon(spec.stateDir, spec.scopeKey, spec.dragonName);
  if (dragon && dragon.activeRunId === run.runId) {
    if (run.threadId) {
      dragon.threadId = run.threadId;
    }
    dragon.activeRunId = undefined;
    dragon.lastRunId = run.runId;
    dragon.updatedAt = endedAt;
    saveDragon(spec.stateDir, dragon);
  }
}

async function main(): Promise<void> {
  const specPath = process.argv[2];
  if (!specPath) {
    process.stderr.write("Usage: worker <spec.json>\n");
    process.exit(2);
  }

  const spec = readJsonSafe<WorkerSpec>(specPath);
  if (!spec) {
    process.stderr.write(`Failed to read worker spec: ${specPath}\n`);
    process.exit(2);
  }

  const run = loadRun(spec.stateDir, spec.runId);
  if (!run) {
    process.stderr.write(`Run record missing: ${spec.runId}\n`);
    process.exit(2);
  }

  if (run.status === "stopped") return;
  const openCode = spec.engine === "opencode";
  const localBin = path.join(os.homedir(), ".opencode", "bin", "opencode");
  const bin = openCode
    ? process.env.CRD_OPENCODE_BIN || (fs.existsSync(localBin) ? localBin : "opencode")
    : spec.codexBin;
  run.workerPid = process.pid;
  run.status = "running";
  run.lastEvent = "spawning " + (spec.engine ?? "codex");
  run.lastEventAt = new Date().toISOString();
  saveRun(spec.stateDir, run);

  const args = openCode
    ? ["run", "--format", "json", "--agent", "build", "-m", spec.model!,
       ...(spec.resumeThreadId ? ["--session", spec.resumeThreadId] : [])]
    : buildCodexArgs(spec);
  const eventsStream = fs.createWriteStream(spec.eventsPath, { flags: "a" });
  const stderrStream = fs.createWriteStream(spec.stderrPath, { flags: "a" });

  let stoppedBySignal = false;
  let finalized = false;
  let lastSaveAt = Date.now();

  const child = spawn(bin, args, {
    cwd: spec.cwd,
    env: { ...process.env, PWD: spec.cwd },
    stdio: ["pipe", "pipe", "pipe"],
  });

  if (!openCode) run.codexPid = child.pid;
  saveRun(spec.stateDir, run);

  const maybeFlushRun = (force = false): void => {
    const now = Date.now();
    if (force || now - lastSaveAt >= 400) {
      lastSaveAt = now;
      saveRun(spec.stateDir, run);
    }
  };

  // Deliver prompt via stdin cleanly (multiline UTF-8 safe)
  child.stdin.on("error", () => {
    // ignore EPIPE if codex exits early
  });
  child.stdin.write(spec.prompt);
  child.stdin.end();

  let turnCompleted = false;
  let streamError: string | undefined;
  const rl = readline.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    eventsStream.write(line + "\n");
    const delta = openCode ? parseOpenCodeLine(line) : parseCodexExecLine(line);
    if (!delta) return;

    const nowIso = new Date().toISOString();
    let forceSave = false;

    if (delta.threadId && delta.threadId !== run.threadId) {
      if (openCode && run.threadId) {
        run.error = "OpenCode returned a different session ID";
        return;
      }
      run.threadId = delta.threadId;
      forceSave = true;
      const dragon = loadDragon(spec.stateDir, spec.scopeKey, spec.dragonName);
      if (dragon?.activeRunId === run.runId && !dragon.threadId) {
        dragon.threadId = delta.threadId;
        dragon.updatedAt = nowIso;
        saveDragon(spec.stateDir, dragon);
      }
    }
    if (delta.stepDelta) {
      run.stepCount += delta.stepDelta;
    }
    if (delta.lastEvent) {
      run.lastEvent = delta.lastEvent;
      run.lastEventAt = nowIso;
    }
    if (delta.agentMessage) {
      run.lastAgentMessage = openCode ? (run.lastAgentMessage ?? "") + delta.agentMessage : delta.agentMessage;
    }
    if (delta.contextTokens !== undefined) {
      run.contextTokens = delta.contextTokens;
      forceSave = true;
    }
    if (delta.cachedInputTokens !== undefined) {
      run.cachedInputTokens = delta.cachedInputTokens;
    }
    if (delta.outputTokens !== undefined) {
      run.outputTokens = delta.outputTokens;
    }
    if (delta.compactionDelta) {
      run.compactions += delta.compactionDelta;
      forceSave = true;
    }
    if (delta.turnCompleted) turnCompleted = true;
    if (delta.streamError) streamError = delta.streamError;
    if (delta.error) {
      run.error = delta.error;
      forceSave = true;
    }

    maybeFlushRun(forceSave);
  });

  let stderrTail = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderrStream.write(chunk);
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
  });

  const handleStopSignal = (sig: NodeJS.Signals): void => {
    stoppedBySignal = true;
    run.lastEvent = `stopping (${sig})`;
    run.lastEventAt = new Date().toISOString();
    saveRun(spec.stateDir, run);
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 3000).unref();
  };

  process.on("SIGTERM", () => handleStopSignal("SIGTERM"));
  process.on("SIGINT", () => handleStopSignal("SIGINT"));

  child.on("error", (err) => {
    if (finalized) return;
    finalized = true;
    eventsStream.end();
    stderrStream.end();
    finalizeRun(
      spec,
      run,
      "failed",
      null,
      `Failed to spawn "${bin}": ${err.message}`
    );
    process.exit(1);
  });

  child.on("close", (code, signal) => {
    if (finalized) return;
    finalized = true;
    rl.close();
    eventsStream.end();
    stderrStream.end();

    let status: RunRecord["status"];
    let errMsg = run.error ?? (turnCompleted ? undefined : streamError);

    if (run.lastAgentMessage && (openCode || !fs.existsSync(spec.outputPath))) {
      // Event-only Codex clients may leave no -o file. Keep the preview link usable.
      fs.writeFileSync(spec.outputPath, run.lastAgentMessage, { mode: 0o600 });
    } else if (!openCode && !run.lastAgentMessage?.trim()) {
      // A final reply may be present only in Codex's -o output.
      try {
        run.lastAgentMessage = fs.readFileSync(spec.outputPath, "utf8").trim();
      } catch {
        // Missing output is handled below after checking the exit status.
      }
    }
    if (stoppedBySignal || loadRun(spec.stateDir, spec.runId)?.status === "stopped") {
      status = "stopped";
    } else if (code === 0 && !errMsg) {
      if (openCode && (!run.threadId || !run.lastAgentMessage?.trim())) {
        errMsg = "OpenCode returned no session ID or reply";
      } else if (!openCode && !turnCompleted) {
        errMsg = "Codex exited without a completed turn";
      } else if (!run.lastAgentMessage?.trim()) {
        errMsg = "Codex returned no reply";
      }
      status = errMsg ? "failed" : "completed";
    } else {
      status = "failed";
      if (!errMsg) {
        const cleanErr = stderrTail.trim();
        errMsg = cleanErr
          ? `${openCode ? "OpenCode" : "Codex"} exited with code ${code ?? signal}: ${cleanErr.slice(-500)}`
          : `${openCode ? "OpenCode" : "Codex"} exited with code ${code ?? signal}`;
        if (!openCode && spec.resumeThreadId && /no rollout found for thread id/i.test(cleanErr)) {
          errMsg += ` (thread ${spec.resumeThreadId} not found under CODEX_HOME=${spec.codexHome}; if Codex profile switched, re-run with fresh: true)`;
        }
      }
    }

    finalizeRun(spec, run, status, code, errMsg);
    process.exit(status === "completed" ? 0 : 1);
  });
}

// Run when executed directly as bundled worker entrypoint
const isDirectExec =
  process.argv[1] &&
  (process.argv[1].endsWith("worker.cjs") ||
    process.argv[1].endsWith("worker.ts") ||
    process.argv[1].endsWith("worker.js"));

if (isDirectExec) {
  main().catch((err) => {
    process.stderr.write(`Worker fatal error: ${String(err)}\n`);
    process.exit(1);
  });
}
