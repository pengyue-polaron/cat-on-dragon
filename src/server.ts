import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { validateDragonName } from "./registry.ts";
import { DragonManager, type DragonRunInput, type ProgressCallback } from "./manager.ts";

const outputLimit = {
  type: "integer",
  minimum: 0,
  description: "Maximum reply characters per Dragon. Default previews include section line numbers for selective reading. Increase only for a required long deliverable.",
};

const taskFields = {
  engine: {
    type: "string",
    enum: ["codex", "opencode"],
    description: "Default codex (猫骑龙). Only for explicit user requests for DeepSeek (猫骑鲸), set opencode on each turn. Uses OpenCode Build permissions and pinned DeepSeek. Omit sandbox, networkAccess, model and reasoningEffort.",
  },
  name: {
    type: "string",
    description:
      "Short dragon name (e.g. 'refactor', 'audit', 'sim'). Unique per workspace.",
  },
  prompt: {
    type: "string",
    description: "Task or follow-up. Ask for a short verdict first with decisive evidence, disagreements and uncertainties. Keep requested deliverables complete. Put supporting detail under headings.",
  },
  cwd: {
    type: "string",
    description:
      "Absolute path to your active project workspace directory. Always pass explicitly (omitting fails when the MCP server runs from its plugin directory).",
  },
  fresh: {
    type: "boolean",
    description:
      "True for self-contained tasks. False to continue from prior work, including rechecks. Omitted: a read-only request after a completed read-only turn starts fresh, otherwise resume. Previous IDs stay in history.",
  },
  resumeThreadId: {
    type: "string",
    description:
      "Optional external Codex threadId or OpenCode ses_ ID to adopt and resume directly under this dragon name.",
  },
  networkAccess: {
    type: "boolean",
    description: "Set true with explicit sandbox=read-only for online research, paper or API verification via HTTP. Repeat on resume. Local audits stay offline.",
  },
  sandbox: {
    type: "string",
    enum: ["read-only", "workspace-write", "full-access"],
    description:
      "Overrides CRD_DEFAULT_SANDBOX and host defaults for this turn only. Use read-only explicitly for audits.",
  },
  model: {
    type: "string",
    description:
      "Optional Codex model override. Omit to use Codex CLI default.",
  },
  reasoningEffort: {
    type: "string",
    enum: ["minimal", "low", "medium", "high", "xhigh", "ultra"],
    description:
      "Optional reasoning effort override for this turn (e.g. 'high' for hard design/audits, 'medium' for routine coding).",
  },
  worktree: {
    type: "boolean",
    description:
      "Opt-in isolated Git worktree for a newly created dragon (default false). Never auto-deleted unless dragon_stop(cleanupWorktree=true).",
  },
};

const TOOLS: Tool[] = [
  {
    name: "dragon_run",
    description:
      "Run Codex or explicitly requested DeepSeek via OpenCode in the background. Pass absolute cwd and name + prompt, or tasks for one combined reply. No extra wait. Choose fresh per task: true if self-contained, false if it needs prior findings. Set sandbox=read-only explicitly on each Codex audit.",
    inputSchema: {
      type: "object",
      properties: {
        ...taskFields,
        maxOutputChars: outputLimit,
        tasks: {
          type: "array",
          minItems: 1,
          description: "Instead of name + prompt. Use distinct names. Each item takes its own options. A top-level cwd applies to all unless overridden.",
          items: { type: "object", properties: taskFields, required: ["name", "prompt"] },
        },
        toolSummary: { type: "string", description: "Short task label shown while running." },
      },
    },
  },
  {
    name: "dragon_wait",
    description:
      "Recover results after a disconnect or timeout. Only use if the original background task is no longer attached. Never resubmit running work.",
    inputSchema: {
      type: "object",
      properties: {
        names: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "Dragon name(s) to wait on.",
        },
        cwd: {
          type: "string",
          description: "Optional workspace path to resolve dragon names.",
        },
        mode: {
          type: "string",
          enum: ["all", "any"],
          description:
            "'all' waits until every named dragon finishes (default); 'any' returns as soon as the first one finishes.",
        },
        timeoutSeconds: {
          type: "number",
          description: "Max seconds to wait (default and maximum 86400).",
        },
        maxOutputChars: outputLimit,
        toolSummary: {
          type: "string",
          description:
            "Concise 2-5 word label shown in the status bar while waiting (e.g. 'Dragon UI refactor').",
        },
      },
      // Do NOT include "toolSummary" in required: Antigravity automatically
      // appends "toolSummary" to required for eager MCP tools, and duplicating
      // it triggers JSON Schema 2020-12 uniqueItems validation failure.
      required: ["names"],
    },
  },
  {
    name: "dragon_status",
    description:
      "List dragons or inspect one by name for context, logs and resume details. Set includeHistory to see past thread IDs. Active dragon_run calls already wait.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Optional dragon name for detailed inspection.",
        },
        cwd: {
          type: "string",
          description: "Optional workspace path.",
        },
        allWorkspaces: {
          type: "boolean",
          description: "List dragons across all workspaces (when name omitted).",
        },
        includeHistory: {
          type: "boolean",
          description: "Show archived thread IDs for the named dragon (default false).",
        },
        maxOutputChars: outputLimit,
      },
    },
  },
  {
    name: "dragon_stop",
    description:
      "Stop a running dragon turn, and optionally remove it from the registry or clean up its isolated git worktree.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Dragon name to stop.",
        },
        cwd: {
          type: "string",
          description: "Optional workspace path.",
        },
        remove: {
          type: "boolean",
          description: "Remove the dragon record from the registry.",
        },
        cleanupWorktree: {
          type: "boolean",
          description:
            "Remove the dragon's isolated git worktree if one was created (default false).",
        },
      },
      required: ["name"],
    },
  },
];

