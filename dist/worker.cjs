"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/worker.ts
var worker_exports = {};
__export(worker_exports, {
  buildCodexArgs: () => buildCodexArgs
});
module.exports = __toCommonJS(worker_exports);
var import_node_child_process = require("node:child_process");
var import_node_os = __toESM(require("node:os"), 1);
var import_node_path3 = __toESM(require("node:path"), 1);
var import_node_fs3 = __toESM(require("node:fs"), 1);
var import_node_readline = __toESM(require("node:readline"), 1);

// src/registry.ts
var import_node_fs = __toESM(require("node:fs"), 1);
var import_node_path = __toESM(require("node:path"), 1);
function atomicWriteJson(filePath, data) {
  import_node_fs.default.mkdirSync(import_node_path.default.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  import_node_fs.default.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  import_node_fs.default.renameSync(tmpPath, filePath);
}
function readJsonSafe(filePath) {
  try {
    const raw = import_node_fs.default.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
function dragonFilePath(stateDir, scopeKey, name) {
  return import_node_path.default.join(stateDir, "dragons", scopeKey, `${name}.json`);
}
function runDirPath(stateDir, runId) {
  return import_node_path.default.join(stateDir, "runs", runId);
}
function runFilePath(stateDir, runId) {
  return import_node_path.default.join(runDirPath(stateDir, runId), "run.json");
}
function loadDragon(stateDir, scopeKey, name) {
  return readJsonSafe(dragonFilePath(stateDir, scopeKey, name));
}
function saveDragon(stateDir, dragon) {
  atomicWriteJson(
    dragonFilePath(stateDir, dragon.scopeKey, dragon.name),
    dragon
  );
}
function loadRun(stateDir, runId) {
  return readJsonSafe(runFilePath(stateDir, runId));
}
function saveRun(stateDir, run) {
  atomicWriteJson(runFilePath(stateDir, run.runId), run);
}

// src/rollout.ts
var import_node_fs2 = __toESM(require("node:fs"), 1);
var import_node_path2 = __toESM(require("node:path"), 1);
function extractTextFromItem(item) {
  if (typeof item.text === "string" && item.text.trim()) {
    return item.text.trim();
  }
  if (typeof item.message === "string" && item.message.trim()) {
    return item.message.trim();
  }
  if (Array.isArray(item.content)) {
    const parts = [];
    for (const part of item.content) {
      if (part && typeof part === "object" && typeof part.text === "string") {
        parts.push(part.text);
      }
    }
    const joined = parts.join("\n").trim();
    if (joined) return joined;
  }
  return void 0;
}
function summarizeItemEvent(phase, item) {
  const rawType = String(item.type || "item");
  if (rawType === "command_execution" || rawType === "shell") {
    const cmd = typeof item.command === "string" ? item.command.trim() : "";
    const shortCmd = cmd.replace(/\s+/g, " ").slice(0, 48);
    return shortCmd ? `shell: ${shortCmd}` : `shell (${phase})`;
  }
  if (rawType === "file_change" || rawType === "patch") {
    return `edit (${phase})`;
  }
  if (rawType === "mcp_tool_call" || rawType === "tool_call") {
    const name = String(item.tool || item.name || "tool");
    return `tool: ${name}`;
  }
  if (rawType === "web_search") {
    return "web_search";
  }
  if (rawType === "agent_message" || rawType === "AgentMessage") {
    return "message";
  }
  if (rawType === "reasoning") {
    return "thinking";
  }
  return rawType;
}
function parseCodexExecLine(line) {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return null;
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const type = String(obj.type || "");
  if (type === "thread.started") {
    const threadId = typeof obj.thread_id === "string" ? obj.thread_id : void 0;
    return { threadId, lastEvent: "thread started" };
  }
  if (type === "compacted" || type === "thread.compacted") {
    return { compactionDelta: 1, lastEvent: "compacted" };
  }
  if (type === "item.started" || type === "item.completed") {
    const item = obj.item && typeof obj.item === "object" ? obj.item : {};
    const itemType = String(item.type || "");
    const phase = type === "item.started" ? "started" : "completed";
    const delta = {
      lastEvent: summarizeItemEvent(phase, item)
    };
    if (type === "item.completed") {
      delta.stepDelta = 1;
      if (itemType === "agent_message" || itemType === "AgentMessage") {
        const msg = extractTextFromItem(item);
        if (msg) delta.agentMessage = msg;
      }
    }
    return delta;
  }
  if (type === "turn.completed") {
    const usage = obj.usage && typeof obj.usage === "object" ? obj.usage : void 0;
    const input = usage && typeof usage.input_tokens === "number" ? usage.input_tokens : void 0;
    const cached = usage && typeof usage.cached_input_tokens === "number" ? usage.cached_input_tokens : void 0;
    const output = usage && typeof usage.output_tokens === "number" ? usage.output_tokens : void 0;
    return {
      contextTokens: input,
      cachedInputTokens: cached,
      outputTokens: output,
      turnCompleted: true,
      lastEvent: "turn completed"
    };
  }
  if (type === "turn.failed") {
    const errObj = obj.error && typeof obj.error === "object" ? obj.error : void 0;
    const message = errObj && typeof errObj.message === "string" && errObj.message || typeof obj.message === "string" && obj.message || "Codex turn failed";
    return { error: message, lastEvent: "turn failed" };
  }
  if (type === "error") {
    const message = typeof obj.message === "string" ? obj.message : "Codex error";
    return { streamError: message, lastEvent: "error" };
  }
  return null;
}
function findRolloutFileRecursive(dir, threadId, depth = 0) {
  if (depth > 4 || !import_node_fs2.default.existsSync(dir)) return null;
  let entries;
  try {
    entries = import_node_fs2.default.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const dirs = [];
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(`${threadId}.jsonl`)) {
      return import_node_path2.default.join(dir, entry.name);
    }
    if (entry.isDirectory()) {
      dirs.push(entry.name);
    }
  }
  dirs.sort((a, b) => b.localeCompare(a));
  for (const sub of dirs) {
    const found = findRolloutFileRecursive(
      import_node_path2.default.join(dir, sub),
      threadId,
      depth + 1
    );
    if (found) return found;
  }
  return null;
}
function inspectNativeRollout(threadId, codexHome) {
  const sessionsDir = import_node_path2.default.join(codexHome, "sessions");
  const rolloutPath = findRolloutFileRecursive(sessionsDir, threadId);
  if (!rolloutPath) return null;
  let content;
  try {
    content = import_node_fs2.default.readFileSync(rolloutPath, "utf8");
  } catch {
    return null;
  }
  let compactions = 0;
  let contextTokens;
  let cachedInputTokens;
  let outputTokens;
  for (const line of content.split("\n")) {
    if (!line) continue;
    if (!line.includes('"compacted"') && !line.includes('"token_count"')) {
      continue;
    }
    try {
      const obj = JSON.parse(line);
      if (obj.type === "compacted") {
        compactions += 1;
        continue;
      }
      if (obj.type === "event_msg") {
        const payload = obj.payload;
        if (payload?.type === "token_count") {
          const info = payload.info;
          const usage = info?.last_token_usage ?? info?.total_token_usage;
          if (usage && typeof usage.input_tokens === "number") {
            contextTokens = usage.input_tokens;
          }
          if (usage && typeof usage.cached_input_tokens === "number") {
            cachedInputTokens = usage.cached_input_tokens;
          }
          if (usage && typeof usage.output_tokens === "number") {
            outputTokens = usage.output_tokens;
          }
        }
      }
    } catch {
    }
  }
  return {
    rolloutPath,
    contextTokens,
    cachedInputTokens,
    outputTokens,
    compactions
  };
}
function parseOpenCodeLine(line) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }
  if (!event || typeof event.type !== "string") return;
  const { type, sessionID, part, error } = event;
  const result = { lastEvent: type };
  if (typeof sessionID === "string" && /^ses_[\w-]+$/.test(sessionID)) result.threadId = sessionID;
  if (type === "text" && typeof part?.text === "string") result.agentMessage = part.text;
  if (type === "step_start") result.stepDelta = 1;
  if (type === "step_finish" && part?.tokens) {
    result.contextTokens = part.tokens.input;
    result.cachedInputTokens = part.tokens.cache?.read;
    result.outputTokens = part.tokens.output;
  }
  if (type === "error") {
    result.error = String(error?.data?.message || error?.message || error || "OpenCode failed");
  }
  return result;
}

