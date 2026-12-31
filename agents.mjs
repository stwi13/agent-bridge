// How to invoke each CLI headlessly and interpret what it prints.
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const readOnlyNote = (shellRule) =>
  "[You are being consulted by another coding agent, non-interactively. This is read-only: do not modify files. " +
  `${shellRule} Do not write a plan document. Answer directly in your reply.]\n\n`;
// Headless agy auto-denies shell commands, which can end the run with no answer at all.
const AGY_ASK_NOTE = readOnlyNote("Do not run shell commands.");
const READ_SHELL_NOTE = readOnlyNote("Shell commands that only read, such as ls, grep and git log, are fine.");
const EDIT_NOTE =
  "[Another coding agent has delegated this task to you, non-interactively. Nobody can answer questions, so make " +
  "reasonable choices. Finish by listing the files you changed and anything you could not do.]\n\n";

// Linux caps a single argv entry at 128 KiB.
const MAX_ARG_BYTES = 120_000;
function checkLength(full, name) {
  if (Buffer.byteLength(full) > MAX_ARG_BYTES) {
    throw new Error(`Prompt is too long for ${name}'s command line. Put the content in a file and give its path.`);
  }
}

const NO_MCP = fileURLToPath(new URL("no-mcp.json", import.meta.url));

// Cline's plan mode still runs any shell command the model asks for, so the limits come from bubblewrap:
// everything is read-only except Cline's own state and, when delegating, cwd. Hiding /run also hides the
// docker and D-Bus sockets, which would be a way around that.
function clineSandbox(cwd, edit) {
  const state = process.env.CLINE_DIR || join(homedir(), ".cline");
  return ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", "/run",
    "--ro-bind-try", "/run/systemd/resolve", "/run/systemd/resolve",
    edit ? "--bind" : "--ro-bind", cwd, cwd, "--bind-try", state, state, "--ro-bind", NO_MCP, NO_MCP,
    "--unshare-pid", "--die-with-parent", "--chdir", cwd,
    // Hosts do not always pass our recursion guard on to MCP servers, so give the child none at all.
    "--setenv", "CLINE_MCP_SETTINGS_PATH", NO_MCP,
    // A shared hub process would run outside the sandbox.
    "--setenv", "CLINE_SESSION_BACKEND_MODE", "local",
    "--setenv", "CLINE_NO_AUTO_UPDATE", "1",
    // Without this, headless runs are refused in every folder not yet opened in Cline itself.
    "--setenv", "CLINE_TRUST_WORKSPACE", "1"];
}

function parseJson(stdout) {
  try { return JSON.parse(stdout.trim()); } catch { return null; }
}

function failure(name, code, stdout, stderr) {
  const detail = (stderr.trim() || stdout.trim() || "no output").slice(-2000);
  return { ok: false, text: `${name} failed (exit ${code}): ${detail}` };
}

export const AGENTS = {
  antigravity: {
    label: "Antigravity",
    bin: process.env.AGY_BIN || "agy",
    build({ prompt, edit, session_id, model, effort }) {
      const full = (edit ? EDIT_NOTE : AGY_ASK_NOTE) + prompt;
      checkLength(full, "agy");
      // --no-server: the shared agy server would not inherit our recursion guard.
      const args = ["--no-server", "--output-format", "json", "--disable-slash-commands",
        "--mode", edit ? "accept-edits" : "plan"];
      if (session_id) args.push(`--conversation=${session_id}`);
      if (model) args.push(`--model=${model}`);
      if (effort) args.push(`--effort=${effort}`);
      args.push(`--print=${full}`);
      return { args, stdin: "" };
    },
    parse(code, stdout, stderr) {
      const j = parseJson(stdout);
      if (!j) return failure("agy", code, stdout, stderr);
      const base = { session_id: j.conversation_id };
      if (code !== 0 || j.status !== "SUCCESS") {
        return { ...base, ok: false, text: `agy failed (exit ${code}): ${j.error || stderr.trim() || j.status}` };
      }
      // agy reports SUCCESS with an empty response when headless mode auto-denies a tool.
      if (!j.response?.trim()) {
        return { ...base, ok: false,
          text: `agy returned no answer; some work may already have been done. ${stderr.trim()}`.trim() };
      }
      return { ...base, ok: true, text: j.response.trim() };
    },
  },

  claude: {
    label: "Claude Code",
    bin: process.env.CLAUDE_BIN || "claude",
    build({ prompt, edit, session_id, model, effort }) {
      // --strict-mcp-config: no connectors (mail, drive...) and no bridge in the child.
      const args = ["-p", "--output-format", "json", "--strict-mcp-config",
        "--permission-mode", edit ? "acceptEdits" : "plan"];
      if (session_id) args.push(`--resume=${session_id}`);
      if (model) args.push(`--model=${model}`);
      if (effort) args.push(`--effort=${effort}`);
      return { args, stdin: (edit ? EDIT_NOTE : READ_SHELL_NOTE) + prompt };
    },
    parse(code, stdout, stderr) {
      const j = parseJson(stdout);
      if (!j) return failure("claude", code, stdout, stderr);
      const base = { session_id: j.session_id };
      if (code !== 0 || j.is_error || !j.result?.trim()) {
        const why = j.result || j.errors?.join("; ") || stderr.trim() || j.subtype || "empty result";
        return { ...base, ok: false, text: `claude failed (exit ${code}): ${why}` };
      }
      const denied = [...new Set((j.permission_denials || []).map((d) => d.tool_name))];
      const suffix = denied.length ? `\n\n[Tools denied during the run: ${denied.join(", ")}]` : "";
      return { ...base, ok: true, text: j.result.trim() + suffix };
    },
  },

  cline: {
    label: "Cline",
    bin: "bwrap",
    resumable: false, // `cline --id` only works in its interactive UI
    build({ prompt, cwd, edit, model, effort }) {
      const full = (edit ? EDIT_NOTE : READ_SHELL_NOTE) + prompt;
      checkLength(full, "cline");
      const args = [...clineSandbox(cwd, edit), process.env.CLINE_BIN || "cline", "--json", edit ? "--act" : "--plan"];
      // Cline's saved default provider can change on its own, for example when its sign-in is refreshed.
      if (process.env.CLINE_PROVIDER) args.push(`--provider=${process.env.CLINE_PROVIDER}`);
      if (model) args.push(`--model=${model}`);
      if (effort) args.push(`--thinking=${effort === "max" ? "xhigh" : effort}`);
      args.push(full);
      return { args, stdin: "" };
    },
    parse(code, stdout, stderr) {
      const events = (s) => s.split("\n").map(parseJson).filter(Boolean);
      const r = events(stdout).findLast((e) => e.type === "run_result");
      if (code === 0 && r?.finishReason === "completed" && r.text?.trim()) return { ok: true, text: r.text.trim() };
      const why = events(stderr).findLast((e) => e.type === "error")?.message || r?.text || stderr.trim() || "no answer";
      const edits = r ? " Some work may already have been done." : "";
      return { ok: false, text: `cline failed (exit ${code}): ${why.slice(-2000)}${edits}` };
    },
  },
};
