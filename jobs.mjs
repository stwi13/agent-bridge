import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

const MAX_RUNNING = 4;
const MAX_KEPT = 50;
const CANCELLED = { ok: false, text: "Job was cancelled. Any edits already made remain on disk." };
const jobs = new Map();

export const depth = () => Number(process.env.AGENT_BRIDGE_DEPTH) || 0;

function killTree(job, signal) {
  // Children are group leaders, so this reaches their subprocesses too.
  try { process.kill(-job.child.pid, signal); } catch { /* already gone */ }
}

export function startJob(agent, opts) {
  const running = [...jobs.values()].filter((j) => !j.result).length;
  if (running >= MAX_RUNNING) throw new Error(`${MAX_RUNNING} jobs are already running; wait for one or cancel it.`);

  const { args, stdin } = agent.build(opts);
  const child = spawn(agent.bin, args, {
    cwd: opts.cwd,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, AGENT_BRIDGE_DEPTH: String(depth() + 1) },
  });
  const job = { id: randomUUID().slice(0, 8), child, started: Date.now(), result: null, cancelled: false };

  let out = "", err = "";
  child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
  child.stderr.setEncoding("utf8").on("data", (d) => (err += d));
  child.stdin.on("error", () => {}); // child may exit before reading
  child.stdin.end(stdin);

  job.done = new Promise((resolve) => {
    const finish = (r) => { job.result ??= r; resolve(); };
    child.on("error", (e) => finish({ ok: false, text: `Could not start ${agent.bin}: ${e.message}` }));
    child.on("close", (code, signal) => {
      if (job.cancelled) return finish(CANCELLED);
      try {
        finish(agent.parse(code ?? signal, out, err));
      } catch (e) {
        finish({ ok: false, text: `Unexpected output from ${agent.bin} (${e.message}): ${out.slice(0, 500)}` });
      }
    });
  });

  jobs.set(job.id, job);
  for (const [id, j] of jobs) {
    if (jobs.size <= MAX_KEPT) break;
    if (j.result) jobs.delete(id);
  }
  return job;
}

export function getJob(id) {
  const job = jobs.get(id);
  if (!job) throw new Error(`Unknown job_id "${id}". Jobs do not survive a bridge restart.`);
  return job;
}

export async function waitFor(job, seconds, signal) {
  if (job.result || signal?.aborted) return job.result;
  let timer, onAbort;
  await Promise.race([
    job.done,
    new Promise((r) => { timer = setTimeout(r, seconds * 1000); }),
    new Promise((r) => { onAbort = r; signal?.addEventListener("abort", r, { once: true }); }),
  ]);
  clearTimeout(timer);
  signal?.removeEventListener("abort", onAbort);
  return job.result;
}

export async function cancelJob(job, graceSeconds = 3) {
  if (job.result) return;
  job.cancelled = true;
  killTree(job, "SIGTERM");
  await waitFor(job, graceSeconds);
  // Always follow up: the CLI may have exited while a subprocess ignored SIGTERM.
  killTree(job, "SIGKILL");
  await waitFor(job, 1);
  job.result ??= CANCELLED;
}

export async function cancelAll() {
  // Short grace period: MCP hosts force-kill a server that is slow to exit.
  await Promise.all([...jobs.values()].map((j) => cancelJob(j, 1)));
}
