// How to invoke each CLI headlessly and interpret what it prints.
const readOnlyNote = (shellRule) =>
  "[You are being consulted by another coding agent, non-interactively. This is read-only: do not modify files. " +
  `${shellRule} Do not write a plan document. Answer directly in your reply.]\n\n`;
// Headless agy auto-denies shell commands, which can end the run with no answer at all.
const AGY_ASK_NOTE = readOnlyNote("Do not run shell commands.");
const CLAUDE_ASK_NOTE = readOnlyNote("Shell commands that only read, such as ls, grep and git log, are fine.");
const EDIT_NOTE =
  "[Another coding agent has delegated this task to you, non-interactively. Nobody can answer questions, so make " +
  "reasonable choices. Finish by listing the files you changed and anything you could not do.]\n\n";

// Linux caps a single argv entry at 128 KiB.
const MAX_ARG_BYTES = 120_000;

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
      if (Buffer.byteLength(full) > MAX_ARG_BYTES) {
        throw new Error("Prompt is too long for agy's command line. Put the content in a file and give its path.");
      }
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
      return { args, stdin: (edit ? EDIT_NOTE : CLAUDE_ASK_NOTE) + prompt };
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
};
