#!/usr/bin/env node
// Usage: server.mjs --target antigravity|claude|cline [--wait seconds]
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { AGENTS } from "./agents.mjs";
import { cancelAll, cancelJob, depth, getJob, startJob, waitFor } from "./jobs.mjs";

const { values } = parseArgs({ options: { target: { type: "string" }, wait: { type: "string", default: "50" } } });
const target = values.target;
const agent = Object.hasOwn(AGENTS, target ?? "") ? AGENTS[target] : null;
const maxWait = Number(values.wait);
if (!agent || !(maxWait > 0)) {
  console.error("usage: server.mjs --target antigravity|claude|cline [--wait seconds]");
  process.exit(2);
}

const server = new McpServer({ name: "agent-bridge", version: "0.1.0" });
const reply = (text, isError = false) => ({ content: [{ type: "text", text }], isError });

async function report(job, signal) {
  const r = await waitFor(job, maxWait, signal);
  if (!r) {
    const secs = Math.round((Date.now() - job.started) / 1000);
    return reply(`Still running after ${secs}s. job_id: ${job.id}\nCall check_job with this job_id to keep waiting.`);
  }
  const session = r.session_id ? `\n\n[session_id: ${r.session_id}]` : "";
  return reply(r.text + session, !r.ok);
}

const guard = (fn) => async (args, extra) => {
  try { return await fn(args, extra); } catch (e) { return reply(e.message, true); }
};

const input = {
  prompt: z.string().min(1).describe("Self-contained request. The other agent cannot see this conversation, so include context and file paths."),
  cwd: z.string().describe("Absolute path of the project directory to work in"),
  session_id: z.string().regex(/^[\w-]+$/).optional().describe("From an earlier reply, to continue that conversation (use the same cwd)"),
  model: z.string().optional().describe("Model override; omit for the user's default"),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional().describe("Reasoning effort; omit for the default"),
};

if (agent.resumable === false) delete input.session_id;

const run = (edit) => guard(async (args, extra) => {
  if (!isAbsolute(args.cwd) || !statSync(args.cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`cwd must be an existing absolute directory: ${args.cwd}`);
  }
  const job = startJob(agent, { ...args, edit });
  const answer = await report(job, extra.signal);
  // The caller of a cancelled request never learns the job_id, so nobody else could stop it.
  if (extra.signal.aborted) await cancelJob(job);
  return answer;
});

// A bridged agent gets no bridge tools, so they can never call each other in a loop.
if (depth() === 0) {
  server.registerTool(`ask_${target}`, {
    description: `Ask ${agent.label} a question or for a review or second opinion, in read-only mode. It can read files in cwd.`,
    inputSchema: input,
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, run(false));

  server.registerTool(`delegate_to_${target}`, {
    description: `Hand ${agent.label} a coding task. It EDITS FILES in cwd without further confirmation. Do not edit the same files while it runs; review its changes afterwards.`,
    inputSchema: input,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, run(true));

  const jobInput = { job_id: z.string() };
  server.registerTool("check_job", {
    description: `Wait up to ${maxWait}s for a running ${agent.label} job and return its result if finished.`,
    inputSchema: jobInput,
    annotations: { readOnlyHint: true },
  }, guard(({ job_id }, extra) => report(getJob(job_id), extra.signal)));

  server.registerTool("cancel_job", {
    description: `Stop a running ${agent.label} job.`,
    inputSchema: jobInput,
  }, guard(async ({ job_id }) => {
    const job = getJob(job_id);
    const finished = !!job.result;
    await cancelJob(job);
    return reply(finished ? "Job had already finished." : job.result.text);
  }));
}

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  await cancelAll();
  process.exit(0);
};
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, shutdown);
process.stdin.on("end", shutdown).on("close", shutdown);
process.stdout.on("error", shutdown);

await server.connect(new StdioServerTransport());
