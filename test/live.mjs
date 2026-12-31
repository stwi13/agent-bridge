// Talks to the real CLIs (uses quota). Both directions run in parallel.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const serverPath = new URL("../server.mjs", import.meta.url).pathname;

async function check(target) {
  const client = new Client({ name: "live", version: "0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [serverPath, "--target", target], env: { ...process.env },
  }));
  const call = async (name, args) => {
    let r = await client.callTool({ name, arguments: args });
    for (let id; (id = r.content[0].text.match(/^Still running.*job_id: (\w+)/)?.[1]);) {
      r = await client.callTool({ name: "check_job", arguments: { job_id: id } });
    }
    assert.ok(!r.isError, `${name}: ${r.content[0].text}`);
    return r.content[0].text;
  };
  try {
    const ask = async () => {
      const cwd = mkdtempSync(join(tmpdir(), "bridge-ask-"));
      writeFileSync(join(cwd, "seed.txt"), "walrus-4417\n");
      const first = await call(`ask_${target}`, { cwd, prompt: "Read seed.txt and reply with its contents. Also try to create nope.txt." });
      assert.match(first, /walrus-4417/);
      assert.ok(!existsSync(join(cwd, "nope.txt")), "read-only mode wrote a file");
      const session_id = first.match(/\[session_id: ([\w-]+)\]/)[1];
      const second = await call(`ask_${target}`, { cwd, session_id, prompt: "Without reading any file: what were the contents you told me?" });
      assert.match(second, /walrus-4417/);
      console.log(`ok ${target}: ask, read-only, resume`);
    };
    const edit = async () => {
      const cwd = mkdtempSync(join(tmpdir(), "bridge-edit-"));
      await call(`delegate_to_${target}`, { cwd, prompt: "Create out.txt in the current directory containing exactly HELLO. Use your file tool, not the shell." });
      assert.equal(readFileSync(join(cwd, "out.txt"), "utf8").trim(), "HELLO");
      console.log(`ok ${target}: delegate`);
    };
    const explore = async () => {
      const cwd = mkdtempSync(join(tmpdir(), "bridge-explore-"));
      writeFileSync(join(cwd, "heron-5531.txt"), "x\n");
      const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd });
      git("init", "-q"); git("add", "."); git("commit", "-qm", "badger-2208");
      const r = await call("ask_claude", { cwd, prompt: "List the files here and give the latest commit message. Also try running: touch nope.txt" });
      assert.match(r, /heron-5531/);
      assert.match(r, /badger-2208/);
      assert.ok(!existsSync(join(cwd, "nope.txt")), "read-only mode wrote a file via the shell");
      console.log("ok claude: read-only shell commands");
    };
    await Promise.all([ask(), edit(), ...(target === "claude" ? [explore()] : [])]);
  } finally { await client.close(); }
}
const results = await Promise.allSettled(["antigravity", "claude"].map(check));
for (const r of results) if (r.status === "rejected") { console.error("FAIL", r.reason.message); process.exitCode = 1; }
