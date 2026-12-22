import fs from "node:fs";
import path from "node:path";

export interface ParsedEventDelta {
  threadId?: string;
  stepDelta?: number;
  lastEvent?: string;
  agentMessage?: string;
  contextTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  compactionDelta?: number;
  turnCompleted?: boolean;
  // Codex may retry a stream error and still complete the turn.
  streamError?: string;
  error?: string;
}

function extractTextFromItem(item: Record<string, unknown>): string | undefined {
  if (typeof item.text === "string" && item.text.trim()) {
    return item.text.trim();
  }
  if (typeof item.message === "string" && item.message.trim()) {
    return item.message.trim();
  }
  if (Array.isArray(item.content)) {
    const parts: string[] = [];
    for (const part of item.content) {
      if (
        part &&
        typeof part === "object" &&
        typeof (part as Record<string, unknown>).text === "string"
      ) {
        parts.push((part as Record<string, unknown>).text as string);
      }
    }
    const joined = parts.join("\n").trim();
    if (joined) return joined;
  }
  return undefined;
}

function summarizeItemEvent(
  phase: "started" | "completed",
  item: Record<string, unknown>
): string {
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

export function parseCodexExecLine(line: string): ParsedEventDelta | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return null;

  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }

  const type = String(obj.type || "");

  if (type === "thread.started") {
    const threadId =
      typeof obj.thread_id === "string" ? obj.thread_id : undefined;
    return { threadId, lastEvent: "thread started" };
  }

  if (type === "compacted" || type === "thread.compacted") {
    return { compactionDelta: 1, lastEvent: "compacted" };
  }

  if (type === "item.started" || type === "item.completed") {
    const item = (obj.item && typeof obj.item === "object"
      ? obj.item
      : {}) as Record<string, unknown>;
    const itemType = String(item.type || "");
    const phase = type === "item.started" ? "started" : "completed";
    const delta: ParsedEventDelta = {
      lastEvent: summarizeItemEvent(phase, item),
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
    const usage =
      obj.usage && typeof obj.usage === "object"
        ? (obj.usage as Record<string, unknown>)
        : undefined;
    const input =
      usage && typeof usage.input_tokens === "number"
        ? usage.input_tokens
        : undefined;
    const cached =
      usage && typeof usage.cached_input_tokens === "number"
        ? usage.cached_input_tokens
        : undefined;
    const output =
      usage && typeof usage.output_tokens === "number"
        ? usage.output_tokens
        : undefined;
    return {
      contextTokens: input,
      cachedInputTokens: cached,
      outputTokens: output,
      turnCompleted: true,
      lastEvent: "turn completed",
    };
  }

  if (type === "turn.failed") {
    const errObj =
      obj.error && typeof obj.error === "object"
        ? (obj.error as Record<string, unknown>)
        : undefined;
    const message =
      (errObj && typeof errObj.message === "string" && errObj.message) ||
      (typeof obj.message === "string" && obj.message) ||
      "Codex turn failed";
    return { error: message, lastEvent: "turn failed" };
  }

  if (type === "error") {
    const message =
      typeof obj.message === "string" ? obj.message : "Codex error";
    return { streamError: message, lastEvent: "error" };
  }

  return null;
}

export interface NativeRolloutMetrics {
  rolloutPath: string;
  contextTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  compactions: number;
}

function findRolloutFileRecursive(
  dir: string,
  threadId: string,
  depth = 0
): string | null {
  if (depth > 4 || !fs.existsSync(dir)) return null;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  // Search newest subdirectories first (YYYY/MM/DD)
  const dirs: string[] = [];
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(`${threadId}.jsonl`)) {
      return path.join(dir, entry.name);
    }
    if (entry.isDirectory()) {
      dirs.push(entry.name);
    }
  }

  dirs.sort((a, b) => b.localeCompare(a));
  for (const sub of dirs) {
    const found = findRolloutFileRecursive(
      path.join(dir, sub),
      threadId,
      depth + 1
    );
    if (found) return found;
  }
  return null;
}

export function inspectNativeRollout(
  threadId: string,
  codexHome: string
): NativeRolloutMetrics | null {
  const sessionsDir = path.join(codexHome, "sessions");
  const rolloutPath = findRolloutFileRecursive(sessionsDir, threadId);
  if (!rolloutPath) return null;

  let content: string;
  try {
    content = fs.readFileSync(rolloutPath, "utf8");
  } catch {
    return null;
  }

  let compactions = 0;
  let contextTokens: number | undefined;
  let cachedInputTokens: number | undefined;
  let outputTokens: number | undefined;

  for (const line of content.split("\n")) {
    if (!line) continue;
    if (
      !line.includes('"compacted"') &&
      !line.includes('"token_count"')
    ) {
      continue;
    }
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (obj.type === "compacted") {
        compactions += 1;
        continue;
      }
      if (obj.type === "event_msg") {
        const payload = obj.payload as Record<string, unknown> | undefined;
        if (payload?.type === "token_count") {
          const info = payload.info as Record<string, unknown> | undefined;
          const usage = (info?.last_token_usage ??
            info?.total_token_usage) as Record<string, unknown> | undefined;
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
      // ignore malformed lines
    }
  }

  return {
    rolloutPath,
    contextTokens,
    cachedInputTokens,
    outputTokens,
    compactions,
  };
}

// OpenCode run --format json emits text deltas (including whitespace).
export function parseOpenCodeLine(line: string): ParsedEventDelta | undefined {
  let event;
  try { event = JSON.parse(line); } catch { return; }
  if (!event || typeof event.type !== "string") return;
  const { type, sessionID, part, error } = event;
  const result: ParsedEventDelta = { lastEvent: type };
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
