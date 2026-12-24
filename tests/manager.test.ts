import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DragonManager, formatRunReport } from "../src/manager.ts";
import { loadDragon, resolveScope } from "../src/registry.ts";

const WORKER_CJS = path.resolve(import.meta.dirname, "../dist/worker.cjs");

function createFakeCodex(dir: string): string {
  const scriptPath = path.join(dir, "fake-codex.mjs");
  const script = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, "utf8").trim();

const isResume = args[0] === "exec" && args[1] === "resume";
const hasFullAccess = args.includes("--dangerously-bypass-approvals-and-sandbox");
const hasApprovalNever = args.includes('approval_policy="never"');
const oIdx = args.indexOf("-o");
const outPath = oIdx !== -1 ? args[oIdx + 1] : null;

const tid = isResume ? args[args.length - 2] : "tid-" + Math.random().toString(16).slice(2, 10);

if (prompt.includes("SLEEP_LONG")) {
  console.log(JSON.stringify({ type: "thread.started", thread_id: tid }));
  console.log(JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "sleep 30" } }));
  setTimeout(() => process.exit(0), 30000);
} else {
  const delay = prompt.includes("DELAY_400") ? 400 : 30;
  setTimeout(() => {
    console.log(JSON.stringify({ type: "thread.started", thread_id: tid }));
    if (prompt.includes("WRITE_FILE")) {
      fs.writeFileSync(path.join(process.cwd(), "hello.txt"), "edited by " + tid + "\\n", "utf8");
      console.log(JSON.stringify({ type: "item.completed", item: { type: "file_change" } }));
    }
    const reply = [
      "mode=" + (isResume ? "resume" : "new"),
      "fullAccess=" + String(hasFullAccess),
      "approvalNever=" + String(hasApprovalNever),
      "tid=" + tid,
      "prompt=" + prompt,
      "online=" + String(args.includes('permissions.dragon.filesystem={":root"="read"}') &&
        args.includes("permissions.dragon.network.enabled=true") && args.includes('default_permissions="dragon"') &&
        !args.includes("-s") && !args.some(a => a.startsWith("sandbox_mode="))),
    ].join(" | ");
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: reply } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 12345, cached_input_tokens: 8000, output_tokens: 321 } }));
    if (outPath) fs.writeFileSync(outPath, reply + "\\n", "utf8");
    process.exit(0);
  }, delay);
}
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "hello.txt"), "initial\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

