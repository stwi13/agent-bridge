# agent-bridge

Two-way MCP bridge between Claude Code and Google Antigravity. It runs the official
`claude` and `agy` CLIs headlessly, using the logins they already have.

| From | Tools |
|---|---|
| Claude Code | `ask_antigravity`, `delegate_to_antigravity`, `check_job`, `cancel_job` |
| Antigravity | `ask_claude`, `delegate_to_claude`, `check_job`, `cancel_job` |

- `ask_*` uses the other CLI's plan mode. Claude may run read-only shell commands there; Antigravity cannot.
  `delegate_to_*` lets it edit files in `cwd`.
- Replies include a `session_id`; pass it back to continue that conversation.
- Slow calls return a `job_id` for `check_job`. Jobs stop when the call is
  cancelled or the host session ends.
- An agent started by the bridge gets no bridge tools, so the two cannot call each other in a loop.

## Requirements

- **Arch Linux only.** This is the only system it has been tested on and is supported on. Other Linux
  distributions may work, but are untested. Windows and macOS are not supported.
- Node.js, plus the `claude` and `agy` CLIs, installed and signed in.

## Setup

    npm install
    claude mcp add --scope user antigravity -- node "$PWD/server.mjs" --target antigravity --wait 240
    agy mcp add claude-code node "$PWD/server.mjs" --target claude
    ln -s "$PWD/skill/antigravity" ~/.claude/skills/antigravity   # /antigravity in Claude Code
    mkdir -p ~/.gemini/config/skills
    ln -s "$PWD/skill/claude" ~/.gemini/config/skills/claude       # /claude in Antigravity

Restart open sessions afterwards. To undo:

    claude mcp remove --scope user antigravity
    agy mcp remove claude-code
    rm ~/.claude/skills/antigravity ~/.gemini/config/skills/claude

## Limits

- Delegated Antigravity tasks can edit files but not run shell commands, unless you allow them
  under `permissions.allow` in `~/.gemini/antigravity-cli/settings.json`, e.g. `command(npm test)`.
- `AGY_BIN` and `CLAUDE_BIN` override the CLI paths.

## Tests

    npm test            # fake CLIs, no quota
    npm run test:live   # real CLIs, uses quota

## License

MIT, see [LICENSE](LICENSE).
