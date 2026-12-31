// Drives the real server over MCP with fake CLIs; uses no quota.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const serverPath = new URL("../server.mjs", import.meta.url).pathname;

async function connect(t, target, script, { env = {}, wait = "10" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bridge-"));
  const bin = join(dir, "fake");
  writeFileSync(bin, `#!/usr/bin/env node\nconst fs=require("fs");const argv=process.argv.slice(2);\n${script}`);
  chmodSync(bin, 0o755);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [serverPath, "--target", target, "--wait", wait],
    env: { PATH: process.env.PATH, AGY_BIN: bin, CLAUDE_BIN: bin, CLINE_BIN: bin, ...env },
  }));
  t.after(() => client.close());
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: r.content[0].text, isError: !!r.isError };
  };
  return { client, call, dir };
}
const agyEcho = `console.log(JSON.stringify({conversation_id:"c1",status:"SUCCESS",response:JSON.stringify({argv,depth:process.env.AGENT_BRIDGE_DEPTH,cwd:process.cwd()})}))`;
const body = (text) => JSON.parse(text.split("\n\n[session_id")[0]);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("agy: ask is plan mode, delegate is accept-edits, flags pass through", async (t) => {
  const { call, dir } = await connect(t, "antigravity", agyEcho);
  const a = await call("ask_antigravity", { prompt: "--weird $(x)", cwd: dir, session_id: "abc", model: "m", effort: "low" });
  assert.match(a.text, /\[session_id: c1\]/);
  const { argv, depth, cwd } = body(a.text);
  assert.equal(argv[argv.indexOf("--mode") + 1], "plan");
  assert.ok(argv.includes("--conversation=abc") && argv.includes("--model=m") && argv.includes("--effort=low"));
  assert.ok(argv.at(-1).startsWith("--print=") && argv.at(-1).endsWith("--weird $(x)"));
  assert.match(argv.at(-1), /Do not run shell commands/);
  assert.equal(depth, "1");
  assert.equal(cwd, dir);
  const d = body((await call("delegate_to_antigravity", { prompt: "p", cwd: dir })).text);
  assert.equal(d.argv[d.argv.indexOf("--mode") + 1], "accept-edits");
});

test("claude: prompt goes over stdin", async (t) => {
  const { call, dir } = await connect(t, "claude",
    `const i=fs.readFileSync(0,"utf8");console.log(JSON.stringify({session_id:"s1",is_error:false,result:JSON.stringify({argv,i})}))`);
  const { argv, i } = body((await call("ask_claude", { prompt: "hello", cwd: dir })).text);
  assert.ok(i.endsWith("hello") && !argv.join().includes("hello"));
  assert.equal(argv[argv.indexOf("--permission-mode") + 1], "plan");
  assert.ok(argv.includes("--strict-mcp-config"));
  assert.match(i, /only read/);
  assert.doesNotMatch(i, /Do not run shell commands/);
});

test("agy SUCCESS with empty response is an error", async (t) => {
  const { call, dir } = await connect(t, "antigravity",
    `console.error("auto-denied");console.log('{"conversation_id":"c","status":"SUCCESS","response":""}')`);
  const r = await call("delegate_to_antigravity", { prompt: "p", cwd: dir });
  assert.ok(r.isError);
  assert.match(r.text, /auto-denied/);
});

test("crash, missing binary and bad cwd are errors", async (t) => {
  const { call, dir } = await connect(t, "claude", `console.error("boom");process.exit(3)`);
  const r = await call("ask_claude", { prompt: "p", cwd: dir });
  assert.ok(r.isError); assert.match(r.text, /exit 3.*boom/);
  assert.ok((await call("ask_claude", { prompt: "p", cwd: "relative" })).isError);
  const m = await connect(t, "claude", "", { env: { CLAUDE_BIN: "/nonexistent" } });
  const e = await m.call("ask_claude", { prompt: "p", cwd: dir });
  assert.ok(e.isError); assert.match(e.text, /Could not start/);
});

test("slow job returns job_id, then check_job gets the result", async (t) => {
  const { call, dir } = await connect(t, "antigravity",
    `setTimeout(()=>{${agyEcho}},1500)`, { wait: "1" });
  const id = (await call("ask_antigravity", { prompt: "p", cwd: dir })).text.match(/job_id: (\w+)/)[1];
  let r;
  for (let i = 0; i < 5; i++) { r = await call("check_job", { job_id: id }); if (!/Still running/.test(r.text)) break; }
  assert.match(r.text, /session_id: c1/);
  assert.ok((await call("check_job", { job_id: "nope" })).isError);
});