test("full lifecycle: host full-access inheritance, resume, fresh+history, file edits without automatic Git summaries, stop", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crd-mgr-"));
  const repoDir = path.join(root, "repo");
  const stateDir = path.join(root, "state");
  const codexHome = path.join(root, "codex-home");
  fs.mkdirSync(repoDir, { recursive: true });
  initGitRepo(repoDir);
  const fakeCodex = createFakeCodex(root);

  const manager = new DragonManager({
    workerEntryPath: WORKER_CJS,
    env: { ...process.env },
    config: {
      codexBin: fakeCodex,
      codexPrefixArgs: [],
      stateDir,
      codexHome,
      hostPermission: {
        fullAccess: true,
        matchedArg: "--dangerously-skip-permissions",
      },
    },
  });

  try {
    // 1. New dragon inherits full-access and edits a file
    const r1 = manager.dragonRun({
      name: "alpha",
      cwd: repoDir,
      prompt: "WRITE_FILE first turn",
    });
    assert.equal(r1.run.sandbox, "full-access");
    assert.equal(r1.run.sandboxSource, "host-inherited");

    const w1 = await manager.dragonWait({
      names: ["alpha"],
      cwd: repoDir,
      timeoutSeconds: 15,
      toolSummary: "Test alpha turn 1",
    });
    assert.equal(w1.timedOut, false);
    assert.equal(w1.runs[0].status, "completed");
    assert.match(fs.readFileSync(path.join(repoDir, "hello.txt"), "utf8"), /^edited by /);
    assert.equal("changedFiles" in w1.runs[0], false);
    assert.equal("diffStat" in w1.runs[0], false);
    assert.equal(w1.runs[0].contextTokens, 12345);
    assert.match(w1.text, /mode=new \| fullAccess=true/);
    assert.doesNotMatch(w1.text, /changedFiles|Diff Summary|hello\.txt/);
    const firstTid = w1.runs[0].threadId!;
    assert.ok(firstTid.startsWith("tid-"));

    // 2. Second run on same dragon automatically resumes threadId
    const r2 = manager.dragonRun({
      name: "alpha",
      cwd: repoDir,
      prompt: "second turn",
    });
    assert.equal(r2.run.sessionMode, "resume");
    const w2 = await manager.dragonWait({
      names: ["alpha"],
      cwd: repoDir,
      timeoutSeconds: 15,
      toolSummary: "Test alpha resume",
    });
    assert.match(w2.text, new RegExp(`mode=resume \\| fullAccess=true \\| approvalNever=false \\| tid=${firstTid}`));

    // 3. fresh=true starts a new thread and preserves old threadId in history;
    //    read-only passes approval_policy="never" to suppress headless warnings
    const r3 = manager.dragonRun({
      name: "alpha",
      cwd: repoDir,
      fresh: true,
      sandbox: "read-only",
      prompt: "fresh audit turn",
    });
    assert.equal(r3.run.sessionMode, "fresh");
    assert.equal(r3.run.sandbox, "read-only");
    const w3 = await manager.dragonWait({
      names: ["alpha"],
      cwd: repoDir,
      timeoutSeconds: 15,
      toolSummary: "Test alpha fresh",
    });
    assert.match(w3.text, /mode=new \| fullAccess=false \| approvalNever=true/);
    assert.match(w3.text, /online=false/);
    const audit = { name: "research", cwd: repoDir, prompt: "check references" };
    assert.throws(() => manager.dragonRun({ ...audit, networkAccess: true }), /explicit sandbox/);
    for (const [mode, online] of [["new", true], ["resume", true], ["resume", false]] as const) {
      const result = manager.dragonRun({ ...audit, sandbox: "read-only", fresh: false, networkAccess: online || undefined });
      assert.equal(result.text.includes("read-only+network"), online);
      const report = await manager.dragonWait({
        names: [audit.name], cwd: repoDir, timeoutSeconds: 15, toolSummary: "Check network mode",
      });
      assert.ok(report.text.includes(`mode=${mode} | fullAccess=false | approvalNever=true`));
      assert.ok(report.text.includes(`online=${online}`));
    }

    // 3b. Adopting an external Codex threadId via resumeThreadId
    const extTid = "01a269d8-fbc2-7a93-aab0-f085572a5624";
    const rExt = manager.dragonRun({
      name: "adopted",
      cwd: repoDir,
      resumeThreadId: extTid,
      prompt: "take over external thread",
    });
    assert.equal(rExt.run.sessionMode, "resume");
    const wExt = await manager.dragonWait({
      names: ["adopted"],
      cwd: repoDir,
      timeoutSeconds: 15,
      toolSummary: "Test adopt external thread",
    });
    assert.match(wExt.text, new RegExp(`mode=resume \\| fullAccess=true \\| approvalNever=false \\| tid=${extTid}`));
    const { scopeKey } = resolveScope(repoDir);
    const dragonRec = loadDragon(stateDir, scopeKey, "alpha")!;
    assert.equal(dragonRec.history.length, 1);
    assert.equal(dragonRec.history[0].threadId, firstTid);
    assert.notEqual(dragonRec.threadId, firstTid);
    const query = { name: "alpha", cwd: repoDir };
    assert.ok(!manager.dragonStatus(query).text.includes(firstTid));
    assert.ok(manager.dragonStatus({ ...query, includeHistory: true }).text.includes(firstTid));
    const failed = formatRunReport(dragonRec, {
      ...w3.runs[0], status: "failed", error: "worker disconnected",
    });
    assert.match(failed, /worker disconnected/);
    assert.match(failed, /dragon_status/);
    assert.ok(failed.includes(w3.runs[0].eventsPath));

    // 4. Parallel dragons in same cwd are NOT blocked (only non-blocking note),
    //    while same dragon concurrent run IS blocked.
    manager.dragonRun({
      name: "sleeper",
      cwd: repoDir,
      prompt: "SLEEP_LONG",
    });
    assert.throws(
      () =>
        manager.dragonRun({
          name: "sleeper",
          cwd: repoDir,
          prompt: "double run",
        }),
      /already running/
    );
    const peer = manager.dragonRun({
      name: "beta",
      cwd: repoDir,
      prompt: "DELAY_400 quick parallel task",
    });
    assert.match(peer.text, /non-blocking/);

    // Wait mode="any" finishes when beta finishes even though sleeper is still running
    const wAny = await manager.dragonWait({
      names: ["sleeper", "beta"],
      cwd: repoDir,
      mode: "any",
      timeoutSeconds: 15,
      toolSummary: "Wait any",
    });
    assert.equal(wAny.timedOut, false);
    assert.equal(wAny.runs.find((r) => r.dragonName === "beta")?.status, "completed");

    // Stop sleeper cleanly
    const stopRes = manager.dragonStop({
      name: "sleeper",
      cwd: repoDir,
      remove: true,
    });
    assert.match(stopRes.text, /removed dragon "sleeper"/);

    // 5. Opt-in worktree + explicit cleanupWorktree
    const rWt = manager.dragonRun({
      name: "wt-dragon",
      cwd: repoDir,
      worktree: true,
      prompt: "WRITE_FILE isolated",
    });
    assert.ok(rWt.dragon.worktreePath);
    assert.ok(fs.existsSync(rWt.dragon.worktreePath!));
    await manager.dragonWait({
      names: ["wt-dragon"],
      cwd: repoDir,
      timeoutSeconds: 15,
      toolSummary: "Wait worktree dragon",
    });
    const wtPath = rWt.dragon.worktreePath!;
    manager.dragonStop({
      name: "wt-dragon",
      cwd: repoDir,
      remove: true,
      cleanupWorktree: true,
    });
    assert.equal(fs.existsSync(wtPath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("rejects plugin runtime cwd fallback, guards cross-CODEX_HOME resume, and lists all workspaces from plugin dir", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "crd-cwd-guard-"));
  const fakePluginDir = path.join(root, "cat-on-dragon-runtime");
  const repoDir = path.join(root, "project-a");
  const stateDir = path.join(root, "state");
  const codexHome1 = path.join(root, "codex-1");
  const codexHome2 = path.join(root, "codex-2");
  fs.mkdirSync(path.join(fakePluginDir, "dist"), { recursive: true });
  fs.writeFileSync(path.join(fakePluginDir, "plugin.json"), '{"name":"cat-on-dragon"}\n', "utf8");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(codexHome1, { recursive: true });
  fs.mkdirSync(codexHome2, { recursive: true });
  initGitRepo(repoDir);
  const fakeCodex = createFakeCodex(root);

  const origCwd = process.cwd();
  try {
    process.chdir(fakePluginDir);
    const mgr1 = new DragonManager({
      workerEntryPath: WORKER_CJS,
      pluginRoot: fakePluginDir,
      env: { ...process.env },
      config: {
        codexBin: fakeCodex,
        codexPrefixArgs: [],
        stateDir,
        codexHome: codexHome1,
        hostPermission: { fullAccess: false },
      },
    });

    // Omitting cwd when process.cwd() is plugin dir must fail
    assert.throws(
      () => mgr1.dragonRun({ name: "oops", prompt: "hello" }),
      /cwd is required/
    );
    // Explicitly targeting the installed non-git plugin runtime dir must also fail
    assert.throws(
      () => mgr1.dragonRun({ name: "oops", cwd: fakePluginDir, prompt: "hello" }),
      /Refusing to run dragon/
    );

    // Explicit project workspace cwd succeeds
    mgr1.dragonRun({ name: "worker", cwd: repoDir, prompt: "first" });
    const w1 = await mgr1.dragonWait({ names: ["worker"], cwd: repoDir, timeoutSeconds: 15 });
    assert.equal(w1.runs[0].status, "completed");

    // dragon_status with omitted cwd from plugin dir lists all workspaces with Workspace column
    const statusText = mgr1.dragonStatus({}).text;
    assert.match(statusText, /\| Dragon \| Workspace \|/);
    assert.match(statusText, /\*\*worker\*\*/);
    assert.ok(statusText.includes(repoDir));

    // Switching CODEX_HOME blocks stale thread resume with actionable hint, while fresh=true succeeds
    const mgr2 = new DragonManager({
      workerEntryPath: WORKER_CJS,
      pluginRoot: fakePluginDir,
      env: { ...process.env },
      config: {
        codexBin: fakeCodex,
        codexPrefixArgs: [],
        stateDir,
        codexHome: codexHome2,
        hostPermission: { fullAccess: false },
      },
    });
    assert.throws(
      () => mgr2.dragonRun({ name: "worker", cwd: repoDir, prompt: "resume across profiles" }),
      /CODEX_HOME.*fresh: true/
    );
    mgr2.dragonRun({ name: "worker", cwd: repoDir, fresh: true, prompt: "fresh after switch" });
    const w2 = await mgr2.dragonWait({ names: ["worker"], cwd: repoDir, timeoutSeconds: 15 });
    assert.equal(w2.runs[0].status, "completed");
    assert.match(w2.text, /mode=new/);
  } finally {
    process.chdir(origCwd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
