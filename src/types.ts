export type Engine = "codex" | "opencode";

export type SandboxMode = "read-only" | "workspace-write" | "full-access";

export type SandboxSource =
  | "explicit"
  | "locked-read-only"
  | "env"
  | "host-inherited"
  | "default";

export type ReasoningEffort =
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra"
  | "persistent";

export type RunStatus =
  | "starting"
  | "running"
  | "completed"
  | "failed"
  | "stopped";

export interface ThreadHistoryEntry {
  engine?: Engine;
  threadId: string;
  archivedAt: string;
  reason: "fresh" | "stopped";
  lastRunId?: string;
}

export interface DragonRecord {
  engine?: Engine;
  name: string;
  scopeKey: string;
  scopeCwd: string;
  cwd: string;
  worktreePath?: string;
  repoRoot?: string;
  threadId?: string;
  history: ThreadHistoryEntry[];
  activeRunId?: string;
  lastRunId?: string;
  lastSandbox: SandboxMode | "opencode";
  lockedReadOnly?: boolean;
  lastModel?: string;
  lastReasoningEffort?: ReasoningEffort;
  createdAt: string;
  updatedAt: string;
}

export interface RunRecord {
  engine?: Engine;
  runId: string;
  dragonName: string;
  scopeKey: string;
  cwd: string;
  prompt: string;
  sessionMode: "new" | "resume" | "fresh";
  sandbox: SandboxMode | "opencode";
  networkAccess?: boolean;
  sandboxSource: SandboxSource | "native";
  model?: string;
  reasoningEffort?: ReasoningEffort;
  status: RunStatus;
  workerPid?: number;
  codexPid?: number;
  threadId?: string;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  exitCode?: number | null;
  stepCount: number;
  lastEvent?: string;
  lastEventAt?: string;
  contextTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  compactions: number;
  lastAgentMessage?: string;
  error?: string;
  eventsPath: string;
  outputPath: string;
  stderrPath: string;
}

export interface WorkerSpec {
  engine?: Engine;
  runId: string;
  dragonName: string;
  scopeKey: string;
  stateDir: string;
  codexBin: string;
  codexPrefixArgs: string[];
  codexHome: string;
  cwd: string;
  prompt: string;
  resumeThreadId?: string;
  sandbox: SandboxMode | "opencode";
  networkAccess?: boolean;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  extraArgs?: string[];
  eventsPath: string;
  outputPath: string;
  stderrPath: string;
}

export interface HostPermissionInfo {
  fullAccess: boolean;
  matchedPid?: number;
  matchedArg?: string;
}