function parseTasks(args: Record<string, unknown>): DragonRunInput[] {
  if (args.cwd !== undefined && typeof args.cwd !== "string") throw new Error("Invalid cwd.");
  const batch = args.tasks !== undefined;
  if (batch && Object.keys(taskFields).some(k => k !== "cwd" && args[k] !== undefined)) {
    throw new Error("Use either name + prompt or tasks. Put per-Dragon options inside each task.");
  }
  const items = batch ? args.tasks : [args];
  if (!Array.isArray(items) || !items.length) throw new Error("Expected at least one task.");
  const names = new Set<string>();
  return items.map(item => {
    if (!item || typeof item.name !== "string" || typeof item.prompt !== "string" || !item.prompt.trim())
      throw new Error("Every Dragon needs a name and prompt.");
    const name = validateDragonName(item.name);
    if (names.has(name)) throw new Error("Duplicate Dragon name: " + name);
    names.add(name);
    for (const [key, field] of Object.entries(taskFields)) {
      if (item[key] === undefined) continue;
      if (typeof item[key] !== field.type || ("enum" in field && !field.enum.includes(item[key])))
        throw new Error("Invalid " + key + " for " + name);
    }
    if (item.networkAccess !== undefined && item.sandbox !== "read-only")
      throw new Error("networkAccess requires explicit sandbox=read-only");
    return {
      name, engine: item.engine, prompt: item.prompt, cwd: item.cwd ?? args.cwd,
      fresh: item.fresh, resumeThreadId: item.resumeThreadId,
      networkAccess: item.networkAccess, sandbox: item.sandbox,
      model: item.model, reasoningEffort: item.reasoningEffort, worktree: item.worktree,
    };
  });
}

async function main(): Promise<void> {
  const manager = new DragonManager();

  const server = new Server(
    { name: "cat-on-dragon", version: "0.4.1" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
    const { name, arguments: rawArgs } = request.params;
    const args = (rawArgs ?? {}) as Record<string, unknown>;
    const progressToken = request.params._meta?.progressToken;

    const progress: ProgressCallback | undefined = progressToken === undefined ? undefined :
      (message, tick) => {
        void server.notification({
          method: "notifications/progress",
          params: { progressToken, progress: tick, message },
        }).catch(() => {}); // A disconnected client can reattach to the detached worker.
      };

    try {
      const maxOutputChars = args.maxOutputChars as number | undefined;
      if (maxOutputChars !== undefined && (!Number.isSafeInteger(maxOutputChars) || maxOutputChars < 0))
        throw new Error("maxOutputChars must be a nonnegative integer");
      if (name === "dragon_run") {
        const tasks = parseTasks(args);
        const notes = new Set<string>();
        const errors: string[] = [];
        const targets = [];
        for (const task of tasks) {
          try {
            const { run, text } = manager.dragonRun(task);
            targets.push({ name: run.dragonName, runId: run.runId });
            for (const note of text.split("\n").slice(1)) notes.add(note);
          } catch (error) {
            errors.push(task.name + " | NOT STARTED | " + (error instanceof Error ? error.message : error));
          }
        }
        // Bind exact runs, even when a sibling could not start or a name is reused.
        if (!targets.length) throw new Error(errors.join("\n"));
        const result = await manager.waitForRuns(targets, { signal, maxOutputChars }, progress);
        const text = [...errors, ...notes, result.text].join("\n");
        return { content: [{ type: "text", text }] };
      }

      if (name === "dragon_wait") {
        const names = Array.isArray(args.names)
          ? args.names.map((x) => String(x))
          : [];
        const result = await manager.dragonWait(
          {
            names,
            cwd: typeof args.cwd === "string" ? args.cwd : undefined,
            mode: args.mode === "any" ? "any" : "all",
            timeoutSeconds:
              typeof args.timeoutSeconds === "number"
                ? args.timeoutSeconds
                : undefined,
            maxOutputChars,
            signal,
          },
          progress
        );
        return { content: [{ type: "text", text: result.text }] };
      }

      if (name === "dragon_status") {
        const result = manager.dragonStatus({
          name: typeof args.name === "string" ? args.name : undefined,
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          allWorkspaces:
            typeof args.allWorkspaces === "boolean"
              ? args.allWorkspaces
              : undefined,
          includeHistory: args.includeHistory === true,
          maxOutputChars,
        });
        return { content: [{ type: "text", text: result.text }] };
      }

      if (name === "dragon_stop") {
        const result = manager.dragonStop({
          name: String(args.name ?? ""),
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          remove: typeof args.remove === "boolean" ? args.remove : undefined,
          cleanupWorktree:
            typeof args.cleanupWorktree === "boolean"
              ? args.cleanupWorktree
              : undefined,
        });
        return { content: [{ type: "text", text: result.text }] };
      }

      return {
        isError: true,
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: "text", text: `Error in ${name}: ${msg}` }],
      };
    }
  });

  const transport = new StdioServerTransport();
  // EOF must release pending waits without terminating the detached workers.
  process.stdin.once("end", () => { void server.close(); });
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`cat-on-dragon MCP server fatal error: ${String(err)}\n`);
  process.exit(1);
});
