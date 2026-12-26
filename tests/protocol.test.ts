import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER_CJS = path.resolve(import.meta.dirname, "../dist/server.cjs");

test("MCP stdio protocol exposes exact 4 verbs and runs end-to-end", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crd-proto-"));
  const stateDir = path.join(tmp, "state");
  const fakeCodex = path.join(tmp, "fake-codex.mjs");
  fs.writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
import fs from "node:fs";
const prompt = fs.readFileSync(0, "utf8").trim();
console.log(JSON.stringify({ type: "thread.started", thread_id: "tid-proto-1" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "echo:" + prompt } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 500, output_tokens: 20 } }));
`,
    { mode: 0o755 }
  );

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_CJS],
    env: {
      ...process.env,
      CRD_CODEX_BIN: fakeCodex,
      CRD_STATE_DIR: stateDir,
      CRD_HOST_FULL_ACCESS: "1",
    },
  });

  const client = new Client(
    { name: "crd-test-client", version: "0.1.0" },
    { capabilities: {} }
  );

  try {
    await client.connect(transport);
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "dragon_run",
      "dragon_status",
      "dragon_stop",
      "dragon_wait",
    ]);
    const status = listed.tools.find((t) => t.name === "dragon_status")!;
    assert.ok(status.inputSchema.properties?.includeHistory);
    assert.equal(status.inputSchema.properties?.includeDiff, undefined);
    // Ensure no tool puts toolSummary in required (Antigravity auto-appends it)
    for (const tool of listed.tools) {
      const req = (tool.inputSchema.required ?? []) as string[];
      assert.equal(req.includes("toolSummary"), false, `${tool.name} must not require toolSummary`);
    }

    const runRes = await client.callTool({
      name: "dragon_run",
      arguments: { name: "scout", cwd: tmp, prompt: "hello dragon" },
    });
    const runText = (runRes.content as Array<{ text: string }>)[0].text;
    assert.match(runText, /full-access/);
    assert.match(runText, /scout \| COMPLETED/);
    assert.match(runText, /echo:hello dragon$/);
    assert.ok(listed.tools.find(t => t.name === "dragon_run")!.inputSchema.properties?.tasks);

    const waitRes = await client.callTool({
      name: "dragon_wait",
      arguments: {
        names: ["scout"],
        cwd: tmp,
        timeoutSeconds: 15,
        toolSummary: "Wait scout",
      },
    });
    const waitText = (waitRes.content as Array<{ text: string }>)[0].text;
    assert.match(waitText, /COMPLETED/);
    assert.match(waitText, /echo:hello dragon/);
    assert.doesNotMatch(waitText, /tid-proto-1|Logs|events\.jsonl|codex resume|Workspace/);
    assert.match(waitText, /context=500 .*compactions=0/);
    const details = await client.callTool({
      name: "dragon_status",
      arguments: { cwd: tmp, name: "scout" },
    });
    const detailText = (details.content as Array<{ text: string }>)[0].text;
    assert.match(detailText, /codex resume tid-proto-1/);
    assert.match(detailText, /events\.jsonl/);

    const statusRes = await client.callTool({
      name: "dragon_status",
      arguments: { cwd: tmp },
    });
    const statusText = (statusRes.content as Array<{ text: string }>)[0].text;
    assert.match(statusText, /\*\*scout\*\*/);
  } finally {
    await client.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("launch and recovery are background tools with transport headroom", () => {
  const config = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../mcp_config.json"), "utf8"));
  const server = config.mcpServers.dragon;
  for (const tool of ["dragon_run", "dragon_wait"]) {
    assert.equal(server.tools[tool].background, "always");
  }
  assert.ok(server.timeoutSeconds > 86400);
});

async function fixture(t: test.TestContext, provider = "", expectedModel = "opencode-go/deepseek-v4.1-flash") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crd-auto-"));
  const fake = path.join(tmp, "fake.mjs");
  const log = path.join(tmp, "calls");
  const fakeOpenCode = path.join(tmp, "fake-opencode.mjs");
  fs.writeFileSync(fakeOpenCode, `#!/usr/bin/env node