// src/worker.ts
function buildCodexArgs(spec) {
  const args = [...spec.codexPrefixArgs];
  args.push("exec");
  if (spec.resumeThreadId) args.push("resume");
  args.push("--json", "--skip-git-repo-check", "-o", spec.outputPath);
  if (!spec.resumeThreadId) args.push("-C", spec.cwd);
  if (spec.sandbox === "full-access") {
    args.push("--dangerously-bypass-approvals-and-sandbox");
  } else {
    if (spec.sandbox === "read-only" && spec.networkAccess) {
      args.push(
        "-c",
        'permissions.dragon.filesystem={":root"="read"}',
        "-c",
        "permissions.dragon.network.enabled=true",
        "-c",
        'default_permissions="dragon"'
      );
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
function finalizeRun(spec, run, status, exitCode, error) {
  const endedAt = (/* @__PURE__ */ new Date()).toISOString();
  const durationMs = Math.max(
    0,
    Date.now() - new Date(run.startedAt).getTime()
  );
  if (run.threadId && spec.engine !== "opencode") {
    const nativeMetrics = inspectNativeRollout(run.threadId, spec.codexHome);
    if (nativeMetrics) {
      run.compactions = Math.max(run.compactions, nativeMetrics.compactions);
      if (nativeMetrics.contextTokens !== void 0) {
        run.contextTokens = nativeMetrics.contextTokens;
      }
      if (nativeMetrics.cachedInputTokens !== void 0) {
        run.cachedInputTokens = nativeMetrics.cachedInputTokens;
      }
      if (nativeMetrics.outputTokens !== void 0) {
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
    dragon.activeRunId = void 0;
    dragon.lastRunId = run.runId;
    dragon.updatedAt = endedAt;
    saveDragon(spec.stateDir, dragon);
  }
}
async function main() {
  const specPath = process.argv[2];
  if (!specPath) {
    process.stderr.write("Usage: worker <spec.json>\n");
    process.exit(2);
  }
  const spec = readJsonSafe(specPath);
  if (!spec) {
    process.stderr.write(`Failed to read worker spec: ${specPath}
`);
    process.exit(2);
  }
  const run = loadRun(spec.stateDir, spec.runId);
  if (!run) {
    process.stderr.write(`Run record missing: ${spec.runId}
`);
    process.exit(2);
  }
  if (run.status === "stopped") return;
  const openCode = spec.engine === "opencode";
  const localBin = import_node_path3.default.join(import_node_os.default.homedir(), ".opencode", "bin", "opencode");
  const bin = openCode ? process.env.CRD_OPENCODE_BIN || (import_node_fs3.default.existsSync(localBin) ? localBin : "opencode") : spec.codexBin;
  run.workerPid = process.pid;
  run.status = "running";
  run.lastEvent = "spawning " + (spec.engine ?? "codex");
  run.lastEventAt = (/* @__PURE__ */ new Date()).toISOString();
  saveRun(spec.stateDir, run);
  const args = openCode ? [
    "run",
    "--format",
    "json",
    "--agent",
    "build",
    "-m",
    spec.model,
    ...spec.resumeThreadId ? ["--session", spec.resumeThreadId] : []
  ] : buildCodexArgs(spec);
  const eventsStream = import_node_fs3.default.createWriteStream(spec.eventsPath, { flags: "a" });
  const stderrStream = import_node_fs3.default.createWriteStream(spec.stderrPath, { flags: "a" });
  let stoppedBySignal = false;
  let finalized = false;
  let lastSaveAt = Date.now();
  const child = (0, import_node_child_process.spawn)(bin, args, {
    cwd: spec.cwd,
    env: { ...process.env, PWD: spec.cwd },
    stdio: ["pipe", "pipe", "pipe"]
  });
  if (!openCode) run.codexPid = child.pid;
  saveRun(spec.stateDir, run);
  const maybeFlushRun = (force = false) => {
    const now = Date.now();
    if (force || now - lastSaveAt >= 400) {
      lastSaveAt = now;
      saveRun(spec.stateDir, run);
    }
  };
  child.stdin.on("error", () => {
  });
  child.stdin.write(spec.prompt);
  child.stdin.end();
  let turnCompleted = false;
  let streamError;
  const rl = import_node_readline.default.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    eventsStream.write(line + "\n");
    const delta = openCode ? parseOpenCodeLine(line) : parseCodexExecLine(line);
    if (!delta) return;
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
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
    if (delta.contextTokens !== void 0) {
      run.contextTokens = delta.contextTokens;
      forceSave = true;
    }
    if (delta.cachedInputTokens !== void 0) {
      run.cachedInputTokens = delta.cachedInputTokens;
    }
    if (delta.outputTokens !== void 0) {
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
  child.stderr.on("data", (chunk) => {
    stderrStream.write(chunk);
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2e3);
  });
  const handleStopSignal = (sig) => {
    stoppedBySignal = true;
    run.lastEvent = `stopping (${sig})`;
    run.lastEventAt = (/* @__PURE__ */ new Date()).toISOString();
    saveRun(spec.stateDir, run);
    try {
      child.kill("SIGTERM");
    } catch {
    }
    setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
      }
    }, 3e3).unref();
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
    let status;
    let errMsg = run.error ?? (turnCompleted ? void 0 : streamError);
    if (run.lastAgentMessage && (openCode || !import_node_fs3.default.existsSync(spec.outputPath))) {
      import_node_fs3.default.writeFileSync(spec.outputPath, run.lastAgentMessage, { mode: 384 });
    } else if (!openCode && !run.lastAgentMessage?.trim()) {
      try {
        run.lastAgentMessage = import_node_fs3.default.readFileSync(spec.outputPath, "utf8").trim();
      } catch {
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
        errMsg = cleanErr ? `${openCode ? "OpenCode" : "Codex"} exited with code ${code ?? signal}: ${cleanErr.slice(-500)}` : `${openCode ? "OpenCode" : "Codex"} exited with code ${code ?? signal}`;
        if (!openCode && spec.resumeThreadId && /no rollout found for thread id/i.test(cleanErr)) {
          errMsg += ` (thread ${spec.resumeThreadId} not found under CODEX_HOME=${spec.codexHome}; if Codex profile switched, re-run with fresh: true)`;
        }
      }
    }
    finalizeRun(spec, run, status, code, errMsg);
    process.exit(status === "completed" ? 0 : 1);
  });
}
var isDirectExec = process.argv[1] && (process.argv[1].endsWith("worker.cjs") || process.argv[1].endsWith("worker.ts") || process.argv[1].endsWith("worker.js"));
if (isDirectExec) {
  main().catch((err) => {
    process.stderr.write(`Worker fatal error: ${String(err)}
`);
    process.exit(1);
  });
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  buildCodexArgs
});