for (const how of ["cancel_job", "disconnect"]) {
  test(`${how} kills the child and its subprocesses`, async (t) => {
    const { client, call, dir } = await connect(t, "antigravity",
      `const c=require("child_process").spawn("sleep",["60"]);fs.writeFileSync("pids",process.pid+" "+c.pid);setInterval(()=>{},1e3)`, { wait: "1" });
    const id = (await call("ask_antigravity", { prompt: "p", cwd: dir })).text.match(/job_id: (\w+)/)[1];
    assert.ok(existsSync(join(dir, "pids")));
    const pids = readFileSync(join(dir, "pids"), "utf8").split(" ").map(Number);
    if (how === "cancel_job") assert.match((await call("cancel_job", { job_id: id })).text, /cancelled/);
    else await client.close();
    for (let i = 0; i < 30 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(pids.map(alive), [false, false]);
  });
}

const stubborn = `process.on("SIGTERM",()=>{});
const c=require("child_process").spawn(process.execPath,["-e","process.on('SIGTERM',()=>{});setInterval(()=>{},1e3);require('fs').writeFileSync('ready','')"],{stdio:"ignore"});
fs.writeFileSync("pids",process.pid+" "+c.pid);setInterval(()=>{},1e3)`;
async function until(fn) {
  for (let i = 0; i < 80; i++) { if (fn()) return true; await new Promise((r) => setTimeout(r, 100)); }
  return false;
}

for (const how of ["aborting the call", "disconnecting"]) {
  test(`${how} stops an agent that ignores SIGTERM`, async (t) => {
    const { client, dir } = await connect(t, "antigravity", stubborn, { wait: "30" });
    const ac = new AbortController();
    const pending = client.callTool({ name: "delegate_to_antigravity", arguments: { prompt: "p", cwd: dir } },
      undefined, { signal: ac.signal }).catch(() => {});
    assert.ok(await until(() => existsSync(join(dir, "ready"))));
    const pids = readFileSync(join(dir, "pids"), "utf8").split(" ").map(Number);
    if (how === "disconnecting") await client.close(); else ac.abort();
    const stopped = await until(() => !pids.some(alive));
    for (const p of pids) if (alive(p)) process.kill(p, "SIGKILL");
    assert.ok(stopped, "processes left running");
    await pending;
  });
}

test("valid JSON of the wrong shape is an error, not a crash", async (t) => {
  const { call, dir } = await connect(t, "antigravity", `console.log('{"status":"SUCCESS","response":42}')`);
  for (let i = 0; i < 2; i++) {
    const r = await call("ask_antigravity", { prompt: "p", cwd: dir });
    assert.ok(r.isError); assert.match(r.text, /Unexpected output/);
  }
});

test("a bridged agent gets no bridge tools", async (t) => {
  const { client } = await connect(t, "claude", "", { env: { AGENT_BRIDGE_DEPTH: "1" } });
  assert.equal(client.getServerCapabilities().tools, undefined);
});

const clineRun = (js) => `const done=(text,finishReason="completed")=>console.log(JSON.stringify({type:"run_start"})+"\\nnoise\\n"+JSON.stringify({type:"run_result",finishReason,text}));
const attempt=(f)=>{try{fs.writeFileSync(f,"x");return "wrote"}catch(e){return e.code}};
${js}`;
const clineProbe = clineRun(`done(JSON.stringify({argv,home:attempt(require("os").homedir()+"/bridge-probe"),cwd:attempt("probe"),
  run:fs.readdirSync("/run"),mcp:JSON.parse(fs.readFileSync(process.env.CLINE_MCP_SETTINGS_PATH)),mode:process.env.CLINE_SESSION_BACKEND_MODE}))`);

test("cline: ask cannot write anywhere, delegate can write only in cwd", async (t) => {
  const { client, call, dir } = await connect(t, "cline", clineProbe, { env: { CLINE_PROVIDER: "prov" } });
  const a = body((await call("ask_cline", { prompt: "--weird $(x)", cwd: dir, model: "m", effort: "max" })).text);
  assert.ok(a.argv.includes("--plan") && a.argv.includes("--provider=prov") && a.argv.includes("--model=m") && a.argv.includes("--thinking=xhigh"));
  assert.ok(a.argv.at(-1).endsWith("--weird $(x)"));
  assert.deepEqual([a.home, a.cwd], ["EROFS", "EROFS"]);
  assert.ok(a.run.every((f) => f === "systemd"), `visible in /run: ${a.run}`);
  assert.deepEqual([a.mcp, a.mode], [{ mcpServers: {} }, "local"]);
  const d = body((await call("delegate_to_cline", { prompt: "p", cwd: dir })).text);
  assert.ok(d.argv.includes("--act"));
  assert.deepEqual([d.home, d.cwd], ["EROFS", "wrote"]);
  const { tools } = await client.listTools();
  assert.ok(!("session_id" in tools.find((x) => x.name === "ask_cline").inputSchema.properties));
});

test("cline: provider errors and missing binary are errors", async (t) => {
  const { call, dir } = await connect(t, "cline",
    clineRun(`console.error("noise\\n"+JSON.stringify({type:"error",message:"quota"}));done("x","error");process.exitCode=1`));
  const r = await call("delegate_to_cline", { prompt: "p", cwd: dir });
  assert.ok(r.isError); assert.match(r.text, /exit 1.*quota.*may already/);
  const m = await connect(t, "cline", "", { env: { CLINE_BIN: "/nonexistent" } });
  const e = await m.call("ask_cline", { prompt: "p", cwd: dir });
  assert.ok(e.isError); assert.match(e.text, /nonexistent/);
});

test("cline: cancel stops everything in the sandbox", async (t) => {
  const { call, dir } = await connect(t, "cline", stubborn, { wait: "1" });
  const id = (await call("delegate_to_cline", { prompt: "p", cwd: dir })).text.match(/job_id: (\w+)/)[1];
  assert.ok(await until(() => existsSync(join(dir, "ready"))));
  const inDir = () => readdirSync("/proc").filter((p) => {
    try { return /^\d+$/.test(p) && readlinkSync(`/proc/${p}/cwd`) === dir; } catch { return false; }
  });
  assert.ok(inDir().length >= 2);
  assert.match((await call("cancel_job", { job_id: id })).text, /cancelled/);
  assert.ok(await until(() => inDir().length === 0), "processes left running");
});
