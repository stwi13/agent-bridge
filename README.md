# agent-bridge

MCP bridge between Claude Code, Google Antigravity and Cline. It runs the official `claude`, `agy` and
`cline` CLIs headlessly, using the logins they already have.

| To reach | Tools | Set up in |
|---|---|---|
| Antigravity | `ask_antigravity`, `delegate_to_antigravity` | Claude Code, Cline |
| Claude Code | `ask_claude`, `delegate_to_claude` | Antigravity, Cline |
| Cline | `ask_cline`, `delegate_to_cline` | Claude Code, Antigravity |

Each also has `check_job` and `cancel_job`.

- `ask_*` uses the other CLI's plan mode. Claude and Cline may run read-only shell commands there;
  Antigravity cannot. `delegate_to_*` lets it edit files in `cwd`.
- Cline runs in a bubblewrap sandbox, because its plan mode does not block shell commands. The disk is
  read-only except `~/.cline` and, when delegating, `cwd`. It can still read your files and use the network.
- Replies from Claude and Antigravity include a `session_id`; pass it back to continue that conversation.
- Slow calls return a `job_id` for `check_job`. Jobs stop when the call is
  cancelled or the host session ends.
- An agent started by the bridge gets no bridge tools, so they cannot call each other in a loop.

## Requirements

- **Arch Linux only.** This is the only system it has been tested on and is supported on. Other Linux
  distributions may work, but are untested. Windows and macOS are not supported.
- Node.js, plus the CLIs you want to connect (`claude`, `agy`, `cline`), installed and signed in.
- For Cline: `bubblewrap`, and the CLI from `npm install -g --prefix ~/.local cline`. It shares its sign-in
  and settings with the VS Code extension.

## Setup

    npm install
    claude mcp add --scope user antigravity -- node "$PWD/server.mjs" --target antigravity --wait 240
    agy mcp add claude-code node "$PWD/server.mjs" --target claude
    ln -s "$PWD/skill/antigravity" ~/.claude/skills/antigravity   # /antigravity in Claude Code
    mkdir -p ~/.gemini/config/skills
    ln -s "$PWD/skill/claude" ~/.gemini/config/skills/claude       # /claude in Antigravity

For Cline:

    claude mcp add --scope user cline -e CLINE_PROVIDER=openrouter -- node "$PWD/server.mjs" --target cline --wait 240
    agy mcp add --env CLINE_PROVIDER=openrouter cline node "$PWD/server.mjs" --target cline
    cline mcp add claude-code --yes -- node "$PWD/server.mjs" --target claude
    cline mcp add antigravity --yes -- node "$PWD/server.mjs" --target antigravity
    ln -s "$PWD/skill/cline" ~/.claude/skills/cline                # /cline in Claude Code
    ln -s "$PWD/skill/cline" ~/.gemini/config/skills/cline         # /cline in Antigravity
    mkdir -p ~/.cline/skills
    ln -s "$PWD/skill/claude" ~/.cline/skills/claude               # /claude in Cline
    ln -s "$PWD/skill/antigravity" ~/.cline/skills/antigravity     # /antigravity in Cline

Restart open sessions afterwards. To undo:

    claude mcp remove --scope user antigravity
    agy mcp remove claude-code
    rm ~/.claude/skills/antigravity ~/.gemini/config/skills/claude

    claude mcp remove --scope user cline
    agy mcp remove cline
    cline mcp remove claude-code
    cline mcp remove antigravity
    rm ~/.claude/skills/cline ~/.gemini/config/skills/cline ~/.cline/skills/claude ~/.cline/skills/antigravity

## Limits

- Delegated Antigravity tasks can edit files but not run shell commands, unless you allow them
  under `permissions.allow` in `~/.gemini/antigravity-cli/settings.json`, e.g. `command(npm test)`.
- Cline cannot continue an earlier conversation; its `--id` option only works in its own interactive UI.
- `CLINE_PROVIDER` picks the provider for bridged Cline runs, with the model last used there. Without it, Cline
  uses its last-used provider, which can change on its own and may be a paid one.
- Passing `model` to Cline also makes it Cline's default model.
- Bridged Cline runs skip its "trust this folder" prompt, so a project's own Cline rules and hooks apply,
  inside the sandbox.
- `AGY_BIN`, `CLAUDE_BIN` and `CLINE_BIN` override the CLI paths.

## Tests

    npm test            # fake CLIs, no quota
    npm run test:live   # real CLIs, uses quota

## License

MIT, see [LICENSE](LICENSE).