import fs from "node:fs";
import assert from "node:assert/strict";
const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, "utf8");
assert.equal(args[0], "run");
assert.equal(args[args.indexOf("-m") + 1], ${JSON.stringify(expectedModel)});
assert.equal(args[args.indexOf("--agent") + 1], "build");
assert.equal(args[args.indexOf("--format") + 1], "json");
assert.ok(!args.includes(prompt));
const sessionID = "ses_12345678901234567890123456";
if (prompt === "resume") assert.equal(args[args.indexOf("--session") + 1], sessionID);
else assert.ok(!args.includes("--session"));
process.on("SIGTERM", () => {
  fs.writeFileSync(process.env.TEST_LOG + ".stopped", "ok");
  process.exit(0);
});
fs.appendFileSync(process.env.TEST_LOG, JSON.stringify(prompt) + "\\n");
console.log(JSON.stringify({ type: "step_start", sessionID }));
if (prompt === "provider-error") {
  console.log(JSON.stringify({ type: "error", sessionID, error: { data: { message: "provider unavailable" } } }));
  process.exitCode = 0;
} else if (prompt === "hold") await new Promise(r => setTimeout(r, 5000));
for (const text of ["reply-", prompt]) console.log(JSON.stringify({ type: "text", sessionID, part: { type: "text", text } }));
console.log(JSON.stringify({ type: "step_finish", sessionID, part: { reason: "stop" } }));
`, { mode: 0o755 });
  fs.writeFileSync(fake, `#!/usr/bin/env node
import fs from "node:fs";
const prompt = fs.readFileSync(0, "utf8");
fs.appendFileSync(process.env.TEST_LOG, prompt + "\\n");
if (prompt === "fail") process.exit(7);
if (prompt === "long") await new Promise(r => setTimeout(r, 1450));
if (prompt === "slow") await new Promise(r => setTimeout(r, 700));
const emit = event => console.log(JSON.stringify(event));
emit({type:"thread.started", thread_id:process.argv[3] === "resume" ? process.argv.at(-2) : "tid-" + prompt});
if (["retry", "incomplete", "terminal"].includes(prompt)) emit({type:"error",message:"transient transport error"});
if (prompt === "file") fs.writeFileSync(process.argv[process.argv.indexOf("-o") + 1], "result-file");
else if (prompt !== "empty") emit({type:"item.completed",item:{type:"agent_message",text:"result-" + prompt}});
if (prompt === "terminal") emit({type:"turn.failed",error:{message:"provider rejected request"}});
else if (!["incomplete", "partial"].includes(prompt)) emit({type:"turn.completed"});
if (prompt === "badexit") process.exitCode = 7;
`, { mode: 0o755 });
  const clients = new Set<Client>();
  t.after(async () => {
    for (const client of clients) await client.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  async function connect() {
    const client = new Client({ name: "dragon-test", version: "1" }, { capabilities: {} });
    clients.add(client);
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [SERVER_CJS],
      env: { ...process.env, CRD_DEEPSEEK_PROVIDER: provider, TEST_LOG: log, CRD_CODEX_BIN: fake, CRD_OPENCODE_BIN: fakeOpenCode, CRD_STATE_DIR: path.join(tmp,"state") },
    }));
    return {
      close: () => client.close(),
      call: async (name: string, args: Record<string,unknown>, onprogress?: () => void) => {
        const r = await client.callTool({ name, arguments: { cwd: tmp, ...args } }, undefined, { timeout: 8000, onprogress });
        return (r.content as Array<{text: string}>)[0].text;
      },
    };
  }
  return { connect, log, calls: () => fs.readFileSync(log,"utf8").trim().split("\n").sort() };
}

test("Codex requires a successful turn, a reply and a clean exit, even after a stream error", async t => {
  const { connect } = await fixture(t);
  const { call } = await connect();
  const run = (...names: string[]) => call("dragon_run", { tasks: names.map(name => ({name, prompt: name})) });
  const recovered = await run("retry", "file");
  assert.match(recovered, /retry \| COMPLETED/);
  assert.match(recovered, /result-retry/);
  assert.doesNotMatch(recovered, /transient transport error/);
  assert.match(recovered, /file \| COMPLETED/);
  assert.match(recovered, /result-file/);
  const errors = await run("terminal", "incomplete", "badexit");
  assert.match(errors, /terminal \| FAILED/);
  assert.match(errors, /provider rejected request/);
  assert.match(errors, /incomplete \| FAILED/);
  assert.match(errors, /transient transport error/);
  assert.match(errors, /badexit \| FAILED/);
  assert.match(errors, /exited with code 7/);
  const missing = await run("empty", "partial");
  assert.match(missing, /empty \| FAILED/);
  assert.match(missing, /Codex returned no reply/);
  assert.match(missing, /partial \| FAILED/);
  assert.match(missing, /without a completed turn/);
});

test("a long reply has a brief preview, line references and a complete run-specific file", async t => {
  const { connect, calls } = await fixture(t);
  const { call } = await connect();
  const text = "Verdict and uncertainty\n\n" + "evidence ".repeat(390) + "\n\n## Limits\n" + "detail ".repeat(200) + "tail";
  const job = { name: "scout", prompt: text };
  const result = await call("dragon_run", job);
  assert.match(result, /result-Verdict and uncertainty/);
  assert.match(result, /L5 Limits/);
  assert.ok(!result.includes("detail "));
  const outputPath = result.match(/in (.*last-message\.txt)\]/)![1];
  assert.equal(fs.readFileSync(outputPath, "utf8"), "result-" + text);
  const status = await call("dragon_status", { name: job.name, maxOutputChars: 6000 });
  assert.ok(status.includes("result-" + text));
  assert.match(await call("dragon_wait", { names: [job.name] }), /L5 Limits/);
  assert.match(await call("dragon_run", { ...job, maxOutputChars: -1 }), /maxOutputChars/);
  assert.equal(calls().join("\n").length, text.length);
  const full = await call("dragon_run", { ...job, maxOutputChars: 6000 });
  assert.ok(full.endsWith("tail"));
});

test("review context is selected per batch item, with recovery and history preserved", async t => {
  const { connect } = await fixture(t);
  const { call } = await connect();
  const audit = { name: "audit", sandbox: "read-only" };
  const peer = { name: "peer", sandbox: "read-only" };
  const run = (tasks: object[]) => call("dragon_run", { tasks });
  await run([{ ...audit, prompt: "initial" }, { ...peer, prompt: "other" }]);
  const result = await run([
    { ...audit, prompt: "same" },
    { ...peer, prompt: "same", fresh: false },
  ]);
  assert.match(result, /audit \| COMPLETED .* fresh ·/);
  assert.match(result, /peer \| COMPLETED .* resume ·/);
  const status = await call("dragon_status", { name: "audit", includeHistory: true });
  assert.match(status, /tid-initial/);
  assert.match(status, /tid-same/);
  assert.match(await call("dragon_run", { ...audit, prompt: "terminal", resumeThreadId: "tid-initial" }),
    /FAILED .* resume ·/);
  assert.match(await call("dragon_run", { ...audit, prompt: "recover" }), /COMPLETED .* resume ·/);
  assert.match(await call("dragon_status", { name: "audit" }), /codex resume tid-initial/);
});

test("one batch returns all outcomes, even if a sibling fails or cannot start", async t => {
  const { connect, calls } = await fixture(t);
  const { call } = await connect();
  const tasks = [{name:"alpha",prompt:"slow"},{name:"beta",prompt:"quick",sandbox:"read-only"}];
  assert.match(await call("dragon_run", { tasks: [tasks[0],tasks[0]] }), /Duplicate/);
  assert.match(await call("dragon_run", { tasks: [tasks[0],{name:"bad",prompt:"fail",sandbox:"typo"}] }), /Invalid sandbox/);
  const reply = await call("dragon_run", { tasks: [...tasks,{name:"gamma",prompt:"fail"},
    {name:"missing",prompt:"no",cwd:"/nonexistent-dragon-cwd"}] });
  assert.match(reply, /alpha \| COMPLETED/);
  assert.match(reply, /beta \| COMPLETED/);
  assert.match(reply, /gamma \| FAILED/);
  assert.match(reply, /missing \| NOT STARTED/);
  assert.match(reply, /result-slow/);
  assert.match(reply, /result-quick/);
  assert.deepEqual(calls(), ["fail","quick","slow"]);
});

test("reconnect attaches to an interrupted background call without another launch", async t => {
  const { connect, calls } = await fixture(t);
  const first = await connect();
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const pending = first.call("dragon_run",{name:"keeper",prompt:"slow"},ready);
  const closed = assert.rejects(pending);
  await Promise.race([started,pending]);
  await first.close();
  await closed;
  const second = await connect();
  const reply = await second.call("dragon_wait", { names: ["keeper"] });
  assert.match(reply,/keeper \| COMPLETED/);
  assert.deepEqual(calls(),["slow"]);
});

test("stopping one member does not lose the other member or follow a reused name", async t => {
  const { connect } = await fixture(t);
  const { call } = await connect();
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const pending = call("dragon_run",{tasks:[{name:"left",prompt:"slow"},{name:"right",prompt:"slow"}]},ready);
  await Promise.race([started,pending]);
  await call("dragon_stop",{name:"left",remove:true});
  const other = await call("dragon_run",{name:"left",prompt:"replacement"});
  const report = await pending;
  assert.match(other,/result-replacement/);
  assert.match(report,/left \| STOPPED/);
  assert.match(report,/right \| COMPLETED/);
  assert.doesNotMatch(report,/replacement/);
});

test("a short recovery timeout leaves the original request and worker intact", async t => {
  const { connect, calls } = await fixture(t);
  const { call } = await connect();
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const pending = call("dragon_run", { name: "long", prompt: "long" }, ready);
  await Promise.race([started, pending]);
  const snapshot = await call("dragon_wait", { names: ["long"], timeoutSeconds: 1 });
  assert.match(snapshot, /STILL RUNNING/);
  assert.match(await pending, /result-long/);
  assert.deepEqual(calls(), ["long"]);
});

test("OpenCode uses pinned DeepSeek and resumes only within the same engine", async t => {
  const { connect, calls } = await fixture(t);
  const { call } = await connect();
  const task = { name: "deep", engine: "opencode" };
  const prompt = "first\n你好";
  const first = await call("dragon_run", { ...task, prompt });
  assert.match(first, /deep \| COMPLETED/);
  assert.ok(first.includes("reply-" + prompt));
  assert.match(await call("dragon_status", { name: task.name }), /ses_12345678901234567890123456/);
  assert.match(await call("dragon_run", { ...task, prompt: "resume" }), /reply-resume/);
  assert.match(await call("dragon_wait", { names: [task.name] }), /reply-resume/);
  assert.match(await call("dragon_run", { name: task.name, prompt: "implicit" }), /fresh/i);
  assert.match(await call("dragon_run", { name: task.name, prompt: "codex", fresh: true }), /result-codex/);
  assert.deepEqual(calls(), [JSON.stringify(prompt), JSON.stringify("resume"), "codex"]);
});

test("OpenCode honors the local DeepSeek provider without accepting a task override", async t => {
  const { connect, calls } = await fixture(t, "deepseek", "deepseek/deepseek-flash");
  const { call } = await connect();
  const task = { name: "local", engine: "opencode", prompt: "direct" };
  assert.match(await call("dragon_run", { ...task, model: "opencode-go/deepseek-v4.1-flash" }), /pinned DeepSeek/);
  assert.match(await call("dragon_run", task), /reply-direct/);
  assert.deepEqual(calls(), [JSON.stringify(task.prompt)]);
});

test("OpenCode stops a running process and reports the stopped outcome", async t => {
  const { connect, log } = await fixture(t);
  const { call } = await connect();
  const pending = call("dragon_run", { name: "busy", engine: "opencode", prompt: "hold" });
  async function waitFor(file: string) {
    const deadline = Date.now() + 3000;
    while (!fs.existsSync(file) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(fs.existsSync(file), `missing worker signal: ${file}`);
  }
  await waitFor(log);
  await call("dragon_stop", { name: "busy" });
  assert.match(await pending, /busy \| STOPPED/);
  await waitFor(log + ".stopped");
});

test("OpenCode rejects unsupported options and never retries provider errors", async t => {
  const { connect, calls } = await fixture(t);
  const { call } = await connect();
  const task = { name: "pinned", engine: "opencode", prompt: "provider-error" };
  for (const option of [{ model: "opencode-go/glm-5.4" }, { sandbox: "read-only" }]) {
    assert.match(await call("dragon_run", { ...task, ...option }), /pinned DeepSeek/);
  }
  const reply = await call("dragon_run", task);
  assert.match(reply, /FAILED/);
  assert.match(reply, /provider unavailable/);
  assert.deepEqual(calls(), [JSON.stringify(task.prompt)]);
});
